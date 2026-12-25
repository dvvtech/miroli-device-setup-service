import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const NM = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const SETTINGS_PATH = `${NM_PATH}/Settings`;
const PROPS = "org.freedesktop.DBus.Properties";
const IFACE_NM = NM;
const IFACE_SETTINGS = `${NM}.Settings`;
const IFACE_CONN = `${NM}.Settings.Connection`;
const IFACE_DEVICE = `${NM}.Device`;
const IFACE_WIRELESS = `${NM}.Device.Wireless`;
const IFACE_ACTIVE = `${NM}.Connection.Active`;
const IFACE_IP4 = `${NM}.IP4Config`;
const IFACE_AP = `${NM}.AccessPoint`;
const SECRET_KEYS = /^(psk|password|passphrase|secret|wep-key\d|leap-password)$/i;

export const DBUS_UNKNOWN_OBJECT_ERROR = "org.freedesktop.DBus.Error.UnknownObject";

/**
 * Typed D-Bus error name carried by an error (or its cause chain), if any.
 * dbus-next rejections are DBusError instances (`name === "DBusError"`) whose
 * `type` is the wire error name; the reply is also kept as `reply.errorName`.
 * Exception message text is deliberately NOT consulted: only typed fields
 * count as evidence that an object does not exist.
 */
export function dbusErrorNameOf(error) {
  const seen = new Set();
  for (let current = error; current && typeof current === "object" && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (typeof current.dbusErrorName === "string" && current.dbusErrorName) return current.dbusErrorName;
    if (typeof current.reply?.errorName === "string" && current.reply.errorName) return current.reply.errorName;
    if (current.name === "DBusError" && typeof current.type === "string" && current.type) return current.type;
    if (typeof current.name === "string" && current.name.includes(".")) return current.name;
  }
  return null;
}

/** True only for a confirmed UnknownObject from the bus, never for generic failures. */
export function isUnknownObjectError(error) {
  return dbusErrorNameOf(error) === DBUS_UNKNOWN_OBJECT_ERROR;
}

export class NmDbusUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "NmDbusUnavailableError";
    this.code = "network_manager_unavailable";
    this.dbusErrorName = dbusErrorNameOf(options?.cause);
    this.objectGone = this.dbusErrorName === DBUS_UNKNOWN_OBJECT_ERROR;
  }
}

/** Unwrap dbus-next Variant values to plain JS; secret-named keys are dropped to a marker. */
export function unwrapDbusValue(value, { redactSecrets = true } = {}) {
  if (value && typeof value === "object" && "signature" in value && "value" in value) {
    return unwrapDbusValue(value.value, { redactSecrets });
  }
  if (Array.isArray(value)) return value.map((entry) => unwrapDbusValue(entry, { redactSecrets }));
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value) : value.toString();
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactSecrets && SECRET_KEYS.test(key)
        ? "<redacted>" : unwrapDbusValue(entry, { redactSecrets });
    }
    return out;
  }
  return value;
}

/** Wrap plain settings into the dbus-next `a{sa{sv}}` shape (leaf -> Variant). */
export function wrapDbusSettings(settings, Variant) {
  const wrapLeaf = (value) => {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return new Variant("ay", Buffer.from(value));
    if (typeof value === "boolean") return new Variant("b", value);
    if (typeof value === "number") return new Variant("u", value);
    if (Array.isArray(value)) {
      // e.g. ipv4.addresses: [{address, prefix}] -> aa{sv}; scalar arrays -> as/au.
      if (value.length && value.every((v) => v && typeof v === "object" && !Buffer.isBuffer(v) && !(v instanceof Uint8Array))) {
        return new Variant("aa{sv}", value.map((entry) => {
          const wrapped = {};
          for (const [k, v] of Object.entries(entry)) wrapped[k] = wrapLeaf(v);
          return wrapped;
        }));
      }
      if (value.every((v) => typeof v === "number")) return new Variant("au", value);
      return new Variant("as", value.map(String));
    }
    return new Variant("s", String(value));
  };
  const out = {};
  for (const [section, values] of Object.entries(settings)) {
    out[section] = {};
    for (const [key, value] of Object.entries(values)) {
      // NMSettingWirelessSecurity.pmf is an int32 property in NM 1.52.1
      // (0=default, 1=disable, 2=optional, 3=required); every other numeric
      // leaf used here is uint32. Sending "u" for pmf would be a D-Bus type
      // mismatch, so it gets its correct signature.
      out[section][key] = section === "802-11-wireless-security" && key === "pmf"
        ? new Variant("i", Number(value)) : wrapLeaf(value);
    }
  }
  return out;
}

/**
 * NetworkManager client over the system bus (dbus-next).
 * Reads: GetDevices, ListConnections, GetSettings, Properties.Get/GetAll,
 * GetAccessPoints (cached list; never RequestScan).
 * Stage-3 mutations (only via TryConnector): AddConnection2, Delete,
 * ActivateConnection. Callers gate enablement; this client stays read-only
 * unless those methods are invoked explicitly.
 */
// Real D-Bus match rule for "NetworkManager got a (new) owner": the
// bus driver is the sender of NameOwnerChanged, and arg0 restricts the
// subscription to the org.freedesktop.NetworkManager name only.
export const NM_NAME_OWNER_CHANGED_MATCH_RULE =
  "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',"
  + "member='NameOwnerChanged',arg0='org.freedesktop.NetworkManager'";

export class NmDbusClient {
  #busFactory;
  #bus = null;
  #proxies = new Map();
  // Active watchNmRestarts entries { bus, handler, active, registered },
  // plus a refcount for the shared match rule above (the daemon keeps a
  // single registration per rule; RemoveMatch must only be sent when
  // the last watcher on this client goes away).
  #nmWatches = new Set();
  #nmMatchRefCount = 0;

  constructor({ busFactory = null } = {}) {
    this.#busFactory = busFactory;
  }

  #getBus() {
    if (!this.#bus) {
      try {
        const factory = this.#busFactory ?? (() => require("dbus-next").systemBus());
        this.#bus = factory();
      } catch (error) {
        throw new NmDbusUnavailableError("NetworkManager D-Bus bus is unavailable", { cause: error });
      }
    }
    return this.#bus;
  }

  /**
   * Disconnect from the system bus and drop cached proxies. Idempotent:
   * safe to call more than once, and a no-op if no bus was ever created.
   * One-off CLI entry points must call this (in a finally) — a live bus
   * keeps the event loop alive, so the process would otherwise never exit.
   * The long-lived helper runtime also calls it when NetworkManager
   * (re)appears (D10 recovery): the next operation lazily opens a fresh
   * bus and re-creates proxies, so no stale proxy of the previous
   * NetworkManager incarnation is ever used again. Any watchNmRestarts
   * subscription lived on the old bus and must be re-established by the
   * caller after close().
   */
  close() {
    const bus = this.#bus;
    this.#bus = null;
    this.#proxies.clear();
    // Best-effort teardown of every NameOwnerChanged watch on the old
    // bus: handlers are removed locally and, for registrations that
    // completed, RemoveMatch is sent before disconnecting. A watch
    // whose AddMatch is still in flight is marked inactive; when its
    // registration settles it is removed without ever firing the
    // callback (and never reuses the closed bus as a live client).
    for (const entry of [...this.#nmWatches]) {
      this.#teardownNmWatch(entry, { removeMatch: entry.registered });
    }
    try {
      bus?.disconnect?.();
    } catch {
      // Already broken/closed underneath us; nothing left to release.
    }
  }

  #teardownNmWatch(entry, { removeMatch = true } = {}) {
    if (!entry.active && !entry.registered) {
      this.#nmWatches.delete(entry);
      return;
    }
    const wasRegistered = entry.registered;
    entry.active = false;
    entry.registered = false;
    this.#removeBusMessageHandler(entry.bus, entry.handler);
    this.#nmWatches.delete(entry);
    if (removeMatch && wasRegistered) {
      void this.#removeNmMatch(entry.bus).catch(() => {
        // Best effort on a closing/broken bus: the daemon drops the
        // match when the connection goes away anyway.
      });
    }
  }

  #removeBusMessageHandler(bus, handler) {
    try {
      if (typeof bus?.removeListener === "function") bus.removeListener("message", handler);
      else if (typeof bus?.off === "function") bus.off("message", handler);
    } catch { /* handler already gone */ }
  }

  /** Send AddMatch/RemoveMatch for the NM NameOwnerChanged rule, refcounted per client. */
  async #addNmMatch(bus) {
    if (this.#nmMatchRefCount > 0) {
      this.#nmMatchRefCount += 1;
      return;
    }
    await this.#callBusDriver(bus, "AddMatch", NM_NAME_OWNER_CHANGED_MATCH_RULE);
    this.#nmMatchRefCount = 1;
  }

  async #removeNmMatch(bus) {
    if (this.#nmMatchRefCount <= 0) return;
    this.#nmMatchRefCount -= 1;
    if (this.#nmMatchRefCount > 0) return;
    await this.#callBusDriver(bus, "RemoveMatch", NM_NAME_OWNER_CHANGED_MATCH_RULE);
  }

  /**
   * One call to the bus driver (org.freedesktop.DBus). Uses the public
   * dbus-next `call(Message)` API; falls back to the internal
   * `_addMatch`/`_removeMatch` helpers when a bus object offers no
   * `call` (thin wrappers/mocks). Failures propagate to the caller.
   */
  async #callBusDriver(bus, member, rule) {
    if (typeof bus?.call === "function") {
      const { Message } = require("dbus-next");
      await bus.call(new Message({
        path: "/org/freedesktop/DBus",
        destination: "org.freedesktop.DBus",
        interface: "org.freedesktop.DBus",
        member,
        signature: "s",
        body: [rule],
      }));
      return;
    }
    const fallback = member === "AddMatch" ? bus?._addMatch : bus?._removeMatch;
    if (typeof fallback === "function") {
      await fallback.call(bus, rule);
      return;
    }
    throw new Error(`D-Bus bus object cannot issue ${member}`);
  }

  async #proxy(path) {
    const key = String(path);
    if (!this.#proxies.has(key)) {
      try {
        this.#proxies.set(key, await this.#getBus().getProxyObject(NM, key));
      } catch (error) {
        if (error instanceof NmDbusUnavailableError) throw error;
        throw new NmDbusUnavailableError("NetworkManager object is unavailable", { cause: error });
      }
    }
    return this.#proxies.get(key);
  }

  async #interface(path, iface) {
    return (await this.#proxy(path)).getInterface(iface);
  }

  /** Run one public read; normalize any D-Bus/NM failure, preserving the cause. */
  async #guarded(label, operation) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof NmDbusUnavailableError) throw error;
      throw new NmDbusUnavailableError(`NetworkManager ${label} is unavailable`, { cause: error });
    }
  }

  async #getAll(path, iface) {
    return this.#guarded("properties", async () => {
      const props = await this.#interface(path, PROPS);
      return unwrapDbusValue(await props.GetAll(iface));
    });
  }

  async getVersion() {
    return this.#guarded("version read", async () => {
      const props = await this.#interface(NM_PATH, PROPS);
      return unwrapDbusValue(await props.Get(IFACE_NM, "Version"));
    });
  }

  async listProfilePaths() {
    return this.#guarded("profile list", async () => {
      const settings = await this.#interface(SETTINGS_PATH, IFACE_SETTINGS);
      return (await settings.ListConnections()).map(String);
    });
  }

  async getProfileSettings(path, { includeSecrets = false } = {}) {
    return this.#guarded("profile settings read", async () => {
      const conn = await this.#interface(path, IFACE_CONN);
      // includeSecrets is for helper-internal promotion only; the wire
      // protocol still refuses secret fields in responses.
      return unwrapDbusValue(await conn.GetSettings(), { redactSecrets: !includeSecrets });
    });
  }

  /**
   * Invoke callback when NetworkManager (re)appears on the bus.
   * Registers a real AddMatch for NameOwnerChanged restricted to the
   * NetworkManager name; the returned promise resolves to an
   * unsubscribe function only after the daemon confirmed the match.
   * The callback can never fire before that confirmation. On
   * registration failure the handler is removed again and the promise
   * rejects with NmDbusUnavailableError (fail-closed: the caller must
   * treat the watch as not installed). Unsubscribing removes the
   * handler and, for the last watcher, sends RemoveMatch.
   */
  async watchNmRestarts(callback) {
    const bus = this.#getBus();
    if (typeof bus.on !== "function") {
      throw new NmDbusUnavailableError("NetworkManager restart watch is unavailable: bus cannot deliver messages");
    }
    const entry = { bus, handler: null, active: true, registered: false };
    entry.handler = (message) => {
      if (!entry.active || !entry.registered) return;
      if (message?.type === "signal" && message?.member === "NameOwnerChanged"
        && message.body?.[0] === NM && typeof message.body?.[2] === "string" && message.body[2] !== "") {
        callback();
      }
    };
    bus.on("message", entry.handler);
    this.#nmWatches.add(entry);
    try {
      await this.#addNmMatch(bus);
    } catch (error) {
      entry.active = false;
      this.#removeBusMessageHandler(bus, entry.handler);
      this.#nmWatches.delete(entry);
      throw new NmDbusUnavailableError(
        "NetworkManager restart watch registration (AddMatch) failed", { cause: error },
      );
    }
    if (!entry.active) {
      // close()/teardown ran while AddMatch was in flight: never mark
      // registered, never fire, and undo the match best-effort.
      this.#nmWatches.delete(entry);
      await this.#removeNmMatch(bus).catch(() => {});
      return () => {};
    }
    entry.registered = true;
    return () => this.#teardownNmWatch(entry);
  }

  async getDevices() {
    return this.#guarded("device list", async () => {
    const nm = await this.#interface(NM_PATH, IFACE_NM);
    const paths = (await nm.GetDevices()).map(String);
    const devices = [];
    for (const path of paths) {
      const all = await this.#getAll(path, IFACE_DEVICE);
      // A Wi-Fi device whose wireless properties cannot be read is an error,
      // not a partial success: propagate #getAll's normalized failure.
      const wireless = all.DeviceType === 2 ? await this.#getAll(path, IFACE_WIRELESS) : null;
      devices.push({
        path,
        interfaceName: all.Interface ?? null,
        deviceType: all.DeviceType ?? null,
        state: all.State ?? null,
        activeConnection: all.ActiveConnection ?? null,
        ip4Config: all.Ip4Config ?? null,
        mode: wireless?.Mode ?? null,
      });
    }
    return devices;
    });
  }

  async #readActive(path) {
    const all = await this.#getAll(path, IFACE_ACTIVE);
    let ipv4Addresses = [];
    if (all.Ip4Config && all.Ip4Config !== "/") {
      const ip4 = await this.#getAll(all.Ip4Config, IFACE_IP4);
      ipv4Addresses = (ip4.AddressData ?? []).map((entry) => ({
        address: entry.address ?? null,
        prefix: entry.prefix ?? null,
      }));
    }
    return {
      path: String(path),
      connection: all.Connection ?? null,
      uuid: all.Uuid ?? null,
      id: all.Id ?? null,
      state: all.State ?? null,
      devices: all.Devices ?? [],
      ipv4Addresses,
    };
  }

  async getActiveConnections() {
    return this.#guarded("active connection list", async () => {
      const nmProps = await this.#interface(NM_PATH, PROPS);
      const paths = unwrapDbusValue(await nmProps.Get(IFACE_NM, "ActiveConnections")) ?? [];
      const actives = [];
      for (const path of paths) actives.push(await this.#readActive(path));
      return actives;
    });
  }

  async getActiveConnection(path) {
    return this.#guarded("active connection read", async () => this.#readActive(path));
  }

  async getAccessPointPaths(devicePath) {
    return this.#guarded("access point list", async () => {
      const wireless = await this.#interface(devicePath, IFACE_WIRELESS);
      return (await wireless.GetAccessPoints()).map(String);
    });
  }

  async getAccessPointProps(path) {
    return this.#guarded("access point properties", async () => {
    const all = await this.#getAll(path, IFACE_AP);
    return {
      ssidBytes: all.Ssid ?? null,
      frequency: all.Frequency ?? null,
      hwAddress: all.HwAddress ?? null,
      strength: all.Strength ?? null,
      flags: all.Flags ?? 0,
      wpaFlags: all.WpaFlags ?? 0,
      rsnFlags: all.RsnFlags ?? 0,
    };
    });
  }

  // --- stage-3 mutations (invoked only by TryConnector) --------------------

  async addConnection2(settings, flags) {
    return this.#guarded("profile creation", async () => {
      const { Variant } = require("dbus-next");
      const settingsIface = await this.#interface(SETTINGS_PATH, IFACE_SETTINGS);
      const [path, result] = await settingsIface.AddConnection2(
        wrapDbusSettings(settings, Variant), Number(flags) >>> 0, {},
      );
      return { path: String(path), result: unwrapDbusValue(result) ?? {} };
    });
  }

  async deleteConnection(path) {
    return this.#guarded("profile deletion", async () => {
      const conn = await this.#interface(path, IFACE_CONN);
      await conn.Delete();
    });
  }

  async activateConnection(connectionPath, devicePath) {
    return this.#guarded("connection activation", async () => {
      const nm = await this.#interface(NM_PATH, IFACE_NM);
      return String(await nm.ActivateConnection(String(connectionPath), String(devicePath), "/"));
    });
  }
}
