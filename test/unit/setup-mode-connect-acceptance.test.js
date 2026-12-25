// Stage 2C-R1: strict two-phase connect acceptance (F1) at SMC and
// HelperService level. No real radio: MockSetupModeAdapter throughout.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import { MockSetupModeAdapter, createDeferred } from "../../helper/setup-mode/mock-adapter.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { encodeHelperRequest, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(5);
  }
  return false;
}

async function makeController(adapterOptions = {}) {
  const adapter = new MockSetupModeAdapter(adapterOptions);
  const controller = new SetupModeController({ adapter });
  await controller.reconcile();
  return { adapter, controller };
}

test("F1 SMC: acceptance resolves ONLY after a proven begin (slow pre-begin facts >2s)", async (t) => {
  const gate = createDeferred();
  const { adapter, controller } = await makeController();
  await controller.enterSetupMode();
  // Arm a one-shot slow facts read for the connect's own pre-begin read.
  adapter.getFactsGate = gate.promise;
  let settled = false;
  const acceptance = controller.connectWifiAccepted({
    ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK",
  }).then((v) => { settled = true; return v; });
  await tick(120);
  assert.equal(settled, false, "no acceptance before beginConnect");
  assert.equal(adapter.calls.beginConnect, 0);
  gate.resolve();
  const begun = await acceptance;
  assert.deepEqual(begun, { generation: 1 });
  assert.equal(adapter.calls.beginConnect, 1);
  // Physical outcome still arrives in the background (default: connected).
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().state === "NORMAL"), true);
});

test("F1 SMC: refusal before begin rejects acceptance and starts nothing", async () => {
  const { adapter, controller } = await makeController({ retryBlocked: true });
  await controller.reconcile(); // latched facts → RECOVERY_FAILED
  await assert.rejects(
    controller.connectWifiAccepted({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }),
    { code: "recovery_failed_latched" },
  );
  assert.equal(adapter.calls.beginConnect, 0);
});

test("F1 SMC: failure AFTER proven acceptance does not retro-reject it; AP recovery lands SETUP_ACTIVE", async () => {
  const { adapter, controller } = await makeController({ connectOutcome: "failed" });
  await controller.enterSetupMode();
  const begun = await controller.connectWifiAccepted({
    ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK",
  });
  assert.deepEqual(begun, { generation: 1 });
  assert.equal(
    await waitUntil(() => controller.getSetupModeStatus().state === "SETUP_ACTIVE"
      && controller.getSetupModeStatus().operation === null),
    true,
  );
  assert.equal(adapter.snapshot().apActive, true, "AP recovery confirmed");
});

test("F1 SMC: instant successful completion still resolves acceptance with its generation", async () => {
  const { controller } = await makeController({ connectOutcome: "connected" });
  await controller.enterSetupMode();
  const begun = await controller.connectWifiAccepted({
    ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK",
  });
  assert.deepEqual(begun, { generation: 1 });
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().state === "NORMAL"), true);
});

test("F1 SMC: second connect while first is in flight rejects busy at acceptance", async () => {
  const gate = createDeferred();
  const { adapter, controller } = await makeController({ connectOutcomeGate: gate.promise });
  await controller.enterSetupMode();
  const creds = { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" };
  const first = controller.connectWifiAccepted(creds);
  assert.deepEqual(await first, { generation: 1 });
  await assert.rejects(controller.connectWifiAccepted(creds), { code: "operation_busy" });
  await assert.rejects(controller.enterSetupMode(), { code: "operation_busy" });
  assert.equal(adapter.maxConcurrentMutations, 1);
  gate.resolve();
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().operation === null), true);
});

async function makeHelper(adapterOptions = {}, { acceptanceMs = 2_000 } = {}) {
  const adapter = new MockSetupModeAdapter(adapterOptions);
  adapter.getStatus = async () => {
    const s = adapter.snapshot();
    return {
      available: s.available, wifiState: s.apActive ? "ap" : "managed", interface: "wlan0",
      ipv4Address: s.ipv4Address, deviceState: s.deviceState, connecting: s.connecting,
      connectGeneration: s.connectGeneration, connectOutcome: null, apActive: s.apActive,
      apVerified: s.apActive,
    };
  };
  const controller = new SetupModeController({ adapter });
  await controller.reconcile();
  const helper = new HelperService({
    adapter,
    setupController: controller,
    getSetupModeStatus: () => controller.getSetupModeStatus(),
    smcConnectAcceptanceMs: acceptanceMs,
  });
  return { adapter, controller, helper };
}

async function wireTryConnect(helper, password = "synthetic-test-secret") {
  const requestId = randomUUID();
  const frame = await helper.handle(encodeHelperRequest({
    requestId,
    operation: "try-connect",
    payload: { ssid: "Example-Home", password, security: "WPA2-PSK" },
  }));
  assert.ok(frame);
  return parseHelperResponse(frame, requestId);
}

test("F1 Helper: slow begin (>2s) still returns PROVEN acceptance with generation", async () => {
  const gate = createDeferred();
  const { adapter, controller, helper } = await makeHelper({}, { acceptanceMs: 6_000 });
  await controller.enterSetupMode();
  adapter.getFactsGate = gate.promise;
  const pending = wireTryConnect(helper);
  await tick(100);
  assert.equal(adapter.calls.beginConnect, 0, "begin not reached yet — no timer acceptance");
  // Hold the gate well past the old 2s timer to prove this is not it.
  await tick(50);
  gate.resolve();
  const result = await pending;
  assert.deepEqual(result, { accepted: true, connectGeneration: 1 });
});

test("F1 Helper: acceptance deadline expiry is an honest operation_timeout, background attempt still completes", async () => {
  const gate = createDeferred();
  const { adapter, controller, helper } = await makeHelper({}, { acceptanceMs: 300 });
  await controller.enterSetupMode();
  adapter.getFactsGate = gate.promise;
  await assert.rejects(wireTryConnect(helper), { code: "operation_timeout" });
  assert.equal(adapter.calls.beginConnect, 0, "nothing was accepted at the deadline");
  // The already-started SMC operation is NOT cancelled by the refusal:
  gate.resolve();
  assert.equal(
    await waitUntil(() => adapter.calls.beginConnect === 1),
    true,
    "physical attempt began after the deadline",
  );
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().state === "NORMAL"), true);
  const status = await adapter.getStatus();
  assert.equal(status.connectGeneration, 1);
});

test("F1 Helper: pre-begin refusals are wire errors, never accepted (NORMAL state and latch)", async () => {
  {
    const { adapter, helper } = await makeHelper();
    // SMC in NORMAL (never entered setup): connect policy denies.
    await assert.rejects(wireTryConnect(helper), { code: "connect_busy" });
    assert.equal(adapter.calls.beginConnect, 0);
  }
  {
    const { adapter, helper } = await makeHelper({ retryBlocked: true });
    await assert.rejects(wireTryConnect(helper), { code: "connect_busy" });
    assert.equal(adapter.calls.beginConnect, 0);
  }
});

test("F2 Helper: legacy adapter path also returns the reserved generation", async () => {
  const { MockNetworkManagerAdapter } = await import("../../src/network/mock-network-manager-adapter.js");
  const { HelperService: HS } = await import("../../helper/service/helper-service.js");
  const helper = new HS({ adapter: new MockNetworkManagerAdapter({ scenario: "success" }) });
  const requestId = randomUUID();
  const frame = await helper.handle(encodeHelperRequest({
    requestId,
    operation: "try-connect",
    payload: { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" },
  }));
  const result = parseHelperResponse(frame, requestId);
  assert.equal(result.accepted, true);
  assert.ok(Number.isInteger(result.connectGeneration), "generation bound at acceptance");
});
