import { MockNetworkManagerAdapter, MOCK_SCENARIOS } from "../../src/network/mock-network-manager-adapter.js";
import { HelperService } from "./helper-service.js";
import { UnixSocketServer } from "./unix-socket-server.js";

const socketPath = process.env.MIROLI_HELPER_SOCKET;
const scenario = process.env.MIROLI_MOCK_SCENARIO ?? "success";
if (!socketPath) throw new Error("MIROLI_HELPER_SOCKET is required");
if (!MOCK_SCENARIOS.includes(scenario)) throw new Error("Unsupported mock scenario");
const service = new HelperService({
  adapter: new MockNetworkManagerAdapter({ scenario }),
  allowMockRollbackForTests: process.env.MIROLI_ALLOW_MOCK_ROLLBACK === "1",
});
const server = await new UnixSocketServer({ path: socketPath, service }).listen();
const shutdown = async () => { await server.close(); process.exit(0); };
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
