import { MockNetworkManagerAdapter, MOCK_SCENARIOS } from "../../src/network/mock-network-manager-adapter.js";
import { NetworkManagerDbusAdapter } from "../network/network-manager-dbus-adapter.js";
import { HelperService } from "./helper-service.js";
import { UnixSocketServer } from "./unix-socket-server.js";
import { SetupModeController } from "../setup-mode/controller.js";
import { SetupModeControlService } from "../control/setup-mode-control-service.js";
import {
  isSetupControllerGateOpen, resolveSetupControlSocketPath,
} from "./setup-controller-gate.js";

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
// Stage 2B: separate capability gate (default OFF). Opening it enables
// explicit Setup AP enter/exit through the SMC only; it deliberately does
// NOT imply try-connect (unchanged, independent gate above) and never
// activates the Setup AP by itself.
const setupControllerEnabled = isSetupControllerGateOpen(process.env);
if (setupControllerEnabled && adapterMode !== "dbus-next") {
  // Fail closed: the SMC port exists only on the production D-Bus adapter.
  // Refusing to start beats opening a control IPC with no real controller.
  throw new Error("MIROLI_SETUP_CONTROLLER_GATE requires MIROLI_NM_ADAPTER=dbus-next");
}
const setupControlSocketPath = setupControllerEnabled
  ? resolveSetupControlSocketPath(process.env, { legacySocketPath: socketPath })
  : null;
const adapter = adapterMode === "dbus-next"
  ? new NetworkManagerDbusAdapter({
      enableTryConnect: tryConnectEnabled,
      enableSetupModeMutations: setupControllerEnabled,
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
// Stage 2B: exactly one SMC per Helper process, created only when the
// capability gate is open. When OFF, no controller exists and no control
// socket is opened; legacy behaviour is unchanged.
const setupController = setupControllerEnabled
  ? new SetupModeController({
      adapter,
      logger: (event, fields) => console.log("setup-mode", event, fields),
    })
  : null;
const setupControlService = setupController
  ? new SetupModeControlService({ controller: setupController, logger: (event, fields) => console.log("setup-control", event, fields) })
  : null;
const service = new HelperService({
  adapter,
  logger: console,
  // Read-only SMC status for the Web integration (Stage 2C); the legacy
  // surface has no enter/exit mutation.
  getSetupModeStatus: setupControlService ? () => setupControlService.getStatusSnapshot() : null,
  // Stage 2C unified connect path: legacy try-connect runs through the
  // SMC only when BOTH independent gates are open here (capability and
  // MIROLI_ENABLE_TRY_CONNECT). With either closed the pre-2C adapter
  // path (and its radio_mutations_disabled refusal) is unchanged. Web
  // still cannot enter/exit setup mode — those stay control-IPC only.
  setupController: setupController && tryConnectEnabled ? setupController : null,
});
let shuttingDown = false;
if (setupControlService && adapterMode === "dbus-next") {
  // NM restart: after the adapter's forced reconciliation settles, the
  // SMC re-derives its state from fresh facts (serialized inside the SMC;
  // an in-flight operation is invalidated and drained first). This never
  // activates the AP — derivation is fact-only.
  adapter.setOnNmRecoverySettled(async () => {
    if (shuttingDown) return;
    try {
      await setupControlService.reconcileAndNote();
    } catch (error) {
      console.error(`setup-mode reconciliation after NetworkManager recovery failed closed (code=${error?.code ?? "unknown"})`);
    }
  }, () => setupControlService.noteReconciliationStarted());
}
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
// Stage 2B: SMC startup reconciliation AFTER the adapter's own startup
// reconciliation (facts now include the startup latch outcome) and BEFORE
// any socket opens — so no control command can arrive before the SMC has
// settled. A failure here is fail-closed diagnosable: reconcileAndNote
// marks the attempt settled while the SMC sits in RECOVERY_FAILED and its
// policy denies every mutation.
if (setupControlService) {
  try {
    await setupControlService.reconcileAndNote();
  } catch (error) {
    console.error(`setup-mode startup reconciliation failed closed (code=${error?.code ?? "unknown"}); control mutations denied until facts prove a safe state`);
  }
}
const server = await new UnixSocketServer({ path: socketPath, service, allowedUids, allowedGids }).listen();
// Stage 2B: the privileged control IPC opens only here — capability ON
// and startup reconciliation settled. Root-only: SO_PEERCRED uid 0 AND
// gid 0 (checked before any frame is parsed), socket mode 0600. Web
// (miroli-web) and group miroli-helper membership confer nothing here.
let controlServer = null;
if (setupControlService) {
  controlServer = await new UnixSocketServer({
    path: setupControlSocketPath,
    service: setupControlService,
    allowedUids: [0],
    allowedGids: [0],
    socketMode: 0o600,
    // Stage 2B-R1 (F1): SMC enter/exit legitimately run far longer than
    // the 5s frame-read bound (adapter caller-visible operation timeout
    // is 30s plus confirmation fact reads). The operation wait is still
    // bounded; expiry only abandons the connection, never the physical
    // operation or its slot.
    operationTimeoutMs: 120_000,
  }).listen();
}
const shutdown = async () => {
  shuttingDown = true;
  stopNmWatch();
  if (controlServer) await controlServer.close();
  await server.close();
  // Bounded drain of an in-flight SMC radio operation: its physical
  // NetworkManager calls are not abandoned mid-flight merely because a
  // socket closed. On timeout we still exit; a restart re-derives state
  // from fresh NM facts.
  if (setupController) {
    const deadline = Date.now() + 5000;
    while (setupController.getSetupModeStatus().operation && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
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
