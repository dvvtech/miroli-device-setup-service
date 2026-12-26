import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";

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
// Real D-Bus match rule for changes to NetworkManager's owner: the
// bus driver is the sender of NameOwnerChanged, and arg0 restricts the
// subscription to the org.freedesktop.NetworkManager name only.
export const NM_NAME_OWNER_CHANGED_MATCH_RULE =
  "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',"
  + "path='/org/freedesktop/DBus',member='NameOwnerChanged',arg0='org.freedesktop.NetworkManager'";

function isOwnerName(name) {
  return typeof name === "string" && (name === "" ||
    (name.length <= 255 && /^:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/u.test(name)));
}

export class NmDbusClient {
  #busFactory;
  #bus = null;
  #proxies = new Map();
  #owner = null;
  #ownerLost = false;
  // Reads may probe readiness after AddMatch fails. Writes must wait for
  // a verified subscription, and the retry must not serve cached reads.
  #watchGap = false;
  #ownerScope = new AsyncLocalStorage();
  // Active watchNmRestarts entries { bus, handler, active, registered,
  // holdsMatch, matchReleased }, plus per-bus match state for the shared
  // rule above: { refCount, registered, busy, queue }. Match state is per
  // bus connection (a close() drops the old connection, so state settled
  // on the old bus can never corrupt the refcount of a fresh bus), and
  // AddMatch/RemoveMatch operations are serialized per bus through a
  // small job queue, so parallel watchers can never issue duplicate
  // AddMatch calls or race the refcount. The daemon keeps a single
  // registration per rule; RemoveMatch is sent only when the last
  // watcher holding a reference on that bus goes away.
  #nmWatches = new Set();
  #nmMatchStates = new WeakMap();
  #nmMatchFallbackState = null;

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
   * An explicit transport reset also calls it. A name owner change
   * alone retires proxies without disconnecting the watch. Any watchNmRestarts
   * subscription lived on the old bus and must be re-established by the
   * caller after close().
   */
  close() {
    const bus = this.#bus;
    this.#bus = null;
    this.#proxies = new Map();
    this.#owner = null;
    this.#ownerLost = false;
    this.#watchGap = false;
    // Best-effort teardown of every NameOwnerChanged watch on the old
    // bus: handlers are removed locally and, for registrations that
    // completed, RemoveMatch is sent before disconnecting. A watch
    // whose AddMatch is still in flight is marked inactive; when its
    // registration settles it is removed without ever firing the
    // callback (and never reuses the closed bus as a live client).
    // A failure tearing down one watch (or the disconnect below) must
    // never block creating the next bus: #bus was already cleared above,
    // so the next operation lazily opens a fresh connection regardless.
    for (const entry of [...this.#nmWatches]) {
      try {
        this.#teardownNmWatch(entry);
      } catch { /* keep tearing down the remaining watches */ }
    }
    try {
      bus?.disconnect?.();
    } catch {
      // Already broken/closed underneath us; nothing left to release.
    }
  }

  #teardownNmWatch(entry) {
    entry.active = false;
    entry.registered = false;
    this.#removeBusMessageHandler(entry.bus, entry.handler);
    this.#nmWatches.delete(entry);
    if (entry.holdsMatch) {
      void this.#releaseEntryMatch(entry).catch(() => {
        // Best effort on a closing/broken bus: the daemon drops the
        // match when the connection goes away anyway.
      });
    }
  }

  /** Release the single match reference an entry acquired, at most once. */
  #releaseEntryMatch(entry) {
    if (!entry.holdsMatch || entry.matchReleased) return Promise.resolve();
    entry.matchReleased = true;
    entry.holdsMatch = false;
    return this.#removeNmMatch(entry.bus);
  }

  #nmMatchStateFor(bus) {
    const fresh = () => ({ refCount: 0, registered: false, busy: false, queue: [] });
    if (bus && (typeof bus === "object" || typeof bus === "function")) {
      let state = this.#nmMatchStates.get(bus);
      if (!state) {
        state = fresh();
        this.#nmMatchStates.set(bus, state);
      }
      return state;
    }
    this.#nmMatchFallbackState ??= fresh();
    return this.#nmMatchFallbackState;
  }

  /**
   * Serialize match operations per bus. An idle bus runs its job
   * synchronously up to the first await (so a last-watch RemoveMatch is
   * issued before close() disconnects); a busy bus queues jobs in
   * arrival order. A failed job rejects only its own caller and never
   * wedges the queue.
   */
  #enqueueNmMatchOp(state, operation) {
    return new Promise((resolve, reject) => {
      const job = { operation, resolve, reject };
      if (state.busy) {
        state.queue.push(job);
        return;
      }
      this.#runNmMatchJob(state, job);
    });
  }

  #runNmMatchJob(state, job) {
    state.busy = true;
    let outcome;
    try {
      outcome = job.operation();
    } catch (error) {
      state.busy = false;
      job.reject(error);
      this.#drainNmMatchQueue(state);
      return;
    }
    if (outcome && typeof outcome.then === "function") {
      outcome.then(
        (value) => {
          job.resolve(value);
          state.busy = false;
          this.#drainNmMatchQueue(state);
        },
        (error) => {
          job.reject(error);
          state.busy = false;
          this.#drainNmMatchQueue(state);
        },
      );
      return;
    }
    // Synchronous outcome (refcount-only step): complete and drain
    // immediately, so back-to-back unsubscribes in the same tick still
    // issue the final RemoveMatch synchronously.
    state.busy = false;
    job.resolve(outcome);
    this.#drainNmMatchQueue(state);
  }

  #drainNmMatchQueue(state) {
    const next = state.queue.shift();
    if (next) this.#runNmMatchJob(state, next);
  }

  #removeBusMessageHandler(bus, handler) {
    try {
      if (typeof bus?.removeListener === "function") bus.removeListener("message", handler);
      else if (typeof bus?.off === "function") bus.off("message", handler);
    } catch { /* handler already gone */ }
  }

  /**
   * Acquire one reference to the NM NameOwnerChanged match on `bus`.
   * Serialized per bus: concurrent acquirers share the single in-flight
   * AddMatch (exactly one daemon registration), and a failed AddMatch
   * leaves the state untouched (refCount 0, not registered), so the next
   * acquire — the next real opportunity to watch — retries cleanly
   * instead of believing a dead subscription is active.
   */
  #addNmMatch(bus) {
    const state = this.#nmMatchStateFor(bus);
    return this.#enqueueNmMatchOp(state, () => {
      if (state.registered) {
        state.refCount += 1;
        return undefined;
      }
      return this.#callBusDriver(bus, "AddMatch", NM_NAME_OWNER_CHANGED_MATCH_RULE)
        .then(() => {
          state.registered = true;
          state.refCount = 1;
        });
    });
  }

  /**
   * Release one match reference on `bus`. Serialized per bus; RemoveMatch
   * is sent only when the last reference goes away. The state is cleared
   * before the daemon call, so a failed RemoveMatch cannot leave a stuck
   * "registered" flag: the next acquire re-adds the match.
   */
  #removeNmMatch(bus) {
    const state = this.#nmMatchStateFor(bus);
    return this.#enqueueNmMatchOp(state, () => {
      if (state.refCount <= 0) return undefined;
      state.refCount -= 1;
      if (state.refCount > 0 || !state.registered) return undefined;
      state.registered = false;
      return this.#callBusDriver(bus, "RemoveMatch", NM_NAME_OWNER_CHANGED_MATCH_RULE);
    });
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
      return bus.call(new Message({
        path: "/org/freedesktop/DBus",
        destination: "org.freedesktop.DBus",
        interface: "org.freedesktop.DBus",
        member,
        signature: "s",
        body: [rule],
      }));
    }
    if (member === "GetNameOwner") throw new NmDbusUnavailableError("Cannot resolve NetworkManager owner");
    const fallback = member === "AddMatch" ? bus?._addMatch : bus?._removeMatch;
    if (typeof fallback === "function") {
      await fallback.call(bus, rule);
      return;
    }
    throw new Error(`D-Bus bus object cannot issue ${member}`);
  }

  async #getNameOwner(bus) {
    const reply = await this.#callBusDriver(bus, "GetNameOwner", NM);
    const owner = reply?.body?.[0];
    if (reply?.sender !== "org.freedesktop.DBus" || reply.signature !== "s"
      || !Array.isArray(reply.body) || reply.body.length !== 1 || !owner || !isOwnerName(owner)) {
      throw new NmDbusUnavailableError("NetworkManager owner unavailable");
    }
    return owner;
  }

  async #proxy(path) {
    const key = String(path);
    const proxies = this.#proxies;
    if (!proxies.has(key)) {
      try {
        const bus = this.#getBus();
        // The name may already be owned when the watch starts. Bind reads
        // and writes to the same unique destination, never the movable alias.
        if (!this.#owner) {
          const owner = await this.#getNameOwner(bus);
          if (proxies !== this.#proxies || (this.#owner && this.#owner !== owner)) {
            throw new NmDbusUnavailableError("NetworkManager owner unavailable or changed");
          }
          this.#owner = owner;
        }
        const proxy = await bus.getProxyObject(this.#owner, key);
        if (proxies !== this.#proxies) throw new NmDbusUnavailableError("NetworkManager owner changed");
        proxies.set(key, proxy);
      } catch (error) {
        if (error instanceof NmDbusUnavailableError) throw error;
        throw new NmDbusUnavailableError("NetworkManager object is unavailable", { cause: error });
      }
    }
    return proxies.get(key);
  }

  async #interface(path, iface) {
    return (await this.#proxy(path)).getInterface(iface);
  }

  // A multi-call operation must not continue (including cleanup by path)
  // against the next owner, even if it catches a stale D-Bus reply.
  withCurrentOwner(operation) {
    return this.#ownerScope.run(this.#proxies, operation);
  }

  /** Normalize D-Bus failures and reject calls spanning an owner change. */
  async #guarded(label, operation) {
    const proxies = this.#ownerScope.getStore() ?? this.#proxies;
    const stale = () => this.#ownerLost || proxies !== this.#proxies
      || (this.#watchGap && this.#nmWatches.size > 0);
    try {
      if (stale()) throw new NmDbusUnavailableError("NetworkManager owner changed");
      const result = await operation(proxies);
      if (stale()) throw new NmDbusUnavailableError("NetworkManager owner changed");
      return result;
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
   * Invoke callback on acquisition, replacement and loss of the NM name.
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
    const { MessageType } = require("dbus-next");
    const bus = this.#getBus();
    if (typeof bus.on !== "function") {
      throw new NmDbusUnavailableError("NetworkManager restart watch is unavailable: bus cannot deliver messages");
    }
    const entry = { bus, handler: null, active: true, registered: false, holdsMatch: false, matchReleased: false };
    const ownerChanged = (oldOwner, newOwner) => {
      this.#proxies = new Map();
      this.#owner = newOwner || null;
      this.#ownerLost = newOwner === "";
      this.#watchGap = false;
      this.#ownerScope.exit(() => callback({ oldOwner, newOwner }));
    };
    entry.handler = (message) => {
      if (!entry.active || !entry.registered) return;
      // AddMatch is a routing rule, not authentication. Directed signals
      // and other subscriptions also reach this connection's message event.
      if (message?.type !== MessageType.SIGNAL || message.sender !== "org.freedesktop.DBus"
        || message.interface !== "org.freedesktop.DBus" || message.path !== "/org/freedesktop/DBus"
        || message.member !== "NameOwnerChanged" || message.signature !== "sss"
        || !Array.isArray(message.body) || message.body.length !== 3) return;
      const [name, oldOwner, newOwner] = message.body;
      if (name !== NM || !isOwnerName(oldOwner) || !isOwnerName(newOwner) || oldOwner === newOwner) return;
      // Keep the daemon subscription live across loss and reacquisition.
      // Outstanding reads and late introspection belong to the old map.
      ownerChanged(oldOwner, newOwner);
    };
    const first = this.#nmWatches.size === 0;
    if (first && (this.#owner || this.#ownerLost)) this.#watchGap = true;
    bus.on("message", entry.handler);
    this.#nmWatches.add(entry);
    try {
      await this.#addNmMatch(bus);
    } catch (error) {
      // The serialized acquire left no reference behind on failure:
      // the watch is simply not installed, and a later watchNmRestarts
      // call retries AddMatch from a clean state.
      entry.active = false;
      entry.holdsMatch = false;
      this.#removeBusMessageHandler(bus, entry.handler);
      this.#nmWatches.delete(entry);
      if (entry.bus === this.#bus) this.#watchGap = true;
      throw new NmDbusUnavailableError(
        "NetworkManager restart watch registration (AddMatch) failed", { cause: error },
      );
    }
    entry.holdsMatch = true;
    if (!entry.active) {
      // close()/teardown ran while AddMatch was in flight: never mark
      // registered, never fire, and undo the match best-effort. The
      // release touches only this (old) bus's match state, so a watch
      // already re-established on a fresh bus stays intact.
      this.#nmWatches.delete(entry);
      await this.#releaseEntryMatch(entry).catch(() => {});
      return () => {};
    }
    entry.registered = true;
    // AddMatch cannot replay changes missed while unsubscribed. Listen first:
    // a concurrent authenticated signal retires this map and wins over the probe.
    if (this.#watchGap || (first && this.#owner)) {
      this.#watchGap = true;
      const proxies = this.#proxies;
      let owner;
      try {
        owner = await this.#getNameOwner(bus);
      } catch (error) {
        if (error?.type === "org.freedesktop.DBus.Error.NameHasNoOwner"
          && error.reply?.sender === "org.freedesktop.DBus") {
          owner = "";
        } else if (entry.active && proxies === this.#proxies) {
          this.#teardownNmWatch(entry);
          if (this.#owner) ownerChanged(this.#owner, "");
          this.#watchGap = true;
          throw new NmDbusUnavailableError("NetworkManager owner verification failed", { cause: error });
        }
      }
      if (entry.active && proxies === this.#proxies) {
        this.#watchGap = false;
        const previous = this.#owner ?? "";
        if ((previous || this.#ownerLost) && previous !== owner) {
          ownerChanged(previous, owner);
        } else {
          this.#owner = owner || null;
          this.#ownerLost = !owner;
        }
      }
    }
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

  // Even a cached interface yields to the event loop. Check the original
  // generation in the same synchronous turn that dispatches the method.
  // After dispatch the unique destination prevents delivery to a successor.
  #mutate(label, path, iface, send) {
    return this.#guarded(label, async proxies => {
      const target = await this.#interface(path, iface);
      if (this.#watchGap || proxies !== this.#proxies || !this.#owner) {
        throw new NmDbusUnavailableError("NetworkManager owner changed");
      }
      return send(target);
    });
  }

  async addConnection2(settings, flags) {
    return this.#mutate("profile creation", SETTINGS_PATH, IFACE_SETTINGS, async settingsIface => {
      const { Variant } = require("dbus-next");
      const [path, result] = await settingsIface.AddConnection2(
        wrapDbusSettings(settings, Variant), Number(flags) >>> 0, {},
      );
      return { path: String(path), result: unwrapDbusValue(result) ?? {} };
    });
  }

  async deleteConnection(path) {
    await this.#mutate("profile deletion", path, IFACE_CONN, conn => conn.Delete());
  }

  async activateConnection(connectionPath, devicePath) {
    return String(await this.#mutate("connection activation", NM_PATH, IFACE_NM,
      nm => nm.ActivateConnection(String(connectionPath), String(devicePath), "/")));
  }

  /**
   * Deactivate one active connection by its ActiveConnection object path.
   * The caller (NetworkManagerDbusAdapter setup-mode primitives) is
   * responsible for verifying that the path is the trusted Setup AP
   * connection on the expected device before invoking this; the client
   * itself performs no ownership checks.
   */
  async deactivateConnection(activePath) {
    await this.#mutate("connection deactivation", NM_PATH, IFACE_NM,
      nm => nm.DeactivateConnection(String(activePath)));
  }
}
