import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { UnixSocketServer } from "../../helper/service/unix-socket-server.js";
import { HelperClient } from "../../src/helper-client/helper-client.js";
import { UnixSocketClient } from "../../src/helper-client/unix-socket-client.js";
import { UnixSocketNetworkManagerAdapter } from "../../src/network/unix-socket-network-manager-adapter.js";
import { createSetupServer } from "../../src/server/api-server.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";

// Full path under test: HTTP API -> Unix socket (wire protocol, SO_PEERCRED
// policy verifier injected for tests) -> HelperService -> D-Bus adapter ->
// TryConnector with a fake NetworkManager client. No real D-Bus, no real
// Wi-Fi profiles, no radio operations. Linux-only because the Unix socket
// server requires an AF_UNIX listener; CI runs this suite on Ubuntu.
const onLinux = process.platform === "linux";
const AP_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOME_UUID = "33333333-3333-4333-8333-333333333333";
const PASSWORD = "synthetic-test-secret";
const FAST_RESTORE = { pauseMs: 1, waitTimeoutMs: 1000, pollIntervalMs: 1 };

function profile(id, uuid, ssid, extra = {}) {
  return {
    connection: { id, uuid, type: "802-11-wireless", autoconnect: false },
    "802-11-wireless": { ssid: Buffer.from(ssid), mode: "infrastructure" },
    ...extra,
  };
}

class FakeNmClient {
  constructor({ tempBehavior = "ok", holdActivation = false } = {}) {
    this.tempBehavior = tempBehavior;
    this.holdActivation = holdActivation;
    this.heldResolvers = [];
    this.recoveryGate = null;
    this.releaseRecoveryGate = null;
    this.recoveryGateEntered = false;
    this.calls = [];
    this.nextPath = 100;
    this.nextActive = 50;
    this.activateCount = 0;
    this.actives = new Map();
    this.profiles = new Map([
      ["/Settings/1", profile("netplan-home", HOME_UUID, "HomeNet")],
      ["/Settings/50", profile("miroli-setup-ap", AP_UUID, "Miroli-Setup-TEST", {
        "802-11-wireless": { ssid: Buffer.from("Miroli-Setup-TEST"), mode: "ap" },
      })],
    ]);
  }
  mutations() { return this.calls.filter((c) => ["add", "activate", "delete"].includes(c.m)); }
  releaseHeld() { const resolvers = this.heldResolvers; this.heldResolvers = []; for (const r of resolvers) r(); }
  /** Arm a one-shot gate: the next listProfilePaths() call (recovery's first step) blocks until released. */
  holdNextRecovery() {
    this.recoveryGate = new Promise((resolve) => { this.releaseRecoveryGate = resolve; });
    this.recoveryGateEntered = false;
  }
  async listProfilePaths() {
    if (this.recoveryGate) {
      const gate = this.recoveryGate;
      this.recoveryGate = null;
      this.recoveryGateEntered = true;
      await gate;
    }
    return [...this.profiles.keys()];
  }
  async getProfileSettings(p) { return this.profiles.get(p); }
  async deleteConnection(p) { this.calls.push({ m: "delete", path: p }); this.profiles.delete(p); }
  async getDevices() {
    return [{ path: "/Devices/3", interfaceName: "wlan0", deviceType: 2, state: 100, mode: 2 }];
  }
  async getAccessPointPaths() { return ["/AP/1"]; }
  async getAccessPointProps() {
    return { ssidBytes: Buffer.from("HomeNet"), strength: 80, flags: 1, wpaFlags: 0, rsnFlags: 0x100 };
  }
  async getActiveConnections() { return [...this.actives.values()].filter((a) => a.state !== 4); }
  async addConnection2(settings) {
    const p = `/Settings/${this.nextPath++}`;
    this.calls.push({ m: "add", path: p, id: settings.connection.id });
    this.profiles.set(p, settings);
    return { path: p, result: {} };
  }
  async activateConnection(connPath) {
    this.calls.push({ m: "activate", path: connPath });
    this.activateCount += 1;
    const settings = this.profiles.get(connPath);
    const isAp = settings.connection.id === "miroli-setup-ap";
    const isTemp = settings.connection.id.startsWith("miroli-setup-") && !isAp;
    if (this.holdActivation && isTemp) {
      await new Promise((resolve) => { this.heldResolvers.push(resolve); });
    }
    const p = `/ActiveConnection/${this.nextActive++}`;
    this.actives.set(p, {
      path: p, connection: connPath, uuid: settings.connection.uuid,
      id: settings.connection.id, devices: ["/Devices/3"],
      behavior: isTemp ? this.tempBehavior : "ok",
      ipv4: isAp ? "192.168.4.1" : "192.168.1.50",
      polls: 0, state: 2,
    });
    return p;
  }
  async getActiveConnection(p) {
    const rec = this.actives.get(p);
    rec.polls += 1;
    if (rec.behavior === "wrong") return { ...rec, state: 4, ipv4Addresses: [] };
    if (rec.polls < 2) return { ...rec, state: 1, ipv4Addresses: [] };
    return { ...rec, state: 2, ipv4Addresses: [{ address: rec.ipv4, prefix: 24 }] };
  }
}

async function setup(t, fakeOptions = {}) {
  const logs = [];
  const logger = {
    log: (...a) => logs.push(a.join(" ")),
    warn: (...a) => logs.push(a.join(" ")),
    error: (...a) => logs.push(a.join(" ")),
    debug: (...a) => logs.push(a.join(" ")),
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-e2e-"));
  await chmod(directory, 0o750);
  const socketPath = path.join(directory, "helper.sock");
  const fake = new FakeNmClient(fakeOptions);
  const nmAdapter = new NetworkManagerDbusAdapter({
    client: fake,
    enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: FAST_RESTORE },
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => randomUUID() },
    logger,
  });
  const service = new HelperService({ adapter: nmAdapter, logger });
  const unixServer = await new UnixSocketServer({
    path: socketPath,
    service,
    allowedUids: [process.getuid()],
    allowedGids: [process.getgid()],
    peerCredentialVerifier: {
      supported: true,
      verify: async () => ({ supported: true, accepted: true, uid: process.getuid(), gid: process.getgid(), pid: process.pid }),
    },
  }).listen();
  const helperClient = new HelperClient(new UnixSocketClient({ path: socketPath, timeoutMs: 5000 }));
  const api = createSetupServer({
    adapter: new UnixSocketNetworkManagerAdapter(helperClient),
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({ initialState: "SETUP_READY" }),
    listenerGate: true,
    setupMode: true,
    radioGate: true,
    host: "192.168.4.1",
    loopbackTestHost: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 0,
    logger,
  });
  const address = await api.startListener({ bindPort: 0 });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let unixClosed = false;
  t.after(async () => {
    await api.stopListener();
    if (!unixClosed) await unixServer.close();
    await rm(directory, { recursive: true, force: true });
  });

  const bootstrap = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const session = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bootstrap.token }),
  });
  const cookie = session.headers.get("set-cookie").split(";", 1)[0];
  const postConnect = (body) => fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    fake, nmAdapter, logs, baseUrl, cookie, postConnect,
    closeUnixServer: async () => { unixClosed = true; await unixServer.close(); },
  };
}

async function waitFor(condition, label) {
  for (let i = 0; i < 2000; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("HTTP -> Unix socket -> helper -> TryConnector: 202, parallel 409, promotion, mutex released", { skip: !onLinux }, async (t) => {
  const { fake, nmAdapter, logs, postConnect } = await setup(t, { holdActivation: true });

  const first = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  const firstBody = await first.text();
  assert.deepEqual(JSON.parse(firstBody), { accepted: true });
  assert.equal(firstBody.includes(PASSWORD), false);
  assert.ok(nmAdapter.waitForCurrentAttempt(), "background attempt is running in the helper");

  await waitFor(() => fake.heldResolvers.length > 0, "held temp activation");
  const addsBefore = fake.mutations().filter((c) => c.m === "add").length;
  const second = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: "connect_busy" });
  assert.equal(fake.mutations().filter((c) => c.m === "add").length, addsBefore, "busy request must not touch NetworkManager");

  fake.releaseHeld();
  const outcome = await nmAdapter.waitForCurrentAttempt();
  assert.equal(outcome.outcome, "connected");
  assert.equal(nmAdapter.waitForCurrentAttempt(), null, "mutex released after completion");

  const remainingIds = [...fake.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.some((id) => id.startsWith("miroli-permanent-")), "permanent profile saved");
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-setup-") && id !== "miroli-setup-ap"), "temp profile deleted after promotion");
  assert.ok(fake.profiles.has("/Settings/1"), "existing home profile untouched");
  const muts = fake.mutations();
  assert.equal(muts.at(-1).m, "delete", "temp deletion is the last mutation");
  assert.equal(logs.join(" ").includes(PASSWORD), false, "password must not appear in logs");
});

test("wrong credentials: 202 acceptance, background failure restores Setup AP, retry possible", { skip: !onLinux }, async (t) => {
  const { fake, nmAdapter, logs, postConnect } = await setup(t, { tempBehavior: "wrong", holdActivation: true });

  const first = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  const firstAttempt = nmAdapter.waitForCurrentAttempt();
  assert.ok(firstAttempt, "attempt is held by the fake, so it cannot have settled yet");
  await waitFor(() => fake.heldResolvers.length > 0, "held temp activation");
  fake.releaseHeld();
  await assert.rejects(firstAttempt, (e) => e.stage === "activate-temp");
  const recovery = await nmAdapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, true, "Setup AP restored after failure");
  assert.equal(nmAdapter.waitForCurrentAttempt(), null, "mutex released after failure");

  const remainingIds = [...fake.profiles.values()].map((s) => s.connection.id);
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-setup-") && id !== "miroli-setup-ap"), "recovery deleted the temp profile");
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "no permanent profile from a failed attempt");
  assert.ok(fake.mutations().some((c) => c.m === "activate" && c.path === "/Settings/50"), "AP profile activated by recovery");

  const retry = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(retry.status, 202, "user may retry after recovery");
  const retryAttempt = nmAdapter.waitForCurrentAttempt();
  assert.ok(retryAttempt, "retry attempt is held by the fake");
  await waitFor(() => fake.heldResolvers.length > 0, "held retry activation");
  fake.releaseHeld();
  await assert.rejects(retryAttempt, (e) => e.stage === "activate-temp");
  await nmAdapter.waitForCurrentRecovery();
  assert.equal(logs.join(" ").includes(PASSWORD), false);
});

test("retry during AP recovery gets 409 connect_busy and touches no NetworkManager state", { skip: !onLinux }, async (t) => {
  const { fake, nmAdapter, logs, postConnect } = await setup(t, { tempBehavior: "wrong", holdActivation: true });

  const first = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  const firstAttempt = nmAdapter.waitForCurrentAttempt();
  assert.ok(firstAttempt, "attempt is held by the fake, so it cannot have settled yet");

  // Arm the recovery gate while the attempt is still running: recovery's
  // first profile listing will block until the test releases it.
  fake.holdNextRecovery();
  await waitFor(() => fake.heldResolvers.length > 0, "held temp activation");
  fake.releaseHeld();
  await assert.rejects(firstAttempt, (e) => e.stage === "activate-temp");

  await waitFor(() => fake.recoveryGateEntered, "recovery entered its gated first step");
  const recoveryPromise = nmAdapter.waitForCurrentRecovery();
  assert.ok(recoveryPromise, "recovery is running");
  assert.ok(nmAdapter.waitForCurrentAttempt(), "busy lock is still held during recovery");

  const mutationsBefore = fake.mutations().length;
  const duringRecovery = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(duringRecovery.status, 409);
  assert.deepEqual(await duringRecovery.json(), { error: "connect_busy" });
  assert.equal(fake.mutations().length, mutationsBefore, "busy retry must not mutate NetworkManager during recovery");

  fake.releaseRecoveryGate();
  const recovery = await recoveryPromise;
  assert.equal(recovery.restored, true, "Setup AP restored once the gate opens");
  await waitFor(() => nmAdapter.waitForCurrentAttempt() === null, "busy lock released after recovery");
  assert.equal(nmAdapter.waitForCurrentRecovery(), null);

  const retry = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(retry.status, 202, "a new attempt is accepted only after recovery completes");
  const retryAttempt = nmAdapter.waitForCurrentAttempt();
  assert.ok(retryAttempt, "retry attempt is held by the fake");
  await waitFor(() => fake.heldResolvers.length > 0, "held retry activation");
  fake.releaseHeld();
  await assert.rejects(retryAttempt, (e) => e.stage === "activate-temp");
  await waitFor(() => nmAdapter.waitForCurrentAttempt() === null, "lock released after retry recovery");
  assert.equal(logs.join(" ").includes(PASSWORD), false);
});

test("invalid payload is 400 before the helper; unavailable helper is 503; credentials never logged", { skip: !onLinux }, async (t) => {
  const { fake, logs, postConnect, closeUnixServer } = await setup(t);

  const invalid = await postConnect({ ssid: "HomeNet", password: "short" });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.text()).includes("short"), false);
  assert.equal(fake.mutations().length, 0, "invalid payload must not reach NetworkManager");

  await closeUnixServer();
  const unavailable = await postConnect({ ssid: "HomeNet", password: PASSWORD, security: "WPA2-PSK" });
  assert.equal(unavailable.status, 503);
  const body = await unavailable.text();
  assert.equal(JSON.parse(body).error, "helper_unavailable");
  assert.equal(body.includes(PASSWORD), false);
  assert.equal(logs.join(" ").includes(PASSWORD), false);
  assert.equal(fake.mutations().length, 0);
});
