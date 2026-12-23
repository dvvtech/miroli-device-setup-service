import { createNetworkManagerAdapter } from "../network/create-network-manager-adapter.js";
import { SetupSessionManager } from "../setup/session-manager.js";
import { SetupStateMachine } from "../setup/state-machine.js";
import { createSetupServer } from "./api-server.js";

const adapter = createNetworkManagerAdapter({ mode: process.env.MIROLI_NETWORK_ADAPTER ?? "mock" });
const stateMachine = new SetupStateMachine();
const server = createSetupServer({
  adapter,
  sessions: new SetupSessionManager(),
  stateMachine,
  listenerGate: false,
  setupMode: false,
  radioGate: false,
});

console.log("Device Setup Service skeleton loaded; HTTP listener is disabled by default.");
await server.stopListener();
