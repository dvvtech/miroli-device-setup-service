import { MockNetworkManagerAdapter, MOCK_SCENARIOS } from "../network/mock-network-manager-adapter.js";
import { SetupSessionManager } from "../setup/session-manager.js";
import { SetupStateMachine } from "../setup/state-machine.js";
import { createSetupServer } from "./api-server.js";

const scenario = process.env.MIROLI_MOCK_SCENARIO ?? "success";
if (!MOCK_SCENARIOS.includes(scenario)) {
  throw new Error("MIROLI_MOCK_SCENARIO is not a supported mock scenario");
}

const stateMachine = new SetupStateMachine({ initialState: "SETUP_READY" });
const server = createSetupServer({
  adapter: new MockNetworkManagerAdapter({ scenario }),
  sessions: new SetupSessionManager(),
  stateMachine,
  listenerGate: true,
  setupMode: true,
  radioGate: false,
  host: "192.168.4.1",
  loopbackTestHost: "127.0.0.1",
  port: Number(process.env.MIROLI_MOCK_PORT ?? 4173),
  allowedHosts: ["127.0.0.1", "localhost"],
});

const address = await server.startListener();
console.log(`Mock setup UI listening on http://127.0.0.1:${address.port}`);
console.log(`Mock scenario: ${scenario}; radio mutations are disabled.`);

const shutdown = async () => {
  await server.stopListener();
  process.exitCode = 0;
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
