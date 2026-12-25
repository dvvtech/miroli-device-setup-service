// Stage 2B §5: legacy Helper IPC gains ONLY a read-only SMC status
// operation (preparation for Stage 2C). get-status contract is unchanged
// and enter/exit do not exist on this surface.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HelperService } from "../../helper/service/helper-service.js";
import { encodeHelperRequest, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";

function stubAdapter() {
  return {
    getStatus: async () => ({ available: true, connecting: false }),
    scanWifi: async () => [],
  };
}

async function legacyCall(service, operation, payload = {}) {
  const requestId = randomUUID();
  const frame = await service.handle(
    encodeHelperRequest({ requestId, operation, payload }),
  );
  assert.ok(frame, "expected a response frame");
  return parseHelperResponse(frame, requestId);
}

test("get-setup-mode-status is unavailable when the capability is OFF (no provider)", async () => {
  const service = new HelperService({ adapter: stubAdapter() });
  await assert.rejects(legacyCall(service, "get-setup-mode-status"), { code: "setup_controller_unavailable" });
});

test("get-setup-mode-status returns the sanitized SMC snapshot when provided", async () => {
  const service = new HelperService({
    adapter: stubAdapter(),
    getSetupModeStatus: () => ({
      state: "SETUP_ACTIVE",
      changedAt: 123,
      operation: { id: 3, type: "enter", credential: "synthetic-only" },
      lastErrorCode: null,
      reconciled: true,
    }),
  });
  const status = await legacyCall(service, "get-setup-mode-status");
  assert.equal(status.state, "SETUP_ACTIVE");
  assert.equal(status.reconciled, true);
  assert.deepEqual(status.operation, { id: 3, type: "enter" });
});

test("a secret-shaped field from the provider can never cross the legacy wire", async () => {
  const service = new HelperService({
    adapter: stubAdapter(),
    getSetupModeStatus: () => ({ state: "NORMAL", password: "synthetic-test-secret" }),
  });
  const status = await legacyCall(service, "get-setup-mode-status");
  assert.equal(status.state, "NORMAL");
  assert.equal("password" in status, false);
  assert.equal(JSON.stringify(status).includes("synthetic-test-secret"), false);
});

test("enter/exit do not exist on the legacy surface", async () => {
  const service = new HelperService({
    adapter: stubAdapter(),
    getSetupModeStatus: () => ({ state: "NORMAL" }),
  });
  for (const operation of ["enter-setup-mode", "exit-setup-mode"]) {
    const requestId = randomUUID();
    const frame = await service.handle(Buffer.from(JSON.stringify({
      version: 2, requestId, deviceEpoch: null, operation, payload: {},
    }), "utf8"));
    // Unknown operations fail parsing before a response id exists:
    // HelperService returns null and the socket server drops the client.
    assert.equal(frame, null, `${operation} must be unknown on legacy IPC`);
  }
});

test("legacy get-status contract is unchanged", async () => {
  const service = new HelperService({ adapter: stubAdapter() });
  assert.deepEqual(await legacyCall(service, "get-status"), { available: true, connecting: false });
});
