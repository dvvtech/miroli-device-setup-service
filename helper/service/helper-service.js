import { encodeHelperResponse, parseHelperRequest } from "../protocol/helper-protocol.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

const MUTATIONS = new Set(["ensure-setup-profile", "begin-connect", "rollback"]);

export class HelperService {
  #seenRequestIds = new Set();
  constructor({ adapter, ledger = null, allowMockRollbackForTests = false } = {}) {
    if (!adapter) throw new TypeError("adapter is required");
    this.adapter = adapter;
    this.ledger = ledger;
    this.allowMockRollbackForTests = allowMockRollbackForTests;
  }

  async handle(payload) {
    let requestId;
    let deviceEpoch = null;
    try {
      const request = parseHelperRequest(payload);
      requestId = request.requestId;
      deviceEpoch = this.ledger?.deviceEpoch ?? null;
      // Short-lived transport replay cache only; operation-level idempotency
      // is provided by the durable ledger, never by this cache.
      if (this.#seenRequestIds.has(requestId)) return encodeHelperResponse({ requestId, deviceEpoch, error: "invalid_request" });
      this.#seenRequestIds.add(requestId);
      if (this.#seenRequestIds.size > 2048) this.#seenRequestIds.delete(this.#seenRequestIds.values().next().value);

      if (request.operation !== "get-identity" && this.ledger) {
        if (!request.deviceEpoch) return encodeHelperResponse({ requestId, deviceEpoch, error: "invalid_device_epoch" });
        if (request.deviceEpoch !== this.ledger.deviceEpoch) {
          return encodeHelperResponse({ requestId, deviceEpoch, error: "device_epoch_mismatch" });
        }
      }

      if (request.operation === "rollback" && (!this.allowMockRollbackForTests || !(this.adapter instanceof MockNetworkManagerAdapter))) {
        return encodeHelperResponse({ requestId, deviceEpoch, error: "radio_mutations_disabled" });
      }
      if (MUTATIONS.has(request.operation) && request.operation !== "rollback"
          && !(this.adapter instanceof MockNetworkManagerAdapter)) {
        return encodeHelperResponse({ requestId, deviceEpoch, error: "radio_mutations_disabled" });
      }

      let result;
      switch (request.operation) {
        case "get-identity":
          result = { deviceEpoch: this.ledger?.deviceEpoch ?? null, resetPhase: "not_requested" };
          break;
        case "get-status": result = await this.adapter.getStatus(); break;
        case "scan-wifi": result = { networks: await this.adapter.scanWifi() }; break;
        case "ensure-setup-profile": result = await this.adapter.ensureSetupProfile(request.payload); break;
        case "begin-connect": {
          if (!this.ledger) return encodeHelperResponse({ requestId, deviceEpoch, error: "ledger_unavailable" });
          result = await this.ledger.beginConnect(request.payload);
          break;
        }
        case "operation-status": {
          result = this.ledger
            ? await this.ledger.refreshOperation(request.payload.operationId)
            : await this.#legacyStatus(request.payload.operationId);
          break;
        }
        case "rollback": {
          if (!this.ledger) return encodeHelperResponse({ requestId, deviceEpoch, error: "ledger_unavailable" });
          result = await this.ledger.rollback(request.payload.operationId);
          break;
        }
        default:
          return encodeHelperResponse({ requestId, deviceEpoch, error: "unknown_operation" });
      }
      return encodeHelperResponse({ requestId, deviceEpoch: this.ledger?.deviceEpoch ?? deviceEpoch, result });
    } catch (error) {
      if (requestId) return encodeHelperResponse({ requestId, deviceEpoch, error: error?.code });
      return null;
    }
  }

  async #legacyStatus(operationId) {
    const status = await this.adapter.getOperationStatus(operationId);
    return { operationId, state: status.state, ...(status.ipv4Address ? { ipv4Address: status.ipv4Address } : {}), ...(status.error ? { error: status.error } : {}) };
  }
}
