import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedHelperOperations,
  MAX_HELPER_FRAME_BYTES,
  parseHelperFrame,
  serializeHelperMessage,
  serializeHelperResponse,
} from "../../helper/protocol/helper-protocol.js";

test("helper protocol serializes and parses allowlisted requests", () => {
  const frame = serializeHelperMessage({ version: 1, id: "scan-1", operation: "scan-wifi" });
  assert.deepEqual(parseHelperFrame(frame), { version: 1, id: "scan-1", operation: "scan-wifi", payload: {} });
  assert.ok(allowedHelperOperations().includes("try-connect"));
  assert.equal(allowedHelperOperations().includes("begin-connect"), false);
});

test("helper protocol rejects unknown operations and unsupported fields", () => {
  assert.throws(() => parseHelperFrame(JSON.stringify({ version: 1, id: "x", operation: "run-shell" })), { code: "unknown_operation" });
  assert.throws(() => parseHelperFrame(JSON.stringify({ version: 1, id: "x", operation: "scan-wifi", payload: { command: "id" } })), { code: "invalid_request" });
  assert.throws(() => parseHelperFrame(JSON.stringify({ version: 1, id: "x", operation: "scan-wifi", password: "synthetic-test-secret" })), { code: "invalid_request" });
  assert.throws(() => serializeHelperMessage({ version: 1, id: "x", operation: "scan-wifi", token: "synthetic-test-token" }), { code: "invalid_request" });
});

test("helper protocol limits UTF-8 frame size", () => {
  assert.throws(() => parseHelperFrame(Buffer.alloc(MAX_HELPER_FRAME_BYTES + 1, 0x61)), { code: "frame_too_large" });
});

test("helper protocol validates credential requests without exposing them in responses", () => {
  const password = "synthetic-test-secret";
  const request = parseHelperFrame(serializeHelperMessage({
    version: 1,
    id: "connect-1",
    operation: "try-connect",
    payload: { ssid: "Example-Home", password, security: "WPA2-PSK" },
  }));
  assert.equal(request.payload.password, password);
  assert.throws(() => serializeHelperResponse({ id: "connect-1", result: { password } }), { code: "secret_in_response" });
  const safe = serializeHelperResponse({ id: "connect-1", result: { accepted: true } });
  assert.equal(safe.toString("utf8").includes(password), false);
});

test("helper response rejects every secret field at top level and nested in objects or arrays", () => {
  for (const field of ["password", "passphrase", "psk", "token", "cookie", "secret"]) {
    assert.throws(() => serializeHelperResponse({ id: "field-1", result: { [field]: "synthetic-only" } }), { code: "secret_in_response" }, `top-level ${field}`);
    assert.throws(() => serializeHelperResponse({ id: "field-2", result: { nested: { [field]: "synthetic-only" } } }), { code: "secret_in_response" }, `nested ${field}`);
    assert.throws(() => serializeHelperResponse({ id: "field-3", result: { items: [{ [field]: "synthetic-only" }] } }), { code: "secret_in_response" }, `array ${field}`);
  }
});

test("helper response allows ordinary operationId and non-secret fields", () => {
  const frame = serializeHelperResponse({
    id: "op-1",
    result: { operationId: "operation-123", state: "connecting", attemptCount: 1 },
  });
  assert.equal(JSON.parse(frame.toString("utf8")).result.operationId, "operation-123");
  assert.throws(() => serializeHelperResponse({ id: "op-2", result: { sessionToken: "synthetic-only" } }), { code: "secret_in_response" });
  assert.throws(() => serializeHelperResponse({ id: "op-3", result: { pskValue: "synthetic-only" } }), { code: "secret_in_response" });
});
