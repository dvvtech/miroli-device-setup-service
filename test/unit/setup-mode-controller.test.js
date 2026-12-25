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

test("a late activation result after reconcile() is discarded as stale (Stage 1R semantics)", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise });
  const entering = controller.enterSetupMode();
  // Reconcile during the in-flight activation: it invalidates the result
  // and waits for physical completion before applying fresh facts. The
  // mock activation completes the AP switch when the gate resolves, so
  // the re-read facts prove SETUP_ACTIVE.
  const reconciling = controller.reconcile();
  await rejectsWithCode(controller.exitSetupMode(), "operation_busy");
  gate.resolve();
  await rejectsWithCode(entering, "stale_operation");
  assert.equal((await reconciling).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  assert.ok(adapter.maxConcurrentMutations <= 1);
  // And a fresh idempotent enter works immediately afterwards.
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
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

function validFacts(patch = {}) {
  return normalizeFacts({
    available: true,
    apActive: false,
    connecting: false,
    staConfirmed: false,
    connectGeneration: 0,
    ...patch,
  });
}

test("policy: exit from CONNECTING is connect_in_progress; enter from RECOVERY_FAILED is latched", () => {
  const idle = validFacts();
  assert.equal(evaluateExit({ state: "CONNECTING", facts: idle }).code, "connect_in_progress");
  assert.equal(
    evaluateEnter({ state: "RECOVERY_FAILED", facts: idle }).code,
    "recovery_failed_latched",
  );
  assert.equal(evaluateEnter({ state: "NORMAL", facts: idle }).allowed, true);
  assert.equal(
    evaluateEnter({ state: "NORMAL", facts: validFacts({ connecting: true }) }).code,
    "connect_in_progress",
  );
});

test("deriveStateFromFacts: latch wins over AP, connecting wins over AP, idle is NORMAL", () => {
  assert.equal(deriveStateFromFacts(validFacts({ retryBlocked: true, apActive: true })), "RECOVERY_FAILED");
  assert.equal(deriveStateFromFacts(validFacts({ connecting: true, apActive: true })), "CONNECTING");
  assert.equal(deriveStateFromFacts(validFacts({ apActive: true })), "SETUP_ACTIVE");
  assert.equal(deriveStateFromFacts(validFacts()), "NORMAL");
  // Missing/malformed facts are invalid and fail closed to RECOVERY_FAILED.
  assert.equal(normalizeFacts({}).valid, false);
  assert.equal(deriveStateFromFacts(normalizeFacts({})), "RECOVERY_FAILED");
  assert.equal(normalizeFacts({ apActive: 1, connecting: "yes" }).valid, false);
  assert.equal(deriveStateFromFacts(normalizeFacts({ apActive: 1, connecting: "yes" })), "RECOVERY_FAILED");
  assert.equal(normalizeFacts(null).valid, false);
  assert.equal(normalizeFacts(undefined).valid, false);
  assert.equal(normalizeFacts({ available: false, apActive: false, connecting: false, staConfirmed: false, connectGeneration: 0 }).valid, true);
  assert.equal(
    deriveStateFromFacts(normalizeFacts({ available: false, apActive: false, connecting: false, staConfirmed: false, connectGeneration: 0 })),
    "RECOVERY_FAILED",
  );
});

// --- Stage 1R F1: protective checks outrank idempotency ----------------------------

test("F1: SETUP_ACTIVE + retryBlocked -> enter rejected, no activation", async () => {
  const { adapter, controller } = make(
    { apActive: true, retryBlocked: true },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
});

test("F1: SETUP_ACTIVE + startupBlocked -> enter rejected", async () => {
  const { adapter, controller } = make(
    { apActive: true, startupBlocked: true },
    { initialState: "SETUP_ACTIVE" },
  );
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("F1: NORMAL + latch -> exit rejected, no deactivation", async () => {
  const { adapter, controller } = make({ retryBlocked: true });
  await rejectsWithCode(controller.exitSetupMode(), "recovery_failed_latched");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
});

test("F1: SETUP_ACTIVE contradicted by inactive AP -> no false idempotent enter success", async () => {
  const { adapter, controller } = make({ apActive: false }, { initialState: "SETUP_ACTIVE" });
  await rejectsWithCode(controller.enterSetupMode(), "state_facts_mismatch");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("F1: NORMAL contradicted by active AP -> no false idempotent exit success", async () => {
  const { adapter, controller } = make({ apActive: true });
  await rejectsWithCode(controller.exitSetupMode(), "state_facts_mismatch");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
});

test("F1: active connect excludes idempotent enter and exit success", async () => {
  const entering = make({ apActive: true, connecting: true }, { initialState: "SETUP_ACTIVE" });
  await rejectsWithCode(entering.controller.enterSetupMode(), "connect_in_progress");
  assert.equal(entering.adapter.calls.activateSetupAp, 0);
  const exiting = make({ connecting: true });
  await rejectsWithCode(exiting.controller.exitSetupMode(), "connect_in_progress");
  assert.equal(exiting.adapter.calls.deactivateSetupAp, 0);
});

test("F1: missing/malformed facts fail closed for enter and exit", async () => {
  for (const badFacts of [{}, null, { available: true }, { available: "yes", apActive: false, connecting: false, staConfirmed: false, connectGeneration: 0 }]) {
    const { adapter, controller } = make();
    adapter.getFacts = async () => badFacts;
    await rejectsWithCode(controller.enterSetupMode(), "facts_unavailable");
    await rejectsWithCode(controller.exitSetupMode(), "facts_unavailable");
    assert.equal(adapter.calls.activateSetupAp, 0);
    assert.equal(adapter.calls.deactivateSetupAp, 0);
  }
});

test("F1: unavailable NM (valid shape, available=false) is network_manager_unavailable, not success", async () => {
  const { adapter, controller } = make({ apActive: true }, { initialState: "SETUP_ACTIVE" });
  adapter.setFacts({ available: false });
  await rejectsWithCode(controller.enterSetupMode(), "network_manager_unavailable");
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("F1 policy: latch beats already-active; already requires proven AP state", () => {
  assert.equal(
    evaluateEnter({ state: "SETUP_ACTIVE", facts: validFacts({ apActive: true, retryBlocked: true }) }).code,
    "recovery_failed_latched",
  );
  assert.equal(
    evaluateEnter({ state: "SETUP_ACTIVE", facts: validFacts({ apActive: true }) }).already,
    true,
  );
  assert.equal(
    evaluateEnter({ state: "SETUP_ACTIVE", facts: validFacts({ apActive: false }) }).code,
    "state_facts_mismatch",
  );
  assert.equal(
    evaluateExit({ state: "NORMAL", facts: validFacts({ apActive: false, startupBlocked: true }) }).code,
    "recovery_failed_latched",
  );
  assert.equal(evaluateExit({ state: "NORMAL", facts: validFacts() }).already, true);
  assert.equal(
    evaluateExit({ state: "NORMAL", facts: validFacts({ apActive: true }) }).code,
    "state_facts_mismatch",
  );
});

// --- Stage 1R F2: strict STA confirmation -------------------------------------------

const setupActive = (opts = {}) =>
  make({ apActive: true, connectOutcome: "connected", ...opts }, { initialState: "SETUP_ACTIVE" });

test("F2: connected + confirmed STA + AP inactive + current generation -> NORMAL", async () => {
  const { adapter, controller } = setupActive();
  const status = await controller.connectWifi(CREDS);
  assert.equal(status.state, "NORMAL");
  assert.equal(adapter.snapshot().staConfirmed, true);
  assert.equal(adapter.snapshot().apActive, false);
  assert.equal(adapter.snapshot().connectGeneration, 1);
});

test("F2: connected claim without confirmed STA -> no success, fail-closed landing", async () => {
  const { adapter, controller } = setupActive({ connectStaConfirmed: false });
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.notEqual(controller.getSetupModeStatus().state, "NORMAL");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.equal(adapter.snapshot().apActive, false);
});

test("F2: connected + NM unavailable at confirmation -> fail-closed, no NORMAL", async () => {
  const { adapter, controller } = setupActive();
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ available: false });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
});

test("F2: connected + connecting=true at confirmation -> no premature success", async () => {
  const { adapter, controller } = setupActive();
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ connecting: true });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
});

test("F2: IPv4 alone (no staConfirmed) never proves a home connection", async () => {
  const { adapter, controller } = setupActive({ connectStaConfirmed: false });
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ ipv4Address: "192.168.0.10", staConfirmed: false });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.notEqual(controller.getSetupModeStatus().state, "NORMAL");
});

test("F2: stale previous-generation outcome is not accepted", async () => {
  const { adapter, controller } = setupActive();
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    return { ...result, generation: result.generation - 1 };
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
});

test("F2: recovery_failed without adapter latch is terminal, not retryable via active AP", async () => {
  const { adapter, controller } = setupActive({
    connectOutcome: "recovery_failed",
    connectSetsRetryBlocked: false,
  });
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ apActive: true }); // AP happens to be active again
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  // And it stays locked: no ordinary operation proceeds.
  await rejectsWithCode(controller.exitSetupMode(), "recovery_failed_latched");
});

test("F2: ordinary reconcile does not clear an unconfirmed recovery lock; proven-safe facts do", async () => {
  const { adapter, controller } = setupActive({
    connectOutcome: "recovery_failed",
    connectSetsRetryBlocked: false,
  });
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  // Benign-looking idle facts (no AP, no STA, no latch) must NOT unlock.
  adapter.setFacts({ apActive: false, staConfirmed: false, retryBlocked: false, deviceState: 30, ipv4Address: null });
  assert.equal((await controller.reconcile()).state, "RECOVERY_FAILED");
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  // Proven-safe facts (confirmed STA connection) release the lock.
  adapter.setFacts({ staConfirmed: true, apActive: false, deviceState: 100, ipv4Address: "192.168.0.10" });
  assert.equal((await controller.reconcile()).state, "NORMAL");
});

// --- Stage 1R F3: lock retention across reconcile -------------------------------------

async function until(condition, label) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`condition never met: ${label}`);
}

test("F3: reconcile during deactivation holds the lock until physical completion, then re-reads facts", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make(
    { apActive: true, deactivateGate: gate.promise },
    { initialState: "SETUP_ACTIVE" },
  );
  const exiting = controller.exitSetupMode();
  await until(() => adapter.calls.deactivateSetupAp === 1, "deactivate started");
  const factsBefore = adapter.calls.getFacts;
  const reconciling = controller.reconcile();
  // New operations are rejected while the old one is still executing.
  await rejectsWithCode(controller.enterSetupMode(), "operation_busy");
  await rejectsWithCode(controller.connectWifi(CREDS), "operation_busy");
  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(adapter.calls.beginConnect, 0);
  gate.resolve();
  await rejectsWithCode(exiting, "stale_operation");
  // Fresh facts were re-read after completion: AP inactive -> NORMAL.
  assert.equal((await reconciling).state, "NORMAL");
  assert.ok(adapter.calls.getFacts > factsBefore, "reconcile re-read facts after completion");
  assert.equal(adapter.calls.deactivateSetupAp, 1);
  assert.ok(adapter.maxConcurrentMutations <= 1);
  // Lock released now: a new operation may run.
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
});

test("F3: reconcile during connect holds the lock; late outcome cannot move state", async () => {
  const gate = createDeferred();
  const { adapter, controller } = setupActive({ connectOutcomeGate: gate.promise });
  const connecting = controller.connectWifi(CREDS);
  await until(() => adapter.calls.beginConnect === 1, "connect begun");
  const reconciling = controller.reconcile();
  await rejectsWithCode(controller.exitSetupMode(), "operation_busy");
  await rejectsWithCode(controller.enterSetupMode(), "operation_busy");
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  gate.resolve();
  await rejectsWithCode(connecting, "stale_operation");
  // The connect physically completed (STA confirmed, AP displaced);
  // reconcile's fresh read derives NORMAL — but via reconcile, and the
  // stale caller still saw stale_operation, not success.
  assert.equal((await reconciling).state, "NORMAL");
  assert.equal(adapter.calls.beginConnect, 1);
  assert.equal(adapter.calls.deactivateSetupAp, 0);
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F3: parallel reconciles apply in call order; older facts never overwrite newer", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ apActive: true, getFactsGate: gate.promise });
  const first = controller.reconcile(); // captures apActive=true facts, blocks on gate
  await until(() => adapter.calls.getFacts === 1, "first reconcile reading");
  adapter.setFacts({ apActive: false, staConfirmed: false, deviceState: 30, ipv4Address: null });
  const second = controller.reconcile(); // must queue behind the first
  gate.resolve();
  assert.equal((await first).state, "SETUP_ACTIVE");
  assert.equal((await second).state, "NORMAL");
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("F3: facts error after an invalidated operation completes stays fail-closed (RECOVERY_FAILED + lock)", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise });
  const entering = controller.enterSetupMode();
  await until(() => adapter.calls.activateSetupAp === 1, "activation started");
  const reconciling = controller.reconcile();
  adapter.getFactsError = new Error("network_manager_unavailable");
  gate.resolve();
  await rejectsWithCode(entering, "stale_operation");
  await rejectsWithCode(reconciling, "facts_unavailable");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  adapter.getFactsError = null;
  // Lock engages: benign idle facts do not unlock, ops stay rejected.
  adapter.setFacts({ apActive: false, staConfirmed: false, deviceState: 30, ipv4Address: null });
  assert.equal((await controller.reconcile()).state, "RECOVERY_FAILED");
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F3: coalescing still works for ordinary non-invalidated operations", async () => {
  const gate = createDeferred();
  const { adapter, controller } = make({ activateGate: gate.promise });
  const first = controller.enterSetupMode();
  const second = controller.enterSetupMode();
  gate.resolve();
  assert.equal((await first).state, "SETUP_ACTIVE");
  assert.equal((await second).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
});

// --- Stage 1R F2 (second pass): confirmed AP recovery predicate ------------------

// Run a "failed" connect whose post-outcome facts are patched (or whose
// outcome result is mutated) before the controller re-reads them.
async function failedConnectWithPatch(patch, mutateResult = null) {
  const ctx = setupActive({ connectOutcome: "failed" });
  const original = ctx.adapter.waitForConnectOutcome.bind(ctx.adapter);
  ctx.adapter.waitForConnectOutcome = async () => {
    const result = await original();
    if (patch) ctx.adapter.setFacts(patch);
    return mutateResult ? mutateResult(result) : result;
  };
  return ctx;
}

test("F2-2: failed + AP active + NM unavailable -> RECOVERY_FAILED (recovery_unconfirmed)", async () => {
  const { adapter, controller } = await failedConnectWithPatch({ available: false });
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed_latched");
  assert.equal(adapter.calls.beginConnect, 1);
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: failed + AP active + connecting=true -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = await failedConnectWithPatch({ connecting: true });
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: failed + AP active + deviceState=30 -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = await failedConnectWithPatch({ deviceState: 30 });
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: failed + AP active + staConfirmed=true (contradictory) -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = await failedConnectWithPatch({ staConfirmed: true });
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: failed + AP active + stale generation -> RECOVERY_FAILED", async () => {
  // Outcome tagged with the previous generation.
  const byOutcome = await failedConnectWithPatch(null, (r) => ({
    ...r,
    generation: r.generation - 1,
  }));
  await rejectsWithCode(byOutcome.controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(byOutcome.controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(byOutcome.adapter.maxConcurrentMutations <= 1);
  // Facts carrying the previous generation.
  const byFacts = await failedConnectWithPatch({ connectGeneration: 0 });
  await rejectsWithCode(byFacts.controller.connectWifi(CREDS), "recovery_unconfirmed");
  assert.equal(byFacts.controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(byFacts.adapter.maxConcurrentMutations <= 1);
});

test("F2-2: connected with unconfirmed STA and unreliable AP facts -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = setupActive({ connectStaConfirmed: false });
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    // AP claims to be back, but NM is unavailable and the device is
    // not in the connected state: not a confirmed recovery either.
    adapter.setFacts({ apActive: true, available: false, deviceState: 30 });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_unconfirmed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: unknown outcome with unconfirmed AP facts -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = setupActive({ connectOutcome: "unknown" });
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({ apActive: true, deviceState: 30 });
    return result;
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_outcome_unknown");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: recovery_failed + AP active (otherwise fully confirmed) -> RECOVERY_FAILED", async () => {
  const { adapter, controller } = setupActive({
    connectOutcome: "recovery_failed",
    connectSetsRetryBlocked: false,
  });
  const original = adapter.waitForConnectOutcome.bind(adapter);
  adapter.waitForConnectOutcome = async () => {
    const result = await original();
    adapter.setFacts({
      apActive: true,
      available: true,
      connecting: false,
      staConfirmed: false,
      retryBlocked: false,
      startupBlocked: false,
      deviceState: 100,
    });
    return { ...result, apActive: true };
  };
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed");
  assert.equal(controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  // Lock retained despite the active AP: ordinary ops stay rejected.
  await rejectsWithCode(controller.connectWifi(CREDS), "recovery_failed_latched");
  assert.equal(adapter.calls.beginConnect, 1);
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: correct failed connect (current generation, confirmed AP) -> SETUP_ACTIVE, retry allowed", async () => {
  const { adapter, controller } = setupActive({ connectOutcome: "failed" });
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_failed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
  assert.equal(adapter.snapshot().connectGeneration, 1);
  // A retry is a fresh attempt in a new generation, not latched out.
  await rejectsWithCode(controller.connectWifi(CREDS), "connect_failed");
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.beginConnect, 2);
  assert.equal(adapter.calls.waitForConnectOutcome, 2);
  assert.equal(adapter.snapshot().connectGeneration, 2);
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

async function lockedController() {
  const ctx = setupActive({
    connectOutcome: "recovery_failed",
    connectSetsRetryBlocked: false,
  });
  await rejectsWithCode(ctx.controller.connectWifi(CREDS), "recovery_failed");
  assert.equal(ctx.controller.getSetupModeStatus().state, "RECOVERY_FAILED");
  return ctx;
}

const PROVEN_AP_FACTS = {
  apActive: true,
  available: true,
  connecting: false,
  staConfirmed: false,
  retryBlocked: false,
  startupBlocked: false,
  deviceState: 100,
};

test("F2-2: reconcile with connecting=true does not release the recovery lock", async () => {
  const { adapter, controller } = await lockedController();
  adapter.setFacts({ ...PROVEN_AP_FACTS, connecting: true });
  assert.equal((await controller.reconcile()).state, "RECOVERY_FAILED");
  await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
});

test("F2-2: reconcile does not release the lock on contradictory or unconfirmed AP facts", async () => {
  const cases = [
    { staConfirmed: true }, // AP + STA both claimed
    { deviceState: 30 }, // AP up but device not connected
    { available: false }, // NM unavailable
    { retryBlocked: true }, // latched
  ];
  for (const patch of cases) {
    const { adapter, controller } = await lockedController();
    adapter.setFacts({ ...PROVEN_AP_FACTS, ...patch });
    assert.equal(
      (await controller.reconcile()).state,
      "RECOVERY_FAILED",
      JSON.stringify(patch),
    );
    await rejectsWithCode(controller.enterSetupMode(), "recovery_failed_latched");
    assert.ok(adapter.maxConcurrentMutations <= 1);
  }
});

test("F2-2: reconcile releases the lock only on a confirmed AP recovery", async () => {
  const { adapter, controller } = await lockedController();
  adapter.setFacts({ ...PROVEN_AP_FACTS });
  assert.equal((await controller.reconcile()).state, "SETUP_ACTIVE");
  // And setup can continue from there.
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
  assert.ok(adapter.maxConcurrentMutations <= 1);
});

test("F2-2: beginConnect with accepted!==true is not an accepted attempt (no wait)", async () => {
  for (const begun of [{ accepted: false, generation: 1 }, {}, null]) {
    const { adapter, controller } = setupActive();
    adapter.beginConnect = async () => {
      adapter.calls.beginConnect += 1;
      return begun;
    };
    await rejectsWithCode(controller.connectWifi(CREDS), "connect_failed");
    assert.equal(adapter.calls.beginConnect, 1);
    assert.equal(adapter.calls.waitForConnectOutcome, 0);
    // No background attempt ran; facts still prove the AP, so the
    // controller lands back in SETUP_ACTIVE via failure settling.
    assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
    assert.ok(adapter.maxConcurrentMutations <= 1);
  }
});

test("F2-2: reconcile between accepted beginConnect and wait does not release the lock before drain", async () => {
  const beginGate = createDeferred();
  const outcomeGate = createDeferred();
  const { adapter, controller } = setupActive({ connectOutcomeGate: outcomeGate.promise });
  const originalBegin = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (creds) => {
    const result = await originalBegin(creds);
    await beginGate.promise;
    return result;
  };
  const connecting = controller.connectWifi(CREDS);
  await until(() => adapter.calls.beginConnect === 1, "connect begun");
  const reconciling = controller.reconcile();
  let reconcileSettled = false;
  reconciling.then(
    () => { reconcileSettled = true; },
    () => { reconcileSettled = true; },
  );
  // Let reconcile invalidate the in-flight result (epoch bump) while
  // beginConnect has not returned to the controller yet.
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
  beginGate.resolve();
  // Despite invalidation, the accepted background attempt is drained:
  // waitForConnectOutcome is entered and reconcile stays pending.
  await until(() => adapter.calls.waitForConnectOutcome === 1, "outcome wait entered");
  assert.equal(reconcileSettled, false);
  await rejectsWithCode(controller.exitSetupMode(), "operation_busy");
  assert.equal(reconcileSettled, false);
  outcomeGate.resolve();
  await rejectsWithCode(connecting, "stale_operation");
  // Only after physical completion does reconcile apply fresh facts.
  assert.equal((await reconciling).state, "NORMAL");
  assert.equal(adapter.calls.beginConnect, 1);
  assert.equal(adapter.calls.waitForConnectOutcome, 1);
  assert.ok(adapter.maxConcurrentMutations <= 1);
  // Lock released now that the background operation has finished.
  assert.equal((await controller.enterSetupMode()).state, "SETUP_ACTIVE");
});
