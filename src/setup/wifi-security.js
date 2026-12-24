// Canonical Wi-Fi security labels shared by scan results, the HTTP API, the
// helper wire protocol and profile construction. The constant names are the
// internal security-mode types; the values keep the existing scan/API label
// style (see securityLabel in the D-Bus adapter and safeNetwork in the API
// server), so the scan response contract does not change.
export const WifiSecurity = Object.freeze({
  OPEN: "Open",
  WPA2_PSK: "WPA2-PSK",
  WPA3_SAE: "WPA3-SAE",
  WPA2_WPA3_TRANSITION: "WPA2/WPA3",
  UNKNOWN: "Unknown",
});

const CONNECTABLE = new Set([
  WifiSecurity.OPEN,
  WifiSecurity.WPA2_PSK,
  WifiSecurity.WPA3_SAE,
  WifiSecurity.WPA2_WPA3_TRANSITION,
]);

/**
 * Normalize a security value arriving from a scan result or a client request
 * to its canonical label, or return null when it is not a connectable mode.
 * Only the exact canonical labels are accepted: legacy/ambiguous labels such
 * as "WPA2" or "WPA3" alone, the scan-only labels "WEP", "WPA1-PSK" and
 * "WPA-Enterprise", "Unknown", non-strings and missing values are all null.
 * The SSID and the mere presence of a password are never used as evidence.
 */
export function normalizeWifiSecurity(value) {
  return typeof value === "string" && CONNECTABLE.has(value) ? value : null;
}

export function isOpenSecurity(security) {
  return security === WifiSecurity.OPEN;
}
