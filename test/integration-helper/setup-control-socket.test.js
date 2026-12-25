// Stage 2B: privileged control IPC over a real Unix socket (Linux only —
// SO_PEERCRED). Uses a synthetic peer-credential verifier: the privileged
// client presents the process's own uid/gid, the unprivileged client a
// different uid (standing in for miroli-web / any non-root local user).
// No real Wi-Fi or NetworkManager is involved (mock SMC adapter).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawnSync } from "node:child_process";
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

// Child-side probe: exits 3 if any response data arrives, 0 on
// close/error/timeout (i.e. the server refused the connection).
const CHILD_PROBE = `
const net = require("node:net");
const socket = net.createConnection(process.argv[1], () => {
  socket.write(Buffer.from(process.argv[2], "hex"));
});
let answered = false;
socket.on("data", () => { answered = true; });
const finish = () => process.exit(answered ? 3 : 0);
socket.once("error", finish);
socket.once("close", finish);
setTimeout(finish, 1500);
`;

function runPrivilegedProbe({ socketPath, frameHex, reuid, regid }) {
  const result = spawnSync("setpriv", [
    `--reuid=${reuid}`, `--regid=${regid}`, "--clear-groups",
    process.execPath, "-e", CHILD_PROBE, socketPath, frameHex,
  ], { encoding: "utf8", timeout: 8000 });
  return result;
}

test("F2 native root config: uid0/gid0 accepted; other uid and wrong gid refused by peercreds", { skip: skipUnlessNative || !isRoot }, async (t) => {
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "helper-control.sock");
  const { adapter, controller, service } = makeControl();
  await service.reconcileAndNote();
  // Exact production control policy from helper-entry.js.
  const server = await startNativeServer(t, {
    service, socketPath, allowedUids: [0], allowedGids: [0],
  });
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);

  // The test process itself is root (uid 0, gid 0 in the CI container):
  // the production policy accepts it through real SO_PEERCRED.
  assert.equal((await controlCall(server.path, "enter-setup-mode")).state, "SETUP_ACTIVE");
  assert.equal(adapter.calls.activateSetupAp, 1);
  assert.equal((await controlCall(server.path, "exit-setup-mode")).state, "NORMAL");

  // Let unprivileged children reach connect() so the refusal under test
  // is the SO_PEERCRED check, not directory traversal. (Production
  // /run/miroli at 0750 is stricter still.)
  await chmod(directory, 0o751);

  const frameHex = encodeFrame(encodeControlRequest({ id: randomUUID(), operation: "exit-setup-mode" })).toString("hex");
  const callsBefore = adapter.calls.deactivateSetupAp;

  // Other UID (nobody): refused, no response, SMC not invoked.
  const otherUid = runPrivilegedProbe({ socketPath, frameHex, reuid: 65534, regid: 65534 });
  assert.equal(otherUid.status, 0, otherUid.stderr);
  assert.equal(adapter.calls.deactivateSetupAp, callsBefore);

  // Root UID but wrong GID: refused by the gid half of SO_PEERCRED.
  const wrongGid = runPrivilegedProbe({ socketPath, frameHex, reuid: 0, regid: 65534 });
  assert.equal(wrongGid.status, 0, wrongGid.stderr);
  assert.equal(adapter.calls.deactivateSetupAp, callsBefore);
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");
});
