// Privileged control service (Stage 2B): the ONLY caller of SMC
// enter/exit in the Helper process. It never talks to NetworkManager
// directly — every mutation goes through SetupModeController, which owns
// single-flight serialization, idempotency, latch handling and fresh-fact
// confirmation.
//
// Fail-closed startup contract: mutations (and status) are refused with
// `setup_controller_not_ready` until a startup (or NM-restart)
// reconciliation has settled — successfully, or fail-closed in
// RECOVERY_FAILED, which is diagnosable through get-setup-mode-status.
// The entrypoint only opens the control socket after the startup
// reconciliation attempt, so this guard is defence-in-depth, not the
// primary barrier.

import { sanitizeSetupModeStatus } from "../setup-mode/status-snapshot.js";
import {
  parseControlRequest, encodeControlResponse, controlErrorCodeOf, ControlProtocolError,
  tryExtractControlRequestId,
} from "./control-protocol.js";

export class SetupModeControlService {
  #controller;
  #logger;
  #reconciled = false;
  #revision = 0;

  constructor({ controller, logger = null } = {}) {
    if (!controller
        || typeof controller.enterSetupMode !== "function"
        || typeof controller.exitSetupMode !== "function"
        || typeof controller.getSetupModeStatus !== "function"
        || typeof controller.reconcile !== "function") {
      throw new TypeError("SetupModeControlService requires a SetupModeController");
    }
    this.#controller = controller;
    this.#logger = logger;
  }

  get reconciled() { return this.#reconciled; }

  // Sanitized, secret-free snapshot for both control IPC status and the
  // legacy Helper IPC read-only preparation (Stage 2C).
  getStatusSnapshot() {
    return { ...sanitizeSetupModeStatus(this.#controller.getSetupModeStatus()), reconciled: this.#reconciled };
  }

  noteReconciliationStarted() {
    this.#revision += 1;
    this.#reconciled = false;
  }

  noteReconciliationSettled() {
    this.#reconciled = true;
  }

  // Run one SMC reconciliation and mark it settled however it ends: a
  // thrown facts_unavailable leaves the SMC fail-closed in
  // RECOVERY_FAILED, which is a completed (diagnosable) reconciliation,
  // not a license to accept mutations — the SMC policy denies those.
  async reconcileAndNote() {
    this.noteReconciliationStarted();
    const revision = this.#revision;
    try {
      return await this.#controller.reconcile();
    } finally {
      // A newer owner change may have invalidated this pass while it drained.
      if (revision === this.#revision) this.noteReconciliationSettled();
    }
  }

  async handle(payload) {
    let requestId;
    try {
      const request = parseControlRequest(payload);
      requestId = request.id;
      if (!this.#reconciled) {
        return this.#error(requestId, "setup_controller_not_ready");
      }
      let status;
      switch (request.operation) {
        case "get-setup-mode-status":
          status = this.#controller.getSetupModeStatus();
          break;
        case "enter-setup-mode":
          status = await this.#controller.enterSetupMode();
          break;
        case "exit-setup-mode":
          status = await this.#controller.exitSetupMode();
          break;
        default:
          return this.#error(requestId, "unknown_operation");
      }
      return encodeControlResponse({ id: requestId, result: status, reconciled: this.#reconciled });
    } catch (error) {
      const addressee = requestId ?? tryExtractControlRequestId(payload);
      if (addressee) return this.#error(addressee, controlErrorCodeOf(error));
      // No trustworthy request id at all — the socket server destroys the
      // connection (mirrors the legacy HelperService).
      this.#log("request_rejected", { code: error instanceof ControlProtocolError ? error.code : "invalid_request" });
      return null;
    }
  }

  #error(id, code) {
    return encodeControlResponse({ id, error: code });
  }

  #log(event, fields) {
    try { this.#logger?.(event, fields); } catch { /* logging never breaks control */ }
  }
}
