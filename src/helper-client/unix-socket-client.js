import net from "node:net";
import { randomUUID } from "node:crypto";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";
import { FrameDecoder } from "../../helper/protocol/frame-decoder.js";
import { encodeHelperRequest, parseHelperResponse } from "../../helper/protocol/helper-protocol.js";

export class UnixSocketClient {
  constructor({ path, timeoutMs = 3000, connectAttempts = 2 } = {}) {
    if (!path) throw new TypeError("path is required");
    if (!Number.isInteger(connectAttempts) || connectAttempts < 1 || connectAttempts > 3) throw new RangeError("connectAttempts must be between 1 and 3");
    this.path = path;
    this.timeoutMs = timeoutMs;
    this.connectAttempts = connectAttempts;
  }

  async request(operation, payload = {}, { deviceEpoch = null } = {}) {
    const requestId = randomUUID();
    const frame = encodeFrame(encodeHelperRequest({ requestId, deviceEpoch, operation, payload }));
    let lastError;
    for (let attempt = 0; attempt < this.connectAttempts; attempt += 1) {
      try { return await this.#exchange(frame, requestId); }
      catch (error) {
        if (error.remoteOperationError) throw error;
        lastError = error;
        // A request is never replayed after a connection was established.
        if (error.requestWasSent || attempt + 1 === this.connectAttempts) break;
      }
    }
    const unavailable = new Error("Helper is unavailable");
    unavailable.code = "helper_unavailable";
    unavailable.cause = lastError;
    throw unavailable;
  }

  #exchange(frame, requestId) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.path);
      const decoder = new FrameDecoder();
      let settled = false;
      let sent = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) { error.requestWasSent = sent; reject(error); }
        else resolve(value);
      };
      const timer = setTimeout(() => finish(Object.assign(new Error("Helper request timed out"), { code: "helper_timeout" })), this.timeoutMs);
      socket.once("connect", () => { sent = true; socket.write(frame); });
      socket.on("data", (chunk) => {
        try {
          const frames = decoder.push(chunk);
          if (frames.length > 1) throw new Error("Unexpected extra helper response");
          if (frames.length === 1) finish(null, parseHelperResponse(frames[0], requestId));
        } catch (error) {
          if (error?.code && error.code !== "invalid_response" && error.code !== "invalid_request") {
            error.remoteOperationError = true;
            finish(error);
          } else finish(Object.assign(new Error("Helper returned an invalid response"), { code: "invalid_response", cause: error }));
        }
      });
      socket.once("error", (error) => finish(Object.assign(new Error("Helper connection failed"), { code: "helper_unavailable", cause: error })));
      socket.once("end", () => {
        if (!settled) finish(Object.assign(new Error("Helper closed without a response"), { code: "helper_unavailable" }));
      });
      socket.once("close", () => {
        if (!settled) finish(Object.assign(new Error("Helper connection closed"), { code: "helper_unavailable" }));
      });
    });
  }
}
