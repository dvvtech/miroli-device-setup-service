import { constants as fsConstants } from "node:fs";
import { chmod, chown, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { randomBytes as cryptoRandomBytes, randomUUID } from "node:crypto";
import {
  SETUP_AP_PROFILE_ID, DEFAULT_AP_ANCHOR_PATH, readApUuidAnchor, isSetupApProfile,
} from "../network/setup-ap.js";
import { FLAG_TO_DISK } from "../network/try-connect.js";

/**
 * Initial provisioning of the permanent Setup AP profile + its external UUID
 * anchor (MIGRATION_PLAN §2.3, scenario 1). This is a privileged, one-off
 * provisioning component — NOT the runtime helper: the helper only reads the
 * anchor (see helper/network/setup-ap.js) and never creates or repairs it.
 *
 * Order matters for partial-failure safety: the TO_DISK profile is created
 * first and read back, the anchor file is written LAST. A failure before the
 * anchor exists is compensated by deleting the just-created profile (only
 * after re-verifying it is still the profile we created), so we never leave
 * an anchor pointing at a missing or foreign profile. The AP is never
 * activated here.
 */

export class SetupApProvisioningError extends Error {
  constructor(stage, message, details = {}) {
    super(message);
    this.name = "SetupApProvisioningError";
    this.code = "setup_ap_provisioning_failed";
    this.stage = stage;
    Object.assign(this, details);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// README "Уникальные параметры": SSID = Miroli-Setup-<4..8 uppercase hex>.
const PROVISIONED_SSID_RE = /^Miroli-Setup-[0-9A-F]{4,8}$/u;
// MIGRATION_PLAN §2.3: only the agreed RU 2.4 GHz channels; the concrete
// choice is an operator/Gate-1B decision, so it is a required input, never
// picked here.
export const ALLOWED_AP_CHANNELS = [1, 6, 11];
const AP_IPV4_ADDRESS = "192.168.4.1";
const AP_IPV4_PREFIX = 24;

function validateApParams({ uuid, ssid, psk, channel, interfaceName }) {
  if (!UUID_RE.test(String(uuid ?? ""))) {
    throw new SetupApProvisioningError("validate", "Setup AP UUID is not a canonical UUID");
  }
  if (!PROVISIONED_SSID_RE.test(String(ssid ?? ""))) {
    throw new SetupApProvisioningError("validate",
      "Setup AP SSID must match Miroli-Setup-<4-8 uppercase hex> (README unique-parameters recipe)");
  }
  if (typeof psk !== "string" || psk.length < 8 || psk.length > 63 || /[\u0000-\u001f\u007f]/u.test(psk)) {
    throw new SetupApProvisioningError("validate", "Setup AP PSK must be 8-63 printable characters");
  }
  if (!ALLOWED_AP_CHANNELS.includes(channel)) {
    throw new SetupApProvisioningError("validate",
      `Setup AP channel must be one of the agreed RU channels ${ALLOWED_AP_CHANNELS.join("/")}; `
      + "it is a required provisioning input, not chosen here");
  }
  if (!interfaceName || typeof interfaceName !== "string") {
    throw new SetupApProvisioningError("validate", "Setup AP interface name is required");
  }
}

/** README recipes: 2 random bytes hex for the SSID suffix; 12 random bytes -> 16-char Base64URL PSK. */
export function generateSetupApCredentials(randomBytes = cryptoRandomBytes) {
  const suffix = Buffer.from(randomBytes(2)).toString("hex").toUpperCase();
  const psk = Buffer.from(randomBytes(12)).toString("base64url");
  return { ssid: `Miroli-Setup-${suffix}`, psk };
}

/** Permanent TO_DISK AP profile settings, MIGRATION_PLAN §2.3 table. PSK goes only into the NM profile. */
export function buildSetupApSettings({ uuid, ssid, psk, channel, interfaceName = "wlan0" } = {}) {
  const canonicalUuid = String(uuid ?? "").toLowerCase();
  validateApParams({ uuid: canonicalUuid, ssid, psk, channel, interfaceName });
  return {
    connection: {
      id: SETUP_AP_PROFILE_ID,
      uuid: canonicalUuid,
      type: "802-11-wireless",
      autoconnect: false,
      "interface-name": interfaceName,
    },
    "802-11-wireless": {
      ssid: Buffer.from(ssid, "utf8"),
      mode: "ap",
      band: "bg",
      channel,
    },
    "802-11-wireless-security": { "key-mgmt": "wpa-psk", psk },
    // NM 1.52 D-Bus schema (nm-settings-dbus, ipv4 setting): "address-data" is
    // aa{sv} of {address:s, prefix:u}; the legacy "addresses" key is a
    // deprecated aau and the daemon ignores address-data when it is sent.
    ipv4: { method: "shared", "address-data": [{ address: AP_IPV4_ADDRESS, prefix: AP_IPV4_PREFIX }] },
    ipv6: { method: "ignore" },
  };
}

function decodeSsid(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (Array.isArray(value)) return Buffer.from(value.map((n) => Number(n) & 0xff)).toString("utf8");
  return "";
}

function ipv4Be32ToString(value) {
  const n = Number(value) >>> 0;
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

/**
 * Strict readback check: every provisioned parameter must be PRESENT and
 * equal — a missing value never passes. The only tolerated variation is
 * NetworkManager's own representation of the same fact: SSID as ay bytes,
 * and the IPv4 address either in the current "address-data" aa{sv} form
 * ({address:s, prefix:u}) or, if NM returns only the deprecated legacy
 * "addresses" aau form ([addr-be32, prefix, gateway-be32]), in that form.
 * If "address-data" is present it is authoritative. Either form must contain
 * EXACTLY ONE entry, and it must be exactly 192.168.4.1/24 — extra entries
 * (correct or not) fail the check.
 * (PSK excluded: the client redacts secrets on readback.)
 */
export function isProvisionedApSettings(settings, { uuid, ssid, channel, interfaceName = "wlan0" } = {}) {
  if (!settings || typeof settings !== "object") return false;
  if (!isSetupApProfile(settings, uuid)) return false;
  const con = settings.connection;
  if (con.id !== SETUP_AP_PROFILE_ID) return false;
  if (con.type !== "802-11-wireless") return false;
  if (typeof con.uuid !== "string" || con.uuid.toLowerCase() !== String(uuid ?? "").toLowerCase()) return false;
  if (con.autoconnect !== false) return false;
  if (con["interface-name"] !== interfaceName) return false;
  const wl = settings["802-11-wireless"];
  if (!wl || typeof wl !== "object") return false;
  if (!ssid || decodeSsid(wl.ssid) !== ssid) return false;
  if (wl.mode !== "ap") return false;
  if (wl.band !== "bg") return false;
  if (!Number.isInteger(channel) || !Number.isInteger(Number(wl.channel)) || Number(wl.channel) !== channel) return false;
  if (settings["802-11-wireless-security"]?.["key-mgmt"] !== "wpa-psk") return false;
  const ipv4 = settings.ipv4;
  if (!ipv4 || ipv4.method !== "shared") return false;
  if ("address-data" in ipv4) {
    const data = ipv4["address-data"];
    if (!Array.isArray(data) || data.length !== 1) return false;
    const [only] = data;
    if (!only || typeof only !== "object"
      || only.address !== AP_IPV4_ADDRESS || only.prefix !== AP_IPV4_PREFIX) return false;
  } else if ("addresses" in ipv4) {
    // Equivalent legacy aau representation: [address(be32), prefix, gateway(be32)].
    const legacy = ipv4.addresses;
    if (!Array.isArray(legacy) || legacy.length !== 1) return false;
    const [only] = legacy;
    if (!Array.isArray(only) || ipv4Be32ToString(only[0]) !== AP_IPV4_ADDRESS
      || only[1] !== AP_IPV4_PREFIX) return false;
  } else {
    return false;
  }
  if (settings.ipv6?.method !== "ignore") return false;
  return true;
}

async function readExistingAnchor(anchorPath) {
  try {
    return await readApUuidAnchor({ anchorPath });
  } catch (error) {
    // Absent anchor is the normal pre-provisioning state; every other anchor
    // problem (invalid content, wrong owner/mode, symlink, unreadable for a
    // reason other than absence) is fail-closed: provisioning refuses rather
    // than overwriting an unknown anchor.
    if (error?.anchorReason === "anchor_unreadable"
      && ["ENOENT", "ENOTDIR"].includes(error.cause?.code)) return null;
    throw new SetupApProvisioningError("read-anchor",
      "Existing Setup AP UUID anchor is present but invalid or unreadable; refusing to overwrite it",
      { cause: error });
  }
}

/**
 * Validate an EXISTING anchor directory (e.g. /etc/miroli) without touching
 * it: lstat must show a plain directory (never a symlink), and on POSIX it
 * must be owned by uid:gid (root:root in production) with mode exactly 0700.
 * Returns true if present+valid, false if absent. A present-but-nonconforming
 * directory is never "fixed" (no chmod/chown) — provisioning fails closed and
 * the operator must repair it explicitly.
 */
export async function assertAnchorDirectory(dir, { uid = 0, gid = 0, stage = "validate-anchor-dir" } = {}) {
  let stat;
  try {
    stat = await lstat(dir);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw new SetupApProvisioningError(stage, "Cannot inspect the anchor directory", { cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SetupApProvisioningError(stage, "Anchor directory is not a plain directory (symlink or non-directory)");
  }
  if (process.platform !== "win32") {
    if (stat.uid !== uid || stat.gid !== gid) {
      throw new SetupApProvisioningError(stage, "Anchor directory owner/group mismatch; refusing to change it");
    }
    if ((stat.mode & 0o777) !== 0o700) {
      throw new SetupApProvisioningError(stage, "Anchor directory mode is not 0700; refusing to change it");
    }
  }
  return true;
}

/** Create the anchor directory we own the creation of, then pin it to uid:gid 0700 and re-verify. */
async function createAnchorDirectory(dir, uid, gid) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chown(dir, uid, gid);
    await chmod(dir, 0o700);
  }
  const present = await assertAnchorDirectory(dir, { uid, gid, stage: "write-anchor" });
  if (!present) throw new SetupApProvisioningError("write-anchor", "Anchor directory could not be created");
}

/**
 * Write the anchor: regular file, created O_EXCL (never follows a symlink,
 * never overwrites), mode 0600, owner root:root unless uid/gid are given
 * (tests pass their own uid/gid), content exactly "<uuid>\n". On any failure
 * the partially created file is removed again. The parent directory is
 * validated by assertAnchorDirectory; a pre-existing nonconforming directory
 * is never repaired here.
 */
export async function writeApUuidAnchor(anchorPath, uuid, { uid = 0, gid = 0 } = {}) {
  const canonical = String(uuid ?? "").toLowerCase();
  if (!UUID_RE.test(canonical)) {
    throw new SetupApProvisioningError("write-anchor", "Refusing to write a non-canonical UUID anchor");
  }
  const dir = path.dirname(anchorPath);
  let handle;
  let created = false;
  try {
    const dirPresent = await assertAnchorDirectory(dir, { uid, gid, stage: "write-anchor" });
    if (!dirPresent) await createAnchorDirectory(dir, uid, gid);
    handle = await open(anchorPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    await handle.writeFile(`${canonical}\n`, "utf8");
    // Owner first (root in production), then the strict mode; fstat verifies
    // the final state on the open fd, so there is no TOCTOU window.
    if (process.platform !== "win32" && typeof handle.chown === "function") {
      await handle.chown(uid, gid);
    }
    if (process.platform !== "win32" && typeof handle.chmod === "function") {
      await handle.chmod(0o600);
    }
    await handle.sync?.();
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("anchor is not a regular file");
    if (process.platform !== "win32") {
      if ((stat.mode & 0o777) !== 0o600) throw new Error("anchor mode is not 0600");
      if (stat.uid !== uid || stat.gid !== gid) throw new Error("anchor owner/group mismatch");
    }
    const content = await readFile(anchorPath, "utf8");
    if (content !== `${canonical}\n`) throw new Error("anchor readback mismatch");
  } catch (error) {
    await handle?.close().catch(() => {});
    handle = null;
    if (created) await unlink(anchorPath).catch(() => {});
    if (error instanceof SetupApProvisioningError) throw error;
    throw new SetupApProvisioningError("write-anchor", "Failed to write the Setup AP UUID anchor safely", { cause: error });
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Delete the profile we just created — only if a fresh read still shows our UUID. Never touches foreign profiles. */
async function compensateCreatedProfile(client, profilePath, uuid) {
  try {
    const settings = await client.getProfileSettings(profilePath);
    if (settings?.connection?.id !== SETUP_AP_PROFILE_ID
      || String(settings?.connection?.uuid ?? "").toLowerCase() !== uuid) {
      return { deleted: false, mayRemain: true };
    }
    await client.deleteConnection(profilePath);
    return { deleted: true, mayRemain: false };
  } catch {
    return { deleted: false, mayRemain: true };
  }
}

async function removeOwnAnchor(anchorPath, uuid) {
  try {
    const content = await readFile(anchorPath, "utf8");
    if (content.trim().toLowerCase() !== uuid) return false;
    await unlink(anchorPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Provision the permanent Setup AP profile and its external anchor.
 * Idempotent: an already correctly provisioned pair (anchor + exactly one
 * matching profile) is returned unchanged. Any inconsistent pre-existing
 * state (anchor without profile, profile without anchor, foreign/duplicate
 * `miroli-setup-ap`, invalid anchor) fails closed with NO mutations — such
 * state is never silently adopted or overwritten; it needs operator recovery.
 * The AP is not activated.
 */
export async function provisionSetupAp({
  client, anchorPath = DEFAULT_AP_ANCHOR_PATH, channel,
  ssid, psk, interfaceName = "wlan0",
  uuidFactory = randomUUID, randomBytes = cryptoRandomBytes,
  uid = 0, gid = 0, logger = null, writeAnchor = writeApUuidAnchor,
} = {}) {
  if (!client) throw new SetupApProvisioningError("validate", "A NetworkManager client is required");
  // Validate the channel (required input) before touching anything.
  if (!ALLOWED_AP_CHANNELS.includes(channel)) {
    throw new SetupApProvisioningError("validate",
      `Setup AP channel must be one of ${ALLOWED_AP_CHANNELS.join("/")}; it is a required provisioning input`);
  }
  // If the anchor directory already exists it must be a plain root-owned
  // 0700 directory; a symlink/wrong owner/mode fails closed BEFORE any
  // profile mutation and is never auto-repaired. An absent directory is
  // created (and pinned) only at anchor-write time.
  await assertAnchorDirectory(path.dirname(anchorPath), { uid, gid });
  const anchoredUuid = await readExistingAnchor(anchorPath);

  const profiles = [];
  for (const p of await client.listProfilePaths()) {
    profiles.push({ path: p, settings: await client.getProfileSettings(p) });
  }
  const apProfiles = profiles.filter((x) => x.settings?.connection?.id === SETUP_AP_PROFILE_ID);

  if (anchoredUuid) {
    const matching = apProfiles.filter((x) => isProvisionedApSettings(
      x.settings, { uuid: anchoredUuid, ssid: decodeSsid(x.settings?.["802-11-wireless"]?.ssid), channel: Number(x.settings?.["802-11-wireless"]?.channel ?? channel), interfaceName },
    ));
    // Already provisioned only if exactly the anchored profile exists and no
    // other lookalike competes with it.
    const trusted = apProfiles.length === 1 && matching.length === 1;
    if (!trusted) {
      throw new SetupApProvisioningError("scan-existing",
        "Anchor exists but no single matching Setup AP profile; refusing to overwrite either side",
        { anchoredUuid });
    }
    return { outcome: "already-provisioned", uuid: anchoredUuid, path: matching[0].path, anchorPath };
  }
  if (apProfiles.length > 0) {
    // A miroli-setup-ap profile without an anchor is unknown state (possibly
    // an orphan of a crashed earlier run, possibly foreign): never adopt it
    // by writing its UUID as the anchor, and never overwrite/delete it here.
    throw new SetupApProvisioningError("scan-existing",
      "A miroli-setup-ap profile exists without an anchor; refusing to adopt or overwrite it (operator recovery required)");
  }

  const uuid = String(uuidFactory()).toLowerCase();
  const credentials = (ssid != null || psk != null)
    ? { ssid, psk }
    : generateSetupApCredentials(randomBytes);
  const settings = buildSetupApSettings({
    uuid, ssid: credentials.ssid, psk: credentials.psk, channel, interfaceName,
  });

  let profilePath;
  try {
    ({ path: profilePath } = await client.addConnection2(settings, FLAG_TO_DISK));
  } catch (error) {
    throw new SetupApProvisioningError("create-profile", "Failed to create the permanent Setup AP profile", { cause: error });
  }

  let anchorCreated = false;
  try {
    const readback = await client.getProfileSettings(profilePath);
    if (!isProvisionedApSettings(readback, { uuid, ssid: credentials.ssid, channel, interfaceName })) {
      throw new SetupApProvisioningError("verify-profile",
        "Created Setup AP profile readback does not match the provisioned settings", { profilePath });
    }
    await writeAnchor(anchorPath, uuid, { uid, gid });
    anchorCreated = true;
    // Final cross-check: anchor value AND the full strict profile readback.
    const finalAnchor = await readApUuidAnchor({ anchorPath });
    const finalSettings = await client.getProfileSettings(profilePath);
    if (finalAnchor !== uuid
      || !isProvisionedApSettings(finalSettings, { uuid, ssid: credentials.ssid, channel, interfaceName })) {
      throw new SetupApProvisioningError("verify-final",
        "Final anchor/profile cross-check failed", { profilePath });
    }
  } catch (error) {
    // Partial failure: remove the anchor only if we just wrote it for this
    // UUID, and remove the profile only if it is still ours. Either way the
    // helper stays fail-closed (no anchor => no trusted AP).
    if (anchorCreated) await removeOwnAnchor(anchorPath, uuid);
    const compensation = await compensateCreatedProfile(client, profilePath, uuid);
    const failure = error instanceof SetupApProvisioningError
      ? error
      : new SetupApProvisioningError("verify-profile", "Failed to verify the created Setup AP profile", { cause: error });
    failure.profilePath = profilePath;
    failure.profileDeleted = compensation.deleted;
    failure.profileMayRemain = compensation.mayRemain;
    failure.anchorRemoved = anchorCreated;
    logger?.warn?.("setup AP provisioning failed; compensation attempted",
      { stage: failure.stage, profileDeleted: compensation.deleted, profileMayRemain: compensation.mayRemain });
    throw failure;
  }

  return { outcome: "created", uuid, path: profilePath, ssid: credentials.ssid, anchorPath };
}
