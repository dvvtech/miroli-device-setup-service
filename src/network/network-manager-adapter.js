export class NetworkManagerAdapter {
  async getStatus() {
    throw new Error("getStatus() is not implemented");
  }

  // NOTE: no getSetupModeStatus() here by design (Stage 2C-R5): legacy
  // adapters genuinely lack the SMC API, and callers distinguish that
  // architecture absence from an SMC-backed adapter whose IPC failed.
  // Only UnixSocketNetworkManagerAdapter (Helper-backed) defines it.

  async scanWifi() {
    throw new Error("scanWifi() is not implemented");
  }

  async ensureSetupProfile() {
    throw new Error("ensureSetupProfile() is not implemented");
  }

  async tryConnect() {
    throw new Error("tryConnect() is not implemented");
  }

  async beginConnect() {
    throw new Error("beginConnect() is not implemented");
  }

  async getOperationStatus() {
    throw new Error("getOperationStatus() is not implemented");
  }

  async rollback() {
    throw new Error("rollback() is not implemented");
  }
}
