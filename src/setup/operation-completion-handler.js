import { isIPv4 } from "node:net";

const SAFE_COMPLETION_ERRORS = new Set([
  "network_manager_unavailable",
  "network_not_found",
  "wrong_password",
  "ipv4_not_obtained",
  "connection_failed",
  "operation_not_found",
  "operation_timeout",
]);

export class OperationCompletionHandler {
  #adapter;
  #stateMachine;
  #processed = new Map();
  #inFlight = new Map();
  #maxRemembered;

  constructor({ adapter, stateMachine, maxRemembered = 256 } = {}) {
    if (!adapter || !stateMachine) throw new TypeError("adapter and stateMachine are required");
    this.#adapter = adapter;
    this.#stateMachine = stateMachine;
    this.#maxRemembered = maxRemembered;
  }

  async process(operationId) {
    return this.#processUsing(operationId, () => this.#adapter.getOperationStatus(operationId));
  }

  async processStatus(operationId, status) {
    return this.#processUsing(operationId, async () => status);
  }

  async #processUsing(operationId, readStatus) {
    validateOperationId(operationId);
    if (this.#processed.has(operationId)) return { ...this.#processed.get(operationId), alreadyProcessed: true };
    if (this.#inFlight.has(operationId)) return this.#inFlight.get(operationId);

    const pending = this.#processOnce(operationId, readStatus);
    this.#inFlight.set(operationId, pending);
    try {
      return await pending;
    } finally {
      this.#inFlight.delete(operationId);
    }
  }

  fail(operationId, error = "connection_failed") {
    if (typeof operationId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(operationId)) {
      throw new TypeError("operationId is invalid");
    }
    if (this.#processed.has(operationId)) return { ...this.#processed.get(operationId), alreadyProcessed: true };
    const safeError = SAFE_COMPLETION_ERRORS.has(error) ? error : "connection_failed";
    return this.#complete(operationId, { state: "failed", error: safeError });
  }

  async #processOnce(operationId, readStatus) {
    let operation;
    try {
      operation = await readStatus();
    } catch (error) {
      const code = SAFE_COMPLETION_ERRORS.has(error?.code) ? error.code : "connection_failed";
      return this.#complete(operationId, { state: "failed", error: code });
    }

    if (operation.state !== "connected" && operation.state !== "failed") {
      return { operationId, processed: false, state: operation.state };
    }

    if (operation.state === "connected" && isIPv4(operation.ipv4Address ?? "")) {
      return this.#complete(operationId, {
        state: "connected",
        ipv4Address: operation.ipv4Address,
      });
    }

    const error = operation.state === "connected"
      ? "ipv4_not_obtained"
      : SAFE_COMPLETION_ERRORS.has(operation.error) ? operation.error : "connection_failed";
    return this.#complete(operationId, { state: "failed", error });
  }

  #complete(operationId, outcome) {
    if (this.#stateMachine.state === "CONNECTING") {
      this.#stateMachine.transition(outcome.state === "connected" ? "CONNECTED" : "RECOVERY");
    }
    const result = { operationId, processed: true, ...outcome };
    this.#processed.set(operationId, result);
    while (this.#processed.size > this.#maxRemembered) {
      this.#processed.delete(this.#processed.keys().next().value);
    }
    return result;
  }
}

function validateOperationId(operationId) {
  if (typeof operationId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(operationId)) {
    throw new TypeError("operationId is invalid");
  }
}
