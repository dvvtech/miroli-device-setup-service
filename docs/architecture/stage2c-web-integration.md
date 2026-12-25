# Stage 2C — Web integration & dynamic HTTP listener

Web reads SMC state **only** over the legacy Helper IPC
(`get-setup-mode-status`, read-only). The privileged control IPC
(root-only `enter-setup-mode`/`exit-setup-mode`) is unreachable from Web:
`HelperClient` exposes no enter/exit methods at all.

## Gates compatibility (fail-closed migration)

All gates are exact `"1"` only. The Helper-side capability gate is the
same env name in both processes: `MIROLI_SETUP_CONTROLLER_GATE`.

| Capability (Web env) | `MIROLI_LISTENER_GATE` | `MIROLI_SETUP_MODE` | Behaviour |
|---|---|---|---|
| OFF (default) | not both `1` | — | **Legacy, unchanged:** `ListenerGateError` → exit **78** |
| OFF | `1` | `1` | Legacy static bind (deferred `EADDRNOTAVAIL` retry), as before |
| ON | `0` | any | Process stays alive, listener **never** binds, no exit 78. `MIROLI_LISTENER_GATE` remains the operator master switch. |
| ON | `1` | any | **Dynamic mode:** `MIROLI_SETUP_MODE` is superseded by SMC state (documented migration, not a silent redefinition of the legacy path). Listener binds only per the table below. |

`MIROLI_RADIO_GATE` (Web, HTTP connect route) and
`MIROLI_ENABLE_TRY_CONNECT` (Helper) keep their independent meanings in
both modes. No env defaults were changed anywhere.

## Runtime states → listener

Every poll round (~1 s) fetches a fresh SMC snapshot **and** fresh
adapter facts (same round, sequential). Bind requires both:
`reconciled === true`, state ∈ {`SETUP_ACTIVE`, `CONNECTING`}, and facts
confirming the AP: `available`, interface `wlan0`, `apActive`,
`apVerified`, `wifiState === "ap"`, `ipv4Address === "192.168.4.1"`.
`apVerified` is the production adapter's anchored check (active
connection is the trusted AP profile for the anchored UUID, Activated
with IPv4) — a same-named profile under a foreign UUID reads
`apActive` but never `apVerified`. Missing/false fails closed.

| SMC state | Listener |
|---|---|
| `SETUP_ACTIVE` + facts confirm AP | bound |
| `CONNECTING` + facts confirm AP | stays bound (until STA displaces the AP and facts stop confirming) |
| `ENTERING_SETUP` / `EXITING_SETUP` | never opened on state alone; bound only if facts also confirm (they do not during a transition) |
| `NORMAL` / `RECOVERY_FAILED` / unknown / unreconciled | closed |
| Helper IPC error / invalid shapes | closed (fail-closed); rebind only after a fresh confirmed round |

A configured production host other than `192.168.4.1` never binds in
dynamic mode. Wildcard/loopback hosts remain rejected by the existing
production host validation; loopback exists only as the explicit test seam.

## Unified Wi-Fi connect path

HTTP `POST /api/v1/wifi/connect` is unchanged (`202 Accepted` on
acceptance, `409 connect_busy`, `423 radio_mutations_disabled`, session
and credential validation as before). Behind legacy `try-connect`:

- Capability OFF, or capability ON with `MIROLI_ENABLE_TRY_CONNECT=0`:
  the pre-2C adapter background path (unchanged).
- Capability ON **and** `MIROLI_ENABLE_TRY_CONNECT=1` in the Helper: the
  attempt executes through the SMC in two phases
  (`SMC.connectWifiAccepted`, Stage 2C-R1). `{accepted: true,
  connectGeneration}` is returned **only** after the adapter's
  `beginConnect` has explicitly accepted the attempt with that
  generation — there is no timer-based acceptance. Refusals before begin
  (busy/policy/latch/unavailable) propagate as wire errors; if proven
  acceptance cannot be obtained within the bounded acceptance wait
  (default 2 s), the answer depends on the phase (Stage 2C-R2): before
  `beginConnect` is invoked the intent is cancelled atomically (the SMC
  checks the caller's token in the same tick that would invoke
  `beginConnect`) and the refusal is a safe `operation_timeout` with a
  guarantee that no late radio operation follows; after `beginConnect`
  was invoked but before its result is known, the answer is
  `connect_outcome_unknown` — never a false "did not begin" — and the
  operation keeps its single-flight slot to physical settlement
  (concurrent retries reject busy). Physical
  outcomes (`connected`/`failed`/`recovery_failed`) surface through the
  existing `get-status` reconciliation, and Web accepts **only** the
  terminal outcome whose `connectGeneration` equals the accepted one —
  a previous attempt's outcome is never adopted for a new POST, and an
  attempt that finished before the HTTP response is not lost. After a
  Web restart the latest helper-reported terminal outcome is adopted
  (existing generation-monotonic guards). There is exactly one
  radio-mutation path; SMC single-flight, latch and generation
  confirmation apply inside it.

  Unknown acceptance (`connect_outcome_unknown`, Stage 2C-R3/R4): Web
  records the generation baseline read before the POST and raises its
  adoption floor to it. While unresolved, no terminal outcome at or
  below the baseline is adopted (whatever it was), no outcome is
  guessed, and a repeat POST is `connect_busy` while the Helper reports
  the physical attempt running (or is unreachable). Uncertainty clears
  only on combined evidence (Stage 2C-R4): SMC status shows no active
  operation and is reconciled, the adapter is not connecting, and the
  generation is still exactly the baseline (the attempt provably never
  began) — generation equality with `connecting=false` alone is NOT
  sufficient, because the SMC may have invoked `beginConnect` before
  the adapter advanced its generation. A later generation above the
  baseline with a confirmed terminal outcome and idle SMC adopts
  normally. With no baseline (`null`), observing `connecting` is not
  correlation proof: nothing is adopted or cleared in-process
  (fail-closed until a Web restart, whose fresh adoption path is
  unchanged). A fresh Web process with no local attempt history keeps
  the restart-adoption behaviour above. Adoption under uncertainty
  additionally requires positive SMC evidence (Stage 2C-R5):
  reconciled, known state other than `CONNECTING`, no operation in
  flight. An SMC-backed adapter whose status read fails, is malformed,
  or is unreconciled blocks adoption fail-closed — distinct from a
  legacy adapter with genuinely no SMC API, where the generation proof
  stands alone.

## Race discipline (listener)

Poll rounds are sequential with per-round epochs — a superseded round's
late answer is discarded. Start/stop run through one serialized
latest-wins pump: a decision flip during an in-flight bind corrects to
unbound as soon as the bind settles. A failed bind does not spin; it
retries on the next poll round. Shutdown cancels polling and waits for
the pump only up to a bounded timeout, then force-closes as before.
