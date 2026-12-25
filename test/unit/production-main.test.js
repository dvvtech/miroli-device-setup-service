import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  createProductionServer,
  parseProductionConfig,
  runProductionMain,
  startWithDeferredBind,
  LISTENER_GATE_EXIT_CODE,
} from "../../src/server/production-main.js";
import { UnixSocketNetworkManagerAdapter } from "../../src/network/unix-socket-network-manager-adapter.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { UnixSocketClient } from "../../src/helper-client/unix-socket-client.js";

const SOCKET = "/run/miroli/helper.sock";

test("production config defaults fail closed: AP host, port 80, all gates off", () => {
  const config = parseProductionConfig({ MIROLI_HELPER_SOCKET: SOCKET });
  assert.equal(config.host, "192.168.4.1");
  assert.equal(config.port, 80);
  assert.equal(config.listenerGate, false);
  assert.equal(config.setupMode, false);
  assert.equal(config.radioGate, false);
});

test("production config requires the helper socket and rejects wildcard/loopback hosts and bad ports", () => {
  assert.throws(() => parseProductionConfig({}), { code: "invalid_production_config" });
  for (const host of ["0.0.0.0", "::", "[::]", "localhost", "127.0.0.1", "127.5.0.9"]) {
    assert.throws(
      () => parseProductionConfig({ MIROLI_HELPER_SOCKET: SOCKET, MIROLI_HTTP_HOST: host }),
      { code: "invalid_production_config" },
      host,
    );
  }
  for (const port of ["0", "-1", "65536", "abc", "80.5"]) {
    assert.throws(
      () => parseProductionConfig({ MIROLI_HELPER_SOCKET: SOCKET, MIROLI_HTTP_PORT: port }),
      { code: "invalid_production_config" },
      port,
    );
  }
  assert.equal(parseProductionConfig({ MIROLI_HELPER_SOCKET: SOCKET, MIROLI_HTTP_PORT: "8080" }).port, 8080);
  // gates are opt-in via exactly "1"
  const gates = parseProductionConfig({
    MIROLI_HELPER_SOCKET: SOCKET, MIROLI_LISTENER_GATE: "1", MIROLI_SETUP_MODE: "true", MIROLI_RADIO_GATE: "yes",
  });
  assert.deepEqual([gates.listenerGate, gates.setupMode, gates.radioGate], [true, false, false]);
});

// --- D10 deferred bind -------------------------------------------------------

function bindError(code) {
  return Object.assign(new Error(code), { code });
}

test("D10 deferred bind: missing AP address is retried with capped backoff until the bind succeeds", async () => {
  const sleeps = [];
  let attempts = 0;
  const address = await startWithDeferredBind(async () => {
    attempts += 1;
    if (attempts <= 4) throw bindError("EADDRNOTAVAIL");
    return { address: "192.168.4.1", port: 80 };
  }, {
    initialDelayMs: 10, maxDelayMs: 25,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(address, { address: "192.168.4.1", port: 80 });
  assert.equal(attempts, 5);
  assert.deepEqual(sleeps, [10, 20, 25, 25], "delays double and stay capped");
});

test("D10 deferred bind: foreign bind errors and gate closure are never deferred or masked", async () => {
  for (const code of ["EADDRINUSE", "EACCES", "listener_gate_closed"]) {
    const sleeps = [];
    let attempts = 0;
    await assert.rejects(startWithDeferredBind(async () => {
      attempts += 1;
      throw bindError(code);
    }, { sleep: async (ms) => { sleeps.push(ms); } }), { code });
    assert.equal(attempts, 1, `${code}: exactly one attempt`);
    assert.deepEqual(sleeps, [], `${code}: no wait`);
  }
});

test("D10 deferred bind: abort during the wait rejects promptly and attempts nothing further", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pending = startWithDeferredBind(async () => {
    attempts += 1;
    throw bindError("EADDRNOTAVAIL");
  }, {
    initialDelayMs: 10, maxDelayMs: 10,
    sleep: () => new Promise(() => {}), // never settles on its own
    signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: "startup_aborted" });
  assert.equal(attempts, 1, "no bind retry after abort");
});

test("D10 production server: stop() aborts a pending bind wait instead of hanging", async () => {
  const app = createProductionServer({
    socketPath: SOCKET,
    host: "192.168.4.1",
    port: 0,
    listenerGate: true,
    setupMode: true,
    bindWait: { initialDelayMs: 10, maxDelayMs: 10 },
  });
  const started = app.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await app.stop();
  await assert.rejects(started, { code: "startup_aborted" });
  assert.equal(app.listening, false);
});

test("D10 production server: an occupied bind port propagates EADDRINUSE immediately", async (t) => {
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const { port } = blocker.address();
  const app = createProductionServer({
    socketPath: SOCKET,
    host: "192.168.4.1",
    port,
    listenerGate: true,
    setupMode: true,
    loopbackTestHost: "127.0.0.1",
    bindWait: { initialDelayMs: 10, maxDelayMs: 10 },
  });
  t.after(() => app.stop());
  await assert.rejects(app.start(), { code: "EADDRINUSE" });
  assert.equal(app.listening, false);
});

test("D10 production main: any closed gate exits 78 (listener_gate_closed), never a restart loop", async () => {
  for (const env of [
    { MIROLI_HELPER_SOCKET: SOCKET },
    { MIROLI_HELPER_SOCKET: SOCKET, MIROLI_LISTENER_GATE: "1" },
    { MIROLI_HELPER_SOCKET: SOCKET, MIROLI_SETUP_MODE: "1" },
  ]) {
    const exits = [];
    const logs = [];
    const result = await runProductionMain({
      env,
      log: (line) => logs.push(line),
      onSignal: () => {},
      exit: (code) => exits.push(code),
    });
    assert.equal(result, null);
    assert.deepEqual(exits, [LISTENER_GATE_EXIT_CODE]);
    assert.equal(LISTENER_GATE_EXIT_CODE, 78);
    assert.match(logs.join("\n"), /listener_gate_closed/u);
  }
});

// --- Stage 4K-F (F5): deferred-bind scenarios not covered above -------------

test("4K-F deferred bind: production server waits out a missing bind address, then listens once it appears", async (t) => {
  const app = createProductionServer({
    socketPath: SOCKET,
    host: "192.168.4.1",
    port: 0,
    listenerGate: true,
    setupMode: true,
    loopbackTestHost: "127.0.0.1",
    bindWait: { initialDelayMs: 5, maxDelayMs: 10 },
  });
  t.after(() => app.stop());
  // Simulate the AP address appearing later: the first binds fail exactly
  // as a bind to a not-yet-assigned 192.168.4.1 would, then the real
  // (loopback test) listener is allowed through.
  const realStartListener = app.server.startListener;
  let attempts = 0;
  app.server.startListener = async (...args) => {
    attempts += 1;
    if (attempts <= 3) throw bindError("EADDRNOTAVAIL");
    return realStartListener(...args);
  };
  const address = await app.start();
  assert.equal(attempts, 4, "bind retried until the address appeared");
  assert.equal(address.address, "127.0.0.1");
  assert.equal(app.listening, true);
  await app.stop();
  assert.equal(app.listening, false);
});

test("4K-F deferred bind: a bind error unrelated to a missing address propagates immediately from the production server", async (t) => {
  const app = createProductionServer({
    socketPath: SOCKET,
    host: "192.168.4.1",
    port: 0,
    listenerGate: true,
    setupMode: true,
    loopbackTestHost: "127.0.0.1",
    bindWait: { initialDelayMs: 5, maxDelayMs: 10 },
  });
  t.after(() => app.stop());
  let attempts = 0;
  app.server.startListener = async () => {
    attempts += 1;
    throw bindError("EACCES");
  };
  await assert.rejects(app.start(), { code: "EACCES" });
  assert.equal(attempts, 1, "no deferred retry for non-address bind errors");
  assert.equal(app.listening, false);
});

test("4K-F deferred bind: SIGTERM and SIGINT end a pending bind wait instead of hanging", async (t) => {
  // Reserve then release a port so the production config gets a valid one;
  // binding itself targets 192.168.4.1, which is absent in test/CI, so
  // start() stays in the deferred-bind wait until the signal aborts it.
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  t.after(() => probe.close());

  for (const signal of ["SIGTERM", "SIGINT"]) {
    const handlers = {};
    const exits = [];
    const running = runProductionMain({
      env: {
        MIROLI_HELPER_SOCKET: SOCKET,
        MIROLI_HTTP_HOST: "192.168.4.1",
        MIROLI_HTTP_PORT: String(port),
        MIROLI_LISTENER_GATE: "1",
        MIROLI_SETUP_MODE: "1",
      },
      log: () => {},
      onSignal: (name, handler) => { handlers[name] = handler; },
      exit: (code) => exits.push(code),
    });
    assert.equal(typeof handlers[signal], "function", `${signal} handler registered before start`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    handlers[signal]();
    const settled = await Promise.race([
      running.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000)),
    ]);
    assert.equal(settled, "settled", `${signal} terminated the pending bind wait`);
    assert.equal(await running, null, `${signal}: shutdown-aborted startup reports no app`);
    assert.deepEqual(exits, [0], `${signal}: clean shutdown exit`);
  }
});

test("production server always uses the Unix socket helper adapter, never mock or direct D-Bus", () => {
  const app = createProductionServer({ socketPath: SOCKET });
  assert.ok(app.adapter instanceof UnixSocketNetworkManagerAdapter);
  assert.equal(app.adapter instanceof MockNetworkManagerAdapter, false);
  assert.ok(app.adapter.helperClient.transport instanceof UnixSocketClient);
  assert.equal(app.adapter.helperClient.transport.path, SOCKET);
  assert.throws(() => createProductionServer({}), { code: "invalid_production_config" });
  assert.throws(() => createProductionServer({ socketPath: SOCKET, host: "0.0.0.0" }), { code: "invalid_production_config" });
});

test("listener cannot start while listener gate or setup mode is off", async () => {
  for (const options of [
    {},
    { listenerGate: true },
    { setupMode: true },
    { listenerGate: false, setupMode: false },
  ]) {
    const app = createProductionServer({ socketPath: SOCKET, ...options });
    await assert.rejects(app.start(), { code: "listener_gate_closed" });
    assert.equal(app.listening, false);
    await app.stop();
  }
});

test("production routes serve on loopback test binding, radio gate stays closed, no password leaks, shutdown frees the listener", async (t) => {
  const logs = [];
  const app = createProductionServer({
    socketPath: SOCKET,
    host: "192.168.4.1",
    port: 0,
    listenerGate: true,
    setupMode: true,
    radioGate: false,
    loopbackTestHost: "127.0.0.1",
    logger: { debug: (...items) => logs.push(items.join(" ")) },
  });
  t.after(() => app.stop());
  const address = await app.start();
  assert.equal(address.address, "127.0.0.1", "test binding is loopback only, never 0.0.0.0");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // session bootstrap flow (existing routes + rate limiter)
  const bootstrap = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const sessionResponse = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bootstrap.token }),
  });
  assert.equal(sessionResponse.status, 201);
  const cookie = sessionResponse.headers.get("set-cookie").split(";", 1)[0];

  const status = await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get("access-control-allow-origin"), null, "no CORS on the single origin");

  // radio gate off: connect is refused before the helper adapter is touched
  const password = "synthetic-production-secret";
  const connect = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password, security: "WPA2-PSK" }),
  });
  assert.equal(connect.status, 423);
  const connectBody = await connect.text();
  assert.match(connectBody, /radio_mutations_disabled/u);
  assert.equal(connectBody.includes(password), false);
  assert.equal(logs.join(" ").includes(password), false);

  // cross-origin requests are rejected (no credential/origin widening)
  const crossOrigin = await fetch(`${baseUrl}/api/v1/status`, {
    headers: { cookie, origin: "http://attacker.invalid" },
  });
  assert.equal(crossOrigin.status, 403);

  await app.stop();
  assert.equal(app.listening, false);
  await app.stop(); // idempotent
  await assert.rejects(fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } }));
});
