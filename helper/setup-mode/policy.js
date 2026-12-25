// Pure transition policy for the Setup Mode Controller.
//
// Policy functions are side-effect free and never see credentials: they
// reason only about the current state and normalized adapter facts.
// The controller (controller.js) is responsible for performing effects
// through the adapter port and for confirming outcomes against fresh
// facts before declaring a new state.
//
// Stage 1R ordering rule: protective checks (latch, fact validity,
// NM availability, active connect) always run BEFORE any idempotent
// success. Idempotent success is granted only when current facts prove
// the target condition (enter: AP active; exit: AP inactive) and the
// controller state agrees with those facts. Missing, malformed or
// unavailable facts are never treated as proof of a safe state.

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

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

// Facts are the subset of the existing NetworkManager adapter getStatus()
// surface that setup-mode decisions need, plus the adapter-owned latch
// flags. A facts object is `valid` only when every load-bearing field is
// present with the expected type; `available` must additionally be true
// for the facts to describe a reachable NM. Anything else (null, arrays,
// missing fields, wrong types, generation not a non-negative integer)
// normalizes to `valid: false` and must fail closed upstream.
export function normalizeFacts(raw = {}) {
  const facts = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  const boolOrAbsent = (v) => v === undefined || typeof v === "boolean";
  const valid =
    facts !== null &&
    typeof facts.available === "boolean" &&
    typeof facts.apActive === "boolean" &&
    typeof facts.connecting === "boolean" &&
    typeof facts.staConfirmed === "boolean" &&
    boolOrAbsent(facts.retryBlocked) &&
    boolOrAbsent(facts.startupBlocked) &&
    isNonNegativeInteger(facts.connectGeneration) &&
    (facts.deviceState === undefined || isNonNegativeInteger(facts.deviceState)) &&
    (facts.ipv4Address === undefined ||
      facts.ipv4Address === null ||
      (typeof facts.ipv4Address === "string" && facts.ipv4Address.length > 0));
  return Object.freeze({
    valid,
    available: facts?.available === true,
    apActive: facts?.apActive === true,
    connecting: facts?.connecting === true,
    // Adapter-computed proof of a confirmed station connection (see
    // controller.js / docs): the adapter, not this policy, owns the NM
    // criteria. Only a literal true counts.
    staConfirmed: facts?.staConfirmed === true,
    retryBlocked: facts?.retryBlocked === true,
    startupBlocked: facts?.startupBlocked === true,
    connectGeneration: isNonNegativeInteger(facts?.connectGeneration)
      ? facts.connectGeneration
      : null,
    deviceState: isNonNegativeInteger(facts?.deviceState) ? facts.deviceState : null,
    ipv4Address:
      typeof facts?.ipv4Address === "string" && facts.ipv4Address.length > 0
        ? facts.ipv4Address
        : null,
  });
}

export function isLatched(facts) {
  return facts.retryBlocked || facts.startupBlocked;
}

function denied(code, extra = {}) {
  return Object.freeze({ allowed: false, code, ...extra });
}
const ALLOWED = Object.freeze({ allowed: true, code: null });

// Shared protective prefix for every operation, in strict priority:
// latch (incl. controller RECOVERY_FAILED) > facts validity > NM
// availability. Returns a denial or null when the prefix passes.
function protectiveDenial(state, facts) {
  if (!isSetupModeState(state)) {
    return denied("invalid_state_transition", { from: state });
  }
  if (state === "RECOVERY_FAILED" || isLatched(facts)) {
    return denied("recovery_failed_latched");
  }
  if (!facts.valid) return denied("facts_unavailable");
  if (!facts.available) return denied("network_manager_unavailable");
  return null;
}

// Decision for enterSetupMode(). Idempotent success (`already`) requires
// the AP to be *currently proven active* by valid facts and no active
// connect; a controller state of SETUP_ACTIVE contradicted by facts is
// a mismatch, never a success.
export function evaluateEnter({ state, facts }) {
  const protective = protectiveDenial(state, facts);
  if (protective) return protective;
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (facts.apActive) {
    // Proven active AP: idempotent success from NORMAL (adopt) or
    // SETUP_ACTIVE (confirm). Controller state cannot be transitional
    // here because single-flight is held by the caller.
    if (state === "NORMAL" || state === "SETUP_ACTIVE") {
      return Object.freeze({ ...ALLOWED, already: true });
    }
    return denied("invalid_state_transition", { from: state });
  }
  if (state === "SETUP_ACTIVE") return denied("state_facts_mismatch", { from: state });
  if (state !== "NORMAL") return denied("invalid_state_transition", { from: state });
  return ALLOWED;
}

// Decision for exitSetupMode(). Idempotent success from NORMAL requires
// the AP to be *currently proven inactive*; NORMAL contradicted by an
// active AP is a mismatch. An unfinished connection is never
// interrupted by an exit request.
export function evaluateExit({ state, facts }) {
  const protective = protectiveDenial(state, facts);
  if (protective) return protective;
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (state === "NORMAL") {
    return facts.apActive
      ? denied("state_facts_mismatch", { from: state })
      : Object.freeze({ ...ALLOWED, already: true });
  }
  if (state !== "SETUP_ACTIVE") return denied("invalid_state_transition", { from: state });
  if (!facts.apActive) return denied("state_facts_mismatch", { from: state });
  return ALLOWED;
}

export function evaluateConnect({ state, facts }) {
  const protective = protectiveDenial(state, facts);
  if (protective) return protective;
  if (state === "CONNECTING" || facts.connecting) return denied("connect_in_progress");
  if (state !== "SETUP_ACTIVE") return denied("invalid_state_transition", { from: state });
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
// startup, NM-restart and Helper-restart paths. Invalid or unavailable
// facts derive RECOVERY_FAILED (fail closed) — never an optimistic
// NORMAL. Note what is absent: a lost home Wi-Fi network or an idle
// device derives NORMAL, never SETUP_ACTIVE — setup mode is entered
// only by an explicit command.
export function deriveStateFromFacts(facts) {
  if (!facts.valid || !facts.available) return "RECOVERY_FAILED";
  if (isLatched(facts)) return "RECOVERY_FAILED";
  if (facts.connecting) return "CONNECTING";
  if (facts.apActive) return "SETUP_ACTIVE";
  return "NORMAL";
}
