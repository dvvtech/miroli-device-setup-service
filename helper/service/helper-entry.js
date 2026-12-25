import { MockNetworkManagerAdapter, MOCK_SCENARIOS } from "../../src/network/mock-network-manager-adapter.js";
import { NetworkManagerDbusAdapter } from "../network/network-manager-dbus-adapter.js";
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
// No SQLite Operation Ledger and no helper state directory: connection
// attempts live only in this process (background tryConnect) and in
// NetworkManager's own profiles. Diagnostics go to stdout/stderr (journal).
// Stage 3: tryConnect is exposed over the wire protocol, but for the real
// D-Bus adapter it stays disabled unless MIROLI_ENABLE_TRY_CONNECT=1;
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
      // F3: attempt state lives only in this process; before the socket
      // opens, reconcile with NetworkManager's current facts (verified temp
      // cleanup / strict AP & permanent checks). Failure latches the
      // adapter's retry block fail-closed; the socket still opens so Web
      // can read status, but no connect is accepted until/when safe.
      requireStartupReconciliation: true,
    })
  : createMockAdapter(
      scenario,
      Number(process.env.MIROLI_MOCK_DELAY_MS ?? 0),
      Number(process.env.MIROLI_MOCK_CONNECT_DELAY_MS ?? 0),
    );
const service = new HelperService({ adapter, logger: console });
// D10: watch for NetworkManager (re)appearance BEFORE the first
// reconciliation, so an NM that only comes up after the bounded startup
// readiness deadline (or one restarted later) triggers a fresh client
// and a forced, still-bounded re-reconciliation instead of leaving this
// process startup-blocked forever. The watch never activates the AP.
let stopNmWatch = () => {};
if (adapterMode === "dbus-next") {
  stopNmWatch = adapter.startNmRestartWatch();
}
// F3: reconcile with NetworkManager BEFORE listen() — no request (and no
// connect) can reach the Helper before this completes. reconcileStartupOnce
// never throws; on failure it latches retryBlocked in the adapter.
if (adapterMode === "dbus-next") {
  const startup = await adapter.reconcileStartupOnce();
  if (startup.action === "reconciliation-failed") {
    console.error(`helper startup reconciliation failed closed (code=${startup.errorCode ?? "unknown"}, attempts=${startup.attempts ?? "?"}); connect retry blocked`);
  }
}
const server = await new UnixSocketServer({ path: socketPath, service, allowedUids, allowedGids }).listen();
const shutdown = async () => {
  stopNmWatch();
  await server.close();
  if (typeof adapter.close === "function") adapter.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

function createMockAdapter(selectedScenario, delayMs, connectDelayMs = 0) {
  const adapter = new MockNetworkManagerAdapter({
    scenario: selectedScenario,
    connectDelayMs: Number.isFinite(connectDelayMs) && connectDelayMs > 0 ? connectDelayMs : 0,
  });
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
