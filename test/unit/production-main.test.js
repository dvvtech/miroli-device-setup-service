import test from "node:test";
import assert from "node:assert/strict";
import {
  createProductionServer,
  parseProductionConfig,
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
