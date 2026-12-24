import { NetworkManagerAdapter } from "./network-manager-adapter.js";

export class UnixSocketNetworkManagerAdapter extends NetworkManagerAdapter {
  constructor(helperClient) { super(); this.helperClient = helperClient; }
  getStatus() { return this.helperClient.getStatus(); }
  scanWifi() { return this.helperClient.scanWifi(); }
  ensureSetupProfile(payload) { return this.helperClient.ensureSetupProfile(payload); }
  tryConnect(credentials) { return this.helperClient.tryConnect(credentials); }
}
