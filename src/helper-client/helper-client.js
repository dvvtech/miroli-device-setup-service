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
  // Stage 2C: read-only SMC status over the LEGACY helper IPC. There is
  // deliberately no enter/exit here — mode mutations exist only on the
  // privileged control IPC the Web process cannot reach.
  getSetupModeStatus() { return this.#request("get-setup-mode-status"); }
  async scanWifi() { return (await this.#request("scan-wifi")).networks; }
  ensureSetupProfile(payload) { return this.#request("ensure-setup-profile", payload); }
  tryConnect(credentials) { return this.#request("try-connect", credentials); }
}
