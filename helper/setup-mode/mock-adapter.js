// Mock adapter port for the Setup Mode Controller (Stage 1 tests only).
//
// Mirrors the small port the controller depends on:
//
//   getFacts()              -> { valid-shaped facts: available, apActive,
//                                connecting, staConfirmed, retryBlocked,
//                                startupBlocked, connectGeneration,
//                                deviceState, ipv4Address }
//   activateSetupAp()       -> facts after the call
//   deactivateSetupAp()     -> facts after the call
//   beginConnect(creds)     -> { accepted: true, generation } (creds not retained)
//   waitForConnectOutcome() -> { outcome, generation, ...facts }
//
// `staConfirmed` is computed here the way the production adapter must
// compute it from getStatus(): a managed-mode device whose Activated
// (non-AP) connection owns the device with an IPv4 address and a
// connected device state — never from the mere absence of the AP and
// never from an IPv4 address alone.
//
// The production mapping onto NetworkManagerDbusAdapter is defined in
// docs/architecture/setup-mode-controller.md; it is intentionally not
// wired up in Stage 1. Failure injection is by public fields so tests can
// flip scenarios mid-flight (e.g. arm a gate promise, resolve it later).
// `maxConcurrentMutations` records the peak overlap of mutating calls
// (activate / deactivate / connect attempt) so tests can prove that no
// two radio mutations ever ran in parallel.

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function adapterError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

const delay = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export class MockSetupModeAdapter {
  #facts;
  #connectOutcome;
  #generation = 0;
  #activeMutations = 0;
  #connectInProgress = false;

  constructor({
    apActive = false,
    connecting = false,
    staConfirmed = false,
    deviceState = null,
    retryBlocked = false,
    startupBlocked = false,
    available = true,
    connectGeneration = 0,
    connectOutcome = "connected",
    // Failure / confirmation injection:
    failActivate = false,
    failDeactivate = false,
    failBeginConnect = false,
    activateApAfterCall = true,
    deactivateApAfterCall = true,
    connectStaConfirmed = true, // staConfirmed after a "connected" outcome
    connectSetsRetryBlocked = null, // null: derive from outcome
    activateGate = null, // optional promise awaited inside activateSetupAp
    deactivateGate = null,
    connectOutcomeGate = null,
    getFactsGate = null, // optional one-shot promise awaited by next getFacts()
    activateDelayMs = 0,
    deactivateDelayMs = 0,
    connectOutcomeDelayMs = 0,
  } = {}) {
    this.#generation = connectGeneration;
    this.#facts = {
      available,
      apActive,
      connecting,
      staConfirmed,
      retryBlocked,
      startupBlocked,
      connectGeneration,
      deviceState:
        deviceState ?? (apActive ? 100 : staConfirmed ? 100 : 30),
      ipv4Address: apActive ? "192.168.4.1" : staConfirmed ? "192.168.0.10" : null,
    };
    this.#connectOutcome = connectOutcome;
    this.failActivate = failActivate;
    this.failDeactivate = failDeactivate;
    this.failBeginConnect = failBeginConnect;
    this.activateApAfterCall = activateApAfterCall;
    this.deactivateApAfterCall = deactivateApAfterCall;
    this.connectStaConfirmed = connectStaConfirmed;
    this.connectSetsRetryBlocked = connectSetsRetryBlocked;
    this.activateGate = activateGate;
    this.deactivateGate = deactivateGate;
    this.connectOutcomeGate = connectOutcomeGate;
    this.getFactsGate = getFactsGate;
    this.getFactsError = null; // when set, getFacts() throws
    this.activateDelayMs = activateDelayMs;
    this.deactivateDelayMs = deactivateDelayMs;
    this.connectOutcomeDelayMs = connectOutcomeDelayMs;
    this.maxConcurrentMutations = 0;
    this.calls = {
      getFacts: 0,
      activateSetupAp: 0,
      deactivateSetupAp: 0,
      beginConnect: 0,
      waitForConnectOutcome: 0,
    };
  }

  #enterMutation() {
    this.#activeMutations += 1;
    this.maxConcurrentMutations = Math.max(
      this.maxConcurrentMutations,
      this.#activeMutations,
    );
  }

  #exitMutation() {
    this.#activeMutations = Math.max(0, this.#activeMutations - 1);
  }

  snapshot() {
    return { ...this.#facts, connectGeneration: this.#generation };
  }

  // Test helper: mutate the simulated radio facts directly, e.g. to model
  // a home Wi-Fi outage, a reboot, or an externally cleared latch.
  setFacts(patch) {
    Object.assign(this.#facts, patch);
    if (patch.connectGeneration !== undefined) this.#generation = patch.connectGeneration;
  }

  resetCounters() {
    for (const key of Object.keys(this.calls)) this.calls[key] = 0;
    this.maxConcurrentMutations = 0;
  }

  async getFacts() {
    this.calls.getFacts += 1;
    // Capture at call time: a gated read returns the facts as of the call,
    // which is what makes out-of-order reconciles observable in tests.
    const captured = this.snapshot();
    if (this.getFactsGate) {
      const gate = this.getFactsGate;
      this.getFactsGate = null;
      await gate;
    }
    if (this.getFactsError) throw this.getFactsError;
    return captured;
  }

  async activateSetupAp() {
    this.calls.activateSetupAp += 1;
    this.#enterMutation();
    try {
      if (this.activateGate) await this.activateGate;
      await delay(this.activateDelayMs);
      if (this.failActivate) throw adapterError("network_manager_unavailable");
      if (this.activateApAfterCall) {
        this.#facts.apActive = true;
        this.#facts.staConfirmed = false;
        this.#facts.deviceState = 100;
        this.#facts.ipv4Address = "192.168.4.1";
      }
      return this.snapshot();
    } finally {
      this.#exitMutation();
    }
  }

  async deactivateSetupAp() {
    this.calls.deactivateSetupAp += 1;
    this.#enterMutation();
    try {
      if (this.deactivateGate) await this.deactivateGate;
      await delay(this.deactivateDelayMs);
      if (this.failDeactivate) throw adapterError("network_manager_unavailable");
      if (this.deactivateApAfterCall) {
        this.#facts.apActive = false;
        this.#facts.staConfirmed = false;
        this.#facts.deviceState = 30;
        this.#facts.ipv4Address = null;
      }
      return this.snapshot();
    } finally {
      this.#exitMutation();
    }
  }

  async beginConnect(_credentials) {
    // Credentials are deliberately not stored, logged, or echoed.
    this.calls.beginConnect += 1;
    if (this.#facts.connecting) throw adapterError("connect_busy");
    if (this.failBeginConnect) throw adapterError("network_manager_unavailable");
    if (this.#facts.retryBlocked || this.#facts.startupBlocked) {
      throw adapterError("connect_busy");
    }
    this.#enterMutation();
    this.#connectInProgress = true;
    this.#generation += 1;
    this.#facts.connecting = true;
    this.#facts.staConfirmed = false;
    this.#facts.deviceState = 50;
    this.#facts.connectGeneration = this.#generation;
    return { accepted: true, generation: this.#generation };
  }

  async waitForConnectOutcome() {
    this.calls.waitForConnectOutcome += 1;
    try {
      if (this.connectOutcomeGate) await this.connectOutcomeGate;
      await delay(this.connectOutcomeDelayMs);
      this.#facts.connecting = false;
      const outcome = this.#connectOutcome;
      const latch = this.connectSetsRetryBlocked ?? outcome === "recovery_failed";
      if (outcome === "connected") {
        // The station connection displaced the AP on the single radio.
        this.#facts.apActive = false;
        this.#facts.staConfirmed = this.connectStaConfirmed;
        this.#facts.deviceState = this.connectStaConfirmed ? 100 : 30;
        this.#facts.ipv4Address = this.connectStaConfirmed ? "192.168.0.10" : null;
      } else if (outcome === "failed") {
        // Recovery restored the AP and confirmed it.
        this.#facts.apActive = true;
        this.#facts.staConfirmed = false;
        this.#facts.deviceState = 100;
        this.#facts.ipv4Address = "192.168.4.1";
      } else if (outcome === "recovery_failed") {
        // Recovery could not be confirmed; nothing may be assumed active.
        this.#facts.apActive = false;
        this.#facts.staConfirmed = false;
        this.#facts.deviceState = 30;
        this.#facts.ipv4Address = null;
      }
      if (latch) this.#facts.retryBlocked = true;
      return { outcome, generation: this.#generation, ...this.snapshot() };
    } finally {
      if (this.#connectInProgress) {
        this.#connectInProgress = false;
        this.#exitMutation();
      }
    }
  }
}
