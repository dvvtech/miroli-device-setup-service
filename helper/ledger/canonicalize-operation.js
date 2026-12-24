import { createHmac, timingSafeEqual } from "node:crypto";

export const CONNECT_FINGERPRINT_VERSION = "connect-fingerprint-v2";

// Canonical, order-independent-by-construction encoding: fields are placed in a
// fixed array order, so JSON key order in the source payload is irrelevant.
// requestId is a transport identifier and is deliberately excluded.
export function canonicalConnectBytes({ deviceEpoch, operationId, ssid, password }) {
  const canonical = [
    CONNECT_FINGERPRINT_VERSION,
    "begin-connect",
    String(deviceEpoch).toLowerCase(),
    String(operationId).toLowerCase(),
    ssid,
    password,
  ];
  return Buffer.from(JSON.stringify(canonical), "utf8");
}

export function hmacSha256(key, bytes) {
  return createHmac("sha256", key).update(bytes).digest();
}

export function fingerprintsEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function normalizeUuidV4(value) {
  if (typeof value !== "string") return null;
  const normalized = value.toLowerCase();
  return UUID_V4.test(normalized) && value.trim() === value ? normalized : null;
}
