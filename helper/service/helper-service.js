import { encodeHelperResponse, parseHelperRequest } from "../protocol/helper-protocol.js";
import { MockNetworkManagerAdapter } from "../../src/network/mock-network-manager-adapter.js";

const MUTATIONS = new Set(["ensure-setup-profile", "begin-connect", "rollback"]);

export class HelperService {
  #seenRequestIds = new Set();
  constructor({ adapter, allowMockRollbackForTests = false } = {}) {
    if (!adapter) throw new TypeError("adapter is required");
    this.adapter = adapter;
    this.allowMockRollbackForTests = allowMockRollbackForTests;
  }

  async handle(payload) {
    let requestId;
    try {
      const request = parseHelperRequest(payload);
      requestId = request.requestId;
      if (this.#seenRequestIds.has(requestId)) return encodeHelperResponse({ requestId, error: "invalid_request" });
      this.#seenRequestIds.add(requestId);
      if (this.#seenRequestIds.size > 2048) this.#seenRequestIds.delete(this.#seenRequestIds.values().next().value);
      if (request.operation === "rollback" && (!this.allowMockRollbackForTests || !(this.adapter instanceof MockNetworkManagerAdapter))) {
        return encodeHelperResponse({ requestId, error: "radio_mutations_disabled" });
      }
      if (MUTATIONS.has(request.operation) && request.operation !== "rollback"
          && !(this.adapter instanceof MockNetworkManagerAdapter)) {
        return encodeHelperResponse({ requestId, error: "radio_mutations_disabled" });
      }
      let result;
      switch (request.operation) {
        case "get-status": result = await this.adapter.getStatus(); break;
        case "scan-wifi": result = { networks: await this.adapter.scanWifi() }; break;
        case "ensure-setup-profile": result = await this.adapter.ensureSetupProfile(request.payload); break;
        case "begin-connect": result = await this.adapter.beginConnect(request.payload); break;
        case "operation-status": result = await this.adapter.getOperationStatus(request.payload.operationId); break;
        case "rollback": result = await this.adapter.rollback(request.payload.operationId); break;
      }
      return encodeHelperResponse({ requestId, result });
    } catch (error) {
      if (requestId) return encodeHelperResponse({ requestId, error: error?.code });
      return null;
    }
  }
}
