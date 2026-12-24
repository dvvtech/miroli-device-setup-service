import test from "node:test";
import assert from "node:assert/strict";
import { createSetupServer } from "../../src/server/api-server.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { NetworkManagerAdapter } from "../../src/network/network-manager-adapter.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";
import { SetupServerConfigurationError } from "../../src/server/api-server.js";
import { RequestRateLimiter } from "../../src/server/request-rate-limiter.js";

async function createRunningServer({ listenerGate = true, setupMode = true, initialState, radioGate = false, allowMockConnectForTests = false, adapter = new MockNetworkManagerAdapter(), logger = null, rateLimiter = undefined } = {}) {
  const stateMachine = new SetupStateMachine({ initialState: initialState ?? (setupMode ? "SETUP_READY" : "NORMAL") });
  const instance = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine,
    listenerGate,
    setupMode,
    radioGate,
    allowMockConnectForTests,
    ...(rateLimiter ? { rateLimiter } : {}),
    host: "192.168.4.1",
    loopbackTestHost: "127.0.0.1",
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 0,
    logger,
  });
  const address = await instance.startListener({ bindPort: 0 });
  return { instance, stateMachine, baseUrl: `http://127.0.0.1:${address.port}` };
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

function postConnect(baseUrl, cookie, body) {
  return fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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

test("mock connect permission rejects non-mock adapters", () => {
  assert.throws(() => createSetupServer({
    adapter: new NetworkManagerAdapter(),
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine(),
    allowMockConnectForTests: true,
  }), (error) => error instanceof SetupServerConfigurationError && error.code === "invalid_server_configuration");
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

test("repeated bootstrap GET rotates the token; retry after a lost session response requires a new token", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());

  const first = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const second = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  assert.notEqual(first.token, second.token);
  const stalePost = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: first.token }),
  });
  assert.equal(stalePost.status, 401);

  const firstSessionPost = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: second.token }),
  });
  assert.equal(firstSessionPost.status, 201);
  const repeatedPost = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: second.token }),
  });
  assert.equal(repeatedPost.status, 401);

  const retryToken = await (await fetch(`${baseUrl}/api/v1/bootstrap`)).json();
  const retrySession = await fetch(`${baseUrl}/api/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: retryToken.token }),
  });
  assert.equal(retrySession.status, 201);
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

  const response = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password, security: "WPA2-PSK" });
  assert.equal(response.status, 423);
  const body = await response.text();
  assert.match(body, /radio_mutations_disabled/u);
  assert.equal(body.includes(password), false);
  assert.equal(logs.join(" ").includes(password), false);
});

test("POST connect returns 202 Accepted immediately without an operation id", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success", connectDelayMs: 60 });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const password = "synthetic-test-secret";

  const response = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password, security: "WPA2-PSK" });
  assert.equal(response.status, 202);
  const bodyText = await response.text();
  assert.deepEqual(JSON.parse(bodyText), { accepted: true });
  assert.equal(bodyText.includes(password), false);
  assert.equal(stateMachine.state, "CONNECTING");
  assert.equal(adapter.tryConnectCount, 1);

  const outcome = await adapter.waitForCurrentAttempt();
  assert.equal(outcome.outcome, "connected");
  assert.equal(adapter.waitForCurrentAttempt(), null, "mutex released after completion");
});

test("second connect while one runs returns 409 and starts no extra attempt", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success", connectDelayMs: 80 });
  const { instance, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const first = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  const second = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: "connect_busy" });
  assert.equal(adapter.tryConnectCount, 1, "busy attempt must not reach the adapter again");

  await adapter.waitForCurrentAttempt();
  const third = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(third.status, 202, "a new attempt is possible after the previous one settles");
  assert.equal(adapter.tryConnectCount, 2);
  await adapter.waitForCurrentAttempt();
});

test("invalid credentials return 400 and never reach the adapter", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  const rateLimiter = new RequestRateLimiter({
    limits: {
      bootstrap: { count: 60, windowMs: 60_000 },
      session: { count: 60, windowMs: 60_000 },
      scan: { count: 60, windowMs: 60_000 },
      connect: { count: 60, windowMs: 60_000 },
      operation: { count: 60, windowMs: 60_000 },
      rollback: { count: 60, windowMs: 60_000 },
    },
  });
  const { instance, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true, rateLimiter });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  for (const body of [
    { ssid: "Example-Home", password: "short" },
    { ssid: "", password: "synthetic-test-secret" },
    { ssid: "Example-Home" },
    { password: "synthetic-test-secret" },
    { ssid: "Example-Home", password: "synthetic-test-secret", extra: true },
  ]) {
    const response = await postConnect(baseUrl, cookie, body);
    assert.equal(response.status, 400, JSON.stringify(Object.keys(body)));
    assert.equal((await response.text()).includes("synthetic-test-secret"), false);
  }
  assert.equal(adapter.tryConnectCount, 0);
});

test("unavailable helper returns 503 without leaking credentials", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  adapter.tryConnect = () => {
    throw Object.assign(new Error("Helper is unavailable"), { code: "helper_unavailable" });
  };
  const { instance, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const password = "synthetic-test-secret";

  const response = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password, security: "WPA2-PSK" });
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.equal(JSON.parse(body).error, "helper_unavailable");
  assert.equal(body.includes(password), false);
});

test("NetworkManager unavailability at acceptance returns 503", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "network-manager-unavailable" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const response = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "network_manager_unavailable");
  assert.equal(stateMachine.state, "RECOVERY");
});

test("there is no operation polling or rollback endpoint", async (t) => {
  const { instance, baseUrl } = await createRunningServer({ allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const status = await fetch(`${baseUrl}/api/v1/operations/some-operation`, { headers: { cookie } });
  assert.equal(status.status, 404);
  const rollback = await fetch(`${baseUrl}/api/v1/operations/some-operation/rollback`, {
    method: "POST",
    headers: { cookie },
  });
  assert.equal(rollback.status, 404);
});

test("listener stops when setup mode is disabled", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());
  instance.setSetupMode(false);
  await assert.rejects(fetch(`${baseUrl}/`));
});
