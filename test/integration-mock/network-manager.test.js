import test from "node:test";
import assert from "node:assert/strict";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { MockHelper } from "../../helper/service/mock-helper.js";
import { serializeHelperMessage } from "../../helper/protocol/helper-protocol.js";

test("mock adapter scans and creates an inactive AP profile", async () => {
  const adapter = new MockNetworkManagerAdapter();
  const networks = await adapter.scanWifi();
  assert.equal(networks.length, 3);
  const profile = await adapter.ensureSetupProfile({ ssid: "Miroli-Setup-TEST", security: "WPA2" });
  assert.equal(profile.autoconnect, false);
  assert.equal(profile.active, false);
});

test("mock adapter reproduces scan and availability errors", async () => {
  await assert.rejects(new MockNetworkManagerAdapter({ scenario: "scan-error" }).scanWifi(), { code: "scan_failed" });
  await assert.rejects(new MockNetworkManagerAdapter({ scenario: "network-manager-unavailable" }).getStatus(), { code: "network_manager_unavailable" });
  assert.deepEqual(await new MockNetworkManagerAdapter({ scenario: "network-unavailable" }).scanWifi(), []);
});

test("mock adapter models connection errors and rollback", async () => {
  for (const [scenario, expectedError] of [
    ["wrong-password", "wrong_password"],
    ["network-unavailable", "network_not_found"],
    ["connect-error-rollback", "connection_failed"],
  ]) {
    const adapter = new MockNetworkManagerAdapter({ scenario });
    const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
    await adapter.completeOperation(operationId);
    assert.equal((await adapter.getOperationStatus(operationId)).error, expectedError);
    await adapter.rollback(operationId);
    assert.equal(adapter.rollbackCount, 1);
  }
});

test("mock adapter can report an activated connection without IPv4", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "ipv4-missing" });
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await adapter.completeOperation(operationId);
  const status = await adapter.getOperationStatus(operationId);
  assert.equal(status.state, "connected");
  assert.equal(status.ipv4Address, undefined);
});

test("mock adapter reports a successful connection only with an IPv4 address", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success" });
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await adapter.completeOperation(operationId);
  const status = await adapter.getOperationStatus(operationId);
  assert.equal(status.state, "connected");
  assert.match(status.ipv4Address, /^192\.0\.2\./u);
});

// --- F8: mock reproduces the production tryConnect outcome contract ---

test("mock F8: connected is reported only with tempDeleted=true; GET status has the production field set", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success" });
  assert.deepEqual(Object.keys(await adapter.getStatus()).sort(), [
    "activeConnection",
    "apActive",
    "available",
    "connectGeneration",
    "connectOutcome",
    "connecting",
    "deviceState",
    "interface",
    "ipv4Address",
    "wifiState",
  ].sort(), "same significant fields as the production D-Bus getStatus()");
  assert.equal((await adapter.getStatus()).connectGeneration, 0);

  assert.deepEqual(adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" }), { accepted: true });
  const result = await adapter.waitForCurrentAttempt();
  assert.equal(result.outcome, "connected");
  assert.equal(result.tempDeleted, true);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "connected");
  assert.equal(status.connectGeneration, 1);
  assert.equal(status.connecting, false);
  assert.equal(status.apActive, false);
});

test("mock F8: connected without confirmed temp deletion is fail-closed recovery_failed, never connected", async () => {
  for (const options of [{ scenario: "temp-delete-failed" }, { scenario: "success", tempDeleted: false }]) {
    const adapter = new MockNetworkManagerAdapter(options);
    adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
    const result = await adapter.waitForCurrentAttempt();
    assert.equal(result.outcome, "connected", JSON.stringify(options));
    assert.equal(result.tempDeleted, false, JSON.stringify(options));
    const status = await adapter.getStatus();
    assert.equal(status.connectOutcome, "recovery_failed", JSON.stringify(options));
    assert.notEqual(status.connectOutcome, "connected");
  }
});

test("mock F8: recovery_failed latches retry — a repeat connect is connect_busy and consumes no generation", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "recovery-failed" });
  adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "connection_failed" });
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed");
  assert.equal(status.connectGeneration, 1);
  assert.equal(adapter.tryConnectCount, 1);

  assert.throws(
    () => adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" }),
    { code: "connect_busy" },
  );
  const after = await adapter.getStatus();
  assert.equal(after.connectGeneration, 1, "refused retry must not consume a generation");
  assert.equal(after.connectOutcome, "recovery_failed", "latch survives the refused retry");
  assert.equal(adapter.tryConnectCount, 1);
});

test("mock F8: ordinary failed after confirmed AP recovery stays retryable and retry can succeed", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "wrong-password" });
  adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "wrong_password" });
  const failed = await adapter.getStatus();
  assert.equal(failed.connectOutcome, "failed");
  assert.equal(failed.apActive, true, "AP recovery confirmed in mock status");
  assert.equal(failed.wifiState, "ap");

  adapter.setScenario("success");
  assert.deepEqual(adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" }), { accepted: true });
  await adapter.waitForCurrentAttempt();
  const done = await adapter.getStatus();
  assert.equal(done.connectOutcome, "connected");
  assert.equal(done.connectGeneration, 2, "generation increments only when a new attempt is accepted");
});

test("mock F8: concurrent connect is connect_busy and does not consume a generation", async () => {
  const adapter = new MockNetworkManagerAdapter({ scenario: "success", connectDelayMs: 50 });
  adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  assert.equal((await adapter.getStatus()).connecting, true);
  assert.equal((await adapter.getStatus()).connectOutcome, null, "previous outcome cleared at reservation");
  assert.throws(
    () => adapter.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret" }),
    { code: "connect_busy" },
  );
  assert.equal((await adapter.getStatus()).connectGeneration, 1);
  await adapter.waitForCurrentAttempt();
  assert.equal((await adapter.getStatus()).connectOutcome, "connected");
});

test("mock helper dispatches protocol requests and returns normalized errors", async () => {
  const helper = new MockHelper(new MockNetworkManagerAdapter());
  const response = JSON.parse((await helper.handle(serializeHelperMessage({ version: 1, id: "status-1", operation: "get-status" }))).toString("utf8"));
  assert.equal(response.ok, true);
  assert.equal(response.result.available, true);

  const invalid = JSON.parse((await helper.handle(Buffer.from(JSON.stringify({ version: 1, id: "bad", operation: "unknown" })))).toString("utf8"));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, "unknown_operation");
});
