import test from "node:test";
import assert from "node:assert/strict";
import { validateSsid, validateWifiPassword, validateWifiCredentials } from "../../src/setup/wifi-credentials.js";

test("validates SSID length as UTF-8 bytes", () => {
  assert.equal(validateSsid("Example-Home"), "Example-Home");
  assert.equal(validateSsid("я".repeat(16)), "я".repeat(16));
  assert.throws(() => validateSsid("я".repeat(17)), { code: "invalid_ssid" });
  assert.throws(() => validateSsid("bad\nssid"), { code: "invalid_ssid" });
});

test("validates Wi-Fi passphrases and raw PSKs", () => {
  assert.equal(validateWifiPassword("temporary-test-pass"), "temporary-test-pass");
  assert.equal(validateWifiPassword("a".repeat(64)), "a".repeat(64));
  assert.throws(() => validateWifiPassword("short"), { code: "invalid_password" });
  assert.throws(() => validateWifiPassword("x".repeat(64)), { code: "invalid_password" });
});

test("validates the credential object and rejects non-object input", () => {
  assert.deepEqual(validateWifiCredentials({ ssid: "Example-Home", password: "temporary-test-pass", security: "WPA2-PSK" }), {
    ssid: "Example-Home",
    password: "temporary-test-pass",
    security: "WPA2-PSK",
  });
  assert.throws(() => validateWifiCredentials(null), { code: "invalid_request" });
  assert.throws(() => validateWifiCredentials({ ssid: "Example-Home", password: "temporary-test-pass", security: "WPA2-PSK", command: "id" }), { code: "invalid_request" });
});
