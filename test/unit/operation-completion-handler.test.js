import test from "node:test";
import assert from "node:assert/strict";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";
import { OperationCompletionHandler } from "../../src/setup/operation-completion-handler.js";
import { OperationTracker } from "../../src/setup/operation-tracker.js";
import { SetupStateMachine } from "../../src/setup/state-machine.js";

class CountingMockAdapter extends MockNetworkManagerAdapter {
  statusReads = 0;

  async getOperationStatus(operationId) {
    this.statusReads += 1;
    return super.getOperationStatus(operationId);
  }
}

async function beginScenario(scenario) {
  const adapter = new CountingMockAdapter({ scenario });
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  await adapter.completeOperation(operationId);
  const stateMachine = new SetupStateMachine({ initialState: "CONNECTING" });
  const handler = new OperationCompletionHandler({ adapter, stateMachine });
  return { adapter, operationId, stateMachine, handler };
}

test("successful completion moves CONNECTING to CONNECTED only with IPv4", async () => {
  const { adapter, operationId, stateMachine, handler } = await beginScenario("success");
  const result = await handler.process(operationId);
  assert.equal(result.state, "connected");
  assert.match(result.ipv4Address, /^192\.0\.2\./u);
  assert.equal(stateMachine.state, "CONNECTED");
  assert.equal(adapter.rollbackCount, 0);
});

test("wrong password, missing network and missing IPv4 move CONNECTING to RECOVERY", async () => {
  for (const [scenario, error] of [
    ["wrong-password", "wrong_password"],
    ["network-unavailable", "network_not_found"],
    ["ipv4-missing", "ipv4_not_obtained"],
  ]) {
    const { adapter, operationId, stateMachine, handler } = await beginScenario(scenario);
    const result = await handler.process(operationId);
    assert.equal(result.state, "failed");
    assert.equal(result.error, error);
    assert.equal(stateMachine.state, "RECOVERY");
    assert.equal(adapter.rollbackCount, 0);
  }
});

test("NetworkManager status errors move CONNECTING to RECOVERY", async () => {
  const adapter = new CountingMockAdapter();
  adapter.getOperationStatus = async () => {
    adapter.statusReads += 1;
    throw Object.assign(new Error("synthetic NM failure"), { code: "network_manager_unavailable" });
  };
  const stateMachine = new SetupStateMachine({ initialState: "CONNECTING" });
  const handler = new OperationCompletionHandler({ adapter, stateMachine });
  const result = await handler.process("operation-nm-error");
  assert.equal(result.error, "network_manager_unavailable");
  assert.equal(stateMachine.state, "RECOVERY");
  assert.equal(adapter.rollbackCount, 0);
});

test("processing a terminal operation repeatedly is idempotent and never rolls back", async () => {
  const { adapter, operationId, stateMachine, handler } = await beginScenario("wrong-password");
  const first = await handler.process(operationId);
  const second = await handler.process(operationId);
  assert.equal(first.state, "failed");
  assert.equal(second.alreadyProcessed, true);
  assert.equal(adapter.statusReads, 1);
  assert.equal(adapter.rollbackCount, 0);
  assert.equal(stateMachine.state, "RECOVERY");
});

test("non-terminal status is not processed or transitioned", async () => {
  const adapter = new CountingMockAdapter();
  adapter.getOperationStatus = async () => ({ id: "pending-1", state: "connecting" });
  const stateMachine = new SetupStateMachine({ initialState: "CONNECTING" });
  const handler = new OperationCompletionHandler({ adapter, stateMachine });
  const result = await handler.process("pending-1");
  assert.equal(result.processed, false);
  assert.equal(stateMachine.state, "CONNECTING");
  assert.equal(adapter.rollbackCount, 0);
});

test("a hung status read is bounded and moves the operation to RECOVERY", async () => {
  const adapter = new MockNetworkManagerAdapter();
  const { operationId } = await adapter.beginConnect({ ssid: "Example-Home", password: "synthetic-test-secret" });
  adapter.getOperationStatus = () => new Promise(() => {});
  const stateMachine = new SetupStateMachine({ initialState: "CONNECTING" });
  const completionHandler = new OperationCompletionHandler({ adapter, stateMachine });
  const tracker = new OperationTracker({
    adapter,
    completionHandler,
    pollIntervalMs: 1,
    timeoutMs: 100,
    statusCallTimeoutMs: 10,
    maxPolls: 20,
  });

  const result = await tracker.start(operationId);
  assert.equal(result.error, "operation_timeout");
  assert.equal(stateMachine.state, "RECOVERY");
  assert.equal(adapter.rollbackCount, 0);
});
