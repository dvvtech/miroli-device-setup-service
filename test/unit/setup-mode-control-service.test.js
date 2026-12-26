// Stage 2B: privileged control service over the SMC with a mock adapter.
// No real radio, D-Bus, or socket involved (socket-level peer credential
// tests live in test/integration-helper/setup-control-socket.test.js).
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import { MockSetupModeAdapter, createDeferred } from "../../helper/setup-mode/mock-adapter.js";
import { SetupModeControlService } from "../../helper/control/setup-mode-control-service.js";
import {
  encodeControlRequest, parseControlResponse,
} from "../../helper/control/control-protocol.js";

function makeControl(adapterOptions = {}) {
  const adapter = new MockSetupModeAdapter(adapterOptions);
  const controller = new SetupModeController({ adapter });
  const service = new SetupModeControlService({ controller });
  return { adapter, controller, service };
}

async function call(service, operation, { id = randomUUID() } = {}) {
  const frame = await service.handle(encodeControlRequest({ id, operation }));
  assert.ok(frame, "expected a response frame");
  return parseControlResponse(frame, id);
}

async function rawCall(service, payload) {
  const frame = await service.handle(Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), "utf8"));
  return frame ? JSON.parse(frame.toString("utf8")) : null;
}

test("commands are refused before startup reconciliation settles", async () => {
  const { adapter, service } = makeControl();
  await assert.rejects(call(service, "get-setup-mode-status"), { code: "setup_controller_not_ready" });
  await assert.rejects(call(service, "enter-setup-mode"), { code: "setup_controller_not_ready" });
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("status, enter and exit round-trip through the SMC, idempotently", async () => {
  const { adapter, controller, service } = makeControl();
  assert.equal((await service.reconcileAndNote()).state, "NORMAL");

  const status = await call(service, "get-setup-mode-status");
  assert.deepEqual(
    Object.keys(status).sort(),
    ["changedAt", "lastErrorCode", "operation", "reconciled", "state"],
  );
  assert.equal(status.state, "NORMAL");
  assert.equal(status.reconciled, true);

  assert.equal((await call(service, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  // Idempotent repeat: proven-active AP is adopted, not re-activated.
  assert.equal((await call(service, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);

  assert.equal((await call(service, "exit-setup-mode")).state, "NORMAL");
  assert.equal(adapter.calls.deactivateSetupAp, 1);
  assert.equal((await call(service, "exit-setup-mode")).state, "NORMAL");
  assert.equal(adapter.calls.deactivateSetupAp, 1);
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("unknown operations, extra fields and credential-shaped payloads are rejected", async () => {
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  const id = randomUUID();

  let response = await rawCall(service, { version: 1, id, operation: "connect-wifi", payload: {} });
  assert.equal(response.error.code, "unknown_operation");

  response = await rawCall(service, { version: 1, id, operation: "enter-setup-mode", payload: {}, extra: 1 });
  assert.equal(response.error.code, "invalid_request");

  // No parameter exists on this surface — a password can never arrive.
  response = await rawCall(service, { version: 1, id, operation: "enter-setup-mode", payload: { password: "synthetic-test-secret" } });
  assert.equal(response.error.code, "invalid_request");

  response = await rawCall(service, { version: 1, id, operation: "enter-setup-mode", payload: { ssid: "Example" } });
  assert.equal(response.error.code, "invalid_request");

  response = await rawCall(service, { version: 2, id, operation: "enter-setup-mode", payload: {} });
  assert.equal(response.error.code, "unsupported_version");

  response = await rawCall(service, { version: 1, id: "not-a-uuid", operation: "enter-setup-mode", payload: {} });
  assert.equal(response, null, "unparseable id yields no response (connection destroyed)");

  response = await rawCall(service, Buffer.from("not json", "utf8"));
  assert.equal(response, null);

  assert.equal(adapter.calls.activateSetupAp, 0, "nothing reached the adapter");
});

test("parallel commands: same-type enter coalesces, opposite exit is busy, never parallel mutations", async () => {
  const gate = createDeferred();
  const { adapter, service } = makeControl({ activateGate: gate.promise });
  await service.reconcileAndNote();

  const enter1 = call(service, "enter-setup-mode");
  const enter2 = call(service, "enter-setup-mode");
  const exit = call(service, "exit-setup-mode");
  const exitBusy = assert.rejects(exit, { code: "operation_busy" });
  // Let all three dispatch before opening the adapter gate.
  await new Promise((resolve) => setTimeout(resolve, 20));
  gate.resolve();

  const [first, second] = await Promise.all([enter1, enter2]);
  assert.equal(first.state, "SETUP_ACTIVE");
  assert.equal(second.state, "SETUP_ACTIVE");
  await exitBusy;
  assert.equal(adapter.calls.activateSetupAp, 1, "coalesced enters ran one physical activation");
  assert.equal(adapter.maxConcurrentMutations, 1);
});

test("reconciliation in progress rejects mutations fail-closed", async () => {
  const { service } = makeControl();
  const reconciling = service.reconcileAndNote();
  // reconcileAndNote marks not-ready synchronously before awaiting.
  await assert.rejects(call(service, "enter-setup-mode"), { code: "setup_controller_not_ready" });
  await reconciling;
  assert.equal((await call(service, "enter-setup-mode")).state, "SETUP_ACTIVE");
});

test("a late reconciliation cannot reopen control after NM owner loss", async () => {
  const { service } = makeControl();
  const pending = service.reconcileAndNote();
  service.noteReconciliationStarted();
  await pending;
  assert.equal(service.getStatusSnapshot().reconciled, false);
  await assert.rejects(call(service, "enter-setup-mode"), { code: "setup_controller_not_ready" });
  await service.reconcileAndNote();
  assert.equal(service.reconciled, true);
});

test("terminal recovery latch denies enter/exit after reconciliation", async () => {
  const { adapter, service } = makeControl({ retryBlocked: true });
  const settled = await service.reconcileAndNote();
  assert.equal(settled.state, "RECOVERY_FAILED");
  await assert.rejects(call(service, "enter-setup-mode"), { code: "recovery_failed_latched" });
  await assert.rejects(call(service, "exit-setup-mode"), { code: "recovery_failed_latched" });
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  const status = await call(service, "get-setup-mode-status");
  assert.equal(status.state, "RECOVERY_FAILED", "fail-closed state stays diagnosable");
  assert.equal(status.reconciled, true);
});

test("unavailable NetworkManager facts fail closed and stay diagnosable", async () => {
  const { adapter, service } = makeControl({ available: false });
  const settled = await service.reconcileAndNote();
  assert.equal(settled.state, "RECOVERY_FAILED");
  // The recovery lock outranks the availability denial (SMC policy order).
  await assert.rejects(call(service, "enter-setup-mode"), { code: "recovery_failed_latched" });
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("unreadable facts during reconciliation land in RECOVERY_FAILED, mutations denied", async () => {
  const { adapter, service } = makeControl();
  adapter.getFactsError = Object.assign(new Error("nm gone"), { code: "network_manager_unavailable" });
  await assert.rejects(service.reconcileAndNote(), { code: "facts_unavailable" });
  assert.equal(service.reconciled, true, "settled fail-closed, not stuck not-ready");
  const status = await call(service, "get-setup-mode-status");
  assert.equal(status.state, "RECOVERY_FAILED");
  assert.equal(status.lastErrorCode, "facts_unavailable");
  // The adapter's own unavailability code surfaces from the facts read.
  await assert.rejects(call(service, "enter-setup-mode"), { code: "network_manager_unavailable" });
});

test("radio busy (connect in progress) denies enter with connect_in_progress", async () => {
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  adapter.setFacts({ connecting: true });
  await assert.rejects(call(service, "enter-setup-mode"), { code: "connect_in_progress" });
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("unconfirmed activation fails closed instead of reporting SETUP_ACTIVE", async () => {
  const { service } = makeControl({ activateApAfterCall: false });
  await service.reconcileAndNote();
  await assert.rejects(call(service, "enter-setup-mode"), { code: "activation_unconfirmed" });
  const status = await call(service, "get-setup-mode-status");
  assert.equal(status.state, "NORMAL");
  assert.equal(status.lastErrorCode, "activation_unconfirmed");
});

test("status responses contain no secret-shaped fields", async () => {
  const { service } = makeControl();
  await service.reconcileAndNote();
  const id = randomUUID();
  const frame = await service.handle(encodeControlRequest({ id, operation: "enter-setup-mode" }));
  const text = frame.toString("utf8");
  for (const word of ["password", "passphrase", "psk", "token", "secret"]) {
    assert.equal(text.toLowerCase().includes(word), false, `response leaks ${word}`);
  }
});
