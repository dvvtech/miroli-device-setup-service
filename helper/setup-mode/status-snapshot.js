// Whitelist sanitizer for Setup Mode Controller status snapshots.
//
// The wire surface (legacy Helper IPC read-only status and the privileged
// control IPC) must only ever expose these four fields. Anything else on
// the controller's internal snapshot — and any secret-shaped field an
// adapter might smuggle in — is dropped by construction, never forwarded.

const STATES = new Set(["NORMAL", "ENTERING_SETUP", "SETUP_ACTIVE", "CONNECTING", "EXITING_SETUP", "RECOVERY_FAILED"]);

export function sanitizeSetupModeStatus(status) {
  const raw = status && typeof status === "object" && !Array.isArray(status) ? status : {};
  return {
    state: STATES.has(raw.state) ? raw.state : "RECOVERY_FAILED",
    changedAt: Number.isFinite(raw.changedAt) ? raw.changedAt : null,
    operation: raw.operation && typeof raw.operation === "object"
      && Number.isInteger(raw.operation.id)
      && typeof raw.operation.type === "string"
      && ["enter", "exit", "connect"].includes(raw.operation.type)
      ? { id: raw.operation.id, type: raw.operation.type }
      : null,
    lastErrorCode: typeof raw.lastErrorCode === "string" && raw.lastErrorCode.length <= 64
      ? raw.lastErrorCode
      : null,
  };
}
