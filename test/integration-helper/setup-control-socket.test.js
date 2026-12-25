// Stage 2B: privileged control IPC over a real Unix socket (Linux only —
// SO_PEERCRED). Uses a synthetic peer-credential verifier: the privileged
// client presents the process's own uid/gid, the unprivileged client a
// different uid (standing in for miroli-web / any non-root local user).
// No real Wi-Fi or NetworkManager is involved (mock SMC adapter).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomUUID } from "node:crypto";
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

async function setupDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-control-"));
  await chmod(directory, 0o750);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function makeControl() {
  const adapter = new MockSetupModeAdapter();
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
function exchange(socketPath, payload) {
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
    setTimeout(() => done(null), 3000).unref?.();
  });
}

async function controlCall(socketPath, operation) {
  const id = randomUUID();
  const frame = await exchange(socketPath, encodeControlRequest({ id, operation }));
  assert.ok(frame, `no response for ${operation}`);
  return parseControlResponse(frame, id);
}

async function startServer(t, { service, credentials = ownCredentials(), socketPath } = {}) {
  const server = await new UnixSocketServer({
    path: socketPath,
    service,
    allowedUids: [process.getuid()],
    allowedGids: [process.getgid()],
    socketMode: 0o600,
    peerCredentialVerifier: verifierFor(credentials),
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
