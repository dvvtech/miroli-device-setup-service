import { validateWifiCredentials, validateSsid } from "../../src/setup/wifi-credentials.js";

export const HELPER_PROTOCOL_VERSION = 1;
export const MAX_HELPER_FRAME_BYTES = 16 * 1024;

const ALLOWED_OPERATIONS = new Set([
  "get-status",
  "scan-wifi",
  "ensure-setup-profile",
  "begin-connect",
  "operation-status",
  "rollback",
]);

const SAFE_ERROR_CODES = new Set([
  "invalid_request",
  "network_manager_unavailable",
  "scan_failed",
  "network_not_found",
  "wrong_password",
  "ipv4_not_obtained",
  "connection_failed",
  "operation_not_found",
  "operation_in_progress",
  "radio_mutations_disabled",
  "helper_unavailable",
  "unknown_operation",
]);

export class HelperProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HelperProtocolError";
    this.code = code;
  }
}

export function allowedHelperOperations() {
  return [...ALLOWED_OPERATIONS];
}

export function parseHelperFrame(frame) {
  const buffer = Buffer.isBuffer(frame) ? frame : Buffer.from(String(frame), "utf8");
  if (buffer.byteLength > MAX_HELPER_FRAME_BYTES) {
    throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
  }

  let message;
  try {
    message = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new HelperProtocolError("invalid_json", "Helper frame is not valid JSON");
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw new HelperProtocolError("invalid_request", "Helper request must be an object");
  }
  if (Object.keys(message).some((key) => !["version", "id", "operation", "payload"].includes(key))) {
    throw new HelperProtocolError("invalid_request", "Helper request contains unsupported fields");
  }
  if (message.version !== HELPER_PROTOCOL_VERSION) {
    throw new HelperProtocolError("unsupported_version", "Helper protocol version is not supported");
  }
  if (typeof message.id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(message.id)) {
    throw new HelperProtocolError("invalid_request", "Helper request id is invalid");
  }
  if (!ALLOWED_OPERATIONS.has(message.operation)) {
    throw new HelperProtocolError("unknown_operation", "Helper operation is not allowed");
  }

  const payload = message.payload ?? {};
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HelperProtocolError("invalid_request", "Helper payload must be an object");
  }
  validatePayload(message.operation, payload);
  return { version: HELPER_PROTOCOL_VERSION, id: message.id, operation: message.operation, payload };
}

function validatePayload(operation, payload) {
  const allowedFields = {
    "get-status": [],
    "scan-wifi": [],
    "ensure-setup-profile": ["ssid", "security"],
    "begin-connect": ["ssid", "password"],
    "operation-status": ["operationId"],
    rollback: ["operationId"],
  }[operation];

  if (Object.keys(payload).some((key) => !allowedFields.includes(key))) {
    throw new HelperProtocolError("invalid_request", "Helper payload contains unsupported fields");
  }

  try {
    if (operation === "ensure-setup-profile") {
      validateSsid(payload.ssid);
      if (!["WPA2", "WPA3"].includes(payload.security)) {
        throw new Error("unsupported security mode");
      }
    } else if (operation === "begin-connect") {
      validateWifiCredentials(payload);
    } else if (operation === "operation-status" || operation === "rollback") {
      if (typeof payload.operationId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(payload.operationId)) {
        throw new Error("invalid operation id");
      }
    }
  } catch {
    throw new HelperProtocolError("invalid_request", "Helper payload validation failed");
  }
}

export function serializeHelperMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)
      || Object.keys(message).some((key) => !["version", "id", "operation", "payload"].includes(key))) {
    throw new HelperProtocolError("invalid_request", "Helper request contains unsupported fields");
  }
  const normalized = {
    version: HELPER_PROTOCOL_VERSION,
    id: message?.id,
    operation: message?.operation,
    ...(message?.payload !== undefined ? { payload: message.payload } : {}),
  };
  const parsed = parseHelperFrame(Buffer.from(JSON.stringify(normalized), "utf8"));
  const frame = Buffer.from(JSON.stringify(parsed), "utf8");
  if (frame.byteLength > MAX_HELPER_FRAME_BYTES) {
    throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
  }
  return frame;
}

// Stage 2.2.1 wire format. Legacy helpers above remain available to the existing
// in-process mock tests; socket traffic uses requestId exclusively.
export function parseHelperRequest(payload) {
  const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (buffer.length === 0) throw new HelperProtocolError("invalid_request", "Helper request is empty");
  if (buffer.length > MAX_HELPER_FRAME_BYTES) throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { throw new HelperProtocolError("invalid_request", "Helper request is not valid UTF-8"); }
  let raw;
  try { raw = JSON.parse(text); } catch { throw new HelperProtocolError("invalid_json", "Helper frame is not valid JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).sort().join(",") !== "operation,payload,requestId,version") {
    throw new HelperProtocolError("invalid_request", "Helper request has an invalid structure");
  }
  const parsed = parseHelperFrame(Buffer.from(JSON.stringify({ version: raw.version, id: raw.requestId, operation: raw.operation, payload: raw.payload }), "utf8"));
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(parsed.id)) {
    throw new HelperProtocolError("invalid_request", "Helper request id must be a UUID");
  }
  return { version: parsed.version, requestId: parsed.id, operation: parsed.operation, payload: parsed.payload };
}

export function encodeHelperRequest({ requestId, operation, payload = {} }) {
  const json = Buffer.from(JSON.stringify({ version: HELPER_PROTOCOL_VERSION, requestId, operation, payload }), "utf8");
  parseHelperRequest(json);
  return json;
}

export function encodeHelperResponse({ requestId, result, error }) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestId ?? "")) {
    throw new HelperProtocolError("invalid_response", "Helper response id is invalid");
  }
  if (!error) assertResponseHasNoSecretFields(result);
  const response = error
    ? { version: HELPER_PROTOCOL_VERSION, requestId, ok: false, error: { code: SAFE_ERROR_CODES.has(error) ? error : "operation_failed" } }
    : { version: HELPER_PROTOCOL_VERSION, requestId, ok: true, result: result ?? null };
  return Buffer.from(JSON.stringify(response), "utf8");
}

export function parseHelperResponse(payload, expectedRequestId) {
  let response;
  try { response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
  catch { throw new HelperProtocolError("invalid_response", "Helper response is malformed"); }
  if (!response || typeof response !== "object" || Array.isArray(response)
      || response.version !== HELPER_PROTOCOL_VERSION || response.requestId !== expectedRequestId
      || typeof response.ok !== "boolean") throw new HelperProtocolError("invalid_response", "Helper response structure is invalid");
  const expected = response.ok ? ["ok", "requestId", "result", "version"] : ["error", "ok", "requestId", "version"];
  if (Object.keys(response).sort().join(",") !== expected.sort().join(",")) throw new HelperProtocolError("invalid_response", "Helper response contains unsupported fields");
  if (response.ok) {
    assertResponseHasNoSecretFields(response.result);
    return response.result;
  }
  if (!response.error || typeof response.error !== "object" || Array.isArray(response.error)
      || Object.keys(response.error).join(",") !== "code" || !SAFE_ERROR_CODES.has(response.error.code)) {
    throw new HelperProtocolError("invalid_response", "Helper error response is invalid");
  }
  throw new HelperProtocolError(response.error.code, "Helper operation failed");
}

export function serializeHelperResponse({ id, result, error }) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(id)) {
    throw new HelperProtocolError("invalid_request", "Helper response id is invalid");
  }
  if (!error) assertResponseHasNoSecretFields(result);
  const response = error
    ? {
        version: HELPER_PROTOCOL_VERSION,
        id,
        ok: false,
        error: SAFE_ERROR_CODES.has(error) ? error : "operation_failed",
      }
    : { version: HELPER_PROTOCOL_VERSION, id, ok: true, result: result ?? null };
  const frame = Buffer.from(JSON.stringify(response), "utf8");
  if (frame.byteLength > MAX_HELPER_FRAME_BYTES) {
    throw new HelperProtocolError("frame_too_large", "Helper response exceeds the configured limit");
  }
  return frame;
}

function assertResponseHasNoSecretFields(value, depth = 0) {
  if (depth > 8) throw new HelperProtocolError("invalid_response", "Helper response nesting is too deep");
  if (Array.isArray(value)) {
    for (const item of value) assertResponseHasNoSecretFields(item, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (isSecretFieldName(key)) {
      throw new HelperProtocolError("secret_in_response", "Helper response contains a forbidden field");
    }
    assertResponseHasNoSecretFields(nested, depth + 1);
  }
}

function isSecretFieldName(key) {
  if (typeof key !== "string") return false;
  const separated = key
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase();
  return /(?:^|[^a-z0-9])(?:password|passphrase|psk|token|cookie|secret)(?:$|[^a-z0-9])/u.test(separated);
}
