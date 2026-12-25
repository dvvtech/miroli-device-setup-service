// Stage 2C: DynamicListenerController decision predicate + lifecycle
// race discipline, with injected fakes (no HTTP, no Helper IPC).
import test from "node:test";
import assert from "node:assert/strict";
import {
  DynamicListenerController,
  evaluateDynamicListenerDecision,
} from "../../src/server/dynamic-listener-controller.js";
import { parseProductionConfig } from "../../src/server/production-main.js";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(5);
  }
  return false;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const confirmedFacts = Object.freeze({
  available: true,
  interface: "wlan0",
  apActive: true,
  apVerified: true,
  wifiState: "ap",
  ipv4Address: "192.168.4.1",
});
const smc = (state, extra = {}) => ({ state, reconciled: true, operation: null, lastErrorCode: null, ...extra });

test("decision: only SETUP_ACTIVE/CONNECTING with fresh confirmed AP facts bind", () => {
  const bind = (s, f, opts = {}) => evaluateDynamicListenerDecision({
    smcStatus: s, facts: f, ...opts,
  }).bind;

  assert.equal(bind(smc("SETUP_ACTIVE"), confirmedFacts), true);
  assert.equal(bind(smc("CONNECTING", { operation: { id: 1, type: "connect" } }), confirmedFacts), true);
  for (const state of ["NORMAL", "ENTERING_SETUP", "EXITING_SETUP", "RECOVERY_FAILED"]) {
    assert.equal(bind(smc(state), confirmedFacts), false, state);
  }
  // SMC state alone never suffices — every fact term is required.
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, apActive: false }), false);
  // F3: same-name AP profile that is not the anchored one (apActive is
  // id-based in legacy status) — and a helper without the field at all.
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, apVerified: false }), false);
  const { apVerified: _dropped, ...factsWithoutVerified } = confirmedFacts;
  assert.equal(bind(smc("SETUP_ACTIVE"), factsWithoutVerified), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, wifiState: "managed" }), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, ipv4Address: "192.168.0.10" }), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, ipv4Address: null }), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, interface: "wlan1" }), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, available: false }), false);
  assert.equal(bind(smc("CONNECTING"), { ...confirmedFacts, ipv4Address: "10.0.0.5" }), false);
  // Trust gates on the SMC snapshot itself.
  assert.equal(bind(smc("SETUP_ACTIVE", { reconciled: false }), confirmedFacts), false);
  assert.equal(bind(smc("SETUP_ACTIVE", { reconciled: undefined }), confirmedFacts), false);
  assert.equal(bind(smc("SOME_FUTURE_STATE"), confirmedFacts), false);
  assert.equal(bind(null, confirmedFacts), false);
  assert.equal(bind(smc("SETUP_ACTIVE"), null), false);
  assert.equal(bind(undefined, undefined), false);
  // Production address pin: a non-192.168.4.1 bind address never binds.
  assert.equal(bind(smc("SETUP_ACTIVE"), { ...confirmedFacts, ipv4Address: "10.4.0.1" }, { expectedApAddress: "10.4.0.1" }), false);
  // Loopback test mode is the only exemption.
  assert.equal(bind(smc("SETUP_ACTIVE"),
    { ...confirmedFacts, ipv4Address: "127.0.0.1" },
    { expectedApAddress: "127.0.0.1", requireProductionApAddress: false }), true);
});

test("production config: setup controller gate is exact '1' only", () => {
  const base = { MIROLI_HELPER_SOCKET: "/run/miroli/helper.sock" };
  assert.equal(parseProductionConfig({ ...base, MIROLI_SETUP_CONTROLLER_GATE: "1" }).setupControllerGate, true);
  for (const value of [undefined, "", "0", "true", "yes"]) {
    assert.equal(
      parseProductionConfig({ ...base, MIROLI_SETUP_CONTROLLER_GATE: value }).setupControllerGate,
      false,
      String(value),
    );
  }
});

function makeController({ smcStatus, facts, startImpl, stopImpl } = {}) {
  const calls = { start: 0, stop: 0, smc: 0, facts: 0 };
  let listening = false;
  const controller = new DynamicListenerController({
    getSetupModeStatus: async () => { calls.smc += 1; return typeof smcStatus === "function" ? smcStatus() : smcStatus; },
    getFacts: async () => { calls.facts += 1; return typeof facts === "function" ? facts() : facts; },
    startListener: startImpl ?? (async () => { calls.start += 1; listening = true; }),
    stopListener: stopImpl ?? (async () => { calls.stop += 1; listening = false; }),
    isListening: () => listening,
    pollIntervalMs: 10_000, // manual pollOnce() in these tests
    shutdownTimeoutMs: 150,
  });
  return { controller, calls, isListening: () => listening };
}

test("controller binds only on confirmed facts and unbinds on NORMAL", async () => {
  let status = smc("SETUP_ACTIVE");
  let currentFacts = { ...confirmedFacts };
  const { controller, calls } = makeController({
    smcStatus: () => status,
    facts: () => currentFacts,
  });
  controller.start();
  await controller.pollOnce();
  assert.equal(await waitUntil(() => controller.bound), true);
  assert.equal(calls.start, 1);

  // Unconfirmed AP (address lost) unbinds even though SMC still claims AP.
  currentFacts = { ...confirmedFacts, ipv4Address: null };
  await controller.pollOnce();
  assert.equal(await waitUntil(() => !controller.bound), true);

  // Back to confirmed, then SMC leaves SETUP_ACTIVE.
  currentFacts = { ...confirmedFacts };
  status = smc("SETUP_ACTIVE");
  await controller.pollOnce();
  assert.equal(await waitUntil(() => controller.bound), true);
  status = smc("NORMAL");
  await controller.pollOnce();
  assert.equal(await waitUntil(() => !controller.bound), true);
  await controller.stop();
});

test("controller fails closed on helper errors (unbind)", async () => {
  let fail = false;
  const { controller } = makeController({
    smcStatus: () => { if (fail) throw Object.assign(new Error("down"), { code: "helper_unavailable" }); return smc("SETUP_ACTIVE"); },
    facts: () => confirmedFacts,
  });
  controller.start();
  await controller.pollOnce();
  assert.equal(await waitUntil(() => controller.bound), true);
  fail = true;
  await controller.pollOnce();
  assert.equal(await waitUntil(() => !controller.bound), true);
  await controller.stop();
});

test("stale poll round cannot bind after a newer round decided unbind", async () => {
  const gate = deferred();
  let smcCalls = 0;
  const { controller, calls } = makeController({
    smcStatus: async () => {
      smcCalls += 1;
      if (smcCalls === 1) {
        await gate.promise; // round 1 hangs in flight...
        return smc("SETUP_ACTIVE"); // ...then resolves with a stale snapshot
      }
      return smc("NORMAL"); // round 2 decides first
    },
    facts: () => confirmedFacts,
  });
  controller.start();
  const staleRound = controller.pollOnce();
  await tick(20);
  const newerRound = await controller.pollOnce();
  assert.equal(newerRound.bind, false);
  gate.resolve();
  assert.equal(await staleRound, null, "superseded round discarded");
  await tick(30);
  assert.equal(calls.start, 0, "stale round never bound");
  await controller.stop();
});

test("decision flip during an in-flight bind corrects to unbound (no double bind)", async () => {
  const bindGate = deferred();
  let status = smc("SETUP_ACTIVE");
  let starts = 0;
  let stops = 0;
  let listening = false;
  const controller = new DynamicListenerController({
    getSetupModeStatus: async () => status,
    getFacts: async () => confirmedFacts,
    startListener: async () => { starts += 1; await bindGate.promise; listening = true; },
    stopListener: async () => { stops += 1; listening = false; },
    isListening: () => listening,
    pollIntervalMs: 10_000,
    shutdownTimeoutMs: 150,
  });
  controller.start();
  await controller.pollOnce();
  assert.equal(await waitUntil(() => starts === 1), true, "bind in flight");

  status = smc("NORMAL");
  await controller.pollOnce(); // desired flips while bind is gated
  bindGate.resolve();
  assert.equal(await waitUntil(() => stops === 1 && !controller.bound), true);
  assert.equal(starts, 1, "exactly one bind attempt");
  await controller.stop();
});

test("a failing bind does not hot-loop; the next poll retries once", async () => {
  let attempts = 0;
  const { controller } = makeController({
    smcStatus: () => smc("SETUP_ACTIVE"),
    facts: () => confirmedFacts,
    startImpl: async () => {
      attempts += 1;
      throw Object.assign(new Error("no address yet"), { code: "EADDRNOTAVAIL" });
    },
  });
  controller.start();
  await controller.pollOnce();
  // Let the constructor's immediate poll settle, then prove the failed
  // bind does not spin: with no new poll round, attempts stay put.
  assert.equal(await waitUntil(() => attempts >= 1), true);
  await tick(80);
  const settledAttempts = attempts;
  await tick(80);
  assert.equal(attempts, settledAttempts, "no hot-loop retries without a new poll");
  await controller.pollOnce();
  assert.equal(await waitUntil(() => attempts === settledAttempts + 1), true, "one retry per fresh poll round");
  await controller.stop();
});

test("stop() is bounded even when a bind never settles", async () => {
  const { controller } = makeController({
    smcStatus: () => smc("SETUP_ACTIVE"),
    facts: () => confirmedFacts,
    startImpl: () => new Promise(() => {}), // never settles
  });
  controller.start();
  await controller.pollOnce();
  const keepAlive = setTimeout(() => {}, 5_000); // ref'd: simulates other process work
  try {
    const started = Date.now();
    await controller.stop();
    assert.ok(Date.now() - started < 1_500, "shutdown not wedged by the pending bind");
    assert.equal(controller.running, false);
  } finally {
    clearTimeout(keepAlive);
  }
});
