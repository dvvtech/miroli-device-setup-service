import test from "node:test";
import assert from "node:assert/strict";
import { createSetupServer } from "../../src/server/api-server.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";

async function createRunningServer({ listenerGate = true, setupMode = true, radioGate = false, adapter = new MockNetworkManagerAdapter(), logger = null } = {}) {
  const instance = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({ initialState: setupMode ? "SETUP_READY" : "NORMAL" }),
    listenerGate,
    setupMode,
    radioGate,
    host: "192.168.4.1",
    loopbackTestHost: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 0,
    logger,
  });
  const address = await instance.startListener({ bindPort: 0 });
  return { instance, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function authenticate(baseUrl) {
  const bootstrapResponse = await fetch(`${baseUrl}/api/v1/bootstrap`);
  const bootstrap = await bootstrapResponse.json();
  const sessionResponse = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: bootstrap.token }),
  });
  const cookie = sessionResponse.headers.get("set-cookie").split(";", 1)[0];
  return { token: bootstrap.token, cookie, sessionResponse };
}

test("listener stays closed without explicit gate and setup mode", async () => {
  const instance = createSetupServer({
    adapter: new MockNetworkManagerAdapter(),
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine(),
  });
  await assert.rejects(instance.startListener(), { code: "listener_gate_closed" });
  assert.equal(instance.listening, false);
});

test("API bootstraps a one-use session and returns no-store local data", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());

  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/u);

  const { token, cookie, sessionResponse } = await authenticate(baseUrl);
  assert.equal(sessionResponse.status, 201);
  assert.equal((await sessionResponse.text()).includes(token), false);
  assert.match(sessionResponse.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/u);

  const statusResponse = await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } });
  assert.equal(statusResponse.status, 200);
  assert.equal((await statusResponse.json()).state, "SETUP_READY");
  assert.equal(statusResponse.headers.get("cache-control"), "no-store");
  assert.equal(statusResponse.headers.get("access-control-allow-origin"), null);

  const replay = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(replay.status, 401);
});

test("API reads mock networks and rejects cross-origin requests", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const networksResponse = await fetch(`${baseUrl}/api/v1/wifi/networks`, { headers: { cookie } });
  const { networks } = await networksResponse.json();
  assert.equal(networks.length, 3);
  assert.equal(networks[0].ssid, "Example-Home");

  const crossOrigin = await fetch(`${baseUrl}/api/v1/status`, {
    headers: { cookie, origin: "http://attacker.invalid" },
  });
  assert.equal(crossOrigin.status, 403);
});

test("connect stays behind the disabled radio gate and leaks no test password", async (t) => {
  const logs = [];
  const { instance, baseUrl } = await createRunningServer({ logger: { debug: (...items) => logs.push(items.join(" ")) } });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const password = "synthetic-test-secret";

  const response = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password }),
  });
  assert.equal(response.status, 423);
  const body = await response.text();
  assert.match(body, /radio_mutations_disabled/u);
  assert.equal(body.includes(password), false);
  assert.equal(logs.join(" ").includes(password), false);
});

test("listener stops when setup mode is disabled", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());
  instance.setSetupMode(false);
  await assert.rejects(fetch(`${baseUrl}/`));
});
