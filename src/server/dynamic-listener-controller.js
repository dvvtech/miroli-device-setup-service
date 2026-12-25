// Stage 2C: dynamic HTTP listener lifecycle for the capability-ON mode.
//
// The Web process stays alive while MIROLI_SETUP_CONTROLLER_GATE=1, but
// the HTTP listener exists only while the SMC reports a confirmed Setup
// AP. The SMC state ALONE never opens the listener: every poll round
// freshly re-reads (a) the SMC snapshot over the legacy Helper IPC and
// (b) plain adapter facts, and binds only when both confirm the AP on
// the expected interface with the expected address (192.168.4.1 in
// production). Any error, unknown/stale shape, or non-confirmed state
// means "not bound" — fail closed.
//
// Race discipline:
//  - Poll rounds are sequential (next tick scheduled after the previous
//    round settles), each round has an epoch; results from a superseded
//    round are discarded instead of applied.
//  - Start/stop operations run through one serialized pump with a
//    latest-wins desired state: if a newer poll flips the decision while
//    a bind is in flight, the pump corrects itself (unbinds) as soon as
//    the bind settles. No parallel start/stop, no double bind
//    (startListener itself is idempotent when already listening, and
//    the pump tracks the actual listening state).
//  - Shutdown is bounded: stop() cancels polling and waits for the pump
//    only up to shutdownTimeoutMs.

export const SETUP_AP_ADDRESS = "192.168.4.1";
export const SETUP_AP_INTERFACE = "wlan0";

const SMC_STATES = new Set([
  "NORMAL", "ENTERING_SETUP", "SETUP_ACTIVE", "CONNECTING", "EXITING_SETUP", "RECOVERY_FAILED",
]);

// Pure decision: may the listener be bound (or stay bound) right now?
// `smcStatus` is the (untrusted) legacy-IPC snapshot, `facts` the fresh
// adapter getStatus() result from the SAME poll round. Returns a reason
// string for diagnostics; only `bind: true` with reason
// "setup-ap-confirmed" may open the listener.
export function evaluateDynamicListenerDecision({
  smcStatus,
  facts,
  expectedInterface = SETUP_AP_INTERFACE,
  expectedApAddress = SETUP_AP_ADDRESS,
  requireProductionApAddress = true,
} = {}) {
  const deny = (reason) => ({ bind: false, reason });
  if (!smcStatus || typeof smcStatus !== "object" || Array.isArray(smcStatus)) {
    return deny("smc-status-invalid");
  }
  if (smcStatus.reconciled !== true) return deny("smc-not-reconciled");
  if (!SMC_STATES.has(smcStatus.state)) return deny("smc-state-unknown");
  if (smcStatus.state !== "SETUP_ACTIVE" && smcStatus.state !== "CONNECTING") {
    // NORMAL / ENTERING_SETUP / EXITING_SETUP / RECOVERY_FAILED: the
    // listener never opens on these states alone (for CONNECTING the
    // facts below must still prove the AP).
    return deny(`smc-state-${smcStatus.state.toLowerCase()}`);
  }
  if (requireProductionApAddress && expectedApAddress !== SETUP_AP_ADDRESS) {
    return deny("unexpected-bind-address");
  }
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) {
    return deny("facts-invalid");
  }
  if (facts.available !== true) return deny("adapter-unavailable");
  if (facts.interface !== expectedInterface) return deny("interface-mismatch");
  if (facts.apActive !== true) return deny("ap-not-active");
  // Stage 2C-R1 (F3): anchored verification from the production adapter
  // (active connection is the trusted AP profile for the anchored UUID).
  // A same-name profile with a different UUID reads apActive but never
  // apVerified — and a missing field (older helper) fails closed too.
  if (facts.apVerified !== true) return deny("ap-not-verified");
  if (facts.wifiState !== "ap") return deny("wifi-not-ap-mode");
  if (facts.ipv4Address !== expectedApAddress) return deny("ap-address-mismatch");
  return { bind: true, reason: "setup-ap-confirmed" };
}

export class DynamicListenerController {
  #getSetupModeStatus;
  #getFacts;
  #startListener;
  #stopListener;
  #isListening;
  #pollIntervalMs;
  #shutdownTimeoutMs;
  #logger;
  #expectedInterface;
  #expectedApAddress;
  #requireProductionApAddress;
  #timer = null;
  #stopped = true;
  #roundSeq = 0;
  #desired = null; // latest decision: true (bound) / false (unbound)
  #actual = false; // last known physical listener state
  #pumpPromise = null;

  constructor({
    getSetupModeStatus,
    getFacts,
    startListener,
    stopListener,
    isListening,
    expectedInterface = SETUP_AP_INTERFACE,
    expectedApAddress = SETUP_AP_ADDRESS,
    requireProductionApAddress = true,
    pollIntervalMs = 1_000,
    shutdownTimeoutMs = 2_000,
    logger = null,
  } = {}) {
    for (const [name, fn] of Object.entries({
      getSetupModeStatus, getFacts, startListener, stopListener, isListening,
    })) {
      if (typeof fn !== "function") throw new TypeError(`DynamicListenerController requires ${name}()`);
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0
        || !Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
      throw new RangeError("Invalid dynamic listener controller timing");
    }
    this.#getSetupModeStatus = getSetupModeStatus;
    this.#getFacts = getFacts;
    this.#startListener = startListener;
    this.#stopListener = stopListener;
    this.#isListening = isListening;
    this.#expectedInterface = expectedInterface;
    this.#expectedApAddress = expectedApAddress;
    this.#requireProductionApAddress = requireProductionApAddress !== false;
    this.#pollIntervalMs = pollIntervalMs;
    this.#shutdownTimeoutMs = shutdownTimeoutMs;
    this.#logger = logger;
    this.#actual = false;
  }

  get running() { return !this.#stopped; }
  get bound() { return this.#actual; }

  start() {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#scheduleNext(0);
  }

  async stop() {
    this.#stopped = true;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    const pump = this.#pumpPromise;
    if (pump) {
      // Bounded: a stuck bind/stop must not hang shutdown forever. The
      // caller (app.stop) still force-closes the HTTP server itself.
      await Promise.race([
        pump.catch(() => {}),
        new Promise((resolve) => { const t = setTimeout(resolve, this.#shutdownTimeoutMs); t.unref?.(); }),
      ]);
    }
  }

  #scheduleNext(delayMs) {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.pollOnce()
        .catch(() => this.#setDesired(false))
        .finally(() => this.#scheduleNext(this.#pollIntervalMs));
    }, delayMs);
    this.#timer.unref?.();
  }

  // One poll round. Fetches are sequential and fresh: SMC snapshot first,
  // then adapter facts — a bind decision requires BOTH from this round.
  // Returns the applied decision, or null when the round was discarded
  // as superseded/stopped.
  async pollOnce() {
    const round = ++this.#roundSeq;
    let decision;
    try {
      const smcStatus = await this.#getSetupModeStatus();
      if (round !== this.#roundSeq || this.#stopped) return null;
      const facts = await this.#getFacts();
      if (round !== this.#roundSeq || this.#stopped) return null;
      decision = evaluateDynamicListenerDecision({
        smcStatus,
        facts,
        expectedInterface: this.#expectedInterface,
        expectedApAddress: this.#expectedApAddress,
        requireProductionApAddress: this.#requireProductionApAddress,
      });
    } catch {
      // Helper IPC failure (or adapter failure): fail closed.
      if (round !== this.#roundSeq || this.#stopped) return null;
      decision = { bind: false, reason: "helper-unavailable" };
    }
    this.#log("decision", { bind: decision.bind, reason: decision.reason });
    this.#setDesired(decision.bind);
    return decision;
  }

  #setDesired(bind) {
    this.#desired = bind;
    void this.#pump();
  }

  // Serialized latest-wins pump. Runs until desired == actual; a flip
  // arriving mid-bind is picked up by the loop condition immediately
  // after the in-flight operation settles (corrective unbind/bind).
  // A failed start/stop breaks the loop (actual re-read from the
  // server) and waits for the next poll instead of spinning hot.
  #pump() {
    if (this.#pumpPromise) return this.#pumpPromise;
    let failed = false;
    this.#pumpPromise = (async () => {
      while (!this.#stopped && this.#desired !== null && this.#desired !== this.#actual) {
        const want = this.#desired;
        try {
          if (want) await this.#startListener();
          else await this.#stopListener();
          this.#actual = this.#isListening();
        } catch (error) {
          failed = true;
          this.#actual = this.#isListening();
          this.#log("lifecycle-failed", { want, code: error?.code ?? null });
          break;
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.#pumpPromise = null;
        // Re-pump only when a newer desired value arrived during the
        // final microtasks; a failed attempt waits for the next poll
        // round instead of hot-looping a failing bind.
        if (!failed && !this.#stopped && this.#desired !== null && this.#desired !== this.#actual) {
          void this.#pump();
        }
      });
    return this.#pumpPromise;
  }

  #log(event, fields) {
    try { this.#logger?.debug?.(`dynamic-listener ${event}`, fields); } catch { /* logging never breaks lifecycle */ }
  }
}
