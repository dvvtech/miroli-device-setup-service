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
`wifiState === "ap"`, `ipv4Address === "192.168.4.1"`.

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
  attempt executes through `SMC.connectWifi()`. The Helper preflights
  with the SMC's own pure `evaluateConnect` policy on fresh facts, then
  starts the SMC connect in the background and answers `accepted` only
  once the attempt is provably in flight (adapter connect generation
  advanced, connect settled, or a bounded 2 s acceptance window without
  rejection). Pre-begin refusals map to legacy wire codes
  (`connect_busy`/`network_manager_unavailable`); physical outcomes
  (`connected`/`failed`/`recovery_failed`) surface through the existing
  `get-status` reconciliation. There is exactly one radio-mutation path;
  SMC single-flight/coalescing, latch and generation confirmation apply.

## Race discipline (listener)

Poll rounds are sequential with per-round epochs — a superseded round's
late answer is discarded. Start/stop run through one serialized
latest-wins pump: a decision flip during an in-flight bind corrects to
unbound as soon as the bind settles. A failed bind does not spin; it
retries on the next poll round. Shutdown cancels polling and waits for
the pump only up to a bounded timeout, then force-closes as before.
