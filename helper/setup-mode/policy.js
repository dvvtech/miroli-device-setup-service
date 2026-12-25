// Pure transition policy for the Setup Mode Controller.
//
// Policy functions are side-effect free and never see credentials: they
// reason only about the current state and normalized adapter facts.
// The controller (controller.js) is responsible for performing effects
// through the adapter port and for confirming outcomes against fresh
// facts before declaring a new state.

import { canTransition, isSetupModeState } from "./state.js";

export class SetupModeError extends Error {
  constructor(code, { stage = null, from = null, to = null } = {}) {
    super(code);
    this.name = "SetupModeError";
    this.code = code;
    this.stage = stage;
    this.from = from;
    this.to = to;
  }
}

// Facts are the subset of the existing NetworkManager adapter getStatus()
// surface that setup-mode decisions need, plus the adapter-owned latch
// flags. Everything is strict-boolean: only literal `true` counts.
export function normalizeFacts(raw = {}) {
  const facts = raw ?? {};
  return Object.freeze({
    apActive: facts.apActive === true,
    connecting: facts.connecting === true,
    retryBlocked: facts.retryBlocked === true,
    startupBlocked: facts.startupBlocked === true,
    available: facts.available !== false,
  });
}

export function isLatched(facts) {
  return facts.retryBlocked || facts.startupBlocked;
}

function denied(code, extra = {}) {
  return Object.freeze({ allowed: false, code, ...extra });
}
const ALLOWED = Object.freeze({ allowed: true, code: null });

// Decision for enterSetupMode(). Idempotent success when already active is
// represented as allowed with `already` set so the controller can return
// the current status without touching the radio.
export function evaluateEnter({ state, facts }) {
  if (!isSetupModeState(state)) return denied("invalid_state_transition", { from: state });
  if (state === "SETUP_ACTIVE") return Object.freeze({ ...ALLOWED, already: true });
  if (state === "RECOVERY_FAILED" || isLatched(facts)) return denied("recovery_failed_latched");
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (state !== "NORMAL") return denied("invalid_state_transition", { from: state });
  if (!facts.available) return denied("network_manager_unavailable");
  if (facts.apActive) return Object.freeze({ ...ALLOWED, already: true });
  return ALLOWED;
}

export function evaluateExit({ state, facts }) {
  if (!isSetupModeState(state)) return denied("invalid_state_transition", { from: state });
  if (state === "NORMAL") return Object.freeze({ ...ALLOWED, already: true });
  if (state === "RECOVERY_FAILED" || isLatched(facts)) return denied("recovery_failed_latched");
  // An unfinished connection is never interrupted by an exit request; the
  // connect operation must first settle (connected, recovered, or latched).
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (state !== "SETUP_ACTIVE") return denied("invalid_state_transition", { from: state });
  if (!facts.available) return denied("network_manager_unavailable");
  return ALLOWED;
}

export function evaluateConnect({ state, facts }) {
  if (!isSetupModeState(state)) return denied("invalid_state_transition", { from: state });
  if (state === "RECOVERY_FAILED" || isLatched(facts)) return denied("recovery_failed_latched");
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (state !== "SETUP_ACTIVE") return denied("invalid_state_transition", { from: state });
  if (!facts.available) return denied("network_manager_unavailable");
  // The AP must be the confirmed active connection before a connect
  // attempt starts; entering CONNECTING on an assumption would strand the
  // recovery logic. The controller adopts SETUP_ACTIVE via reconcile()
  // when facts prove the AP active, so a mismatch here means "not ready".
  if (!facts.apActive) return denied("setup_ap_not_active");
  return ALLOWED;
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw new SetupModeError("invalid_state_transition", { from, to });
  }
}

// State derived from confirmed adapter facts. Used only by reconcile():
// startup, NM-restart and Helper-restart paths. Note what is absent: a
// lost home Wi-Fi network or an idle device derives NORMAL, never
// SETUP_ACTIVE — setup mode is entered only by an explicit command.
export function deriveStateFromFacts(facts) {
  if (isLatched(facts)) return "RECOVERY_FAILED";
  if (facts.connecting) return "CONNECTING";
  if (facts.apActive) return "SETUP_ACTIVE";
  return "NORMAL";
}
