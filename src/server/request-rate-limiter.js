export class RequestRateLimiter {
  #windows = new Map();
  #now;
  #maxKeys;
  #limits;

  constructor({
    now = () => Date.now(),
    maxKeys = 128,
    limits = {
      bootstrap: { count: 6, windowMs: 60_000 },
      session: { count: 8, windowMs: 60_000 },
      scan: { count: 12, windowMs: 60_000 },
      connect: { count: 3, windowMs: 60_000 },
      operation: { count: 30, windowMs: 60_000 },
      rollback: { count: 3, windowMs: 60_000 },
    },
  } = {}) {
    this.#now = now;
    this.#maxKeys = maxKeys;
    this.#limits = limits;
  }

  allow(bucket, clientKey = "local") {
    const policy = this.#limits[bucket];
    if (!policy) throw new TypeError("Unknown rate-limit bucket");
    const now = this.#now();
    const key = `${bucket}:${String(clientKey).slice(0, 64)}`;
    const recent = (this.#windows.get(key) ?? []).filter((timestamp) => timestamp > now - policy.windowMs);
    if (recent.length >= policy.count) {
      this.#windows.set(key, recent);
      return false;
    }
    recent.push(now);
    this.#windows.delete(key);
    this.#windows.set(key, recent);
    while (this.#windows.size > this.#maxKeys) {
      this.#windows.delete(this.#windows.keys().next().value);
    }
    return true;
  }
}
