import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const digest = (value) => createHash("sha256").update(value, "utf8").digest();

export class SetupSessionManager {
  #bootstrap = null;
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
    this.#bootstrap = {
      hash: digest(token).toString("hex"),
      expiresAt: this.#now() + this.#bootstrapTtlMs,
    };
    return token;
  }

  exchangeBootstrapToken(token) {
    if (typeof token !== "string" || token.length > 128) {
      return null;
    }
    this.#prune();
    const tokenHash = digest(token);
    const active = this.#bootstrap;
    const expectedHash = active ? Buffer.from(active.hash, "hex") : digest("invalid-bootstrap-token");
    const matches = timingSafeEqual(tokenHash, expectedHash);
    if (!active || !matches || active.expiresAt <= this.#now()) return null;

    this.#bootstrap = null;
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
    if (this.#bootstrap?.expiresAt <= now) this.#bootstrap = null;
    for (const [key, expiresAt] of this.#sessions) {
      if (expiresAt <= now) this.#sessions.delete(key);
    }
  }
}
