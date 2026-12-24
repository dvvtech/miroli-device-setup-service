const TRANSITIONS = Object.freeze({
  NORMAL: new Set(["SETUP_STARTING"]),
  SETUP_STARTING: new Set(["SETUP_READY", "RECOVERY", "NORMAL"]),
  SETUP_READY: new Set(["CONNECT_REQUESTED", "NORMAL", "RECOVERY"]),
  CONNECT_REQUESTED: new Set(["CONNECTING", "SETUP_READY", "RECOVERY"]),
  // CONNECTING/CONNECTED/RECOVERY may start a fresh attempt: the helper
  // owns the in-flight attempt and reports busy until it settles, so the
  // API state machine must not wedge after a background attempt ends.
  CONNECTING: new Set(["CONNECTED", "RECOVERY", "CONNECT_REQUESTED"]),
  CONNECTED: new Set(["NORMAL", "SETUP_STARTING", "CONNECT_REQUESTED"]),
  RECOVERY: new Set(["SETUP_STARTING", "SETUP_READY", "NORMAL", "CONNECT_REQUESTED"]),
});

export class SetupStateTransitionError extends Error {
  constructor(from, to) {
    super(`Transition from ${from} to ${to} is not allowed`);
    this.name = "SetupStateTransitionError";
    this.code = "invalid_state_transition";
    this.from = from;
    this.to = to;
  }
}

export class SetupStateMachine {
  #state;
  #changedAt;

  constructor({ initialState = "NORMAL", now = () => Date.now() } = {}) {
    if (!Object.hasOwn(TRANSITIONS, initialState)) {
      throw new TypeError("Unknown initial state");
    }
    this.#state = initialState;
    this.#now = now;
    this.#changedAt = now();
  }

  #now;

  get state() {
    return this.#state;
  }

  snapshot() {
    return { state: this.#state, changedAt: this.#changedAt };
  }

  transition(nextState) {
    if (!Object.hasOwn(TRANSITIONS, nextState)) {
      throw new TypeError("Unknown target state");
    }
    if (!TRANSITIONS[this.#state].has(nextState)) {
      throw new SetupStateTransitionError(this.#state, nextState);
    }
    this.#state = nextState;
    this.#changedAt = this.#now();
    return this.snapshot();
  }
}
