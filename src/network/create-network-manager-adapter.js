import { MockNetworkManagerAdapter } from "./mock-network-manager-adapter.js";
import { UnixSocketNetworkManagerAdapter } from "./unix-socket-network-manager-adapter.js";
import { HelperClient } from "../helper-client/helper-client.js";
import { UnixSocketClient } from "../helper-client/unix-socket-client.js";

export function createNetworkManagerAdapter({ mode = "mock", socketPath = process.env.MIROLI_HELPER_SOCKET } = {}) {
  if (mode === "mock") return new MockNetworkManagerAdapter();
  if (mode === "unix-socket") {
    if (!socketPath) throw new TypeError("MIROLI_HELPER_SOCKET is required for unix-socket mode");
    return new UnixSocketNetworkManagerAdapter(new HelperClient(new UnixSocketClient({ path: socketPath })));
  }
  throw new TypeError("MIROLI_NETWORK_ADAPTER must be mock or unix-socket");
}
