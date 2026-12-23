import { MAX_HELPER_FRAME_BYTES, HelperProtocolError } from "./helper-protocol.js";

export class FrameDecoder {
  #buffer = Buffer.alloc(0);
  #expected = null;

  constructor({ maxFramesPerPush = 64 } = {}) { this.maxFramesPerPush = maxFramesPerPush; }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    const frames = [];
    while (true) {
      if (this.#expected === null) {
        if (this.#buffer.length < 4) break;
        this.#expected = this.#buffer.readUInt32BE(0);
        this.#buffer = this.#buffer.subarray(4);
        if (this.#expected === 0) throw new HelperProtocolError("invalid_frame", "Empty frames are not allowed");
        if (this.#expected > MAX_HELPER_FRAME_BYTES) throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
      }
      if (this.#buffer.length < this.#expected) break;
      if (frames.length >= this.maxFramesPerPush) throw new HelperProtocolError("too_many_frames", "Too many frames arrived at once");
      frames.push(this.#buffer.subarray(0, this.#expected));
      this.#buffer = this.#buffer.subarray(this.#expected);
      this.#expected = null;
    }
    return frames;
  }

  get hasPartialFrame() { return this.#expected !== null || this.#buffer.length > 0; }
}
