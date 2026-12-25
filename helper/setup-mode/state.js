// Setup Mode states and the transition table.
//
// This module is the single source of truth for the Setup Mode state
// vocabulary inside the Helper. The Web-side SetupStateMachine
// (src/setup/state-machine.js) describes the setup *session* presented to
// the user; it is not a competing authority for radio/setup-mode facts.
// See docs/architecture/setup-mode-controller.md for the mapping.

export const SETUP_MODE_STATES = Object.freeze([
  "NORMAL",
  "ENTERING_SETUP",
  "SETUP_ACTIVE",
  "CONNECTING",
  "EXITING_SETUP",
  "RECOVERY_FAILED",
]);

const TRANSITIONS = Object.freeze({
  NORMAL: Object.freeze(["ENTERING_SETUP", "RECOVERY_FAILED"]),
  ENTERING_SETUP: Object.freeze(["SETUP_ACTIVE", "NORMAL", "RECOVERY_FAILED"]),
  SETUP_ACTIVE: Object.freeze(["CONNECTING", "EXITING_SETUP", "RECOVERY_FAILED"]),
  // A confirmed successful connection ends the setup session: the station
  // connection displaces the AP on the single radio, which is verified
  // against adapter facts before NORMAL is declared. A failed connection
  // either returns to SETUP_ACTIVE (AP recovery confirmed) or locks in
  // RECOVERY_FAILED (recovery not confirmed).
  CONNECTING: Object.freeze(["NORMAL", "SETUP_ACTIVE", "RECOVERY_FAILED"]),
  EXITING_SETUP: Object.freeze(["NORMAL", "SETUP_ACTIVE", "RECOVERY_FAILED"]),
  // Terminal within a Helper process. The controller never clears the
  // recovery latch itself; only reconcile() adopting fresh facts from the
  // owning NM adapter (which keeps its own latch policy) can leave this
  // state, and a Helper restart re-derives state from NM facts.
  RECOVERY_FAILED: Object.freeze([]),
});

export function isSetupModeState(value) {
  return SETUP_MODE_STATES.includes(value);
}

export function allowedTransitions(state) {
  if (!isSetupModeState(state)) {
    throw new TypeError(`unknown setup mode state: ${String(state)}`);
  }
  return TRANSITIONS[state];
}

export function canTransition(from, to) {
  return isSetupModeState(from) && isSetupModeState(to) && TRANSITIONS[from].includes(to);
}
