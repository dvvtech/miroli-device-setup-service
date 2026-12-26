// Stage 2C mock integration: real HelperService + SMC + MockSetupModeAdapter
// behind a Web-shaped adapter (in-process transport, no sockets, no radio).
// Exercises: dynamic listener bind/unbind, unified SMC connect path with
// HTTP 202, preflight refusals, terminal recovery, helper-loss unbind/rebind.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import { MockSetupModeAdapter, createDeferred } from "../../helper/setup-mode/mock-adapter.js";
import { SetupModeControlService } from "../../helper/control/setup-mode-control-service.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import { encodeHelperRequest, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";
import { createProductionServer } from "../../src/server/production-main.js";
import { createSetupServer } from "../../src/server/api-server.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(10);
  }
  return false;
}

// Web-facing adapter whose operations travel the actual legacy Helper
// wire protocol (encode → HelperService.handle → parse), exactly like
// UnixSocketNetworkManagerAdapter does over the socket.
class HarnessAdapter {
  #helper;
  #smcAdapter;
  outcome = null;
  helperDown = false;

  constructor(helper, smcAdapter) {
    this.#helper = helper;
    this.#smcAdapter = smcAdapter;
  }

  async #call(operation, payload = {}) {
    if (this.helperDown) {
      throw Object.assign(new Error("helper down"), { code: "helper_unavailable" });
    }
    const requestId = randomUUID();
    const frame = await this.#helper.handle(encodeHelperRequest({ requestId, operation, payload }));
    if (!frame) throw Object.assign(new Error("helper down"), { code: "helper_unavailable" });
    return parseHelperResponse(frame, requestId);
  }

  getStatus() { return this.#call("get-status"); }
  getSetupModeStatus() { return this.#call("get-setup-mode-status"); }
  async scanWifi() { return []; }
  tryConnect(credentials) { return this.#call("try-connect", credentials); }
  // Web must NEVER gain mode mutations through this surface.
  enterSetupMode = undefined;
  exitSetupMode = undefined;
}

async function makeStack(adapterOptions = {}) {
  const smcAdapter = new MockSetupModeAdapter(adapterOptions);
  const harnessHolder = {};
  // Adapter-port getStatus for HelperService "get-status": shaped like the
  // production adapter's status, sourced from mock snapshot + tracked outcome.
  smcAdapter.getStatus = async () => {
    const s = smcAdapter.snapshot();
    return {
      available: s.available,
      wifiState: s.apActive ? "ap" : "managed",
      interface: "wlan0",
      activeConnection: null,
      ipv4Address: s.ipv4Address,
      deviceState: s.deviceState,
      connecting: s.connecting,
      connectGeneration: s.connectGeneration,
      connectOutcome: harnessHolder.outcome ?? null,
      apActive: s.apActive,
      apVerified: harnessHolder.apVerifiedOverride ?? s.apActive,
    };
  };
  const originalWait = smcAdapter.waitForConnectOutcome.bind(smcAdapter);
  smcAdapter.waitForConnectOutcome = async () => {
    const result = await originalWait();
    harnessHolder.outcome = result.outcome;
    return result;
  };
  const controller = new SetupModeController({ adapter: smcAdapter });
  const control = new SetupModeControlService({ controller });
  await control.reconcileAndNote();
  const helper = new HelperService({
    adapter: smcAdapter,
    getSetupModeStatus: () => control.getStatusSnapshot(),
    setupController: controller,
    smcConnectAcceptanceMs: 2_000,
  });
  const harness = new HarnessAdapter(helper, smcAdapter);
  // F3: simulate an AP that is active by name/id but NOT the anchored
  // profile (apVerified=false) while SMC still reports SETUP_ACTIVE.
  const setApVerifiedOverride = (value) => { harnessHolder.apVerifiedOverride = value; };
  return { smcAdapter, controller, control, helper, harness, setApVerifiedOverride };
}

function appFor(t, stack, appOptions = {}) {
  const app = createProductionServer({
    socketPath: "/unused/helper.sock",
    networkAdapter: stack.harness,
    setupControllerGate: true,
    listenerGate: true,
    radioGate: true,
    loopbackTestHost: "127.0.0.1",
    port: 0,
    dynamicPollIntervalMs: 15,
    ...appOptions,
  });
  t.after(() => app.stop());
  return app;
}

async function makeApp(t, adapterOptions = {}, appOptions = {}) {
  const stack = await makeStack(adapterOptions);
  const app = createProductionServer({
    socketPath: "/unused/helper.sock",
    networkAdapter: stack.harness,
    setupControllerGate: true,
    listenerGate: true,
    radioGate: true,
    loopbackTestHost: "127.0.0.1",
    port: 0,
    dynamicPollIntervalMs: 15,
    ...appOptions,
  });
  t.after(() => app.stop());
  return { ...stack, app };
}

async function sessionCookie(baseUrl) {
  const bootstrap = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const res = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bootstrap.token }),
  });
  assert.equal(res.status, 201);
  return res.headers.get("set-cookie").split(";", 1)[0];
}

function baseUrlOf(app) {
  const address = app.server.server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function connectPost(baseUrl, cookie, password = "synthetic-test-secret", ssid = "Example-Home") {
  return fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid, password, security: "WPA2-PSK" }),
  });
}

test("F1: recovered OldNet is not the interrupted HomeNet POST's outcome", { timeout: 10000 }, async t => {
  const ap = randomUUID(), old = randomUUID();
  const profiles = {
    "/AP": {
      connection: { id: "miroli-setup-ap", uuid: ap, type: "802-11-wireless", "interface-name": "wlan0" },
      "802-11-wireless": { mode: "ap", ssid: Buffer.from("Miroli-Setup") },
    },
    "/Old": {
      connection: { id: `miroli-permanent-${old}`, uuid: old, type: "802-11-wireless",
        "interface-name": "wlan0", autoconnect: true },
      "802-11-wireless": { mode: "infrastructure", ssid: Buffer.from("OldNet") },
      ipv4: { method: "auto" }, ipv6: { method: "auto" },
    },
  };
  let active = "/AP", change, mutations = 0;
  const entered = createDeferred(), release = createDeferred(), recovered = createDeferred();
  const mutate = () => { mutations++; throw new Error("unexpected mutation"); };
  const client = {
    watchNmRestarts(cb) { change = cb; return () => {}; },
    getDevices: async () => [{ path: "/D", interfaceName: "wlan0", deviceType: 2,
      state: 100, mode: active === "/AP" ? 3 : 2 }],
    listProfilePaths: async () => Object.keys(profiles),
    getProfileSettings: async path => profiles[path],
    getActiveConnections: async () => [{
      ...profiles[active].connection, path: "/Active", connection: active, devices: ["/D"], state: 2,
      ipv4Addresses: [{ address: active === "/AP" ? "192.168.4.1" : "192.168.0.10", prefix: 24 }],
    }],
    getAccessPointPaths: async () => ["/Home"],
    async getAccessPointProps() {
      entered.resolve();
      await release.promise;
      return { ssidBytes: Buffer.from("HomeNet"), flags: 1, wpaFlags: 0, rsnFlags: 0x100 };
    },
    addConnection2: mutate, deleteConnection: mutate, activateConnection: mutate, deactivateConnection: mutate,
  };
  const adapter = new NetworkManagerDbusAdapter({ client, enableTryConnect: true,
    enableSetupModeMutations: true, setupAp: { expectedApUuid: ap }, requireStartupReconciliation: true });
  t.after(() => adapter.close());
  const controller = new SetupModeController({ adapter });
  const control = new SetupModeControlService({ controller });
  adapter.setOnNmRecoverySettled(async result => {
    await control.reconcileAndNote();
    if (result.action === "normal") recovered.resolve(result);
  }, () => control.noteReconciliationStarted());
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();
  await control.reconcileAndNote();
  const helper = new HelperService({ adapter, setupController: controller,
    getSetupModeStatus: () => control.getStatusSnapshot(), smcConnectAcceptanceMs: 2000 });
  const harness = new HarnessAdapter(helper, adapter);
  const app = appFor(t, { harness }, { dynamicPollIntervalMs: 60000 });
  await app.start();
  assert.ok(await waitUntil(() => app.listening));
  const base = baseUrlOf(app), cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie, undefined, "HomeNet")).status, 202);
  await entered.promise;
  change({ oldOwner: ":1.41", newOwner: "" });
  active = "/Old";
  change({ oldOwner: "", newOwner: ":1.42" });
  release.resolve();
  assert.deepEqual(await adapter.waitForConnectOutcome(), { generation: 1, outcome: null });
  assert.equal((await recovered.promise).permanentActive, true);
  assert.equal(mutations, 0);
  const status = await harness.getStatus();
  assert.equal(status.activeConnection, old);
  assert.equal(status.connectGeneration, 1);
  const response = await fetch(`${base}/api/v1/status`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const web = await response.json();
  assert.equal(status.connectOutcome, null);
  assert.ok(web.state && web.state !== "CONNECTED");
  assert.equal(web.connectOutcome, undefined);
});

test("capability ON + SMC NORMAL: Web process alive, listener absent until SMC enters setup", async (t) => {
  const { app, controller } = await makeApp(t);
  const address = await app.start();
  assert.equal(address.listening, false);
  await tick(80);
  assert.equal(app.listening, false, "NORMAL never binds");
  assert.equal(app.dynamicListener.bound, false);

  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true, "binds once SETUP_ACTIVE + facts confirm");
  const cookie = await sessionCookie(baseUrlOf(app));
  const status = await (await fetch(`${baseUrlOf(app)}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(status.state, "SETUP_READY");
});

test("capability ON + listener gate closed: alive, never binds, no exit-78 path", async (t) => {
  const { app, controller } = await makeApp(t, {}, { listenerGate: false });
  const address = await app.start();
  assert.equal(address.listening, false);
  await controller.enterSetupMode();
  await tick(100);
  assert.equal(app.listening, false);
  assert.equal(app.dynamicListener.running, false, "controller poll loop not started when master gate closed");
});

test("unconfirmed AP facts never bind even when SMC says SETUP_ACTIVE", async (t) => {
  const { app, smcAdapter, controller } = await makeApp(t);
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  // AP address disappears from facts while SMC still reports SETUP_ACTIVE.
  smcAdapter.setFacts({ ipv4Address: "192.168.0.99" });
  assert.equal(await waitUntil(() => !app.listening), true, "unconfirmed facts unbind");
  smcAdapter.setFacts({ ipv4Address: "192.168.4.1" });
  assert.equal(await waitUntil(() => app.listening), true, "rebinds when facts confirm again");
});

test("unified connect path: HTTP 202 before physical outcome, SMC drives outcome to failed+AP recovery", async (t) => {
  const gate = createDeferred();
  const { app, smcAdapter, controller } = await makeApp(t, {
    connectOutcome: "failed", // confirmed AP recovery after failure
    connectOutcomeGate: gate.promise,
  });
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  const base = baseUrlOf(app);
  const cookie = await sessionCookie(base);

  const started = Date.now();
  const res = await connectPost(base, cookie);
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { accepted: true });
  assert.ok(Date.now() - started < 1_500, "202 not held for the physical outcome");

  // While the SMC connect is gated in flight: a second connect is busy,
  // and a direct SMC enter is busy too (single-flight, one path).
  const second = await connectPost(base, cookie);
  assert.equal(second.status, 409);
  await assert.rejects(controller.enterSetupMode(), { code: "operation_busy" });
  assert.equal(smcAdapter.maxConcurrentMutations, 1);

  gate.resolve();
  // Outcome arrives via get-status reconciliation: failed → SETUP_READY,
  // SMC back in SETUP_ACTIVE with AP recovered, listener stays bound.
  assert.equal(await waitUntil(async () => {
    const body = await (await fetch(`${base}/api/v1/status`, { headers: { cookie } })).json();
    return body.state === "SETUP_READY" && body.connectOutcome === "failed";
  }), true);
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
  assert.equal(app.listening, true);
});

test("connect while SMC not in SETUP_ACTIVE is refused preflight (409), no attempt accepted", async (t) => {
  const { app, smcAdapter, controller, harness } = await makeApp(t, {}, {});
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  const base = baseUrlOf(app);
  const cookie = await sessionCookie(base);

  // SMC leaves SETUP_ACTIVE out-of-band (e.g. reconciled NORMAL) while
  // facts still claim an AP: preflight must refuse, not accept blindly.
  await controller.reconcile({ ...smcAdapter.snapshot(), apActive: false });
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
  const generationBefore = smcAdapter.snapshot().connectGeneration;
  await assert.rejects(
    harness.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }),
    { code: "connect_busy" },
  );
  assert.equal(smcAdapter.snapshot().connectGeneration, generationBefore, "no generation consumed");
  assert.equal(smcAdapter.calls.beginConnect, 0);
});

test("terminal recovery_failed: SMC locks, listener unbinds, no retry", async (t) => {
  const { app, controller } = await makeApp(t, { connectOutcome: "recovery_failed" });
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  const base = baseUrlOf(app);
  const cookie = await sessionCookie(base);

  const res = await connectPost(base, cookie);
  assert.equal(res.status, 202);
  assert.equal(
    await waitUntil(() => controller.getSetupModeStatus().state === "RECOVERY_FAILED"),
    true,
  );
  assert.equal(await waitUntil(() => !app.listening), true, "listener closed on RECOVERY_FAILED");
  await assert.rejects(controller.enterSetupMode(), { code: "recovery_failed_latched" });
  await assert.rejects(fetch(`${base}/api/v1/status`, { headers: { cookie } }), "unreachable while unbound");
});

test("helper IPC loss unbinds; recovery rebinds only after a fresh confirmed poll", async (t) => {
  const { app, harness, controller } = await makeApp(t);
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);

  harness.helperDown = true;
  assert.equal(await waitUntil(() => !app.listening), true, "IPC loss unbinds fail-closed");

  harness.helperDown = false;
  assert.equal(await waitUntil(() => app.listening), true, "rebinds after helper recovery poll");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

test("Web-facing surface has no enter/exit; legacy wire status works and stays read-only", async (t) => {
  const { harness, helper } = await makeStack();
  assert.equal(typeof harness.enterSetupMode, "undefined");
  assert.equal(typeof harness.exitSetupMode, "undefined");
  assert.equal(typeof harness.getSetupModeStatus, "function");
  const status = await harness.getSetupModeStatus();
  assert.equal(status.state, "NORMAL");
  assert.equal(status.reconciled, true);
  assert.equal("password" in status, false);

  // enter/exit operations do not exist on the legacy wire at all.
  for (const operation of ["enter-setup-mode", "exit-setup-mode"]) {
    const frame = await helper.handle(Buffer.from(JSON.stringify({
      version: 2, requestId: randomUUID(), deviceEpoch: null, operation, payload: {},
    }), "utf8"));
    assert.equal(frame, null, `${operation} unknown on legacy IPC`);
  }
});

test("restarted Web does not bind from env alone; binds only after fresh SMC+facts poll", async (t) => {
  const { app, controller } = await makeApp(t);
  await controller.enterSetupMode(); // SMC already active before Web starts
  await app.start();
  assert.equal(app.listening, false, "no synchronous bind at start");
  assert.equal(await waitUntil(() => app.listening), true, "binds after first confirmed poll");
});

// --- Stage 2C-R1 additions ---------------------------------------------------

test("F3: unverified AP (same name, not anchored) unbinds despite SMC SETUP_ACTIVE; verified rebinds", async (t) => {
  const stack = await makeStack();
  const app = appFor(t, stack);
  await app.start();
  await stack.controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  stack.setApVerifiedOverride(false);
  assert.equal(await waitUntil(() => !app.listening), true, "apVerified=false must unbind");
  assert.equal(stack.controller.getSetupModeStatus().state, "SETUP_ACTIVE", "SMC unchanged — facts gate the bind");
  stack.setApVerifiedOverride(true);
  assert.equal(await waitUntil(() => app.listening), true);
});

test("F2: Web restart during a connect adopts that attempt's terminal outcome", async (t) => {
  const gate = createDeferred();
  const stack = await makeStack({ connectOutcome: "connected", connectOutcomeGate: gate.promise });
  const app1 = appFor(t, stack);
  await app1.start();
  await stack.controller.enterSetupMode();
  assert.equal(await waitUntil(() => app1.listening), true);
  const cookie1 = await sessionCookie(baseUrlOf(app1));
  assert.equal((await connectPost(baseUrlOf(app1), cookie1)).status, 202);
  await app1.stop();

  // Fresh Web process over the same Helper/SMC: boots unbound, binds via
  // poll (SMC CONNECTING + AP facts still confirm), then adopts outcome.
  // Long poll interval: once SMC reaches NORMAL the dynamic controller
  // would unbind within one poll (~15ms), racing the HTTP asserts —
  // the previous flake. With 60s the bound listener stays put while the
  // adoption assert runs; the first poll at start still binds it.
  const app2 = appFor(t, stack, { dynamicPollIntervalMs: 60_000 });
  await app2.start();
  assert.equal(await waitUntil(() => app2.listening), true);
  const cookie2 = await sessionCookie(baseUrlOf(app2));
  gate.resolve();
  // Explicit barrier: the SMC physical outcome landed (not HTTP timing).
  assert.equal(
    await waitUntil(() => stack.controller.getSetupModeStatus().state === "NORMAL", 8_000),
    true,
    "SMC reached NORMAL (connected) before HTTP adoption asserts",
  );
  assert.equal(await waitUntil(async () => {
    try {
      const body = await (await fetch(`${baseUrlOf(app2)}/api/v1/status`, { headers: { cookie: cookie2 } })).json();
      return body.state === "CONNECTED" && body.connectOutcome === "connected";
    } catch { return false; }
  }, 8_000), true);
});

test("F2: helper IPC loss during connect unbinds; outcome still adopted after recovery", async (t) => {
  const gate = createDeferred();
  const { app, harness, controller } = await makeApp(t, {
    connectOutcome: "failed",
    connectOutcomeGate: gate.promise,
  });
  await app.start();
  await controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening), true);
  const base = baseUrlOf(app);
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 202);

  harness.helperDown = true;
  assert.equal(await waitUntil(() => !app.listening), true, "IPC loss unbinds even mid-connect");
  harness.helperDown = false;
  gate.resolve();
  // SMC recovers AP (failed) → SETUP_ACTIVE: listener rebinds, and the
  // outcome watch (generation-bound) lands in SETUP_READY/failed.
  assert.equal(await waitUntil(() => app.listening), true);
  const reboundBase = baseUrlOf(app); // rebind on port 0 assigns a fresh port
  assert.equal(await waitUntil(async () => {
    try {
      const body = await (await fetch(`${reboundBase}/api/v1/status`, { headers: { cookie } })).json();
      return body.state === "SETUP_READY" && body.connectOutcome === "failed";
    } catch { return false; } // listener may flap during rebind polls
  }), true);
});

// Generation binding at the Web layer with a scripted stub adapter:
// the previous attempt's terminal outcome must never be adopted for a
// new POST, and an instantly-completed attempt must not be lost.
async function makeStubServer(t, { acceptedGeneration, statusRef, tryConnectImpl = null }) {
  const adapter = {
    tryConnectCalls: 0,
    getStatus: async () => {
      if (statusRef.down) throw Object.assign(new Error("helper down"), { code: "helper_unavailable" });
      return statusRef.current;
    },
    getSetupModeStatus: async () => {
      if (statusRef.smcMode === "throw") {
        throw Object.assign(new Error("smc ipc down"), { code: "helper_unavailable" });
      }
      if (statusRef.smcMode === "malformed") return { state: "BOGUS_STATE", reconciled: true, operation: null };
      if (statusRef.smcMode === "null") return null;
      if (statusRef.smcMode === "unreconciled") {
        return { state: "SETUP_ACTIVE", reconciled: false, operation: null, lastErrorCode: null };
      }
      return statusRef.smcStatus ?? ({
        state: "SETUP_ACTIVE", reconciled: true, operation: null, lastErrorCode: null,
      });
    },
    scanWifi: async () => [],
    tryConnect: async (credentials) => {
      adapter.tryConnectCalls += 1;
      if (tryConnectImpl) return tryConnectImpl(credentials);
      return { accepted: true, connectGeneration: acceptedGeneration };
    },
  };
  const server = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({ initialState: "SETUP_READY" }),
    listenerGate: true,
    setupMode: true,
    radioGate: true,
    loopbackTestHost: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 0,
  });
  statusRef.adapter = adapter;
  if (statusRef.absentSmc) delete adapter.getSetupModeStatus;
  await server.startListener();
  t.after(() => server.stopListener());
  const address = server.server.address();
  return `http://127.0.0.1:${address.port}`;
}

const stubStatus = (connectGeneration, connectOutcome, connecting) => ({
  available: true, connecting, connectGeneration, connectOutcome,
  apActive: true, apVerified: true, wifiState: "ap", interface: "wlan0", ipv4Address: "192.168.4.1",
});

test("F2: previous generation's terminal outcome is never adopted for a new POST", async (t) => {
  const statusRef = { current: stubStatus(1, "recovery_failed", false) };
  const base = await makeStubServer(t, { acceptedGeneration: 2, statusRef });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 202);
  const body1 = await (await fetch(`${base}/api/v1/status`, { headers: { cookie } })).json();
  assert.notEqual(body1.state, "RECOVERY", "stale gen-1 recovery_failed must be ignored for gen-2 attempt");
  assert.notEqual(body1.connectOutcome, "recovery_failed");
  statusRef.current = stubStatus(2, "connected", false);
  const body2 = await (await fetch(`${base}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(body2.state, "CONNECTED");
  assert.equal(body2.connectOutcome, "connected");
});

// --- Stage 2C-R3 (F5): unknown-acceptance adoption guard -------------------

const unknownTryConnect = async () => {
  throw Object.assign(new Error("acceptance unknown"), { code: "connect_outcome_unknown" });
};

async function statusBody(base, cookie) {
  return (await fetch(`${base}/api/v1/status`, { headers: { cookie } })).json();
}

test("F5: unknown acceptance never adopts the pre-attempt generation (old connected); later gen5 adopts", async (t) => {
  const statusRef = { current: stubStatus(4, "connected", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  const res = await connectPost(base, cookie);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "connect_outcome_unknown");

  for (let i = 0; i < 2; i += 1) {
    const body = await statusBody(base, cookie);
    assert.equal(body.state, "RECOVERY");
    assert.equal(body.connectOutcome, undefined, "gen-4 connected must not be adopted for the unknown attempt");
  }
  statusRef.current = stubStatus(5, "connected", false);
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "CONNECTED");
  assert.equal(adopted.connectOutcome, "connected");
});

test("F5: unknown acceptance does not adopt old failed; later gen5 failed lands retryable", async (t) => {
  const statusRef = { current: stubStatus(4, "failed", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined);
  statusRef.current = stubStatus(5, "failed", false);
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "SETUP_READY");
  assert.equal(adopted.connectOutcome, "failed");
});

test("F5: unknown acceptance does not adopt old recovery_failed latch; later gen5 failed adopts", async (t) => {
  const statusRef = { current: stubStatus(4, "recovery_failed", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined, "old recovery_failed must not become this attempt's latch");
  statusRef.current = stubStatus(5, "failed", false);
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "SETUP_READY");
  assert.equal(adopted.connectOutcome, "failed");
});

test("F5: helper unavailable during uncertainty declares no outcome and blocks repeat POST (busy)", async (t) => {
  const statusRef = { current: stubStatus(4, "connected", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  const callsBefore = statusRef.adapter.tryConnectCalls;

  statusRef.down = true;
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined, "no false outcome while helper is down");
  const repeat = await connectPost(base, cookie);
  assert.equal(repeat.status, 409, "repeat connect blocked while outcome unresolved + helper down");
  assert.equal(statusRef.adapter.tryConnectCalls, callsBefore, "tryConnect not invoked");
});

test("F5: repeat POST while helper reports the unknown attempt connecting is busy", async (t) => {
  const statusRef = { current: stubStatus(4, "failed", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  const callsBefore = statusRef.adapter.tryConnectCalls;

  statusRef.current = stubStatus(5, null, true); // physical attempt running
  assert.equal((await statusBody(base, cookie)).connectOutcome, undefined);
  const repeat = await connectPost(base, cookie);
  assert.equal(repeat.status, 409);
  assert.equal(statusRef.adapter.tryConnectCalls, callsBefore);

  statusRef.current = stubStatus(5, "connected", false);
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "CONNECTED");
});

test("F5: safely cancelled intent (operation_timeout) also blocks adopting the pre-attempt outcome", async (t) => {
  const statusRef = { current: stubStatus(4, "connected", false) };
  const base = await makeStubServer(t, {
    statusRef,
    tryConnectImpl: async () => { throw Object.assign(new Error("cancelled"), { code: "operation_timeout" }); },
  });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined);
  statusRef.current = stubStatus(5, "failed", false);
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "SETUP_READY");
  assert.equal(adopted.connectOutcome, "failed");
});

test("F5: fresh Web without local history still adopts a confirmed terminal outcome (restart adoption preserved)", async (t) => {
  const statusRef = { current: stubStatus(3, "connected", false) };
  const base = await makeStubServer(t, { statusRef });
  const cookie = await sessionCookie(base);
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "CONNECTED");
  assert.equal(body.connectOutcome, "connected");
});

test("F5: NORMAL transition unbinds with the default poll interval", async (t) => {
  const stack = await makeStack();
  const app = appFor(t, stack, { dynamicPollIntervalMs: undefined }); // controller default (1s)
  await app.start();
  await stack.controller.enterSetupMode();
  assert.equal(await waitUntil(() => app.listening, 6_000), true);
  await stack.controller.exitSetupMode();
  assert.equal(stack.controller.getSetupModeStatus().state, "NORMAL");
  assert.equal(await waitUntil(() => !app.listening, 6_000), true, "unbinds after NORMAL within normal polling");
});

// --- Stage 2C-R4 (F6/F7): strict uncertainty resolution ---------------------

const smcConnecting = {
  state: "CONNECTING", reconciled: true, operation: { id: 7, type: "connect" }, lastErrorCode: null,
};
const smcIdle = {
  state: "SETUP_ACTIVE", reconciled: true, operation: null, lastErrorCode: null,
};

test("F6: SMC operation still active blocks adoption and retry even though generation has not advanced", async (t) => {
  // beginConnect was invoked in the Helper (hence unknown), but the
  // adapter generation has NOT advanced yet and connecting=false.
  const statusRef = { current: stubStatus(4, "connected", false), smcStatus: smcConnecting };
  let mode = "unknown";
  const base = await makeStubServer(t, {
    statusRef,
    tryConnectImpl: async () => {
      if (mode === "unknown") throw Object.assign(new Error("acceptance unknown"), { code: "connect_outcome_unknown" });
      return { accepted: true, connectGeneration: 5 };
    },
  });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);

  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined, "old gen-4 outcome not adopted while SMC operation active");

  const callsBefore = statusRef.adapter.tryConnectCalls;
  const retry = await connectPost(base, cookie);
  assert.equal(retry.status, 409, "retry blocked while SMC operation may still begin physically");
  assert.equal(statusRef.adapter.tryConnectCalls, callsBefore);

  // SMC operation settles WITHOUT ever beginning (generation still 4):
  // uncertainty clears only now, on SMC-idle + generation evidence.
  statusRef.smcStatus = smcIdle;
  mode = "ok";
  const ok = await connectPost(base, cookie);
  assert.equal(ok.status, 202, "retry allowed after proven never-began resolution");
});

test("F6: active SMC operation blocks adoption even when a newer generation terminal is visible", async (t) => {
  const statusRef = { current: stubStatus(4, "failed", false), smcStatus: smcIdle };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);

  statusRef.current = stubStatus(5, "connected", false);
  statusRef.smcStatus = smcConnecting;
  let body = await statusBody(base, cookie);
  assert.equal(body.connectOutcome, undefined, "no adoption while SMC operation still active");
  assert.equal((await connectPost(base, cookie)).status, 409);

  statusRef.smcStatus = smcIdle;
  body = await statusBody(base, cookie);
  assert.equal(body.state, "CONNECTED");
  assert.equal(body.connectOutcome, "connected");
});

test("F7: baseline=null + observed connecting is NOT adoption proof; restart adoption still works", async (t) => {
  const statusRef = { current: stubStatus(4, "connected", false), smcStatus: smcIdle };
  let failFirstRead = true;
  const base = await makeStubServer(t, {
    statusRef,
    tryConnectImpl: async () => {
      if (failFirstRead) { /* baseline read already failed by getStatus hook below */ }
      throw Object.assign(new Error("acceptance unknown"), { code: "connect_outcome_unknown" });
    },
  });
  // Make the pre-POST baseline read fail exactly once: wrap adapter getStatus.
  const adapter = statusRef.adapter;
  const originalGetStatus = adapter.getStatus.bind(adapter);
  let baselineReadFailed = false;
  adapter.getStatus = async () => {
    if (!baselineReadFailed) { baselineReadFailed = true; throw Object.assign(new Error("down"), { code: "helper_unavailable" }); }
    return originalGetStatus();
  };
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);

  // Observe connecting, then a settled old-generation success: still no adoption.
  statusRef.current = stubStatus(4, null, true);
  statusRef.smcStatus = smcConnecting;
  assert.equal((await statusBody(base, cookie)).connectOutcome, undefined);
  statusRef.current = stubStatus(4, "connected", false);
  statusRef.smcStatus = smcIdle;
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "RECOVERY");
  assert.equal(body.connectOutcome, undefined, "sawConnecting without generation proof must not adopt");
  assert.equal((await connectPost(base, cookie)).status, 409, "still blocked fail-closed in-process");

  // Fresh Web (no local history): restart adoption works as before.
  const restarted = { current: stubStatus(4, "connected", false), smcStatus: smcIdle };
  const base2 = await makeStubServer(t, { statusRef: restarted });
  const cookie2 = await sessionCookie(base2);
  const adopted = await statusBody(base2, cookie2);
  assert.equal(adopted.state, "CONNECTED");
  assert.equal(adopted.connectOutcome, "connected");
});

// --- Stage 2C-R5 (F8): fail-closed SMC evidence for adoption ----------------

test("F8: SMC IPC error blocks adoption of a proven-new generation until SMC is reachable idle", async (t) => {
  const statusRef = { current: stubStatus(4, "failed", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);

  statusRef.current = stubStatus(5, "connected", false);
  statusRef.smcMode = "throw";
  let body = await statusBody(base, cookie);
  assert.equal(body.connectOutcome, undefined, "SMC IPC error must block adoption (fail-closed)");
  assert.equal(body.state, "RECOVERY");
  assert.equal((await connectPost(base, cookie)).status, 409, "retry also blocked while SMC evidence unavailable");

  delete statusRef.smcMode; // SMC reachable + idle again
  body = await statusBody(base, cookie);
  assert.equal(body.state, "CONNECTED");
  assert.equal(body.connectOutcome, "connected");
});

test("F8: unreconciled or malformed SMC status blocks adoption", async (t) => {
  const statusRef = { current: stubStatus(4, "failed", false) };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);
  statusRef.current = stubStatus(5, "connected", false);

  for (const mode of ["unreconciled", "malformed", "null"]) {
    statusRef.smcMode = mode;
    const body = await statusBody(base, cookie);
    assert.equal(body.connectOutcome, undefined, `SMC mode ${mode} must block adoption`);
    assert.equal(body.state, "RECOVERY");
  }
  delete statusRef.smcMode;
  const adopted = await statusBody(base, cookie);
  assert.equal(adopted.state, "CONNECTED");
  assert.equal(adopted.connectOutcome, "connected");
});

test("F8: legacy adapter without SMC API adopts on generation proof alone (no false block)", async (t) => {
  const statusRef = { current: stubStatus(4, "connected", false), absentSmc: true };
  const base = await makeStubServer(t, { statusRef, tryConnectImpl: unknownTryConnect });
  assert.equal(typeof statusRef.adapter.getSetupModeStatus, "undefined");
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 503);

  // Old generation still not adopted (baseline floor applies)…
  let body = await statusBody(base, cookie);
  assert.equal(body.connectOutcome, undefined);
  // …but a proven-new generation adopts without any SMC evidence to consult.
  statusRef.current = stubStatus(5, "failed", false);
  body = await statusBody(base, cookie);
  assert.equal(body.state, "SETUP_READY");
  assert.equal(body.connectOutcome, "failed");
});

test("F8: fresh legacy Web adoption without uncertainty is unchanged", async (t) => {
  const statusRef = { current: stubStatus(3, "connected", false), absentSmc: true };
  const base = await makeStubServer(t, { statusRef });
  const cookie = await sessionCookie(base);
  const body = await statusBody(base, cookie);
  assert.equal(body.state, "CONNECTED");
  assert.equal(body.connectOutcome, "connected");
});

test("F2: attempt completing before the HTTP response is not lost", async (t) => {
  const statusRef = { current: stubStatus(7, "connected", false) };
  const base = await makeStubServer(t, { acceptedGeneration: 7, statusRef });
  const cookie = await sessionCookie(base);
  assert.equal((await connectPost(base, cookie)).status, 202);
  const body = await (await fetch(`${base}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(body.state, "CONNECTED");
  assert.equal(body.connectOutcome, "connected");
});
