const SAFE_TRACKING_ERRORS = new Set([
  "network_manager_unavailable",
  "operation_not_found",
  "operation_timeout",
  "connection_failed",
]);

export class OperationTracker {
  #adapter;
  #completionHandler;
  #pollIntervalMs;
  #timeoutMs;
  #statusCallTimeoutMs;
  #maxPolls;
  #now;
  #active = new Map();
  #completed = new Map();
  #maxRemembered;

  constructor({
    adapter,
    completionHandler,
    pollIntervalMs = 500,
    timeoutMs = 30_000,
    statusCallTimeoutMs = 2_000,
    maxPolls = 60,
    now = () => Date.now(),
    maxRemembered = 256,
  } = {}) {
    if (!adapter || !completionHandler) throw new TypeError("adapter and completionHandler are required");
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1
        || !Number.isFinite(timeoutMs) || timeoutMs < 1
        || !Number.isFinite(statusCallTimeoutMs) || statusCallTimeoutMs < 1
        || !Number.isInteger(maxPolls) || maxPolls < 1) {
      throw new TypeError("Operation tracking limits must be positive finite values");
    }
    this.#adapter = adapter;
    this.#completionHandler = completionHandler;
    this.#pollIntervalMs = pollIntervalMs;
    this.#timeoutMs = timeoutMs;
    this.#statusCallTimeoutMs = statusCallTimeoutMs;
    this.#maxPolls = maxPolls;
    this.#now = now;
    this.#maxRemembered = maxRemembered;
  }

  start(operationId) {
    if (this.#active.has(operationId)) return this.#active.get(operationId);
    if (this.#completed.has(operationId)) return Promise.resolve(this.#completed.get(operationId));

    const promise = this.#track(operationId)
      .catch(() => this.#completionHandler.fail(operationId, "connection_failed"))
      .then((result) => {
        this.#completed.set(operationId, result);
        while (this.#completed.size > this.#maxRemembered) {
          this.#completed.delete(this.#completed.keys().next().value);
        }
        return result;
      })
      .finally(() => this.#active.delete(operationId));
    this.#active.set(operationId, promise);
    return promise;
  }

  waitFor(operationId) {
    if (this.#active.has(operationId)) return this.#active.get(operationId);
    return Promise.resolve(this.#completed.get(operationId) ?? null);
  }

  getCompletedResult(operationId) {
    const result = this.#completed.get(operationId);
    return result ? { ...result } : null;
  }

  async #track(operationId) {
    const startedAt = this.#now();
    for (let poll = 0; poll < this.#maxPolls; poll += 1) {
      const elapsed = this.#now() - startedAt;
      const remaining = this.#timeoutMs - elapsed;
      if (remaining <= 0) break;
      await delay(Math.min(this.#pollIntervalMs, remaining));
      if (this.#now() - startedAt >= this.#timeoutMs) break;

      let status;
      try {
        const remainingMs = this.#timeoutMs - (this.#now() - startedAt);
        status = await withTimeout(this.#adapter.getOperationStatus(operationId), Math.min(this.#statusCallTimeoutMs, remainingMs));
      } catch (error) {
        const code = SAFE_TRACKING_ERRORS.has(error?.code) ? error.code : "connection_failed";
        return this.#completionHandler.fail(operationId, code);
      }

      if (status.state === "connected" || status.state === "failed") {
        return this.#completionHandler.processStatus(operationId, status);
      }
    }
    return this.#completionHandler.fail(operationId, "operation_timeout");
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("Operation status timed out"), { code: "operation_timeout" })), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
