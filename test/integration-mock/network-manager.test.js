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

test("mock helper dispatches protocol requests and returns normalized errors", async () => {
  const helper = new MockHelper(new MockNetworkManagerAdapter());
  const response = JSON.parse((await helper.handle(serializeHelperMessage({ version: 1, id: "status-1", operation: "get-status" }))).toString("utf8"));
  assert.equal(response.ok, true);
  assert.equal(response.result.available, true);

  const invalid = JSON.parse((await helper.handle(Buffer.from(JSON.stringify({ version: 1, id: "bad", operation: "unknown" })))).toString("utf8"));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, "unknown_operation");
});
