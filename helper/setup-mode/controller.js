// Setup Mode Controller — Stage 1 core (Stage 1R hardened).
//
// Single authority for setup-mode state inside the Helper. It serializes
// enter / exit / connect operations (no operation ever runs in parallel
// with another — not even across a reconcile), confirms every claimed
// state against fresh adapter facts, and fails closed: an unconfirmed
// outcome lands in RECOVERY_FAILED instead of being reported as success.
//
// Stage 1R rules implemented here:
//  - Protective policy checks outrank idempotent success (policy.js).
//  - A successful connect is NORMAL only with adapter-confirmed STA
//    facts for the current connect generation; absence of the AP or an
//    IPv4 address alone never proves a home-network connection.
//  - reconcile() invalidates an in-flight operation's *result* (epoch)
//    but never releases its single-flight lock: new operations stay
//    rejected until the old operation has physically finished and fresh
//    facts have been re-read and applied.
//  - Once the controller enters RECOVERY_FAILED lock, an ordinary
//    reconcile cannot clear it; only facts proving a safe radio state
//    (confirmed STA or confirmed AP, valid, available, unlatched) can.
//
// Stage 1 boundary: this module is NOT wired into the production Helper
// entrypoint and performs no real radio operations. It depends only on
// the adapter port documented in mock-adapter.js; the production mapping
// onto NetworkManagerDbusAdapter is a follow-up integration step (see
// docs/architecture/setup-mode-controller.md).
//
// Credentials passed to connectWifi() are forwarded to the adapter port
// and never stored, logged, or included in errors or status snapshots.

import {
  assertTransition,
  deriveStateFromFacts,
  evaluateConnect,
  evaluateEnter,
  evaluateExit,
  isLatched,
  normalizeFacts,
  SetupModeError,
} from "./policy.js";
import { isSetupModeState } from "./state.js";

const ADAPTER_METHODS = [
  "getFacts",
  "activateSetupAp",
  "deactivateSetupAp",
  "beginConnect",
  "waitForConnectOutcome",
];

const COALESCABLE = new Set(["enter", "exit"]);

// NM device state for a connected (activated) device. Mirrors the
// production getStatus() `deviceState` field; the adapter's staConfirmed
// computation remains the primary criterion, this is a consistency check
// when the adapter reports a device state at all.
const DEVICE_STATE_CONNECTED = 100;

export class SetupModeController {
  #adapter;
  #state;
  #changedAt;
  #now;
  #logger;
  #epoch = 0;
  #sequence = 0;
  #inflight = null; // { id, type, promise, invalidated }
  #lastErrorCode = null;
  #reconcileChain = Promise.resolve();
  #reconcileBlockers = 0;
  #recoveryLock = false;

  constructor({ adapter, initialState = "NORMAL", now = () => Date.now(), logger = null } = {}) {
    if (!adapter || typeof adapter !== "object") {
      throw new TypeError("SetupModeController requires an adapter");
    }
    for (const method of ADAPTER_METHODS) {
      if (typeof adapter[method] !== "function") {
        throw new TypeError(`SetupModeController adapter is missing ${method}()`);
      }
    }
    if (!isSetupModeState(initialState)) {
      throw new TypeError(`unknown setup mode state: ${String(initialState)}`);
    }
    this.#adapter = adapter;
    this.#state = initialState;
    this.#now = now;
    this.#changedAt = now();
    this.#logger = logger;
    if (initialState === "RECOVERY_FAILED") this.#recoveryLock = true;
  }

  getSetupModeStatus() {
    return {
      state: this.#state,
      changedAt: this.#changedAt,
      operation: this.#inflight
        ? { id: this.#inflight.id, type: this.#inflight.type }
        : null,
      lastErrorCode: this.#lastErrorCode,
    };
  }

  // Adopt confirmed facts. This is the startup / Helper-restart /
  // NetworkManager-restart path. Reconciles are serialized through an
  // internal chain in call order, so a slow earlier read can never be
  // applied after a later one. While a radio operation is in flight,
  // reconcile invalidates its result (epoch bump) but keeps the
  // single-flight lock held: it waits for the operation to physically
  // finish, then re-reads fresh facts (any caller-supplied facts are
  // stale by then and are ignored) and only then permits new operations.
  // It never activates anything — derivation is fact-only, so a lost
  // home network or a reboot derives NORMAL, not SETUP_ACTIVE.
  async reconcile(facts) {
    this.#reconcileBlockers += 1;
    const task = this.#reconcileChain.then(() => this.#reconcileOnce(facts));
    this.#reconcileChain = task.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await task;
    } finally {
      this.#reconcileBlockers -= 1;
    }
  }

  async #reconcileOnce(facts) {
    const inflight = this.#inflight;
    let confirmed;
    if (inflight) {
      inflight.invalidated = true;
      this.#epoch += 1;
      // Wait for physical completion. The single-flight lock is NOT
      // released here — the owning operation clears it, and
      // #reconcileBlockers keeps new operations rejected in between.
      // There is deliberately no timeout-based release: an unconfirmed
      // side effect must never be treated as finished.
      try {
        await inflight.promise;
      } catch {
        // The invalidated operation's own error is reported to its
        // caller; reconcile proceeds on fresh facts.
      }
      confirmed = await this.#readFactsOrLock("reconcile");
    } else if (facts === undefined) {
      confirmed = await this.#readFactsOrLock("reconcile");
    } else {
      confirmed = normalizeFacts(facts);
    }
    this.#applyReconciledFacts(confirmed);
    return this.getSetupModeStatus();
  }

  async #readFactsOrLock(stage) {
    try {
      return normalizeFacts(await this.#adapter.getFacts());
    } catch {
      this.#lastErrorCode = "facts_unavailable";
      this.#setState("RECOVERY_FAILED", { viaReconcile: true });
      throw new SetupModeError("facts_unavailable", { stage });
    }
  }

  // Apply reconciled facts, honoring the recovery lock: once locked in
  // RECOVERY_FAILED, only facts that *prove* a safe radio state — valid,
  // available, unlatched, and either a confirmed STA connection or a
  // confirmed active AP — release it. Benign-looking idle facts (no AP,
  // no STA) explicitly do not: that is exactly the unconfirmed shape.
  #applyReconciledFacts(confirmed) {
    if (this.#recoveryLock) {
      const provenSafe =
        confirmed.valid &&
        confirmed.available &&
        !isLatched(confirmed) &&
        (confirmed.staConfirmed === true || confirmed.apActive === true);
      if (!provenSafe) return;
      this.#recoveryLock = false;
    }
    const next = deriveStateFromFacts(confirmed);
    this.#setState(next, { viaReconcile: true });
  }

  enterSetupMode() {
    return this.#runExclusive("enter", async (epoch) => {
      const before = normalizeFacts(await this.#adapter.getFacts());
      this.#assertCurrent(epoch);
      const decision = evaluateEnter({ state: this.#state, facts: before });
      if (!decision.allowed) throw this.#deny(decision, "enter");
      if (decision.already) {
        if (this.#state === "NORMAL" && before.apActive) {
          // Facts prove the AP is already active (e.g. restored by the
          // adapter's own recovery): adopt, do not re-activate.
          this.#setState("SETUP_ACTIVE", { viaReconcile: true });
        }
        return this.getSetupModeStatus();
      }
      this.#transition("ENTERING_SETUP");
      try {
        await this.#adapter.activateSetupAp();
        this.#assertCurrent(epoch);
        const confirmed = normalizeFacts(await this.#adapter.getFacts());
        this.#assertCurrent(epoch);
        this.#assertConfirmable(confirmed, "enter-confirm");
        if (isLatched(confirmed)) {
          this.#transition("RECOVERY_FAILED");
          throw new SetupModeError("recovery_failed_latched", { stage: "enter-confirm" });
        }
        if (confirmed.apActive !== true) {
          this.#transition("NORMAL");
          throw new SetupModeError("activation_unconfirmed", { stage: "enter-confirm" });
        }
        this.#transition("SETUP_ACTIVE");
        return this.getSetupModeStatus();
      } catch (error) {
        throw await this.#settleAfterFailure(error, epoch, {
          fallbackCode: "activation_failed",
          stage: "enter",
        });
      }
    });
  }

  exitSetupMode() {
    return this.#runExclusive("exit", async (epoch) => {
      const before = normalizeFacts(await this.#adapter.getFacts());
      this.#assertCurrent(epoch);
      const decision = evaluateExit({ state: this.#state, facts: before });
      if (!decision.allowed) throw this.#deny(decision, "exit");
      if (decision.already) return this.getSetupModeStatus();
      this.#transition("EXITING_SETUP");
      try {
        await this.#adapter.deactivateSetupAp();
        this.#assertCurrent(epoch);
        const confirmed = normalizeFacts(await this.#adapter.getFacts());
        this.#assertCurrent(epoch);
        this.#assertConfirmable(confirmed, "exit-confirm");
        if (isLatched(confirmed)) {
          this.#transition("RECOVERY_FAILED");
          throw new SetupModeError("recovery_failed_latched", { stage: "exit-confirm" });
        }
        if (confirmed.apActive === true) {
          this.#transition("SETUP_ACTIVE");
          throw new SetupModeError("deactivation_unconfirmed", { stage: "exit-confirm" });
        }
        this.#transition("NORMAL");
        return this.getSetupModeStatus();
      } catch (error) {
        throw await this.#settleAfterFailure(error, epoch, {
          fallbackCode: "deactivation_failed",
          stage: "exit",
        });
      }
    });
  }

  connectWifi(credentials) {
    return this.#runExclusive("connect", async (epoch) => {
      if (
        !credentials ||
        typeof credentials.ssid !== "string" ||
        credentials.ssid.length === 0 ||
        typeof credentials.password !== "string"
      ) {
        throw new SetupModeError("invalid_request", { stage: "connect-validate" });
      }
      const before = normalizeFacts(await this.#adapter.getFacts());
      this.#assertCurrent(epoch);
      const decision = evaluateConnect({ state: this.#state, facts: before });
      if (!decision.allowed) throw this.#deny(decision, "connect");
      this.#transition("CONNECTING");
      try {
        const begun = await this.#adapter.beginConnect(credentials);
        this.#assertCurrent(epoch);
        const expectedGeneration = Number.isInteger(begun?.generation)
          ? begun.generation
          : null;
        const outcome = await this.#adapter.waitForConnectOutcome();
        this.#assertCurrent(epoch);
        const confirmed = normalizeFacts(await this.#adapter.getFacts());
        this.#assertCurrent(epoch);
        return this.#settleConnectOutcome(outcome?.outcome, confirmed, {
          expectedGeneration,
          outcomeGeneration: Number.isInteger(outcome?.generation)
            ? outcome.generation
            : null,
        });
      } catch (error) {
        throw await this.#settleAfterFailure(error, epoch, {
          fallbackCode: "connect_failed",
          stage: "connect",
        });
      }
    });
  }

  // Strict confirmation for a claimed successful connect. NORMAL is
  // declared only when ALL of the following hold on fresh facts:
  //   - outcome is "connected" for the generation this call began;
  //   - facts are valid, NM is available, no connect is still running,
  //     no latch is reported;
  //   - the adapter confirms a station connection (staConfirmed) and
  //     its reported device state, when present, is "connected";
  //   - the AP no longer owns the radio.
  // Absence of the AP, or an IPv4 address in facts, proves nothing here.
  #settleConnectOutcome(outcome, facts, { expectedGeneration, outcomeGeneration }) {
    if (outcome === "recovery_failed") {
      // Terminal for this controller lock: never downgraded to a
      // retryable failure merely because an AP happens to be active.
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_failed", { stage: "connect-outcome" });
    }
    if (isLatched(facts)) {
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_failed", { stage: "connect-outcome" });
    }
    if (outcome === "connected") {
      const generationOk =
        expectedGeneration !== null &&
        outcomeGeneration === expectedGeneration &&
        facts.connectGeneration === expectedGeneration;
      const deviceOk =
        facts.deviceState === null || facts.deviceState === DEVICE_STATE_CONNECTED;
      const staProven =
        generationOk &&
        facts.valid &&
        facts.available &&
        !facts.connecting &&
        facts.staConfirmed === true &&
        deviceOk;
      if (staProven && facts.apActive !== true) {
        this.#transition("NORMAL");
        return this.getSetupModeStatus();
      }
      // A "connected" claim we cannot prove: land only where facts
      // prove safety, otherwise fail closed.
      this.#transition(facts.apActive === true && facts.valid ? "SETUP_ACTIVE" : "RECOVERY_FAILED");
      throw new SetupModeError("connect_unconfirmed", { stage: "connect-outcome" });
    }
    if (outcome === "failed") {
      if (facts.valid && facts.apActive === true) {
        // Recovery confirmed the AP is active again; setup continues.
        this.#transition("SETUP_ACTIVE");
        throw new SetupModeError("connect_failed", { stage: "connect-outcome" });
      }
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_unconfirmed", { stage: "connect-outcome" });
    }
    // Unknown outcome: fail closed.
    this.#transition(facts.valid && facts.apActive === true ? "SETUP_ACTIVE" : "RECOVERY_FAILED");
    throw new SetupModeError("connect_outcome_unknown", { stage: "connect-outcome" });
  }

  // Single-flight serialization. A second enter/exit of the same type
  // coalesces onto the in-flight promise (idempotent) — but only while
  // that operation is not invalidated and no reconcile is pending; an
  // invalidated operation's result will be discarded, so joining it
  // must not look like success. Any other overlap rejects as busy.
  // Releasing the lock happens only when the owning operation has
  // physically settled; reconcile never releases it.
  #runExclusive(type, operation) {
    if (this.#reconcileBlockers > 0) {
      return Promise.reject(
        new SetupModeError("operation_busy", { stage: "reconcile-pending" }),
      );
    }
    if (this.#inflight) {
      if (
        this.#inflight.type === type &&
        COALESCABLE.has(type) &&
        !this.#inflight.invalidated
      ) {
        return this.#inflight.promise;
      }
      return Promise.reject(
        new SetupModeError("operation_busy", { stage: `${type}-dispatch` }),
      );
    }
    const epoch = this.#epoch;
    const task = (async () => operation(epoch))();
    const entry = { id: (this.#sequence += 1), type, promise: task, invalidated: false };
    this.#inflight = entry;
    const clear = () => {
      if (this.#inflight === entry) this.#inflight = null;
    };
    task.then(clear, clear);
    return task;
  }

  #deny(decision, stage) {
    const error = new SetupModeError(decision.code, { stage, from: this.#state });
    this.#lastErrorCode = error.code;
    this.#log("denied", { operation: stage, code: error.code, state: this.#state });
    if (decision.code === "recovery_failed_latched" && this.#state !== "RECOVERY_FAILED") {
      // The adapter latch is authoritative: adopt it rather than keep
      // claiming a state the radio layer has already given up on.
      this.#setState("RECOVERY_FAILED", { viaReconcile: true });
    }
    return error;
  }

  #assertConfirmable(facts, stage) {
    if (!facts.valid || !facts.available) {
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("facts_unavailable", { stage });
    }
  }

  // After an adapter failure mid-transition, re-read facts and land only
  // on a state the facts prove. If even the facts cannot be read, the
  // outcome is unknown and the controller fails closed (and locks).
  // A stale (invalidated) operation touches nothing: reconcile owns the
  // state and re-reads facts itself after physical completion.
  async #settleAfterFailure(error, epoch, { fallbackCode, stage }) {
    if (error instanceof SetupModeError && error.code === "stale_operation") {
      return error;
    }
    let code = error instanceof SetupModeError ? error.code : fallbackCode;
    if (error && typeof error.code === "string" && error.code === "connect_busy") {
      code = "connect_in_progress";
    }
    this.#lastErrorCode = code;
    this.#log("operation_failed", { operation: stage, code, state: this.#state });
    try {
      const facts = normalizeFacts(await this.#adapter.getFacts());
      if (epoch !== this.#epoch) {
        return new SetupModeError("stale_operation", { stage });
      }
      const next = deriveStateFromFacts(facts);
      // From a transitional state, derivation is a safe landing; from a
      // stable state it must not invent a transition, except adopting
      // the fail-closed RECOVERY_FAILED, which is always safe.
      if (
        this.#state === "ENTERING_SETUP" ||
        this.#state === "EXITING_SETUP" ||
        this.#state === "CONNECTING"
      ) {
        this.#setState(next, { viaReconcile: true });
      } else if (next === "RECOVERY_FAILED") {
        this.#setState(next, { viaReconcile: true });
      }
    } catch {
      if (epoch === this.#epoch) {
        this.#setState("RECOVERY_FAILED", { viaReconcile: true });
      }
    }
    return new SetupModeError(code, { stage });
  }

  #assertCurrent(epoch) {
    if (epoch !== this.#epoch) {
      throw new SetupModeError("stale_operation", { stage: "epoch-check" });
    }
  }

  #transition(to) {
    const from = this.#state;
    assertTransition(from, to);
    this.#setState(to);
    this.#log("transition", { from, to });
  }

  #setState(next, { viaReconcile = false } = {}) {
    if (next === "RECOVERY_FAILED") {
      // Any arrival in RECOVERY_FAILED engages the lock; it is released
      // only by #applyReconciledFacts on proven-safe facts.
      this.#recoveryLock = true;
    }
    if (next === this.#state) return;
    const from = this.#state;
    this.#state = next;
    this.#changedAt = this.#now();
    this.#log(viaReconcile ? "reconciled" : "transition", { from, to: next });
  }

  #log(event, fields) {
    // Fields are limited to state/operation/error-code by construction;
    // credentials and adapter payloads never reach the logger.
    try {
      this.#logger?.(event, fields);
    } catch {
      // Logging must never break state management.
    }
  }
}
