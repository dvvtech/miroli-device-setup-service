import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const digest = (value) => createHash("sha256").update(value, "utf8").digest();

export class SetupSessionManager {
  #bootstraps = new Map();
  #sessions = new Map();
  #now;
  #bootstrapTtlMs;
  #sessionTtlMs;

  constructor({ now = () => Date.now(), bootstrapTtlMs = 10 * 60_000, sessionTtlMs = 15 * 60_000 } = {}) {
    this.#now = now;
    this.#bootstrapTtlMs = bootstrapTtlMs;
    this.#sessionTtlMs = sessionTtlMs;
  }

  createBootstrapToken() {
    this.#prune();
    const token = randomBytes(32).toString("base64url");
    this.#bootstraps.set(digest(token).toString("hex"), this.#now() + this.#bootstrapTtlMs);
    return token;
  }

  exchangeBootstrapToken(token) {
    if (typeof token !== "string" || token.length > 128) {
      return null;
    }
    this.#prune();
    const tokenHash = digest(token);
    const key = tokenHash.toString("hex");
    const expiresAt = this.#bootstraps.get(key);
    const expectedHash = expiresAt === undefined ? digest("invalid-bootstrap-token") : Buffer.from(key, "hex");
    const matches = timingSafeEqual(tokenHash, expectedHash);
    if (!matches || expiresAt <= this.#now()) {
      this.#bootstraps.delete(key);
      return null;
    }

    this.#bootstraps.delete(key);
    const sessionId = randomBytes(32).toString("base64url");
    this.#sessions.set(digest(sessionId).toString("hex"), this.#now() + this.#sessionTtlMs);
    return { sessionId, expiresAt: this.#now() + this.#sessionTtlMs };
  }

  isSessionValid(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length > 128) {
      return false;
    }
    this.#prune();
    const sessionHash = digest(sessionId);
    const key = sessionHash.toString("hex");
    const expiresAt = this.#sessions.get(key);
    const expectedHash = expiresAt === undefined ? digest("invalid-session") : Buffer.from(key, "hex");
    const matches = timingSafeEqual(sessionHash, expectedHash);
    return matches && expiresAt > this.#now();
  }

  revokeSession(sessionId) {
    if (typeof sessionId === "string") {
      this.#sessions.delete(digest(sessionId).toString("hex"));
    }
  }

  #prune() {
    const now = this.#now();
    for (const [key, expiresAt] of this.#bootstraps) {
      if (expiresAt <= now) this.#bootstraps.delete(key);
    }
    for (const [key, expiresAt] of this.#sessions) {
      if (expiresAt <= now) this.#sessions.delete(key);
    }
  }
}
