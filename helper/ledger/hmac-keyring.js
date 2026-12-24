import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { hmacSha256 } from "./canonicalize-operation.js";
import { identityUnavailable, ledgerUnavailable } from "./ledger-errors.js";
import { assertProtectedFile } from "./protected-file.js";

export const KEYRING_FILENAME = "hmac-keyring.json";
const KEY_BYTES = 32;

export class HmacKeyring {
  #keys;
  #currentVersion;

  constructor({ keys, currentVersion }) {
    this.#keys = new Map(Object.entries(keys).map(([v, b64]) => [Number(v), Buffer.from(b64, "base64")]));
    this.#currentVersion = currentVersion;
    for (const key of this.#keys.values()) {
      if (key.length !== KEY_BYTES) throw identityUnavailable("HMAC keyring contains a malformed key");
    }
    if (!this.#keys.has(currentVersion)) throw identityUnavailable("HMAC keyring is missing the current key version");
  }

  get currentVersion() { return this.#currentVersion; }
  versions() { return [...this.#keys.keys()].sort((a, b) => a - b); }

  keyFor(version) {
    const key = this.#keys.get(Number(version));
    if (!key) throw ledgerUnavailable("Required HMAC key version is unavailable", { reason: "missing_key_version" });
    return key;
  }

  fingerprint(bytes, version = this.#currentVersion) {
    return hmacSha256(this.keyFor(version), bytes);
  }

  toJSON() {
    return {
      version: 1,
      currentKeyVersion: this.#currentVersion,
      keys: Object.fromEntries([...this.#keys.entries()].map(([v, k]) => [v, k.toString("base64")])),
    };
  }
}

export function keyringPath(stateDir) {
  return path.join(stateDir, KEYRING_FILENAME);
}

export function loadKeyring(stateDir) {
  const file = keyringPath(stateDir);
  if (!existsSync(file)) throw identityUnavailable("HMAC keyring is missing", { reason: "keyring_missing" });
  assertProtectedFile(file, 0o600, "HMAC keyring file");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw identityUnavailable("HMAC keyring is damaged", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1
      || !parsed.keys || typeof parsed.keys !== "object" || Array.isArray(parsed.keys)
      || !Number.isInteger(parsed.currentKeyVersion)) {
    throw identityUnavailable("HMAC keyring is damaged");
  }
  return new HmacKeyring({ keys: parsed.keys, currentVersion: parsed.currentKeyVersion });
}

// Creates the keyring only as part of explicit initial provisioning; refuse to
// overwrite an existing keyring. The caller owns the decision that no ledger yet exists.
export function createInitialKeyring(stateDir) {
  const file = keyringPath(stateDir);
  if (existsSync(file)) throw identityUnavailable("HMAC keyring already exists");
  const keyring = new HmacKeyring({
    keys: { 1: randomBytes(KEY_BYTES).toString("base64") },
    currentVersion: 1,
  });
  writeJsonAtomic(file, keyring.toJSON(), 0o600);
  return keyring;
}

export function writeJsonAtomic(filePath, value, mode = 0o600) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, filePath);
  if (process.platform !== "win32") {
    const dirFd = openSync(path.dirname(filePath), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  }
}
