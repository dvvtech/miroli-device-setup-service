import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NetworkManagerDbusAdapter, securityLabel } from "../../helper/network/network-manager-dbus-adapter.js";
import { EventEmitter } from "node:events";
import {
  NmDbusClient, unwrapDbusValue, NM_NAME_OWNER_CHANGED_MATCH_RULE,
} from "../../helper/network/nm-dbus-client.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { encodeHelperRequest } from "../../helper/protocol/helper-protocol.js";

class FakeClient {
  async getDevices() {
    return [
      { path: "/Devices/2", interfaceName: "eth0", deviceType: 1, state: 100, mode: null },
      { path: "/Devices/3", interfaceName: "wlan0", deviceType: 2, state: 100, mode: 2 },
    ];
  }
  async getActiveConnections() {
    return [{
      path: "/ActiveConnection/2", uuid: "home-uuid", state: 2,
      devices: ["/Devices/3"], ipv4Addresses: [{ address: "192.168.0.112", prefix: 24 }],
    }];
  }
  async getAccessPointPaths() { return ["/AP/1", "/AP/2", "/AP/3", "/AP/4", "/AP/5"]; }
  async getAccessPointProps(path) {
    const byPath = {
      // rsnFlags 392 = 0x100 (KEY_MGMT_PSK) + cipher bits only: WPA2-PSK, not WPA3.
      "/AP/1": { ssidBytes: Buffer.from("HomeNet"), strength: 82, flags: 1, wpaFlags: 0, rsnFlags: 392 },
      "/AP/2": { ssidBytes: Buffer.from("Cafe"), strength: 54, flags: 0, wpaFlags: 0, rsnFlags: 0 },
      "/AP/3": { ssidBytes: Buffer.alloc(0), strength: 10, flags: 1, wpaFlags: 0, rsnFlags: 8 },
      // Cipher bits only (TKIP/CCMP), no key management and no Privacy: Open.
      "/AP/4": { ssidBytes: Buffer.from("CipherOnly"), strength: 40, flags: 0, wpaFlags: 0x4, rsnFlags: 0x8 },
      // Privacy with no WPA/RSN key management: WEP.
      "/AP/5": { ssidBytes: Buffer.from("Legacy"), strength: 30, flags: 1, wpaFlags: 0, rsnFlags: 0 },
    };
    return byPath[path];
  }
}

test("getStatus derives managed state, active uuid and IPv4 from the Wi-Fi device", async () => {
  const adapter = new NetworkManagerDbusAdapter({ client: new FakeClient() });
  assert.deepEqual(await adapter.getStatus(), {
    available: true,
    wifiState: "managed",
    interface: "wlan0",
    activeConnection: "home-uuid",
    ipv4Address: "192.168.0.112",
    deviceState: 100,
    connecting: false,
    connectGeneration: 0,
    connectOutcome: null,
    apActive: false,
    apVerified: false,
  });
});

test("scanWifi decodes cached APs, labels security and drops empty SSIDs", async () => {
  const adapter = new NetworkManagerDbusAdapter({ client: new FakeClient() });
  assert.deepEqual(await adapter.scanWifi(), [
    { ssid: "HomeNet", signal: 82, security: "WPA2-PSK" },
    { ssid: "Cafe", signal: 54, security: "Open" },
    { ssid: "CipherOnly", signal: 40, security: "Open" },
    { ssid: "Legacy", signal: 30, security: "WEP" },
  ]);
});

test("securityLabel distinguishes key-management types (NM80211ApSecurityFlags)", () => {
  const PSK = 0x100; const EAP = 0x200; const SAE = 0x400;
  const CCMP = 0x8; const TKIP = 0x4; const PRIVACY = 0x1;
  // Open and cipher-only (cipher bits alone never imply an auth type).
  assert.equal(securityLabel({ flags: 0, wpaFlags: 0, rsnFlags: 0 }), "Open");
  assert.equal(securityLabel({ flags: 0, wpaFlags: TKIP, rsnFlags: CCMP }), "Open");
  // WEP: Privacy without any WPA/RSN key management (cipher bits do not matter).
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: 0 }), "WEP");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: TKIP, rsnFlags: CCMP }), "WEP");
  // WPA1 uses WPA flags, WPA2/WPA3-transition/SAE use RSN flags.
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: PSK | TKIP, rsnFlags: 0 }), "WPA1-PSK");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: PSK | CCMP }), "WPA2-PSK");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: 392 }), "WPA2-PSK");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: SAE | CCMP }), "WPA3-SAE");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: PSK | SAE | CCMP }), "WPA2/WPA3");
  // Mixed transition: PSK only in WPA flags, SAE in RSN flags.
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: PSK, rsnFlags: SAE }), "WPA2/WPA3");
  // Enterprise (802.1X) in either WPA or RSN flags wins over PSK/SAE.
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: EAP | CCMP }), "WPA-Enterprise");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: EAP | TKIP, rsnFlags: 0 }), "WPA-Enterprise");
  // WPA PSK plus a separate RSN cipher-only set stays WPA1 (RSN has no key mgmt).
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: PSK, rsnFlags: CCMP }), "WPA1-PSK");
  // Unknown key-management bits (OWE 0x800, OWE transition 0x1000, Suite-B 0x2000)
  // are never Open/WEP, with or without Privacy; cipher bits stay ignored.
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: 0x800 }), "Unknown");
  assert.equal(securityLabel({ flags: 0, wpaFlags: 0, rsnFlags: 0x800 }), "Unknown");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0x1000, rsnFlags: CCMP }), "Unknown");
  assert.equal(securityLabel({ flags: 0, wpaFlags: 0, rsnFlags: 0x2000 }), "Unknown");
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: 0x8000 }), "Unknown");
  // Unknown bits win over known ones too (fail-safe, no guessed auth type).
  assert.equal(securityLabel({ flags: PRIVACY, wpaFlags: 0, rsnFlags: PSK | 0x800 }), "Unknown");
});

test("mutations are rejected in the read-only adapter", async () => {
  const adapter = new NetworkManagerDbusAdapter({ client: new FakeClient() });
  await assert.rejects(adapter.beginConnect({ ssid: "x", password: "y" }), { code: "radio_mutations_disabled" });
  await assert.rejects(adapter.ensureSetupProfile({}), { code: "radio_mutations_disabled" });
  await assert.rejects(adapter.rollback("id"), { code: "radio_mutations_disabled" });
});

test("unwrapDbusValue unwraps variants, bigints and redacts secret keys", () => {
  const plain = unwrapDbusValue({
    connection: { id: { signature: "s", value: "net" }, psk: { signature: "s", value: "nope" } },
    versionId: 42n,
    ssid: Buffer.from([0x48, 0x69]),
  });
  assert.equal(plain.connection.id, "net");
  assert.equal(plain.connection.psk, "<redacted>");
  assert.equal(plain.versionId, 42);
  assert.equal(Buffer.from(plain.ssid).toString(), "Hi");
});

// --- D-Bus error normalization in NmDbusClient ----------------------------

const ownerReply = () => ({ sender: "org.freedesktop.DBus", signature: "s", body: [":1.41"] });

function clientWithInterfaces(interfaces) {
  const proxy = { getInterface: (iface) => interfaces[iface] };
  return new NmDbusClient({ busFactory: () => ({ call: ownerReply, getProxyObject: async () => proxy }) });
}

async function assertUnavailable(promise, causeMessage) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, "network_manager_unavailable");
    assert.equal(error.cause?.message, causeMessage);
    return true;
  });
}

test("NmDbusClient normalizes failures of every public read method", async () => {
  const boom = (label) => async () => { throw new Error(label); };
  // getVersion: Properties.Get throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.DBus.Properties": { Get: boom("version-boom") },
  }).getVersion(), "version-boom");
  // listProfilePaths: ListConnections throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.NetworkManager.Settings": { ListConnections: boom("list-boom") },
  }).listProfilePaths(), "list-boom");
  // getProfileSettings: GetSettings throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.NetworkManager.Settings.Connection": { GetSettings: boom("settings-boom") },
  }).getProfileSettings("/Settings/1"), "settings-boom");
  // getDevices: GetDevices throws; and a Wi-Fi device whose GetAll fails.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.NetworkManager": { GetDevices: boom("devices-boom") },
  }).getDevices(), "devices-boom");
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.NetworkManager": { GetDevices: async () => ["/Devices/3"] },
    "org.freedesktop.DBus.Properties": {
      GetAll: async (iface) => {
        if (iface.endsWith(".Wireless")) throw new Error("wireless-props-boom");
        return { Interface: "wlan0", DeviceType: 2, State: 100 };
      },
    },
  }).getDevices(), "wireless-props-boom");
  // getActiveConnections: Properties.Get(ActiveConnections) throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.DBus.Properties": { Get: boom("active-boom") },
  }).getActiveConnections(), "active-boom");
  // getAccessPointPaths: GetAccessPoints throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.NetworkManager.Device.Wireless": { GetAccessPoints: boom("ap-list-boom") },
  }).getAccessPointPaths("/Devices/3"), "ap-list-boom");
  // getAccessPointProps: Properties.GetAll throws.
  await assertUnavailable(clientWithInterfaces({
    "org.freedesktop.DBus.Properties": { GetAll: boom("ap-props-boom") },
  }).getAccessPointProps("/AccessPoint/1"), "ap-props-boom");
  // Bus construction itself fails.
  await assertUnavailable(
    new NmDbusClient({ busFactory: () => { throw new Error("bus-boom"); } }).getVersion(),
    "bus-boom",
  );
  // A malformed (non-array) reply is an error with cause, never an empty success.
  await assert.rejects(clientWithInterfaces({
    "org.freedesktop.NetworkManager.Settings": { ListConnections: async () => null },
  }).listProfilePaths(), (error) => {
    assert.equal(error.code, "network_manager_unavailable");
    assert.ok(error.cause instanceof TypeError);
    return true;
  });
});

test("HelperService surfaces the normalized code for a failing D-Bus read", async () => {
  const client = clientWithInterfaces({
    "org.freedesktop.NetworkManager": { GetDevices: async () => { throw new Error("devices-boom"); } },
  });
  const service = new HelperService({ adapter: new NetworkManagerDbusAdapter({ client }) });
  const reply = JSON.parse((await service.handle(encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: randomUUID(), operation: "get-status",
  }))).toString("utf8"));
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "network_manager_unavailable");
});

// --- D10-R1: real AddMatch registration for NameOwnerChanged ----------------

/** Controllable stand-in for a dbus-next bus: records bus-driver calls. */
class FakeWatchBus {
  constructor() {
    this.emitter = new EventEmitter();
    this.calls = [];
    this.addMatchGate = null;
    this.addMatchError = null;
    this.removeMatchError = null;
    this.disconnectError = null;
    this.disconnected = false;
  }
  on(event, fn) { this.emitter.on(event, fn); return this; }
  removeListener(event, fn) { this.emitter.removeListener(event, fn); return this; }
  off(event, fn) { return this.removeListener(event, fn); }
  disconnect() {
    this.disconnected = true;
    if (this.disconnectError) throw this.disconnectError;
  }
  async call(msg) {
    this.calls.push({ member: msg.member, path: msg.path, destination: msg.destination, body: [...(msg.body ?? [])] });
    if (msg.member === "GetNameOwner") return ownerReply();
    if (msg.member === "AddMatch") {
      if (this.addMatchError) throw this.addMatchError;
      if (this.addMatchGate) await this.addMatchGate;
    }
    if (msg.member === "RemoveMatch" && this.removeMatchError) throw this.removeMatchError;
    return {};
  }
  emitMessage(msg) { this.emitter.emit("message", msg); }
  members() { return this.calls.map((c) => c.member); }
}

function nmAppeared(name = "org.freedesktop.NetworkManager") {
  return {
    type: 4, sender: "org.freedesktop.DBus", path: "/org/freedesktop/DBus",
    interface: "org.freedesktop.DBus", member: "NameOwnerChanged", signature: "sss",
    body: [name, "", ":1.42"],
  };
}

test("owner replacement discards pending proxy introspection and old replies", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const stop = await client.watchNmRestarts(() => {});
  const change = nmAppeared();
  bus.emitMessage({ ...change, body: [change.body[0], "", ":1.41"] });
  change.body[1] = ":1.41";
  let release;
  const stale = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const proxy = value => ({ getInterface: () => ({ Get: () => value }) });
  bus.getProxyObject = () => ++calls === 1 ? stale : proxy("current");
  const old = client.getVersion();
  bus.emitMessage(change);
  assert.equal(await client.getVersion(), "current");
  release(proxy("old"));
  await assert.rejects(old, { code: "network_manager_unavailable" });
  assert.equal(await client.getVersion(), "current");
  assert.equal(calls, 2);

  const [name] = change.body;
  bus.emitMessage({ ...change, body: [name, ":1.42", ":1.43"] });
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  bus.getProxyObject = () => ({ getInterface: () => ({
    Get: () => new Promise(resolve => { release = resolve; started(); }),
  }) });
  const pending = client.getVersion();
  await entered;
  bus.emitMessage({ ...change, body: [name, ":1.43", ""] });
  release("late");
  await assert.rejects(pending, { code: "network_manager_unavailable" });
  stop();
  client.close();
});

test("F2: invalid or superseded GetNameOwner cannot authorize a mutation", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const stop = await client.watchNmRestarts(() => {});
  const destinations = [];
  bus.getProxyObject = owner => {
    destinations.push(owner);
    return { getInterface: () => ({ Delete() {} }) };
  };
  const call = bus.call.bind(bus);
  const [name] = nmAppeared().body;
  for (const bad of [{ sender: ":1.43" }, { body: [name] }, { body: [""] }, { signature: "o" }]) {
    bus.call = async () => ({ ...ownerReply(), ...bad });
    await assert.rejects(client.deleteConnection("/Settings/1"), { code: "network_manager_unavailable" });
  }
  let release;
  bus.call = () => new Promise(resolve => { release = resolve; });
  const pending = client.deleteConnection("/Settings/1");
  bus.emitMessage({ ...nmAppeared(), body: [name, ":1.41", ":1.42"] });
  release(ownerReply());
  await assert.rejects(pending, { code: "network_manager_unavailable" });
  bus.call = call;
  await client.deleteConnection("/Settings/1");
  assert.deepEqual(destinations, [":1.42"]);
  stop();
  client.close();
});

test("F2: replacement before dispatch cancels all four mutations on warm proxies", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const sent = [];
  bus.getProxyObject = destination => ({ getInterface: () => ({
    Delete: () => sent.push([destination, "Delete"]),
    ActivateConnection: () => sent.push([destination, "ActivateConnection"]),
    DeactivateConnection: () => sent.push([destination, "DeactivateConnection"]),
    AddConnection2: () => { sent.push([destination, "AddConnection2"]); return ["/Settings/1", {}]; },
  }) });
  const stop = await client.watchNmRestarts(() => {});
  const [name] = nmAppeared().body;
  const actions = [
    () => client.deleteConnection("/Settings/1"), () => client.activateConnection("/Settings/1", "/D"),
    () => client.deactivateConnection("/Active"), () => client.addConnection2({}, 0),
  ];
  let owner = 41;
  bus.emitMessage({ ...nmAppeared(), body: [name, "", ":1.41"] });
  for (const action of actions) {
    await action();
    const pending = client.withCurrentOwner(action);
    bus.emitMessage({ ...nmAppeared(), body: [name, ":1." + owner, ":1." + ++owner] });
    await assert.rejects(pending, { code: "network_manager_unavailable" });
  }
  stop();
  client.close();
  assert.deepEqual(sent, [[":1.41", "Delete"], [":1.42", "ActivateConnection"],
    [":1.43", "DeactivateConnection"], [":1.44", "AddConnection2"]]);
});

test("owner loss blocks calls and stale cleanup cannot target a replacement owner", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  let deletes = 0;
  bus.getProxyObject = () => ({ getInterface: () => ({
    Get: () => "available", Delete: () => { deletes++; },
  }) });
  const stop = await client.watchNmRestarts(() => {});
  const [name] = nmAppeared().body;
  await client.withCurrentOwner(async () => {
    assert.equal(await client.getVersion(), "available");
    bus.emitMessage({ ...nmAppeared(), body: [name, ":1.41", ""] });
    await assert.rejects(client.getVersion(), { code: "network_manager_unavailable" });
    bus.emitMessage(nmAppeared());
    await assert.rejects(client.deleteConnection("/Settings/1"), { code: "network_manager_unavailable" });
  });
  assert.equal(deletes, 0);
  assert.equal(await client.getVersion(), "available");
  stop();
  client.close();
});

test("D10-R1 watch: real AddMatch restricts to NM NameOwnerChanged; callback only after registration; unsubscribe sends RemoveMatch", async () => {
  const bus = new FakeWatchBus();
  let releaseAdd;
  bus.addMatchGate = new Promise((resolve) => { releaseAdd = resolve; });
  const client = new NmDbusClient({ busFactory: () => bus });
  let calls = 0;
  const watching = client.watchNmRestarts(() => { calls += 1; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bus.members(), ["AddMatch"], "AddMatch issued to the bus driver");
  assert.equal(bus.calls[0].destination, "org.freedesktop.DBus");
  assert.equal(bus.calls[0].path, "/org/freedesktop/DBus");
  assert.equal(bus.calls[0].body[0], NM_NAME_OWNER_CHANGED_MATCH_RULE);
  assert.match(NM_NAME_OWNER_CHANGED_MATCH_RULE, /arg0='org\.freedesktop\.NetworkManager'/u,
    "match rule is restricted to the NetworkManager name");

  bus.emitMessage(nmAppeared());
  assert.equal(calls, 0, "no recovery before the daemon confirmed AddMatch");

  releaseAdd();
  const unsubscribe = await watching;
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1, "NameOwnerChanged for NM fires after successful registration");
  bus.emitMessage(nmAppeared("org.freedesktop.login1"));
  const [name] = nmAppeared().body;
  for (const patch of [
    { type: "signal" }, { type: 2 }, { sender: ":1.22" }, { sender: undefined },
    { path: "/" }, { interface: "org.example" }, { signature: "ss" }, { member: "Other" },
    { body: [name, "bad", ""] }, { body: [name, "", ""] }, { body: [name, null, ":1.3"] },
    { body: [name, "", ":1.3", "extra"] }, { body: [name, ":1.4", ":1.4"] },
  ]) bus.emitMessage({ ...nmAppeared(), ...patch });
  assert.equal(calls, 1, "other names, malformed or untrusted signals do not fire");

  unsubscribe();
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch"], "unsubscribe removes the match");
  assert.equal(bus.calls[1].body[0], NM_NAME_OWNER_CHANGED_MATCH_RULE);
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1, "handler removed on unsubscribe");
});

test("D10-R1 watch: AddMatch failure rejects fail-closed, handler removed, no callback ever", async () => {
  const bus = new FakeWatchBus();
  bus.addMatchError = new Error("AddMatch boom");
  const client = new NmDbusClient({ busFactory: () => bus });
  let calls = 0;
  await assert.rejects(client.watchNmRestarts(() => { calls += 1; }), (error) => {
    assert.equal(error.code, "network_manager_unavailable");
    assert.equal(error.cause?.message, "AddMatch boom");
    return true;
  });
  assert.deepEqual(bus.members(), ["AddMatch"], "no RemoveMatch for a registration that never happened");
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 0);
});

test("D10-R1 watch: close() removes a live subscription on the old bus (RemoveMatch before disconnect) and never reuses it", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  let calls = 0;
  await client.watchNmRestarts(() => { calls += 1; });
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1);

  client.close();
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch"], "close() unregisters the match best-effort");
  assert.equal(bus.disconnected, true);
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1, "old-bus handler is gone after close");
});

test("D10-R1 watch: close() during a pending AddMatch never fires the callback and undoes the match when it lands", async () => {
  const bus = new FakeWatchBus();
  let releaseAdd;
  bus.addMatchGate = new Promise((resolve) => { releaseAdd = resolve; });
  const client = new NmDbusClient({ busFactory: () => bus });
  let calls = 0;
  const watching = client.watchNmRestarts(() => { calls += 1; });
  await new Promise((resolve) => setImmediate(resolve));
  client.close();
  releaseAdd();
  await watching;
  // The late RemoveMatch is best-effort on the already-closed bus.
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch"]);
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 0, "a watch closed mid-registration must never fire");
});

// --- Stage 4K-F (F3): AddMatch failure recovery and refcount races ----------

test("4K-F watch: a failed initial AddMatch leaves no active subscription; the next watch retries and succeeds", async () => {
  const bus = new FakeWatchBus();
  bus.addMatchError = new Error("AddMatch boom");
  const client = new NmDbusClient({ busFactory: () => bus });
  let calls = 0;
  await assert.rejects(client.watchNmRestarts(() => { calls += 1; }), { code: "network_manager_unavailable" });
  assert.deepEqual(bus.members(), ["AddMatch"]);
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 0, "failed registration never fires and is not considered active");

  bus.addMatchError = null; // bus recovers: next real opportunity retries
  const unsubscribe = await client.watchNmRestarts(() => { calls += 1; });
  assert.deepEqual(bus.members(), ["AddMatch", "AddMatch", "GetNameOwner"], "retry verifies the owner after AddMatch");
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1, "retried subscription is live");
  unsubscribe();
  assert.deepEqual(bus.members(), ["AddMatch", "AddMatch", "GetNameOwner", "RemoveMatch"]);
});

test("F3: missed replacement invalidates the adapter and reconciles on the new owner", { timeout: 3000 }, async t => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const adapter = new NetworkManagerDbusAdapter({ client });
  t.after(() => adapter.close());
  const events = [];
  bus.getProxyObject = owner => ({ getInterface: () => ({
    Get: (_, property) => property === "Version" ? owner : [],
    GetDevices: () => { events.push(owner); return ["/D"]; },
    GetAll: () => ({ DeviceType: 2, Interface: "wlan0" }),
    ListConnections: () => [],
  }) });
  bus.addMatchError = new Error("offline");
  adapter.startNmRestartWatch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await client.getVersion(), ":1.41");
  const settled = new Promise(resolve => adapter.setOnNmRecoverySettled(resolve, () => events.push("invalidated")));
  bus.addMatchError = null;
  const call = bus.call.bind(bus);
  bus.call = msg => msg.member === "GetNameOwner" ? { ...ownerReply(), body: [":1.42"] } : call(msg);
  adapter.startNmRestartWatch();
  assert.equal((await settled).action, "idle");
  assert.deepEqual(events, ["invalidated", ":1.42"]);
  assert.equal((await adapter.getFacts()).nmGeneration, 1);
});

test("F3: retry blocks stale operations and a concurrent signal supersedes the owner probe", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const changes = [], deletes = [];
  const subscribe = () => client.watchNmRestarts(change => changes.push(change));
  bus.getProxyObject = owner => ({ getInterface: () => ({
    Get: () => owner, Delete: () => deletes.push(owner),
  }) });
  bus.addMatchError = new Error("offline");
  await assert.rejects(subscribe(), { code: "network_manager_unavailable" });
  assert.equal(await client.getVersion(), ":1.41");
  await assert.rejects(client.deleteConnection("/Settings/1"), { code: "network_manager_unavailable" });
  bus.addMatchError = null;
  const call = bus.call.bind(bus);
  let release;
  bus.call = msg => msg.member === "GetNameOwner"
    ? new Promise(resolve => { release = resolve; }) : call(msg);
  const retry = subscribe();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, "function");
  await assert.rejects(client.getVersion(), { code: "network_manager_unavailable" });
  await assert.rejects(client.deleteConnection("/Settings/1"), { code: "network_manager_unavailable" });
  const signal = nmAppeared();
  bus.emitMessage({ ...signal, body: [signal.body[0], ":1.42", ":1.43"] });
  release({ ...ownerReply(), body: [":1.42"] });
  const stop = await retry;
  assert.deepEqual(changes, [{ oldOwner: ":1.42", newOwner: ":1.43" }]);
  assert.equal(await client.getVersion(), ":1.43");
  await client.deleteConnection("/Settings/1");
  assert.deepEqual(deletes, [":1.43"]);
  stop();
});

test("F3: confirmed absence invalidates the old owner and keeps the match live", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  bus.getProxyObject = owner => ({ getInterface: () => ({ Get: () => owner }) });
  assert.equal(await client.getVersion(), ":1.41");
  const call = bus.call.bind(bus);
  bus.call = async msg => {
    if (msg.member !== "GetNameOwner") return call(msg);
    throw Object.assign(new Error("absent"), {
      type: "org.freedesktop.DBus.Error.NameHasNoOwner", reply: { sender: "org.freedesktop.DBus" },
    });
  };
  const changes = [];
  const stop = await client.watchNmRestarts(change => changes.push(change));
  await assert.rejects(client.getVersion(), { code: "network_manager_unavailable" });
  bus.emitMessage(nmAppeared());
  assert.equal(await client.getVersion(), ":1.42");
  assert.deepEqual(changes, [{ oldOwner: ":1.41", newOwner: "" }, { oldOwner: "", newOwner: ":1.42" }]);
  stop();
});

test("F3: failed owner verification invalidates cached facts and permits a clean retry", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const changes = [];
  const subscribe = () => client.watchNmRestarts(change => changes.push(change));
  bus.getProxyObject = owner => ({ getInterface: () => ({ Get: () => owner }) });
  assert.equal(await client.getVersion(), ":1.41");
  const call = bus.call.bind(bus);
  bus.call = msg => msg.member === "GetNameOwner" ? {} : call(msg);
  await assert.rejects(subscribe(), { code: "network_manager_unavailable" });
  await assert.rejects(client.getVersion(), { code: "network_manager_unavailable" });
  bus.call = call;
  const stop = await subscribe();
  assert.equal(await client.getVersion(), ":1.41");
  assert.deepEqual(changes, [{ oldOwner: ":1.41", newOwner: "" }, { oldOwner: "", newOwner: ":1.41" }]);
  stop();
});

test("4K-F watch: two parallel installs share one AddMatch and a correct refcount", async () => {
  const bus = new FakeWatchBus();
  let releaseAdd;
  bus.addMatchGate = new Promise((resolve) => { releaseAdd = resolve; });
  const client = new NmDbusClient({ busFactory: () => bus });
  let callsA = 0; let callsB = 0;
  // Both installs start before the daemon confirms the first AddMatch.
  const pendingA = client.watchNmRestarts(() => { callsA += 1; });
  const pendingB = client.watchNmRestarts(() => { callsB += 1; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bus.members(), ["AddMatch"], "exactly one AddMatch for parallel installs");
  releaseAdd();
  const [unsubscribeA, unsubscribeB] = await Promise.all([pendingA, pendingB]);
  assert.deepEqual(bus.members(), ["AddMatch"], "second install reuses the confirmed match");
  bus.emitMessage(nmAppeared());
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);

  unsubscribeA(); // one of several watchers goes away
  assert.deepEqual(bus.members(), ["AddMatch"], "no premature RemoveMatch while a watcher remains");
  bus.emitMessage(nmAppeared());
  assert.equal(callsA, 1, "unsubscribed handler is gone");
  assert.equal(callsB, 2, "remaining watcher still receives the signal");

  unsubscribeB();
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch"], "last unsubscribe sends the single RemoveMatch");
});

test("4K-F watch: removing one of several watchers never sends RemoveMatch; the last release sends exactly one", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const unsubscribe1 = await client.watchNmRestarts(() => {});
  const unsubscribe2 = await client.watchNmRestarts(() => {});
  const unsubscribe3 = await client.watchNmRestarts(() => {});
  assert.deepEqual(bus.members(), ["AddMatch"], "three watchers, one daemon registration");

  unsubscribe1();
  unsubscribe2();
  assert.deepEqual(bus.members(), ["AddMatch"], "no RemoveMatch before the last watcher leaves");

  unsubscribe3();
  unsubscribe3(); // idempotent: a repeated unsubscribe must not double-release
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch"], "exactly one RemoveMatch for the last watcher");
});

test("4K-F watch: parallel installs against a failing AddMatch both reject fail-closed, then a later watch succeeds", async () => {
  const bus = new FakeWatchBus();
  bus.addMatchError = new Error("AddMatch boom");
  const client = new NmDbusClient({ busFactory: () => bus });
  const results = await Promise.allSettled([
    client.watchNmRestarts(() => {}),
    client.watchNmRestarts(() => {}),
  ]);
  assert.ok(results.every((r) => r.status === "rejected" && r.reason.code === "network_manager_unavailable"),
    "both parallel installs fail closed");
  assert.equal(bus.members().filter((m) => m === "AddMatch").length, 2,
    "each queued install made one bounded attempt; no infinite retry");

  bus.addMatchError = null;
  let calls = 0;
  const unsubscribe = await client.watchNmRestarts(() => { calls += 1; });
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1, "refcount was not corrupted by the failures: a later watch registers cleanly");
  unsubscribe();
  assert.equal(bus.members().filter((m) => m === "RemoveMatch").length, 1);
});

test("4K-F watch: cleanup failure while closing the old bus (RemoveMatch + disconnect throw) does not block a fresh bus", async () => {
  const oldBus = new FakeWatchBus();
  oldBus.removeMatchError = new Error("RemoveMatch boom");
  oldBus.disconnectError = new Error("disconnect boom");
  const newBus = new FakeWatchBus();
  const buses = [oldBus, newBus];
  const client = new NmDbusClient({ busFactory: () => buses.shift() ?? newBus });
  let calls = 0;
  await client.watchNmRestarts(() => { calls += 1; });
  oldBus.emitMessage(nmAppeared());
  assert.equal(calls, 1);

  assert.doesNotThrow(() => client.close(), "close() must not propagate cleanup failures");
  assert.equal(oldBus.disconnected, true);
  await new Promise((resolve) => setImmediate(resolve)); // let the failed RemoveMatch settle

  const unsubscribe = await client.watchNmRestarts(() => { calls += 1; });
  assert.deepEqual(newBus.members(), ["AddMatch"], "fresh bus gets its own AddMatch despite old-bus cleanup failure");
  newBus.emitMessage(nmAppeared());
  assert.equal(calls, 2, "watch on the new connection is live");
  unsubscribe();
  assert.deepEqual(newBus.members(), ["AddMatch", "RemoveMatch"]);
});

test("4K-F watch: a RemoveMatch failure on unsubscribe does not wedge the next subscription", async () => {
  const bus = new FakeWatchBus();
  const client = new NmDbusClient({ busFactory: () => bus });
  const unsubscribe = await client.watchNmRestarts(() => {});
  bus.removeMatchError = new Error("RemoveMatch boom");
  unsubscribe();
  await new Promise((resolve) => setImmediate(resolve));
  bus.removeMatchError = null;

  let calls = 0;
  const unsubscribe2 = await client.watchNmRestarts(() => { calls += 1; });
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch", "AddMatch"],
    "failed RemoveMatch left no stuck registered state; next watch re-adds");
  bus.emitMessage(nmAppeared());
  assert.equal(calls, 1);
  unsubscribe2();
  assert.deepEqual(bus.members(), ["AddMatch", "RemoveMatch", "AddMatch", "RemoveMatch"]);
});

test("4K-F watch: a watch closed mid-AddMatch on the old bus cannot corrupt a fresh bus subscription", async () => {
  const oldBus = new FakeWatchBus();
  let releaseOld;
  oldBus.addMatchGate = new Promise((resolve) => { releaseOld = resolve; });
  const newBus = new FakeWatchBus();
  const buses = [oldBus, newBus];
  const client = new NmDbusClient({ busFactory: () => buses.shift() ?? newBus });
  let oldCalls = 0; let newCalls = 0;
  const pendingOld = client.watchNmRestarts(() => { oldCalls += 1; });
  await new Promise((resolve) => setImmediate(resolve));
  client.close(); // old bus dropped while its AddMatch is still in flight

  const unsubscribeNew = await client.watchNmRestarts(() => { newCalls += 1; });
  assert.deepEqual(newBus.members(), ["AddMatch"]);

  releaseOld(); // old AddMatch lands late and is undone on the old bus only
  await pendingOld;
  assert.deepEqual(oldBus.members(), ["AddMatch", "RemoveMatch"], "stale registration undone on the old bus");
  assert.equal(oldCalls, 0, "closed-mid-registration watch never fires");

  newBus.emitMessage(nmAppeared());
  assert.equal(newCalls, 1, "fresh-bus watcher unaffected by the old bus settling late");
  unsubscribeNew();
  assert.deepEqual(newBus.members(), ["AddMatch", "RemoveMatch"],
    "fresh-bus refcount intact: its last unsubscribe still sends RemoveMatch");
});
