import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isOwnTempProfile } from "./try-connect.js";

export const SETUP_AP_PROFILE_ID = "miroli-setup-ap";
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
async function boundedCall(stage, operation, callTimeoutMs) {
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
      // Production helper runs as root: anchor must be root:root 0600. When the
      // reader itself is unprivileged (dev/CI), owner and group must be the
      // reader's own uid/gid instead — never a third party. Mode is strict.
      const expectedUid = process.getuid?.() === 0 ? 0 : process.getuid?.();
      const expectedGid = process.getgid?.() === 0 ? 0 : process.getgid?.();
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
  restoreOptions = {},
  logger = null,
} = {}) {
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

  const activatedTemp = actives.find((a) => isWorking(a) && tempPaths.has(a.connection));
  if (activatedTemp) {
    if (!promoteTemp) {
      throw new SetupApError("temp_promotion_unavailable",
        "An activated temp profile exists but no promoter is configured; leaving it untouched",
        { stage: "promote-temp", tempPath: activatedTemp.connection });
    }
    const settings = await client.getProfileSettings(activatedTemp.connection, { includeSecrets: true });
    const promoted = await promoteTemp({ tempPath: activatedTemp.connection, settings, active: activatedTemp });
    return { action: "promoted", tempPath: activatedTemp.connection, promoted };
  }

  let deletedTemp = false;
  for (const temp of temps) {
    await deleteVerifiedTemp(client, { tempPath: temp.path, expectedUuid: temp.uuid });
    deletedTemp = true;
    logger?.warn?.("reconcileStartup: deleted leftover temp profile", { path: temp.path });
  }

  const ap = expectedApUuid ? await findSetupApProfile(client, expectedApUuid).catch(() => null) : null;
  const homeActive = actives.some((a) => isWorking(a) && (!ap || a.connection !== ap.path) && a.id !== SETUP_AP_PROFILE_ID);
  if (homeActive) return { action: "normal", deletedTemp };
  const apActive = actives.some((a) => isWorking(a) && (a.id === SETUP_AP_PROFILE_ID || (ap && a.connection === ap.path)));
  if (apActive) return { action: "ap-active", deletedTemp };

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
