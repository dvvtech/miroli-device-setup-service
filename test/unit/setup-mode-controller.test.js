import test from "node:test";
import assert from "node:assert/strict";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import {
  MockSetupModeAdapter,
  createDeferred,
} from "../../helper/setup-mode/mock-adapter.js";
import {
  SetupModeError,
  deriveStateFromFacts,
  evaluateEnter,
  evaluateExit,
  normalizeFacts,
} from "../../helper/setup-mode/policy.js";
import { canTransition, SETUP_MODE_STATES } from "../../helper/setup-mode/state.js";

const CREDS = { ssid: "HomeNet", password: "correct horse battery staple" };

function make(adapterOptions = {}, controllerOptions = {}) {
  const adapter = new MockSetupModeAdapter(adapterOptions);
  const controller = new SetupModeController({ adapter, ...controllerOptions });
  return { adapter, controller };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SetupModeError, `expected SetupModeError, got ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

// --- initial state / status -------------------------------------------------

test("initial state is NORMAL and status contains no secrets", async () => {
  const { controller } = make();
  const status = controller.getSetupModeStatus();
  assert.equal(status.state, "NORMAL");
  assert.equal(status.operation, null);
  assert.equal(status.lastErrorCode, null);
  assert.ok(!JSON.stringify(status).includes(CREDS.password));
});

test("constructor rejects an adapter missing port methods", () => {
  assert.throws(() => new SetupModeController({ adapter: {} }), TypeError);
  assert.throws(
    () => new SetupModeController({ adapter: new MockSetupModeAdapter(), initialState: "BOGUS" }),
    TypeError,
  );
});

// --- successful enter / exit --------------------------------------------------

test("successful enter activates the AP and declares SETUP_ACTIVE only after confirmation", async () => {
  const { adapter, controller } = make();
  const status = await controller.enterSetupMode();
  assert.equal(status.state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.equal(adapter.snapshot().apActive, true);
});

test("successful exit deactivates the AP and declares NORMAL only after confirmation", async () => {
  const { adapter, controller } = make({ apActive: true }, { initialState: "SETUP_ACTIVE" });
  const status = await controller.exitSetupMode();
  assert.equal(status.state, "NORMAL");
  assert.equal(adapter.calls.deactivateSetupAp, 1);
  assert.equal(adapter.snapshot().apActive, false);
});

test("enter then exit round-trips through SETUP_ACTIVE to NORMAL", async () => {
  const { controller } = make();
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
  assert.equal((await controller.exitSetupMode()).state, "NORMAL");
});

// --- idempotency --------------------------------------------------------------

test("repeated enter is idempotent and does not re-activate", async () => {
  const { adapter, controller } = make();
  await controller.enterSetupMode();
  const again = await controller.enterSetupMode();
  assert.equal(again.state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
});

test("repeated exit from NORMAL is idempotent and does not deactivate", async () => {
  const { adapter, controller } = make();
  const status = await controller.exitSetupMode();
  assert.equal(status.state, "NORMAL");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
});

test("enter adopts SETUP_ACTIVE when facts already prove the AP active, without re-activating", async () => {
  const { adapter, controller } = make({ apActive: true });
  const status = await controller.enterSetupMode();
  assert.equal(status.state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

// --- concurrency ----------------------------------------------------------------

test("parallel enter commands coalesce onto one activation", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise, activateDelayMs: 0 });
  const first = controller.enterSetupMode();
  const second = controller.enterSetupMode();
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.state, "SETUP_ACTIVE");
  assert.equal(b.state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
});

test("exit during an in-flight enter is rejected as busy, never parallel", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise });
  const entering = controller.enterSetupMode();
  await rejectsWithCode(controller.exitSetupMode(), "operation_busy");
  await rejectsWithCode(controller.connectWifi(CREDS), "operation_busy");
  gate.resolve();
  assert.equal((await entering).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  assert.equal(adapter.calls.beginConnect, 0);
});

test("connect during an in-flight connect is rejected; credentials are not coalesced", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make(
    { apActive: true, connectOutcomeGate: gate.promise },
    { initialState: "SETUP_ACTIVE" },
  );
  const connecting = controller.connectWifi(CREDS);
  await rejectsWithCode(
    controller.connectWifi({ ssid: "Other", password: "whatever123" }),
    "operation_busy",
  );
  gate.resolve();
  await connecting;
  assert.equal(adapter.calls.beginConnect, 1);
});

// --- conflicts with an active connect -------------------------------------------

test("enter is refused while a connect is in progress (facts)", async () => {
  const { adapter, controller } = make({ connecting: true });
  await rejectsWithCode(controller.enterSetupMode(), "connect_in_progress");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("exit does not interrupt an in-progress connect (state CONNECTING)", async () => {
  const { adapter, controller } = make(
    { apActive: true, connecting: true },
    { initialState: "CONNECTING" },
  );
  await rejectsWithCode(controller.exitSetupMode(), "connect_in_progress");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
});

test("connectWifi requires SETUP_ACTIVE with a confirmed active AP", async () => {
  const { adapter, controller } = make();
  await rejectsWithCode(controller.connectWifi(CREDS), "invalid_state_transition");
  assert.equal(adapter.calls.beginConnect, 0);
});

test("connectWifi rejects malformed credentials without echoing them", async () => {
  const { controller } = make({ apActive: true }, { initialState: "SETUP_ACTIVE" });
  await assert.rejects(controller.connectWifi({ ssid: "", password: "x" }), (error) => {
    assert.equal(error.code, "invalid_request");
    assert.ok(!error.message.includes("password"));
    return true;
  });
});

// --- connect outcomes -----------------------------------------------------------

test("successful connect ends the setup session in NORMAL after facts confirm AP displaced", async () => {
  const { adapter, controller } = make(
    { apActive: true, connectOutcome: "connected" },
    { initialState: "SETUP_ACTIVE" },
  );
  const status = await controller.connectWifi(CREDS);
  assert.equal(status.state, "NORMAL");
  assert.equal(adapter.snapshot().apActive, false);
  assert.equal(adapter.snapshot().ipv4Address, "192.168.0.10");
});

test("failed connect with AP recovery confirmed returns to SETUP_ACTIVE", async () => {
  const { controller } = make(
    { apActive: true, connectOutcome: "failed" },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_failed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

test("recovery_failed connect outcome latches RECOVERY_FAILED and blocks further operations", async () => {
  const { adapter, controller } = make(
    { apActive: true, connectOutcome: "recovery_failed" },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  await rejectsWithCode(controller.exitSetupMode(), "recovery_failed_latched");
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed_latched");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(adapter.calls.deactivateSetupAp, 0);
});

test("failed connect without confirmed AP recovery lands in RECOVERY_FAILED (recovery_unconfirmed)", async () => {
  const adapter = new MockSetupModeAdapter({ apActive: true, connectOutcome: "failed" });
  const controller = new SetupModeController({ adapter, initialState: "SETUP_ACTIVE" });
  // Simulate recovery that silently did not restore the AP.
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ apActive: false, ipv4Address: null });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
});

// --- activation / deactivation errors -------------------------------------------

test("AP activation failure returns to NORMAL when facts confirm the AP is inactive", async () => {
  const { controller } = make({ failActivate: true });
  await rejectsWithCode(controller.enterSetupMode(), "activation_failed");
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("unconfirmed activation (adapter success, AP still inactive) returns to NORMAL", async () => {
  const { controller } = make({ activateApAfterCall: false });
  await rejectsWithCode(controller.enterSetupMode(), "activation_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("AP deactivation failure returns to SETUP_ACTIVE when facts confirm the AP is still active", async () => {
  const { controller } = make(
    { apActive: true, failDeactivate: true },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.exitSetupMode(), "deactivation_failed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

test("unconfirmed deactivation (AP still active) returns to SETUP_ACTIVE", async () => {
  const { controller } = make(
    { apActive: true, deactivateApAfterCall: false },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.exitSetupMode(), "deactivation_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

test("beginConnect failure settles back to SETUP_ACTIVE when the AP is confirmed active", async () => {
  const { controller } = make(
    { apActive: true, failBeginConnect: true },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_failed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

// --- latch policy ---------------------------------------------------------------

test("adapter-reported latch blocks enter from NORMAL and adopts RECOVERY_FAILED", async () => {
  const { adapter, controller } = make({ retryBlocked: true });
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("startupBlocked latch blocks connect", async () => {
  const { adapter, controller } = make(
    { apActive: true, startupBlocked: true },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed_latched");
  assert.equal(adapter.calls.beginConnect, 0);
});

test("controller itself never clears the latch via reconcile while facts still report it", async () => {
  const { adapter, controller } = make({ apActive: true, retryBlocked: true });
  assert.equal((await controller.reconcile()).state, "RECOVERY_FAILED");
  adapter.setFacts({ apActive: true, retryBlocked: true });
  assert.equal((await controller.reconcile()).state, "RECOVERY_FAILED");
});

// --- reconcile / restart derivation ----------------------------------------------

test("reconcile derives states purely from facts (restart matrix)", async () => {
  const cases = [
    [{}, "NORMAL"],
    [{ apActive: true }, "SETUP_ACTIVE"],
    [{ connecting: true }, "CONNECTING"],
    [{ retryBlocked: true, apActive: true }, "RECOVERY_FAILED"],
    [{ startupBlocked: true }, "RECOVERY_FAILED"],
  ];
  for (const [facts, expected] of cases) {
    const { controller } = make(facts);
    assert.equal((await controller.reconcile()).state, expected, JSON.stringify(facts));
    assert.equal(controller.getSetupModeStatus().state, expected);
  }
});

test("fresh controller after Helper restart re-derives from facts and makes no radio calls", async () => {
  const { adapter, controller } = make({ apActive: true });
  await controller.reconcile();
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  assert.equal(adapter.calls.beginConnect, 0);
});

test("temporary home Wi-Fi loss never auto-enters setup mode", async () => {
  const { adapter, controller } = make();
  // Home network vanished: no AP, no connect in progress, no latch.
  adapter.setFacts({ apActive: false, connecting: false, ipv4Address: null });
  assert.equal((await controller.reconcile()).state, "NORMAL");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("reboot with idle facts derives NORMAL and activates nothing", async () => {
  const { adapter, controller } = make();
  assert.equal((await controller.reconcile()).state, "NORMAL");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(adapter.calls.beginConnect, 0);
});

// --- stale async results -----------------------------------------------------------

test("a late activation result after reconcile() is discarded as stale", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise });
  const entering = controller.enterSetupMode();
  // While activation is in flight, a restart-style reconcile lands on facts.
  adapter.setFacts({ apActive: false });
  assert.equal((await controller.reconcile()).state, "NORMAL");
  gate.resolve(); // adapter now reports success, but the epoch has moved on
  await rejectsWithCode(entering, "stale_operation");
  // The stale completion must not overwrite the reconciled state...
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
  // ...and a fresh enter is possible immediately afterwards.
  adapter.setFacts({ apActive: false });
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
});

// --- logging hygiene -----------------------------------------------------------------

test("logger receives only state/operation/code fields, never credentials", async () => {
  const events = [];
  const { controller } = make(
    { apActive: true, connectOutcome: "connected" },
    { initialState: "SETUP_ACTIVE", logger: (event, fields) => events.push([event, fields]) },
  );
  await controller.connectWifi(CREDS);
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes(CREDS.password));
  assert.ok(!serialized.includes(CREDS.ssid));
  assert.ok(events.length > 0);
});

// --- policy / state units --------------------------------------------------------------

test("state vocabulary matches the Stage 1 specification exactly", () => {
  assert.deepEqual(SETUP_MODE_STATES, [
    "NORMAL",
    "ENTERING_SETUP",
    "SETUP_ACTIVE",
    "CONNECTING",
    "EXITING_SETUP",
    "RECOVERY_FAILED",
  ]);
});

test("transition table forbids direct NORMAL->SETUP_ACTIVE and any exit from RECOVERY_FAILED", () => {
  assert.equal(canTransition("NORMAL", "SETUP_ACTIVE"), false);
  assert.equal(canTransition("NORMAL", "ENTERING_SETUP"), true);
  assert.equal(canTransition("ENTERING_SETUP", "SETUP_ACTIVE"), true);
  assert.equal(canTransition("CONNECTING", "NORMAL"), true);
  assert.equal(canTransition("EXITING_SETUP", "NORMAL"), true);
  for (const target of SETUP_MODE_STATES) {
    assert.equal(canTransition("RECOVERY_FAILED", target), false, `RECOVERY_FAILED->${target}`);
  }
});

test("policy: exit from CONNECTING is connect_in_progress; enter from RECOVERY_FAILED is latched", () => {
  const idle = normalizeFacts({});
  assert.equal(evaluateExit({ state: "CONNECTING", facts: idle }).code, "connect_in_progress");
  assert.equal(
    evaluateEnter({ state: "RECOVERY_FAILED", facts: idle }).code,
    "recovery_failed_latched",
  );
  assert.equal(evaluateEnter({ state: "NORMAL", facts: idle }).allowed, true);
  assert.equal(
    evaluateEnter({ state: "NORMAL", facts: normalizeFacts({ connecting: true }) }).code,
    "connect_in_progress",
  );
});

test("deriveStateFromFacts: latch wins over AP, connecting wins over AP, idle is NORMAL", () => {
  assert.equal(deriveStateFromFacts(normalizeFacts({ retryBlocked: true, apActive: true })), "RECOVERY_FAILED");
  assert.equal(deriveStateFromFacts(normalizeFacts({ connecting: true, apActive: true })), "CONNECTING");
  assert.equal(deriveStateFromFacts(normalizeFacts({ apActive: true })), "SETUP_ACTIVE");
  assert.equal(deriveStateFromFacts(normalizeFacts({})), "NORMAL");
  // Non-boolean truthy values never count as confirmed facts.
  assert.equal(deriveStateFromFacts(normalizeFacts({ apActive: 1, connecting: "yes" })), "NORMAL");
});
