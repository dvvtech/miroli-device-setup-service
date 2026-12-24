import test from "node:test";
import assert from "node:assert/strict";
import { NetworkManagerDbusAdapter, securityLabel } from "../../helper/network/network-manager-dbus-adapter.js";
import { unwrapDbusValue } from "../../helper/network/nm-dbus-client.js";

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
  async getAccessPointPaths() { return ["/AP/1", "/AP/2", "/AP/3"]; }
  async getAccessPointProps(path) {
    const byPath = {
      "/AP/1": { ssidBytes: Buffer.from("HomeNet"), strength: 82, wpaFlags: 0, rsnFlags: 392 },
      "/AP/2": { ssidBytes: Buffer.from("Cafe"), strength: 54, wpaFlags: 0, rsnFlags: 0 },
      "/AP/3": { ssidBytes: Buffer.alloc(0), strength: 10, wpaFlags: 0, rsnFlags: 8 },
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
  });
});

test("scanWifi decodes cached APs, labels security and drops empty SSIDs", async () => {
  const adapter = new NetworkManagerDbusAdapter({ client: new FakeClient() });
  assert.deepEqual(await adapter.scanWifi(), [
    { ssid: "HomeNet", signal: 82, security: "WPA2/WPA3" },
    { ssid: "Cafe", signal: 54, security: "Open" },
  ]);
});

test("securityLabel maps flag combinations", () => {
  assert.equal(securityLabel({ wpaFlags: 0, rsnFlags: 0 }), "Open");
  assert.equal(securityLabel({ wpaFlags: 0, rsnFlags: 8 }), "WPA2");
  assert.equal(securityLabel({ wpaFlags: 4, rsnFlags: 0 }), "WPA2");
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
