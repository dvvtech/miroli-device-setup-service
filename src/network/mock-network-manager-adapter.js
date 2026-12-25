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
  // Mirrors the production TryConnector result { outcome: "connected",
  // tempDeleted: false }: the permanent connection is up but the temp
  // profile was not verifiably deleted, so the adapter must report the
  // fail-closed "recovery_failed" outcome and latch the retry block.
  "temp-delete-failed",
  // Mirrors a failed attempt whose AP recovery is NOT confirmed: the
  // adapter reports "recovery_failed" (never a retryable "failed") and
  // latches the retry block.
  "recovery-failed",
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
  // Latched on any "recovery_failed" outcome, exactly as in production:
  // further tryConnect calls fail with "connect_busy" for the lifetime of
  // this adapter instance and never consume a generation.
  #retryBlocked = false;
  // The mock starts in Setup AP mode (as the device does when setup begins):
  // getStatus() fields must agree with this state, not report a home
  // connection that was never made.
  #apActive = true;
  #wifiState = "ap";
  #activeConnection = "mock-setup-profile";
  #ipv4Address = "192.0.2.1";
  #tempDeleted;
  #connectDelayMs;
  #tryConnectCount = 0;

  constructor({ scenario = "success", connectDelayMs = 0, tempDeleted = true } = {}) {
    super();
    if (!MOCK_SCENARIOS.includes(scenario)) {
      throw new TypeError("Unknown mock scenario");
    }
    this.#scenario = scenario;
    this.#connectDelayMs = connectDelayMs;
    this.#tempDeleted = tempDeleted === true;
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
    if (this.#currentAttempt || this.#retryBlocked) {
      const error = new Error("A connection attempt is already in progress");
      error.code = "connect_busy";
      throw error;
    }
    this.#tryConnectCount += 1;
    const generation = ++this.#connectGeneration;
    this.#lastConnectOutcome = null;
    const scenario = this.#scenario;
    const delayMs = this.#connectDelayMs;
    const tempDeleted = this.#tempDeleted;
    const attempt = (async () => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (scenario === "temp-delete-failed") {
        return { outcome: "connected", tempDeleted: false, ipv4Address: "192.0.2.25" };
      }
      const failureByScenario = {
        "scan-error": "network_manager_unavailable",
        "wrong-password": "wrong_password",
        "network-unavailable": "network_not_found",
        "connect-error-rollback": "connection_failed",
        // The attempt fails and AP recovery is not confirmed (see the
        // rejection handler below): terminal outcome "recovery_failed".
        "recovery-failed": "connection_failed",
      };
      if (failureByScenario[scenario]) throw new MockNetworkError(failureByScenario[scenario]);
      if (scenario === "ipv4-missing") throw new MockNetworkError("ipv4_not_obtained");
      return { outcome: "connected", tempDeleted, ipv4Address: "192.0.2.25" };
    })();
    this.#currentAttempt = attempt;
    const clear = () => { if (this.#currentAttempt === attempt) this.#currentAttempt = null; };
    // Outcome is recorded before the busy slot is released, mirroring the
    // D-Bus adapter: a get-status after settlement always sees it. The
    // recording rules are the production ones: "connected" only on
    // outcome "connected" with tempDeleted === true; a connected result
    // without confirmed temp deletion is the fail-closed
    // "recovery_failed"; an ordinary failure in this mock always ends
    // with confirmed AP recovery, so it stays a retryable "failed" —
    // except the "recovery-failed" scenario, whose recovery is
    // unconfirmed by construction.
    const recordOutcome = (outcome) => {
      if (this.#connectGeneration !== generation) return;
      this.#lastConnectOutcome = outcome;
      if (outcome === "recovery_failed") this.#retryBlocked = true;
      if (outcome === "failed") {
        // Confirmed AP recovery: report the Setup AP connection again.
        this.#apActive = true;
        this.#wifiState = "ap";
        this.#activeConnection = "mock-setup-profile";
        this.#ipv4Address = "192.0.2.1";
      }
      if (outcome === "connected") {
        this.#apActive = false;
        this.#wifiState = "managed";
        this.#activeConnection = "mock-home-profile";
        this.#ipv4Address = "192.0.2.10";
      }
      if (outcome === "recovery_failed") {
        // Fail-closed: recovery is unconfirmed, so claim neither the AP
        // nor a home connection (nulls, as in production getStatus() when
        // no connection is activated on the device).
        this.#apActive = false;
        this.#wifiState = "managed";
        this.#activeConnection = null;
        this.#ipv4Address = null;
      }
    };
    attempt.then(
      (result) => {
        if (result?.outcome === "connected" && result.tempDeleted === true) {
          recordOutcome("connected");
        } else if (result?.outcome === "connected") {
          recordOutcome("recovery_failed");
        } else {
          recordOutcome("failed");
        }
        clear();
      },
      () => {
        recordOutcome(scenario === "recovery-failed" ? "recovery_failed" : "failed");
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
    // Same significant field set as the production D-Bus adapter's
    // getStatus() (helper/network/network-manager-dbus-adapter.js).
    return {
      available: true,
      wifiState: this.#wifiState,
      interface: "wlan0",
      activeConnection: this.#activeConnection,
      ipv4Address: this.#ipv4Address,
      // DISCONNECTED (30) only for fail-closed recovery_failed, where no
      // connection is activated; Setup AP and connected are ACTIVATED (100).
      deviceState: this.#lastConnectOutcome === "recovery_failed" ? 30 : 100,
      connecting: this.#currentAttempt !== null,
      connectGeneration: this.#connectGeneration,
      connectOutcome: this.#lastConnectOutcome,
      apActive: this.#apActive,
      // Mock parity with production getStatus(): the mock AP is by
      // construction the anchored one whenever it is active.
      apVerified: this.#apActive,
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
      // Legacy operation contract mirrors the production rule: a
      // connected operation requires confirmed temp deletion — without
      // it the operation must not report "connected".
      success: this.#tempDeleted
        ? { state: "connected", ipv4Address: "192.0.2.25" }
        : { state: "failed", error: "connection_failed" },
      "scan-error": { state: "failed", error: "network_manager_unavailable" },
      "network-manager-unavailable": { state: "failed", error: "network_manager_unavailable" },
      "wrong-password": { state: "failed", error: "wrong_password" },
      "network-unavailable": { state: "failed", error: "network_not_found" },
      "ipv4-missing": { state: "connected" },
      "connect-error-rollback": { state: "failed", error: "connection_failed" },
      "temp-delete-failed": { state: "failed", error: "connection_failed" },
      "recovery-failed": { state: "failed", error: "connection_failed" },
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
