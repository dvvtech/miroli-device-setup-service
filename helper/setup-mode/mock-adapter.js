// Mock adapter port for the Setup Mode Controller (Stage 1 tests only).
//
// Mirrors the small port the controller depends on:
//
//   getFacts()              -> { available, apActive, connecting,
//                                retryBlocked, startupBlocked, ipv4Address }
//   activateSetupAp()       -> facts after the call
//   deactivateSetupAp()     -> facts after the call
//   beginConnect(creds)     -> { accepted: true }   (credentials not retained)
//   waitForConnectOutcome() -> { outcome: "connected" | "failed" | "recovery_failed" }
//
// The production mapping onto NetworkManagerDbusAdapter is defined in
// docs/architecture/setup-mode-controller.md; it is intentionally not
// wired up in Stage 1. Failure injection is by public fields so tests can
// flip scenarios mid-flight (e.g. arm a gate promise, resolve it later).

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

  constructor({
    apActive = false,
    connecting = false,
    retryBlocked = false,
    startupBlocked = false,
    available = true,
    connectOutcome = "connected",
    // Failure / confirmation injection:
    failActivate = false,
    failDeactivate = false,
    failBeginConnect = false,
    activateApAfterCall = true,
    deactivateApAfterCall = true,
    connectSetsRetryBlocked = null, // null: derive from outcome
    activateGate = null, // optional promise awaited inside activateSetupAp
    deactivateGate = null,
    connectOutcomeGate = null,
    activateDelayMs = 0,
    deactivateDelayMs = 0,
    connectOutcomeDelayMs = 0,
  } = {}) {
    this.#facts = {
      available,
      apActive,
      connecting,
      retryBlocked,
      startupBlocked,
      ipv4Address: apActive ? "192.168.4.1" : null,
    };
    this.#connectOutcome = connectOutcome;
    this.failActivate = failActivate;
    this.failDeactivate = failDeactivate;
    this.failBeginConnect = failBeginConnect;
    this.activateApAfterCall = activateApAfterCall;
    this.deactivateApAfterCall = deactivateApAfterCall;
    this.connectSetsRetryBlocked = connectSetsRetryBlocked;
    this.activateGate = activateGate;
    this.deactivateGate = deactivateGate;
    this.connectOutcomeGate = connectOutcomeGate;
    this.activateDelayMs = activateDelayMs;
    this.deactivateDelayMs = deactivateDelayMs;
    this.connectOutcomeDelayMs = connectOutcomeDelayMs;
    this.calls = {
      getFacts: 0,
      activateSetupAp: 0,
      deactivateSetupAp: 0,
      beginConnect: 0,
      waitForConnectOutcome: 0,
    };
  }

  snapshot() {
    return { ...this.#facts };
  }

  // Test helper: mutate the simulated radio facts directly, e.g. to model
  // a home Wi-Fi outage, a reboot, or an externally cleared latch.
  setFacts(patch) {
    Object.assign(this.#facts, patch);
  }

  resetCounters() {
    for (const key of Object.keys(this.calls)) this.calls[key] = 0;
  }

  async getFacts() {
    this.calls.getFacts += 1;
    return this.snapshot();
  }

  async activateSetupAp() {
    this.calls.activateSetupAp += 1;
    if (this.activateGate) await this.activateGate;
    await delay(this.activateDelayMs);
    if (this.failActivate) throw adapterError("network_manager_unavailable");
    if (this.activateApAfterCall) {
      this.#facts.apActive = true;
      this.#facts.ipv4Address = "192.168.4.1";
    }
    return this.snapshot();
  }

  async deactivateSetupAp() {
    this.calls.deactivateSetupAp += 1;
    if (this.deactivateGate) await this.deactivateGate;
    await delay(this.deactivateDelayMs);
    if (this.failDeactivate) throw adapterError("network_manager_unavailable");
    if (this.deactivateApAfterCall) {
      this.#facts.apActive = false;
      this.#facts.ipv4Address = null;
    }
    return this.snapshot();
  }

  async beginConnect(_credentials) {
    // Credentials are deliberately not stored, logged, or echoed.
    this.calls.beginConnect += 1;
    if (this.#facts.connecting) throw adapterError("connect_busy");
    if (this.failBeginConnect) throw adapterError("network_manager_unavailable");
    if (this.#facts.retryBlocked || this.#facts.startupBlocked) {
      throw adapterError("connect_busy");
    }
    this.#facts.connecting = true;
    return { accepted: true };
  }

  async waitForConnectOutcome() {
    this.calls.waitForConnectOutcome += 1;
    if (this.connectOutcomeGate) await this.connectOutcomeGate;
    await delay(this.connectOutcomeDelayMs);
    this.#facts.connecting = false;
    const outcome = this.#connectOutcome;
    const latch = this.connectSetsRetryBlocked ?? outcome === "recovery_failed";
    if (outcome === "connected") {
      // The station connection displaced the AP on the single radio.
      this.#facts.apActive = false;
      this.#facts.ipv4Address = "192.168.0.10";
    } else if (outcome === "failed") {
      // Recovery restored the AP and confirmed it.
      this.#facts.apActive = true;
      this.#facts.ipv4Address = "192.168.4.1";
    } else if (outcome === "recovery_failed") {
      // Recovery could not be confirmed; nothing may be assumed active.
      this.#facts.apActive = false;
      this.#facts.ipv4Address = null;
    }
    if (latch) this.#facts.retryBlocked = true;
    return { outcome, ...this.snapshot() };
  }
}
