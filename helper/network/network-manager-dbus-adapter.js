import {
  NmDbusClient, NmDbusUnavailableError,
} from "./nm-dbus-client.js";
import { TryConnector } from "./try-connect.js";
import {
  readApUuidAnchor, restoreSetupAp, reconcileStartup,
} from "./setup-ap.js";

const WIFI_DEVICE_TYPE = 2;
const ACTIVATED = 2;

function radioDisabled() {
  const error = new Error("Radio mutations are not enabled in the read-only D-Bus adapter");
  error.code = "radio_mutations_disabled";
  return error;
}

function decodeSsid(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array
    ? Buffer.from(value)
    : Array.isArray(value) ? Buffer.from(value.map((n) => Number(n) & 0xff)) : null;
  return bytes ? bytes.toString("utf8") : "";
}

// NM80211ApSecurityFlags key-management bits (cipher bits are ignored here:
// they never determine the authentication type on their own).
const KEY_MGMT_PSK = 0x100;
const KEY_MGMT_802_1X = 0x200;
const KEY_MGMT_SAE = 0x400;
// Key-management bits this classifier understands. Anything else at or above
// 0x100 (OWE 0x800, OWE transition 0x1000, EAP Suite-B 192 0x2000, future bits)
// is an unknown authentication mode; the low byte holds cipher bits only.
const KEY_MGMT_KNOWN_MASK = KEY_MGMT_PSK | KEY_MGMT_802_1X | KEY_MGMT_SAE;
const KEY_MGMT_REGION_MASK = ~0xff;
// NM80211ApFlags.
const AP_FLAG_PRIVACY = 0x1;

/**
 * Classify an AP from WpaFlags/RsnFlags key-management bits plus the Privacy
 * flag. WPA and RSN bits are considered together; WEP is Privacy with no
 * WPA/RSN key management. Labels are the UI strings (see api-server allowlist).
 */
export function securityLabel({ wpaFlags = 0, rsnFlags = 0, flags = 0 } = {}) {
  const wpa = Number(wpaFlags) || 0;
  const rsn = Number(rsnFlags) || 0;
  if (((wpa | rsn) & KEY_MGMT_REGION_MASK & ~KEY_MGMT_KNOWN_MASK) !== 0) return "Unknown";
  if ((wpa | rsn) & KEY_MGMT_802_1X) return "WPA-Enterprise";
  if (rsn & KEY_MGMT_SAE && (wpa | rsn) & KEY_MGMT_PSK) return "WPA2/WPA3";
  if ((wpa | rsn) & KEY_MGMT_SAE) return "WPA3-SAE";
  if (rsn & KEY_MGMT_PSK) return "WPA2-PSK";
  if (wpa & KEY_MGMT_PSK) return "WPA1-PSK";
  if (Number(flags) & AP_FLAG_PRIVACY) return "WEP";
  return "Open";
}

/**
 * Read-only NetworkManager adapter for the helper (stage 2).
 * getStatus/scanWifi only; every mutation is rejected here and, in the helper
 * service, again by the mock-only mutation gate.
 */
export class NetworkManagerDbusAdapter {
  #client;
  #interfaceName;
  #connector = null;
  #currentAttempt = null;
  #currentRecovery = null;
  #inSetupSession = false;
  #setupAp = null;
  #logger = null;

  constructor({
    client = new NmDbusClient(), interfaceName = "wlan0", enableTryConnect = false,
    tryConnectOptions = {}, setupAp = null, logger = null,
  } = {}) {
    this.#client = client;
    this.#interfaceName = interfaceName;
    this.#setupAp = setupAp;
    this.#logger = logger;
    // Stage 3/4 code stays inert until explicitly enabled (gate 1B before real
    // radio use); the wire protocol does not expose tryConnect yet.
    if (enableTryConnect) {
      this.#connector = new TryConnector({ client, logger, ...tryConnectOptions });
    }
  }

  async #expectedApUuid() {
    if (!this.#setupAp) return null;
    if (this.#setupAp.expectedApUuid) return this.#setupAp.expectedApUuid;
    if (this.#setupAp.anchorPath) return readApUuidAnchor({ anchorPath: this.#setupAp.anchorPath });
    return null;
  }

  /** AP recovery after a failed attempt: delete verified temp, restore AP. Never throws. */
  #recoverAfterFailure(error, ssid) {
    if (!this.#setupAp || !error?.tempPath) return null;
    const recovery = (async () => {
      try {
        const expectedApUuid = await this.#expectedApUuid();
        const restored = await restoreSetupAp({
          client: this.#client,
          expectedApUuid,
          temp: { path: error.tempPath, expectedUuid: error.attemptUuid ?? null, expectedSsid: ssid },
          interfaceName: this.#interfaceName,
          ...(this.#setupAp.restoreOptions ?? {}),
          logger: this.#logger,
        });
        this.#inSetupSession = true;
        return restored;
      } catch (recoveryError) {
        this.#logger?.warn?.("AP recovery after failed attempt did not complete",
          { code: recoveryError?.code, stage: recoveryError?.stage });
        return { restored: false, error: recoveryError };
      }
    })();
    this.#currentRecovery = recovery;
    recovery.finally(() => {
      if (this.#currentRecovery === recovery) this.#currentRecovery = null;
    });
    return recovery;
  }

  /** Internal/testing hook: promise of the running AP recovery, or null. */
  waitForCurrentRecovery() {
    return this.#currentRecovery;
  }

  /** Startup/post-restart reconciliation (§2.4) using current NM facts only. */
  async reconcileOnStartup({ setupTriggered = false } = {}) {
    let expectedApUuid = null;
    try {
      expectedApUuid = await this.#expectedApUuid();
    } catch (error) {
      this.#logger?.warn?.("Setup AP anchor unavailable during reconciliation", { code: error?.code });
    }
    return reconcileStartup({
      client: this.#client,
      expectedApUuid,
      setupTriggered,
      wasInSetupSession: this.#inSetupSession,
      promoteTemp: this.#connector
        ? (input) => this.#connector.promoteExistingTemp(input) : null,
      restoreOptions: {
        interfaceName: this.#interfaceName,
        ...(this.#setupAp?.restoreOptions ?? {}),
        logger: this.#logger,
      },
      logger: this.#logger,
    });
  }

  /** Subscribe to NetworkManager restarts; returns unsubscribe. No-op without client support. */
  watchForNmRestart(callback) {
    if (typeof this.#client.watchNmRestarts !== "function") return () => {};
    return this.#client.watchNmRestarts(callback);
  }

  /**
   * Start a background connection attempt. Returns immediately once accepted;
   * a second call while one runs fails with code "connect_busy" (stage 6 maps
   * it to HTTP 409). Not reachable over the helper wire protocol yet.
   */
  tryConnect(credentials) {
    if (!this.#connector) throw radioDisabled();
    if (this.#currentAttempt) {
      const error = new Error("A connection attempt is already in progress");
      error.code = "connect_busy";
      throw error;
    }
    const attempt = this.#connector.run({ ...credentials, interfaceName: this.#interfaceName });
    this.#currentAttempt = attempt;
    this.#inSetupSession = true;
    const clear = () => { if (this.#currentAttempt === attempt) this.#currentAttempt = null; };
    attempt.then(
      () => { clear(); this.#inSetupSession = false; },
      (error) => {
        clear();
        // Stage 4: a failed attempt ends with verified AP recovery (temp
        // deletion is recovery's first step). Best-effort in the background.
        this.#recoverAfterFailure(error, credentials.ssid);
      },
    );
    // Avoid an unhandled rejection for the fire-and-forget background run;
    // callers/tests observe the outcome via waitForCurrentAttempt().
    attempt.catch(() => {});
    return { accepted: true };
  }

  /** Internal/testing hook: promise of the running attempt, or null. */
  waitForCurrentAttempt() {
    return this.#currentAttempt;
  }

  async #wifiDevice() {
    const devices = await this.#client.getDevices();
    const device = devices.find(
      (d) => d.interfaceName === this.#interfaceName && d.deviceType === WIFI_DEVICE_TYPE,
    ) ?? devices.find((d) => d.interfaceName === this.#interfaceName);
    if (!device) throw new NmDbusUnavailableError(`Wi-Fi device ${this.#interfaceName} not found`);
    return device;
  }

  async getStatus() {
    const device = await this.#wifiDevice();
    const actives = await this.#client.getActiveConnections();
    const active = actives.find((a) => (a.devices ?? []).includes(device.path)) ?? null;
    const activated = active?.state === ACTIVATED ? active : null;
    return {
      available: true,
      wifiState: device.mode === 3 ? "ap" : "managed",
      interface: device.interfaceName,
      activeConnection: activated?.uuid ?? null,
      ipv4Address: activated?.ipv4Addresses?.[0]?.address ?? null,
      deviceState: device.state,
      connecting: this.#currentAttempt !== null,
      apActive: activated?.id === "miroli-setup-ap",
    };
  }

  async scanWifi() {
    const device = await this.#wifiDevice();
    const paths = await this.#client.getAccessPointPaths(device.path);
    const networks = [];
    for (const path of paths) {
      const ap = await this.#client.getAccessPointProps(path);
      const ssid = decodeSsid(ap.ssidBytes);
      if (!ssid || /[\u0000-\u001f\u007f]/u.test(ssid)) continue;
      networks.push({
        ssid,
        signal: Number.isFinite(ap.strength) ? Math.max(0, Math.min(100, ap.strength)) : 0,
        security: securityLabel(ap),
      });
    }
    return networks;
  }

  async ensureSetupProfile() { throw radioDisabled(); }
  async beginConnect() { throw radioDisabled(); }
  async getOperationStatus() { throw radioDisabled(); }
  async rollback() { throw radioDisabled(); }
}
