import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";
import { FrameDecoder } from "../../helper/protocol/frame-decoder.js";
import { encodeHelperRequest, parseHelperRequest, encodeHelperResponse, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HelperService } from "../../helper/service/helper-service.js";
import { openOperationLedger } from "../../helper/ledger/operation-ledger.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

async function makeService(t, adapter = new MockNetworkManagerAdapter()) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-helper-service-"));
  const ledger = openOperationLedger({ stateDir: path.join(directory, "state"), adapter, initialProvisioning: true });
  t.after(async () => { try { ledger.close(); } catch { /* ignore */ } await rm(directory, { recursive: true, force: true }); });
  return { service: new HelperService({ adapter, ledger }), ledger, directory };
}

test("frame decoder handles fragmentation and multiple frames", () => {
  const first = encodeFrame(Buffer.from("one"));
  const second = encodeFrame(Buffer.from("two"));
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(Buffer.concat([first.subarray(3), second])), [Buffer.from("one"), Buffer.from("two")]);
});

test("frame decoder rejects empty and oversized frames", () => {
  assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 0])), { code: "invalid_frame" });
  assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0, 0x40, 1])), { code: "frame_too_large" });
  assert.throws(() => encodeFrame(Buffer.alloc(16 * 1024 + 1)), { code: "frame_too_large" });
});

test("wire protocol v2 strictly validates UTF-8, operation, fields and epoch", () => {
  const uuid = randomUUID();
  const epoch = randomUUID();
  assert.deepEqual(parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: epoch, operation: "get-status" })), {
    version: 2, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {},
  });
  assert.deepEqual(parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: null, operation: "get-identity" })), {
    version: 2, requestId: uuid, deviceEpoch: null, operation: "get-identity", payload: {},
  });
  assert.throws(() => parseHelperRequest(Buffer.from([0xff])), { code: "invalid_request" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 9, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {} }))), { code: "unsupported_version" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 1, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {} }))), { code: "unsupported_version" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: epoch, operation: "shell", payload: {} }))), { code: "unknown_operation" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {}, extra: true }))), { code: "invalid_request" });
  assert.throws(() => parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: null, operation: "get-status" })), { code: "invalid_device_epoch" });
});

test("response validates UUID correlation and error shape", () => {
  const id = randomUUID();
  const epoch = randomUUID();
  assert.deepEqual(parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, result: { available: true } }), id), { available: true });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, result: {} }), randomUUID()), { code: "invalid_response" });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, error: "scan_failed" }), id), { code: "scan_failed" });
  assert.throws(() => parseHelperResponse(Buffer.from(JSON.stringify({ version: 2, requestId: id, deviceEpoch: epoch, ok: false, error: { code: "arbitrary" } })), id), { code: "invalid_response" });
  assert.throws(() => parseHelperResponse(Buffer.from(JSON.stringify({ version: 1, requestId: id, ok: true, result: {} })), id), { code: "invalid_response" });
});

test("helper rejects a repeated requestId according to its bounded deduplication policy", async (t) => {
  const { service, ledger } = await makeService(t);
  const request = encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: ledger.deviceEpoch, operation: "get-status" });
  const first = JSON.parse((await service.handle(request)).toString("utf8"));
  const duplicate = JSON.parse((await service.handle(request)).toString("utf8"));
  assert.equal(first.ok, true);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "invalid_request");
});

test("parallel duplicates execute a side effect once; the bounded cache evicts oldest IDs", async (t) => {
  const adapter = new MockNetworkManagerAdapter();
  let connectCalls = 0;
  const beginConnect = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { connectCalls += 1; return beginConnect(...args); };
  const { service, ledger } = await makeService(t, adapter);
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, deviceEpoch: ledger.deviceEpoch, operation: "begin-connect", payload: { operationId: randomUUID(), ssid: "Example-Home", password: "synthetic-test-secret" } });
  const parallel = await Promise.all([service.handle(request), service.handle(request)]);
  assert.equal(parallel.map((item) => JSON.parse(item.toString("utf8")).ok).filter(Boolean).length, 1);
  assert.equal(connectCalls, 1);

  const firstId = randomUUID();
  await service.handle(encodeHelperRequest({ requestId: firstId, deviceEpoch: ledger.deviceEpoch, operation: "get-status" }));
  for (let index = 0; index < 2048; index += 1) {
    await service.handle(encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: ledger.deviceEpoch, operation: "get-status" }));
  }
  const evicted = JSON.parse((await service.handle(encodeHelperRequest({ requestId: firstId, deviceEpoch: ledger.deviceEpoch, operation: "get-status" }))).toString("utf8"));
  assert.equal(evicted.ok, true);
});

test("requestId cache is process-local and resets with helper restart", async (t) => {
  const { service, ledger, directory } = await makeService(t);
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, deviceEpoch: ledger.deviceEpoch, operation: "get-status" });
  await service.handle(request);
  const restartedLedger = openOperationLedger({ stateDir: path.join(directory, "state"), adapter: new MockNetworkManagerAdapter() });
  const restartedProcess = new HelperService({ adapter: new MockNetworkManagerAdapter(), ledger: restartedLedger });
  const response = JSON.parse((await restartedProcess.handle(request)).toString("utf8"));
  assert.equal(response.ok, true);
  restartedLedger.close();
});
