import test from "node:test";
import assert from "node:assert/strict";
import { createSetupServer } from "../../src/server/api-server.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { NetworkManagerAdapter } from "../../src/network/network-manager-adapter.js";
import { SetupSessionManager } from "../../src/setup/session-manager.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";
import { SetupServerConfigurationError } from "../../src/server/api-server.js";

async function createRunningServer({ listenerGate = true, setupMode = true, initialState, radioGate = false, allowMockConnectForTests = false, allowMockRollbackForTests = false, operationTrackerOptions = {}, adapter = new MockNetworkManagerAdapter(), logger = null } = {}) {
  const stateMachine = new SetupStateMachine({ initialState: initialState ?? (setupMode ? "SETUP_READY" : "NORMAL") });
  const instance = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine,
    listenerGate,
    setupMode,
    radioGate,
    allowMockConnectForTests,
    allowMockRollbackForTests,
    operationTrackerOptions,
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

test("listener stays closed without explicit gate and setup mode", async () => {
  const instance = createSetupServer({
    adapter: new MockNetworkManagerAdapter(),
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine(),
  });
  await assert.rejects(instance.startListener(), { code: "listener_gate_closed" });
  assert.equal(instance.listening, false);
});

test("mock rollback permission rejects non-mock adapters", () => {
  assert.throws(() => createSetupServer({
    adapter: new NetworkManagerAdapter(),
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine(),
    allowMockRollbackForTests: true,
  }), (error) => {
    assert.ok(error instanceof SetupServerConfigurationError);
    assert.equal(error.code, "invalid_server_configuration");
    return true;
  });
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
  // Simulate that the client lost the POST response and its session cookie.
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

test("POST connect starts tracking independently and completes successfully with IPv4", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({
    adapter,
    allowMockConnectForTests: true,
    operationTrackerOptions: { pollIntervalMs: 5, timeoutMs: 500, maxPolls: 20 },
  });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const response = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password: "synthetic-test-secret" }),
  });
  assert.equal(response.status, 202);
  assert.equal(stateMachine.state, "CONNECTING");
  const { operationId } = await response.json();

  await adapter.completeOperation(operationId);
  await adapter.completeOperation(operationId);
  const result = await instance.waitForOperationTracking(operationId);
  assert.equal(result.state, "connected");
  assert.match(result.ipv4Address, /^192\.0\.2\./u);
  assert.equal(stateMachine.state, "CONNECTED");

  const readsAfterCompletion = adapter.operationStatusReadCount;
  const repeatedNotification = await instance.processOperationCompletion(operationId);
  assert.equal(repeatedNotification.alreadyProcessed, true);
  assert.equal(adapter.operationStatusReadCount, readsAfterCompletion);
  assert.equal(stateMachine.state, "CONNECTED");
});

test("mock connection failures and missing IPv4 enter RECOVERY", async (t) => {
  for (const [scenario, expectedError] of [
    ["wrong-password", "wrong_password"],
    ["network-unavailable", "network_not_found"],
    ["ipv4-missing", "ipv4_not_obtained"],
  ]) {
    const adapter = new MockNetworkManagerAdapter({ scenario });
    const { instance, stateMachine, baseUrl } = await createRunningServer({
      adapter,
      allowMockConnectForTests: true,
      operationTrackerOptions: { pollIntervalMs: 5, timeoutMs: 500, maxPolls: 20 },
    });
    const { cookie } = await authenticate(baseUrl);
    const response = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ ssid: "Example-Home", password: "synthetic-test-secret" }),
    });
    assert.equal(response.status, 202, scenario);
    const { operationId } = await response.json();
    await adapter.completeOperation(operationId);
    const result = await instance.waitForOperationTracking(operationId);
    assert.equal(result.error, expectedError, scenario);
    assert.equal(stateMachine.state, "RECOVERY", scenario);
    assert.equal(adapter.rollbackCount, 0, scenario);
    await instance.stopListener();
  }
});

test("GET operation status does not run the completion handler", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({
    adapter,
    allowMockConnectForTests: true,
    operationTrackerOptions: { pollIntervalMs: 25, timeoutMs: 500, maxPolls: 20 },
  });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const connect = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password: "synthetic-test-secret" }),
  });
  const { operationId } = await connect.json();
  assert.equal(stateMachine.state, "CONNECTING");

  const status = await fetch(`${baseUrl}/api/v1/operations/${operationId}`, { headers: { cookie } });
  assert.equal((await status.json()).state, "connecting");
  assert.equal(stateMachine.state, "CONNECTING");
  assert.equal(adapter.rollbackCount, 0);

  await adapter.completeOperation(operationId);
  assert.equal((await instance.waitForOperationTracking(operationId)).state, "connected");
});

test("bounded operation tracking times out into RECOVERY", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({
    adapter,
    allowMockConnectForTests: true,
    operationTrackerOptions: { pollIntervalMs: 5, timeoutMs: 200, statusCallTimeoutMs: 25, maxPolls: 3 },
  });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const response = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password: "synthetic-test-secret" }),
  });
  const { operationId } = await response.json();
  const result = await instance.waitForOperationTracking(operationId);
  assert.equal(result.error, "operation_timeout");
  assert.equal(stateMachine.state, "RECOVERY");
  assert.equal(adapter.operationStatusReadCount, 3);

  const status = await fetch(`${baseUrl}/api/v1/operations/${operationId}`, { headers: { cookie } });
  assert.equal(status.status, 200);
  const publicStatus = await status.json();
  assert.equal(publicStatus.error, "operation_timeout");
  assert.equal(publicStatus.state, "failed");
  assert.equal(stateMachine.state, "RECOVERY");
});

test("NetworkManager error while starting a mock connection enters RECOVERY", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "network-manager-unavailable" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const response = await fetch(`${baseUrl}/api/v1/wifi/connect`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ssid: "Example-Home", password: "synthetic-test-secret" }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "network_manager_unavailable");
  assert.equal(stateMachine.state, "RECOVERY");
});

test("listener stops when setup mode is disabled", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());
  instance.setSetupMode(false);
  await assert.rejects(fetch(`${baseUrl}/`));
});

test("GET operation status never triggers rollback, even for a failed operation", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "wrong-password" });
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await adapter.completeOperation(operationId);
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, initialState: "CONNECTING" });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  for (let poll = 0; poll < 2; poll += 1) {
    const response = await fetch(`${baseUrl}/api/v1/operations/${operationId}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const operation = await response.json();
    assert.equal(operation.state, "failed");
    assert.equal(operation.error, "wrong_password");
  }
  assert.equal(adapter.rollbackCount, 0);
  assert.equal(stateMachine.state, "CONNECTING");
});

test("rollback is a separate POST behind a closed live gate and explicit mock-test gate", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "connect-error-rollback" });
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  const closed = await createRunningServer({ adapter });
  t.after(() => closed.instance.stopListener());
  const { cookie } = await authenticate(closed.baseUrl);

  const denied = await fetch(`${closed.baseUrl}/api/v1/operations/${operationId}/rollback`, {
    method: "POST",
    headers: { cookie },
  });
  assert.equal(denied.status, 423);
  assert.equal(adapter.rollbackCount, 0);

  await closed.instance.stopListener();
  const mockEnabled = await createRunningServer({ adapter, allowMockRollbackForTests: true });
  t.after(() => mockEnabled.instance.stopListener());
  const mockSession = await authenticate(mockEnabled.baseUrl);
  const allowed = await fetch(`${mockEnabled.baseUrl}/api/v1/operations/${operationId}/rollback`, {
    method: "POST",
    headers: { cookie: mockSession.cookie },
  });
  assert.equal(allowed.status, 202);
  assert.equal(adapter.rollbackCount, 1);
});
