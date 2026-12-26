import {
  NmDbusClient, NmDbusUnavailableError, DBUS_UNKNOWN_OBJECT_ERROR, dbusErrorNameOf,
} from "./nm-dbus-client.js";
import { TryConnector } from "./try-connect.js";
import {
  readApUuidAnchor, restoreSetupAp, reconcileStartup as reconcileStartupWithClient,
  findSetupApProfile, boundedCall, SETUP_AP_PROFILE_ID,
} from "./setup-ap.js";
import { isOwnTempProfile } from "./try-connect.js";
import { WifiSecurity, normalizeWifiSecurity } from "../../src/setup/wifi-security.js";

const WIFI_DEVICE_TYPE = 2;
const ACTIVATED = 2;

function radioDisabled() {
  const error = new Error("Radio mutations are not enabled in the read-only D-Bus adapter");
  error.code = "radio_mutations_disabled";
  return error;
}

const PERMANENT_MAY_REMAIN_CODES = new Set([
  "permanent_candidate_cleanup_failed",
  "permanent_creation_outcome_unknown",
]);

/**
 * True when a permanent candidate (autoconnect=true) may still exist in
 * NetworkManager after the attempt failed: the cleanup-failed /
 * creation-outcome-unknown codes, or the explicit flags the connector sets
 * alongside them. Such an outcome is fail-closed (recovery_failed): no AP
 * re-activation (it could tear down a working Wi-Fi connection) and no
 * delete by unverified path/UUID.
 */
export function permanentCandidateMayRemain(error) {
  return PERMANENT_MAY_REMAIN_CODES.has(error?.code)
    || error?.permanentMayRemain === true
    || error?.permanentOutcomeUnknown === true;
}

/**
 * Stage 4J (D9): bounded startup-readiness defaults. The readiness wait and
 * the reconciliation retries are also bounded by the attempt count below, so
 * startup can never loop forever. 30s of readiness polling covers a slow
 * NetworkManager start on the Pi while staying well inside systemd's usual
 * start timeout; a 5s per-probe bound matches the existing recovery call
 * timeout (DEFAULT_RECOVERY_CALL_TIMEOUT_MS in setup-ap.js).
 */
export const DEFAULT_STARTUP_READINESS_TIMEOUT_MS = 30_000;
export const DEFAULT_STARTUP_READINESS_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_STARTUP_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_STARTUP_RECONCILE_ATTEMPTS = 3;
export const DEFAULT_STARTUP_RECONCILE_RETRY_DELAY_MS = 1_000;

/**
 * D-Bus error names that confirm NetworkManager is simply not there yet
 * (stage 4J-R1). NmDbusClient wraps nearly every D-Bus failure into
 * NmDbusUnavailableError, so the wrapper class/code alone proves nothing
 * about transience: only the original wire error name does. ServiceUnknown /
 * NameHasNoOwner mean the NM name has no owner on the bus yet (NM still
 * starting); UnknownObject means the NM object itself is not on the bus yet.
 * Everything else — AccessDenied, UnknownMethod, InvalidArgs, NM-specific
 * errors, NoReply (unknown outcome, like a call timeout), and failures with
 * no typed D-Bus name at all — is unknown/permanent for startup purposes
 * and fails closed without retries. (The readiness probe phase is separate:
 * it treats any probe failure as "not ready yet" until its deadline, which
 * is what covers a system bus that is not up at all.)
 */
const TRANSIENT_DBUS_ERROR_NAMES = new Set([
  "org.freedesktop.DBus.Error.ServiceUnknown",
  "org.freedesktop.DBus.Error.NameHasNoOwner",
  DBUS_UNKNOWN_OBJECT_ERROR,
]);

/**
 * Transient-vs-permanent classification for startup reconciliation retries
 * (whitelist, fail-closed default): only confirmed NetworkManager
 * unavailability (by original D-Bus error name, see above) and a
 * not-yet-visible Wi-Fi device may resolve by waiting/retrying while NM
 * starts. Everything else is permanent for this startup sequence — anchor
 * problems (setup_ap_unavailable), ownership mismatches
 * (temp_profile_mismatch), ambiguous AP state (setup_ap_ambiguous),
 * a missing promoter, unknown codes, and plain errors.
 *
 * Two classes are excluded explicitly even if they carry a transient-looking
 * code: a timed-out D-Bus call (callTimeout) may still take effect late in
 * NM, so blindly retrying it is unsafe; and an outcome where a permanent
 * candidate may remain (permanentCandidateMayRemain) must never be retried,
 * or promotion could create a second permanent candidate.
 */
export function isTransientStartupReconciliationError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.callTimeout === true) return false;
  if (permanentCandidateMayRemain(error)) return false;
  if (error instanceof NmDbusUnavailableError || error.code === "network_manager_unavailable") {
    const name = error.dbusErrorName ?? dbusErrorNameOf(error);
    return name != null && TRANSIENT_DBUS_ERROR_NAMES.has(name);
  }
  return error.code === "wifi_device_not_found"
    || error.code === "wifi_device_unavailable";
}

/**
 * Strict AP-recovery success contract: only an explicit, complete result
 * counts as restored. `restored === true` alone is not enough — the AP
 * object path, its IPv4 address and the attempts used must be present, and
 * when the attempt had created a temp profile its verified deletion must be
 * confirmed too. null/undefined/{}/restored:false/anything malformed is
 * recovery_failed, never an optimistic success.
 */
export function isConfirmedApRecovery(result, { tempPath = null } = {}) {
  if (!result || typeof result !== "object") return false;
  if (result.restored !== true) return false;
  if (typeof result.apPath !== "string" || !result.apPath) return false;
  if (typeof result.ipv4Address !== "string" || !result.ipv4Address) return false;
  if (!Number.isInteger(result.attemptsUsed) || result.attemptsUsed < 1) return false;
  if (tempPath && result.tempDeleted !== true) return false;
  return true;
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
  // In-memory terminal outcome of the latest attempt, reported via the
  // existing get-status operation so the Web process can move its state
  // machine only after the full TryConnector contract succeeded. Cleared
  // synchronously when a new attempt is reserved, so a late read can never
  // attribute the previous attempt's outcome to the new one.
  #connectGeneration = 0;
  #lastConnectOutcome = null;
  // Latched on ANY recovery_failed terminal outcome (tempDeleted=false,
  // AP restore not explicitly confirmed, restore threw, or a permanent
  // candidate may remain in NetworkManager): the Setup AP was NOT
  // verifiably restored, so a retry must stay blocked
  // (connect_busy) for the lifetime of this helper process instead of
  // being released into a plain "failed" state. Survives Web restarts:
  // the helper is the source of truth, get-status keeps reporting it.
  #retryBlocked = false;
  // Set only when the entry point requires startup reconciliation before the
  // socket opens: tryConnect stays connect_busy until reconcileStartupOnce()
  // has confirmed a safe state (startup failure keeps it set; a successful
  // explicit re-check clears only this startup block, never #retryBlocked).
  #startupBlocked = false;
  #startupReconciled = false;
  #inSetupSession = false;
  #setupAp = null;
  #logger = null;
  // Stage 4J (D9): the single in-flight startup reconciliation (readiness
  // wait + bounded retries), or null. Concurrent callers share it instead of
  // running reconciliation in parallel.
  #startupReconciliation = null;
  #startupOptions;
  // D10: NetworkManager (re)appearance watch (client.watchNmRestarts) and
  // the single in-flight recovery run triggered by it, or null.
  #nmWatchUnsubscribe = null;
  #nmWatchPromise = null;
  #nmWatchGeneration = 0;
  // Stage 4K-F-R1: set when a watch (re)installation is requested while
  // a registration is still in flight. Consumed by exactly one retry
  // when that registration rejects, and cleared whenever a new attempt
  // starts — so a failure episode produces at most one retry per
  // explicit opportunity, never a loop.
  #nmWatchRetryRequested = false;
  #nmRecovery = null;
  #nmOwnerLost = false;
  #onNmInvalidated = null;
  #adapterClosed = false;
  // D10-R1: a forced reconciliation requested while a connect attempt
  // or its AP recovery owned the client. Coalesced flag (any number of
  // NM (re)appearance signals during one active operation produce one
  // forced run after the operation releases the client). Consumed only
  // when the forced run actually starts; dropped on shutdown or when
  // the ordinary #retryBlocked latch makes it meaningless.
  #pendingForcedReconciliation = false;
  // Stage 4K-C/F1 (D10-R2): trailing-edge NM (re)appearance during an
  // in-flight recovery run. A signal arriving after the current pass has
  // started reading NM facts (its first reconciliation attempt) is latched
  // here — coalesced to one flag — so #runNmRecovery loops into one more
  // forced pass instead of losing the signal. A verified owner change
  // also invalidates a readiness probe. Loss cancels the pending pass.
  #nmRecoveryRerunRequested = false;
  #nmRecoveryAttemptBaseline = 0;
  #startupAttemptCount = 0;
  // Stage 2A (Setup Mode Controller production adapter): the single
  // in-flight explicit Setup AP activate/deactivate operation, or null.
  // { type, physical } — `physical` settles only when the underlying
  // NetworkManager calls have actually settled (or the bounded
  // confirmation wait has concluded); it is never released merely because
  // a caller-visible wait hit operationTimeoutMs. While set, tryConnect,
  // the opposite setup operation and forced startup reconciliation are
  // all refused/deferred, so SMC, tryConnect, AP recovery and
  // reconciliation can never mutate the radio in parallel.
  #setupApOperation = null;
  // Stage 2A: physical completion record of the latest tryConnect attempt
  // ({ generation, outcome, promise }). `promise` never rejects and
  // resolves only after the attempt AND any AP recovery have settled and
  // the busy slot was released — unlike waitForCurrentAttempt(), whose
  // promise settles as soon as the connector itself finishes, before
  // recovery runs. `outcome` is written by recordOutcome for exactly this
  // generation, so a later attempt cannot rewrite it.
  #attemptDone = null;
  // Stage 2A: STA connection that owned wlan0 immediately before an
  // explicit Setup AP activation ({ path, uuid }), restored best-effort
  // after a later deactivation. In-memory only; never persisted.
  #previousStaConnection = null;
  // Stage 2A-R1 diagnostics: outcome of the last STA-restoration attempt
  // (null before any) and whether a restoration tail is physically
  // still running inside a Setup AP operation. Exposed via getFacts().
  #lastStaRestoreOutcome = null;
  #staRestorePending = false;
  // Advance synchronously on loss, replacement or appearance, before
  // waiting for recovery. STA restoration captures the generation before its
  // raw ActivateConnection; a change means any reply/poll snapshot from
  // the old incarnation is untrusted and only a fresh facts read may
  // confirm restoration. Waiters are resolved on advance so a restore
  // awaiting a call orphaned by client.close() (dbus-next disconnect
  // never settles pending calls) can abandon it instead of hanging.
  #nmGeneration = 0;
  #nmGenWaiters = new Set();
  // Stage 2B: optional listener notified (awaited, errors swallowed) once
  // an NM-restart recovery pass — including its forced startup
  // reconciliation — has settled, and likewise after a deferred forced
  // reconciliation triggered by an NM (re)appearance. The production
  // entrypoint uses it to re-reconcile the Setup Mode Controller on fresh
  // facts. Never invoked for the plain startup reconciliation (the
  // entrypoint reconciles the SMC explicitly there), never to activate
  // anything, and never allowed to break adapter recovery.
  #onNmRecoverySettled = null;
  #setupModeMutationsEnabled = false;
  #setupModeOptions;

  constructor({
    client = new NmDbusClient(), interfaceName = "wlan0", enableTryConnect = false,
    tryConnectOptions = {}, setupAp = null, logger = null,
    requireStartupReconciliation = false, startupOptions = {},
    enableSetupModeMutations = false, setupModeOptions = {},
  } = {}) {
    this.#client = client;
    this.#interfaceName = interfaceName;
    this.#setupAp = setupAp;
    this.#logger = logger;
    this.#startupBlocked = requireStartupReconciliation === true;
    const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
    this.#startupOptions = {
      readinessTimeoutMs: positive(startupOptions.readinessTimeoutMs, DEFAULT_STARTUP_READINESS_TIMEOUT_MS),
      readinessPollIntervalMs: positive(startupOptions.readinessPollIntervalMs, DEFAULT_STARTUP_READINESS_POLL_INTERVAL_MS),
      probeTimeoutMs: positive(startupOptions.probeTimeoutMs, DEFAULT_STARTUP_PROBE_TIMEOUT_MS),
      maxAttempts: Number.isInteger(startupOptions.maxAttempts) && startupOptions.maxAttempts >= 1
        ? startupOptions.maxAttempts : DEFAULT_STARTUP_RECONCILE_ATTEMPTS,
      retryDelayMs: positive(startupOptions.retryDelayMs, DEFAULT_STARTUP_RECONCILE_RETRY_DELAY_MS),
      sleep: typeof startupOptions.sleep === "function"
        ? startupOptions.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: typeof startupOptions.now === "function" ? startupOptions.now : () => Date.now(),
    };
    // Stage 2A: explicit Setup Mode primitives (activate/deactivate AP)
    // stay inert unless enabled here. The production entrypoint does not
    // enable them yet (Stage 2B wiring); getFacts() is read-only and
    // always available. Bounded-call defaults mirror setup-ap.js recovery.
    this.#setupModeMutationsEnabled = enableSetupModeMutations === true;
    {
      const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
      this.#setupModeOptions = {
        callTimeoutMs: positive(setupModeOptions.callTimeoutMs, 5_000),
        operationTimeoutMs: positive(setupModeOptions.operationTimeoutMs, 30_000),
        waitTimeoutMs: positive(setupModeOptions.waitTimeoutMs, 10_000),
        pollIntervalMs: positive(setupModeOptions.pollIntervalMs, 250),
        sleep: typeof setupModeOptions.sleep === "function"
          ? setupModeOptions.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: typeof setupModeOptions.now === "function" ? setupModeOptions.now : () => Date.now(),
      };
    }
    // Stage 3/4 code stays inert until explicitly enabled (gate 1B before real
    // radio use); when enabled, tryConnect is exposed over the wire protocol.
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

  #withCurrentOwner(operation) {
    return this.#client.withCurrentOwner ? this.#client.withCurrentOwner(operation) : operation();
  }

  /** AP recovery after a failed attempt: delete verified temp, restore AP. Never throws. */
  #recoverAfterFailure(error, ssid) {
    if (!this.#setupAp || !error?.tempPath) return null;
    const recovery = this.#withCurrentOwner(async () => {
      try {
        const expectedApUuid = await this.#expectedApUuid();
        // Optional injected restore (tests only; production config never sets
        // it) so recovery results can be driven by controlled promises.
        const restoreFn = typeof this.#setupAp.restoreSetupAp === "function"
          ? this.#setupAp.restoreSetupAp : restoreSetupAp;
        const restored = await restoreFn({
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
    });
    this.#currentRecovery = recovery;
    recovery.finally(() => {
      if (this.#currentRecovery === recovery) this.#currentRecovery = null;
      // D10-R1: AP recovery just released the client — a forced
      // reconciliation latched during attempt+recovery may now run
      // (the guard inside re-checks that the attempt slot is free too).
      this.#runPendingForcedReconciliationIfIdle();
    });
    return recovery;
  }

  /** Internal/testing hook: promise of the running AP recovery, or null. */
  waitForCurrentRecovery() {
    return this.#currentRecovery;
  }

  /**
   * Start a background connection attempt. Returns immediately once accepted;
   * a second call while one runs fails with code "connect_busy" (the HTTP API
   * maps it to 409). Exposed over the helper wire protocol as "try-connect".
   */
  /**
   * Authoritative check against NetworkManager's current (cached) AP list:
   * the client-supplied security mode is never trusted on its own. Any AP
   * broadcasting the SSID whose classified security equals the requested
   * mode (after allowing the legacy omitted-mode WPA2 default) passes; no
   * match — absent SSID, changed mode, or Unknown — fails closed with
   * "security_mismatch" before any profile is created. Only cached AP
   * properties are read (GetAccessPoints), never a fresh radio scan.
   */
  async #verifyApSecurity({ ssid, security }) {
    const mode = security === undefined ? WifiSecurity.WPA2_PSK : normalizeWifiSecurity(security);
    if (!mode) {
      const error = new Error("Unsupported Wi-Fi security mode");
      error.code = "unsupported_security";
      throw error;
    }
    if (typeof this.#client.getAccessPointPaths !== "function"
      || typeof this.#client.getAccessPointProps !== "function") {
      const error = new Error("NetworkManager access-point read is unavailable");
      error.code = "security_mismatch";
      throw error;
    }
    const device = await this.#wifiDevice();
    const paths = await this.#client.getAccessPointPaths(device.path);
    for (const path of paths) {
      const ap = await this.#client.getAccessPointProps(path);
      if (decodeSsid(ap.ssidBytes) !== ssid) continue;
      if (securityLabel(ap) === mode) return;
    }
    const error = new Error("Requested security mode does not match the network as seen by NetworkManager");
    error.code = "security_mismatch";
    throw error;
  }

  tryConnect(credentials) {
    if (!this.#connector) throw radioDisabled();
    if (this.#currentAttempt || this.#currentRecovery || this.#setupApOperation || this.#retryBlocked || this.#startupBlocked) {
      const error = new Error("A connection attempt is already in progress");
      error.code = "connect_busy";
      throw error;
    }
    // Reserve the busy slot synchronously (the async IIFE runs to its first
    // await before returning), then verify against NM's AP list and only
    // then start the connector. A verification failure rejects the attempt
    // promise before any profile exists, so AP recovery is not triggered.
    // The previous outcome is dropped here, before the helper answers
    // "accepted", so no later get-status can report it for this attempt.
    const generation = ++this.#connectGeneration;
    const nmGeneration = this.#nmGeneration;
    this.#lastConnectOutcome = null;
    // Stage 2A: physical-completion record for waitForConnectOutcome().
    // Replaces the previous attempt's record synchronously, so a waiter
    // can never be handed the previous generation's completion.
    let resolveDone;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    const done = { generation, nmGeneration, outcome: null, promise: donePromise, resolve: resolveDone };
    this.#attemptDone = done;
    const recordOutcome = (outcome) => {
      if (this.#connectGeneration !== generation) return;
      if (nmGeneration === this.#nmGeneration) {
        this.#lastConnectOutcome = outcome;
        done.outcome = outcome;
      }
      // ANY recovery_failed terminal outcome latches the retry block for
      // the lifetime of this helper process (tempDeleted=false, AP
      // restore not explicitly confirmed, restore threw, or a permanent
      // candidate may remain): the Setup AP
      // was not verifiably restored, so no later tryConnect may start —
      // even if the Web process restarted and lost its own state. This
      // runs before clear() releases the busy slot in every branch.
      if (outcome === "recovery_failed") this.#retryBlocked = true;
    };
    const attempt = this.#withCurrentOwner(async () => {
      await this.#verifyApSecurity(credentials);
      this.#assertCurrentNm(nmGeneration);
      return this.#connector.run({ ...credentials, interfaceName: this.#interfaceName });
    });
    this.#currentAttempt = attempt;
    this.#inSetupSession = true;
    const clear = () => {
      if (this.#currentAttempt === attempt) this.#currentAttempt = null;
      // Stage 2A: the attempt slot is released only after the outcome was
      // recorded and (in recovery branches) recovery settled — every
      // branch calls clear() at exactly that point, so resolving the
      // physical-completion record here never signals "done" early.
      if (this.#attemptDone === done) done.resolve({ generation, outcome: done.outcome });
      // D10-R1: the busy slot may just have been released (attempt done,
      // no recovery running in this branch) — start a latched forced
      // reconciliation if one was requested during the attempt.
      this.#runPendingForcedReconciliationIfIdle();
    };
    attempt.then(
      (result) => {
        if (result?.outcome === "connected" && result.tempDeleted === true) {
          // Full-success contract: promotion completed AND temp deleted.
          recordOutcome("connected");
        } else if (result?.outcome === "connected") {
          // tempDeleted=false: the permanent profile is up, but the temp
          // profile could not be verified/deleted (ownership mismatch) and
          // the Setup AP was NOT restored. This is neither success nor a
          // recovered failure: report recovery_failed and latch the retry
          // block. No AP recovery is attempted here — restoreSetupAp would
          // re-run the same ownership check and abort before activating
          // the AP anyway, and activating the AP blindly would tear down
          // the working permanent connection. The unverified temp profile
          // is deliberately left untouched.
          recordOutcome("recovery_failed");
        } else {
          recordOutcome("failed");
        }
        clear(); this.#inSetupSession = false;
      },
      (error) => {
        // F5: a permanent candidate may still exist in NetworkManager
        // (autoconnect=true). Fail closed WITHOUT running AP recovery:
        // activating the Setup AP could tear down an already-working Wi-Fi
        // connection, and the unverified candidate must not be deleted by
        // unverified path/UUID. recordOutcome latches #retryBlocked before
        // clear() releases the busy slot. Only code/stage are logged.
        if (permanentCandidateMayRemain(error)) {
          this.#logger?.warn?.("connection attempt failed with a possibly remaining permanent candidate; retry blocked",
            { code: error?.code, stage: error?.stage });
          recordOutcome("recovery_failed");
          clear();
          return;
        }
        // Stage 4: a failed attempt ends with verified AP recovery (temp
        // deletion is recovery's first step). The busy lock is held for the
        // whole recovery: #currentAttempt is released only once recovery
        // settles (restored or not), so a retry cannot start while Setup AP
        // restoration is still in flight. The outcome is recorded before
        // the lock is released, so get-status never misses it.
        const recovery = nmGeneration === this.#nmGeneration
          ? this.#recoverAfterFailure(error, credentials.ssid) : null;
        if (!recovery) {
          // Recovery could not even be launched (no Setup AP configured, or
          // no usable tempPath). If a temp profile was created for this
          // attempt (tempPath/attemptUuid evidence), the Setup AP state is
          // unconfirmed: fail closed instead of reporting a retryable
          // "failed". Pre-temp failures (security check, device lookup,
          // temp creation) never activated anything, so they stay "failed".
          const hadTemp = Boolean(error?.tempPath || error?.attemptUuid);
          recordOutcome(hadTemp ? "recovery_failed" : "failed");
          clear();
          return;
        }
        recovery.then(
          (restored) => {
            // F6: success only on an explicitly confirmed result (see
            // isConfirmedApRecovery); anything else is recovery_failed.
            // recordOutcome runs before clear(), so #retryBlocked is
            // latched before the busy slot is released.
            recordOutcome(isConfirmedApRecovery(restored, { tempPath: error?.tempPath ?? null })
              ? "failed" : "recovery_failed");
            clear();
          },
          () => { recordOutcome("recovery_failed"); clear(); },
        );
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

  // =====================================================================
  // Stage 2A: Setup Mode Controller production adapter port.
  //
  // These methods implement the port documented in
  // helper/setup-mode/mock-adapter.js on top of the existing adapter
  // state (latches, connect generation, single-flight slots) instead of
  // a parallel NetworkManager mechanism. They are not wired into the
  // production entrypoint or the wire protocol in Stage 2A.
  // =====================================================================

  #setupModeBusyError() {
    const error = new Error("A radio operation is already in progress");
    error.code = "connect_busy";
    return error;
  }

  #setupModeError(code, stage, message = code) {
    const error = new Error(message);
    error.code = code;
    error.stage = stage;
    return error;
  }

  /**
   * One strict radio read for SMC facts. The device must be the
   * configured interface AND a real Wi-Fi device (deviceType 2, no legacy
   * fallback); the Setup AP counts as active only when the Activated
   * connection on that device is the trusted AP profile (anchored UUID +
   * isSetupApProfile via findSetupApProfile) with an IPv4 address. An
   * AP-shaped active connection that cannot be verified that way is
   * ambiguous and throws (fail-closed) instead of being reported as
   * either active or absent. Any NetworkManager/anchor failure throws;
   * callers (SMC) land in RECOVERY_FAILED on unreadable facts.
   */
  async #readRadioFacts() {
    const generation = this.#nmGeneration;
    this.#assertCurrentNm(generation);
    const { callTimeoutMs } = this.#setupModeOptions;
    const devices = await boundedCall("get-facts", () => this.#client.getDevices(), callTimeoutMs);
    const device = (devices ?? []).find(
      (d) => d.interfaceName === this.#interfaceName && d.deviceType === WIFI_DEVICE_TYPE,
    );
    if (!device?.path) {
      throw new NmDbusUnavailableError(
        `Wi-Fi device ${this.#interfaceName} (deviceType ${WIFI_DEVICE_TYPE}) not found`,
      );
    }
    const actives = await boundedCall("get-facts", () => this.#client.getActiveConnections(), callTimeoutMs);
    const onDevice = (actives ?? []).filter(
      (a) => Array.isArray(a?.devices) && a.devices.includes(device.path),
    );
    const expectedApUuid = this.#setupAp ? await this.#expectedApUuid() : null;
    const apProfile = expectedApUuid
      ? await findSetupApProfile(this.#client, expectedApUuid, { callTimeoutMs })
      : null;
    const apUuidLc = expectedApUuid ? String(expectedApUuid).toLowerCase() : null;
    const isApCandidate = (a) => a?.id === SETUP_AP_PROFILE_ID
      || Boolean(apProfile && a?.connection === apProfile.path)
      || Boolean(apUuidLc && String(a?.uuid ?? "").toLowerCase() === apUuidLc);
    const working = (a) => a?.state === ACTIVATED && Boolean(a?.ipv4Addresses?.[0]?.address);
    const apConn = onDevice.find((a) => apProfile && a.connection === apProfile.path
      && apUuidLc && String(a?.uuid ?? "").toLowerCase() === apUuidLc && working(a)) ?? null;
    const ambiguous = onDevice.find((a) => isApCandidate(a) && a !== apConn);
    if (ambiguous) {
      throw this.#setupModeError("setup_ap_ambiguous", "verify-ap",
        "An AP-shaped active connection could not be verified against the anchored Setup AP UUID/device/IPv4");
    }
    const staCandidate = onDevice.find((a) => a?.state === ACTIVATED && !isApCandidate(a)) ?? null;
    // Adapter-computed STA proof (Stage 2A-R1, F3): every term must hold
    // on this same read — exactly one Activated non-AP connection on
    // this device, infrastructure mode (NM Wireless Mode 2) with
    // connected device state (100), IPv4 present, no AP owning the
    // device, and the active connection's profile strictly verified by
    // #verifyStaProfile. Absence of the AP or an IPv4 address alone
    // never counts; anything unverifiable is simply not STA-confirmed.
    const activatedNonAp = onDevice.filter(
      (a) => a?.state === ACTIVATED && !isApCandidate(a),
    );
    const verifiedSta = (!apConn && staCandidate && working(staCandidate)
      && activatedNonAp.length === 1 && activatedNonAp[0] === staCandidate
      && device.mode === 2 && device.state === 100
      && await this.#verifyStaProfile(staCandidate, expectedApUuid))
      ? staCandidate
      : null;
    this.#assertCurrentNm(generation);
    const staConfirmed = Boolean(verifiedSta);
    const facts = {
      available: true,
      apActive: Boolean(apConn),
      connecting: this.#currentAttempt !== null
        || this.#currentRecovery !== null
        || this.#setupApOperation !== null,
      staConfirmed,
      retryBlocked: this.#retryBlocked,
      startupBlocked: this.#startupBlocked,
      connectGeneration: this.#connectGeneration,
      // Stage 2A-R1 diagnostics (extra keys; SMC normalizeFacts ignores
      // them): distinguishes "AP deactivated" from "previous STA
      // restored" and exposes a still-running STA restoration tail.
      staRestoreOutcome: this.#lastStaRestoreOutcome,
      staRestorePending: this.#staRestorePending,
      nmGeneration: this.#nmGeneration,
      ...(Number.isInteger(device.state) ? { deviceState: device.state } : {}),
      ipv4Address: (apConn ?? staCandidate)?.ipv4Addresses?.[0]?.address
        ?? (onDevice.find((a) => a?.state === ACTIVATED)?.ipv4Addresses?.[0]?.address ?? null),
    };
    return {
      facts, device, apProfile, expectedApUuid, apConn,
      staCandidate: working(staCandidate) ? staCandidate : null,
      verifiedSta,
    };
  }

  /**
   * F3: strictly verify that an active connection's profile is a real
   * station (infrastructure) Wi-Fi profile for this device: type
   * 802-11-wireless, mode infrastructure, profile UUID equal to the
   * active connection's UUID, interface-name absent or exactly the
   * configured interface, and neither the trusted Setup AP profile nor
   * an own setup temp profile. A profile that cannot be read proves
   * nothing (false), never a confirmation.
   */
  async #verifyStaProfile(active, expectedApUuid) {
    const { callTimeoutMs } = this.#setupModeOptions;
    let settings;
    try {
      settings = await boundedCall("get-facts",
        () => this.#client.getProfileSettings(active.connection), callTimeoutMs);
    } catch (error) {
      this.#logger?.warn?.("active connection profile could not be verified as STA; not confirmed",
        { code: error?.code, stage: "get-facts" });
      return false;
    }
    const con = settings?.connection;
    const wireless = settings?.["802-11-wireless"];
    if (!con || con.type !== "802-11-wireless" || wireless?.mode !== "infrastructure") return false;
    const profileUuidLc = String(con.uuid ?? "").toLowerCase();
    const activeUuidLc = String(active?.uuid ?? "").toLowerCase();
    if (!profileUuidLc || !activeUuidLc || profileUuidLc !== activeUuidLc) return false;
    if (con["interface-name"] && con["interface-name"] !== this.#interfaceName) return false;
    if (con.id === SETUP_AP_PROFILE_ID) return false;
    if (expectedApUuid && profileUuidLc === String(expectedApUuid).toLowerCase()) return false;
    if (isOwnTempProfile(settings, { expectedUuid: String(con.uuid) })) return false;
    return true;
  }

  /** SMC port: confirmed radio facts (see #readRadioFacts). */
  async getFacts() {
    return (await this.#readRadioFacts()).facts;
  }

  /**
   * Run one explicit Setup AP mutation under the adapter-wide radio
   * serialization. The entry is reserved synchronously; a same-type call
   * joins the in-flight physical operation, the opposite type is refused
   * with connect_busy (never queued). The slot is cleared only when the
   * physical operation settles — the caller-visible promise races it
   * against operationTimeoutMs, so a timeout rejects that caller without
   * ever claiming the radio operation finished.
   */
  #runSetupApOperation(type, physicalFactory) {
    if (this.#setupApOperation) {
      if (this.#setupApOperation.type === type) {
        return this.#withOperationTimeout(this.#setupApOperation);
      }
      throw this.#setupModeBusyError();
    }
    if (this.#currentAttempt || this.#currentRecovery
      || this.#startupReconciliation || this.#nmRecovery) {
      throw this.#setupModeBusyError();
    }
    const entry = { type, physical: null };
    this.#setupApOperation = entry;
    entry.physical = (async () => physicalFactory())();
    // NOTE: .then(clear, clear), not .finally(): the promise returned by
    // finally() would reject unhandled when the physical operation fails;
    // this derived promise always resolves (clear never throws).
    const clearEntry = () => {
      if (this.#setupApOperation === entry) this.#setupApOperation = null;
      // Stage 2A-R1: a forced reconciliation deferred while this physical
      // operation owned the radio may run only now that it has settled.
      this.#runPendingForcedReconciliationIfIdle();
    };
    entry.physical.then(clearEntry, clearEntry);
    return this.#withOperationTimeout(entry);
  }

  #withOperationTimeout(entry) {
    const { operationTimeoutMs } = this.#setupModeOptions;
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = this.#setupModeError("operation_timeout", entry.type,
          "Setup AP operation did not settle within its caller-visible bound; the physical operation may still be running");
        error.callTimeout = true;
        reject(error);
      }, operationTimeoutMs);
    });
    return Promise.race([entry.physical, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  #assertSetupModeOpen() {
    if (this.#adapterClosed) {
      throw new NmDbusUnavailableError("NetworkManager adapter is closed");
    }
    if (!this.#setupModeMutationsEnabled) throw radioDisabled();
  }

  /**
   * SMC port: activate the trusted Setup AP on wlan0. Idempotent when the
   * AP is already strictly active. The STA connection owning wlan0 (if
   * any) is remembered in memory for best-effort restoration on
   * deactivate; no profile is created, deleted or modified here — only
   * the anchored AP profile path is activated. The raw ActivateConnection
   * call is awaited to actual settlement before confirmation polling, so
   * the serialization slot cannot be released while NM may still be
   * acting on it.
   */
  async activateSetupAp() {
    this.#assertSetupModeOpen();
    if (this.#retryBlocked || this.#startupBlocked) {
      throw this.#setupModeError("recovery_failed_latched", "activate-ap",
        "Setup AP activation refused while a recovery/startup latch is set");
    }
    return this.#runSetupApOperation("activate", async () => {
      const before = await this.#readRadioFacts();
      if (before.apConn) {
        this.#inSetupSession = true;
        return before.facts;
      }
      if (!before.apProfile) {
        throw this.#setupModeError("setup_ap_unavailable", "find-ap",
          "Trusted Setup AP profile not found for the anchored UUID");
      }
      // Only a strictly verified STA (F3) is remembered for restoration;
      // an unverifiable active connection is never captured.
      if (before.verifiedSta) {
        this.#previousStaConnection = {
          path: before.verifiedSta.connection, uuid: before.verifiedSta.uuid,
        };
      }
      const activePath = await Promise.resolve()
        .then(() => this.#client.activateConnection(before.apProfile.path, before.device.path));
      this.#assertCurrentNm(before.facts.nmGeneration);
      await this.#waitForActivated(activePath, {
        connectionPath: before.apProfile.path,
        devicePath: before.device.path,
        uuid: before.apProfile.uuid,
        stage: "activate-ap",
      });
      this.#assertCurrentNm(before.facts.nmGeneration);
      this.#inSetupSession = true;
      return (await this.#readRadioFacts()).facts;
    });
  }

  /**
   * SMC port: deactivate the trusted Setup AP (and only it), then make
   * one best-effort attempt to restore the STA connection that owned
   * wlan0 before activation. Idempotent no-op when no trusted AP is
   * active — foreign connections are never deactivated, and an
   * unverifiable AP-shaped connection throws in #readRadioFacts before
   * anything is touched. A failed STA restoration does not fail the
   * deactivation (the AP is already gone); it is logged instead.
   */
  async deactivateSetupAp() {
    this.#assertSetupModeOpen();
    return this.#runSetupApOperation("deactivate", async () => {
      const before = await this.#readRadioFacts();
      if (!before.apConn) {
        return { ...before.facts, apDeactivated: false, staRestoreOutcome: "not-applicable" };
      }
      const { callTimeoutMs, waitTimeoutMs, pollIntervalMs, sleep, now } = this.#setupModeOptions;
      await Promise.resolve()
        .then(() => this.#client.deactivateConnection(before.apConn.path));
      const deadline = now() + waitTimeoutMs;
      for (;;) {
        this.#assertCurrentNm(before.facts.nmGeneration);
        const actives = await boundedCall("deactivate-ap",
          () => this.#client.getActiveConnections(), callTimeoutMs);
        this.#assertCurrentNm(before.facts.nmGeneration);
        const still = (actives ?? []).find(
          (a) => a?.connection === before.apProfile.path && a?.state === ACTIVATED
            && Array.isArray(a?.devices) && a.devices.includes(before.device.path),
        );
        if (!still) break;
        if (now() >= deadline) {
          throw this.#setupModeError("deactivation_unconfirmed", "deactivate-ap",
            "Setup AP still active after deactivation within the bounded wait");
        }
        await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
      }
      this.#inSetupSession = false;
      const staRestoreOutcome = await this.#restorePreviousSta(before);
      const facts = (await this.#readRadioFacts()).facts;
      // Explicit split (F2): apDeactivated proves only that the trusted
      // AP is gone; staRestoreOutcome says whether any STA came back.
      return { ...facts, apDeactivated: true, staRestoreOutcome };
    });
  }

  /**
   * Stage 2A-R1 (F1/F2): restore a station connection after the Setup AP
   * is confirmed gone. Never throws; the outcome string is recorded in
   * #lastStaRestoreOutcome and returned to the deactivate caller:
   *  - "restored"               remembered STA (same Helper process) back
   *  - "restored-saved"         after a restart, the single strictly
   *                             eligible saved autoconnect profile was
   *                             explicitly activated and confirmed
   *  - "restored-autoconnect"   NetworkManager's own autoconnect produced
   *                             a verified STA during the bounded wait
   *  - "no-eligible-saved-sta"  no remembered STA and no eligible saved
   *                             profile; nothing was activated by us
   *  - "ambiguous-saved-sta"    several eligible saved profiles; we
   *                             never guess one (NM autoconnect may act)
   *  - "restore-failed"         a restoration attempt was made and failed
   *
   * F1: the raw ActivateConnection call is awaited to its actual
   * settlement — deliberately NOT raced with boundedCall. A caller of
   * deactivateSetupAp() may still time out at the operation level, but
   * this physical function (and therefore the radio slot) only finishes
   * once NM has answered; a late success or rejection is observed here,
   * logged, and can never collide with a later radio operation. Stage
   * 2A-R2 adds the generation exception: if the NM incarnation changes
   * first (client dropped in #runNmRecovery), the orphaned raw result
   * is discarded untrusted and the decision is made from fresh facts
   * only — see #activateAndConfirmSta. If NM never answers and never
   * restarts, the slot stays occupied (blocked uncertainty,
   * fail-closed) instead of being released on a guess.
   */
  async #restorePreviousSta(before) {
    this.#staRestorePending = true;
    let outcome;
    try {
      const prev = this.#previousStaConnection;
      this.#previousStaConnection = null;
      outcome = prev?.path
        ? await this.#restoreRememberedSta(before, prev)
        : await this.#restoreSavedSta(before);
    } catch (error) {
      this.#logger?.warn?.("STA restoration did not complete; Setup AP deactivation already completed",
        { code: error?.code, stage: error?.stage ?? "restore-sta" });
      outcome = "restore-failed";
    } finally {
      this.#staRestorePending = false;
      this.#lastStaRestoreOutcome = outcome;
    }
    return outcome;
  }

  #advanceNmGeneration() {
    this.#nmGeneration += 1;
    const waiters = [...this.#nmGenWaiters];
    this.#nmGenWaiters.clear();
    for (const resolve of waiters) resolve(this.#nmGeneration);
  }

  #assertCurrentNm(generation) {
    if (this.#nmOwnerLost || generation !== this.#nmGeneration) {
      throw new NmDbusUnavailableError("NetworkManager owner unavailable or changed");
    }
  }

  /**
   * Stage 2A-R2: issue one raw ActivateConnection and confirm the STA
   * against the CURRENT NetworkManager incarnation. The raw call is
   * raced against an NM generation change: dbus-next never settles a
   * call orphaned by client.close(), and a reply generated by the old
   * incarnation can be delivered after the new owner appears, so a raw
   * success — or a confirmation poll straddling the restart — is never
   * trusted on its own. On any generation change the raw result is
   * discarded (and swallowed if it later rejects), NO second mutating
   * call is issued, and restoration is decided solely by
   * #confirmStaRestoredFresh. Same-generation success also ends with
   * that fresh confirmation, so `restored` always means verified
   * current facts.
   */
  async #activateAndConfirmSta({ path, uuid, devicePath, restoredOutcome }) {
    const generationAtStart = this.#nmGeneration;
    const raw = Promise.resolve()
      .then(() => this.#client.activateConnection(path, devicePath));
    let notify;
    const generationChanged = new Promise((resolve) => { notify = resolve; });
    this.#nmGenWaiters.add(notify);
    const raced = await Promise.race([
      raw.then(
        (activePath) => ({ ok: true, activePath }),
        (error) => ({ ok: false, error }),
      ),
      generationChanged.then(() => ({ generationChanged: true })),
    ]);
    this.#nmGenWaiters.delete(notify);
    if (raced.generationChanged) {
      this.#logger?.warn?.("NetworkManager generation changed during STA restoration; raw ActivateConnection result discarded, confirming on fresh facts only",
        { stage: "restore-sta" });
      raw.catch(() => {}); // late settlement is untrusted and swallowed
      return (await this.#confirmStaRestoredFresh(path, uuid)) ? restoredOutcome : "restore-failed";
    }
    if (!raced.ok) {
      this.#logger?.warn?.("STA activation call failed",
        { code: raced.error?.code, stage: "restore-sta" });
      if (this.#nmGeneration !== generationAtStart) {
        return (await this.#confirmStaRestoredFresh(path, uuid)) ? restoredOutcome : "restore-failed";
      }
      return "restore-failed";
    }
    try {
      await this.#waitForActivated(raced.activePath, {
        connectionPath: path, devicePath, uuid, stage: "restore-sta",
      });
    } catch (error) {
      this.#logger?.warn?.("STA activation could not be confirmed",
        { code: error?.code, stage: error?.stage ?? "restore-sta" });
      if (this.#nmGeneration !== generationAtStart) {
        return (await this.#confirmStaRestoredFresh(path, uuid)) ? restoredOutcome : "restore-failed";
      }
      return "restore-failed";
    }
    // A poll snapshot generated by the old incarnation may have been
    // delivered after the restart; only a fresh facts read (through
    // the current client) may turn this into `restored`.
    return (await this.#confirmStaRestoredFresh(path, uuid)) ? restoredOutcome : "restore-failed";
  }

  /**
   * Fresh, generation-consistent confirmation that the intended STA is
   * the verified active station connection right now. Re-reads facts
   * until a whole read completes within one NM generation (bounded
   * attempts); an unreadable or unverified state is never a success.
   */
  async #confirmStaRestoredFresh(path, uuid) {
    const uuidLc = String(uuid ?? "").toLowerCase();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const generationAtRead = this.#nmGeneration;
      let read;
      try {
        read = await this.#readRadioFacts();
      } catch {
        return false;
      }
      if (this.#nmGeneration !== generationAtRead) continue; // straddled a restart: re-read fresh
      const verified = read.verifiedSta;
      return Boolean(verified
        && verified.connection === path
        && (!uuidLc || String(verified.uuid ?? "").toLowerCase() === uuidLc));
    }
    return false;
  }

  /** F1/F2: restore the remembered pre-activation STA. Returns outcome. */
  async #restoreRememberedSta(before, prev) {
    const { callTimeoutMs } = this.#setupModeOptions;
    try {
      const settings = await boundedCall("restore-sta",
        () => this.#client.getProfileSettings(prev.path), callTimeoutMs);
      const con = settings?.connection;
      const wireless = settings?.["802-11-wireless"];
      const anchorLc = before.expectedApUuid ? String(before.expectedApUuid).toLowerCase() : null;
      const prevUuidLc = String(prev.uuid ?? "").toLowerCase();
      if (!con || con.type !== "802-11-wireless" || wireless?.mode !== "infrastructure"
        || !prevUuidLc || String(con.uuid ?? "").toLowerCase() !== prevUuidLc
        || (anchorLc && prevUuidLc === anchorLc)
        || con.id === SETUP_AP_PROFILE_ID
        || (con["interface-name"] && con["interface-name"] !== this.#interfaceName)
        || isOwnTempProfile(settings, { expectedUuid: prev.uuid })) {
        this.#logger?.warn?.("previous STA connection not restored: profile no longer verifies as the remembered STA connection",
          { stage: "restore-sta" });
        return "restore-failed";
      }
      // F1/R2: raw call awaited to settlement (or discarded on NM
      // generation change) and confirmed on fresh current facts.
      this.#assertCurrentNm(before.facts.nmGeneration);
      return this.#activateAndConfirmSta({
        path: prev.path, uuid: prev.uuid, devicePath: before.device.path,
        restoredOutcome: "restored",
      });
    } catch (error) {
      this.#logger?.warn?.("previous STA connection could not be restored; Setup AP deactivation already completed",
        { code: error?.code, stage: error?.stage ?? "restore-sta" });
      return "restore-failed";
    }
  }

  /**
   * F2: no remembered STA (e.g. Helper restarted while in Setup Mode).
   * Nothing is persisted and no profile is ever chosen by SSID. A saved
   * profile is eligible for explicit activation only when it is
   * strictly verified (wireless, infrastructure, interface-name exactly
   * this device, UUID present, not the Setup AP, not an own temp) AND
   * autoconnect is not disabled (`autoconnect !== false`; absence is
   * NetworkManager's default-true). Exactly one eligible profile is
   * activated; with zero or several, we activate nothing ourselves and
   * only give NetworkManager's own autoconnect a bounded window to
   * produce a verified STA, reporting honestly if it did not.
   */
  async #restoreSavedSta(before) {
    const { callTimeoutMs } = this.#setupModeOptions;
    const anchorLc = before.expectedApUuid ? String(before.expectedApUuid).toLowerCase() : null;
    let candidates = [];
    let enumerationFailed = false;
    try {
      const paths = await boundedCall("restore-sta",
        () => this.#client.listProfilePaths(), callTimeoutMs);
      for (const path of paths ?? []) {
        let settings;
        try {
          settings = await boundedCall("restore-sta",
            () => this.#client.getProfileSettings(path), callTimeoutMs);
        } catch {
          enumerationFailed = true;
          continue;
        }
        if (this.#isEligibleSavedSta(settings, anchorLc)) {
          candidates.push({ path: String(path), uuid: String(settings.connection.uuid) });
        }
      }
    } catch (error) {
      this.#logger?.warn?.("saved STA profile enumeration failed; not guessing a profile",
        { code: error?.code, stage: "restore-sta" });
      enumerationFailed = true;
    }
    if (candidates.length === 1 && !enumerationFailed) {
      const [only] = candidates;
      // F1/R2: same generation-safe activation + fresh confirmation.
      this.#assertCurrentNm(before.facts.nmGeneration);
      return this.#activateAndConfirmSta({
        path: only.path, uuid: only.uuid, devicePath: before.device.path,
        restoredOutcome: "restored-saved",
      });
    }
    if (await this.#waitForAutoconnectedSta()) return "restored-autoconnect";
    if (enumerationFailed) return "restore-failed";
    return candidates.length === 0 ? "no-eligible-saved-sta" : "ambiguous-saved-sta";
  }

  #isEligibleSavedSta(settings, anchorLc) {
    const con = settings?.connection;
    const wireless = settings?.["802-11-wireless"];
    if (!con || con.type !== "802-11-wireless" || wireless?.mode !== "infrastructure") return false;
    // Selection is stricter than remembered-path verification: the
    // profile must name exactly this interface (no guessing across
    // devices), and autoconnect must not be disabled.
    if (con["interface-name"] !== this.#interfaceName) return false;
    if (con.autoconnect === false) return false;
    const uuidLc = String(con.uuid ?? "").toLowerCase();
    if (!uuidLc || (anchorLc && uuidLc === anchorLc)) return false;
    if (con.id === SETUP_AP_PROFILE_ID) return false;
    if (isOwnTempProfile(settings, { expectedUuid: String(con.uuid) })) return false;
    return true;
  }

  /** Bounded wait for NM's own autoconnect to yield a verified STA (F3 facts). */
  async #waitForAutoconnectedSta() {
    const { waitTimeoutMs, pollIntervalMs, sleep, now } = this.#setupModeOptions;
    const deadline = now() + waitTimeoutMs;
    for (;;) {
      try {
        if ((await this.#readRadioFacts()).facts.staConfirmed === true) return true;
      } catch {
        // NM may be mid-restart; keep polling until the bounded deadline.
      }
      if (now() >= deadline) return false;
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
    }
  }

  /** Poll one ActiveConnection until Activated+IPv4 on the expected device (bounded). */
  async #waitForActivated(activePath, { connectionPath, devicePath, uuid, stage }) {
    const { callTimeoutMs, waitTimeoutMs, pollIntervalMs, sleep, now } = this.#setupModeOptions;
    const deadline = now() + waitTimeoutMs;
    for (;;) {
      const active = await boundedCall(stage,
        () => this.#client.getActiveConnection(activePath), callTimeoutMs);
      const identityOk = active?.connection === connectionPath
        && (!uuid || !active?.uuid || String(active.uuid).toLowerCase() === String(uuid).toLowerCase());
      const onDevice = Array.isArray(active?.devices) && active.devices.includes(devicePath);
      if (identityOk && onDevice && active?.state === ACTIVATED) {
        const address = active?.ipv4Addresses?.[0]?.address;
        if (address) return address;
      } else if (identityOk && active?.state === 4) {
        throw this.#setupModeError("setup_ap_activation_failed", stage,
          "Activation ended in deactivated state");
      }
      if (now() >= deadline) {
        throw this.#setupModeError("setup_ap_activation_unconfirmed", stage,
          "Timed out waiting for Activated + IPv4");
      }
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
    }
  }

  /**
   * SMC port: begin a background connect via the existing tryConnect()
   * path (security verification, TryConnector, AP recovery, latches).
   * The generation is captured synchronously from the adapter's existing
   * counter, which tryConnect() increments before accepting — the wire
   * return value of tryConnect() itself is unchanged.
   */
  async beginConnect(credentials) {
    if (this.#setupApOperation) throw this.#setupModeBusyError();
    this.tryConnect(credentials);
    return { accepted: true, generation: this.#connectGeneration };
  }

  /**
   * SMC port: wait for the physical end of the latest attempt, INCLUDING
   * any AP recovery and busy-slot release. Unlike
   * waitForCurrentAttempt() (the raw connector promise, which settles
   * before recovery runs), this resolves only from the per-generation
   * completion record, so its resolution always means the radio is
   * actually idle again. The underlying attempt/recovery operations are
   * themselves bounded, so this wait terminates through their settlement
   * — never through a timeout pretending completion.
   */
  async waitForConnectOutcome() {
    const done = this.#attemptDone;
    if (!done) return { outcome: null, generation: this.#connectGeneration };
    const settled = await done.promise;
    return {
      outcome: done.nmGeneration === this.#nmGeneration ? settled.outcome : null,
      generation: settled.generation,
    };
  }

  async #wifiDevice() {
    const devices = await this.#client.getDevices();
    const device = devices.find(
      (d) => d.interfaceName === this.#interfaceName && d.deviceType === WIFI_DEVICE_TYPE,
    ) ?? devices.find((d) => d.interfaceName === this.#interfaceName);
    if (!device) throw new NmDbusUnavailableError(`Wi-Fi device ${this.#interfaceName} not found`);
    return device;
  }

  /**
   * Startup reconciliation after a Helper restart (F3), run by the entry
   * point BEFORE the Unix socket opens. Never throws: any failure to confirm
   * a safe NetworkManager state sets the startup-only #startupBlocked
   * (fail-closed, retryable by an explicit successful re-check; the ordinary
   * F5/F6 #retryBlocked latch is separate and never touched here) and is
   * reported as recovery_failed via get-status; no destructive cleanup is
   * attempted beyond reconcileStartup's own verified-temp deletion, and no
   * artificial connectGeneration is created (generation stays 0, so a
   * restarted Web process cannot adopt a restored outcome as a completed
   * attempt of its own — see api-server's generation>0 guard).
   *
   * Restored terminal outcomes (only from current NM facts):
   *  - connected: a temp was promoted to a verified permanent profile, or a
   *    strictly owned Miroli permanent profile is Activated+IPv4 on wlan0
   *    with no own temp remaining (reconcileStartup guarantees the latter);
   *  - failed: the anchored Setup AP is verified active and no own temp
   *    remains;
   *  - otherwise (user/home STA, idle, unverifiable permanent): no outcome
   *    is claimed and retry is not blocked by startup alone.
   * Idempotent: a second run re-reads NM facts, deletes nothing that was
   * already gone, and never deletes permanent/user profiles.
   *
   * Stage 4J (D9): before the first attempt this waits (bounded) for
   * NetworkManager to actually answer on D-Bus, and transient failures are
   * retried a bounded number of times with bounded delays — never in
   * parallel (concurrent callers share the single in-flight run), never
   * infinitely, and never for permanent errors (see
   * isTransientStartupReconciliationError). Final failure stays fail-closed
   * exactly as above; the entry point still opens the socket afterwards so
   * read-only status remains available while connect stays blocked.
   */
  async reconcileStartupOnce({ force = false } = {}) {
    // Stage 4K-F/-R1 (F3): if an earlier watch registration failed, this
    // explicit reconciliation is a real opportunity to re-install it.
    // A still-pending registration latches exactly one retry (consumed
    // when it settles, see #ensureNmRestartWatch); an installed watch
    // is left untouched and a client without the watch is unaffected.
    this.#ensureNmRestartWatch();
    if (this.#nmOwnerLost) return { action: "reconciliation-failed", errorCode: "network_manager_unavailable" };
    // Stage 4J (D9): concurrent callers share the single in-flight startup
    // reconciliation (readiness wait + bounded retries) — reconciliation
    // never runs in parallel with itself.
    if (this.#startupReconciliation) return this.#startupReconciliation;
    // No-op guards (idempotent repeat): a clean successful reconciliation is
    // never re-run, and an ordinary F5/F6 #retryBlocked latch (set by a real
    // attempt's recovery_failed) is never cleared or overwritten by startup
    // reconciliation. Only a *startup* failure (#startupBlocked, #retryBlocked
    // untouched) may be retried by an explicit later call.
    if (this.#retryBlocked) {
      return { action: "already-reconciled" };
    }
    if (!force && this.#startupReconciled && !this.#startupBlocked) {
      return { action: "already-reconciled" };
    }
    if (force) {
      // D10: NetworkManager (re)appeared, so previously confirmed facts
      // are stale. Re-verify from scratch: block connect again until the
      // forced run confirms a safe state. Never while a connect attempt
      // or its AP recovery is running — those own the client right now;
      // and #retryBlocked above is still never touched.
      if (this.#currentAttempt || this.#currentRecovery || this.#setupApOperation) {
        // D10-R1: never lose the signal. Latch one pending forced run
        // (repeated signals coalesce onto this single flag); it starts
        // from #runPendingForcedReconciliationIfIdle once the attempt
        // and its AP recovery have released the client.
        this.#pendingForcedReconciliation = true;
        this.#logger?.warn?.("startup reconciliation deferred until the active connection attempt/AP recovery completes");
        return { action: "reconciliation-deferred" };
      }
      this.#startupReconciled = false;
      this.#startupBlocked = true;
    }
    const run = this.#runStartupReconciliation();
    this.#startupReconciliation = run;
    try {
      return await run;
    } finally {
      if (this.#startupReconciliation === run) this.#startupReconciliation = null;
    }
  }

  /**
   * D10: subscribe to NetworkManager (re)appearance on the D-Bus name
   * owner change (client.watchNmRestarts). Returns an unsubscribe
   * function. A client without the watch, or a bus that cannot be
   * created yet, degrades to a no-op with a warning — the entry point
   * must never crash just because the watch could not be installed;
   * startup stays fail-closed exactly as before.
   */
  startNmRestartWatch() {
    if (this.#adapterClosed) return () => {};
    if (this.#nmWatchUnsubscribe || this.#nmWatchPromise) return () => this.stopNmRestartWatch();
    if (typeof this.#client.watchNmRestarts !== "function") return () => {};
    // Starting a fresh attempt consumes any latched retry request: that
    // attempt IS the retry, and its own failure must not chain another.
    this.#nmWatchRetryRequested = false;
    const generation = ++this.#nmWatchGeneration;
    let registration;
    try {
      registration = this.#client.watchNmRestarts((change) => {
        if (this.#adapterClosed || generation !== this.#nmWatchGeneration) return;
        if (change) {
          this.#nmOwnerLost = change.newOwner === "";
          this.#advanceNmGeneration();
          this.#startupBlocked = true;
          this.#startupReconciled = false;
          this.#lastConnectOutcome = null;
          this.#previousStaConnection = null;
          this.#lastStaRestoreOutcome = null;
          try { this.#onNmInvalidated?.(); } catch {
            this.#logger?.warn?.("NetworkManager invalidation listener failed");
          }
          if (this.#nmOwnerLost) {
            this.#pendingForcedReconciliation = false;
            this.#nmRecoveryRerunRequested = false;
            return; // Stay subscribed. Loss alone must not trigger recovery.
          }
        }
        void this.onNetworkManagerReappeared(change).catch((error) => {
          this.#logger?.warn?.("NetworkManager recovery handling failed", { code: error?.code });
        });
      });
    } catch (error) {
      this.#logger?.warn?.("could not watch for NetworkManager restarts; will retry at the next reconciliation",
        { code: error?.code ?? error?.name });
      return () => {};
    }
    // Real clients confirm the D-Bus AddMatch asynchronously: the watch
    // counts as installed only once that registration resolves. A
    // rejection (or a synchronous throw above) is fail-closed — logged,
    // no watch, startup/recovery semantics unchanged. If this watch
    // was stopped/superseded while registering, its late unsubscribe
    // is invoked immediately instead of being stored.
    this.#nmWatchPromise = Promise.resolve(registration).then(
      (unsubscribe) => {
        if (generation !== this.#nmWatchGeneration || this.#adapterClosed) {
          try { unsubscribe?.(); } catch { /* already gone */ }
          return;
        }
        this.#nmWatchPromise = null;
        this.#nmWatchRetryRequested = false;
        if (typeof unsubscribe === "function") this.#nmWatchUnsubscribe = unsubscribe;
        // Stage 4N-R1: positive observability — the async registration
        // above has factually completed, the generation is current and
        // the adapter is not closed, so the watch is installed now.
        this.#logger?.info?.("NetworkManager restart watcher registered");
      },
      (error) => {
        const current = generation === this.#nmWatchGeneration;
        if (current) this.#nmWatchPromise = null;
        if (!this.#adapterClosed) {
          this.#logger?.warn?.("could not watch for NetworkManager restarts; will retry at the next reconciliation",
            { code: error?.code ?? error?.name });
        }
        // Stage 4K-F-R1: an installation was requested while this attempt
        // was in flight (production startup: startNmRestartWatch, then
        // reconcileStartupOnce). The pending attempt has now settled
        // failed, so run exactly one replacement attempt now — the
        // request was latched against a real opportunity and is consumed
        // here; a stale (superseded/stopped) attempt never retries.
        if (current && !this.#adapterClosed && this.#nmWatchRetryRequested) {
          this.#nmWatchRetryRequested = false;
          this.startNmRestartWatch();
        }
      },
    );
    return () => this.stopNmRestartWatch();
  }

  /**
   * Re-install the NM restart watch when none is installed. If a
   * registration is still in flight, `latchRetryOnPending` records one
   * retry request to be consumed when that attempt settles (R1); the
   * readiness-point call passes false, because that opportunity only
   * starts an attempt when the previous one has already settled and
   * must not chain an extra retry onto a still-pending attempt.
   */
  #ensureNmRestartWatch(latchRetryOnPending = true) {
    if (this.#adapterClosed) return;
    if (this.#nmWatchUnsubscribe) return;
    if (this.#nmWatchPromise) {
      if (latchRetryOnPending) this.#nmWatchRetryRequested = true;
      return;
    }
    if (typeof this.#client.watchNmRestarts !== "function") return;
    this.startNmRestartWatch();
  }

  /**
   * Stage 2B: register (or clear, with null) the single listener invoked
   * after NM-restart recovery settles. Returns an unsubscribe function.
   * The listener is awaited inside the recovery run so ordering is
   * deterministic; its failures are logged and swallowed — recovery
   * semantics never depend on the listener.
   */
  setOnNmRecoverySettled(handler, onInvalidated = null) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("onNmRecoverySettled handler must be a function or null");
    }
    this.#onNmRecoverySettled = handler;
    this.#onNmInvalidated = onInvalidated;
    return () => {
      if (this.#onNmRecoverySettled === handler) {
        this.#onNmRecoverySettled = null;
        this.#onNmInvalidated = null;
      }
    };
  }

  async #notifyNmRecoverySettled(result) {
    const handler = this.#onNmRecoverySettled;
    if (!handler || this.#adapterClosed) return;
    try {
      await handler(result);
    } catch (error) {
      this.#logger?.warn?.("NetworkManager recovery-settled listener failed",
        { code: error?.code, stage: error?.stage ?? "nm-recovery-settled" });
    }
  }

  stopNmRestartWatch() {
    this.#nmWatchGeneration += 1;
    this.#nmWatchPromise = null;
    this.#nmWatchRetryRequested = false;
    const unsubscribe = this.#nmWatchUnsubscribe;
    this.#nmWatchUnsubscribe = null;
    try { unsubscribe?.(); } catch { /* already gone underneath us */ }
  }

  /**
   * D10 recovery entry point, invoked when the NetworkManager D-Bus
   * name gets an owner again: after the initial readiness deadline
   * expired with NM absent, and after an NM restart during runtime.
   * Concurrent invocations coalesce onto the single in-flight run, so
   * reconciliation never runs in parallel with itself; a coalesced signal
   * that arrives after the run started reading facts latches one trailing
   * extra pass (D10-R2). Never throws.
   */
  async onNetworkManagerReappeared(change) {
    if (this.#adapterClosed) return { action: "closed" };
    if (this.#nmRecovery) {
      // Verified changes invalidate even a readiness probe. Duplicate
      // explicit requests only need another pass once fact reads began.
      if (change || this.#startupAttemptCount > this.#nmRecoveryAttemptBaseline) {
        this.#nmRecoveryRerunRequested = true;
      }
      return this.#nmRecovery;
    }
    const run = this.#runNmRecovery(change);
    this.#nmRecovery = run;
    try {
      return await run;
    } finally {
      if (this.#nmRecovery === run) this.#nmRecovery = null;
    }
  }

  async #runNmRecovery(change) {
    let result;
    // D10-R2: loop only on a trailing-edge signal latched during the
    // previous pass (see onNetworkManagerReappeared). Passes run strictly
    // sequentially — reconciliation never runs in parallel with itself —
    // and each pass keeps the bounded D9 readiness/retry semantics inside
    // reconcileStartupOnce. Without a latched signal exactly one pass runs,
    // as before.
    do {
      // Serialize behind any reconciliation already running (e.g. the
      // initial startup run whose readiness wait just saw NM appear):
      // the forced run below then re-reads facts on the fresh client.
      if (this.#startupReconciliation) {
        try { await this.#startupReconciliation; } catch { /* never throws by contract */ }
      }
      if (this.#adapterClosed) {
        this.#nmRecoveryRerunRequested = false;
        return { action: "closed" };
      }
      if (this.#nmOwnerLost) return { action: "reconciliation-failed", errorCode: "network_manager_unavailable" };
      // A verified signal already retired the proxies. Keep the driver's
      // match live so a rapid loss/replacement cannot fall between buses.
      // Explicit recovery without a signal still needs a full client reset.
      if (!change) {
        this.stopNmRestartWatch();
        try { this.#client.close?.(); } catch (error) {
          this.#logger?.warn?.("could not reset the NetworkManager D-Bus client before recovery", { code: error?.code });
        }
        this.#advanceNmGeneration();
        this.startNmRestartWatch();
      }
      // Signals received before this point are covered by the forced run
      // below (it re-reads facts on the fresh client), so the trailing-edge
      // latch and its attempt baseline start here, just before it runs.
      this.#nmRecoveryRerunRequested = false;
      this.#nmRecoveryAttemptBaseline = this.#startupAttemptCount;
      // Bounded readiness wait + bounded retries + fail-closed latch are
      // all inside reconcileStartupOnce (D9); a forced run cannot
      // activate the Setup AP by itself — reconcileStartup only restores
      // the AP after an explicit setup trigger, which a boot/NM-restart
      // re-check never sets.
      result = await this.reconcileStartupOnce({ force: true });
      if (result.action === "reconciliation-failed") {
        this.#logger?.warn?.("startup reconciliation after NetworkManager recovery failed closed; connect stays blocked until a clean re-check",
          { code: result.errorCode ?? null, attempts: result.attempts ?? null });
      }
      if (!this.#nmOwnerLost && !this.#nmRecoveryRerunRequested) {
        await this.#notifyNmRecoverySettled(result);
      }
    } while (this.#nmRecoveryRerunRequested && !this.#adapterClosed && !this.#nmOwnerLost);
    return result;
  }

  /**
   * D10-R1: start the latched forced reconciliation if (and only if)
   * the client is idle right now. The flag is consumed before the run
   * starts so concurrent release points cannot double-start it;
   * reconcileStartupOnce itself also dedupes in-flight runs. Dropped
   * silently on shutdown, and dropped (fail-closed) when the ordinary
   * #retryBlocked latch is set, because a forced startup run must
   * never clear that latch.
   */
  #runPendingForcedReconciliationIfIdle() {
    if (!this.#pendingForcedReconciliation) return null;
    if (this.#adapterClosed) {
      this.#pendingForcedReconciliation = false;
      return null;
    }
    if (this.#currentAttempt || this.#currentRecovery || this.#setupApOperation || this.#startupReconciliation) return null;
    this.#pendingForcedReconciliation = false;
    if (this.#retryBlocked) return null;
    const run = this.reconcileStartupOnce({ force: true });
    const generation = this.#nmGeneration;
    run.then(async (result) => {
      if (generation !== this.#nmGeneration || this.#nmOwnerLost) return;
      if (result.action === "reconciliation-failed") {
        this.#logger?.warn?.("deferred startup reconciliation after NetworkManager recovery failed closed; connect stays blocked until a clean re-check",
          { code: result.errorCode ?? null, attempts: result.attempts ?? null });
      }
      // Stage 2B: a deferred forced reconciliation has now settled —
      // notify so the SMC re-derives from the fresh facts it produced.
      await this.#notifyNmRecoverySettled(result);
    }).catch((error) => {
      this.#logger?.warn?.("deferred startup reconciliation failed", { code: error?.code });
    });
    return run;
  }

  /** D10 shutdown: drop the watch subscription and close the D-Bus client. Idempotent. */
  close() {
    this.#adapterClosed = true;
    this.#pendingForcedReconciliation = false;
    this.#nmRecoveryRerunRequested = false;
    this.stopNmRestartWatch();
    try { this.#client.close?.(); } catch { /* already broken underneath us */ }
  }

  #failStartupClosed(error, attempts = 1) {
    this.#logger?.warn?.("startup reconciliation failed closed; retry blocked until a successful re-check",
      { code: error?.code, stage: error?.stage, attempts });
    // Startup-only block: deliberately NOT #retryBlocked, so a later
    // successful re-check can release connect (F3-R2) without ever
    // touching the ordinary attempt latch.
    this.#startupBlocked = true;
    this.#startupReconciled = false;
    this.#lastConnectOutcome = "recovery_failed";
    return { action: "reconciliation-failed", errorCode: error?.code ?? null, attempts };
  }

  /**
   * Stage 4J (D9): wait (bounded) until NetworkManager actually answers on
   * D-Bus before any reconciliation is attempted. The probe is a factual
   * availability check — the real client's `getVersion()` version-property
   * read, falling back to `getDevices()` for clients without it — never the
   * mere presence of a systemd unit. Each probe is bounded by
   * probeTimeoutMs (a late settlement is discarded, mirroring
   * SetupApError's boundedCall: the underlying call is not cancelled) and
   * the whole wait by readinessTimeoutMs. Returns true when NM answered,
   * false when the deadline passed without a single successful probe; no
   * reconciliation (and therefore no mutation) happens before readiness.
   */
  async #waitForNetworkManagerReady(generation) {
    const { readinessTimeoutMs, readinessPollIntervalMs, probeTimeoutMs, sleep, now } = this.#startupOptions;
    const deadline = now() + readinessTimeoutMs;
    const probe = typeof this.#client.getVersion === "function"
      ? () => this.#client.getVersion()
      : () => this.#client.getDevices();
    while (generation === this.#nmGeneration && !this.#adapterClosed) {
      let ready = false;
      let timer = null;
      const probePromise = Promise.resolve().then(probe);
      try {
        await Promise.race([
          probePromise,
          new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), probeTimeoutMs); }),
        ]).then((outcome) => { ready = outcome !== "timeout"; });
      } catch {
        ready = false;
      } finally {
        if (timer) clearTimeout(timer);
        // A timed-out probe may settle late; swallow it so it can neither
        // surface as an unhandled rejection nor be read as readiness.
        probePromise.catch(() => {});
      }
      if (generation !== this.#nmGeneration || this.#adapterClosed) return false;
      if (ready) return true;
      const remainingMs = deadline - now();
      if (remainingMs <= 0) return false;
      await sleep(Math.min(readinessPollIntervalMs, remainingMs));
    }
    return false;
  }

  /**
   * Stage 4J (D9) driver: readiness wait, then reconcileStartup with a
   * bounded number of attempts for transient errors only (see
   * isTransientStartupReconciliationError), with bounded doubling delays
   * between attempts. Permanent errors fail closed immediately. Success
   * proceeds to normal operation; final failure stays startup-blocked
   * (fail-closed) exactly as before. Never throws.
   */
  async #runStartupReconciliation() {
    const generation = this.#nmGeneration;
    const { maxAttempts, retryDelayMs, sleep } = this.#startupOptions;
    const stale = () => generation !== this.#nmGeneration || this.#adapterClosed;
    const discarded = { action: "reconciliation-failed", errorCode: "network_manager_unavailable" };
    const ready = await this.#waitForNetworkManagerReady(generation);
    if (stale()) return discarded;
    if (!ready) {
      return this.#failStartupClosed(
        new NmDbusUnavailableError("NetworkManager did not become available before the startup readiness deadline"),
        0,
      );
    }
    // Stage 4K-F-R1: NetworkManager/D-Bus provably answered, so this is
    // the real opportunity to (re)install the restart watch. If the
    // initial registration already settled failed, a fresh attempt
    // starts now; if it is still pending, the retry latched by the
    // reconcileStartupOnce entry point fires when it settles.
    this.#ensureNmRestartWatch(false);
    for (let attempt = 1; ; attempt += 1) {
      if (stale()) return discarded;
      try {
        const result = await this.#withCurrentOwner(() => this.#attemptStartupReconciliation(generation));
        return { ...result, attempts: attempt };
      } catch (error) {
        if (stale()) return discarded;
        if (attempt < maxAttempts && isTransientStartupReconciliationError(error)) {
          const delayMs = retryDelayMs * 2 ** (attempt - 1);
          this.#logger?.warn?.("startup reconciliation hit a transient NetworkManager error; bounded retry",
            { code: error?.code, stage: error?.stage, attempt, delayMs });
          await sleep(delayMs);
          continue;
        }
        return this.#failStartupClosed(error, attempt);
      }
    }
  }

  /** One reconciliation attempt; throws on failure (the caller latches fail-closed). */
  async #attemptStartupReconciliation(generation) {
    {
      // D10-R2: entering a fact-reading attempt — from here on, a coalesced
      // NM (re)appearance during an in-flight recovery counts as trailing-edge.
      this.#startupAttemptCount += 1;
      const expectedApUuid = this.#setupAp ? await this.#expectedApUuid() : null;
      this.#assertCurrentNm(generation);
      const promoteTemp = this.#connector
        ? ({ tempPath, settings }) => this.#connector.promoteExistingTemp({
            tempPath, settings, interfaceName: this.#interfaceName,
          })
        : null;
      const result = await reconcileStartupWithClient({
        client: this.#client,
        expectedApUuid,
        interfaceName: this.#interfaceName,
        promoteTemp,
        ...(this.#setupAp?.restoreOptions ? { restoreOptions: this.#setupAp.restoreOptions } : {}),
        logger: this.#logger,
      });
      this.#assertCurrentNm(generation);
      this.#startupReconciled = true;
      this.#startupBlocked = false;
      // Reconciliation proves the current STA, not which POST caused it.
      // Keep generation-zero startup diagnostics. Only the attempt itself
      // can establish success for a positive generation in this NM lifetime.
      const restoredSuccess = this.#connectGeneration === 0 ||
        (this.#attemptDone?.nmGeneration === generation && this.#attemptDone.outcome === "connected")
        ? "connected" : null;
      if (result.action === "promoted") {
        const promoted = result.promoted;
        if (promoted?.outcome === "connected" && promoted.tempDeleted === true) {
          this.#lastConnectOutcome = restoredSuccess;
        } else {
          // Promotion finished without the full contract (temp unverified /
          // not deleted): fail closed at startup level only (#startupBlocked
          // stays set so an explicit re-check may retry promotion), never
          // claim connected, and never set the ordinary #retryBlocked latch.
          this.#startupBlocked = true;
          this.#lastConnectOutcome = "recovery_failed";
        }
      } else if (result.action === "normal") {
        // Only a strictly owned permanent profile proves a completed setup;
        // a user/home STA connection is normal operation with no outcome.
        this.#lastConnectOutcome = result.permanentActive === true ? restoredSuccess : null;
      } else if (result.action === "ap-active" || result.action === "ap-restored") {
        this.#lastConnectOutcome = result.action === "ap-restored" && result.restored !== true
          ? "recovery_failed" : "failed";
        if (this.#lastConnectOutcome === "recovery_failed") {
          this.#startupBlocked = true;
        }
      } else if (result.action === "idle") {
        // No outcome claimed by this successful check; clear only a previous
        // *startup-failure* placeholder outcome (the no-op guard above keeps
        // a confirmed ordinary outcome from ever reaching this branch).
        this.#lastConnectOutcome = null;
      }
      this.#logger?.info?.("startup reconciliation complete", { action: result.action });
      return result;
    }
  }

  async getStatus() {
    const generation = this.#nmGeneration;
    this.#assertCurrentNm(generation);
    const device = await this.#wifiDevice();
    const actives = await this.#client.getActiveConnections();
    const active = actives.find((a) => (a.devices ?? []).includes(device.path)) ?? null;
    const activated = active?.state === ACTIVATED ? active : null;
    const apVerified = await this.#isAnchoredApActive(activated);
    this.#assertCurrentNm(generation);
    return {
      available: true,
      wifiState: device.mode === 3 ? "ap" : "managed",
      interface: device.interfaceName,
      activeConnection: activated?.uuid ?? null,
      ipv4Address: activated?.ipv4Addresses?.[0]?.address ?? null,
      deviceState: device.state,
      connecting: this.#currentAttempt !== null
        || this.#currentRecovery !== null
        || this.#setupApOperation !== null,
      connectGeneration: this.#connectGeneration,
      connectOutcome: this.#lastConnectOutcome,
      apActive: activated?.id === "miroli-setup-ap",
      // Stage 2C-R1 (F3): strict anchored verification — the active
      // connection must be the trusted AP profile for the anchored UUID
      // (same criteria as SMC getFacts/#readRadioFacts), not merely a
      // profile carrying the AP's id/name. False whenever it cannot be
      // proven (no AP config, profile missing, read failure).
      apVerified,
    };
  }

  async #isAnchoredApActive(activated) {
    if (!activated || !this.#setupAp) return false;
    try {
      const expectedApUuid = await this.#expectedApUuid();
      if (!expectedApUuid) return false;
      const { callTimeoutMs } = this.#setupModeOptions;
      const apProfile = await findSetupApProfile(this.#client, expectedApUuid, { callTimeoutMs });
      if (!apProfile) return false;
      return activated.connection === apProfile.path
        && String(activated.uuid ?? "").toLowerCase() === String(expectedApUuid).toLowerCase()
        && Boolean(activated.ipv4Addresses?.[0]?.address);
    } catch {
      return false;
    }
  }

  async scanWifi() {
    const generation = this.#nmGeneration;
    this.#assertCurrentNm(generation);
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
    this.#assertCurrentNm(generation);
    return networks;
  }

  async ensureSetupProfile() { throw radioDisabled(); }
  async getOperationStatus() { throw radioDisabled(); }
  async rollback() { throw radioDisabled(); }
}
