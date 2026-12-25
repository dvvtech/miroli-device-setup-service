// Setup Mode Controller — Stage 1 core.
//
// Single authority for setup-mode state inside the Helper. It serializes
// enter / exit / connect operations (no operation ever runs in parallel
// with another), confirms every claimed state against fresh adapter
// facts, and fails closed: an unconfirmed outcome lands in
// RECOVERY_FAILED instead of being reported as success.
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

export class SetupModeController {
  #adapter;
  #state;
  #changedAt;
  #now;
  #logger;
  #epoch = 0;
  #sequence = 0;
  #inflight = null; // { id, type, promise }
  #lastErrorCode = null;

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
  // NetworkManager-restart path: it bumps the epoch so any still-running
  // operation's late result is discarded as stale and can no longer move
  // the state. It never activates anything — derivation is fact-only, so
  // a lost home network or a reboot derives NORMAL, not SETUP_ACTIVE.
  // The controller never clears a latch itself: RECOVERY_FAILED is left
  // only when the owning adapter's facts no longer report a latch.
  async reconcile(facts) {
    const confirmed = facts === undefined
      ? normalizeFacts(await this.#adapter.getFacts())
      : normalizeFacts(facts);
    this.#epoch += 1;
    this.#inflight = null;
    const next = deriveStateFromFacts(confirmed);
    this.#setState(next, { viaReconcile: true });
    return this.getSetupModeStatus();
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
        await this.#adapter.beginConnect(credentials);
        this.#assertCurrent(epoch);
        const outcome = await this.#adapter.waitForConnectOutcome();
        this.#assertCurrent(epoch);
        const confirmed = normalizeFacts(await this.#adapter.getFacts());
        this.#assertCurrent(epoch);
        return this.#settleConnectOutcome(outcome?.outcome, confirmed);
      } catch (error) {
        throw await this.#settleAfterFailure(error, epoch, {
          fallbackCode: "connect_failed",
          stage: "connect",
        });
      }
    });
  }

  #settleConnectOutcome(outcome, facts) {
    if (outcome === "connected" && facts.apActive !== true && !isLatched(facts)) {
      // Confirmed: station connection is up and the AP no longer owns the
      // radio. Only now may the setup session be declared over.
      this.#transition("NORMAL");
      return this.getSetupModeStatus();
    }
    if (isLatched(facts)) {
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_failed", { stage: "connect-outcome" });
    }
    if (outcome === "recovery_failed") {
      if (facts.apActive === true) {
        this.#transition("SETUP_ACTIVE");
        throw new SetupModeError("connect_failed", { stage: "connect-outcome" });
      }
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_unconfirmed", { stage: "connect-outcome" });
    }
    if (outcome === "failed") {
      if (facts.apActive === true) {
        // Recovery confirmed the AP is active again; setup continues.
        this.#transition("SETUP_ACTIVE");
        throw new SetupModeError("connect_failed", { stage: "connect-outcome" });
      }
      this.#transition("RECOVERY_FAILED");
      throw new SetupModeError("recovery_unconfirmed", { stage: "connect-outcome" });
    }
    // Unknown outcome: fail closed.
    this.#transition(facts.apActive === true ? "SETUP_ACTIVE" : "RECOVERY_FAILED");
    throw new SetupModeError("connect_outcome_unknown", { stage: "connect-outcome" });
  }

  // Single-flight serialization. A second enter/exit of the same type
  // coalesces onto the in-flight promise (idempotent); any other overlap
  // — including connect during enter/exit — is rejected as busy. Nothing
  // is queued: callers retry after the in-flight operation settles, which
  // keeps the state machine free of hidden pending intent.
  #runExclusive(type, operation) {
    if (this.#inflight) {
      if (this.#inflight.type === type && COALESCABLE.has(type)) {
        return this.#inflight.promise;
      }
      return Promise.reject(
        new SetupModeError("operation_busy", { stage: `${type}-dispatch` }),
      );
    }
    const epoch = this.#epoch;
    const task = (async () => operation(epoch))();
    const entry = { id: (this.#sequence += 1), type, promise: task };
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

  // After an adapter failure mid-transition, re-read facts and land only
  // on a state the facts prove. If even the facts cannot be read, the
  // outcome is unknown and the controller fails closed.
  async #settleAfterFailure(error, epoch, { fallbackCode, stage }) {
    if (error instanceof SetupModeError && error.code === "stale_operation") {
      return error; // reconcile() already owns the state; touch nothing.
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
      // stable state it must not invent a transition, except adopting the
      // latch (RECOVERY_FAILED), which is always safe.
      if (this.#state === "ENTERING_SETUP" || this.#state === "EXITING_SETUP" || this.#state === "CONNECTING") {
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
