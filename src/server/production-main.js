import { pathToFileURL } from "node:url";
import { createNetworkManagerAdapter } from "../network/create-network-manager-adapter.js";
import { SetupSessionManager } from "../setup/session-manager.js";
import { SetupStateMachine } from "../setup/state-machine.js";
import { createSetupServer } from "./api-server.js";

const DEFAULT_HOST = "192.168.4.1";
const FORBIDDEN_HOSTS = new Set(["0.0.0.0", "::", "[::]", "localhost"]);

// Production config is fail-closed: every gate defaults to off and the
// listener host must be the specific AP address (never a wildcard, never
// loopback). The loopback test host exists only as an explicit factory
// override for tests, mirroring mock-main.js; parseProductionConfig never
// produces it.
export function parseProductionConfig(env = process.env) {
  const socketPath = typeof env.MIROLI_HELPER_SOCKET === "string" ? env.MIROLI_HELPER_SOCKET.trim() : "";
  if (!socketPath) throw configError("MIROLI_HELPER_SOCKET is required for production mode");

  const host = (typeof env.MIROLI_HTTP_HOST === "string" && env.MIROLI_HTTP_HOST.trim())
    ? env.MIROLI_HTTP_HOST.trim()
    : DEFAULT_HOST;
  assertProductionHost(host);

  let port = 80;
  if (env.MIROLI_HTTP_PORT !== undefined && env.MIROLI_HTTP_PORT !== "") {
    port = Number(env.MIROLI_HTTP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw configError("MIROLI_HTTP_PORT must be an integer between 1 and 65535");
    }
  }

  return Object.freeze({
    socketPath,
    host,
    port,
    listenerGate: env.MIROLI_LISTENER_GATE === "1",
    setupMode: env.MIROLI_SETUP_MODE === "1",
    radioGate: env.MIROLI_RADIO_GATE === "1",
  });
}

function assertProductionHost(host) {
  const lower = host.toLowerCase();
  if (FORBIDDEN_HOSTS.has(lower) || lower.startsWith("127.") || /\s/u.test(host)) {
    throw configError("Production HTTP host must be a specific interface address, not a wildcard or loopback");
  }
}

function configError(message) {
  const error = new Error(message);
  error.code = "invalid_production_config";
  return error;
}

// Builds the production server: existing HTTP routes/sessions/rate limiting
// and gates, but the adapter is ALWAYS the Unix-socket helper adapter — the
// web process never talks to NetworkManager over D-Bus directly and never
// uses a mock. No CORS: UI and API share one origin (allowedHosts=[host]).
export function createProductionServer({
  socketPath,
  host = DEFAULT_HOST,
  port = 80,
  listenerGate = false,
  setupMode = false,
  radioGate = false,
  loopbackTestHost = null,
  logger = null,
} = {}) {
  if (!socketPath) throw configError("MIROLI_HELPER_SOCKET is required for production mode");
  assertProductionHost(host);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw configError("HTTP port must be an integer between 0 and 65535");
  }
  const adapter = createNetworkManagerAdapter({ mode: "unix-socket", socketPath });
  const server = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({ initialState: setupMode ? "SETUP_READY" : "NORMAL" }),
    listenerGate,
    setupMode,
    radioGate,
    host,
    port,
    ...(loopbackTestHost ? { loopbackTestHost, allowedHosts: [loopbackTestHost, "localhost"] } : {}),
    logger,
  });

  let stopped = false;
  return {
    adapter,
    server,
    config: Object.freeze({ socketPath, host, port, listenerGate, setupMode, radioGate, loopbackTestHost }),
    get listening() { return server.listening; },
    async start() {
      // ListenerBindingPolicy (inside createSetupServer) refuses to bind
      // unless both the listener gate and setup mode are on; on the real
      // AP address a bind before the AP exists also fails closed.
      return server.startListener();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      server.server.closeAllConnections?.();
      await server.stopListener();
    },
  };
}

export async function runProductionMain({
  env = process.env,
  log = (line) => console.log(line),
  onSignal = (signal, handler) => process.once(signal, handler),
  exit = (code) => { process.exitCode = code; },
} = {}) {
  const app = createProductionServer(parseProductionConfig(env));
  let shutdownPromise = null;
  const shutdown = () => {
    shutdownPromise ??= app.stop().then(() => exit(0)).catch(() => exit(1));
    return shutdownPromise;
  };
  onSignal("SIGINT", shutdown);
  onSignal("SIGTERM", shutdown);
  try {
    const address = await app.start();
    log(`miroli-setup-web listening on http://${address.address}:${address.port}`);
    return app;
  } catch (error) {
    // ListenerGateError and bind errors (e.g. AP address absent) are safe,
    // credential-free failures: the process exits instead of serving.
    log(`miroli-setup-web not started: ${error?.code ?? error?.name ?? "startup_failed"}`);
    exit(1);
    await app.stop().catch(() => {});
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await runProductionMain();
}
