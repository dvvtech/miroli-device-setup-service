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
  { ssid: "Example-Home", signal: 88, security: "WPA2" },
  { ssid: "Example-Guest", signal: 61, security: "WPA2" },
  { ssid: "Example-IoT", signal: 37, security: "WPA3" },
]);

export class MockNetworkManagerAdapter extends NetworkManagerAdapter {
  #scenario;
  #operations = new Map();
  #rollbackCount = 0;
  #operationStatusReadCount = 0;

  constructor({ scenario = "success" } = {}) {
    super();
    if (!MOCK_SCENARIOS.includes(scenario)) {
      throw new TypeError("Unknown mock scenario");
    }
    this.#scenario = scenario;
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
