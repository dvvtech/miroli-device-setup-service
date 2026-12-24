export class HelperClient {
  constructor(transport) { this.transport = transport; }

  getIdentity() {
    return this.transport.request("get-identity", {}, { deviceEpoch: null });
  }

  #request(operation, payload = {}) {
    // No durable device epoch exists without the ledger; the helper accepts
    // a null epoch for every operation.
    return this.transport.request(operation, payload, { deviceEpoch: null });
  }

  getStatus() { return this.#request("get-status"); }
  async scanWifi() { return (await this.#request("scan-wifi")).networks; }
  ensureSetupProfile(payload) { return this.#request("ensure-setup-profile", payload); }
  tryConnect(credentials) { return this.#request("try-connect", credentials); }
}
