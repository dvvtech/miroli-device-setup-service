import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openOperationLedger } from "../../helper/ledger/operation-ledger.js";
import { canonicalConnectBytes, fingerprintsEqual, hmacSha256 } from "../../helper/ledger/canonicalize-operation.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

const SECRET = "synthetic-test-secret";

async function makeLedger(t, { adapter = new MockNetworkManagerAdapter(), now, hooks, maxTombstones, stateDir } = {}) {
  const directory = stateDir ?? await mkdtemp(path.join(os.tmpdir(), "miroli-ledger-"));
  const ledger = openOperationLedger({
    stateDir: path.join(directory, "state"),
    adapter,
    initialProvisioning: true,
    now, hooks, maxTombstones,
  });
  t.after(async () => { try { ledger.close(); } catch { /* ignore */ } await rm(directory, { recursive: true, force: true }); });
  return { ledger, directory, adapter };
}

function crashError() {
  return Object.assign(new Error("simulated crash"), { code: "__simulated_crash__" });
}

test("ledger creates DB, survives reopen and stores no secrets", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-ledger-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateDir = path.join(directory, "state");
  const adapter = new MockNetworkManagerAdapter();
  const ledger = openOperationLedger({ stateDir, adapter, initialProvisioning: true });
  t.after(() => { try { ledger.close(); } catch { /* ignore */ } });
  const operationId = randomUUID();
  const result = await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  assert.equal(result.state, "in_progress");
  assert.equal(result.operationId, operationId);
  ledger.close();

  const dbBytes = await readFile(path.join(stateDir, "operation-ledger.sqlite"));
  assert.equal(dbBytes.includes(Buffer.from(SECRET)), false);
  assert.equal(dbBytes.includes(Buffer.from("Example-Home")), false);

  const reopened = openOperationLedger({ stateDir, adapter: new MockNetworkManagerAdapter() });
  assert.equal(reopened.deviceEpoch, ledger.deviceEpoch);
  const again = await reopened.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  assert.equal(again.operationId, operationId);
  assert.equal(again.state, "in_progress");
  reopened.close();
});

test("same operationId with different payload is an idempotency conflict", async (t) => {
  const { ledger } = await makeLedger(t);
  const operationId = randomUUID();
  await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  await assert.rejects(
    ledger.beginConnect({ operationId, ssid: "Example-Home", password: "other-secret-value" }),
    { code: "idempotency_conflict" },
  );
  await assert.rejects(
    ledger.beginConnect({ operationId, ssid: "Other-Home", password: SECRET }),
    { code: "idempotency_conflict" },
  );
});

test("parallel identical requests execute the adapter once; different id is blocked by slot", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  let calls = 0;
  const original = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { calls += 1; return original(...args); };
  const { ledger } = await makeLedger(t, { adapter });
  const operationId = randomUUID();
  const payload = { operationId, ssid: "Example-Home", password: SECRET };
  const results = await Promise.all([
    ledger.beginConnect(payload),
    ledger.beginConnect(payload),
    ledger.beginConnect(payload),
  ]);
  assert.equal(calls, 1);
  assert.ok(results.every((r) => r.operationId === operationId));
  await assert.rejects(
    ledger.beginConnect({ operationId: randomUUID(), ssid: "Example-Home", password: SECRET }),
    { code: "operation_in_progress" },
  );
});

test("crash after durable intent resumes through applying without skipping it", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  let calls = 0;
  const original = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { calls += 1; return original(...args); };
  let shouldCrash = true;
  const hooks = {
    afterIntent: async () => { if (shouldCrash) { shouldCrash = false; throw crashError(); } },
  };
  const { ledger, directory } = await makeLedger(t, { adapter, hooks });
  const operationId = randomUUID();
  await assert.rejects(ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET }), { code: "__simulated_crash__" });
  assert.equal(calls, 0);
  const entries = ledger.repository.listResourceChanges(ledger.deviceEpoch, operationId);
  assert.equal(entries[0].changeState, "intent");

  const resumed = await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  assert.equal(resumed.state, "in_progress");
  assert.equal(calls, 1);
});

test("crash after durable applying never repeats the adapter call blindly", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  let calls = 0;
  const original = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { calls += 1; return original(...args); };
  let shouldCrash = true;
  const hooks = {
    afterApplying: async () => { if (shouldCrash) { shouldCrash = false; throw crashError(); } },
  };
  const { ledger } = await makeLedger(t, { adapter, hooks });
  const operationId = randomUUID();
  await assert.rejects(ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET }), { code: "__simulated_crash__" });
  assert.equal(calls, 0);
  const entries = ledger.repository.listResourceChanges(ledger.deviceEpoch, operationId);
  assert.equal(entries[0].changeState, "applying");

  const after = await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  assert.equal(after.state, "unknown");
  assert.equal(calls, 0);
});

test("crash after adapter call but before outcome stays unknown without a second call", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  let calls = 0;
  const original = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { calls += 1; return original(...args); };
  let shouldCrash = true;
  const hooks = {
    afterAdapterCall: async () => { if (shouldCrash) { shouldCrash = false; throw crashError(); } },
  };
  const { ledger } = await makeLedger(t, { adapter, hooks });
  const operationId = randomUUID();
  await assert.rejects(ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET }), { code: "__simulated_crash__" });
  assert.equal(calls, 1);
  const after = await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  assert.equal(after.state, "unknown");
  assert.equal(calls, 1);
});

test("missing keyring with existing DB fails closed and does not regenerate", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-ledger-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateDir = path.join(directory, "state");
  const ledger = openOperationLedger({ stateDir, adapter: new MockNetworkManagerAdapter(), initialProvisioning: true });
  ledger.close();
  const { unlink } = await import("node:fs/promises");
  await unlink(path.join(stateDir, "hmac-keyring.json"));
  assert.throws(
    () => openOperationLedger({ stateDir, adapter: new MockNetworkManagerAdapter() }),
    { code: "identity_unavailable" },
  );
});

test("retention moves terminal records to tombstones and tombstone blocks reuse", async (t) => {
  let now = 1_700_000_000_000;
  const adapter = new MockNetworkManagerAdapter();
  const { ledger } = await makeLedger(t, { adapter, now: () => now });
  const operationId = randomUUID();
  const begun = await ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET });
  const nativeId = ledger.repository.getOperation(ledger.deviceEpoch, operationId).nativeOperationId;
  await adapter.completeOperation(nativeId);
  const completed = await ledger.refreshOperation(operationId);
  assert.equal(completed.state, "completed");
  assert.equal(begun.state, "in_progress");

  now += 8 * 24 * 60 * 60 * 1000;
  assert.equal(ledger.sweepExpired(), 1);
  assert.throws(() => ledger.getOperation(operationId), { code: "operation_unknown" });
  await assert.rejects(
    ledger.beginConnect({ operationId, ssid: "Example-Home", password: SECRET }),
    { code: "operation_unknown" },
  );
  // A fresh operation id is accepted after the slot was released by completion.
  const fresh = await ledger.beginConnect({ operationId: randomUUID(), ssid: "Example-Home", password: SECRET });
  assert.equal(fresh.state, "in_progress");
});

test("tombstone capacity blocks new unique operations but not known repeats", async (t) => {
  const { ledger } = await makeLedger(t, { maxTombstones: 1 });
  const knownId = randomUUID();
  await ledger.beginConnect({ operationId: knownId, ssid: "Example-Home", password: SECRET });
  ledger.repository.transaction(() => {
    ledger.repository.insertTombstone(ledger.deviceEpoch, randomUUID(), ledger.now());
  });
  await assert.rejects(
    ledger.beginConnect({ operationId: randomUUID(), ssid: "Example-Home", password: SECRET }),
    { code: "ledger_unavailable" },
  );
  const repeat = await ledger.beginConnect({ operationId: knownId, ssid: "Example-Home", password: SECRET });
  assert.equal(repeat.operationId, knownId);
});

test("canonical fingerprint excludes requestId and field order", () => {
  const epoch = randomUUID();
  const op = randomUUID();
  const a = canonicalConnectBytes({ deviceEpoch: epoch, operationId: op, ssid: "Example-Home", password: SECRET, requestId: randomUUID() });
  const b = canonicalConnectBytes({ password: SECRET, ssid: "Example-Home", operationId: op, deviceEpoch: epoch });
  assert.deepEqual(a, b);
  const c = canonicalConnectBytes({ deviceEpoch: epoch, operationId: op, ssid: "Example-Home", password: "different-secret" });
  assert.equal(fingerprintsEqual(hmacSha256(Buffer.from("k"), a), hmacSha256(Buffer.from("k"), c)), false);
});
