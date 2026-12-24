import { randomUUID } from "node:crypto";
import { NmDbusUnavailableError, isUnknownObjectError } from "./nm-dbus-client.js";

export const FLAG_TO_DISK = 0x1;
export const FLAG_IN_MEMORY = 0x2;
const TEMP_PREFIX = "miroli-setup-";
const PERMANENT_PREFIX = "miroli-permanent-";
const ACTIVATED = 2;
const DEACTIVATED = 4;

export class TryConnectError extends Error {
  constructor(code, stage, message, details = {}) {
    super(message);
    this.name = "TryConnectError";
    this.code = code;
    this.stage = stage;
    Object.assign(this, details);
  }
}

function decodeSsid(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (Array.isArray(value)) return Buffer.from(value.map((n) => Number(n) & 0xff)).toString("utf8");
  return "";
}

/**
 * Triple check that a profile is a Miroli setup temp profile: id suffix equals
 * connection.uuid, type is wireless; optionally exact attempt UUID and SSID.
 */
export function isOwnTempProfile(settings, { expectedUuid = null, expectedSsid = null } = {}) {
  const con = settings?.connection;
  if (!con || con.type !== "802-11-wireless") return false;
  const id = String(con.id ?? "");
  const uuid = String(con.uuid ?? "");
  if (!id.startsWith(TEMP_PREFIX) || !uuid || id.slice(TEMP_PREFIX.length) !== uuid) return false;
  if (expectedUuid && uuid !== expectedUuid) return false;
  if (expectedSsid != null && decodeSsid(settings?.["802-11-wireless"]?.ssid) !== expectedSsid) return false;
  return true;
}

export function buildConnectionSettings({ id, uuid, ssid, password, interfaceName, autoconnect }) {
  return {
    connection: {
      id,
      uuid,
      type: "802-11-wireless",
      autoconnect,
      "interface-name": interfaceName,
    },
    "802-11-wireless": { ssid: Buffer.from(ssid, "utf8"), mode: "infrastructure" },
    "802-11-wireless-security": { "key-mgmt": "wpa-psk", psk: password },
    ipv4: { method: "auto" },
    ipv6: { method: "auto" },
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stage-3 background connection attempt (approved 7-step promotion contract):
 * (1) create IN_MEMORY temp  (2) activate temp by path  (3) wait Activated+IPv4
 * (4) create separate TO_DISK permanent  (5) activate permanent by path
 * (6) wait Activated+IPv4 for the permanent profile  (7) only then delete temp.
 * On any failure the permanent candidate (if created) is deleted, but the temp
 * profile is deliberately NOT deleted here — stage-4 AP recovery removes it as
 * its first step. The password lives only in the D-Bus calls below (and in
 * NetworkManager's own root-only keyfiles); it is never logged or returned.
 *
 * `timeoutMs` is ONE overall deadline for the whole attempt: every client
 * call (including activation waits and polls) is bounded by the time
 * remaining until that deadline, so a hung D-Bus reply cannot stall the
 * attempt beyond it.
 */
export class TryConnector {
  #client;
  #timeoutMs;
  #pollIntervalMs;
  #sleep;
  #now;
  #uuidFactory;
  #logger;

  constructor({
    client,
    timeoutMs = 30_000,
    pollIntervalMs = 500,
    sleep = defaultSleep,
    now = () => Date.now(),
    uuidFactory = randomUUID,
    logger = null,
  } = {}) {
    if (!client) throw new TypeError("client is required");
    this.#client = client;
    this.#timeoutMs = timeoutMs;
    this.#pollIntervalMs = pollIntervalMs;
    this.#sleep = sleep;
    this.#now = now;
    this.#uuidFactory = uuidFactory;
    this.#logger = logger;
  }

  // Failure context for recovery: once the temp profile exists, every error
  // leaving the attempt must carry its path (and attempt UUID) so the adapter
  // can run verified cleanup + AP recovery instead of leaking the profile.
  #ctxDetails(ctx) {
    return {
      tempPath: ctx.tempPath ?? null,
      permanentPath: ctx.permanentPath ?? null,
      attemptUuid: ctx.attemptUuid ?? null,
    };
  }

  #timeoutError(ctx) {
    return new TryConnectError("attempt_timeout", ctx.stage,
      "Connection attempt exceeded its overall deadline",
      this.#ctxDetails(ctx));
  }

  /**
   * Bound one client call by the time remaining until the overall deadline.
   * A timeout does NOT cancel the underlying D-Bus call: if `onTimeout` is
   * given it receives the still-pending operation promise (and the timeout
   * error) once the deadline wins, and decides the outcome after observing
   * the call's actual settlement — used for AddConnection2(TO_DISK), whose
   * late success must be compensated, never silently left behind. Without a
   * handler the late rejection (if any) is swallowed to avoid an unhandled
   * rejection; the call's result is then simply discarded.
   * `graceMs` extends the bound for post-deadline cleanup calls.
   */
  async #call(ctx, stage, operation, { graceMs = 0, onTimeout = null } = {}) {
    ctx.stage = stage;
    const remaining = ctx.deadline - this.#now();
    if (remaining <= 0 && !graceMs) throw this.#timeoutError(ctx);
    const timeoutError = this.#timeoutError(ctx);
    const operationPromise = Promise.resolve().then(operation);
    let timer = null;
    try {
      return await Promise.race([
        operationPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeoutError), Math.max(remaining, 0) + graceMs);
        }),
      ]);
    } catch (error) {
      if (error !== timeoutError) throw error;
      if (onTimeout) return await onTimeout(operationPromise, timeoutError);
      operationPromise.catch(() => {});
      throw timeoutError;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #waitActivated(ctx, activePath, { expectedUuid, expectedConnectionPath, stage }) {
    let lastState = null;
    for (;;) {
      let active;
      try {
        active = await this.#call(ctx, stage, () => this.#client.getActiveConnection(activePath));
      } catch (error) {
        // The overall deadline fired inside the poll: keep the wait-specific
        // code based on the last observed state.
        if (error?.code === "attempt_timeout") {
          const code = lastState === ACTIVATED ? "ipv4_not_obtained" : "activation_timeout";
          throw new TryConnectError(code, stage, "Timed out waiting for Activated + IPv4",
            this.#ctxDetails(ctx));
        }
        if (isUnknownObjectError(error)) {
          // Confirmed disappearance (typed UnknownObject, not message text):
          // real NM removes the ActiveConnection object instead of leaving it
          // at Deactivated. That is a failed attempt, so it must surface with
          // tempPath for verified cleanup + AP recovery.
          throw new TryConnectError("connection_failed", stage,
            "Activation ended: NetworkManager removed the ActiveConnection object",
            { ...this.#ctxDetails(ctx), cause: error, activeConnectionGone: true });
        }
        // Undefined D-Bus failure: keep the original code (do NOT relabel as
        // deactivated/authentication), but preserve tempPath/attemptUuid so
        // recovery can still run its fail-closed verified cleanup.
        throw new TryConnectError(error?.code ?? "connection_failed", stage,
          "Failed to read ActiveConnection state while waiting for activation",
          { ...this.#ctxDetails(ctx), cause: error });
      }
      lastState = active?.state ?? null;
      const identityMatches = active?.uuid === expectedUuid && active?.connection === expectedConnectionPath;
      if (identityMatches && lastState === ACTIVATED) {
        const address = active.ipv4Addresses?.[0]?.address;
        if (address) return { ipv4Address: address };
        // Activated without IPv4 yet: keep waiting until the deadline.
      } else if (identityMatches && lastState === DEACTIVATED) {
        throw new TryConnectError("connection_failed", stage,
          "Activation ended in deactivated state (for example a wrong password)",
          this.#ctxDetails(ctx));
      }
      const remaining = ctx.deadline - this.#now();
      if (remaining <= 0) {
        const code = lastState === ACTIVATED ? "ipv4_not_obtained" : "activation_timeout";
        throw new TryConnectError(code, stage, "Timed out waiting for Activated + IPv4",
          this.#ctxDetails(ctx));
      }
      await this.#sleep(Math.min(this.#pollIntervalMs, remaining));
    }
  }

  /**
   * Delete the permanent candidate after a failed promotion, surfacing any
   * failure as its own normalized error: the candidate carries
   * autoconnect=true, so silently leaving it behind would be wrong.
   */
  async #deleteCandidate(ctx, permanentPath, promotionError) {
    try {
      // Cleanup is allowed a grace window past the attempt deadline: the
      // deadline bounds the attempt, it must not prevent compensation.
      await this.#call(ctx, "cleanup-permanent", () => this.#client.deleteConnection(permanentPath),
        { graceMs: this.#timeoutMs });
    } catch (cleanupError) {
      throw new TryConnectError("permanent_candidate_cleanup_failed",
        promotionError?.stage ?? ctx.stage,
        "Failed promotion left a permanent profile that could not be deleted; "
          + "the permanent profile may still exist in NetworkManager",
        {
          tempPath: ctx.tempPath,
          permanentPath,
          attemptUuid: ctx.attemptUuid ?? null,
          permanentMayRemain: true,
          cause: cleanupError,
          promotionError,
        });
    }
  }

  async run({ ssid, password, interfaceName = "wlan0", attemptUuid = this.#uuidFactory() } = {}) {
    if (!ssid || !password) {
      throw new TryConnectError("invalid_request", "validate", "SSID and password are required");
    }
    // One overall deadline for the entire attempt (all stages and polls).
    const ctx = {
      deadline: this.#now() + this.#timeoutMs,
      stage: "preclean",
      tempPath: null,
      permanentPath: null,
      attemptUuid: null,
    };
    // Pre-clean: remove leftover temp profiles from earlier attempts (triple check only).
    for (const path of await this.#call(ctx, "preclean", () => this.#client.listProfilePaths())) {
      const settings = await this.#call(ctx, "preclean", () => this.#client.getProfileSettings(path));
      if (isOwnTempProfile(settings)) {
        await this.#call(ctx, "preclean", () => this.#client.deleteConnection(path));
      }
    }

    const devices = await this.#call(ctx, "find-device", () => this.#client.getDevices());
    const device = devices.find((d) => d.interfaceName === interfaceName && d.deviceType === 2)
      ?? devices.find((d) => d.interfaceName === interfaceName);
    if (!device) throw new NmDbusUnavailableError(`Wi-Fi device ${interfaceName} not found`);

    // (1) Temporary IN_MEMORY profile for this attempt.
    const tempSettings = buildConnectionSettings({
      id: `${TEMP_PREFIX}${attemptUuid}`, uuid: attemptUuid, ssid, password,
      interfaceName, autoconnect: false,
    });
    const { path: tempPath } = await this.#call(ctx, "create-temp",
      () => this.#client.addConnection2(tempSettings, FLAG_IN_MEMORY));
    ctx.tempPath = tempPath;
    ctx.attemptUuid = attemptUuid;

    try {
      // Re-read and re-verify ownership before touching the radio.
      const readback = await this.#call(ctx, "verify-temp", () => this.#client.getProfileSettings(tempPath));
      if (!isOwnTempProfile(readback, { expectedUuid: attemptUuid, expectedSsid: ssid })) {
        throw new TryConnectError("connection_failed", "verify-temp",
          "Temporary profile readback did not match the attempt", this.#ctxDetails(ctx));
      }

      // (2)+(3) Activate temp by its object path; wait for Activated + IPv4.
      const tempActivePath = await this.#call(ctx, "activate-temp",
        () => this.#client.activateConnection(tempPath, device.path));
      const tempWait = await this.#waitActivated(ctx, tempActivePath, {
        expectedUuid: attemptUuid, expectedConnectionPath: tempPath, stage: "activate-temp",
      });

      return await this.#promote(ctx, {
        tempPath, attemptUuid, ssid, password, interfaceName, device,
        fallbackIpv4: tempWait.ipv4Address,
      });
    } catch (error) {
      // From here on a temp profile exists: no error may escape without its
      // path and attempt UUID, or adapter recovery cannot clean up safely.
      if (error instanceof TryConnectError) {
        if (!error.tempPath) error.tempPath = tempPath;
        if (!error.attemptUuid) error.attemptUuid = attemptUuid;
        throw error;
      }
      throw new TryConnectError(error?.code ?? "connection_failed",
        ctx.stage ?? "activate-temp",
        "Connection attempt failed after temporary profile creation",
        { ...this.#ctxDetails(ctx), cause: error });
    }
  }

  async #promote(ctx, { tempPath, attemptUuid, ssid, password, interfaceName, device, fallbackIpv4 = null }) {
    // (4) Separate permanent TO_DISK profile with the same settings (new UUID).
    const permanentUuid = this.#uuidFactory();
    const permanentSettings = buildConnectionSettings({
      id: `${PERMANENT_PREFIX}${permanentUuid}`, uuid: permanentUuid, ssid, password,
      interfaceName, autoconnect: true,
    });
    let permanentPath = null;
    try {
      ({ path: permanentPath } = await this.#call(ctx, "create-permanent",
        () => this.#client.addConnection2(permanentSettings, FLAG_TO_DISK), {
          // AddConnection2 cannot be cancelled: if it succeeds after the
          // deadline, delete the late-created permanent profile before
          // reporting the timeout (its path is recorded on the error).
          onTimeout: async (latePromise, timeoutError) => {
            // Bound the wait for the late result by a finite grace window so a
            // never-settling D-Bus call cannot hang run() past the deadline.
            let timer = null;
            const settled = latePromise.then(
              (late) => ({ late }),
              (error) => ({ error }),
            );
            const outcome = await Promise.race([
              settled,
              new Promise((resolve) => {
                timer = setTimeout(() => resolve("grace-expired"), this.#timeoutMs);
              }),
            ]);
            clearTimeout(timer);
            if (outcome === "grace-expired") {
              // Outcome unknown: the profile may or may not have been created.
              // Report exactly that — never claim it was deleted. If the call
              // ever settles successfully afterwards, best-effort delete it in
              // the background and log the result.
              settled.then(async ({ late }) => {
                if (!late) return;
                try {
                  await this.#deleteCandidate(ctx, late.path, timeoutError);
                } catch (error) {
                  this.#logger?.warn?.("tryConnect: background cleanup of late permanent profile failed",
                    { path: late.path, code: error?.code });
                }
              });
              throw new TryConnectError("permanent_creation_outcome_unknown", "create-permanent",
                "Permanent profile creation did not settle within the grace window after the deadline; "
                  + "its outcome is unknown and a permanent profile may still exist in NetworkManager",
                {
                  tempPath,
                  permanentPath: null,
                  attemptUuid,
                  permanentMayRemain: true,
                  permanentOutcomeUnknown: true,
                  cause: timeoutError,
                });
            }
            if (outcome.error) throw timeoutError; // creation ultimately failed: nothing to clean up
            const late = outcome.late;
            ctx.permanentPath = late.path;
            timeoutError.permanentPath = late.path;
            await this.#deleteCandidate(ctx, late.path, timeoutError);
            throw timeoutError;
          },
        }));
      ctx.permanentPath = permanentPath;
      // (5)+(6) Activate permanent by its path; wait for ITS Activated + IPv4.
      const permanentActivePath = await this.#call(ctx, "activate-permanent",
        () => this.#client.activateConnection(permanentPath, device.path));
      const permanentWait = await this.#waitActivated(ctx, permanentActivePath, {
        expectedUuid: permanentUuid, expectedConnectionPath: permanentPath,
        stage: "activate-permanent",
      });
      // (7) Only now — permanent confirmed working — delete the temp profile,
      // after re-verifying it still passes the triple check + exact attempt match.
      const tempNow = await this.#call(ctx, "delete-temp", () => this.#client.getProfileSettings(tempPath));
      let tempDeleted = false;
      if (isOwnTempProfile(tempNow, { expectedUuid: attemptUuid, expectedSsid: ssid })) {
        await this.#call(ctx, "delete-temp", () => this.#client.deleteConnection(tempPath));
        tempDeleted = true;
      } else {
        this.#logger?.warn?.("tryConnect: temp profile no longer matches attempt; not deleting", { tempPath });
      }
      return {
        outcome: "connected",
        attemptUuid,
        permanentUuid,
        permanentPath,
        ipv4Address: permanentWait.ipv4Address ?? fallbackIpv4 ?? null,
        tempDeleted,
      };
    } catch (error) {
      // Promotion failed: remove the permanent candidate, keep the temp for
      // stage-4 AP recovery (never delete it here). If the candidate cannot
      // be removed, that failure is reported separately (see #deleteCandidate).
      if (permanentPath) await this.#deleteCandidate(ctx, permanentPath, error);
      if (error instanceof TryConnectError) throw error;
      throw new TryConnectError(error?.code ?? "connection_failed",
        permanentPath ? "activate-permanent" : "create-permanent",
        "Promotion to a permanent profile failed", { tempPath, permanentPath, attemptUuid, cause: error });
    }  }

  /**
   * Promote an already-activated temp profile (startup reconciliation after a
   * helper restart): the caller supplies the profile settings read with
   * secrets inside the helper; activation/IPv4 is re-verified here.
   */
  async promoteExistingTemp({ tempPath, settings, interfaceName = "wlan0" } = {}) {
    const attemptUuid = String(settings?.connection?.uuid ?? "");
    const ssid = decodeSsid(settings?.["802-11-wireless"]?.ssid);
    const password = settings?.["802-11-wireless-security"]?.psk;
    if (!isOwnTempProfile(settings, { expectedUuid: attemptUuid, expectedSsid: ssid })
      || !ssid || typeof password !== "string" || !password) {
      throw new TryConnectError("connection_failed", "promote-existing",
        "Temp profile settings are incomplete or do not match the attempt", { tempPath, attemptUuid });
    }
    const ctx = {
      deadline: this.#now() + this.#timeoutMs,
      stage: "promote-existing",
      tempPath,
      permanentPath: null,
      attemptUuid,
    };
    const devices = await this.#call(ctx, "find-device", () => this.#client.getDevices());
    const device = devices.find((d) => d.interfaceName === interfaceName && d.deviceType === 2)
      ?? devices.find((d) => d.interfaceName === interfaceName);
    if (!device) throw new NmDbusUnavailableError(`Wi-Fi device ${interfaceName} not found`);
    const actives = await this.#call(ctx, "promote-existing", () => this.#client.getActiveConnections());
    const active = actives.find((a) => a.connection === tempPath && a.state === ACTIVATED
      && a.ipv4Addresses?.[0]?.address);
    if (!active) {
      throw new TryConnectError("connection_failed", "promote-existing",
        "Temp profile is not Activated + IPv4", { tempPath, attemptUuid });
    }
    return this.#promote(ctx, {
      tempPath, attemptUuid, ssid, password, interfaceName, device,
      fallbackIpv4: active.ipv4Addresses[0].address,
    });
  }
}
