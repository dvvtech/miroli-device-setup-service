import net from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import { encodeFrame } from "../protocol/frame-encoder.js";
import { FrameDecoder } from "../protocol/frame-decoder.js";

export class UnsupportedPeerCredentialVerifier {
  constructor() { this.supported = false; }
  async verify() { return { supported: false, accepted: true }; }
}

export class UnixSocketServer {
  #server;
  #sockets = new Set();
  #closed = false;
  #socketIdentity;

  constructor({ path, service, maxConnections = 16, maxQueuedRequests = 8, readTimeoutMs = 5000,
    peerCredentialVerifier = new UnsupportedPeerCredentialVerifier() } = {}) {
    if (!path || !service) throw new TypeError("path and service are required");
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 128
        || !Number.isInteger(maxQueuedRequests) || maxQueuedRequests < 1 || maxQueuedRequests > 64
        || !Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0) throw new RangeError("Invalid helper server limits");
    this.path = path;
    this.service = service;
    this.maxConnections = maxConnections;
    this.maxQueuedRequests = maxQueuedRequests;
    this.readTimeoutMs = readTimeoutMs;
    this.peerCredentialVerifier = peerCredentialVerifier;
  }

  async listen() {
    if (this.#server) throw new Error("server already started");
    try { await this.#bind(); }
    catch (error) {
      if (process.platform !== "linux" || error.code !== "EADDRINUSE" || !await this.#removeStaleSocket()) throw error;
      this.#server = undefined;
      await this.#bind();
    }
    if (process.platform !== "win32") {
      try {
        await chmod(this.path, 0o600);
        const info = await lstat(this.path);
        this.#socketIdentity = { dev: info.dev, ino: info.ino };
      } catch (error) {
        await new Promise((resolve) => this.#server.close(resolve));
        throw error;
      }
    }
    return this;
  }

  async #bind() {
    this.#server = net.createServer((socket) => this.#accept(socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => { this.#server.removeListener("listening", onListening); reject(error); };
      const onListening = () => { this.#server.removeListener("error", onError); resolve(); };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.path);
    });
  }

  async #removeStaleSocket() {
    let before;
    try { before = await lstat(this.path); } catch { return false; }
    if (!before.isSocket() || before.uid !== process.getuid?.()) return false;
    const active = await new Promise((resolve) => {
      const probe = net.createConnection(this.path);
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", (error) => resolve(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"));
    });
    if (active) return false;
    try {
      const after = await lstat(this.path);
      if (after.isSocket() && after.uid === before.uid && after.dev === before.dev && after.ino === before.ino) {
        await unlink(this.path);
        return true;
      }
    } catch { return false; }
    return false;
  }

  #accept(socket) {
    if (this.#closed || this.#sockets.size >= this.maxConnections) { socket.destroy(); return; }
    this.#sockets.add(socket);
    const decoder = new FrameDecoder({ maxFramesPerPush: this.maxQueuedRequests });
    let queue = Promise.resolve();
    let queued = 0;
    const timer = setTimeout(() => socket.destroy(), this.readTimeoutMs);
    timer.unref?.();
    socket.once("close", () => { clearTimeout(timer); this.#sockets.delete(socket); });
    socket.on("data", async (chunk) => {
      try {
        const allowed = await this.peerCredentialVerifier.verify(socket);
        if (allowed?.accepted === false) { socket.destroy(); return; }
        const frames = decoder.push(chunk);
        if (queued + frames.length > this.maxQueuedRequests) { socket.destroy(); return; }
        queued += frames.length;
        for (const frame of frames) {
          queue = queue.then(async () => {
            const response = await this.service.handle(frame);
            if (!response) { socket.destroy(); return; }
            if (!socket.destroyed) {
              if (socket.writableLength > 64 * 1024) { socket.destroy(); return; }
              socket.write(encodeFrame(response));
            }
          }).catch(() => socket.destroy()).finally(() => { queued -= 1; });
        }
      } catch { socket.destroy(); }
    });
    socket.on("end", () => { if (decoder.hasPartialFrame) socket.destroy(); });
    socket.on("error", () => {});
  }

  async close() {
    this.#closed = true;
    for (const socket of this.#sockets) socket.end();
    if (this.#server?.listening) {
      await new Promise((resolve) => {
        const forceClose = setTimeout(() => { for (const socket of this.#sockets) socket.destroy(); }, 500);
        forceClose.unref?.();
        this.#server.close(() => { clearTimeout(forceClose); resolve(); });
      });
    }
    if (this.#socketIdentity) {
      try {
        const info = await lstat(this.path);
        if (info.isSocket() && info.dev === this.#socketIdentity.dev && info.ino === this.#socketIdentity.ino) await unlink(this.path);
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      this.#socketIdentity = undefined;
    }
  }
}
