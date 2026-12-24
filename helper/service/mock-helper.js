import { parseHelperFrame, serializeHelperResponse } from "../protocol/helper-protocol.js";

export class MockHelper {
  constructor(adapter) {
    this.adapter = adapter;
  }

  async handle(frame) {
    let request;
    try {
      request = parseHelperFrame(frame);
    } catch (error) {
      return serializeHelperResponse({ id: "invalid", error: error.code ?? "invalid_request" });
    }

    try {
      let result;
      switch (request.operation) {
        case "get-status":
          result = await this.adapter.getStatus();
          break;
        case "scan-wifi":
          result = { networks: await this.adapter.scanWifi() };
          break;
        case "ensure-setup-profile":
          result = await this.adapter.ensureSetupProfile(request.payload);
          break;
        case "try-connect":
          result = await this.adapter.tryConnect(request.payload);
          break;
        default:
          return serializeHelperResponse({ id: request.id, error: "unknown_operation" });
      }
      return serializeHelperResponse({ id: request.id, result });
    } catch (error) {
      return serializeHelperResponse({ id: request.id, error: error.code ?? "operation_failed" });
    }
  }
}
