import { MockNetworkManagerAdapter, MOCK_SCENARIOS } from "../../src/network/mock-network-manager-adapter.js";
import { NetworkManagerDbusAdapter } from "../network/network-manager-dbus-adapter.js";
import { openOperationLedger } from "../ledger/operation-ledger.js";
import { HelperService } from "./helper-service.js";
import { UnixSocketServer } from "./unix-socket-server.js";

const socketPath = process.env.MIROLI_HELPER_SOCKET;
const adapterMode = process.env.MIROLI_NM_ADAPTER ?? "mock";
const scenario = process.env.MIROLI_MOCK_SCENARIO ?? "success";
if (!socketPath) throw new Error("MIROLI_HELPER_SOCKET is required");
if (!["mock", "dbus-next"].includes(adapterMode)) throw new Error("Unsupported MIROLI_NM_ADAPTER");
if (adapterMode === "mock" && !MOCK_SCENARIOS.includes(scenario)) throw new Error("Unsupported mock scenario");
const allowedUids = parseIdPolicy(process.env.MIROLI_HELPER_ALLOWED_UIDS, "MIROLI_HELPER_ALLOWED_UIDS");
const allowedGids = parseIdPolicy(process.env.MIROLI_HELPER_ALLOWED_GIDS, "MIROLI_HELPER_ALLOWED_GIDS");
const stateDir = process.env.MIROLI_HELPER_STATE_DIR;
if (!stateDir) throw new Error("MIROLI_HELPER_STATE_DIR is required");
// Stage 2: dbus-next starts read-only (status/scan of cached APs); mutations stay mock-gated in HelperService.
// Stage 3: tryConnect exists in the adapter but is enabled only with
// MIROLI_ENABLE_TRY_CONNECT=1 and is not exposed over the wire protocol yet;
// real radio use additionally requires the separate gate-1B approval.
const tryConnectEnabled = process.env.MIROLI_ENABLE_TRY_CONNECT === "1";
const adapter = adapterMode === "dbus-next"
  ? new NetworkManagerDbusAdapter({
      enableTryConnect: tryConnectEnabled,
      // Stage 4: AP recovery anchor comes from provisioning (file, default
      // /etc/miroli/setup-ap-uuid) or an explicitly provisioned UUID env.
      setupAp: {
        expectedApUuid: process.env.MIROLI_SETUP_AP_UUID || undefined,
        anchorPath: process.env.MIROLI_SETUP_AP_ANCHOR_PATH || "/etc/miroli/setup-ap-uuid",
      },
      logger: console,
    })
  : createMockAdapter(scenario, Number(process.env.MIROLI_MOCK_DELAY_MS ?? 0));
const ledger = openOperationLedger({
  stateDir,
  adapter,
  initialProvisioning: process.env.MIROLI_INITIAL_PROVISIONING === "1",
});
const service = new HelperService({
  adapter,
  ledger,
  allowMockRollbackForTests: process.env.MIROLI_ALLOW_MOCK_ROLLBACK === "1",
});
// Stage 4 (only with the tryConnect flag on; gate 1B still applies to real
// radio use): reconcile current NM facts before accepting requests, then
// re-reconcile by ourselves when NetworkManager restarts — no HTTP needed.
let stopWatchingNm = () => {};
if (adapterMode === "dbus-next" && tryConnectEnabled) {
  try {
    const outcome = await adapter.reconcileOnStartup({
      setupTriggered: process.env.MIROLI_SETUP_TRIGGERED === "1",
    });
    console.warn("startup reconciliation:", JSON.stringify(outcome));
  } catch (error) {
    console.warn("startup reconciliation failed:", error?.code ?? "error");
  }
  stopWatchingNm = adapter.watchForNmRestart(() => {
    adapter.reconcileOnStartup({ setupTriggered: process.env.MIROLI_SETUP_TRIGGERED === "1" })
      .catch((error) => console.warn("post-restart reconciliation failed:", error?.code ?? "error"));
  });
}
const server = await new UnixSocketServer({ path: socketPath, service, allowedUids, allowedGids }).listen();
const shutdown = async () => {
  try { stopWatchingNm(); } catch { /* already stopped */ }
  await server.close(); try { ledger.close(); } catch { /* already closed */ } process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

function createMockAdapter(selectedScenario, delayMs) {
  const adapter = new MockNetworkManagerAdapter({ scenario: selectedScenario });
  if (Number.isFinite(delayMs) && delayMs > 0) {
    const getStatus = adapter.getStatus.bind(adapter);
    adapter.getStatus = async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return getStatus();
    };
  }
  return adapter;
}

function parseIdPolicy(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} is required`);
  const ids = value.split(",").map((part) => Number(part));
  if (ids.length > 64 || ids.some((id) => !Number.isInteger(id) || id < 0 || id > 0xffffffff)) {
    throw new Error(`${name} must be a comma-separated list of numeric IDs`);
  }
  return [...new Set(ids)];
}
