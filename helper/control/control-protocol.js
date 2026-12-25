// Privileged control IPC wire protocol (Stage 2B, D12).
//
// Deliberately separate from the legacy Helper protocol: a tiny,
// bounded, mutation-only surface on its own socket. A request is exactly
//   { version: 1, id: <uuid>, operation: <cmd>, payload: {} }
// with an EMPTY payload object — extra fields of any kind (including any
// Wi-Fi credential-shaped field) are rejected before dispatch. Responses
// carry no secrets: the only result shape is the SMC status snapshot.
//
// Frame size is additionally bounded by the shared frame codec
// (MAX_HELPER_FRAME_BYTES); this protocol enforces a far smaller limit.

import { sanitizeSetupModeStatus } from "../setup-mode/status-snapshot.js";

export const CONTROL_PROTOCOL_VERSION = 1;
export const MAX_CONTROL_FRAME_BYTES = 4 * 1024;

export const CONTROL_OPERATIONS = Object.freeze([
  "get-setup-mode-status",
  "enter-setup-mode",
  "exit-setup-mode",
]);

const OPERATION_SET = new Set(CONTROL_OPERATIONS);

// Error codes that may cross this wire. SMC policy/controller codes,
// adapter latch/unavailability codes, and this layer's own codes. Anything
// else collapses to "operation_failed" — error text never crosses.
export const CONTROL_ERROR_CODES = new Set([
  "invalid_request",
  "invalid_json",
  "unsupported_version",
  "unknown_operation",
  "setup_controller_not_ready",
  "setup_controller_unavailable",
  "operation_busy",
  "operation_failed",
  // SMC policy / controller codes
  "recovery_failed_latched",
  "recovery_failed",
  "facts_unavailable",
  "network_manager_unavailable",
  "connect_in_progress",
  "state_facts_mismatch",
  "invalid_state_transition",
  "setup_ap_not_active",
  "stale_operation",
  "activation_unconfirmed",
  "deactivation_unconfirmed",
  "activation_failed",
  "deactivation_failed",
  "recovery_unconfirmed",
  "connect_unconfirmed",
  "connect_outcome_unknown",
  "connect_failed",
  // Adapter codes that can surface unchanged
  "radio_mutations_disabled",
  "setup_ap_unavailable",
  "setup_ap_ambiguous",
  "operation_timeout",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export class ControlProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ControlProtocolError";
    this.code = code;
  }
}

export function parseControlRequest(payload) {
  const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (buffer.length === 0) throw new ControlProtocolError("invalid_request", "Control request is empty");
  if (buffer.length > MAX_CONTROL_FRAME_BYTES) {
    throw new ControlProtocolError("invalid_request", "Control request exceeds the configured limit");
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { throw new ControlProtocolError("invalid_request", "Control request is not valid UTF-8"); }
  let raw;
  try { raw = JSON.parse(text); }
  catch { throw new ControlProtocolError("invalid_json", "Control request is not valid JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ControlProtocolError("invalid_request", "Control request has an invalid structure");
  }
  if (raw.version !== CONTROL_PROTOCOL_VERSION) {
    throw new ControlProtocolError("unsupported_version", "Control protocol version is not supported");
  }
  if (Object.keys(raw).sort().join(",") !== "id,operation,payload,version") {
    throw new ControlProtocolError("invalid_request", "Control request has an invalid structure");
  }
  if (!UUID_RE.test(raw.id ?? "")) {
    throw new ControlProtocolError("invalid_request", "Control request id must be a UUID");
  }
  if (!OPERATION_SET.has(raw.operation)) {
    throw new ControlProtocolError("unknown_operation", "Control operation is not allowed");
  }
  if (!raw.payload || typeof raw.payload !== "object" || Array.isArray(raw.payload)
      || Object.keys(raw.payload).length !== 0) {
    // Empty payload by construction: no parameters exist on this surface,
    // so no credential or option can be smuggled through it.
    throw new ControlProtocolError("invalid_request", "Control payload must be an empty object");
  }
  return { version: CONTROL_PROTOCOL_VERSION, id: String(raw.id).toLowerCase(), operation: raw.operation };
}

// Best-effort request-id recovery for error responses: when a request is
// malformed in some other respect (unknown operation, extra fields), a
// syntactically valid UUID id still lets us answer with a wire error
// instead of dropping the connection. Nothing about the unvalidated
// request beyond the id is trusted. Returns null when no valid id exists.
export function tryExtractControlRequestId(payload) {
  try {
    const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    if (buffer.length === 0 || buffer.length > MAX_CONTROL_FRAME_BYTES) return null;
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (raw && typeof raw === "object" && !Array.isArray(raw) && UUID_RE.test(raw.id ?? "")) {
      return String(raw.id).toLowerCase();
    }
  } catch { /* no trustworthy id */ }
  return null;
}

export function encodeControlResponse({ id, result, error, reconciled } = {}) {
  if (!UUID_RE.test(id ?? "")) {
    throw new ControlProtocolError("invalid_response", "Control response id is invalid");
  }
  const idOut = String(id).toLowerCase();
  let response;
  if (error) {
    response = {
      version: CONTROL_PROTOCOL_VERSION,
      id: idOut,
      ok: false,
      error: { code: CONTROL_ERROR_CODES.has(error) ? error : "operation_failed" },
    };
  } else {
    response = {
      version: CONTROL_PROTOCOL_VERSION,
      id: idOut,
      ok: true,
      result: { ...sanitizeSetupModeStatus(result), reconciled: reconciled === true },
    };
  }
  const frame = Buffer.from(JSON.stringify(response), "utf8");
  if (frame.byteLength > MAX_CONTROL_FRAME_BYTES) {
    throw new ControlProtocolError("invalid_response", "Control response exceeds the configured limit");
  }
  return frame;
}

export function encodeControlRequest({ id, operation, payload = {} } = {}) {
  const json = Buffer.from(JSON.stringify({
    version: CONTROL_PROTOCOL_VERSION, id, operation, payload,
  }), "utf8");
  parseControlRequest(json);
  return json;
}

export function parseControlResponse(payload, expectedId) {
  let response;
  try { response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
  catch { throw new ControlProtocolError("invalid_response", "Control response is malformed"); }
  if (!response || typeof response !== "object" || Array.isArray(response)
      || response.version !== CONTROL_PROTOCOL_VERSION || response.id !== expectedId
      || typeof response.ok !== "boolean") {
    throw new ControlProtocolError("invalid_response", "Control response structure is invalid");
  }
  const expected = response.ok ? ["id", "ok", "result", "version"] : ["error", "id", "ok", "version"];
  if (Object.keys(response).sort().join(",") !== expected.sort().join(",")) {
    throw new ControlProtocolError("invalid_response", "Control response contains unsupported fields");
  }
  if (response.ok) return response.result;
  if (!response.error || typeof response.error !== "object" || Array.isArray(response.error)
      || Object.keys(response.error).join(",") !== "code"
      || !CONTROL_ERROR_CODES.has(response.error.code)) {
    throw new ControlProtocolError("invalid_response", "Control error response is invalid");
  }
  throw new ControlProtocolError(response.error.code, "Control operation failed");
}

// Map any thrown value to a wire-safe code (no message, no stage leakage).
export function controlErrorCodeOf(error) {
  if (error && typeof error.code === "string" && CONTROL_ERROR_CODES.has(error.code)) return error.code;
  return "operation_failed";
}
