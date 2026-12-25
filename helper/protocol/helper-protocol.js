import { validateWifiCredentials, validateSsid } from "../../src/setup/wifi-credentials.js";

export const HELPER_PROTOCOL_VERSION = 1;
export const HELPER_PROTOCOL_V2 = 2;
export const MAX_HELPER_FRAME_BYTES = 16 * 1024;

const ALLOWED_OPERATIONS = new Set([
  "get-identity",
  "get-status",
  "scan-wifi",
  "ensure-setup-profile",
  "try-connect",
  // Stage 2B: read-only SMC status preparation for Stage 2C. This legacy
  // surface gains NO enter/exit mutation — those exist only on the
  // separate privileged control IPC. `get-status` is unchanged.
  "get-setup-mode-status",
]);

const SAFE_ERROR_CODES = new Set([
  "invalid_request",
  "unsupported_security",
  "security_mismatch",
  "network_manager_unavailable",
  "scan_failed",
  "network_not_found",
  "wrong_password",
  "ipv4_not_obtained",
  "connection_failed",
  "connect_busy",
  "operation_not_found",
  "operation_in_progress",
  "radio_mutations_disabled",
  "helper_unavailable",
  "unknown_operation",
  "idempotency_conflict",
  "operation_unknown",
  "invalid_operation_state",
  "invalid_device_epoch",
  "device_epoch_mismatch",
  "identity_unavailable",
  "operation_outcome_unknown",
  "operation_timeout",
  "unsupported_version",
  "invalid_response",
  "reset_confirmation_required",
  "reset_confirmation_invalid",
  "reset_confirmation_expired",
  "reset_confirmation_cooldown",
  "reset_recovery_required",
  "setup_controller_unavailable",
  "setup_controller_not_ready",
  // Stage 2C-R2 (F4): acceptance deadline expired after beginConnect
  // was invoked but before its result was known — honest uncertainty,
  // never a claim that the attempt did not begin.
  "connect_outcome_unknown",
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
    "get-identity": [],
    "get-status": [],
    "scan-wifi": [],
    "get-setup-mode-status": [],
    "ensure-setup-profile": ["ssid", "security"],
    "try-connect": ["ssid", "password", "security"],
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
    } else if (operation === "try-connect") {
      validateWifiCredentials(payload);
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

// Stage 2.2.3.2 wire format v2 (contract §6). Legacy helpers above remain
// available to the existing in-process mock tests; socket traffic is v2 only,
// with no fallback to v1. Envelope: {version:2, requestId, deviceEpoch,
// operation, payload}; get-identity is the only operation that may carry
// deviceEpoch: null.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function parseHelperRequest(payload) {
  const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (buffer.length === 0) throw new HelperProtocolError("invalid_request", "Helper request is empty");
  if (buffer.length > MAX_HELPER_FRAME_BYTES) throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { throw new HelperProtocolError("invalid_request", "Helper request is not valid UTF-8"); }
  let raw;
  try { raw = JSON.parse(text); } catch { throw new HelperProtocolError("invalid_json", "Helper frame is not valid JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HelperProtocolError("invalid_request", "Helper request has an invalid structure");
  }
  if (raw.version !== HELPER_PROTOCOL_V2) {
    throw new HelperProtocolError("unsupported_version", "Helper protocol version is not supported");
  }
  if (Object.keys(raw).sort().join(",") !== "deviceEpoch,operation,payload,requestId,version") {
    throw new HelperProtocolError("invalid_request", "Helper request has an invalid structure");
  }
  if (!UUID_RE.test(raw.requestId ?? "")) {
    throw new HelperProtocolError("invalid_request", "Helper request id must be a UUID");
  }
  if (!ALLOWED_OPERATIONS.has(raw.operation) && raw.operation !== "get-identity") {
    throw new HelperProtocolError("unknown_operation", "Helper operation is not allowed");
  }
  if (raw.operation === "get-identity") {
    if (raw.deviceEpoch !== null) throw new HelperProtocolError("invalid_device_epoch", "get-identity requires a null deviceEpoch");
  } else if (raw.deviceEpoch !== null && !UUID_RE.test(raw.deviceEpoch ?? "")) {
    // No durable device epoch exists; null is the norm,
    // a UUID is still accepted for wire compatibility but never verified.
    throw new HelperProtocolError("invalid_device_epoch", "deviceEpoch must be a UUID or null");
  }
  if (!raw.payload || typeof raw.payload !== "object" || Array.isArray(raw.payload)) {
    throw new HelperProtocolError("invalid_request", "Helper payload must be an object");
  }
  validateV2Payload(raw.operation, raw.payload);
  return {
    version: HELPER_PROTOCOL_V2,
    requestId: raw.requestId.toLowerCase(),
    deviceEpoch: raw.deviceEpoch ? String(raw.deviceEpoch).toLowerCase() : null,
    operation: raw.operation,
    payload: raw.payload,
  };
}

function validateV2Payload(operation, payload) {
  const allowedFields = {
    "get-identity": [],
    "get-status": [],
    "scan-wifi": [],
    "get-setup-mode-status": [],
    "ensure-setup-profile": ["ssid", "security"],
    "try-connect": ["ssid", "password", "security"],
  }[operation];
  if (!allowedFields || Object.keys(payload).some((key) => !allowedFields.includes(key))) {
    throw new HelperProtocolError("invalid_request", "Helper payload contains unsupported fields");
  }
  try {
    if (operation === "ensure-setup-profile") {
      validateSsid(payload.ssid);
      if (!["WPA2", "WPA3"].includes(payload.security)) throw new Error("unsupported security mode");
    } else if (operation === "try-connect") {
      validateWifiCredentials({ ssid: payload.ssid, password: payload.password, security: payload.security });
    }
  } catch {
    throw new HelperProtocolError("invalid_request", "Helper payload validation failed");
  }
}

export function encodeHelperRequest({ requestId, deviceEpoch = null, operation, payload = {} }) {
  const json = Buffer.from(JSON.stringify({ version: HELPER_PROTOCOL_V2, requestId, deviceEpoch, operation, payload }), "utf8");
  parseHelperRequest(json);
  return json;
}

export function encodeHelperResponse({ requestId, deviceEpoch = null, result, error }) {
  if (!UUID_RE.test(requestId ?? "")) {
    throw new HelperProtocolError("invalid_response", "Helper response id is invalid");
  }
  if (deviceEpoch !== null && !UUID_RE.test(deviceEpoch ?? "")) {
    throw new HelperProtocolError("invalid_response", "Helper response deviceEpoch is invalid");
  }
  if (!error) assertResponseHasNoSecretFields(result);
  const requestIdOut = String(requestId).toLowerCase();
  const response = error
    ? { version: HELPER_PROTOCOL_V2, requestId: requestIdOut, deviceEpoch: deviceEpoch ? String(deviceEpoch).toLowerCase() : null, ok: false, error: { code: SAFE_ERROR_CODES.has(error) ? error : "operation_failed" } }
    : { version: HELPER_PROTOCOL_V2, requestId: requestIdOut, deviceEpoch: deviceEpoch ? String(deviceEpoch).toLowerCase() : null, ok: true, result: result ?? null };
  return Buffer.from(JSON.stringify(response), "utf8");
}

export function parseHelperResponse(payload, expectedRequestId) {
  let response;
  try { response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
  catch { throw new HelperProtocolError("invalid_response", "Helper response is malformed"); }
  if (!response || typeof response !== "object" || Array.isArray(response)
      || response.version !== HELPER_PROTOCOL_V2 || response.requestId !== expectedRequestId
      || typeof response.ok !== "boolean") throw new HelperProtocolError("invalid_response", "Helper response structure is invalid");
  const expected = response.ok ? ["deviceEpoch", "ok", "requestId", "result", "version"] : ["deviceEpoch", "error", "ok", "requestId", "version"];
  if (Object.keys(response).sort().join(",") !== expected.sort().join(",")) throw new HelperProtocolError("invalid_response", "Helper response contains unsupported fields");
  if (response.deviceEpoch !== null && !UUID_RE.test(response.deviceEpoch ?? "")) {
    throw new HelperProtocolError("invalid_response", "Helper response deviceEpoch is invalid");
  }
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
