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
