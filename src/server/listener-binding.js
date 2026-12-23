export class ListenerBindingPolicy {
  constructor({ apAddress = "192.168.4.1", loopbackTestHost = null } = {}) {
    if (loopbackTestHost && !["127.0.0.1", "::1", "localhost"].includes(loopbackTestHost)) {
      throw new TypeError("Test listener host must be loopback");
    }
    this.apAddress = apAddress;
    this.loopbackTestHost = loopbackTestHost;
  }

  resolve({ setupMode, listenerGate }) {
    if (!setupMode || !listenerGate) return null;
    if (this.loopbackTestHost) {
      return this.loopbackTestHost;
    }
    return this.apAddress;
  }
}
