import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";
import { FrameDecoder } from "../../helper/protocol/frame-decoder.js";
import { encodeHelperRequest, parseHelperRequest, encodeHelperResponse, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

function makeService(adapter = new MockNetworkManagerAdapter()) {
  return { service: new HelperService({ adapter }), adapter };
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

test("wire protocol v2 strictly validates UTF-8, operation and fields; epoch is optional", () => {
  const uuid = randomUUID();
  const epoch = randomUUID();
  assert.deepEqual(parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: epoch, operation: "get-status" })), {
    version: 2, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {},
  });
  assert.deepEqual(parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: null, operation: "get-identity" })), {
    version: 2, requestId: uuid, deviceEpoch: null, operation: "get-identity", payload: {},
  });
  // No durable ledger/epoch: a null epoch is accepted for every operation.
  assert.equal(parseHelperRequest(encodeHelperRequest({ requestId: uuid, deviceEpoch: null, operation: "get-status" })).deviceEpoch, null);
  assert.throws(() => parseHelperRequest(Buffer.from([0xff])), { code: "invalid_request" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 9, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {} }))), { code: "unsupported_version" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 1, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {} }))), { code: "unsupported_version" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: epoch, operation: "shell", payload: {} }))), { code: "unknown_operation" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: epoch, operation: "get-status", payload: {}, extra: true }))), { code: "invalid_request" });
  // The removed ledger-era operations are unknown on the wire.
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: null, operation: "begin-connect", payload: { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" } }))), { code: "unknown_operation" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 2, requestId: uuid, deviceEpoch: null, operation: "operation-status", payload: {} }))), { code: "unknown_operation" });
});

test("wire protocol validates try-connect credentials without an operation id", () => {
  const parsed = parseHelperRequest(encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: null, operation: "try-connect",
    payload: { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" },
  }));
  assert.equal(parsed.operation, "try-connect");
  assert.deepEqual(Object.keys(parsed.payload).sort(), ["password", "security", "ssid"]);
  assert.throws(() => encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: null, operation: "try-connect",
    payload: { ssid: "Example-Home", password: "short", security: "WPA2-PSK" },
  }), { code: "invalid_request" });
  assert.throws(() => encodeHelperRequest({
    requestId: randomUUID(), deviceEpoch: null, operation: "try-connect",
    payload: { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK", operationId: randomUUID() },
  }), { code: "invalid_request" });
});

test("response validates UUID correlation and error shape", () => {
  const id = randomUUID();
  const epoch = randomUUID();
  assert.deepEqual(parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, result: { available: true } }), id), { available: true });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, result: {} }), randomUUID()), { code: "invalid_response" });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: epoch, error: "scan_failed" }), id), { code: "scan_failed" });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, deviceEpoch: null, error: "connect_busy" }), id), { code: "connect_busy" });
  assert.throws(() => parseHelperResponse(Buffer.from(JSON.stringify({ version: 2, requestId: id, deviceEpoch: epoch, ok: false, error: { code: "arbitrary" } })), id), { code: "invalid_response" });
});

test("helper rejects a repeated requestId according to its bounded deduplication policy", async () => {
  const { service } = makeService();
  const request = encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: null, operation: "get-status" });
  const first = JSON.parse((await service.handle(request)).toString("utf8"));
  const duplicate = JSON.parse((await service.handle(request)).toString("utf8"));
  assert.equal(first.ok, true);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "invalid_request");
});

test("parallel duplicates execute a side effect once; the bounded cache evicts oldest IDs", async () => {
  const adapter = new MockNetworkManagerAdapter();
  const { service } = makeService(adapter);
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, deviceEpoch: null, operation: "try-connect", payload: { ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" } });
  const parallel = await Promise.all([service.handle(request), service.handle(request)]);
  assert.equal(parallel.map((item) => JSON.parse(item.toString("utf8")).ok).filter(Boolean).length, 1);
  assert.equal(adapter.tryConnectCount, 1);

  const firstId = randomUUID();
  await service.handle(encodeHelperRequest({ requestId: firstId, deviceEpoch: null, operation: "get-status" }));
  for (let index = 0; index < 2048; index += 1) {
    await service.handle(encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: null, operation: "get-status" }));
  }
  const evicted = JSON.parse((await service.handle(encodeHelperRequest({ requestId: firstId, deviceEpoch: null, operation: "get-status" }))).toString("utf8"));
  assert.equal(evicted.ok, true);
});

test("requestId cache is process-local and resets with helper restart", async () => {
  const { service } = makeService();
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, deviceEpoch: null, operation: "get-status" });
  await service.handle(request);
  const restartedProcess = new HelperService({ adapter: new MockNetworkManagerAdapter() });
  const response = JSON.parse((await restartedProcess.handle(request)).toString("utf8"));
  assert.equal(response.ok, true);
});

test("helper maps a busy try-connect to the connect_busy wire error without leaking credentials", async () => {
  const logs = [];
  const adapter = new MockNetworkManagerAdapter({ connectDelayMs: 50 });
  const service = new HelperService({ adapter, logger: { log: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")) } });
  const password = "synthetic-test-secret";
  const first = encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: null, operation: "try-connect", payload: { ssid: "Example-Home", password, security: "WPA2-PSK" } });
  const second = encodeHelperRequest({ requestId: randomUUID(), deviceEpoch: null, operation: "try-connect", payload: { ssid: "Example-Home", password, security: "WPA2-PSK" } });
  const firstReply = JSON.parse((await service.handle(first)).toString("utf8"));
  assert.equal(firstReply.ok, true);
  // Stage 2C-R1 (F2): acceptance result carries the reserved generation.
  assert.deepEqual(firstReply.result, { accepted: true, connectGeneration: 1 });
  const secondReply = JSON.parse((await service.handle(second)).toString("utf8"));
  assert.equal(secondReply.ok, false);
  assert.equal(secondReply.error.code, "connect_busy");
  assert.equal(adapter.tryConnectCount, 1);
  assert.equal(JSON.stringify(firstReply).includes(password), false);
  assert.equal(JSON.stringify(secondReply).includes(password), false);
  assert.equal(logs.join(" ").includes(password), false);
  await adapter.waitForCurrentAttempt();
  assert.equal(adapter.waitForCurrentAttempt(), null, "mutex released after the attempt settles");
});
