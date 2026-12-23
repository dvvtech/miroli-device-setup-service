import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";
import { FrameDecoder } from "../../helper/protocol/frame-decoder.js";
import { encodeHelperRequest, parseHelperRequest, encodeHelperResponse, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";
import { HelperService } from "../../helper/service/helper-service.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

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

test("wire protocol strictly validates UTF-8, operation and fields", () => {
  const uuid = randomUUID();
  assert.deepEqual(parseHelperRequest(encodeHelperRequest({ requestId: uuid, operation: "get-status" })), {
    version: 1, requestId: uuid, operation: "get-status", payload: {},
  });
  assert.throws(() => parseHelperRequest(Buffer.from([0xff])), { code: "invalid_request" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 9, requestId: uuid, operation: "get-status", payload: {} }))), { code: "unsupported_version" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 1, requestId: uuid, operation: "shell", payload: {} }))), { code: "unknown_operation" });
  assert.throws(() => parseHelperRequest(Buffer.from(JSON.stringify({ version: 1, requestId: uuid, operation: "get-status", payload: {}, extra: true }))), { code: "invalid_request" });
});

test("response validates UUID correlation and error shape", () => {
  const id = randomUUID();
  assert.deepEqual(parseHelperResponse(encodeHelperResponse({ requestId: id, result: { available: true } }), id), { available: true });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, result: {} }), randomUUID()), { code: "invalid_response" });
  assert.throws(() => parseHelperResponse(encodeHelperResponse({ requestId: id, error: "scan_failed" }), id), { code: "scan_failed" });
  assert.throws(() => parseHelperResponse(Buffer.from(JSON.stringify({ version: 1, requestId: id, ok: false, error: { code: "arbitrary" } })), id), { code: "invalid_response" });
});

test("helper rejects a repeated requestId according to its bounded deduplication policy", async () => {
  const service = new HelperService({ adapter: new MockNetworkManagerAdapter() });
  const request = encodeHelperRequest({ requestId: randomUUID(), operation: "get-status" });
  const first = JSON.parse((await service.handle(request)).toString("utf8"));
  const duplicate = JSON.parse((await service.handle(request)).toString("utf8"));
  assert.equal(first.ok, true);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, "invalid_request");
});

test("parallel duplicates execute a side effect once; the bounded cache evicts oldest IDs", async () => {
  const adapter = new MockNetworkManagerAdapter();
  let connectCalls = 0;
  const beginConnect = adapter.beginConnect.bind(adapter);
  adapter.beginConnect = async (...args) => { connectCalls += 1; return beginConnect(...args); };
  const service = new HelperService({ adapter });
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, operation: "begin-connect", payload: { ssid: "Example-Home", password: "synthetic-test-secret" } });
  const parallel = await Promise.all([service.handle(request), service.handle(request)]);
  assert.equal(parallel.map((item) => JSON.parse(item.toString("utf8")).ok).filter(Boolean).length, 1);
  assert.equal(connectCalls, 1);

  const firstId = randomUUID();
  await service.handle(encodeHelperRequest({ requestId: firstId, operation: "get-status" }));
  for (let index = 0; index < 2048; index += 1) {
    await service.handle(encodeHelperRequest({ requestId: randomUUID(), operation: "get-status" }));
  }
  const evicted = JSON.parse((await service.handle(encodeHelperRequest({ requestId: firstId, operation: "get-status" }))).toString("utf8"));
  assert.equal(evicted.ok, true);
});

test("requestId cache is process-local and resets with helper restart", async () => {
  const requestId = randomUUID();
  const request = encodeHelperRequest({ requestId, operation: "get-status" });
  const firstProcess = new HelperService({ adapter: new MockNetworkManagerAdapter() });
  await firstProcess.handle(request);
  const restartedProcess = new HelperService({ adapter: new MockNetworkManagerAdapter() });
  const response = JSON.parse((await restartedProcess.handle(request)).toString("utf8"));
  assert.equal(response.ok, true);
});
