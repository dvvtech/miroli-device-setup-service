import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { Variant } from "dbus-next";
import { randomUUID } from "node:crypto";
import { WifiSecurity, normalizeWifiSecurity } from "../../src/setup/wifi-security.js";
import { validateWifiCredentials } from "../../src/setup/wifi-credentials.js";
import {
  TryConnector, buildConnectionSettings, wirelessSecuritySettings,
  securityMatchesSettings, securityFromSettings, PMF_DEFAULT, PMF_DISABLE, PMF_OPTIONAL, PMF_REQUIRED,
} from "../../helper/network/try-connect.js";
import { securityLabel, NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import { wrapDbusSettings } from "../../helper/network/nm-dbus-client.js";
import { encodeHelperRequest, parseHelperRequest } from "../../helper/protocol/helper-protocol.js";
import { createSetupServer } from "../../src/server/api-server.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";
import { RequestRateLimiter } from "../../src/server/request-rate-limiter.js";

const PW = "synthetic-test-secret";
const PSK = 0x100;
const SAE = 0x400;
const CCMP = 0x8;

// --- classification / normalization -----------------------------------------

test("normalizeWifiSecurity accepts only the canonical connectable labels", () => {
  assert.equal(normalizeWifiSecurity("Open"), WifiSecurity.OPEN);
  assert.equal(normalizeWifiSecurity("WPA2-PSK"), WifiSecurity.WPA2_PSK);
  assert.equal(normalizeWifiSecurity("WPA3-SAE"), WifiSecurity.WPA3_SAE);
  assert.equal(normalizeWifiSecurity("WPA2/WPA3"), WifiSecurity.WPA2_WPA3_TRANSITION);
  // Ambiguous legacy labels, scan-only modes, unknown and junk are rejected:
  // WPA3 alone must never be guessed as SAE-only or transition.
  for (const bad of ["WPA2", "WPA3", "Unknown", "WEP", "WPA1-PSK", "WPA-Enterprise",
    "sae", "wpa-psk", "wpa2-psk", "", null, undefined, 42, {}, []]) {
    assert.equal(normalizeWifiSecurity(bad), null, JSON.stringify(bad));
  }
});

test("scan classification labels map to connectable modes or are rejected", () => {
  const cases = [
    [{ flags: 1, wpaFlags: 0, rsnFlags: PSK | CCMP }, "WPA2-PSK"],
    [{ flags: 1, wpaFlags: 0, rsnFlags: SAE | CCMP }, "WPA3-SAE"],
    [{ flags: 1, wpaFlags: 0, rsnFlags: PSK | SAE | CCMP }, "WPA2/WPA3"],
    [{ flags: 0, wpaFlags: 0, rsnFlags: 0 }, "Open"],
    [{ flags: 1, wpaFlags: 0, rsnFlags: 0 }, "WEP"],
    [{ flags: 1, wpaFlags: PSK, rsnFlags: 0 }, "WPA1-PSK"],
    [{ flags: 1, wpaFlags: 0, rsnFlags: 0x200 }, "WPA-Enterprise"],
    [{ flags: 1, wpaFlags: 0, rsnFlags: 0x800 }, "Unknown"],
  ];
  for (const [ap, label] of cases) {
    assert.equal(securityLabel(ap), label);
    const connectable = ["Open", "WPA2-PSK", "WPA3-SAE", "WPA2/WPA3"].includes(label);
    assert.equal(normalizeWifiSecurity(label) !== null, connectable, label);
  }
});

// --- validateWifiCredentials -------------------------------------------------

test("validateWifiCredentials carries normalized security and enforces password rules", () => {
  for (const security of ["WPA2-PSK", "WPA3-SAE", "WPA2/WPA3"]) {
    assert.deepEqual(validateWifiCredentials({ ssid: "HomeNet", password: PW, security }),
      { ssid: "HomeNet", password: PW, security });
  }
  assert.deepEqual(validateWifiCredentials({ ssid: "Cafe", security: "Open" }),
    { ssid: "Cafe", password: null, security: "Open" });
  assert.throws(() => validateWifiCredentials({ ssid: "Cafe", password: PW, security: "Open" }),
    { code: "invalid_password" });
  assert.throws(() => validateWifiCredentials({ ssid: "HomeNet", security: "WPA3-SAE" }),
    { code: "invalid_password" });
  // Missing or tampered security values never reach the adapter layer.
  for (const security of [undefined, null, "", "WPA3", "SAE", "wpa-psk", "Unknown", "WEP", 42]) {
    assert.throws(() => validateWifiCredentials({ ssid: "HomeNet", password: PW, security }),
      { code: "unsupported_security" }, JSON.stringify(security));
  }
});

// --- profile settings ---------------------------------------------------------

function settings(security, password = PW) {
  return buildConnectionSettings({
    id: "miroli-setup-u1", uuid: "u1", ssid: "HomeNet", password, security,
    interfaceName: "wlan0", autoconnect: false,
  });
}

test("buildConnectionSettings maps each mode to its NM 1.52.1 security section", () => {
  assert.deepEqual(settings("WPA2-PSK")["802-11-wireless-security"],
    { "key-mgmt": "wpa-psk", psk: PW });
  assert.deepEqual(settings("WPA3-SAE")["802-11-wireless-security"],
    { "key-mgmt": "sae", psk: PW, pmf: PMF_REQUIRED, proto: ["rsn"] });
  assert.deepEqual(settings("WPA2/WPA3")["802-11-wireless-security"],
    { "key-mgmt": "wpa-psk", psk: PW, pmf: PMF_OPTIONAL });
  // OPEN gets no WPA settings at all.
  const open = settings("Open", null);
  assert.equal("802-11-wireless-security" in open, false);
  assert.equal(wirelessSecuritySettings("Open", null), null);
  // UNKNOWN and everything unsupported create no profile settings.
  for (const bad of ["Unknown", "WEP", "WPA1-PSK", "WPA-Enterprise", "WPA3", "sae", null]) {
    assert.throws(() => settings(bad), { code: "unsupported_security" }, JSON.stringify(bad));
  }
  // Secured modes require a password at this layer too.
  assert.throws(() => settings("WPA3-SAE", null), { code: "invalid_request" });
});

test("wrapDbusSettings sends pmf as int32 and proto as string array", () => {
  const wrapped = wrapDbusSettings(settings("WPA3-SAE"), Variant);
  const sec = wrapped["802-11-wireless-security"];
  assert.equal(sec["key-mgmt"].signature, "s");
  assert.equal(sec["key-mgmt"].value, "sae");
  assert.equal(sec.pmf.signature, "i");
  assert.equal(sec.pmf.value, 3);
  assert.equal(sec.proto.signature, "as");
  assert.deepEqual(sec.proto.value, ["rsn"]);
});

test("security readback matching and derivation from existing profile settings", () => {
  assert.equal(securityMatchesSettings(settings("WPA2-PSK"), "WPA2-PSK"), true);
  assert.equal(securityMatchesSettings(settings("WPA2-PSK"), "WPA2/WPA3"), false);
  assert.equal(securityMatchesSettings(settings("WPA3-SAE"), "WPA3-SAE"), true);
  assert.equal(securityMatchesSettings(settings("WPA3-SAE"), "WPA2-PSK"), false);
  assert.equal(securityMatchesSettings(settings("WPA2/WPA3"), "WPA2/WPA3"), true);
  assert.equal(securityMatchesSettings(settings("Open", null), "Open"), true);
  assert.equal(securityMatchesSettings(settings("Open", null), "WPA2-PSK"), false);
  assert.equal(securityFromSettings(settings("WPA2-PSK")), "WPA2-PSK");
  assert.equal(securityFromSettings(settings("WPA3-SAE")), "WPA3-SAE");
  assert.equal(securityFromSettings(settings("WPA2/WPA3")), "WPA2/WPA3");
  assert.equal(securityFromSettings(settings("Open", null)), "Open");
  assert.equal(securityFromSettings({ "802-11-wireless-security": { "key-mgmt": "wpa-eap" } }), null);
});

test("strict WPA2 readback: only absent pmf or pmf=default matches WPA2-PSK", () => {
  const withPmf = (pmf) => ({
    "802-11-wireless-security": {
      "key-mgmt": "wpa-psk", psk: PW, ...(pmf === undefined ? {} : { pmf }),
    },
  });
  // Shapes the WPA2 builder emits (no pmf) or NM may materialize (default).
  assert.equal(securityMatchesSettings(withPmf(undefined), "WPA2-PSK"), true);
  assert.equal(securityMatchesSettings(withPmf(PMF_DEFAULT), "WPA2-PSK"), true);
  assert.equal(securityMatchesSettings(settings("WPA2-PSK"), "WPA2-PSK"), true);
  // Every non-default pmf is a different mode's encoding, never WPA2.
  assert.equal(securityMatchesSettings(withPmf(PMF_OPTIONAL), "WPA2-PSK"), false);
  assert.equal(securityMatchesSettings(withPmf(PMF_REQUIRED), "WPA2-PSK"), false);
  assert.equal(securityMatchesSettings(withPmf(PMF_DISABLE), "WPA2-PSK"), false);
  // Transition readback is unchanged: pmf=optional still matches transition.
  assert.equal(securityMatchesSettings(withPmf(PMF_OPTIONAL), "WPA2/WPA3"), true);
  assert.equal(securityMatchesSettings(withPmf(PMF_DEFAULT), "WPA2/WPA3"), false);
  assert.equal(securityMatchesSettings(withPmf(undefined), "WPA2/WPA3"), false);

  // Derivation mirrors the same strict distinction for promotion.
  assert.equal(securityFromSettings(withPmf(undefined)), "WPA2-PSK");
  assert.equal(securityFromSettings(withPmf(PMF_DEFAULT)), "WPA2-PSK");
  assert.equal(securityFromSettings(withPmf(PMF_OPTIONAL)), "WPA2/WPA3");
  assert.equal(securityFromSettings(withPmf(PMF_REQUIRED)), null);
  assert.equal(securityFromSettings(withPmf(PMF_DISABLE)), null);
  assert.equal(securityFromSettings(settings("WPA3-SAE")), "WPA3-SAE");
  assert.equal(securityFromSettings(settings("WPA2/WPA3")), "WPA2/WPA3");
  assert.equal(securityFromSettings(settings("Open", null)), "Open");
});

// --- TryConnector lifecycle with fake NM client ------------------------------

class FakeNmClient {
  constructor({ aps = [] } = {}) {
    this.aps = aps;
    this.profiles = new Map();
    this.actives = new Map();
    this.calls = [];
    this.nextPath = 100;
    this.nextActive = 50;
  }
  mutations() { return this.calls.filter((c) => ["add", "activate", "delete"].includes(c.m)); }
  async listProfilePaths() { return [...this.profiles.keys()]; }
  async getProfileSettings(path) { return this.profiles.get(path); }
  async deleteConnection(path) { this.calls.push({ m: "delete", path }); this.profiles.delete(path); }
  async getDevices() {
    return [{ path: "/Devices/3", interfaceName: "wlan0", deviceType: 2, state: 100, mode: 2 }];
  }
  async getAccessPointPaths() { return this.aps.map((_, i) => `/AP/${i + 1}`); }
  async getAccessPointProps(path) { return this.aps[Number(path.split("/").at(-1)) - 1]; }
  async getActiveConnections() {
    return [...this.actives.values()].map((a) => ({
      connection: a.connection, uuid: a.uuid, state: a.state,
      ipv4Addresses: [{ address: "192.168.1.50", prefix: 24 }],
    }));
  }
  async addConnection2(settings) {
    const path = `/Settings/${this.nextPath++}`;
    this.calls.push({ m: "add", path, settings });
    this.profiles.set(path, settings);
    return { path, result: {} };
  }
  async activateConnection(connPath) {
    this.calls.push({ m: "activate", path: connPath });
    const path = `/ActiveConnection/${this.nextActive++}`;
    this.actives.set(path, {
      path, connection: connPath, uuid: this.profiles.get(connPath).connection.uuid,
      state: 2, ipv4Addresses: [{ address: "192.168.1.50", prefix: 24 }],
    });
    return path;
  }
  async getActiveConnection(path) { return this.actives.get(path); }
}

function connectorFor(client) {
  let i = 0;
  const uuids = ["attempt-uuid-1", "perm-uuid-1", "perm-uuid-2"];
  return new TryConnector({
    client, timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] ?? `uuid-${i}`,
  });
}

for (const security of ["WPA2-PSK", "WPA3-SAE", "WPA2/WPA3"]) {
  test(`lifecycle: ${security} temp and permanent profiles carry the same security section`, async () => {
    const client = new FakeNmClient();
    const result = await connectorFor(client).run({
      ssid: "HomeNet", password: PW, security, attemptUuid: "attempt-uuid-1",
    });
    assert.equal(result.outcome, "connected");
    const adds = client.mutations().filter((c) => c.m === "add");
    assert.equal(adds.length, 2, "temp + permanent");
    const expected = settings(security)["802-11-wireless-security"];
    assert.deepEqual(adds[0].settings["802-11-wireless-security"], expected);
    assert.deepEqual(adds[1].settings["802-11-wireless-security"], expected);
    // Permanent profile survives in NM (readback source) with the same section.
    assert.deepEqual(client.profiles.get(adds[1].path)["802-11-wireless-security"], expected);
    assert.equal(securityMatchesSettings(client.profiles.get(adds[1].path), security), true);
  });
}

test("lifecycle: Open network creates profiles without a security section", async () => {
  const client = new FakeNmClient();
  const result = await connectorFor(client).run({
    ssid: "Cafe", password: null, security: "Open", attemptUuid: "attempt-uuid-1",
  });
  assert.equal(result.outcome, "connected");
  const adds = client.mutations().filter((c) => c.m === "add");
  assert.equal(adds.length, 2);
  for (const add of adds) assert.equal("802-11-wireless-security" in add.settings, false);
});

test("lifecycle: UNKNOWN/unsupported security creates no profile at all", async () => {
  for (const security of ["Unknown", "WEP", "WPA3", "sae"]) {
    const client = new FakeNmClient();
    await assert.rejects(
      connectorFor(client).run({ ssid: "HomeNet", password: PW, security }),
      (e) => e.code === "unsupported_security" && e.stage === "validate",
      security,
    );
    assert.equal(client.mutations().length, 0, security);
    assert.equal(client.profiles.size, 0, security);
  }
});

test("promoteExistingTemp derives SAE from the temp profile and promotes it unchanged", async () => {
  const client = new FakeNmClient();
  const attemptUuid = "11111111-1111-4111-8111-111111111111";
  const tempPath = "/Settings/90";
  client.profiles.set(tempPath, settings("WPA3-SAE"));
  client.profiles.get(tempPath).connection = {
    id: `miroli-setup-${attemptUuid}`, uuid: attemptUuid, type: "802-11-wireless", autoconnect: false,
  };
  client.actives.set("/ActiveConnection/7", {
    path: "/ActiveConnection/7", connection: tempPath, uuid: attemptUuid, state: 2,
    ipv4Addresses: [{ address: "192.168.1.50", prefix: 24 }],
  });
  const result = await connectorFor(client).promoteExistingTemp({
    tempPath, settings: client.profiles.get(tempPath),
  });
  assert.equal(result.outcome, "connected");
  const permanent = [...client.profiles.values()]
    .find((s) => s.connection.id.startsWith("miroli-permanent-"));
  assert.deepEqual(permanent["802-11-wireless-security"],
    { "key-mgmt": "sae", psk: PW, pmf: PMF_REQUIRED, proto: ["rsn"] });
});

// --- authoritative NM cross-check in the D-Bus adapter -----------------------

function ap(ssid, rsnFlags) {
  return { ssidBytes: Buffer.from(ssid), strength: 80, flags: 1, wpaFlags: 0, rsnFlags };
}

test("adapter rejects a tampered/mismatched security mode before creating any profile", async () => {
  const client = new FakeNmClient({ aps: [ap("HomeNet", PSK | CCMP)] });
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => "u-x" },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: PW, security: "WPA3-SAE" }),
    { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "security_mismatch" });
  assert.equal(client.mutations().filter((c) => c.m === "add").length, 0);
  assert.equal(adapter.waitForCurrentAttempt(), null, "mutex released after rejection");
});

test("adapter rejects when the SSID is absent from NM's AP list (mode may have changed)", async () => {
  const client = new FakeNmClient({ aps: [ap("OtherNet", SAE | CCMP)] });
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1 },
  });
  adapter.tryConnect({ ssid: "HomeNet", password: PW, security: "WPA3-SAE" });
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "security_mismatch" });
  assert.equal(client.mutations().length, 0);
});

test("adapter accepts a mode matching the AP NetworkManager currently sees", async () => {
  const client = new FakeNmClient({ aps: [ap("HomeNet", SAE | CCMP)] });
  let i = 0;
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => ["a-1", "p-1"][i++] },
  });
  adapter.tryConnect({ ssid: "HomeNet", password: PW, security: "WPA3-SAE" });
  const outcome = await adapter.waitForCurrentAttempt();
  assert.equal(outcome.outcome, "connected");
  const permanent = [...client.profiles.values()]
    .find((s) => s.connection.id.startsWith("miroli-permanent-"));
  assert.equal(permanent["802-11-wireless-security"]["key-mgmt"], "sae");
});

// --- helper wire protocol ------------------------------------------------------

test("helper protocol v2 requires security on try-connect and rejects tampered values", () => {
  const parsed = parseHelperRequest(encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: null, operation: "try-connect",
    payload: { ssid: "HomeNet", password: PW, security: "WPA3-SAE" },
  }));
  assert.equal(parsed.payload.security, "WPA3-SAE");
  for (const payload of [
    { ssid: "HomeNet", password: PW },
    { ssid: "HomeNet", password: PW, security: "WPA3" },
    { ssid: "HomeNet", password: PW, security: "Unknown" },
  ]) {
    assert.throws(() => encodeHelperRequest({
      requestId: randomUUID(), deviceEpoch: null, operation: "try-connect", payload,
    }), { code: "invalid_request" }, JSON.stringify(payload.security));
  }
  const open = parseHelperRequest(encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: null, operation: "try-connect",
    payload: { ssid: "Cafe", security: "Open" },
  }));
  assert.equal(open.payload.security, "Open");
});

// --- HTTP API ------------------------------------------------------------------

async function createRunningServer(adapter) {
  const instance = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({ initialState: "SETUP_READY" }),
    listenerGate: true, setupMode: true, radioGate: true,
    rateLimiter: new RequestRateLimiter({
      limits: Object.fromEntries(
        ["bootstrap", "session", "scan", "connect", "operation", "rollback"]
          .map((name) => [name, { count: 600, windowMs: 60_000 }]),
      ),
    }),
    host: "192.168.4.1", loopbackTestHost: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost"], port: 0,
  });
  const address = await instance.startListener({ bindPort: 0 });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const bootstrap = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const session = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bootstrap.token }),
  });
  return { instance, baseUrl, cookie: session.headers.get("set-cookie").split(";", 1)[0] };
}

test("API validates security: missing/tampered values are 400 and never reach the adapter", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  const { instance, baseUrl, cookie } = await createRunningServer(adapter);
  t.after(() => instance.stopListener());
  const post = (body) => fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  for (const body of [
    { ssid: "Example-Home", password: PW },
    { ssid: "Example-Home", password: PW, security: "WPA3" },
    { ssid: "Example-Home", password: PW, security: "sae" },
    { ssid: "Example-Home", password: PW, security: "Unknown" },
    { ssid: "Example-Home", password: PW, security: "WEP" },
    { ssid: "Example-Home", password: PW, security: 42 },
  ]) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body.security));
    assert.equal((await response.json()).error, "unsupported_security");
  }
  assert.equal(adapter.tryConnectCount, 0);
  for (const security of ["WPA2-PSK", "WPA3-SAE", "WPA2/WPA3"]) {
    const response = await post({ ssid: "Example-Home", password: PW, security });
    assert.equal(response.status, 202, security);
    await adapter.waitForCurrentAttempt();
  }
  const open = await post({ ssid: "Example-Guest", security: "Open" });
  assert.equal(open.status, 202);
  await adapter.waitForCurrentAttempt();
});

// --- frontend sends the selected network's security ---------------------------

class StubElement {
  constructor(tag) {
    this.tagName = tag; this.disabled = false; this.textContent = ""; this.value = "";
    this.type = ""; this.dataset = {}; this.children = []; this.className = "";
    this.innerHTML = ""; this.attributes = {}; this.listeners = {};
  }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
}

test("frontend sends the selected network's security (and no password for Open)", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const connectBodies = [];
  // Fake timers drive the post-202 status watcher deterministically.
  let fakeNow = 0;
  let statusReachable = true;
  const timers = new Map();
  let timerSeq = 0;
  const fakeSetTimeout = (cb, ms = 0, ...args) => {
    const id = ++timerSeq;
    timers.set(id, { at: fakeNow + Math.max(0, Number(ms) || 0), cb, args });
    return id;
  };
  const fakeClearTimeout = (id) => timers.delete(id);
  const flushMicro = async () => { for (let n = 0; n < 30; n += 1) await new Promise((r) => setImmediate(r)); };
  const advanceTimers = async (ms) => {
    const target = fakeNow + ms;
    for (;;) {
      let best = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!best || t.at < best.t.at)) best = { id, t };
      }
      if (!best) break;
      timers.delete(best.id);
      fakeNow = best.t.at;
      best.t.cb(...best.t.args);
      await flushMicro();
    }
    fakeNow = target;
    await flushMicro();
  };
  const redirects = [];
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
  const fetch = async (path, options = {}) => {
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") {
      return statusReachable
        ? reply(200, { setupMode: true, state: "SETUP_READY" })
        : reply(500, { error: "operation_failed" });
    }
    if (path === "/api/v1/wifi/networks") {
      return reply(200, {
        networks: [
          { ssid: "Future-Net", signal: 67, security: "WPA3-SAE" },
          { ssid: "Cafe-Guest", signal: 54, security: "Open" },
        ],
      });
    }
    if (path === "/api/v1/wifi/connect") {
      connectBodies.push(JSON.parse(options.body));
      return reply(202, { accepted: true });
    }
    return reply(404, { error: "operation_failed" });
  };
  vm.runInNewContext(source, {
    document, fetch, console,
    window: { location: { assign: (url) => redirects.push(url) } },
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    Date: { now: () => fakeNow }, AbortController,
  }, { filename: "app.js" });
  for (let n = 0; n < 30; n += 1) await new Promise((resolve) => setImmediate(resolve));

  const items = byId("network").children;
  assert.equal(items.length, 2);
  // Secured SAE network: connect needs a password and sends its security.
  items[0].listeners.click();
  assert.equal(byId("connect").disabled, true, "password still required for SAE");
  byId("password").value = PW;
  byId("password").listeners.input();
  assert.equal(byId("connect").disabled, false);
  byId("connect").listeners.click();
  for (let n = 0; n < 30; n += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(connectBodies[0], { ssid: "Future-Net", password: PW, security: "WPA3-SAE" });

  // The post-202 watcher keeps the UI locked until the Setup AP answers
  // again after an outage (AP recovery): simulate outage, then recovery,
  // before the next attempt may start.
  assert.equal(byId("connect").disabled, true);
  statusReachable = false;
  await advanceTimers(4_000);
  statusReachable = true;
  await advanceTimers(2_000);
  assert.deepEqual(redirects, []);
  assert.equal(byId("message").dataset.kind, "error");

  // Open network: connect is enabled without a password and sends none.
  items[1].listeners.click();
  byId("password").value = "";
  byId("password").listeners.input();
  assert.equal(byId("connect").disabled, false, "open network needs no password");
  byId("connect").listeners.click();
  for (let n = 0; n < 30; n += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(connectBodies[1], { ssid: "Cafe-Guest", security: "Open" });
});
