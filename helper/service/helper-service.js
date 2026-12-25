import { encodeHelperResponse, parseHelperRequest } from "../protocol/helper-protocol.js";
import { sanitizeSetupModeStatus } from "../setup-mode/status-snapshot.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

const MUTATIONS = new Set(["ensure-setup-profile", "try-connect"]);

function connectError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// SMC policy codes → legacy wire codes (existing SAFE_ERROR_CODES only).
function mapSmcConnectDenial(code) {
  switch (code) {
    case "recovery_failed_latched":
    case "connect_in_progress":
    case "invalid_state_transition":
    case "setup_ap_not_active":
      return connectError("connect_busy");
    case "facts_unavailable":
    case "network_manager_unavailable":
      return connectError("network_manager_unavailable");
    default:
      return connectError("operation_failed");
  }
}

export class HelperService {
  #seenRequestIds = new Set();
  #getSetupModeStatus;
  #setupController;
  #smcAcceptanceMs;
  constructor({
    adapter, logger = null, getSetupModeStatus = null,
    // Stage 2C unified connect path: when the production entrypoint wires
    // the SMC here (capability ON + MIROLI_ENABLE_TRY_CONNECT=1), legacy
    // try-connect is executed by SMC.connectWifi() instead of the bare
    // adapter. Web gains NO enter/exit through this — only connect.
    setupController = null,
    // Stage 2C-R1 (F1): bounded wait for PROVEN acceptance only. Expiry
    // is an honest operation_timeout refusal — never accepted:true.
    smcConnectAcceptanceMs = 2_000,
  } = {}) {
    if (!adapter) throw new TypeError("adapter is required");
    if (getSetupModeStatus !== null && typeof getSetupModeStatus !== "function") {
      throw new TypeError("getSetupModeStatus must be a function or null");
    }
    if (setupController !== null
        && (typeof setupController.connectWifiAccepted !== "function"
          || typeof setupController.getSetupModeStatus !== "function")) {
      throw new TypeError("setupController requires connectWifiAccepted()/getSetupModeStatus()");
    }
    if (!Number.isFinite(smcConnectAcceptanceMs) || smcConnectAcceptanceMs <= 0) {
      throw new RangeError("Invalid SMC connect acceptance timing");
    }
    this.adapter = adapter;
    this.logger = logger;
    // Stage 2B preparation for Stage 2C: optional read-only SMC status
    // provider. Absent (capability OFF) → setup_controller_unavailable.
    // This legacy surface never gains enter/exit mutations.
    this.#getSetupModeStatus = getSetupModeStatus;
    this.#setupController = setupController;
    this.#smcAcceptanceMs = smcConnectAcceptanceMs;
  }

  async handle(payload) {
    let requestId;
    let deviceEpoch = null;
    try {
      const request = parseHelperRequest(payload);
      requestId = request.requestId;
      deviceEpoch = request.deviceEpoch ?? null;
      // Short-lived transport replay cache only; there is no durable
      // operation journal and no operation-level idempotency.
      if (this.#seenRequestIds.has(requestId)) return encodeHelperResponse({ requestId, deviceEpoch, error: "invalid_request" });
      this.#seenRequestIds.add(requestId);
      if (this.#seenRequestIds.size > 2048) this.#seenRequestIds.delete(this.#seenRequestIds.values().next().value);

      if (MUTATIONS.has(request.operation) && request.operation !== "try-connect"
          && !(this.adapter instanceof MockNetworkManagerAdapter)) {
        return encodeHelperResponse({ requestId, deviceEpoch, error: "radio_mutations_disabled" });
      }

      let result;
      switch (request.operation) {
        case "get-identity":
          result = { deviceEpoch: null, resetPhase: "not_requested" };
          break;
        case "get-status": result = await this.adapter.getStatus(); break;
        case "get-setup-mode-status": {
          if (!this.#getSetupModeStatus) {
            return encodeHelperResponse({ requestId, deviceEpoch, error: "setup_controller_unavailable" });
          }
          // Sanitized here, not trusted: only whitelisted SMC snapshot
          // fields (plus the reconciled flag) may cross this wire.
          const snapshot = await this.#getSetupModeStatus();
          result = {
            ...sanitizeSetupModeStatus(snapshot),
            reconciled: snapshot?.reconciled === true,
          };
          break;
        }
        case "scan-wifi": result = { networks: await this.adapter.scanWifi() }; break;
        case "ensure-setup-profile": result = await this.adapter.ensureSetupProfile(request.payload); break;
        case "try-connect": {
          const { ssid, password, security } = request.payload;
          if (this.#setupController) {
            // Stage 2C: the ONE radio-mutation path when the capability
            // is on. SMC owns single-flight/policy/latch/generation
            // confirmation; this returns as soon as the attempt is
            // accepted (see #tryConnectViaSetupController) — the HTTP
            // 202 contract is preserved and the physical outcome is
            // learned through the existing get-status reconciliation.
            result = await this.#tryConnectViaSetupController({ ssid, password, security });
            break;
          }
          // Legacy: tryConnect starts the attempt in the background and
          // returns as soon as it is accepted; connect_busy /
          // radio_mutations_disabled propagate as wire errors.
          // Credentials stay inside this process and are never logged.
          if (typeof this.adapter.tryConnect !== "function") {
            return encodeHelperResponse({ requestId, deviceEpoch, error: "radio_mutations_disabled" });
          }
          result = await this.adapter.tryConnect({ ssid, password, security });
          // Stage 2C-R1 (F2): bind the acceptance to its generation when
          // the adapter exposes it. Reservation increments the generation
          // synchronously inside tryConnect, so this read is the accepted
          // attempt's generation. Best-effort: adapters without status
          // generation keep the legacy { accepted: true } shape.
          if (result?.accepted === true && typeof this.adapter.getStatus === "function") {
            try {
              const status = await this.adapter.getStatus();
              if (Number.isInteger(status?.connectGeneration)) {
                result = { accepted: true, connectGeneration: status.connectGeneration };
              }
            } catch { /* keep legacy shape */ }
          }
          break;
        }
        default:
          return encodeHelperResponse({ requestId, deviceEpoch, error: "unknown_operation" });
      }
      return encodeHelperResponse({ requestId, deviceEpoch, result });
    } catch (error) {
      if (requestId) return encodeHelperResponse({ requestId, deviceEpoch, error: error?.code });
      return null;
    }
  }

  // Stage 2C-R1 (F1) strict acceptance contract:
  //   { accepted: true, connectGeneration } is returned ONLY after the
  //   SMC reports a proven beginConnect (accepted === true with that
  //   generation). A refusal before begin (busy / policy / latch /
  //   unavailable / invalid) propagates as a wire error. If acceptance
  //   cannot be proven within smcConnectAcceptanceMs the answer is an
  //   honest operation_timeout refusal — never accepted:true.
  //
  //   Stage 2C-R2 (F4) deadline behaviour is phase-aware
  //   (token.beginCalled is set by the SMC in the same synchronous tick
  //   that invokes beginConnect):
  //   - deadline expires BEFORE begin was invoked: the token is
  //     cancelled, guaranteeing beginConnect will never run for this
  //     attempt (SMC checks it atomically before invoking). Safe
  //     refusal — no late radio effect can follow; a retry may start
  //     a fresh attempt.
  //   - deadline expires AFTER begin was invoked but before its result
  //     is known: outcome honestly UNKNOWN → connect_outcome_unknown,
  //     never a false "did not begin". The SMC keeps the operation
  //     under its single-flight slot to settlement (concurrent retry
  //     rejects busy); the generation-bound outcome is adopted via
  //     get-status once it lands.
  //   - acceptance resolves (proven begin): accepted + generation.
  //   Abandoning the wait never cancels an already-begun operation.
  async #tryConnectViaSetupController(credentials) {
    const token = { cancelled: false, beginCalled: false };
    const acceptance = this.#setupController.connectWifiAccepted(credentials, { acceptanceToken: token });
    acceptance.catch(() => {}); // abandoned-by-deadline rejections stay handled
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(ACCEPTANCE_TIMEOUT), this.#smcAcceptanceMs);
    });
    try {
      const begun = await Promise.race([acceptance, deadline]);
      return { accepted: true, connectGeneration: begun.generation };
    } catch (error) {
      if (error === ACCEPTANCE_TIMEOUT) {
        if (token.beginCalled) throw connectError("connect_outcome_unknown");
        token.cancelled = true;
        throw connectError("operation_timeout");
      }
      if (error?.code === "acceptance_cancelled") throw connectError("operation_timeout");
      if (error?.code === "connect_busy" || error?.code === "operation_busy" || error?.code === "stale_operation") {
        throw connectError("connect_busy");
      }
      if (error?.code === "radio_mutations_disabled") throw error;
      throw mapSmcConnectDenial(error?.code);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

const ACCEPTANCE_TIMEOUT = Symbol("smc-connect-acceptance-timeout");
