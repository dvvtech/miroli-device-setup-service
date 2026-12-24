import { randomUUID } from "node:crypto";
import { NetworkManagerAdapter } from "./network-manager-adapter.js";

export class UnixSocketNetworkManagerAdapter extends NetworkManagerAdapter {
  constructor(helperClient) { super(); this.helperClient = helperClient; }
  getStatus() { return this.helperClient.getStatus(); }
  scanWifi() { return this.helperClient.scanWifi(); }
  ensureSetupProfile(payload) { return this.helperClient.ensureSetupProfile(payload); }
  beginConnect(payload) {
    return this.helperClient.beginConnect({ ...payload, operationId: payload.operationId ?? randomUUID() });
  }
  getOperationStatus(operationId) { return this.helperClient.getOperationStatus(operationId); }
  rollback(operationId) { return this.helperClient.rollback(operationId); }
}
