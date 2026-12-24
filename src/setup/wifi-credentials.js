import { normalizeWifiSecurity } from "./wifi-security.js";

export class WifiValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WifiValidationError";
    this.code = code;
  }
}

export function validateSsid(ssid) {
  if (typeof ssid !== "string" || ssid.length === 0) {
    throw new WifiValidationError("invalid_ssid", "SSID is required");
  }
  const byteLength = Buffer.byteLength(ssid, "utf8");
  if (byteLength > 32 || /[\u0000-\u001f\u007f]/u.test(ssid)) {
    throw new WifiValidationError("invalid_ssid", "SSID must be 1 to 32 UTF-8 bytes without control characters");
  }
  return ssid;
}

export function validateWifiPassword(password) {
  if (typeof password !== "string") {
    throw new WifiValidationError("invalid_password", "A Wi-Fi password is required");
  }
  const byteLength = Buffer.byteLength(password, "utf8");
  const rawPsk = /^[a-fA-F0-9]{64}$/u.test(password);
  if (!rawPsk && (byteLength < 8 || byteLength > 63)) {
    throw new WifiValidationError("invalid_password", "Wi-Fi password must be 8 to 63 UTF-8 bytes or a 64-digit PSK");
  }
  if (/[\u0000-\u001f\u007f]/u.test(password)) {
    throw new WifiValidationError("invalid_password", "Wi-Fi password contains unsupported control characters");
  }
  return password;
}

export function validateWifiCredentials(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WifiValidationError("invalid_request", "Expected a JSON object");
  }
  if (Object.keys(input).some((key) => key !== "ssid" && key !== "password" && key !== "security")) {
    throw new WifiValidationError("invalid_request", "Unsupported Wi-Fi request field");
  }
  const security = normalizeWifiSecurity(input.security);
  if (!security) {
    throw new WifiValidationError("unsupported_security", "Unsupported Wi-Fi security mode");
  }
  const ssid = validateSsid(input.ssid);
  if (security === "Open") {
    if (input.password != null && input.password !== "") {
      throw new WifiValidationError("invalid_password", "An open network must not carry a password");
    }
    return { ssid, password: null, security };
  }
  return {
    ssid,
    password: validateWifiPassword(input.password),
    security,
  };
}
