import { encodeHelperResponse, parseHelperRequest } from "../protocol/helper-protocol.js";
import { sanitizeSetupModeStatus } from "../setup-mode/status-snapshot.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

const MUTATIONS = new Set(["ensure-setup-profile", "try-connect"]);

export class HelperService {
  #seenRequestIds = new Set();
  #getSetupModeStatus;
  constructor({ adapter, logger = null, getSetupModeStatus = null } = {}) {
    if (!adapter) throw new TypeError("adapter is required");
    if (getSetupModeStatus !== null && typeof getSetupModeStatus !== "function") {
      throw new TypeError("getSetupModeStatus must be a function or null");
    }
    this.adapter = adapter;
    this.logger = logger;
    // Stage 2B preparation for Stage 2C: optional read-only SMC status
    // provider. Absent (capability OFF) → setup_controller_unavailable.
    // This legacy surface never gains enter/exit mutations.
    this.#getSetupModeStatus = getSetupModeStatus;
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
          // tryConnect starts the attempt in the background and returns as
          // soon as it is accepted; connect_busy / radio_mutations_disabled
          // propagate as wire errors. Credentials stay inside this process
          // and are never logged or echoed.
          if (typeof this.adapter.tryConnect !== "function") {
            return encodeHelperResponse({ requestId, deviceEpoch, error: "radio_mutations_disabled" });
          }
          const { ssid, password, security } = request.payload;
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
}
