import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { HelperProtocolError } from "../../helper/protocol/helper-protocol.js";
import { MockNetworkError, MockNetworkManagerAdapter } from "../network/mock-network-manager-adapter.js";
import { SetupStateTransitionError } from "../setup/state-machine.js";
import { validateWifiCredentials } from "../setup/wifi-credentials.js";
import { ListenerBindingPolicy } from "./listener-binding.js";
import { RequestRateLimiter } from "./request-rate-limiter.js";

const SMC_STATES = new Set([
  "NORMAL", "ENTERING_SETUP", "SETUP_ACTIVE", "CONNECTING", "EXITING_SETUP", "RECOVERY_FAILED",
]);

const WEB_DIR = new URL("../../web/", import.meta.url);
const COOKIE_NAME = "miroli_setup";
const MAX_BODY_BYTES = 16 * 1024;
const SAFE_ERRORS = new Set([
  "invalid_request",
  "invalid_ssid",
  "invalid_password",
  "unsupported_security",
  "security_mismatch",
  "network_manager_unavailable",
  "scan_failed",
  "network_not_found",
  "wrong_password",
  "ipv4_not_obtained",
  "connection_failed",
  "connect_busy",
  "operation_not_found",
  "operation_in_progress",
  "helper_unavailable",
  "operation_timeout",
  "connect_outcome_unknown",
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
  host = "192.168.4.1",
  port = 80,
  loopbackTestHost = null,
  allowedHosts = [host],
  now = () => Date.now(),
  logger = null,
  rateLimiter = new RequestRateLimiter({ now }),
} = {}) {
  if (!adapter || !sessions || !stateMachine) {
    throw new TypeError("adapter, sessions and stateMachine are required");
  }
  if (allowMockConnectForTests && !(adapter instanceof MockNetworkManagerAdapter)) {
    throw new SetupServerConfigurationError("Mock mutation permissions require MockNetworkManagerAdapter");
  }

  let gate = listenerGate;
  let setupEnabled = setupMode;
  // Terminal-outcome reconciliation for the latest accepted connect attempt.
  // The helper reports its outcome through the existing get-status
  // operation; this process polls it (a) on GET /api/v1/status while
  // CONNECTING and (b) via a bounded in-memory watch started at acceptance,
  // because after the Setup AP goes down the browser may never poll again.
  // `connectEpoch` is bumped on every accepted/refused attempt: a poll that
  // started before the bump is discarded when it resolves, so a late result
  // of a previous attempt can never move the state of a newer one. The
  // helper generation binds the watch to one attempt as well.
  const OUTCOME_POLL_MS = 1_000;
  const OUTCOME_WATCH_MS = 75_000; // attempt 30s + AP recovery 32s + margin
  let connectEpoch = 0;
  let activeConnectGeneration = null;
  // Generation of the latest terminal outcome this process has applied
  // (adopted after a Web restart or reconciled while CONNECTING). Cleared
  // only when a new attempt is accepted, so a stale helper snapshot with
  // an older generation can never overwrite newer state.
  let adoptedGeneration = null;
  // Last terminal outcome applied by reconciliation, cleared when a new
  // attempt is accepted. Exposed on GET /api/v1/status so the UI can tell
  // a fail-closed recovery_failed (no retry, no redirect) from a plain
  // reachable-after-outage failure.
  let lastConnectOutcome = null;
  let outcomeTimer = null;
  // Stage 2C-R3 (F5): a connect attempt whose acceptance is UNKNOWN
  // (connect_outcome_unknown — beginConnect was invoked in the Helper
  // but its result could not be proven within the deadline). While this
  // record is pending, NO terminal outcome may be adopted unless its
  // generation is proven newer than the pre-attempt baseline (or, when
  // no baseline could be read, a physical attempt was actually observed
  // afterwards). adoptedGeneration is additionally raised to the
  // baseline so the pre-existing generation guard blocks the old
  // generation even before uncertainty tracking engages.
  let uncertainAttempt = null; // { baseline: number|null }

  // Stage 2C-R5 (F8): classify SMC evidence for adoption decisions,
  // strictly separating three cases that must never be conflated:
  //  - "absent":      adapter has no getSetupModeStatus method at all
  //                   (legacy architecture — no SMC exists to consult;
  //                   generation proofs stand alone, no false block).
  //  - "idle":        SMC reachable, reconciled, known state other than
  //                   CONNECTING, and no operation in flight.
  //  - "busy":        SMC reachable but a connect operation is active.
  //  - "unavailable": SMC is expected (method exists) but the read
  //                   failed, the snapshot is malformed/unreconciled, or
  //                   the state is unknown — fail closed, adopt nothing.
  async function smcEvidence() {
    if (typeof adapter.getSetupModeStatus !== "function") return { kind: "absent" };
    let smc;
    try {
      smc = await adapter.getSetupModeStatus();
    } catch {
      return { kind: "unavailable" };
    }
    if (!smc || typeof smc !== "object" || Array.isArray(smc)) return { kind: "unavailable" };
    if (smc.reconciled !== true) return { kind: "unavailable" };
    if (!SMC_STATES.has(smc.state)) return { kind: "unavailable" };
    if (smc.operation != null || smc.state === "CONNECTING") return { kind: "busy" };
    return { kind: "idle" };
  }

  function stopOutcomeWatch() {
    if (outcomeTimer !== null) {
      clearTimeout(outcomeTimer);
      outcomeTimer = null;
    }
  }

  // Returns true once a terminal outcome has been applied (watch can stop).
  async function reconcileConnectOutcome(epoch) {
    if (epoch !== connectEpoch) return true;
    const { state } = stateMachine.snapshot();
    const connecting = state === "CONNECTING" || state === "CONNECT_REQUESTED";
    // Outside an attempt a terminal outcome is already applied (or none was
    // ever recorded): no helper round-trip needed — except the Web-restart
    // case below, where lastConnectOutcome is still null but the surviving
    // helper may hold a terminal outcome (any of the three) to adopt.
    if (!connecting && lastConnectOutcome !== null) return true;
    let helperStatus;
    try {
      helperStatus = await adapter.getStatus();
    } catch {
      return false; // helper transiently unreachable: keep the snapshot as-is
    }
    if (epoch !== connectEpoch) return true;
    if (!connecting) {
      // Stage 2C-R3 (F5): an unresolved unknown-acceptance attempt
      // blocks ALL adoption until a generation is proven newer than the
      // pre-attempt baseline (or, with no baseline, a physical attempt
      // was observed connecting after the unknown POST and has now
      // settled). The old generation's outcome — whatever it was — is
      // never adopted for the uncertain attempt, and no outcome is
      // guessed while proof is absent.
      if (uncertainAttempt) {
        // Stage 2C-R4 (F6/F7): a terminal outcome is adoptable for the
        // uncertain attempt only with generation proof: a KNOWN baseline
        // and generation > baseline, settled (adapter not connecting),
        // and no SMC connect operation still active. Observing
        // "connecting" (F7) is NOT correlation proof, and with
        // baseline === null nothing in-process proves freshness — the
        // outcome stays unknown until a Web restart (fresh adoption
        // path, no local uncertainty record).
        const generation = helperStatus?.connectGeneration;
        // F8: SMC unavailable/malformed/unreconciled BLOCKS adoption
        // (fail-closed); only positively-idle SMC, or a genuinely
        // SMC-less legacy adapter, lets the generation proof stand.
        const evidence = await smcEvidence();
        if (epoch !== connectEpoch) return true;
        const smcAllows = evidence.kind === "idle" || evidence.kind === "absent";
        const provenNew = uncertainAttempt.baseline !== null
          && Number.isInteger(generation) && generation > uncertainAttempt.baseline
          && helperStatus.connecting !== true
          && smcAllows;
        if (!provenNew) return true;
        const { baseline } = uncertainAttempt;
        uncertainAttempt = null;
        adoptedGeneration = adoptedGeneration === null ? baseline : Math.max(adoptedGeneration, baseline);
        // Fall through: normal guards apply to the proven-new generation.
      }
      // Web restarted while the helper kept running: adopt the helper's
      // latest terminal outcome (all three) through the existing
      // get-status, without creating a new attempt. Guards: valid
      // generation > 0 (a real completed attempt), generation newer than
      // anything already applied (stale snapshots never overwrite), and an
      // attempt that is no longer running in the helper. Unknown/incomplete
      // outcomes adopt nothing and guess nothing.
      const generation = helperStatus?.connectGeneration;
      if (!Number.isInteger(generation) || generation <= 0) return true;
      if (adoptedGeneration !== null && generation <= adoptedGeneration) return true;
      const outcome = helperStatus.connectOutcome;
      if (outcome === "recovery_failed") {
        // Fail-closed latch: restores RECOVERY and the POST guard.
        transitionIfAllowed(stateMachine, "RECOVERY");
        lastConnectOutcome = "recovery_failed";
        adoptedGeneration = generation;
        return true;
      }
      if (helperStatus.connecting === true) return true;
      if (outcome === "connected") {
        // The helper records "connected" only on the full TryConnector
        // contract (permanent Activated+IPv4 and temp deleted) — never on
        // the mere presence of an active profile. Walk the legal path to
        // CONNECTED from whatever state a restarted Web boots into.
        for (const step of ["SETUP_STARTING", "SETUP_READY", "CONNECT_REQUESTED", "CONNECTING", "CONNECTED"]) {
          transitionIfAllowed(stateMachine, step);
        }
        if (stateMachine.snapshot().state !== "CONNECTED") return true;
        lastConnectOutcome = "connected";
        adoptedGeneration = generation;
        activeConnectGeneration = null;
        return true;
      }
      if (outcome === "failed") {
        // Back to SETUP_READY only when the Setup AP is confirmed active
        // in the helper status (apActive / AP wifi mode); otherwise adopt
        // nothing yet — the next GET status re-checks the helper.
        const apConfirmed = helperStatus.apActive === true || helperStatus.wifiState === "ap";
        if (!apConfirmed) return true;
        for (const step of ["SETUP_STARTING", "SETUP_READY"]) {
          transitionIfAllowed(stateMachine, step);
        }
        if (stateMachine.snapshot().state !== "SETUP_READY") return true;
        lastConnectOutcome = "failed";
        adoptedGeneration = generation;
        activeConnectGeneration = null;
        return true;
      }
      return true;
    }
    const after = stateMachine.snapshot().state;
    if (after !== "CONNECTING" && after !== "CONNECT_REQUESTED") return true;
    const generation = helperStatus?.connectGeneration;
    if (!Number.isInteger(generation) || generation < 0) return false;
    if (activeConnectGeneration === null) activeConnectGeneration = generation;
    if (generation !== activeConnectGeneration) return false;
    if (helperStatus.connectOutcome === "connected") {
      transitionIfAllowed(stateMachine, "CONNECTED");
      lastConnectOutcome = "connected";
      adoptedGeneration = generation;
      activeConnectGeneration = null;
      return true;
    }
    if (helperStatus.connectOutcome === "failed") {
      // AP recovery completed: back to a retryable setup-ready state.
      // (The helper records "failed" only after confirmed AP recovery or a
      // pre-temp failure that never touched the AP.)
      transitionIfAllowed(stateMachine, "RECOVERY");
      transitionIfAllowed(stateMachine, "SETUP_READY");
      lastConnectOutcome = "failed";
      adoptedGeneration = generation;
      activeConnectGeneration = null;
      return true;
    }
    if (helperStatus.connectOutcome === "recovery_failed") {
      // Fail-closed terminal: Setup AP was not (verifiably) restored, so
      // the state machine stays in RECOVERY — never SETUP_READY — and the
      // POST guard below keeps retrying blocked.
      transitionIfAllowed(stateMachine, "RECOVERY");
      lastConnectOutcome = "recovery_failed";
      adoptedGeneration = generation;
      activeConnectGeneration = null;
      return true;
    }
    // Stage 2C: an SMC connect that was refused BEFORE it physically
    // began never advances the adapter generation, so no terminal
    // get-status outcome will ever appear for it. If the SMC is idle
    // again in SETUP_ACTIVE with a recorded denial, land in the same
    // retryable "failed" state a pre-temp legacy failure produces
    // instead of wedging in CONNECTING until the watch expires. The
    // non-null operation guard excludes a genuine in-flight attempt.
    if (typeof adapter.getSetupModeStatus === "function") {
      try {
        const smc = await adapter.getSetupModeStatus();
        if (epoch !== connectEpoch) return true;
        if (smc?.state === "SETUP_ACTIVE" && smc?.operation == null
            && smc?.reconciled === true && typeof smc?.lastErrorCode === "string" && smc.lastErrorCode) {
          transitionIfAllowed(stateMachine, "RECOVERY");
          transitionIfAllowed(stateMachine, "SETUP_READY");
          lastConnectOutcome = "failed";
          adoptedGeneration = generation;
          activeConnectGeneration = null;
          return true;
        }
      } catch { /* SMC status unavailable: keep polling get-status */ }
    }
    return false;
  }

  function startOutcomeWatch(epoch) {
    stopOutcomeWatch();
    const deadline = now() + OUTCOME_WATCH_MS;
    const tick = async () => {
      outcomeTimer = null;
      let done = false;
      try {
        done = await reconcileConnectOutcome(epoch);
      } catch {
        done = false;
      }
      if (done || epoch !== connectEpoch || now() >= deadline) return;
      outcomeTimer = setTimeout(tick, OUTCOME_POLL_MS);
      outcomeTimer.unref?.();
    };
    outcomeTimer = setTimeout(tick, OUTCOME_POLL_MS);
    outcomeTimer.unref?.();
  }
  const bindingPolicy = new ListenerBindingPolicy({ apAddress: host, loopbackTestHost });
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
      // While CONNECTING, fold in the helper's terminal outcome (if any)
      // through the existing get-status operation before answering; a
      // helper error or a non-terminal outcome changes nothing.
      await reconcileConnectOutcome(connectEpoch).catch(() => false);
      sendJson(response, 200, {
        setupMode: setupEnabled,
        ...stateMachine.snapshot(),
        ...(lastConnectOutcome ? { connectOutcome: lastConnectOutcome } : {}),
      });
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
      let generationBeforePost = null;
      try {
        credentials = validateWifiCredentials(await readJsonBody(request));
      } catch (error) {
        sendSafeError(response, 400, normalizeError(error));
        return;
      }

      try {
        // Stage 2C-R3 (F5): only when uncertainty is pending, settle any
        // proven-new outcome first (reconcile may clear the uncertainty
        // by adopting a proven-new generation), then apply the guard.
        // Fresh-boot/legacy POSTs without uncertainty are unchanged.
        if (uncertainAttempt) {
          await reconcileConnectOutcome(connectEpoch).catch(() => false);
        }
        if (uncertainAttempt) {
          // Stage 2C-R4 (F6): generation equality + adapter
          // connecting=false is NOT proof the attempt is finished —
          // the SMC may have invoked beginConnect while the adapter
          // has not yet reserved/advanced its generation. Clearance
          // requires fresh SMC evidence: reconciled, no connect
          // operation active, adapter not connecting, AND generation
          // still at the baseline (attempt never began). Anything else
          // (SMC active, SMC unreachable, baseline unknown, generation
          // advanced without adoption) stays blocked fail-closed.
          let helperStatus = null;
          try { helperStatus = await adapter.getStatus(); } catch { helperStatus = null; }
          // F8: "absent" (legacy adapter without the SMC API) does not
          // block clearance on generation evidence alone; "unavailable"
          // (SMC expected but unreachable/malformed/unreconciled) and
          // "busy" both block fail-closed.
          const evidence = await smcEvidence();
          const smcBusy = evidence.kind === "busy" || evidence.kind === "unavailable";
          if (!helperStatus || helperStatus.connecting === true || smcBusy) {
            throw Object.assign(new Error("Previous connect attempt outcome is still unresolved"), { code: "connect_busy" });
          }
          if (uncertainAttempt.baseline !== null
              && helperStatus.connectGeneration === uncertainAttempt.baseline) {
            // SMC idle + generation unchanged: the unknown attempt
            // provably never began. Uncertainty resolved safely.
            uncertainAttempt = null;
          } else {
            throw Object.assign(new Error("Previous connect attempt outcome is still unresolved"), { code: "connect_busy" });
          }
        }
        // Fail-closed latch from a recovery_failed outcome: the Setup AP
        // was not verifiably restored, so no new attempt may start (the
        // helper latches the same block; this keeps the API honest even
        // if its state is the only thing a caller can observe).
        if (lastConnectOutcome === "recovery_failed") {
          throw Object.assign(new Error("Connection attempt is blocked after an unrecovered outcome"), { code: "connect_busy" });
        }
        // Baseline generation BEFORE this attempt (F5): proves later
        // whether a terminal outcome belongs to this attempt or to a
        // predecessor. Best-effort: a failed read leaves baseline null
        // and the strict R4 rule applies: without a baseline nothing
        // in-process can prove a later outcome belongs to this attempt.
        try {
          const beforeStatus = await adapter.getStatus();
          if (Number.isInteger(beforeStatus?.connectGeneration)) {
            generationBeforePost = beforeStatus.connectGeneration;
          }
        } catch { generationBeforePost = null; }
        // The helper accepts the attempt and continues it in the background;
        // this request never waits for the connection outcome and there is
        // no operation id or polling endpoint to observe it afterwards.
        const acceptedResult = await adapter.tryConnect(credentials);
        transitionIfAllowed(stateMachine, "CONNECT_REQUESTED");
        transitionIfAllowed(stateMachine, "CONNECTING");
        // New attempt epoch: any poll started earlier is now stale. The
        // bounded watch then learns the terminal outcome from the helper
        // itself (existing get-status), even if the browser never polls
        // again after the Setup AP disappears.
        // Stage 2C-R1 (F2): bind this attempt to the generation the
        // Helper proved at acceptance. Outcome reconciliation then
        // accepts ONLY that generation's terminal outcome — a previous
        // attempt's late/old outcome can never be adopted for this POST,
        // and if this attempt already finished before the HTTP response,
        // its matching generation outcome is still applied (not lost).
        connectEpoch += 1;
        activeConnectGeneration = Number.isInteger(acceptedResult?.connectGeneration)
          ? acceptedResult.connectGeneration
          : null;
        adoptedGeneration = null;
        lastConnectOutcome = null;
        uncertainAttempt = null; // proven acceptance supersedes any resolved uncertainty
        if (stateMachine.snapshot().state === "CONNECTING") startOutcomeWatch(connectEpoch);
        sendJson(response, 202, { accepted: true });
      } catch (error) {
        const code = normalizeError(error);
        if (code === "connect_busy") {
          sendJson(response, 409, { error: "connect_busy" });
        } else if (code === "radio_mutations_disabled") {
          sendJson(response, 423, { error: "radio_mutations_disabled" });
        } else {
          connectEpoch += 1;
          stopOutcomeWatch();
          lastConnectOutcome = null;
          if (code === "connect_outcome_unknown") {
            // F5: acceptance is UNKNOWN — record the pre-attempt baseline
            // and raise the adoption floor to it, so the predecessor's
            // terminal outcome can never be adopted for this attempt.
            // A later proven-new generation still adopts normally.
            uncertainAttempt = { baseline: generationBeforePost };
            if (generationBeforePost !== null) {
              adoptedGeneration = adoptedGeneration === null
                ? generationBeforePost
                : Math.max(adoptedGeneration, generationBeforePost);
            }
          } else if (code === "operation_timeout" && generationBeforePost !== null) {
            // Safely-cancelled-before-begin (or otherwise unproven):
            // same adoption floor — the pre-attempt outcome is not this
            // attempt's outcome. No uncertainty record: begin was
            // proven not to have happened for the SMC path, and any
            // actually-begun legacy attempt's newer generation remains
            // adoptable above the floor.
            adoptedGeneration = adoptedGeneration === null
              ? generationBeforePost
              : Math.max(adoptedGeneration, generationBeforePost);
          }
          transitionIfAllowed(stateMachine, "RECOVERY");
          sendSafeError(response, 503, code);
        }
      } finally {
        credentials = null;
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
      stopOutcomeWatch();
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
