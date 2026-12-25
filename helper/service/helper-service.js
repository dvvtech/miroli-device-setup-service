import { encodeHelperResponse, parseHelperRequest } from "../protocol/helper-protocol.js";
import { sanitizeSetupModeStatus } from "../setup-mode/status-snapshot.js";
import { evaluateConnect, normalizeFacts } from "../setup-mode/policy.js";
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
  #smcPollMs;
  #smcConnectInFlight = null; // { promise } while an SMC connect runs
  constructor({
    adapter, logger = null, getSetupModeStatus = null,
    // Stage 2C unified connect path: when the production entrypoint wires
    // the SMC here (capability ON + MIROLI_ENABLE_TRY_CONNECT=1), legacy
    // try-connect is executed by SMC.connectWifi() instead of the bare
    // adapter. Web gains NO enter/exit through this — only connect.
    setupController = null,
    smcConnectAcceptanceMs = 2_000,
    smcConnectPollMs = 10,
  } = {}) {
    if (!adapter) throw new TypeError("adapter is required");
    if (getSetupModeStatus !== null && typeof getSetupModeStatus !== "function") {
      throw new TypeError("getSetupModeStatus must be a function or null");
    }
    if (setupController !== null
        && (typeof setupController.connectWifi !== "function"
          || typeof setupController.getSetupModeStatus !== "function"
          || typeof adapter.getFacts !== "function")) {
      throw new TypeError("setupController requires connectWifi()/getSetupModeStatus() and adapter.getFacts()");
    }
    if (!Number.isFinite(smcConnectAcceptanceMs) || smcConnectAcceptanceMs < 0
        || !Number.isFinite(smcConnectPollMs) || smcConnectPollMs <= 0) {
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
    this.#smcPollMs = smcConnectPollMs;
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

  // Acceptance semantics mirror the legacy adapter path (which reserves
  // its generation synchronously): preflight with the SMC's own pure
  // connect policy on fresh facts + SMC status, then start
  // SMC.connectWifi() in the background and accept only when the attempt
  // is provably in flight — the adapter connect generation advanced
  // (beginConnect happened inside the SMC), the connect settled, or a
  // bounded acceptance window expired without a rejection. A rejection
  // before any generation advance is a refusal (busy/latch/unavailable)
  // and propagates as a wire error; a later physical outcome (connected /
  // failed / recovery_failed) is reported through the existing
  // get-status fields, never through this response. The physical
  // operation is never held open by this HTTP/IPC request.
  async #tryConnectViaSetupController(credentials) {
    if (this.#smcConnectInFlight) throw connectError("connect_busy");
    const controller = this.#setupController;

    let facts;
    try {
      facts = normalizeFacts(await this.adapter.getFacts());
    } catch {
      throw connectError("network_manager_unavailable");
    }
    const decision = evaluateConnect({ state: controller.getSetupModeStatus().state, facts });
    if (!decision.allowed) throw mapSmcConnectDenial(decision.code);
    const generationBefore = facts.connectGeneration;

    const promise = controller.connectWifi(credentials);
    const entry = { promise };
    this.#smcConnectInFlight = entry;
    let settledError = null;
    let settledOk = false;
    promise.then(
      () => { settledOk = true; },
      (error) => { settledError = error; },
    ).finally(() => {
      if (this.#smcConnectInFlight === entry) this.#smcConnectInFlight = null;
    });
    // The background operation's physical settlement is observed via
    // get-status; swallow here so a late rejection is never unhandled.
    promise.catch(() => {});

    const deadline = Date.now() + this.#smcAcceptanceMs;
    for (;;) {
      if (settledOk) return { accepted: true };
      if (settledError) {
        // A refusal that arrived after the attempt physically began
        // (generation advanced) is an in-flight attempt's outcome, not
        // an acceptance refusal: it surfaces via get-status instead.
        const generation = await this.#connectGenerationOrNull();
        if (generation !== null && generation !== generationBefore) return { accepted: true };
        throw settledError?.code === "connect_busy" || settledError?.code === "operation_busy"
          ? connectError("connect_busy")
          : mapSmcConnectDenial(settledError?.code);
      }
      if (Date.now() >= deadline) return { accepted: true };
      const generation = await this.#connectGenerationOrNull();
      if (generation !== null && generation !== generationBefore) return { accepted: true };
      await new Promise((resolve) => setTimeout(resolve, this.#smcPollMs));
    }
  }

  async #connectGenerationOrNull() {
    try {
      const facts = await this.adapter.getFacts();
      return Number.isInteger(facts?.connectGeneration) ? facts.connectGeneration : null;
    } catch {
      return null;
    }
  }
}
