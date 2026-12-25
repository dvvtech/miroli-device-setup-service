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

function clientWithInterfaces(interfaces) {
  const proxy = { getInterface: (iface) => interfaces[iface] };
  return new NmDbusClient({ busFactory: () => ({ getProxyObject: async () => proxy }) });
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
    this.disconnected = false;
  }
  on(event, fn) { this.emitter.on(event, fn); return this; }
  removeListener(event, fn) { this.emitter.removeListener(event, fn); return this; }
  off(event, fn) { return this.removeListener(event, fn); }
  disconnect() { this.disconnected = true; }
  async call(msg) {
    this.calls.push({ member: msg.member, path: msg.path, destination: msg.destination, body: [...(msg.body ?? [])] });
    if (msg.member === "AddMatch") {
      if (this.addMatchError) throw this.addMatchError;
      if (this.addMatchGate) await this.addMatchGate;
    }
    return {};
  }
  emitMessage(msg) { this.emitter.emit("message", msg); }
  members() { return this.calls.map((c) => c.member); }
}

function nmAppeared(name = "org.freedesktop.NetworkManager") {
  return { type: "signal", member: "NameOwnerChanged", body: [name, "", ":1.42"] };
}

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
  bus.emitMessage({ type: "signal", member: "NameOwnerChanged", body: ["org.freedesktop.NetworkManager", ":1.1", ""] });
  assert.equal(calls, 1, "other names and owner-loss do not fire");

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
