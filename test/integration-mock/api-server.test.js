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

test("full success moves CONNECTING to CONNECTED via helper status; no CONNECTED before completion", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success", connectDelayMs: 250 });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);

  const response = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(response.status, 202);
  assert.equal(stateMachine.state, "CONNECTING");

  // While the attempt runs, status must not claim success.
  const mid = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(mid.state, "CONNECTING");

  const outcome = await adapter.waitForCurrentAttempt();
  assert.equal(outcome.outcome, "connected");
  // The next status read folds in the helper's terminal outcome.
  const done = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(done.state, "CONNECTED");
  assert.equal(stateMachine.state, "CONNECTED");
});

test("confirmed failure returns to SETUP_READY (never CONNECTED) and retry can succeed", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "wrong-password", connectDelayMs: 30 });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();

  const first = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "wrong_password" });
  const failed = await getStatus();
  assert.equal(failed.state, "SETUP_READY");
  assert.notEqual(stateMachine.state, "CONNECTED");

  adapter.setScenario("success");
  const retry = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 202, "retry allowed after confirmed failure");
  await adapter.waitForCurrentAttempt();
  assert.equal((await getStatus()).state, "CONNECTED");
});

test("mock recovery_failed scenario: Web state stays RECOVERY and retry is 409 connect_busy", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "recovery-failed", connectDelayMs: 20 });
  const { instance, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();

  const first = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "connection_failed" });
  const terminal = await getStatus();
  assert.equal(terminal.state, "RECOVERY", "never SETUP_READY/CONNECTED after recovery_failed");
  assert.equal(terminal.connectOutcome, "recovery_failed");

  const retry = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 409, "retry blocked after recovery_failed");
  assert.deepEqual(await retry.json(), { error: "connect_busy" });
  assert.equal((await adapter.getStatus()).connectGeneration, 1, "blocked retry consumed no generation");
  assert.equal((await getStatus()).connectOutcome, "recovery_failed");
});

test("mock temp-delete-failed scenario: Web never reports CONNECTED and retry is 409", async (t) => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "temp-delete-failed", connectDelayMs: 20 });
  const { instance, baseUrl } = await createRunningServer({ adapter, allowMockConnectForTests: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();

  const first = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  const result = await adapter.waitForCurrentAttempt();
  assert.equal(result.tempDeleted, false);
  const terminal = await getStatus();
  assert.equal(terminal.state, "RECOVERY");
  assert.equal(terminal.connectOutcome, "recovery_failed", "connected without tempDeleted is not success");

  const retry = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 409);
});

test("late outcome of a previous attempt cannot move the state of a newer attempt", async (t) => {
  // Controllable adapter speaking the existing get-status outcome contract:
  // generation increments per attempt, outcome cleared at reservation.
  class OutcomeAdapter {
    generation = 0;
    outcome = null;
    finish = null;
    fail = null;
    heldStatus = null;
    tryConnect() {
      this.generation += 1;
      this.outcome = null;
      const attempt = new Promise((resolve, reject) => {
        this.finish = () => { this.outcome = "connected"; resolve({ outcome: "connected" }); };
        this.fail = () => { this.outcome = "failed"; reject(Object.assign(new Error("nope"), { code: "connection_failed" })); };
      });
      attempt.catch(() => {});
      this.attempt = attempt;
      return { accepted: true };
    }
    holdNextStatus(value) {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      this.heldStatus = { promise, value, release };
    }
    releaseStatus() {
      const held = this.heldStatus;
      this.heldStatus = null;
      held.release();
    }
  }
  const adapter = new OutcomeAdapter();
  // getStatus resolves with the stale snapshot captured at hold time when a
  // poll was held, like a slow in-flight poll from the previous attempt.
  adapter.getStatus = async () => {
    if (adapter.heldStatus) {
      const held = adapter.heldStatus;
      await held.promise;
      return held.value;
    }
    return { connectGeneration: adapter.generation, connectOutcome: adapter.outcome };
  };
  const generousLimiter = new RequestRateLimiter({
    limits: Object.fromEntries(
      ["bootstrap", "session", "scan", "connect", "operation", "rollback"]
        .map((name) => [name, { count: 60, windowMs: 60_000 }]),
    ),
  });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true, rateLimiter: generousLimiter });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  const post = () => postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });

  // Attempt 1 fails: state returns to SETUP_READY.
  assert.equal((await post()).status, 202);
  adapter.fail();
  await assert.rejects(adapter.attempt);
  assert.equal((await getStatus()).state, "SETUP_READY");

  // Attempt 2 succeeds: CONNECTED.
  assert.equal((await post()).status, 202);
  adapter.finish();
  await adapter.attempt;
  assert.equal((await getStatus()).state, "CONNECTED");

  // Attempt 3 starts (outcome cleared): the stale generation-2 "connected"
  // must not be applied to it.
  assert.equal((await post()).status, 202);
  assert.equal(stateMachine.state, "CONNECTING");
  assert.equal((await getStatus()).state, "CONNECTING");

  // A status poll that started during attempt 3 resolves late with the
  // generation-2 snapshot, after attempt 4 was accepted: epoch guard must
  // discard it, leaving attempt 4 CONNECTING until its own outcome lands.
  adapter.holdNextStatus({ connectGeneration: 2, connectOutcome: "connected" });
  const latePoll = getStatus().catch((error) => ({ error }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Start attempt 4 without awaiting it first: the held poll must be
  // released unconditionally so a failure here can never wedge the server.
  const fourthPost = post();
  await new Promise((resolve) => setTimeout(resolve, 30));
  adapter.releaseStatus();
  assert.equal((await fourthPost).status, 202);
  const lateResult = await latePoll;
  assert.equal(lateResult.error, undefined);
  assert.equal(lateResult.state, "CONNECTING", "stale poll must not confirm the new attempt");
  adapter.finish();
  await adapter.attempt;
  assert.equal((await getStatus()).state, "CONNECTED");
});

test("recovery_failed outcome: state stays RECOVERY (never CONNECTED/SETUP_READY) and retry is 409", async (t) => {
  // Fake speaking the existing get-status outcome contract; its attempt
  // finishes like the connector's tempDeleted=false result.
  class RecoveryFailedAdapter {
    generation = 0;
    outcome = null;
    tryConnectCalls = 0;
    finishIncomplete = null;
    attempt = null;
    tryConnect() {
      this.tryConnectCalls += 1;
      this.generation += 1;
      this.outcome = null;
      this.attempt = new Promise((resolve) => {
        this.finishIncomplete = () => {
          this.outcome = "recovery_failed";
          resolve({ outcome: "connected", tempDeleted: false });
        };
      });
      return { accepted: true };
    }
    async getStatus() {
      return { connectGeneration: this.generation, connectOutcome: this.outcome };
    }
  }
  const adapter = new RecoveryFailedAdapter();
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();

  const first = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(first.status, 202);
  adapter.finishIncomplete();
  await adapter.attempt;

  const terminal = await getStatus();
  assert.equal(terminal.state, "RECOVERY");
  assert.equal(terminal.connectOutcome, "recovery_failed");
  assert.notEqual(stateMachine.state, "CONNECTED");
  assert.notEqual(stateMachine.state, "SETUP_READY");

  const retry = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 409, "retry blocked after recovery_failed");
  assert.deepEqual(await retry.json(), { error: "connect_busy" });
  assert.equal(adapter.tryConnectCalls, 1, "blocked retry must not reach the helper adapter");
  const after = await getStatus();
  assert.equal(after.state, "RECOVERY");
  assert.equal(after.connectOutcome, "recovery_failed");
});

test("Web restart with a surviving helper: recovery_failed is adopted from helper status and retry stays 409", async (t) => {
  // Same adapter instance across both Web servers stands in for the helper
  // process that keeps running (and keeps its latch) while Web restarts.
  class RecoveryFailedAdapter {
    generation = 0;
    outcome = null;
    tryConnectCalls = 0;
    finishIncomplete = null;
    attempt = null;
    tryConnect() {
      this.tryConnectCalls += 1;
      this.generation += 1;
      this.outcome = null;
      this.attempt = new Promise((resolve) => {
        this.finishIncomplete = () => {
          this.outcome = "recovery_failed";
          resolve({ outcome: "connected", tempDeleted: false });
        };
      });
      return { accepted: true };
    }
    async getStatus() {
      return { connectGeneration: this.generation, connectOutcome: this.outcome };
    }
  }
  const adapter = new RecoveryFailedAdapter();

  // First Web process: drive the attempt to recovery_failed, then stop it.
  const first = await createRunningServer({ adapter, radioGate: true });
  const firstAuth = await authenticate(first.baseUrl);
  const accepted = await postConnect(first.baseUrl, firstAuth.cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(accepted.status, 202);
  adapter.finishIncomplete();
  await adapter.attempt;
  const firstStatus = await (await fetch(`${first.baseUrl}/api/v1/status`, { headers: { cookie: firstAuth.cookie } })).json();
  assert.equal(firstStatus.state, "RECOVERY");
  assert.equal(firstStatus.connectOutcome, "recovery_failed");
  await first.instance.stopListener();

  // Second Web process (fresh state machine/sessions, same helper adapter):
  // status must adopt the helper's latched recovery_failed, and POST must
  // be refused with 409 without calling tryConnect again.
  const second = await createRunningServer({ adapter, radioGate: true });
  t.after(() => second.instance.stopListener());
  const secondAuth = await authenticate(second.baseUrl);
  const adopted = await (await fetch(`${second.baseUrl}/api/v1/status`, { headers: { cookie: secondAuth.cookie } })).json();
  assert.equal(adopted.connectOutcome, "recovery_failed", "fresh Web adopts the helper latch via existing get-status");
  assert.equal(adopted.state, "RECOVERY");
  const retry = await postConnect(second.baseUrl, secondAuth.cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 409);
  assert.deepEqual(await retry.json(), { error: "connect_busy" });
  assert.equal(adapter.tryConnectCalls, 1, "helper tryConnect must not be called again after Web restart");
});

// --- Gate 3 Stage 4C (F2): terminal-outcome adoption after Web restart ---

// Controllable fake speaking the existing helper get-status contract
// (connectGeneration/connectOutcome plus apActive/wifiState/connecting).
class AdoptableOutcomeAdapter {
  generation = 0;
  outcome = null;
  apActive = false;
  wifiState = "managed";
  connecting = false;
  tryConnectCalls = 0;
  finishers = null;
  attempt = null;
  tryConnect() {
    this.tryConnectCalls += 1;
    this.generation += 1;
    this.outcome = null;
    this.connecting = true;
    this.attempt = new Promise((resolve) => {
      this.finishers = {
        succeed: () => { this.outcome = "connected"; this.connecting = false; this.apActive = false; resolve({ outcome: "connected" }); },
        fail: () => { this.outcome = "failed"; this.connecting = false; this.apActive = true; this.wifiState = "ap"; resolve({ outcome: "failed" }); },
      };
    });
    this.attempt.catch(() => {});
    return { accepted: true };
  }
  // Simulate an attempt that already finished in the helper (e.g. while
  // this Web process was down) without any new tryConnect call.
  presetTerminal({ generation, outcome, apActive = false, wifiState = "managed", connecting = false }) {
    this.generation = generation;
    this.outcome = outcome;
    this.apActive = apActive;
    this.wifiState = wifiState;
    this.connecting = connecting;
  }
  async getStatus() {
    return {
      connectGeneration: this.generation,
      connectOutcome: this.outcome,
      apActive: this.apActive,
      wifiState: this.wifiState,
      connecting: this.connecting,
    };
  }
}

test("F2-F/I: Web restart adopts helper connected (attempt finished before first GET), no new attempt created", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  adapter.presetTerminal({ generation: 3, outcome: "connected" });
  const callsBefore = adapter.tryConnectCalls;
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const status = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(status.state, "CONNECTED");
  assert.equal(status.connectOutcome, "connected");
  assert.equal(stateMachine.state, "CONNECTED");
  assert.equal(adapter.tryConnectCalls, callsBefore, "adoption must not create a new attempt");
});

test("F2-G: Web restart adopts helper failed into SETUP_READY only with confirmed AP, retry then allowed", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  adapter.presetTerminal({ generation: 2, outcome: "failed", apActive: true, wifiState: "ap" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const status = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(status.state, "SETUP_READY");
  assert.equal(status.connectOutcome, "failed");
  assert.equal(stateMachine.state, "SETUP_READY");

  // Retry is allowed and reaches the helper as a fresh attempt.
  const retry = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(retry.status, 202);
  assert.equal(adapter.tryConnectCalls, 1);
  adapter.finishers.fail();
  await adapter.attempt;
  const after = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal(after.state, "SETUP_READY");
  assert.equal(after.connectOutcome, "failed");
});

test("F2-G(unconfirmed AP): failed without confirmed Setup AP adopts nothing and never claims SETUP_READY via outcome", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  // wifiState managed and apActive false: AP not confirmed in helper status.
  adapter.presetTerminal({ generation: 2, outcome: "failed", apActive: false, wifiState: "managed" });
  const { instance, baseUrl } = await createRunningServer({ adapter, radioGate: true, initialState: "RECOVERY" });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const status = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.notEqual(status.state, "CONNECTED");
  assert.equal(status.connectOutcome, undefined, "unconfirmed failed is not adopted as a terminal outcome");
  assert.equal(status.state, "RECOVERY", "state not guessed into SETUP_READY without AP confirmation");
});

test("F2-K: stale helper generation cannot overwrite adopted newer state", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  adapter.presetTerminal({ generation: 5, outcome: "failed", apActive: true, wifiState: "ap" });
  const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal((await getStatus()).connectOutcome, "failed");

  // A stale snapshot (older generation, different outcome) arrives later.
  adapter.presetTerminal({ generation: 4, outcome: "recovery_failed" });
  const stale = await getStatus();
  assert.equal(stale.connectOutcome, "failed", "newer adopted outcome preserved");
  assert.equal(stale.state, "SETUP_READY");
  assert.equal(stateMachine.state, "SETUP_READY");
});

test("F2-L: accepted new POST clears the adopted outcome for the new generation", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  adapter.presetTerminal({ generation: 1, outcome: "failed", apActive: true, wifiState: "ap" });
  const { instance, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
  assert.equal((await getStatus()).connectOutcome, "failed", "adopted from the surviving helper");

  const post = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(post.status, 202);
  const during = await getStatus();
  assert.equal(during.state, "CONNECTING");
  assert.equal(during.connectOutcome, undefined, "previous outcome must not describe the new attempt");

  adapter.finishers.succeed();
  await adapter.attempt;
  const done = await getStatus();
  assert.equal(done.state, "CONNECTED");
  assert.equal(done.connectOutcome, "connected");
});

test("F2-J: POST accepted but response lost — GET status alone restores the terminal outcome, no second POST", async (t) => {
  const adapter = new AdoptableOutcomeAdapter();
  const { instance, baseUrl } = await createRunningServer({ adapter, radioGate: true });
  t.after(() => instance.stopListener());
  const { cookie } = await authenticate(baseUrl);
  const getStatus = async () => (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();

  // The POST is accepted by the helper and Web transitions to CONNECTING;
  // the client never processes the 202 (lost response). The server-side
  // outcome watch (started at acceptance) plus GET status must recover
  // the result without any repeat POST.
  const post = await postConnect(baseUrl, cookie, { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" });
  assert.equal(post.status, 202);
  assert.equal(adapter.tryConnectCalls, 1);
  adapter.finishers.fail();
  const status = await getStatus();
  assert.equal(status.state, "SETUP_READY");
  assert.equal(status.connectOutcome, "failed");
  assert.equal(adapter.tryConnectCalls, 1, "no second attempt was created to recover the outcome");
});

test("F2-M: unknown/incomplete helper outcomes adopt nothing — no success claimed, no guessed state", async (t) => {
  for (const preset of [
    { generation: 1, outcome: "something_unknown" },
    { generation: 0, outcome: "connected" },
    { generation: 1, outcome: "connected", connecting: true },
    { generation: "1", outcome: "connected" },
  ]) {
    const adapter = new AdoptableOutcomeAdapter();
    adapter.presetTerminal(preset);
    const { instance, stateMachine, baseUrl } = await createRunningServer({ adapter, radioGate: true });
    const { cookie } = await authenticate(baseUrl);
    const status = await (await fetch(`${baseUrl}/api/v1/status`, { headers: { cookie } })).json();
    assert.notEqual(status.state, "CONNECTED", JSON.stringify(preset));
    assert.notEqual(stateMachine.state, "CONNECTED", JSON.stringify(preset));
    assert.equal(status.connectOutcome, undefined, JSON.stringify(preset));
    assert.equal(adapter.tryConnectCalls, 0);
    await instance.stopListener();
  }
});

test("listener stops when setup mode is disabled", async (t) => {
  const { instance, baseUrl } = await createRunningServer();
  t.after(() => instance.stopListener());
  instance.setSetupMode(false);
  await assert.rejects(fetch(`${baseUrl}/`));
});
