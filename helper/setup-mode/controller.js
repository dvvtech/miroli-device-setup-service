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
//  - A failed/unknown connect returns to SETUP_ACTIVE only with a
//    *confirmed AP recovery* for the current connect generation
//    (#confirmedApRecovery): valid, available, AP active, no connect
//    running, no STA claim, unlatched, connected device state when
//    reported. Mere AP presence never proves recovery completed.
//  - reconcile() invalidates an in-flight operation's *result* (epoch)
//    but never releases its single-flight lock: new operations stay
//    rejected until the old operation has physically finished and fresh
//    facts have been re-read and applied. A connect accepted by the
//    adapter is always drained (waitForConnectOutcome) before the
//    lock is released, even if its result was invalidated meanwhile.
//  - Once the controller enters RECOVERY_FAILED lock, an ordinary
//    reconcile cannot clear it; only facts proving a safe radio state
//    (confirmed STA or confirmed AP recovery under the same strict
//    conditions, valid, available, unlatched, not connecting) can.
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
  // RECOVERY_FAILED, only facts that *prove* a safe radio state release
  // it. Proof is strict in both shapes (F2):
  //  - STA: valid, available, unlatched, not connecting, staConfirmed,
  //    AP inactive, deviceState 100 when reported;
  //  - AP recovery: same base conditions plus apActive, staConfirmed
  //    false, deviceState 100 when reported (#confirmedApRecovery with
  //    no connect generation in scope — see below).
  // An active connect, contradictory facts (e.g. AP and STA both
  // claimed, or a device state other than connected), unavailable NM,
  // a latch, or benign idle facts (no AP, no STA) never release the
  // lock. Mere AP presence is not proof that recovery completed.
  #applyReconciledFacts(confirmed) {
    if (this.#recoveryLock) {
      const provenSta =
        confirmed.valid === true &&
        confirmed.available === true &&
        !isLatched(confirmed) &&
        confirmed.connecting === false &&
        confirmed.staConfirmed === true &&
        confirmed.apActive === false &&
        (confirmed.deviceState === null ||
          confirmed.deviceState === DEVICE_STATE_CONNECTED);
      // No connect attempt is in scope during a plain reconcile (an
      // in-flight one is awaited to physical completion above and its
      // outcome discarded), so the generation term is satisfied by
      // construction; every other AP-recovery condition still applies.
      const provenAp = this.#confirmedApRecovery(confirmed, true);
      if (!provenSta && !provenAp) return;
      this.#recoveryLock = false;
    }
    const next = deriveStateFromFacts(confirmed);
    this.#setState(next, { viaReconcile: true });
  }

  // The single predicate for a confirmed Setup AP recovery. All terms
  // must hold on the same fresh facts read:
  //  - structurally valid facts and NM available;
  //  - the AP is the active connection, no connect is still running,
  //    and no STA connection is claimed (AP + STA is contradictory);
  //  - no latch (retryBlocked / startupBlocked);
  //  - deviceState is the connected state (100) when reported;
  //  - the result belongs to the current connect generation: the
  //    generation this call began, the outcome's generation tag, and
  //    the facts' connectGeneration all agree. `generationOk === true`
  //    is passed only where no generation is in scope (reconcile).
  #confirmedApRecovery(facts, generationOk) {
    return (
      generationOk === true &&
      facts.valid === true &&
      facts.available === true &&
      facts.apActive === true &&
      facts.connecting === false &&
      facts.staConfirmed === false &&
      !isLatched(facts) &&
      (facts.deviceState === null || facts.deviceState === DEVICE_STATE_CONNECTED)
    );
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
    return this.#runConnect(credentials, null, null);
  }

  // Stage 2C-R1 two-phase connect: resolves { generation } ONLY after the
  // adapter's beginConnect has explicitly accepted the attempt
  // (accepted === true with an integer generation) — i.e. proven
  // acceptance, never a timer guess. Rejects with the pre-begin refusal
  // (busy/policy/latch/unavailable) when no attempt was started. The
  // physical operation keeps running inside the same single-flight task
  // after acceptance resolves; its outcome is observed via
  // getSetupModeStatus()/adapter status, exactly as with connectWifi().
  // Acceptance failure after begin (garbled generation) rejects without
  // cancelling the drained background attempt.
  //
  // Stage 2C-R2 (F4) cancellation boundary: callers may pass
  // { acceptanceToken } — a caller-owned mutable token
  // { cancelled, beginCalled }. The token is inspected in the SAME
  // synchronous tick that invokes adapter.beginConnect(): if cancelled
  // before that tick, the operation aborts with acceptance_cancelled
  // and beginConnect is never called (no late radio effect, ever). In
  // that same tick the SMC sets token.beginCalled = true immediately
  // before invoking beginConnect, so a caller racing a deadline can
  // reliably distinguish "cancelled before begin" (safe refusal) from
  // "begin in flight, result unknown" (honest uncertainty). Once
  // beginCalled, cancellation has no effect: the accepted physical
  // attempt always runs to settlement under the single-flight lock —
  // the lock is never released by a timer.
  connectWifiAccepted(credentials, { acceptanceToken = null } = {}) {
    let notifyBegun;
    const begunPromise = new Promise((resolve) => { notifyBegun = resolve; });
    const task = this.#runConnect(credentials, notifyBegun, acceptanceToken);
    // If the operation ends without a proven begin, the acceptance
    // promise settles with that same error. Handlers are attached here
    // so neither promise can surface as unhandled when a caller stops
    // waiting after acceptance (the task itself is consumed by settle).
    return Promise.race([
      begunPromise,
      task.then(
        () => { throw new SetupModeError("connect_failed", { stage: "connect-begin" }); },
        (error) => { throw error; },
      ),
    ]);
  }

  #runConnect(credentials, notifyBegun, acceptanceToken) {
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
        // Stage 2C-R2 (F4) atomic cancellation boundary: no await
        // between this check, the beginCalled mark, and the
        // beginConnect invocation below, so no timer/deadline callback
        // can interleave — either the token was cancelled first (abort,
        // beginConnect never runs) or begin is already in flight when
        // any later cancellation arrives (observed via beginCalled).
        if (acceptanceToken?.cancelled) {
          throw new SetupModeError("acceptance_cancelled", { stage: "connect-acceptance" });
        }
        if (acceptanceToken) acceptanceToken.beginCalled = true;
        const begun = await this.#adapter.beginConnect(credentials);
        // Only an explicitly accepted attempt counts as begun. Anything
        // else (accepted !== true, missing/garbled result) started no
        // background operation to wait for and is not a success path;
        // #settleAfterFailure lands on facts-proven state as usual.
        if (begun?.accepted !== true) {
          throw new SetupModeError("connect_failed", { stage: "connect-begin" });
        }
        const expectedGeneration = Number.isInteger(begun.generation)
          ? begun.generation
          : null;
        // Stage 2C-R1: proven acceptance point. Generation is required:
        // a garbled begun result cannot notify (acceptance then rejects
        // from the task's own settlement) but the drained physical
        // attempt below still runs to completion under the lock.
        if (notifyBegun && expectedGeneration !== null) {
          notifyBegun({ generation: expectedGeneration });
        }
        // Deliberately no epoch check between beginConnect() and
        // waitForConnectOutcome(): if reconcile() invalidated this
        // result meanwhile, the background attempt it accepted is
        // still physically running and must be drained to completion
        // before the single-flight lock is released. The stale check
        // after the wait discards the outcome for this caller, while
        // reconcile (awaiting this operation) re-reads fresh facts.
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
  //
  // Every branch that may land in SETUP_ACTIVE goes through the single
  // #confirmedApRecovery predicate (current generation included): a
  // structurally valid-but-unavailable NM, a still-running connect, a
  // claimed STA connection, a latch, a non-connected device state, or
  // a stale generation all fail closed to RECOVERY_FAILED (locked).
  #settleConnectOutcome(outcome, facts, { expectedGeneration, outcomeGeneration }) {
    if (outcome === "recovery_failed") {
      // Terminal for this controller lock: always RECOVERY_FAILED,
      // never downgraded to a retryable failure merely because an AP
      // happens to be active — even a fully confirmed-looking one.
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_failed", { stage: "connect-outcome" });
    }
    if (isLatched(facts)) {
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_failed", { stage: "connect-outcome" });
    }
    const generationOk =
      expectedGeneration !== null &&
      outcomeGeneration === expectedGeneration &&
      facts.connectGeneration === expectedGeneration;
    const apRecovery = this.#confirmedApRecovery(facts, generationOk);
    if (outcome === "connected") {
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
      // A "connected" claim we cannot prove: land in SETUP_ACTIVE only
      // on a confirmed AP recovery for this generation, else fail closed.
      this.#transition(apRecovery ? "SETUP_ACTIVE" : "RECOVERY_FAILED");
      throw new SetupModeError("connect_unconfirmed", { stage: "connect-outcome" });
    }
    if (outcome === "failed") {
      if (apRecovery) {
        // Recovery confirmed the AP is active again for this
        // generation; setup continues and a retry is permitted.
        this.#transition("SETUP_ACTIVE");
        throw new SetupModeError("connect_failed", { stage: "connect-outcome" });
      }
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_unconfirmed", { stage: "connect-outcome" });
    }
    // Unknown outcome: SETUP_ACTIVE only on confirmed AP recovery.
    this.#transition(apRecovery ? "SETUP_ACTIVE" : "RECOVERY_FAILED");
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
