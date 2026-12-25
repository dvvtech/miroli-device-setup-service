import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isOwnTempProfile } from "./try-connect.js";

export const SETUP_AP_PROFILE_ID = "miroli-setup-ap";
export const PERMANENT_PREFIX = "miroli-permanent-";

function decodeSsid(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (Array.isArray(value)) return Buffer.from(value.map((n) => Number(n) & 0xff)).toString("utf8");
  return "";
}

/**
 * Strict ownership of a Miroli permanent profile (the TO_DISK profile built
 * by TryConnector): id suffix equals connection.uuid, wireless infrastructure
 * bound to the expected interface, non-empty SSID. Anything partially
 * matching is NOT a verified permanent profile and proves nothing.
 */
export function isOwnPermanentProfile(settings, { interfaceName = "wlan0" } = {}) {
  const con = settings?.connection;
  if (!con || con.type !== "802-11-wireless") return false;
  const id = String(con.id ?? "");
  const uuid = String(con.uuid ?? "");
  if (!id.startsWith(PERMANENT_PREFIX) || !uuid || id.slice(PERMANENT_PREFIX.length) !== uuid) return false;
  const wireless = settings?.["802-11-wireless"];
  if (wireless?.mode !== "infrastructure") return false;
  if (con["interface-name"] !== interfaceName) return false;
  if (!decodeSsid(wireless?.ssid)) return false;
  return true;
}
export const DEFAULT_AP_ANCHOR_PATH = "/etc/miroli/setup-ap-uuid";
const ACTIVATED = 2;
const DEACTIVATED = 4;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const DEFAULT_RECOVERY_CALL_TIMEOUT_MS = 5_000;

export class SetupApError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SetupApError";
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Bound one recovery D-Bus call by a per-call timeout, mirroring
 * TryConnector.#call: the underlying call is NOT cancelled (dbus-next has no
 * cancellation), so a late settlement is simply discarded — the catch below
 * swallows a late rejection and no recovery step runs after the timeout.
 * A timeout is always a fail-closed SetupApError (callTimeout: true), never
 * a success; callers must not blindly retry the timed-out operation.
 */
export async function boundedCall(stage, operation, callTimeoutMs) {
  const timeoutMs = Number.isFinite(callTimeoutMs) && callTimeoutMs > 0
    ? callTimeoutMs : DEFAULT_RECOVERY_CALL_TIMEOUT_MS;
  const operationPromise = Promise.resolve().then(operation);
  let timer = null;
  try {
    return await Promise.race([
      operationPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new SetupApError(
          "setup_ap_recovery_failed",
          `NetworkManager call timed out during Setup AP recovery (${stage})`,
          { stage, callTimeout: true, timeoutMs },
        )), timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error?.callTimeout === true) operationPromise.catch(() => {});
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function anchorError(reason, message, cause) {
  return new SetupApError("setup_ap_unavailable", message, {
    stage: "read-anchor",
    anchorReason: reason,
    ...(cause ? { cause } : {}),
  });
}

/**
 * Expected anchor owner for the current reader. A root reader (uid 0) must
 * expect root:root regardless of its primary group: the production unit runs
 * User=root with Group=miroli-helper, so getgid() is that group's GID, while
 * provisioning creates the anchor as 0:0. An unprivileged reader (dev/CI)
 * expects its own uid/gid — never a third party.
 */
export function expectedApUuidAnchorOwner({ uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  return uid === 0 ? { uid: 0, gid: 0 } : { uid, gid };
}

/**
 * Read and validate the expected Setup AP profile UUID anchor (stage 4).
 * Fail-closed: anything unusual (missing file, symlink, wrong owner/mode on
 * POSIX, oversized or malformed content) means the AP profile is not trusted.
 * The expected UUID is never derived from the profile itself.
 */
export async function readApUuidAnchor({ anchorPath = DEFAULT_AP_ANCHOR_PATH } = {}) {
  let handle;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(anchorPath, flags);
  } catch (error) {
    throw anchorError("anchor_unreadable", "Setup AP UUID anchor cannot be read", error);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw anchorError("anchor_invalid", "Setup AP UUID anchor is not a regular file");
    if (process.platform !== "win32") {
      // Production helper runs as root: anchor must be root:root 0600 (see
      // expectedApUuidAnchorOwner for the uid/gid rule). Mode is strict.
      const { uid: expectedUid, gid: expectedGid } = expectedApUuidAnchorOwner();
      if (stat.uid !== expectedUid || stat.gid !== expectedGid) {
        throw anchorError("anchor_permissions", "Setup AP UUID anchor has an unexpected owner or group");
      }
      if ((stat.mode & 0o777) !== 0o600) {
        throw anchorError("anchor_permissions", "Setup AP UUID anchor must have mode 0600");
      }
    }
    if (stat.size > 37) throw anchorError("anchor_invalid", "Setup AP UUID anchor is oversized");
    const content = await handle.readFile({ encoding: "utf8" });
    const match = /^([0-9a-fA-F-]{36})(\r\n|\n)?$/u.exec(content);
    if (!match || !UUID_RE.test(match[1])) {
      throw anchorError("anchor_invalid", "Setup AP UUID anchor does not contain a canonical UUID");
    }
    return match[1].toLowerCase();
  } finally {
    await handle.close().catch(() => {});
  }
}

export function isSetupApProfile(settings, expectedUuid) {
  const con = settings?.connection;
  return Boolean(con)
    && con.id === SETUP_AP_PROFILE_ID
    && con.type === "802-11-wireless"
    && settings?.["802-11-wireless"]?.mode === "ap"
    && String(con.uuid ?? "").toLowerCase() === String(expectedUuid ?? "").toLowerCase()
    && Boolean(expectedUuid);
}

/** Find the trusted Setup AP profile by id + externally anchored UUID; null if absent/untrusted. */
export async function findSetupApProfile(client, expectedUuid, { callTimeoutMs } = {}) {
  if (!expectedUuid) return null;
  for (const path of await boundedCall("find-ap", () => client.listProfilePaths(), callTimeoutMs)) {
    const settings = await boundedCall("find-ap", () => client.getProfileSettings(path), callTimeoutMs);
    if (isSetupApProfile(settings, expectedUuid)) return { path, uuid: String(settings.connection.uuid) };
  }
  return null;
}

/**
 * Verify (triple check + exact attempt UUID/SSID when given) and delete a temp
 * profile. A mismatch is an error and the profile is left untouched.
 */
export async function deleteVerifiedTemp(client, { tempPath, expectedUuid = null, expectedSsid = null, callTimeoutMs }) {
  const settings = await boundedCall("delete-temp", () => client.getProfileSettings(tempPath), callTimeoutMs);
  if (!isOwnTempProfile(settings, { expectedUuid, expectedSsid })) {
    throw new SetupApError("temp_profile_mismatch",
      "Refusing to delete a profile that is not a verified setup temp profile",
      { stage: "delete-temp", tempPath });
  }
  await boundedCall("delete-temp", () => client.deleteConnection(tempPath), callTimeoutMs);
  // Deletion is only done once the profile is actually gone from NM; a
  // silently ineffective delete must abort recovery, not proceed to the AP.
  const remaining = (await boundedCall("delete-temp", () => client.listProfilePaths(), callTimeoutMs)).map(String);
  if (remaining.includes(String(tempPath))) {
    throw new SetupApError("temp_profile_mismatch",
      "Temporary profile still present after deletion; refusing to proceed",
      { stage: "delete-temp", tempPath });
  }
  return { tempPath, uuid: String(settings.connection.uuid) };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForApActivated(client, activePath, { expectedConnectionPath, expectedDevicePath, timeoutMs, pollIntervalMs, sleep, now, callTimeoutMs }) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const active = await boundedCall("activate-ap", () => client.getActiveConnection(activePath), callTimeoutMs);
    const onExpectedDevice = Array.isArray(active?.devices) && active.devices.includes(expectedDevicePath);
    if (active?.connection === expectedConnectionPath && onExpectedDevice && active?.state === ACTIVATED) {
      const address = active.ipv4Addresses?.[0]?.address;
      if (address) return address;
    } else if (active?.connection === expectedConnectionPath && active?.state === DEACTIVATED) {
      throw new SetupApError("setup_ap_recovery_failed", "Setup AP activation ended deactivated", { stage: "activate-ap" });
    }
    if (now() >= deadline) {
      throw new SetupApError("setup_ap_recovery_failed", "Timed out waiting for Setup AP activation + IPv4", { stage: "activate-ap" });
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * Restore the Setup AP after a failed connection attempt (stage 4):
 * first verify that the trusted AP profile and the Wi-Fi device exist —
 * the temp profile is deleted only once recovery is known to be possible —
 * then delete the verified temp profile, activate the AP by path and confirm
 * Activated + IPv4, retrying the activation a bounded number of times.
 * Activation alone never counts as restored.
 */
export async function restoreSetupAp({
  client,
  expectedApUuid,
  temp = null,
  interfaceName = "wlan0",
  attempts = 3,
  pauseMs = 1_000,
  waitTimeoutMs = 10_000,
  pollIntervalMs = 500,
  callTimeoutMs = DEFAULT_RECOVERY_CALL_TIMEOUT_MS,
  sleep = defaultSleep,
  now = () => Date.now(),
  logger = null,
} = {}) {
  // Verify recovery prerequisites BEFORE deleting anything: a trusted AP
  // profile (anchored UUID, wireless, mode=ap) and a real Wi-Fi device.
  const ap = await findSetupApProfile(client, expectedApUuid, { callTimeoutMs });
  if (!ap) {
    throw new SetupApError("setup_ap_recovery_failed",
      "Setup AP recovery aborted: trusted Setup AP profile not found",
      { stage: "find-ap", tempDeleted: false });
  }

  const devices = await boundedCall("find-device", () => client.getDevices(), callTimeoutMs);
  const device = devices.find((d) => d.interfaceName === interfaceName && d.deviceType === 2);
  if (!device) {
    throw new SetupApError("setup_ap_recovery_failed",
      "Setup AP recovery aborted: Wi-Fi device not found",
      { stage: "find-device", tempDeleted: false });
  }

  let tempDeleted = false;
  if (temp?.path) {
    try {
      await deleteVerifiedTemp(client, {
        tempPath: temp.path,
        expectedUuid: temp.expectedUuid ?? null,
        expectedSsid: temp.expectedSsid ?? null,
        callTimeoutMs,
      });
      tempDeleted = true;
    } catch (error) {
      throw new SetupApError("setup_ap_recovery_failed",
        "Setup AP recovery aborted: verified temp profile could not be deleted",
        { stage: "delete-temp", tempDeleted: false, tempPath: temp.path, cause: error });
    }
  }

  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const activePath = await boundedCall("activate-ap", () => client.activateConnection(ap.path, device.path), callTimeoutMs);
      const ipv4Address = await waitForApActivated(client, activePath, {
        expectedConnectionPath: ap.path, expectedDevicePath: device.path,
        timeoutMs: waitTimeoutMs, pollIntervalMs, sleep, now, callTimeoutMs,
      });
      return { restored: true, apPath: ap.path, ipv4Address, attemptsUsed: attempt, tempDeleted };
    } catch (error) {
      // A timed-out call may still complete late in NetworkManager; retrying
      // the activation here could run it in parallel with that late effect.
      // Abort recovery fail-closed instead (no blind retry, no second shot).
      if (error?.callTimeout === true) {
        throw new SetupApError("setup_ap_recovery_failed",
          "Setup AP recovery aborted: a NetworkManager call timed out; not retrying blindly",
          { stage: "activate-ap", attempts: attempt, tempDeleted, callTimeout: true, cause: error });
      }
      lastError = error;
      logger?.warn?.("restoreSetupAp activation attempt failed", { attempt, code: error?.code });
      if (attempt < attempts) await sleep(pauseMs);
    }
  }
  throw new SetupApError("setup_ap_recovery_failed",
    "Setup AP could not be restored within the bounded number of attempts",
    { stage: "activate-ap", attempts, tempDeleted, cause: lastError });
}

function isWorking(active) {
  return active?.state === ACTIVATED && Boolean(active?.ipv4Addresses?.[0]?.address);
}

/**
 * Startup / post-restart reconciliation by current NetworkManager facts only
 * (§2.4 — no operation journal is reconstructed):
 *  - triple-verified temp that is Activated+IPv4 ⇒ promotion via the injected
 *    promoter (never deleted, AP not touched first);
 *  - other triple-verified temps ⇒ deleted;
 *  - then a working home profile ⇒ normal, an active AP ⇒ already in setup,
 *    otherwise AP restore only if setup was triggered (provisioning/owner
 *    command, or this still-living helper was in a setup session before an
 *    NM restart). Without a trigger, absence of a network alone never
 *    enables the AP.
 */
export async function reconcileStartup({
  client,
  expectedApUuid = null,
  setupTriggered = false,
  wasInSetupSession = false,
  promoteTemp = null,
  interfaceName = "wlan0",
  restoreOptions = {},
  logger = null,
} = {}) {
  // Strict device confirmation FIRST, before any profile mutation: without a
  // wlan0 Wi-Fi device (deviceType 2) no active connection can be attributed
  // to the expected interface, so reconciliation is ambiguous and fails
  // closed — nothing is deleted, promoted or activated. There is no legacy
  // skip for clients without getDevices(); test doubles must provide it.
  if (typeof client.getDevices !== "function") {
    throw new SetupApError("wifi_device_unavailable",
      "Setup AP reconciliation requires a device list from NetworkManager",
      { stage: "find-device" });
  }
  const devices = await client.getDevices();
  const device = devices.find((d) => d.interfaceName === interfaceName && d.deviceType === 2);
  if (!device?.path) {
    throw new SetupApError("wifi_device_not_found",
      `Required Wi-Fi device ${interfaceName} (deviceType 2) not found; refusing reconciliation`,
      { stage: "find-device" });
  }
  const devicePath = device.path;
  const onDevice = (a) => Array.isArray(a?.devices) && a.devices.includes(devicePath);
  const workingOnDevice = (a) => isWorking(a) && onDevice(a);

  const paths = await client.listProfilePaths();
  const temps = [];
  for (const path of paths) {
    const settings = await client.getProfileSettings(path);
    if (isOwnTempProfile(settings)) {
      temps.push({ path, uuid: String(settings.connection.uuid) });
    }
  }
  const actives = await client.getActiveConnections();
  const tempPaths = new Set(temps.map((t) => t.path));

  const activatedTemp = actives.find((a) => workingOnDevice(a) && tempPaths.has(a.connection));
  if (activatedTemp) {
    if (!promoteTemp) {
      throw new SetupApError("temp_promotion_unavailable",
        "An activated temp profile exists but no promoter is configured; leaving it untouched",
        { stage: "promote-temp", tempPath: activatedTemp.connection });
    }
    const settings = await client.getProfileSettings(activatedTemp.connection, { includeSecrets: true });
    const promoted = await promoteTemp({ tempPath: activatedTemp.connection, settings, active: activatedTemp });
    // A promoted outcome is only clean when no other verified temp survives.
    let deletedTemp = false;
    for (const temp of temps) {
      if (temp.path === activatedTemp.connection) continue;
      await deleteVerifiedTemp(client, { tempPath: temp.path, expectedUuid: temp.uuid });
      deletedTemp = true;
      logger?.warn?.("reconcileStartup: deleted leftover temp profile", { path: temp.path });
    }
    return { action: "promoted", tempPath: activatedTemp.connection, promoted, deletedTemp };
  }

  let deletedTemp = false;
  for (const temp of temps) {
    await deleteVerifiedTemp(client, { tempPath: temp.path, expectedUuid: temp.uuid });
    deletedTemp = true;
    logger?.warn?.("reconcileStartup: deleted leftover temp profile", { path: temp.path });
  }

  // Stage 4J-R1: a genuine absence of the AP profile is findSetupApProfile's
  // own null result. A NetworkManager read failure must NOT be swallowed
  // into that null: it propagates so startup reconciliation retries a
  // transient failure or fails closed on a permanent one, instead of
  // reporting a confidently-idle state that was never actually verified.
  const ap = expectedApUuid ? await findSetupApProfile(client, expectedApUuid) : null;
  const apUuidLc = expectedApUuid ? String(expectedApUuid).toLowerCase() : null;
  const isApActiveCandidate = (a) => a.id === SETUP_AP_PROFILE_ID
    || (ap && a.connection === ap.path)
    || (apUuidLc && String(a.uuid ?? "").toLowerCase() === apUuidLc);
  // Strict AP confirmation: anchored UUID + trusted AP profile path +
  // Activated + IPv4 on the expected device. An AP-shaped active connection
  // that cannot be confirmed this way is ambiguous state, not "idle".
  const apActive = actives.find((a) => workingOnDevice(a) && ap && a.connection === ap.path
    && String(a.uuid ?? "").toLowerCase() === apUuidLc);
  const apCandidateUnverified = actives.find((a) => onDevice(a) && isApActiveCandidate(a) && a !== apActive);
  if (apCandidateUnverified) {
    throw new SetupApError("setup_ap_ambiguous",
      "An AP-shaped active connection could not be verified against the anchored Setup AP UUID/device/IPv4",
      { stage: "verify-ap", deletedTemp, connection: apCandidateUnverified.connection ?? null });
  }
  if (apActive) {
    return {
      action: "ap-active", deletedTemp,
      apActiveConnection: { path: apActive.connection, uuid: apActive.uuid, id: apActive.id },
    };
  }

  const home = actives.find((a) => workingOnDevice(a) && !isApActiveCandidate(a));
  if (home) {
    // A "connected" outcome may only be derived from a strictly owned
    // Miroli permanent profile that is this active connection (path + UUID
    // must match the active object); any other working STA profile (user /
    // home network) is normal operation, never a restored attempt outcome.
    let permanentActive = false;
    const homeSettings = await client.getProfileSettings(home.connection).catch(() => null);
    if (homeSettings && isOwnPermanentProfile(homeSettings, { interfaceName })
      && String(homeSettings.connection.uuid).toLowerCase() === String(home.uuid ?? "").toLowerCase()) {
      permanentActive = true;
    }
    return {
      action: "normal", deletedTemp, permanentActive,
      homeActiveConnection: { path: home.connection, uuid: home.uuid, id: home.id },
    };
  }

  const triggered = setupTriggered || wasInSetupSession;
  if (!triggered) return { action: "idle", reason: "setup_not_triggered", deletedTemp };
  if (!expectedApUuid) {
    throw new SetupApError("setup_ap_unavailable",
      "Setup was triggered but no trusted Setup AP UUID anchor is available",
      { stage: "find-ap", deletedTemp });
  }
  const restored = await restoreSetupAp({ client, expectedApUuid, temp: null, ...restoreOptions });
  return { action: "ap-restored", deletedTemp, ...restored };
}
