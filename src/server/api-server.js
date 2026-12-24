import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { HelperProtocolError } from "../../helper/protocol/helper-protocol.js";
import { MockNetworkError, MockNetworkManagerAdapter } from "../network/mock-network-manager-adapter.js";
import { SetupStateTransitionError } from "../setup/state-machine.js";
import { OperationCompletionHandler } from "../setup/operation-completion-handler.js";
import { OperationTracker } from "../setup/operation-tracker.js";
import { validateWifiCredentials } from "../setup/wifi-credentials.js";
import { ListenerBindingPolicy } from "./listener-binding.js";
import { RequestRateLimiter } from "./request-rate-limiter.js";

const WEB_DIR = new URL("../../web/", import.meta.url);
const COOKIE_NAME = "miroli_setup";
const MAX_BODY_BYTES = 16 * 1024;
const SAFE_ERRORS = new Set([
  "invalid_request",
  "invalid_ssid",
  "invalid_password",
  "network_manager_unavailable",
  "scan_failed",
  "network_not_found",
  "wrong_password",
  "ipv4_not_obtained",
  "connection_failed",
  "operation_not_found",
  "operation_in_progress",
  "helper_unavailable",
  "operation_timeout",
  "radio_mutations_disabled",
  "setup_mode_disabled",
  "session_required",
  "invalid_session",
  "rate_limited",
  "operation_failed",
]);

export function createSetupServer({
  adapter,
  sessions,
  stateMachine,
  listenerGate = false,
  setupMode = false,
  radioGate = false,
  allowMockConnectForTests = false,
  allowMockRollbackForTests = false,
  host = "192.168.4.1",
  port = 80,
  loopbackTestHost = null,
  allowedHosts = [host],
  now = () => Date.now(),
  logger = null,
  rateLimiter = new RequestRateLimiter({ now }),
  operationTrackerOptions = {},
} = {}) {
  if (!adapter || !sessions || !stateMachine) {
    throw new TypeError("adapter, sessions and stateMachine are required");
  }
  if ((allowMockConnectForTests || allowMockRollbackForTests) && !(adapter instanceof MockNetworkManagerAdapter)) {
    throw new SetupServerConfigurationError("Mock mutation permissions require MockNetworkManagerAdapter");
  }

  let gate = listenerGate;
  let setupEnabled = setupMode;
  const bindingPolicy = new ListenerBindingPolicy({ apAddress: host, loopbackTestHost });
  const completionHandler = new OperationCompletionHandler({ adapter, stateMachine });
  const operationTracker = new OperationTracker({ ...operationTrackerOptions, adapter, completionHandler, now });
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      request.resume();
      sendJson(response, 500, { error: "operation_failed" });
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  async function handleRequest(request, response) {
    const url = new URL(request.url ?? "/", "http://local.invalid");
    if (!isAllowedHost(request.headers.host, allowedHosts)) {
      request.resume();
      sendJson(response, 421, { error: "operation_failed" });
      return;
    }
    if (!isAllowedOrigin(request.headers.origin, allowedHosts)) {
      request.resume();
      sendJson(response, 403, { error: "operation_failed" });
      return;
    }

    if (url.pathname === "/" && request.method === "GET") {
      if (!setupEnabled) return sendJson(response, 404, { error: "setup_mode_disabled" });
      const html = await readFile(new URL("index.html", WEB_DIR));
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
      });
      response.end(html);
      return;
    }

    if (url.pathname === "/styles.css" && request.method === "GET") {
      return serveStatic(response, "styles.css", "text/css; charset=utf-8");
    }
    if (url.pathname === "/app.js" && request.method === "GET") {
      return serveStatic(response, "app.js", "text/javascript; charset=utf-8");
    }

    if (url.pathname.startsWith("/api/") && !setupEnabled) {
      request.resume();
      sendJson(response, 404, { error: "setup_mode_disabled" });
      return;
    }

    if (url.pathname === "/api/v1/bootstrap" && request.method === "GET") {
      if (!rateLimiter.allow("bootstrap", request.socket.remoteAddress)) {
        return sendJson(response, 429, { error: "rate_limited" });
      }
      const token = sessions.createBootstrapToken();
      sendJson(response, 200, { token });
      return;
    }

    if (url.pathname === "/api/v1/session" && request.method === "POST") {
      if (!rateLimiter.allow("session", request.socket.remoteAddress)) {
        return sendJson(response, 429, { error: "rate_limited" });
      }
      let body;
      try {
        body = await readJsonBody(request);
      } catch {
        return sendJson(response, 400, { error: "invalid_request" });
      }
      const session = sessions.exchangeBootstrapToken(body?.token);
      if (!session) return sendJson(response, 401, { error: "invalid_session" });
      response.setHeader("set-cookie", `${COOKIE_NAME}=${session.sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=900`);
      sendJson(response, 201, { authenticated: true });
      return;
    }

    if (!isSessionValid(request, sessions)) {
      sendJson(response, 401, { error: "session_required" });
      return;
    }

    if (url.pathname === "/api/v1/status" && request.method === "GET") {
      sendJson(response, 200, { setupMode: setupEnabled, ...stateMachine.snapshot() });
      return;
    }

    if (url.pathname === "/api/v1/wifi/networks" && request.method === "GET") {
      if (!rateLimiter.allow("scan", request.socket.remoteAddress)) {
        return sendJson(response, 429, { error: "rate_limited" });
      }
      try {
        const networks = await adapter.scanWifi();
        sendJson(response, 200, { networks: networks.map(safeNetwork) });
      } catch (error) {
        sendSafeError(response, 503, normalizeError(error));
      }
      return;
    }

    if (url.pathname === "/api/v1/wifi/connect" && request.method === "POST") {
      if (!rateLimiter.allow("connect", request.socket.remoteAddress)) {
        sendJson(response, 429, { error: "rate_limited" });
        return;
      }
      if (!radioGate && !allowMockConnectForTests) {
        request.resume();
        sendJson(response, 423, { error: "radio_mutations_disabled" });
        return;
      }
      let credentials;
      try {
        credentials = validateWifiCredentials(await readJsonBody(request));
      } catch (error) {
        sendSafeError(response, 400, normalizeError(error));
        return;
      }

      try {
        stateMachine.transition("CONNECT_REQUESTED");
        const operation = await adapter.beginConnect(credentials);
        stateMachine.transition("CONNECTING");
        void operationTracker.start(operation.operationId).catch(() => {});
        sendJson(response, 202, { operationId: operation.operationId, state: "connecting" });
      } catch (error) {
        transitionIfAllowed(stateMachine, "RECOVERY");
        sendSafeError(response, 503, normalizeError(error));
      } finally {
        credentials = null;
      }
      return;
    }

    const operationMatch = url.pathname.match(/^\/api\/v1\/operations\/([a-zA-Z0-9-]{1,64})$/u);
    if (operationMatch && request.method === "GET") {
      if (!rateLimiter.allow("operation", request.socket.remoteAddress)) {
        return sendJson(response, 429, { error: "rate_limited" });
      }
      try {
        const operation = operationTracker.getCompletedResult(operationMatch[1])
          ?? await adapter.getOperationStatus(operationMatch[1]);
        sendJson(response, 200, safeOperation(operation));
      } catch (error) {
        sendSafeError(response, 404, normalizeError(error));
      }
      return;
    }

    const rollbackMatch = url.pathname.match(/^\/api\/v1\/operations\/([a-zA-Z0-9-]{1,64})\/rollback$/u);
    if (rollbackMatch && request.method === "POST") {
      if (!rateLimiter.allow("rollback", request.socket.remoteAddress)) {
        return sendJson(response, 429, { error: "rate_limited" });
      }
      if (!radioGate && !allowMockRollbackForTests) {
        request.resume();
        sendJson(response, 423, { error: "radio_mutations_disabled" });
        return;
      }
      try {
        const result = await adapter.rollback(rollbackMatch[1]);
        sendJson(response, 202, { operationId: rollbackMatch[1], rollback: result.restored ? "complete" : "requested" });
      } catch (error) {
        sendSafeError(response, 503, normalizeError(error));
      }
      return;
    }

    sendJson(response, 404, { error: "operation_failed" });
    request.resume();
    logger?.debug?.("request_not_found");
  }

  async function serveStatic(response, file, contentType) {
    const contents = await readFile(new URL(file, WEB_DIR));
    response.writeHead(200, {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    response.end(contents);
  }

  return {
    server,
    get listening() {
      return server.listening;
    },
    processOperationCompletion(operationId) {
      return completionHandler.process(operationId);
    },
    waitForOperationTracking(operationId) {
      return operationTracker.waitFor(operationId);
    },
    setSetupMode(value) {
      setupEnabled = Boolean(value);
      if (!setupEnabled && server.listening) return this.stopListener();
    },
    async startListener({ bindPort = port } = {}) {
      const approvedHost = bindingPolicy.resolve({ setupMode: setupEnabled, listenerGate: gate });
      if (!approvedHost) {
        throw new ListenerGateError();
      }
      if (server.listening) return server.address();
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(bindPort, approvedHost);
      });
      return server.address();
    },
    async stopListener() {
      if (!server.listening) return;
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export class ListenerGateError extends Error {
  constructor() {
    super("HTTP listener requires an explicit listener gate and active setup mode");
    this.name = "ListenerGateError";
    this.code = "listener_gate_closed";
  }
}

export class SetupServerConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SetupServerConfigurationError";
    this.code = "invalid_server_configuration";
  }
}

function sendJson(response, status, value) {
  if (response.headersSent) return response.end();
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  response.end(JSON.stringify(value));
}

function sendSafeError(response, status, code) {
  sendJson(response, status, { error: SAFE_ERRORS.has(code) ? code : "operation_failed" });
}

async function readJsonBody(request) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw Object.assign(new Error("JSON body required"), { code: "invalid_request" });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { code: "invalid_request" });
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value;
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { code: "invalid_request" });
  }
}

function isAllowedHost(header, allowedHosts) {
  if (typeof header !== "string") return false;
  let hostname;
  try {
    hostname = new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowedHosts.some((value) => value.toLowerCase() === hostname);
}

function isAllowedOrigin(origin, allowedHosts) {
  if (!origin) return true;
  let hostname;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowedHosts.some((value) => value.toLowerCase() === hostname);
}

function isSessionValid(request, sessions) {
  const cookie = request.headers.cookie;
  if (typeof cookie !== "string") return false;
  const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`));
  return entry ? sessions.isSessionValid(entry.slice(COOKIE_NAME.length + 1)) : false;
}

function safeNetwork(network) {
  const ssid = typeof network?.ssid === "string" && Buffer.byteLength(network.ssid, "utf8") <= 32
    && !/[\u0000-\u001f\u007f]/u.test(network.ssid)
    ? network.ssid
    : "";
  return {
    ssid,
    signal: Number.isFinite(network?.signal) ? Math.max(0, Math.min(100, network.signal)) : 0,
    security: ["Open", "WEP", "WPA1-PSK", "WPA2", "WPA2-PSK", "WPA3", "WPA3-SAE", "WPA2/WPA3", "WPA-Enterprise"].includes(network?.security) ? network.security : "Unknown",
  };
}

function safeOperation(operation) {
  return {
    operationId: operation.id ?? operation.operationId,
    state: operation.state,
    ...(operation.ipv4Address ? { ipv4Address: operation.ipv4Address } : {}),
    ...(operation.error ? { error: SAFE_ERRORS.has(operation.error) ? operation.error : "operation_failed" } : {}),
  };
}

function normalizeError(error) {
  if (SAFE_ERRORS.has(error?.code)) return error.code;
  if (error instanceof MockNetworkError || error instanceof HelperProtocolError) return "operation_failed";
  return "operation_failed";
}

function transitionIfAllowed(stateMachine, state) {
  try {
    stateMachine.transition(state);
  } catch (error) {
    if (!(error instanceof SetupStateTransitionError)) throw error;
  }
}
