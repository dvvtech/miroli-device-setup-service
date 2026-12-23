export class HelperClient {
  constructor(transport) { this.transport = transport; }
  getStatus() { return this.transport.request("get-status"); }
  async scanWifi() { return (await this.transport.request("scan-wifi")).networks; }
  ensureSetupProfile(payload) { return this.transport.request("ensure-setup-profile", payload); }
  beginConnect(payload) { return this.transport.request("begin-connect", payload); }
  getOperationStatus(operationId) { return this.transport.request("operation-status", { operationId }); }
  rollback(operationId) { return this.transport.request("rollback", { operationId }); }
}
