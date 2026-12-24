export class HelperClient {
  #deviceEpoch = null;
  #identityPromise = null;

  constructor(transport) { this.transport = transport; }

  async getIdentity() {
    if (this.#deviceEpoch) return { deviceEpoch: this.#deviceEpoch };
    this.#identityPromise ??= this.transport.request("get-identity", {}, { deviceEpoch: null })
      .then((identity) => { this.#deviceEpoch = identity?.deviceEpoch ?? null; return identity; })
      .finally(() => { this.#identityPromise = null; });
    return this.#identityPromise;
  }

  async #request(operation, payload = {}) {
    if (!this.#deviceEpoch) await this.getIdentity();
    return this.transport.request(operation, payload, { deviceEpoch: this.#deviceEpoch });
  }

  getStatus() { return this.#request("get-status"); }
  async scanWifi() { return (await this.#request("scan-wifi")).networks; }
  ensureSetupProfile(payload) { return this.#request("ensure-setup-profile", payload); }
  beginConnect(payload) { return this.#request("begin-connect", payload); }
  getOperationStatus(operationId) { return this.#request("operation-status", { operationId }); }
  rollback(operationId) { return this.#request("rollback", { operationId }); }
}
