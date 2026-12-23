import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createRequire } from "node:module";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UnixSocketServer, UnsupportedPeerCredentialVerifier } from "../../helper/service/unix-socket-server.js";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";

const onLinux = process.platform === "linux";
const require = createRequire(import.meta.url);

async function setupDirectory(t, mode = 0o750) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-socket-security-"));
  await chmod(directory, mode);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function clientWrite(socketPath, data = Buffer.from("frame")) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath, () => socket.write(data));
    socket.once("close", resolve);
    socket.once("error", (error) => {
      if (error.code === "EACCES" || error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
  });
}

function makeService(onHandle) {
  return { handle: async () => { onHandle(); return Buffer.from("response"); } };
}

test("Unix server fails closed when credentials are unsupported or verifier throws", { skip: !onLinux }, async (t) => {
  for (const verifier of [
    new UnsupportedPeerCredentialVerifier(),
    { supported: true, verify: async () => { throw new Error("getsockopt failed"); } },
    { supported: true, verify: async () => ({ supported: true, accepted: true, uid: process.getuid(), gid: process.getgid() }) },
  ]) {
    const directory = await setupDirectory(t);
    let handled = 0;
    const server = await new UnixSocketServer({
      path: path.join(directory, "helper.sock"), service: makeService(() => { handled += 1; }),
      allowedUids: [process.getuid()], allowedGids: [process.getgid()], peerCredentialVerifier: verifier,
    }).listen();
    await clientWrite(server.path);
    assert.equal(handled, 0);
    await server.close();
  }
});

test("main native SO_PEERCRED binding returns the actual client PID, UID, and GID", { skip: !onLinux }, async (t) => {
  const native = require("../../build/Release/peer_credentials.node");
  const directory = await setupDirectory(t);
  const socketPath = path.join(directory, "credentials.sock");
  const credentials = await new Promise((resolve, reject) => {
    const listener = native.start(socketPath, [process.getuid()], [process.getgid()], (peer) => {
      const socket = new net.Socket({ fd: peer.fd, readable: true, writable: true });
      resolve({ pid: peer.pid, uid: peer.uid, gid: peer.gid, supported: peer.supported, accepted: peer.accepted });
      socket.destroy();
      listener.close();
    });
    const client = net.createConnection(socketPath);
    client.once("error", reject);
  });
  assert.deepEqual(credentials, {
    pid: process.pid, uid: process.getuid(), gid: process.getgid(), supported: true, accepted: true,
  });
});

test("frame is not processed until an explicitly supported peer credential tuple is accepted", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  let releaseVerification;
  let handled = 0;
  const server = await new UnixSocketServer({
    path: path.join(directory, "helper.sock"), service: makeService(() => { handled += 1; }),
    allowedUids: [process.getuid()], allowedGids: [process.getgid()],
    peerCredentialVerifier: {
      supported: true,
      verify: () => new Promise((resolve) => { releaseVerification = resolve; }),
    },
  }).listen();
  const client = net.createConnection(server.path, () => client.write(encodeFrame(Buffer.from("{}"))));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(handled, 0);
  releaseVerification({ supported: true, accepted: true, uid: process.getuid(), gid: process.getgid(), pid: process.pid });
  for (let attempt = 0; attempt < 50 && handled === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(handled, 1);
  client.destroy();
  await server.close();
});

test("credential policy rejects a disallowed UID and GID", { skip: !onLinux }, async (t) => {
  for (const policy of [
    { allowedUids: [process.getuid() + 1], allowedGids: [process.getgid()] },
    { allowedUids: [process.getuid()], allowedGids: [process.getgid() + 1] },
  ]) {
    const directory = await setupDirectory(t);
    let handled = 0;
    const server = await new UnixSocketServer({
      path: path.join(directory, "helper.sock"), service: makeService(() => { handled += 1; }),
      ...policy,
      peerCredentialVerifier: {
        supported: true,
        verify: async () => ({ supported: true, accepted: true, uid: process.getuid(), gid: process.getgid(), pid: process.pid }),
      },
    }).listen();
    await clientWrite(server.path);
    assert.equal(handled, 0);
    await server.close();
  }
});

test("server refuses symlink and regular file at socket path without deleting them", { skip: !onLinux }, async (t) => {
  for (const kind of ["file", "symlink"]) {
    const directory = await setupDirectory(t);
    const target = path.join(directory, "target");
    const socketPath = path.join(directory, "helper.sock");
    await writeFile(target, "keep me");
    if (kind === "file") await writeFile(socketPath, "keep me too");
    else await symlink(target, socketPath);
    await assert.rejects(new UnixSocketServer({
      path: socketPath, service: makeService(() => {}),
      allowedUids: [process.getuid()], allowedGids: [process.getgid()],
    }).listen());
    assert.equal((await lstat(socketPath)).isSymbolicLink(), kind === "symlink");
    if (kind === "file") assert.equal((await lstat(socketPath)).isFile(), true);
    assert.equal((await lstat(target)).isFile(), true);
  }
});

test("server refuses a parent directory writable by group or others", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t, 0o770);
  await assert.rejects(new UnixSocketServer({
    path: path.join(directory, "helper.sock"), service: makeService(() => {}),
    allowedUids: [process.getuid()], allowedGids: [process.getgid()],
  }).listen(), /permissions must be 0750/u);
});

test("server refuses a symlink parent directory", { skip: !onLinux }, async (t) => {
  const directory = await setupDirectory(t);
  const realParent = path.join(directory, "real");
  const linkedParent = path.join(directory, "linked");
  await mkdir(realParent);
  await chmod(realParent, 0o750);
  await symlink(realParent, linkedParent, "dir");
  await assert.rejects(new UnixSocketServer({
    path: path.join(linkedParent, "helper.sock"), service: makeService(() => {}),
    allowedUids: [process.getuid()], allowedGids: [process.getgid()],
  }).listen(), /parent must be a real directory/u);
});
