import net from "node:net";
import { chmod } from "node:fs/promises";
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
    this.#server = net.createServer((socket) => this.#accept(socket));
    await new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.path, () => { this.#server.removeListener("error", reject); resolve(); });
    });
    if (process.platform !== "win32") await chmod(this.path, 0o600);
    return this;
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
    if (!this.#server?.listening) return;
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
