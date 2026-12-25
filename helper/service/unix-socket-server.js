import net from "node:net";
import path from "node:path";
import { closeSync } from "node:fs";
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { encodeFrame } from "../protocol/frame-encoder.js";
import { FrameDecoder } from "../protocol/frame-decoder.js";

const require = createRequire(import.meta.url);

// Sentinel distinguishing an operation-timeout expiry (connection-level
// abandonment only) from an error thrown by the operation itself.
const OPERATION_TIMEOUT = Symbol("operation-timeout");

export class UnsupportedPeerCredentialVerifier {
  constructor() { this.supported = false; }
  async verify() { throw new Error("SO_PEERCRED verification is unavailable"); }
}

export class UnixSocketServer {
  #server;
  #nativeServer;
  #sockets = new Set();
  #closed = false;
  #socketIdentity;
  #customVerifier;

  constructor({ path: socketPath, service, maxConnections = 16, maxQueuedRequests = 8, readTimeoutMs = 5000,
    operationTimeoutMs = null,
    allowedUids, allowedGids, peerCredentialVerifier, socketMode = 0o660 } = {}) {
      if (!socketPath || !service) throw new TypeError("path and service are required");
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 128
        || !Number.isInteger(maxQueuedRequests) || maxQueuedRequests < 1 || maxQueuedRequests > 64
        || !Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0
        || (operationTimeoutMs !== null
          && (!Number.isFinite(operationTimeoutMs) || operationTimeoutMs <= 0))) {
      throw new RangeError("Invalid helper server limits");
    }
    if (!Array.isArray(allowedUids) || allowedUids.length === 0 || !allowedUids.every(isId)
        || !Array.isArray(allowedGids) || allowedGids.length === 0 || !allowedGids.every(isId)) {
      throw new TypeError("explicit allowedUids and allowedGids policies are required");
    }
    this.path = path.resolve(socketPath);
    this.service = service;
    this.maxConnections = maxConnections;
    this.maxQueuedRequests = maxQueuedRequests;
    this.readTimeoutMs = readTimeoutMs;
    // Stage 2B-R1 (F1): bounded wait for ONE service.handle() call once a
    // complete frame has been received, measured from the start of that
    // call's processing — not from connect. Expiry destroys the
    // connection (the client stopped waiting within its bound) but can
    // never cancel the underlying operation or release its physical
    // slot: handle() keeps running detached and only its response write
    // is abandoned. Defaults to readTimeoutMs, which preserves the
    // legacy Helper IPC bound; the privileged control socket passes an
    // explicit larger value because SMC enter/exit legitimately run for
    // tens of seconds.
    this.operationTimeoutMs = operationTimeoutMs ?? readTimeoutMs;
    this.allowedUids = [...new Set(allowedUids)];
    this.allowedGids = [...new Set(allowedGids)];
    // Only the two established modes: 0660 for the legacy Web-facing
    // socket (owner + miroli-helper group), 0600 for the root-only
    // privileged control socket (owner only — no group access at all).
    if (socketMode !== 0o660 && socketMode !== 0o600) {
      throw new RangeError("socketMode must be 0o660 or 0o600");
    }
    this.socketMode = socketMode;
    this.peerCredentialVerifier = peerCredentialVerifier ?? new UnsupportedPeerCredentialVerifier();
    this.#customVerifier = peerCredentialVerifier !== undefined;
  }

  async listen() {
    if (this.#server || this.#nativeServer) throw new Error("server already started");
    if (process.platform !== "linux") throw new Error("Secure Unix socket server requires Linux SO_PEERCRED support");
    await this.#validateParentDirectory();
    await this.#removeStaleSocket();

    if (this.#customVerifier) {
      await this.#bindNodeServer();
    } else {
      if (!this.peerCredentialVerifier.supported && !(this.peerCredentialVerifier instanceof UnsupportedPeerCredentialVerifier)) {
        throw new Error("peer credential verifier must declare supported=true");
      }
      if (this.peerCredentialVerifier instanceof UnsupportedPeerCredentialVerifier) {
        const native = loadNativePeerCredentials();
        this.#nativeServer = native.start(this.path, this.allowedUids, this.allowedGids, (peer) => {
          let socket;
          try {
            socket = new net.Socket({ fd: peer.fd, readable: true, writable: true });
            this.#accept(socket, peer);
          } catch {
            if (socket) socket.destroy();
            else {
              try { closeSync(peer.fd); } catch { /* The descriptor may already be closed. */ }
            }
          }
        });
      } else {
        throw new Error("custom peer verifier must be provided explicitly for tests");
      }
    }

    try {
      const created = await lstat(this.path);
      if (!created.isSocket() || created.uid !== process.getuid?.() || created.gid !== process.getgid?.()) {
        throw new Error("created socket has unexpected type, owner, or group");
      }
      this.#socketIdentity = { dev: created.dev, ino: created.ino, uid: created.uid };
      await chmod(this.path, this.socketMode);
      const info = await lstat(this.path);
      if (!info.isSocket() || info.uid !== process.getuid?.() || info.gid !== process.getgid?.()) {
        throw new Error("created socket has unexpected type, owner, or group");
      }
      if ((info.mode & 0o777) !== this.socketMode) {
        throw new Error(`created socket permissions are not 0o${this.socketMode.toString(8)}`);
      }
      this.#socketIdentity = { dev: info.dev, ino: info.ino, uid: info.uid };
    } catch (error) {
      await this.#closeListener();
      await this.#unlinkOwnSocket();
      throw error;
    }
    return this;
  }

  async #validateParentDirectory() {
    const parent = path.dirname(this.path);
    if (!path.isAbsolute(this.path) || path.basename(this.path) === "." || path.basename(this.path) === "..") {
      throw new Error("socket path must be an absolute file path");
    }
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("socket parent must be a real directory");
    if (info.uid !== 0 && info.uid !== process.getuid?.()) throw new Error("socket parent has an unexpected owner");
    if ((info.mode & 0o777) !== 0o750) throw new Error("socket parent permissions must be 0750");
    if (info.gid !== process.getgid?.()) throw new Error("socket parent has an unexpected group");
    const resolved = await realpath(parent);
    if (resolved !== parent) throw new Error("socket parent path must not contain a symlink");
  }

  async #removeStaleSocket() {
    let before;
    try { before = await lstat(this.path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (!before.isSocket() || before.uid !== process.getuid?.()) {
      throw new Error("refusing to replace a non-socket or foreign-owned path");
    }
    const active = await new Promise((resolve) => {
      const probe = net.createConnection(this.path);
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", (error) => resolve(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"));
    });
    if (active) throw new Error("socket path is already in use");
    const after = await lstat(this.path);
    if (!after.isSocket() || after.uid !== before.uid || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error("socket path changed during stale socket check");
    }
    await unlink(this.path);
  }

  async #bindNodeServer() {
    this.#server = net.createServer((socket) => this.#accept(socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => { this.#server.removeListener("listening", onListening); reject(error); };
      const onListening = () => { this.#server.removeListener("error", onError); resolve(); };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.path);
    });
  }

  #accept(socket, nativeCredentials = null) {
    if (this.#closed || this.#sockets.size >= this.maxConnections) { socket.destroy(); return; }
    this.#sockets.add(socket);
    const decoder = new FrameDecoder({ maxFramesPerPush: this.maxQueuedRequests });
    let queue = Promise.resolve();
    let queued = 0;
    let verified = nativeCredentials !== null;
    let verificationPromise;
    // Stage 2B-R1 (F1): the read timer bounds only the wait for the NEXT
    // complete frame. It is armed when the connection is idle (nothing
    // queued/in-flight) and deliberately NOT extended by partial chunks,
    // so a slow-drip client cannot hold the connection forever. As soon
    // as a complete frame is decoded the timer is cleared and the
    // per-operation timeout governs that request instead; when the
    // queue drains it re-arms for the next frame (idle clients still
    // expire). An in-flight operation can therefore never be torn down
    // by readTimeoutMs merely for being slow.
    let readTimer = null;
    const clearReadTimer = () => {
      if (readTimer) { clearTimeout(readTimer); readTimer = null; }
    };
    const armReadTimer = () => {
      clearReadTimer();
      if (this.#closed || socket.destroyed || queued > 0) return;
      readTimer = setTimeout(() => socket.destroy(), this.readTimeoutMs);
      readTimer.unref?.();
    };
    armReadTimer();
    socket.once("close", () => { clearReadTimer(); this.#sockets.delete(socket); });
    socket.on("data", async (chunk) => {
      try {
        if (!verified) {
          verificationPromise ??= this.peerCredentialVerifier.verify(socket);
          const credentials = await verificationPromise;
          if (!credentials || credentials.supported !== true || credentials.accepted !== true
              || !Number.isInteger(credentials.uid) || !Number.isInteger(credentials.gid)
              || !Number.isInteger(credentials.pid) || credentials.pid <= 0
              || !this.allowedUids.includes(credentials.uid) || !this.allowedGids.includes(credentials.gid)) {
            socket.destroy();
            return;
          }
          verified = true;
        }
        const frames = decoder.push(chunk);
        if (queued + frames.length > this.maxQueuedRequests) { socket.destroy(); return; }
        if (frames.length > 0) clearReadTimer();
        queued += frames.length;
        for (const frame of frames) {
          queue = queue.then(async () => {
            const operation = (async () => {
              const response = await this.service.handle(frame);
              if (!response) { socket.destroy(); return; }
              if (!socket.destroyed) {
                if (socket.writableLength > 64 * 1024) { socket.destroy(); return; }
                socket.write(encodeFrame(response));
              }
            })();
            // Bounded wait for the RESULT only. On expiry the connection
            // is destroyed, but `operation` itself is not (and cannot be)
            // cancelled here: the physical radio operation and its slot
            // continue to settlement inside the service/adapter, and a
            // later request observes the state it actually produced. The
            // detached operation's late rejection is swallowed; its late
            // response write is guarded by socket.destroyed above.
            operation.catch(() => {});
            let opTimer = null;
            const deadline = new Promise((_, reject) => {
              opTimer = setTimeout(() => reject(OPERATION_TIMEOUT), this.operationTimeoutMs);
            });
            opTimer.unref?.();
            try {
              await Promise.race([operation, deadline]);
            } catch (error) {
              socket.destroy();
              if (error !== OPERATION_TIMEOUT) throw error;
            } finally {
              if (opTimer) clearTimeout(opTimer);
            }
          }).catch(() => socket.destroy()).finally(() => {
            queued -= 1;
            if (queued === 0) armReadTimer();
          });
        }
      } catch { socket.destroy(); }
    });
    socket.on("end", () => { if (decoder.hasPartialFrame) socket.destroy(); });
    socket.on("error", () => {});
  }

  async #closeListener() {
    this.#nativeServer?.close();
    this.#nativeServer = undefined;
    if (this.#server?.listening) {
      await new Promise((resolve) => this.#server.close(resolve));
    }
    this.#server = undefined;
  }

  async #unlinkOwnSocket() {
    if (!this.#socketIdentity) return;
    try {
      const info = await lstat(this.path);
      if (info.isSocket() && info.uid === this.#socketIdentity.uid
          && info.dev === this.#socketIdentity.dev && info.ino === this.#socketIdentity.ino) await unlink(this.path);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    this.#socketIdentity = undefined;
  }

  async close() {
    this.#closed = true;
    for (const socket of this.#sockets) socket.end();
    const forceClose = setTimeout(() => { for (const socket of this.#sockets) socket.destroy(); }, 500);
    forceClose.unref?.();
    await this.#closeListener();
    clearTimeout(forceClose);
    await this.#unlinkOwnSocket();
  }
}

function isId(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function loadNativePeerCredentials() {
  if (process.platform !== "linux") throw new Error("SO_PEERCRED is supported only on Linux");
  try { return require("../../build/Release/peer_credentials.node"); }
  catch (error) {
    throw new Error("SO_PEERCRED addon is unavailable; run npm run build:native on Linux with Node.js 22 build tools", { cause: error });
  }
}
