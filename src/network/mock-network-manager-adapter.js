import { randomUUID } from "node:crypto";
import { NetworkManagerAdapter } from "./network-manager-adapter.js";

export const MOCK_SCENARIOS = Object.freeze([
  "success",
  "scan-error",
  "network-manager-unavailable",
  "wrong-password",
  "network-unavailable",
  "ipv4-missing",
  "connect-error-rollback",
]);

const SAMPLE_NETWORKS = Object.freeze([
  { ssid: "Example-Home", signal: 88, security: "WPA2-PSK" },
  { ssid: "Example-Guest", signal: 61, security: "WPA2/WPA3" },
  { ssid: "Example-IoT", signal: 37, security: "WPA3-SAE" },
]);

export class MockNetworkManagerAdapter extends NetworkManagerAdapter {
  #scenario;
  #operations = new Map();
  #rollbackCount = 0;
  #operationStatusReadCount = 0;
  #currentAttempt = null;
  // Same in-memory outcome contract as the D-Bus adapter (see there).
  #connectGeneration = 0;
  #lastConnectOutcome = null;
  #connectDelayMs;
  #tryConnectCount = 0;

  constructor({ scenario = "success", connectDelayMs = 0 } = {}) {
    super();
    if (!MOCK_SCENARIOS.includes(scenario)) {
      throw new TypeError("Unknown mock scenario");
    }
    this.#scenario = scenario;
    this.#connectDelayMs = connectDelayMs;
  }

  get tryConnectCount() {
    return this.#tryConnectCount;
  }

  /** Internal/testing hook: promise of the running background attempt, or null. */
  waitForCurrentAttempt() {
    return this.#currentAttempt;
  }

  /**
   * Background attempt with the same contract as the D-Bus adapter:
   * returns {accepted:true} immediately, a concurrent call fails with
   * "connect_busy", and the mutex is released when the attempt settles.
   * The outcome follows the configured scenario.
   */
  tryConnect() {
    if (this.#scenario === "network-manager-unavailable") {
      throw new MockNetworkError("network_manager_unavailable");
    }
    if (this.#currentAttempt) {
      const error = new Error("A connection attempt is already in progress");
      error.code = "connect_busy";
      throw error;
    }
    this.#tryConnectCount += 1;
    const generation = ++this.#connectGeneration;
    this.#lastConnectOutcome = null;
    const scenario = this.#scenario;
    const delayMs = this.#connectDelayMs;
    const attempt = (async () => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const failureByScenario = {
        "scan-error": "network_manager_unavailable",
        "wrong-password": "wrong_password",
        "network-unavailable": "network_not_found",
        "connect-error-rollback": "connection_failed",
      };
      if (failureByScenario[scenario]) throw new MockNetworkError(failureByScenario[scenario]);
      if (scenario === "ipv4-missing") throw new MockNetworkError("ipv4_not_obtained");
      return { outcome: "connected", ipv4Address: "192.0.2.25" };
    })();
    this.#currentAttempt = attempt;
    const clear = () => { if (this.#currentAttempt === attempt) this.#currentAttempt = null; };
    // Outcome is recorded before the busy slot is released, mirroring the
    // D-Bus adapter: a get-status after settlement always sees it.
    attempt.then(
      (result) => {
        if (this.#connectGeneration === generation) {
          this.#lastConnectOutcome = result?.outcome === "connected" ? "connected" : "failed";
        }
        clear();
      },
      () => {
        if (this.#connectGeneration === generation) this.#lastConnectOutcome = "failed";
        clear();
      },
    );
    attempt.catch(() => {});
    return { accepted: true };
  }

  setScenario(scenario) {
    if (!MOCK_SCENARIOS.includes(scenario)) {
      throw new TypeError("Unknown mock scenario");
    }
    this.#scenario = scenario;
  }

  get rollbackCount() {
    return this.#rollbackCount;
  }

  get operationStatusReadCount() {
    return this.#operationStatusReadCount;
  }

  async getStatus() {
    if (this.#scenario === "network-manager-unavailable") {
      throw new MockNetworkError("network_manager_unavailable");
    }
    return {
      available: true,
      wifiState: "managed",
      activeConnection: "mock-home-profile",
      ipv4Address: "192.0.2.10",
      connectGeneration: this.#connectGeneration,
      connectOutcome: this.#lastConnectOutcome,
    };
  }

  async scanWifi() {
    if (this.#scenario === "network-manager-unavailable") {
      throw new MockNetworkError("network_manager_unavailable");
    }
    if (this.#scenario === "scan-error") {
      throw new MockNetworkError("scan_failed");
    }
    if (this.#scenario === "network-unavailable") {
      return [];
    }
    return SAMPLE_NETWORKS.map((network) => ({ ...network }));
  }

  async ensureSetupProfile({ ssid, security }) {
    if (this.#scenario === "network-manager-unavailable") {
      throw new MockNetworkError("network_manager_unavailable");
    }
    return {
      id: "mock-setup-profile",
      ssid,
      security,
      autoconnect: false,
      active: false,
    };
  }

  async beginConnect({ ssid }) {
    if (this.#scenario === "network-manager-unavailable") {
      throw new MockNetworkError("network_manager_unavailable");
    }

    const id = randomUUID();
    this.#operations.set(id, { id, ssid, state: "connecting", scenario: this.#scenario });
    return { operationId: id, state: "connecting" };
  }

  async completeOperation(operationId) {
    const operation = this.#operations.get(operationId);
    if (!operation) throw new MockNetworkError("operation_not_found");
    if (operation.state !== "connecting") return this.#publicOperation(operation);

    const resultByScenario = {
      success: { state: "connected", ipv4Address: "192.0.2.25" },
      "scan-error": { state: "failed", error: "network_manager_unavailable" },
      "network-manager-unavailable": { state: "failed", error: "network_manager_unavailable" },
      "wrong-password": { state: "failed", error: "wrong_password" },
      "network-unavailable": { state: "failed", error: "network_not_found" },
      "ipv4-missing": { state: "connected" },
      "connect-error-rollback": { state: "failed", error: "connection_failed" },
    };
    Object.assign(operation, resultByScenario[operation.scenario]);
    return this.#publicOperation(operation);
  }

  async getOperationStatus(operationId) {
    this.#operationStatusReadCount += 1;
    const operation = this.#operations.get(operationId);
    if (!operation) {
      throw new MockNetworkError("operation_not_found");
    }
    return this.#publicOperation(operation);
  }

  async rollback(operationId) {
    this.#rollbackCount += 1;
    return { operationId, restored: true };
  }

  #publicOperation(operation) {
    const { id, state, ipv4Address, error } = operation;
    return { id, state, ...(ipv4Address ? { ipv4Address } : {}), ...(error ? { error } : {}) };
  }
}

export class MockNetworkError extends Error {
  constructor(code) {
    super("Mock NetworkManager operation failed");
    this.name = "MockNetworkError";
    this.code = code;
  }
}
