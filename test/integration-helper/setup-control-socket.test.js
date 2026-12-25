// Stage 2B: privileged control IPC over a real Unix socket (Linux only —
// SO_PEERCRED). Uses a synthetic peer-credential verifier: the privileged
// client presents the process's own uid/gid, the unprivileged client a
// different uid (standing in for miroli-web / any non-root local user).
// No real Wi-Fi or NetworkManager is involved (mock SMC adapter).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UnixSocketServer } from "../../helper/service/unix-socket-server.js";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";
import { FrameDecoder } from "../../helper/protocol/frame-decoder.js";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import { MockSetupModeAdapter, createDeferred } from "../../helper/setup-mode/mock-adapter.js";
import { SetupModeControlService } from "../../helper/control/setup-mode-control-service.js";
import {
  encodeControlRequest, parseControlResponse,
} from "../../helper/control/control-protocol.js";

const onLinux = process.platform === "linux";
const require = createRequire(import.meta.url);

let nativeAddonAvailable = false;
if (onLinux) {
  try { require("../../build/Release/peer_credentials.node"); nativeAddonAvailable = true; }
  catch { nativeAddonAvailable = false; }
}
const skipUnlessNative = !onLinux || !nativeAddonAvailable;
const isRoot = onLinux && process.getuid?.() === 0;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(10);
  }
  return false;
}

async function setupDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-control-"));
  await chmod(directory, 0o750);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function makeControl(adapterOptions = {}) {
  const adapter = new MockSetupModeAdapter(adapterOptions);
  const controller = new SetupModeController({ adapter });
  const service = new SetupModeControlService({ controller });
  return { adapter, controller, service };
}

function verifierFor(credentials) {
  return {
    supported: true,
    verify: async () => ({ supported: true, accepted: true, pid: 424242, ...credentials }),
  };
}

function ownCredentials() {
  return { uid: process.getuid(), gid: process.getgid() };
}

// One framed request/response exchange; resolves null when the server
// destroys the connection without answering.
function exchange(socketPath, payload, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => socket.write(encodeFrame(payload)));
    const decoder = new FrameDecoder();
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; socket.destroy(); resolve(value); } };
    socket.on("data", (chunk) => {
      try {
        const frames = decoder.push(chunk);
        if (frames.length) done(frames[0]);
      } catch { done(null); }
    });
    socket.once("close", () => done(null));
    socket.once("error", () => done(null));
    setTimeout(() => done(null), timeoutMs).unref?.();
  });
}

// Persistent connection: sends one request, resolves with the decoded
// response frame, and reports when the server closes the connection.
function persistentClient(socketPath) {
  const socket = net.createConnection(socketPath);
  const decoder = new FrameDecoder();
  let waiter = null;
  let closedResolve;
  const closed = new Promise((resolve) => { closedResolve = resolve; });
  socket.on("data", (chunk) => {
    const frames = decoder.push(chunk);
    if (frames.length && waiter) { const w = waiter; waiter = null; w(frames[0]); }
  });
  socket.once("close", () => closedResolve(true));
  socket.once("error", () => {});
  return {
    socket,
    closed,
    request(payload) {
      return new Promise((resolve) => {
        waiter = resolve;
        socket.write(encodeFrame(payload));
      });
    },
  };
}

async function controlCall(socketPath, operation) {
  const id = randomUUID();
  const frame = await exchange(socketPath, encodeControlRequest({ id, operation }));
  assert.ok(frame, `no response for ${operation}`);
  return parseControlResponse(frame, id);
}

async function startServer(t, {
  service, credentials = ownCredentials(), socketPath,
  readTimeoutMs, operationTimeoutMs, adapter = null,
} = {}) {
  const server = await new UnixSocketServer({
    path: socketPath,
    service,
    allowedUids: [process.getuid()],
    allowedGids: [process.getgid()],
    socketMode: 0o600,
    ...(readTimeoutMs !== undefined ? { readTimeoutMs } : {}),
    ...(operationTimeoutMs !== undefined ? { operationTimeoutMs } : {}),
    ...(adapter ? { peerCredentialVerifier: adapter } : { peerCredentialVerifier: verifierFor(credentials) }),
  }).listen();
  t.after(async () => { try { await server.close(); } catch { /* already closed */ } });
  return server;
}

// Production path: NO injected verifier — UnixSocketServer loads the
// native SO_PEERCRED addon, exactly as helper-entry.js runs it.
async function startNativeServer(t, { service, socketPath, allowedUids, allowedGids, readTimeoutMs, operationTimeoutMs } = {}) {
  const server = await new UnixSocketServer({
    path: socketPath,
    service,
    allowedUids,
    allowedGids,
    socketMode: 0o600,
    ...(readTimeoutMs !== undefined ? { readTimeoutMs } : {}),
    ...(operationTimeoutMs !== undefined ? { operationTimeoutMs } : {}),
  }).listen();
  t.after(async () => { try { await server.close(); } catch { /* already closed */ } });
  return server;
}

test("control socket is 0600 and privileged client can status/enter/exit", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  const server = await startServer(t, { service, socketPath });

  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600, "owner-only socket mode");

  assert.equal((await controlCall(server.path, "get-setup-mode-status")).state, "NORMAL");
  assert.equal((await controlCall(server.path, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.equal((await controlCall(server.path, "exit-setup-mode")).state, "NORMAL");
  assert.equal(adapter.calls.deactivateSetupAp, 1);
});

test("unprivileged peer is rejected before any frame is parsed", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  // A different uid (e.g. miroli-web) with the right gid still gets nothing:
  // the allowlist requires BOTH ids, and control policy pins uid (root).
  const server = await startServer(t, {
    service,
    socketPath,
    credentials: { uid: process.getuid() + 1, gid: process.getgid() },
  });

  const frame = await exchange(server.path, encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  assert.equal(frame, null, "no response for an unprivileged peer");
  assert.equal(adapter.calls.activateSetupAp, 0, "the command never reached the SMC");
});

test("malformed frames are refused without changing SMC state", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, controller, service } = makeControl();
  await service.reconcileAndNote();
  const server = await startServer(t, { service, socketPath });

  // Valid frame, invalid control JSON shape (no id) — connection dropped.
  assert.equal(await exchange(server.path, Buffer.from("{}", "utf8")), null);
  // Credential smuggling attempt — answered with invalid_request, no effect.
  const id = randomUUID();
  const frame = await exchange(server.path, Buffer.from(JSON.stringify({
    version: 1, id, operation: "enter-setup-mode", payload: { password: "synthetic-test-secret" },
  }), "utf8"));
  assert.ok(frame);
  assert.throws(() => parseControlResponse(frame, id), { code: "invalid_request" });

  assert.equal(adapter.calls.activateSetupAp, 0);
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("restart on the same path after close (stale socket) works", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { service } = makeControl();
  await service.reconcileAndNote();

  const first = await startServer(t, { service, socketPath });
  assert.equal((await controlCall(first.path, "get-setup-mode-status")).state, "NORMAL");
  await first.close();
  await assert.rejects(lstat(socketPath), { code: "ENOENT" }, "close removes its own socket");

  const second = await startServer(t, { service, socketPath });
  assert.equal((await controlCall(second.path, "enter-setup-mode")).state, "SETUP_ACTIVE");
});

test("shutdown during a gated operation: socket closes, physical op still settles", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const gate = createDeferred();
  const adapter = new MockSetupModeAdapter({ activateGate: gate.promise });
  const controller = new SetupModeController({ adapter });
  const service = new SetupModeControlService({ controller });
  await service.reconcileAndNote();
  const server = await startServer(t, { service, socketPath });

  const pending = exchange(server.path, encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  // Wait until the physical activation is actually gated in the adapter.
  for (let i = 0; i < 100 && adapter.calls.activateSetupAp === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(adapter.calls.activateSetupAp, 1);
  await server.close();
  gate.resolve();
  await pending; // client side settles (closed) without a response
  // Give the SMC operation a turn to finish physically.
  for (let i = 0; i < 100 && controller.getSetupModeStatus().operation; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
});

// =====================================================================
// Stage 2B-R1 F1: read timeout vs operation timeout separation.
// =====================================================================

test("F1: operation longer than readTimeoutMs still completes and answers on the same connection", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  // Physical activation takes ~900ms: far beyond the 300ms read bound,
  // well within the explicit operation bound. Under the old absolute
  // timer the connection was destroyed at 300ms with no answer.
  const { adapter, service } = makeControl({ activateDelayMs: 900 });
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 300, operationTimeoutMs: 5000,
  });

  const started = Date.now();
  const status = await controlCall(server.path, "enter-setup-mode");
  assert.ok(Date.now() - started >= 900, "waited for the physical operation");
  assert.equal(status.state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
});

test("F1: operation deadline abandons the connection but never cancels the physical operation", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const gate = createDeferred();
  const { adapter, controller, service } = makeControl({ activateGate: gate.promise });
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 5000, operationTimeoutMs: 300,
  });

  const frame = await exchange(
    server.path,
    encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }),
    3000,
  );
  assert.equal(frame, null, "connection abandoned at the operation deadline, no response");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.ok(controller.getSetupModeStatus().operation, "physical operation still in flight after abandonment");

  gate.resolve();
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().state === "SETUP_ACTIVE"), true);

  // A subsequent request observes the state the operation actually produced.
  assert.equal((await controlCall(server.path, "get-setup-mode-status")).state, "SETUP_ACTIVE");
});

test("F1: client disconnect during activation does not cancel the operation", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const gate = createDeferred();
  const { adapter, controller, service } = makeControl({ activateGate: gate.promise });
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 5000, operationTimeoutMs: 5000,
  });

  const client = persistentClient(server.path);
  void client.request(encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  assert.equal(await waitUntil(() => adapter.calls.activateSetupAp === 1), true);
  client.socket.destroy();
  gate.resolve();
  assert.equal(await waitUntil(() => controller.getSetupModeStatus().state === "SETUP_ACTIVE"), true);
  assert.equal((await controlCall(server.path, "get-setup-mode-status")).state, "SETUP_ACTIVE");
});

test("F1: read timeout fires on an incomplete frame and is not extended by trickled bytes", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 300, operationTimeoutMs: 5000,
  });

  const client = persistentClient(server.path);
  const frame = encodeFrame(encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  client.socket.write(frame.subarray(0, 3)); // partial length prefix
  await tick(150);
  client.socket.write(frame.subarray(3, 6)); // trickle: must not re-arm the read deadline
  const closedAt = Date.now();
  assert.equal(
    await Promise.race([client.closed, tick(2000).then(() => false)]),
    true,
    "server destroyed the slow-drip connection",
  );
  assert.ok(Date.now() - closedAt < 2000);
  assert.equal(adapter.calls.activateSetupAp, 0, "no complete frame ever dispatched");
});

test("F1: idle connection still expires by read timeout after a completed request", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { service } = makeControl();
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 300, operationTimeoutMs: 5000,
  });

  const client = persistentClient(server.path);
  const id = randomUUID();
  const response = await client.request(encodeControlRequest({ id, operation: "get-setup-mode-status" }));
  assert.equal(parseControlResponse(response, id).state, "NORMAL");
  assert.equal(
    await Promise.race([client.closed, tick(2500).then(() => false)]),
    true,
    "idle connection expired instead of being held forever",
  );
});

test("F1: parallel socket commands keep SMC single-flight (enter coalesces, exit busy)", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const gate = createDeferred();
  const { adapter, service } = makeControl({ activateGate: gate.promise });
  await service.reconcileAndNote();
  const server = await startServer(t, {
    service, socketPath, readTimeoutMs: 5000, operationTimeoutMs: 5000,
  });

  const enter1 = controlCall(server.path, "enter-setup-mode");
  const enter2 = controlCall(server.path, "enter-setup-mode");
  const exit = controlCall(server.path, "exit-setup-mode");
  const exitBusy = assert.rejects(exit, { code: "operation_busy" });
  assert.equal(await waitUntil(() => adapter.calls.activateSetupAp === 1), true);
  await tick(50);
  gate.resolve();
  const [first, second] = await Promise.all([enter1, enter2]);
  assert.equal(first.state, "SETUP_ACTIVE");
  assert.equal(second.state, "SETUP_ACTIVE");
  await exitBusy;
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.equal(adapter.maxConcurrentMutations, 1);
});

// =====================================================================
// Stage 2B-R1 F2: production native SO_PEERCRED (no injected verifier).
// =====================================================================

test("F2 native: own uid/gid accepted through real SO_PEERCRED, socket 0600, restart after close", { skip: skipUnlessNative }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();

  const first = await startNativeServer(t, {
    service, socketPath,
    allowedUids: [process.getuid()], allowedGids: [process.getgid()],
  });
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
  assert.equal((await controlCall(first.path, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  await first.close();
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });

  const second = await startNativeServer(t, {
    service, socketPath,
    allowedUids: [process.getuid()], allowedGids: [process.getgid()],
  });
  assert.equal((await controlCall(second.path, "exit-setup-mode")).state, "NORMAL");
});

test("F2 native: mismatched UID is closed by SO_PEERCRED before dispatch, SMC untouched", { skip: skipUnlessNative }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  const server = await startNativeServer(t, {
    service, socketPath,
    allowedUids: [process.getuid() + 1], allowedGids: [process.getgid()],
  });

  const frame = await exchange(server.path, encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  assert.equal(frame, null);
  assert.equal(adapter.calls.activateSetupAp, 0);
});

test("F2 native: mismatched GID is closed by SO_PEERCRED before dispatch, SMC untouched", { skip: skipUnlessNative }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, service } = makeControl();
  await service.reconcileAndNote();
  const server = await startNativeServer(t, {
    service, socketPath,
    allowedUids: [process.getuid()], allowedGids: [process.getgid() + 1],
  });

  const frame = await exchange(server.path, encodeControlRequest({ id: randomUUID(), operation: "enter-setup-mode" }));
  assert.equal(frame, null);
  assert.equal(adapter.calls.activateSetupAp, 0);
});

// Run a command WITHOUT blocking this process's event loop. The server
// under test lives in this process: a synchronous spawn (the previous
// probe implementation) froze its event loop, so the server could never
// accept the probe connection — the child simply timed out and the test
// false-passed. All probes and capability checks go through here.
function runProcess(command, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => finish({ code: null, stdout, stderr: stderr + String(error?.code ?? error), timedOut: false }));
    child.once("close", (code) => finish({ code, stdout, stderr, timedOut: false }));
  });
}

// Child-side probe with EXACT outcome classification — no outcome is
// allowed to masquerade as another:
//   answered      server sent a response            (exit 3) — admission
//   closed        connected, then closed w/o answer (exit 0) — SO_PEERCRED refusal
//   eacces        connect() refused by FS perms     (exit 4) — never reached peercreds
//   connect-error other connect() failure           (exit 6)
//   timeout       nothing happened within the bound (exit 5) — test error, never a pass
const CHILD_PROBE = `
const net = require("node:net");
let connected = false;
let settled = false;
const EXIT = { answered: 3, eacces: 4, closed: 0, timeout: 5, "connect-error": 6 };
function finish(outcome, errorCode = null) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  const line = JSON.stringify({ outcome, connected, errorCode }) + "\\n";
  process.stdout.write(line, () => process.exit(EXIT[outcome] ?? 6));
}
const timer = setTimeout(() => finish("timeout"), 4000);
const socket = net.createConnection(process.argv[1], () => {
  connected = true;
  socket.write(Buffer.from(process.argv[2], "hex"));
});
socket.on("data", () => finish("answered"));
socket.on("error", (error) => {
  if (!connected && error.code === "EACCES") finish("eacces", error.code);
  else if (!connected) finish("connect-error", error.code);
  else finish("closed", error.code);
});
socket.on("close", () => { if (connected) finish("closed"); });
`;

async function runPrivilegedProbe({ socketPath, frameHex, reuid, regid }) {
  const result = await runProcess("setpriv", [
    `--reuid=${reuid}`, `--regid=${regid}`, "--clear-groups",
    process.execPath, "-e", CHILD_PROBE, socketPath, frameHex,
  ], { timeoutMs: 8000 });
  let parsed = null;
  if (!result.timedOut) {
    try { parsed = JSON.parse(result.stdout.trim().split("\n").pop()); } catch { parsed = null; }
  }
  return {
    exitCode: result.code,
    timedOut: result.timedOut,
    stderr: result.stderr,
    outcome: result.timedOut ? "parent-timeout" : (parsed?.outcome ?? "probe-error"),
    connected: parsed?.connected === true,
    errorCode: parsed?.errorCode ?? null,
  };
}

async function startRootControlServer(t) {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const control = makeControl();
  await control.service.reconcileAndNote();
  // Exact production control policy from helper-entry.js: native
  // SO_PEERCRED, uid 0 + gid 0 only, socket mode 0600.
  const server = await startNativeServer(t, {
    service: control.service, socketPath, allowedUids: [0], allowedGids: [0],
  });
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600, "production socket mode");
  return { directory, socketPath, server, ...control };
}

function probeFrame(operation = "exit-setup-mode") {
  return encodeFrame(encodeControlRequest({ id: randomUUID(), operation })).toString("hex");
}

test("F2 native root: uid0/gid0 accepted through real SO_PEERCRED (positive control)", { skip: skipUnlessNative || !isRoot }, async (t) => {
  const { adapter, server, socketPath } = await startRootControlServer(t);
  // In-process root client against the production [0]/[0] policy.
  assert.equal((await controlCall(server.path, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);

  // Positive control for the probe itself: a root child process MUST be
  // classified "answered" — proving the probe can observe admission and
  // that a "closed" outcome below really means server-side refusal.
  const probe = await runPrivilegedProbe({ socketPath, frameHex: probeFrame(), reuid: 0, regid: 0 });
  assert.deepEqual(
    { outcome: probe.outcome, connected: probe.connected, exitCode: probe.exitCode },
    { outcome: "answered", connected: true, exitCode: 3 },
    probe.stderr,
  );
  assert.equal(adapter.calls.deactivateSetupAp, 1, "the admitted probe's exit command ran");
});

test("F2 native root: socket mode 0600 denies a Web-like user at the filesystem layer", { skip: skipUnlessNative || !isRoot }, async (t) => {
  const { adapter, directory, socketPath } = await startRootControlServer(t);
  // Make ONLY directory traversal pass (0751); the 0600 root-owned
  // socket itself must still refuse connect() with EACCES — this
  // isolates the socket mode, before SO_PEERCRED is ever consulted.
  // (Production /run/miroli at 0750 denies even earlier.)
  await chmod(directory, 0o751);
  const activateBefore = adapter.calls.activateSetupAp;
  const probe = await runPrivilegedProbe({
    socketPath, frameHex: probeFrame("enter-setup-mode"), reuid: 65534, regid: 65534,
  });
  assert.deepEqual(
    { outcome: probe.outcome, connected: probe.connected, errorCode: probe.errorCode, exitCode: probe.exitCode },
    { outcome: "eacces", connected: false, errorCode: "EACCES", exitCode: 4 },
    probe.stderr,
  );
  assert.equal(adapter.calls.activateSetupAp, activateBefore, "SMC never invoked");
});

test("F2 native root: SO_PEERCRED rejects mismatched UID after FS access is granted", { skip: skipUnlessNative || !isRoot }, async (t) => {
  const capability = await runProcess("setfacl", ["--version"], { timeoutMs: 3000 });
  if (capability.code !== 0) { t.skip("setfacl unavailable in this environment"); return; }

  const { adapter, controller, directory, socketPath } = await startRootControlServer(t);
  // Isolated test-only grant: let uid 65534 (nobody) pass the socket
  // FILE permission check (connect needs write on the socket file) so
  // the refusal under test is the SO_PEERCRED uid check itself, not
  // EACCES. Production rights are untouched (temp dir, thrown away).
  await chmod(directory, 0o751);
  const grant = await runProcess("setfacl", ["-m", "u:65534:w", socketPath]);
  assert.equal(grant.code, 0, grant.stderr);

  const probe = await runPrivilegedProbe({
    socketPath, frameHex: probeFrame("enter-setup-mode"), reuid: 65534, regid: 65534,
  });
  assert.deepEqual(
    { outcome: probe.outcome, connected: probe.connected, exitCode: probe.exitCode },
    { outcome: "closed", connected: true, exitCode: 0 },
    `expected SO_PEERCRED refusal, got ${JSON.stringify(probe)}`,
  );
  assert.equal(adapter.calls.activateSetupAp, 0, "SMC never invoked for a refused peer");
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});

test("F2 native root: SO_PEERCRED rejects mismatched GID (uid 0)", { skip: skipUnlessNative || !isRoot }, async (t) => {
  const { adapter, controller, socketPath } = await startRootControlServer(t);
  // uid 0 bypasses filesystem permission checks by definition, so this
  // probe reaches the peercred check unaided: gid 65534 ∉ [0] refuses it.
  const probe = await runPrivilegedProbe({
    socketPath, frameHex: probeFrame("enter-setup-mode"), reuid: 0, regid: 65534,
  });
  assert.deepEqual(
    { outcome: probe.outcome, connected: probe.connected, exitCode: probe.exitCode },
    { outcome: "closed", connected: true, exitCode: 0 },
    `expected SO_PEERCRED refusal, got ${JSON.stringify(probe)}`,
  );
  assert.equal(adapter.calls.activateSetupAp, 0, "SMC never invoked for a refused peer");
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});
