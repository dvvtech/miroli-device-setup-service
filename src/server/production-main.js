import { pathToFileURL } from "node:url";
import { createNetworkManagerAdapter } from "../network/create-network-manager-adapter.js";
import { SetupSessionManager } from "../setup/session-manager.js";
import { SetupStateMachine } from "../setup/state-machine.js";
import { createSetupServer } from "./api-server.js";
import { DynamicListenerController, SETUP_AP_ADDRESS } from "./dynamic-listener-controller.js";

const DEFAULT_HOST = "192.168.4.1";
const FORBIDDEN_HOSTS = new Set(["0.0.0.0", "::", "[::]", "localhost"]);

// D10: with any listener gate closed the Web process exits with this
// status (the systemd unit lists it in RestartPreventExitStatus, so a
// gates-off boot stays a clean, visible failure instead of a restart
// loop). This is the same fail-closed outcome the first-launch check
// (D1) expects, only with a dedicated exit code.
export const LISTENER_GATE_EXIT_CODE = 78;

// D10 deferred bind: when both gates are open but the AP address does
// not exist yet, retry the bind with a capped exponential backoff
// (1s, 2s, 4s, then 5s) instead of exiting. The wait performs no radio
// or NetworkManager operations — it only re-attempts the local bind, so
// it can never activate the Setup AP by itself. The total wait is
// deliberately unbounded (the operator may activate the AP much later);
// every other bind error still propagates immediately.
export const DEFAULT_BIND_WAIT_INITIAL_DELAY_MS = 1_000;
export const DEFAULT_BIND_WAIT_MAX_DELAY_MS = 5_000;

function bindWaitAbortedError() {
  const error = new Error("Startup bind wait aborted by shutdown");
  error.code = "startup_aborted";
  return error;
}

function positiveDelay(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Run `attemptBind` until it succeeds. Only a missing bind address
 * (EADDRNOTAVAIL — the AP address is not on any interface yet) is
 * retried, with delays doubling from initialDelayMs up to maxDelayMs.
 * ListenerGateError and every other error propagate immediately.
 * Aborting `signal` (shutdown) rejects promptly with code
 * "startup_aborted" and performs no further attempt.
 */
export async function startWithDeferredBind(attemptBind, {
  initialDelayMs = DEFAULT_BIND_WAIT_INITIAL_DELAY_MS,
  maxDelayMs = DEFAULT_BIND_WAIT_MAX_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  signal = null,
  onRetry = null,
} = {}) {
  let delayMs = positiveDelay(initialDelayMs, DEFAULT_BIND_WAIT_INITIAL_DELAY_MS);
  const capMs = Math.max(delayMs, positiveDelay(maxDelayMs, DEFAULT_BIND_WAIT_MAX_DELAY_MS));
  for (;;) {
    if (signal?.aborted) throw bindWaitAbortedError();
    try {
      return await attemptBind();
    } catch (error) {
      if (error?.code !== "EADDRNOTAVAIL") throw error;
      onRetry?.(error, delayMs);
      await waitForRetryDelay(sleep, delayMs, signal);
      delayMs = Math.min(delayMs * 2, capMs);
    }
  }
}

async function waitForRetryDelay(sleep, delayMs, signal) {
  if (signal?.aborted) throw bindWaitAbortedError();
  if (!signal) {
    await sleep(delayMs);
    return;
  }
  let onAbort;
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(bindWaitAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const sleeping = Promise.resolve().then(() => sleep(delayMs));
  sleeping.catch(() => {}); // a lost race must not surface as unhandled
  try {
    await Promise.race([sleeping, aborted]);
  } catch (error) {
    if (signal.aborted) throw bindWaitAbortedError();
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted) throw bindWaitAbortedError();
}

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
    // Stage 2C: capability gate, exact "1" only, same env name the
    // Helper uses. Web-side semantics are documented in
    // docs/architecture/stage2c-web-integration.md (compatibility table).
    setupControllerGate: env.MIROLI_SETUP_CONTROLLER_GATE === "1",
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
  setupControllerGate = false,
  // Test seam (mirrors loopbackTestHost): inject a fake network adapter
  // instead of the Unix-socket Helper adapter. Production entrypoints
  // never pass this; without it the adapter is ALWAYS the Helper IPC one.
  networkAdapter = null,
  dynamicPollIntervalMs = undefined,
  loopbackTestHost = null,
  logger = null,
  // D10 deferred bind; `false` restores the single-attempt behaviour.
  // Partial overrides: { initialDelayMs, maxDelayMs, sleep }.
  bindWait = undefined,
} = {}) {
  if (!socketPath) throw configError("MIROLI_HELPER_SOCKET is required for production mode");
  assertProductionHost(host);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw configError("HTTP port must be an integer between 0 and 65535");
  }
  const adapter = networkAdapter ?? createNetworkManagerAdapter({ mode: "unix-socket", socketPath });
  // Stage 2C dynamic mode (capability ON): the SMC — not env flags — is
  // the setup-mode authority. The HTTP server is created with both
  // legacy gates internally open so startListener() can be driven by the
  // DynamicListenerController; the operator-facing MIROLI_LISTENER_GATE
  // remains the master switch (checked in start() below), and
  // MIROLI_SETUP_MODE is superseded by SMC state. With the capability
  // OFF this block is inert and legacy semantics are unchanged.
  const dynamic = setupControllerGate === true;
  const server = createSetupServer({
    adapter,
    sessions: new SetupSessionManager(),
    stateMachine: new SetupStateMachine({
      // Dynamic mode: routes are reachable only while bound (AP
      // confirmed), so SETUP_READY is the honest boot state when the
      // operator gate is open; with it closed nothing is reachable.
      initialState: dynamic ? (listenerGate ? "SETUP_READY" : "NORMAL") : (setupMode ? "SETUP_READY" : "NORMAL"),
    }),
    listenerGate: dynamic ? true : listenerGate,
    setupMode: dynamic ? true : setupMode,
    radioGate,
    host,
    port,
    ...(loopbackTestHost ? { loopbackTestHost, allowedHosts: [loopbackTestHost, "localhost"] } : {}),
    logger,
  });
  const dynamicListener = dynamic
    ? new DynamicListenerController({
        getSetupModeStatus: typeof adapter.getSetupModeStatus === "function"
          ? () => adapter.getSetupModeStatus()
          : async () => null,
        getFacts: () => adapter.getStatus(),
        startListener: () => server.startListener(),
        stopListener: () => server.stopListener(),
        isListening: () => server.listening,
        // Facts always describe the AP interface address (192.168.4.1);
        // in loopback test mode only the BIND is redirected. In
        // production a configured host other than the AP address fails
        // the predicate's production pin and never binds.
        expectedApAddress: loopbackTestHost ? SETUP_AP_ADDRESS : host,
        requireProductionApAddress: !loopbackTestHost,
        ...(dynamicPollIntervalMs !== undefined ? { pollIntervalMs: dynamicPollIntervalMs } : {}),
        logger,
      })
    : null;

  const bindWaitOptions = bindWait === false ? null : {
    initialDelayMs: positiveDelay(bindWait?.initialDelayMs, DEFAULT_BIND_WAIT_INITIAL_DELAY_MS),
    maxDelayMs: positiveDelay(bindWait?.maxDelayMs, DEFAULT_BIND_WAIT_MAX_DELAY_MS),
    sleep: typeof bindWait?.sleep === "function"
      ? bindWait.sleep
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  let stopped = false;
  let bindAbortController = null;
  return {
    adapter,
    server,
    dynamicListener,
    config: Object.freeze({
      socketPath, host, port, listenerGate, setupMode, radioGate, loopbackTestHost, setupControllerGate,
    }),
    get listening() { return server.listening; },
    async start() {
      if (dynamic) {
        // Stage 2C: stay alive and let the controller decide. With the
        // operator listener gate closed the controller never binds —
        // and, unlike legacy mode, this is NOT the exit-78 path: the
        // process remains up (diagnostics/polling) with no listener.
        if (listenerGate) dynamicListener.start();
        return server.listening
          ? server.address()
          : { address: loopbackTestHost ?? host, port, listening: false };
      }
      // ListenerBindingPolicy (inside createSetupServer) refuses to bind
      // unless both the listener gate and setup mode are on
      // (ListenerGateError, propagated immediately — never deferred).
      // With both gates open, a still-missing AP address (EADDRNOTAVAIL)
      // is retried with a capped backoff until shutdown aborts the wait
      // or the address appears; no other error is masked or deferred.
      if (!bindWaitOptions) return server.startListener();
      bindAbortController = new AbortController();
      const { signal } = bindAbortController;
      try {
        return await startWithDeferredBind(() => server.startListener(), {
          ...bindWaitOptions,
          signal,
          onRetry: (error, delayMs) => {
            logger?.warn?.("web bind address not available yet; waiting to retry (no radio operation)", { code: error?.code, delayMs });
          },
        });
      } finally {
        if (bindAbortController?.signal === signal) bindAbortController = null;
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (dynamicListener) await dynamicListener.stop();
      // Abort a pending deferred-bind wait so shutdown during the wait
      // rejects start() promptly instead of hanging until the next retry.
      bindAbortController?.abort();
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
  let stopping = false;
  const shutdown = () => {
    stopping = true;
    shutdownPromise ??= app.stop().then(() => exit(0)).catch(() => exit(1));
    return shutdownPromise;
  };
  onSignal("SIGINT", shutdown);
  onSignal("SIGTERM", shutdown);
  try {
    const address = await app.start();
    if (app.config.setupControllerGate) {
      // Dynamic mode: the listener binds/unbinds with SMC-confirmed AP
      // state; "listening" at this instant is not the steady state.
      log(`miroli-setup-web running with dynamic listener (configured http://${address.address}:${address.port}, bound=${app.listening})`);
    } else {
      log(`miroli-setup-web listening on http://${address.address}:${address.port}`);
    }
    return app;
  } catch (error) {
    // Shutdown aborted a pending deferred-bind wait: the shutdown path
    // above owns the exit (0); do not also report a startup failure.
    if (stopping || error?.code === "startup_aborted") {
      await app.stop().catch(() => {});
      return null;
    }
    // Gates closed (ListenerGateError) is the expected fail-closed
    // outcome: exit 78 matches RestartPreventExitStatus in the unit, so
    // systemd keeps the service failed instead of restarting it.
    // Every other startup error (bind conflicts, ...) exits 1 and is
    // eligible for the unit's Restart=on-failure policy. A missing AP
    // address no longer reaches here: it is deferred inside start().
    const exitCode = error?.code === "listener_gate_closed" ? LISTENER_GATE_EXIT_CODE : 1;
    log(`miroli-setup-web not started: ${error?.code ?? error?.name ?? "startup_failed"}`);
    exit(exitCode);
    await app.stop().catch(() => {});
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await runProductionMain();
}
