import { MAX_HELPER_FRAME_BYTES, HelperProtocolError } from "./helper-protocol.js";

export function encodeFrame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (body.length === 0) throw new HelperProtocolError("invalid_frame", "Empty frames are not allowed");
  if (body.length > MAX_HELPER_FRAME_BYTES) throw new HelperProtocolError("frame_too_large", "Helper frame exceeds the configured limit");
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}
