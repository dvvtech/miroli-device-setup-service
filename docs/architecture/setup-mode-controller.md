# Setup Mode Controller

Stage 1 design and implementation notes. Baseline: production commit
`e4864ad841382fbde2e1fc18144e65ed1b31e46c`. The controller described here
is implemented locally in `helper/setup-mode/` and is **not** wired into
the production Helper entrypoint, systemd units, or any radio operation.

## 1. Purpose and responsibility boundaries

The Setup Mode Controller (SMC) is the single Helper-side authority for
"is this device in Wi-Fi setup mode, and may it enter or leave it". It
exists so that entering and leaving setup mode becomes a controlled,
confirmed runtime transition instead of manual editing of env files plus
service restarts.

Responsibilities:

- Own the setup-mode state vocabulary and transition rules (policy).
- Serialize enter / exit / connect operations: exactly one runs at a time.
- Confirm every claimed state against fresh adapter facts before
  declaring it (never announce SETUP_ACTIVE or NORMAL on intention).
- Fail closed: an unconfirmed outcome lands in `RECOVERY_FAILED`, and the
  controller never clears the underlying recovery latch itself.
- Never delete saved Wi-Fi profiles, never log credentials.

Non-responsibilities (unchanged, owned elsewhere):

- NetworkManager mechanics, profile creation, connection attempts,
  AP recovery after failed connects: `NetworkManagerDbusAdapter` and
  `TryConnector` in `helper/network/`.
- Setup AP provisioning (one-off, privileged): `helper/provisioning/`.
- The user-facing setup session (bootstrap token, UI flow, outcome
  presentation): Web (`src/setup/`, `src/server/`).
- Command sources — first-time provisioning policy, GPIO button, future
  Device Agent / Miroli app: **not implemented in Stage 1**. They are
  future callers of the same internal operations.

## 2. Why the controller lives in the Helper

Analysis of the existing architecture (all paths relative to repo root):

- `helper/service/helper-entry.js` builds `NetworkManagerDbusAdapter`,
  starts the NetworkManager restart watcher, runs startup
  reconciliation, and only then listens on the Unix socket. There is no
  SQLite ledger and no Helper state directory.
- The wire protocol (`helper/protocol/helper-protocol.js`) is v2 over the
  socket; operations today are `get-identity`, `get-status`, `scan-wifi`,
  `ensure-setup-profile`, `try-connect`. Error codes pass through a
  `SAFE_ERROR_CODES` allowlist; results are scanned for secret field
  names. Peer credentials (`SO_PEERCRED`) gate every connection before
  any frame is decoded.
- Requests are serialized **per connection only**. Across connections
  there is no lock in `UnixSocketServer`/`HelperService`, and the Web
  client opens one connection per request. Therefore neither the socket
  layer nor Web can serialize radio operations: the only existing
  serialization points are inside the NM adapter (`#currentAttempt`,
  `#currentRecovery`, `#startupReconciliation`, `#nmRecovery`,
  `#pendingForcedReconciliation`). The SMC is placed in the Helper to sit
  directly on that boundary and to be covered by the same peer-auth and
  privilege model.
- The recovery latch today is in-memory and Helper-authoritative:
  `NetworkManagerDbusAdapter.#retryBlocked` is set on a confirmed
  `recovery_failed` outcome and is **never cleared** during the process
  lifetime; `#startupBlocked` is cleared only by a successful
  reconciliation. Web keeps a mirror (`lastConnectOutcome` in
  `src/server/api-server.js`) adopted from `getStatus()`. The SMC reads
  these latch flags through its adapter port and adopts them; it never
  resets them.
- No enter/exit primitive exists today. There is no wire operation, no
  adapter method, and no `DeactivateConnection` wrapper in
  `NmDbusClient` (`helper/network/nm-dbus-client.js`); leaving a
  connection happens only implicitly when another profile is activated.
  AP entry today happens only via recovery (`restoreSetupAp`) or an
  operator. Stage 2 must add the primitives **inside the adapter**,
  reusing its single-flight slots and the strict Setup AP verification
  (`isSetupApProfile`: profile id `miroli-setup-ap`, `mode:"ap"`, UUID
  equal to the anchored UUID from `MIROLI_SETUP_AP_UUID` or
  `/etc/miroli/setup-ap-uuid`). The SMC will not duplicate that logic.

## 3. Relationship to the existing Web state machine

`src/setup/state-machine.js:SetupStateMachine`
(`NORMAL, SETUP_STARTING, SETUP_READY, CONNECT_REQUESTED, CONNECTING,
CONNECTED, RECOVERY`) is an in-memory, Web-owned *session presentation*
machine: it models the user's setup flow, it is seeded from the
`MIROLI_SETUP_MODE` env gate, and nothing is persisted. It does not know
confirmed radio facts.

The SMC is the authority for *setup-mode/radio* facts. The two machines
are not competitors because they answer different questions, but to keep
one source of truth the mapping must be one-directional in Stage 2:
SMC status drives the Web machine, never the reverse. Indicative
mapping: SMC `NORMAL` → Web `NORMAL`; `ENTERING_SETUP` → `SETUP_STARTING`;
`SETUP_ACTIVE` → `SETUP_READY`; `CONNECTING` → `CONNECTING`;
confirmed connect → `CONNECTED`; `EXITING_SETUP`/`RECOVERY_FAILED` →
`NORMAL`/`RECOVERY`. Replacing the env-derived Web initial state with
SMC-derived state is a Stage 2 change requiring owner sign-off (§9).

`OperationTracker` and `OperationCompletionHandler` in `src/setup/` are
legacy (defined but not instantiated in production); they are out of
scope and were left untouched.

## 4. States and allowed transitions

Implemented in `helper/setup-mode/state.js` (vocabulary + transition
table) and `helper/setup-mode/policy.js` (guards over state + facts).

```mermaid
stateDiagram-v2
    [*] --> NORMAL
    NORMAL --> ENTERING_SETUP: enterSetupMode (guards pass)
    ENTERING_SETUP --> SETUP_ACTIVE: AP activation confirmed by facts
    ENTERING_SETUP --> NORMAL: activation failed / unconfirmed, AP inactive
    ENTERING_SETUP --> RECOVERY_FAILED: outcome unknown or latch reported
    SETUP_ACTIVE --> CONNECTING: connectWifi
    SETUP_ACTIVE --> EXITING_SETUP: exitSetupMode
    SETUP_ACTIVE --> RECOVERY_FAILED: latch reported by adapter
    CONNECTING --> NORMAL: connected confirmed, AP displaced
    CONNECTING --> SETUP_ACTIVE: failed, AP recovery confirmed
    CONNECTING --> RECOVERY_FAILED: recovery unconfirmed / latched
    EXITING_SETUP --> NORMAL: AP inactive confirmed by facts
    EXITING_SETUP --> SETUP_ACTIVE: deactivation failed / unconfirmed
    EXITING_SETUP --> RECOVERY_FAILED: outcome unknown or latch reported
    RECOVERY_FAILED --> RECOVERY_FAILED: terminal in-process
```

Rules embodied in the table:

- `RECOVERY_FAILED` has no outgoing transitions. The only ways out are
  external to the controller: `reconcile()` adopting fresh facts in
  which the owning adapter no longer reports a latch (production
  `#retryBlocked` never clears in-process, so this does not occur), or a
  Helper restart re-deriving state from NetworkManager facts.
- Transitional states (`ENTERING_SETUP`, `EXITING_SETUP`, `CONNECTING`)
  always settle to a state proven by a fresh `getFacts()` read; if facts
  cannot be read, the landing state is `RECOVERY_FAILED`.
- `reconcile()` derives purely from facts: latch →
  `RECOVERY_FAILED`; connecting → `CONNECTING`; AP active →
  `SETUP_ACTIVE`; otherwise `NORMAL`. It never activates anything.

## 5. Operations and behavior

`SetupModeController` (`helper/setup-mode/controller.js`) exposes:

- `enterSetupMode()` — from `NORMAL` only. Checks latch/connect guards,
  transitions to `ENTERING_SETUP`, calls the port's `activateSetupAp()`,
  then re-reads facts: `SETUP_ACTIVE` is declared only if facts confirm
  the AP active and no latch is reported. Idempotent: already-active
  (by state or by facts) returns current status without re-activating;
  a concurrent duplicate coalesces onto the in-flight promise.
- `exitSetupMode()` — from `SETUP_ACTIVE` only (idempotent no-op from
  `NORMAL`). Refused with `connect_in_progress` while a connect is
  running or reported in progress — an unfinished connection is never
  interrupted. `NORMAL` is declared only after facts confirm the AP
  inactive. No profile is ever deleted by any operation.
- `connectWifi(credentials)` — from `SETUP_ACTIVE` with a confirmed
  active AP only. Credentials are forwarded to the port and never
  stored, logged, or placed in errors/status. Only `beginConnect()`
  returning `accepted === true` counts as a begun attempt (anything
  else is a failed begin, with no outcome wait). Outcomes: confirmed
  connect + AP displaced → `NORMAL`; failure (or an unproven
  `connected`/unknown claim) with a *confirmed AP recovery for the
  current connect generation* (§12.5) → `SETUP_ACTIVE`; anything else
  unconfirmed or latched → `RECOVERY_FAILED` (locked). A terminal
  `recovery_failed` outcome always lands in `RECOVERY_FAILED`.
- `getSetupModeStatus()` — synchronous snapshot `{state, changedAt,
  operation, lastErrorCode}`; contains no secrets.
- `reconcile(facts?)` — startup/restart adoption path (§4, §12). Bumps an
  internal epoch so an in-flight operation's late result is discarded
  as `stale_operation`, but the single-flight lock is *not* released:
  reconcile waits for physical completion, re-reads fresh facts, and
  only then permits new operations.

Serialization: a single-flight guard. Same-type enter/exit duplicates
coalesce; every other overlap (exit during enter, connect during
connect, etc.) rejects immediately with `operation_busy` — nothing is
queued, so no hidden pending intent accumulates. In production the
adapter's existing single-flight slots remain the second line of
defense at the radio layer.

Error codes (all also suitable for the future `SAFE_ERROR_CODES`
allowlist): `invalid_state_transition`, `invalid_request`,
`operation_busy`, `connect_in_progress`, `setup_ap_not_active`,
`recovery_failed_latched`, `recovery_failed`, `recovery_unconfirmed`,
`activation_failed`, `activation_unconfirmed`, `deactivation_failed`,
`deactivation_unconfirmed`, `connect_failed`, `connect_outcome_unknown`,
`network_manager_unavailable`, `stale_operation`.

Normal-operation guarantees (by construction, covered by tests):

- Temporary home Wi-Fi loss derives `NORMAL` via reconcile and triggers
  **zero** adapter calls; nothing auto-enters setup mode.
- A reboot with idle facts derives `NORMAL` and activates nothing.
- No automatic retry loops anywhere in the controller.

## 6. Adapter port and production mapping (Stage 2)

The controller depends only on this port (see
`helper/setup-mode/mock-adapter.js` for the Stage 1 mock):

| Port method | Production source (Stage 2) | Exists today? |
|---|---|---|
| `getFacts()` | `NetworkManagerDbusAdapter.getStatus()` fields (`apActive`, `connecting`, `deviceState`, `connectGeneration`, …) + adapter-computed `staConfirmed` (§12.2) + read-only latch accessors for `#retryBlocked`/`#startupBlocked` | status yes; `staConfirmed` + latch accessors **no** |
| `activateSetupAp()` | new adapter method: verify anchor UUID + `isSetupApProfile`, `NmDbusClient.activateConnection(apPath, devicePath)`, await Activated+IPv4 (reuse recovery verification helpers); must take the adapter's single-flight slot | **no** |
| `deactivateSetupAp()` | new `NmDbusClient.deactivateConnection()` (D-Bus `DeactivateConnection`) with readback confirmation; alternative: activate a saved permanent STA profile, which displaces the AP implicitly | **no** |
| `beginConnect(creds)` | existing `NetworkManagerDbusAdapter.tryConnect()` (synchronous `{accepted:true}`; requires `MIROLI_ENABLE_TRY_CONNECT=1`) plus its `connectGeneration` | mostly (generation in return value: **new**) |
| `waitForConnectOutcome()` | existing `waitForCurrentAttempt()` + `getStatus().connectOutcome/connectGeneration` adoption pattern already used by Web, tagged with the generation it belongs to | mostly (generation tag: **new**) |

Stage 2 wire-protocol checklist (from the existing protocol): add
operations to `ALLOWED_OPERATIONS` + `validateV2Payload` in
`helper/protocol/helper-protocol.js`, the `HelperService` switch (with
the same mutation gating discipline as `try-connect`), `HelperClient`
and `UnixSocketNetworkManagerAdapter` in Web, and the new codes to
`SAFE_ERROR_CODES` — otherwise they collapse to `operation_failed`.

## 7. Security model and the four gates

Nothing in Stage 1 changes any gate. For the record, the current gates
(all default off, open only on exact `"1"`):

| Gate | Env | Owner | Closed effect today |
|---|---|---|---|
| `listenerGate` | `MIROLI_LISTENER_GATE` (Web) | `production-main.js` | bind refused; process exits 78 |
| `setupMode` | `MIROLI_SETUP_MODE` (Web) | `production-main.js` | bind refused; runtime API/UI `404 setup_mode_disabled` |
| `radioGate` | `MIROLI_RADIO_GATE` (Web) | `production-main.js` | `POST /wifi/connect` → `423 radio_mutations_disabled` |
| try-connect | `MIROLI_ENABLE_TRY_CONNECT` (Helper) | `helper-entry.js` | no `TryConnector`; `try-connect` → `radio_mutations_disabled`; also disables startup temp-promotion |

The privilege boundary is preserved by design: Web (unprivileged,
`CAP_NET_BIND_SERVICE` only) talks to the Helper (root) over the
`0660 root:miroli-helper` socket with `SO_PEERCRED` allowlists; the SMC
adds no new exposure — future enter/exit wire operations are Helper
operations like `try-connect`, reachable only by allowlisted local
peers, and Web gains no NetworkManager or systemd access.

## 8. The exit-78 problem and proposed runtime Web control

Today `MIROLI_SETUP_MODE`/`MIROLI_LISTENER_GATE` are read once at Web
startup; closed gates make `production-main.js` log
`listener_gate_closed` and exit 78, and the Web unit sets
`RestartPreventExitStatus=78` so systemd does not loop it. The
Production Updater (`scripts/deploy-update-remote.sh`) explicitly
recognizes this `gated78` mode and requires the mode to be unchanged
across an update. Dynamically entering setup mode is therefore
impossible without changing the Web lifecycle model — but the gates
themselves must not be weakened.

Proposed mechanism (for owner decision, §9) — **split capability from
runtime state**:

1. Keep the env gates as *installation capability*: "this device is
   provisioned to serve a setup UI / perform radio mutations at all".
   Closed capability keeps today's exact behavior, including exit 78
   and the Updater's `gated78` health mode. No gate is weakened.
2. Make setup mode itself a *runtime datum owned by the Helper* (the
   SMC state, exposed through an extended `get-status`). Web, when its
   capability gates are open, uses the already-existing deferred-bind
   machinery (today used for `EADDRNOTAVAIL` retries with backoff,
   abortable on SIGINT/SIGTERM) to bind the AP listener only while the
   SMC reports `SETUP_ACTIVE`/`ENTERING_SETUP`/`CONNECTING`, and to
   unbind when the SMC reports `NORMAL`/`RECOVERY_FAILED`. If the
   Helper/socket is unreachable, Web does not bind (fail closed).
3. Enter/exit commands reach the SMC only through authenticated local
   channels (future GPIO handler inside the Helper, future Device
   Agent as an allowlisted socket peer, provisioning tooling) — never
   through the Web UI/API, so Web remains a consumer, not a controller.

Alternatives considered and rejected: (B) systemd-mediated restarts of
Web on mode change — loses sessions, fights `RestartPreventExitStatus=78`
and the Updater's mode-stability check; (C) rewriting env files and
restarting services — precisely the manual procedure this controller
exists to eliminate.

Stage 2 must also extend the Updater health checks (helper-socket probe
and journal checks already exist) with the SMC state probe, and keep
`web_mode()` semantics for the capability gate unchanged.

## 9. Questions requiring owner decisions

> **Stage 2A update:** owner decisions D11–D17 (§14) resolve questions
> 1, 3, 4, 6 and 7 below, and constrain question 2 (a new default-off
> Helper gate) and question 5 (authorized command sources). They are
> recorded as decisions, not implemented wholesale in Stage 2A. The
> original questions are kept for traceability.

1. Approve the capability-vs-runtime-state split (§8) and the Web
   bind/unbind behavior — including whether Web should fully unbind on
   `NORMAL` (recommended: least exposed surface) or stay bound with the
   API returning `setup_mode_disabled`.
2. New Helper enable gate for SMC radio operations (name, default off),
   and whether SMC activation requires the try-connect gate to already
   be open, or is gated independently.
3. **First-time provisioning policy** (deliberately undecided in
   Stage 1): on a fresh device with no permanent profile, should
   startup reconciliation auto-enter setup mode, and under what exact
   conditions/timeout? Candidates range from "never automatic;
   explicit command only" to "enter when reconciliation proves no
   permanent profile has ever been activated". No automatic scenario
   was implemented.
4. Exit policy: is leaving setup mode allowed only via explicit command
   and confirmed connect, or also via inactivity timeout / confirmed
   home-network association? (None implemented.)
5. Authorization for future enter/exit command sources (GPIO, Device
   Agent): which peers/UIDs may invoke them, and should exit require a
   stronger confirmation than enter?
6. Persistence: keep SMC state in-memory and re-derive from NM facts on
   restart (consistent with both existing latches), or persist intent?
   Stage 1 implements in-memory + fact derivation.
7. Confirm that Stage 2 drives the Web `SetupStateMachine` initial
   state from SMC status instead of `MIROLI_SETUP_MODE`.

## 10. Stage 1 deliverables and Stage 2 plan

Delivered in Stage 1 (local only, production untouched):

- `helper/setup-mode/state.js` — states + transition table.
- `helper/setup-mode/policy.js` — pure guards, fact normalization,
  `SetupModeError`, fact-derived state.
- `helper/setup-mode/controller.js` — serialized operations with
  confirmation, idempotency, stale-result (epoch) protection, secret-free
  logging hook.
- `helper/setup-mode/mock-adapter.js` — configurable mock port with
  failure/gate injection and call counters.
- `test/unit/setup-mode-controller.test.js` — 73 tests (see §13).
- This document.

Not done, by design: no production entrypoint wiring, no wire-protocol
operations, no adapter primitives, no systemd/env changes, no GPIO, no
Device Agent.

Stage 2 plan (each step separately reviewable):

1. Adapter: read-only latch accessors; `activateSetupAp()` /
   `deactivateSetupAp()` inside `NetworkManagerDbusAdapter` reusing
   anchor verification and single-flight slots; `DeactivateConnection`
   in `NmDbusClient`. Unit tests with the existing adapter test doubles.
2. Wire protocol: `enter-setup-mode`, `exit-setup-mode`,
   `get-setup-mode-status` operations end-to-end (protocol, service,
   client, `SAFE_ERROR_CODES`), behind a new default-off Helper gate.
3. Helper entrypoint: construct the SMC, `reconcile()` after startup
   reconciliation and on NM-restart recovery; expose status in
   `get-status`.
4. Web: deferred bind/unbind driven by SMC status (§8), initial
   `SetupStateMachine` state from SMC status; gated78 capability
   behavior unchanged.
5. Updater: SMC-aware health probe; deployment runbook update.
6. Only then: first-time provisioning policy (owner decision §9.3),
   GPIO, Device Agent.

## 12. Stage 1R hardening (F1–F3, plus F2 second pass §12.5)

### 12.1 Protective checks outrank idempotency (F1)

Every operation decision (`policy.js`) runs the same protective prefix
before any success, idempotent or otherwise, in this strict order:

1. Unknown state → `invalid_state_transition`.
2. Controller state `RECOVERY_FAILED`, or adapter latch
   (`retryBlocked`/`startupBlocked`) → `recovery_failed_latched`.
3. Facts not structurally valid → `facts_unavailable`.
4. NM unavailable → `network_manager_unavailable`.
5. Connect in progress (state or facts) → `connect_in_progress`.

Only after that may idempotency be considered, and only against
*currently proven* facts: enter's `already` requires `apActive === true`
on valid facts (from `NORMAL` it adopts the state; from `SETUP_ACTIVE`
it confirms it); exit's `already` from `NORMAL` requires
`apActive === false`. A controller state contradicted by facts —
`SETUP_ACTIVE` with an inactive AP, `NORMAL` with an active AP — is a
`state_facts_mismatch` denial, never a false success.

`normalizeFacts()` is strict: the raw value must be a non-array object;
`available`, `apActive`, `connecting`, `staConfirmed` must be present
booleans; latch flags must be boolean-or-absent; `connectGeneration`
and optional `deviceState` must be non-negative integers when present;
`ipv4Address` must be absent, null, or a non-empty string. Anything
else — missing, null, wrong types (including truthy non-booleans) —
normalizes to `valid: false`, which policy denies and
`deriveStateFromFacts()` maps to `RECOVERY_FAILED`. Absent or malformed
facts are never evidence of a safe state.

### 12.2 Adapter facts contract and confirmed STA (F2)

Minimal extension of the facts contract, mirroring production
`getStatus()` fields without duplicating NM logic in the controller:

| Field | Type | Production source |
|---|---|---|
| `available` | boolean (required) | `getStatus().available` |
| `apActive` | boolean (required) | `getStatus().apActive` (Activated connection id is the anchored Setup AP) |
| `connecting` | boolean (required) | `getStatus().connecting` (`#currentAttempt !== null`) |
| `staConfirmed` | boolean (required) | **adapter-computed**: managed-mode device whose Activated, non-AP connection owns the device with IPv4 present and device state connected — the same Activated+IPv4 criterion `TryConnector` waits for on the permanent profile |
| `retryBlocked`, `startupBlocked` | boolean-or-absent | adapter latch accessors (Stage 2) |
| `connectGeneration` | non-negative integer (required) | `getStatus().connectGeneration` |
| `deviceState` | non-negative integer (optional) | `getStatus().deviceState` (100 = connected) |
| `ipv4Address` | string\|null (optional) | `getStatus().ipv4Address` — informational only |

`beginConnect()` returns `{accepted, generation}` and
`waitForConnectOutcome()` returns `{outcome, generation}`; the
generation is the adapter's existing `connectGeneration` counter value
for that attempt.

A connect is declared successful (`NORMAL`) only when *all* hold on a
fresh facts read after the outcome: outcome `connected` **for the
generation this call began** (outcome tag and facts generation both
equal it); facts valid; NM available; `connecting === false`; no latch;
`staConfirmed === true`; `deviceState`, when reported, is 100; and the
AP is inactive. The AP being inactive, or an IPv4 address being
present, is explicitly not proof of a home-network connection. Any
unproven "connected" claim lands in `SETUP_ACTIVE` only on a
confirmed AP recovery for the current generation (§12.5) or in
`RECOVERY_FAILED`, with error `connect_unconfirmed`.

A terminal `recovery_failed` outcome is never downgraded to a retryable
`connect_failed` because an AP happens to be active: it always lands in
`RECOVERY_FAILED` and engages the recovery lock (§12.4).

### 12.3 Single-flight lock, epoch, and reconcile (F3)

Two separate mechanisms, deliberately not conflated:

- **Epoch** invalidates *results*: `reconcile()` bumps it; an operation
  whose completion arrives under an older epoch settles as
  `stale_operation` for its caller and cannot move controller state.
  Before every mutating adapter call the operation re-checks the epoch,
  so an invalidated operation issues no further radio mutations.
- **Single-flight lock** (`#inflight`, owned by the running operation)
  governs *permission to act*: it is released only by the owning
  operation's physical settlement — never by reconcile, and never by a
  timeout. While a reconcile is pending (`#reconcileBlockers > 0`) every
  new enter/exit/connect, including same-type coalescing onto an
  invalidated operation, rejects with `operation_busy`.

Reconcile during an in-flight operation therefore: (1) marks the entry
invalidated and bumps the epoch; (2) awaits the operation's physical
completion; (3) re-reads fresh facts from the adapter (caller-supplied
facts are stale by then and ignored); (4) applies them; (5) only then
— as the reconcile chain advances and blockers drop — permits new
operations. If the fresh read fails, the controller lands in
`RECOVERY_FAILED` (locked) and reconcile throws `facts_unavailable`.

Reconciles themselves are serialized through an internal promise chain
in call order, and each chained reconcile reads facts when it runs —
so completions cannot be applied out of order: an older slow read can
never overwrite newer facts. Coalescing of duplicate enter/exit is
preserved for ordinary, non-invalidated operations.

### 12.4 Leaving RECOVERY_FAILED

`RECOVERY_FAILED` engages a controller recovery lock on *every* arrival
path (terminal outcome, latch adoption, unconfirmed/invalid facts,
unreadable facts). An ordinary reconcile does **not** clear it: benign
idle facts (no AP, no STA, no latch) are precisely the unconfirmed shape
and leave the lock engaged. The lock is released only when reconciled
facts *prove* a safe radio state under the same strict conditions as
§12.5, in one of two shapes — confirmed STA (`staConfirmed === true`, AP
inactive) or confirmed AP recovery (`apActive === true`,
`staConfirmed === false`) — each requiring, on the same facts read:
structurally valid, NM available, unlatched, `connecting === false`,
and `deviceState` 100 when reported. An active connect, contradictory
facts (AP and STA both claimed), a non-connected device state, or
unavailable NM never release the lock; mere AP presence is not proof
that recovery completed. The other exit remains a Helper restart
re-deriving from real NM facts (in production the adapter's own
`#retryBlocked` latch, re-derived at startup reconciliation, still
governs). The controller never clears the adapter latch itself.

### 12.5 Confirmed AP recovery after a connect attempt (F2, second pass)

Every branch of `#settleConnectOutcome()` that may land in
`SETUP_ACTIVE` — failed connect, unproven `connected` claim, unknown
outcome — goes through the single `#confirmedApRecovery` predicate.
Mere AP presence (`valid && apActive`) is not sufficient: the
facts must have been structurally valid but could still describe an
unavailable NetworkManager, a still-running connect, or a
contradictory radio state. All of the following must hold on the
same fresh facts read after the outcome:

1. `facts.valid === true` and `facts.available === true`;
2. `facts.apActive === true` and `facts.connecting === false`;
3. `facts.staConfirmed === false` (AP + STA claimed together is
   contradictory, not a recovery);
4. no latch: `retryBlocked` and `startupBlocked` both absent/false;
5. `deviceState === 100` when the field is provided;
6. the result belongs to the current connect generation: the
   generation `beginConnect()` returned, the outcome's generation
   tag, and `facts.connectGeneration` all agree (all present).

If any term fails, the attempt lands in `RECOVERY_FAILED` with the
recovery lock engaged (`recovery_unconfirmed` for a failed connect).
A terminal `recovery_failed` outcome bypasses the predicate entirely
and always lands in `RECOVERY_FAILED`, even if the AP looks active.

Two adjacent rules hardened in the same pass:

- `beginConnect()` counts as a begun attempt only with
  `accepted === true`. Any other result fails the attempt
  (`connect_failed` at stage `connect-begin`) without waiting for an
  outcome that no background operation will produce.
- If `reconcile()` invalidates a connect between `beginConnect()`
  returning `accepted === true` and `waitForConnectOutcome()`, the
  controller still drains the accepted background attempt to
  physical completion before its single-flight lock is released
  (the epoch check happens after the wait, and the caller still
  receives `stale_operation`). Reconcile, which awaits the in-flight
  operation, therefore cannot release the lock or apply facts while
  the radio mutation is unfinished.

## 13. Test coverage (Stage 1 + Stage 1R F1–F3 + F2 second pass)

Stage 1R adds explicit regression tests for each F1/F2/F3 item in §5 of
the Stage 1R task, including assertions on the mock adapter's mutating
call counters and `maxConcurrentMutations` (no parallel radio mutations),
not only on final controller state. The F2 second pass (§12.5) adds
14 tests covering each failed term of the confirmed-AP-recovery
predicate (NM unavailable, still connecting, `deviceState` 30, STA
claimed, stale generation by outcome tag and by facts), unproven
`connected`/unknown landings, `recovery_failed` with an active AP, a
correct-generation retry, recovery-lock retention under reconcile
(connecting / contradictory / unconfirmed facts, release only on a
proven AP recovery), `accepted !== true` begins, and draining an
accepted connect invalidated between begin and wait. The file now
contains 73 tests.

`test/unit/setup-mode-controller.test.js` covers: initial `NORMAL`;
successful enter/exit round-trip; idempotent repeated enter/exit
(including fact-proven already-active); parallel commands (coalescing,
`operation_busy`, no credential coalescing); conflict with an active
connect for enter/exit/connect; AP activation failure;
unconfirmed activation/deactivation; deactivation failure;
`beginConnect` failure settling; `recovery_failed` outcome and
unconfirmed recovery → `RECOVERY_FAILED`; latch blocking enter/exit/
connect and never being cleared by the controller; restart matrix
(reconcile derivation, fresh-instance derivation with zero radio calls);
no auto-enter on home Wi-Fi loss or reboot; stale async result after
`reconcile()` discarded via epoch; logger/status free of credentials and
SSIDs; exact state vocabulary and transition-table prohibitions
(including `RECOVERY_FAILED` terminality); policy unit checks.
Existing gates and behavior are untouched — the full suite passes with
no regressions.

## 14. Owner decisions D11–D17 (Stage 2A record)

These decisions are recorded here as the agreed architecture. Stage 2A
implements only the adapter primitives they depend on (§15); Web
listener control, the control IPC, first-time provisioning, GPIO and
Device Agent remain Stage 2B+ work.

| ID | Decision |
|---|---|
| **D11** | Web runs continuously when its capability is allowed. The HTTP listener opens only in confirmed Setup Mode; in `NORMAL` there is no listener. With the capability closed, the current exit-78 behavior is preserved unchanged. |
| **D12** | A separate privileged control Unix IPC inside the Helper governs entering/leaving Setup Mode. Web may never enter or leave Setup Mode. |
| **D13** | Static security gates define capability; the Setup Mode Controller owns runtime state. Env values are never changed dynamically at runtime. A new capability defaults to off. |
| **D14** | Automatic first-time setup applies only to a confirmed new device. Loss of Wi-Fi is never a reason to auto-activate the AP. |
| **D15** | First-time setup has no timeout. Repeated setup times out after 15 minutes of inactivity; background polling does not extend the timer, the timer is suspended while connecting, restarts on confirmed AP recovery, and on expiry performs a safe exit with an attempt to restore the previous Wi-Fi. (Timer and exit policy are runtime SMC/Web behavior — Stage 2B+, not Stage 2A adapter code.) |
| **D16** | Runtime SMC state is in memory. The durable "first-time setup completed" marker lives on disk. After a restart, reconciliation runs against NetworkManager facts. |
| **D17** | The Helper is the single source of truth for Setup Mode. Web manages the user session and the listener from the Helper's confirmed state. |

## 15. Stage 2A: production adapter integration

Stage 2A prepares the production adapter primitives the SMC port needs,
inside the existing `NetworkManagerDbusAdapter` (no parallel NM
mechanism, no entrypoint/protocol/Web wiring). Baseline:
`cae1905bcd413cf6db3f4658d7236eb02371601b`.

### 15.1 SMC ↔ production adapter contract correspondence

| SMC port (mock-adapter.js) | Production implementation | Notes / gaps found |
|---|---|---|
| `getFacts()` | `NetworkManagerDbusAdapter.getFacts()` (new): strict `wlan0` + `deviceType 2`; `apActive` only for the anchored-UUID trusted AP profile, Activated + IPv4 on the device; `staConfirmed` computed (managed mode, Activated non-AP connection with IPv4, device state 100); `connecting` = attempt OR AP recovery OR Setup AP operation; `retryBlocked`/`startupBlocked` read-only from the existing latches; `connectGeneration`; `deviceState` only when the device reports an integer (omitted otherwise, per `normalizeFacts`) | Legacy `getStatus().apActive` is **id-based** (`id === "miroli-setup-ap"`) and must not be used for SMC decisions; `getStatus()` is unchanged for wire compatibility. Unverifiable AP-shaped active connections throw `setup_ap_ambiguous` (fail-closed) instead of reporting AP inactive. |
| `activateSetupAp()` | New adapter method, inert unless `enableSetupModeMutations` (default off; entrypoint does not enable it in 2A). Verifies anchor + `findSetupApProfile`, remembers the STA owning `wlan0`, activates by AP profile path, confirms Activated + IPv4 by polling; idempotent when already strictly active. Refused while `retryBlocked`/`startupBlocked` | Activation displaces the current STA connection on the single radio, as NM semantics require; no profile is created/deleted/modified. |
| `deactivateSetupAp()` | New `NmDbusClient.deactivateConnection()` (D-Bus `DeactivateConnection`) driven by a new adapter method; only the strictly verified AP active connection is deactivated; idempotent no-op when no trusted AP is active; afterwards one best-effort, re-verified restoration of the remembered previous STA (failure logged, does not fail the deactivation) | No pre-existing deactivate primitive existed. Foreign/unverified connections are never touched. |
| `beginConnect(creds)` | Existing `tryConnect()` path (security verification, `TryConnector`, recovery, latches) wrapped by the port method; returns `{accepted: true, generation}` with the generation read synchronously from the existing counter | `tryConnect()`'s own wire return stays exactly `{accepted: true}` (existing wire tests unchanged). Throws `connect_busy` while a connect, recovery or Setup AP operation runs. |
| `waitForConnectOutcome()` | New per-generation physical-completion record in the adapter: resolves only after the attempt **and** any AP recovery settled and the busy slot was released, with `{outcome, generation}` | `waitForCurrentAttempt()` settles with the raw connector promise **before** recovery runs and must not be used as the SMC wait. Resolution here always means the radio is idle again. |

### 15.2 Serialization and race protection

- One adapter-wide radio serialization domain now covers: connect
  attempts, AP recovery, explicit activate/deactivate, startup
  reconciliation and NM-restart recovery. `tryConnect`, forced startup
  reconciliation (deferred via the existing pending flag) and the
  opposite Setup AP operation all refuse/defer while another mutation
  owns the client; a same-type Setup AP call joins the in-flight
  physical operation instead of starting a second one.
- The Setup AP slot is released only when the physical operation
  settles. The caller-visible promise races the physical operation
  against `operationTimeoutMs` (default 30 s): a timeout rejects that
  caller with `operation_timeout`/`callTimeout` but never releases the
  slot and never counts as completion — subsequent mutations stay
  `connect_busy` until NM actually settles. (Stage 2A-R1 removed the
  documented exception for the previous-STA restoration tail: that
  `ActivateConnection` call is now also awaited to actual settlement —
  see §15.6.)
- Latches are never cleared by the new primitives: `retryBlocked` /
  `startupBlocked` are read-only in facts, activation is refused while
  either is set, and only the existing confirmed-recovery/reconciliation
  paths change them.
- Generations are the existing `connectGeneration` counter: each
  accepted attempt owns one completion record, so a stale wait can
  never report a previous attempt's outcome for a newer generation.

### 15.3 Failure and uncertainty behavior

- Unreadable facts (NM gone, strict device missing/not Wi-Fi, anchor
  unreadable, AP-shaped ambiguity) throw from `getFacts()`; the SMC
  fails closed into `RECOVERY_FAILED` (locked) on those paths.
- Unconfirmed activation/deactivation outcome throws from the primitive
  after a bounded confirmation wait; the SMC re-reads facts and lands
  only on a proven state.
- A D-Bus timeout is never proof of physical completion (§15.2) —
  neither for the Setup AP slot nor for `waitForConnectOutcome()`.

### 15.4 Not in Stage 2A (Stage 2B+)

SMC construction in the Helper entrypoint, control IPC (D12), Web
listener control (D11/D17), the 15-minute/`no-timeout` timers (D15),
first-time provisioning policy and its durable marker (D14/D16), GPIO,
QR, Device Agent, systemd/env changes. The new SMC-facing mutation
methods are additionally gated off by default
(`enableSetupModeMutations`) so nothing changes in production until
Stage 2B wiring explicitly enables them.

### 15.5 Stage 2A tests

`test/unit/setup-mode-production-adapter.test.js` (19 tests, mock
D-Bus/NM client): confirmed STA/AP/idle facts; activate+deactivate with
previous-STA restoration and profiles untouched; idempotent repeats;
wrong anchor UUID; ambiguous AP-shaped connection; wrong device type;
mutations disabled by default; D-Bus error and NM loss; parallel-op
conflicts and same-op joining; caller-timeout slot retention; connected
flow with generation tagging across two attempts; recovery draining
(attempt settlement ≠ physical completion); recovery-failure latch
preservation; failed STA restoration not failing deactivation; SMC
end-to-end over the production adapter (enter/connect/exit, restart
reconcile, failed-connect confirmed recovery).

## 16. Stage 2A-R1: radio serialization and STA recovery hardening

### 16.1 F1 — late `ActivateConnection` in STA restoration

`#restorePreviousSta` previously raced the raw `ActivateConnection`
against `boundedCall`: on timeout the bounded wrapper threw and the
Setup AP slot was released while NetworkManager might still complete
the activation late, colliding with the next radio operation. The raw
call is now awaited to actual settlement inside the physical operation
(matching `activateSetupAp`/deactivation): the *caller* may still time
out at `operationTimeoutMs`, but the slot stays occupied — and new
mutations keep failing `connect_busy` — until NM answers, late success
or late rejection is observed and logged by the still-running physical
operation. A never-answering NM therefore leaves the slot in an
explicit blocked-uncertainty state (`getFacts().staRestorePending`),
never a guessed release. `close()` does not cancel the in-flight call
(D-Bus has no cancellation) and refuses new operations; the physical
operation settles whenever the pending call does. An NM restart
surfaces as a rejection of that call (`restore-failed`), after which
the deferred forced reconciliation (latched while the slot was held)
runs from the slot-clearing hook. Read-only calls (profile reads,
confirmation polls) still use bounded calls — abandoning a late read
cannot mutate the radio.

### 16.2 F2 — STA restoration policy after a Helper restart

`#previousStaConnection` is memory-only: no passwords and no SMC
runtime state are persisted, and no profile is ever selected by SSID.
On `exitSetupMode()` (deactivate) after a restart, restoration follows
exactly one of these paths, reported in `staRestoreOutcome`:

| Outcome | Meaning |
|---|---|
| `restored` | Remembered STA (same process) re-verified and re-activated |
| `restored-saved` | No memory; exactly one strictly eligible saved profile existed and was activated + confirmed |
| `restored-autoconnect` | NetworkManager's own autoconnect produced a verified STA during the bounded wait; we activated nothing |
| `no-eligible-saved-sta` | No remembered STA and no eligible saved profile; nothing activated by us |
| `ambiguous-saved-sta` | Several eligible saved profiles; we never guess one |
| `restore-failed` | A restoration attempt/enumeration was made and failed |
| `not-applicable` | Deactivate was an idempotent no-op (no AP was active) |

Eligible saved profile (strict): `802-11-wireless`, mode
`infrastructure`, `interface-name` exactly the configured device,
non-empty UUID ≠ anchor, id ≠ `miroli-setup-ap`, not an own temp
profile, and `autoconnect !== false` (absence is NM's default-true).
The remembered-STA path has no autoconnect requirement — that profile
was verifiably connected before we displaced it. Diagnostics: the
deactivate return carries `apDeactivated` (AP provably gone) separately
from `staRestoreOutcome`; `getFacts()` exposes `staRestoreOutcome`
(last attempt) and `staRestorePending`. SMC `normalizeFacts` ignores
the extra keys; when restoration did not happen, `staConfirmed` stays
false and nothing claims the STA is back.

### 16.3 F3 — strict STA identity in `getFacts().staConfirmed`

All terms must hold on the same read: strict Wi-Fi device
(`deviceType 2`, configured interface); exactly one Activated non-AP
connection on that device; no trusted AP owning the device; device
Wireless Mode 2 (`infrastructure`, not AP mode 3) and device state 100;
IPv4 present; and the active connection's profile strictly verified —
type `802-11-wireless`, mode `infrastructure`, profile UUID equal to
the active connection's UUID, `interface-name` absent or exactly this
device, not the Setup AP profile/UUID, not an own temp profile. A
profile that cannot be read or does not verify yields
`staConfirmed: false` (never a confirmation). Only a verified STA is
remembered by `activateSetupAp` for later restoration.

### 16.4 Stage 2A-R1 tests

`test/unit/setup-mode-production-adapter.test.js` grows from 19 to 37
tests: F1 late success/rejection/NM-restart/`close()`/hung call with
slot retention and single physical activation; F2 restart restoration
(single saved), missing profile, multiple eligible profiles,
autoconnect disabled, NM-autoconnect restoration, remembered-path
autoconnect independence, AP-off vs STA-restored diagnostics; F3
AP-mode profile, temp profile, UUID mismatch, vanished profile, AP-mode
device, AP+STA contradiction. All 19 Stage 2A tests pass unchanged.

## 17. Stage 2A-R2: NM generation safety during STA restoration

### 17.1 Lifecycle analysis (is a stale success possible?)

Yes — in a narrow but real window. Verified against the code and the
vendored `dbus-next` (`node_modules/dbus-next/lib/bus.js`):

- `NmDbusClient.close()` disconnects the bus and drops cached proxies.
  dbus-next `MessageBus.disconnect()` only ends the stream and removes
  signal listeners; it never settles `_methodReturnHandlers`. A call
  orphaned by `close()` therefore **never settles** (its reply can
  never arrive on the ended stream) — it can neither succeed nor fail.
- `#runNmRecovery()` (D10) closes the client unconditionally when NM
  reappears — even while a Setup AP slot (STA restoration) is pending —
  then calls `reconcileStartupOnce({force: true})`, which **defers**
  behind `#setupApOperation` (latched `#pendingForcedReconciliation`,
  run from the slot-clearing hook when the physical operation settles).
  Reconciliation never mutates the radio in parallel with a pending
  restoration.
- Before that `close()` runs (e.g. while `#runNmRecovery` awaits an
  in-flight startup reconciliation), a reply generated by the old NM
  incarnation can still be delivered to a pending raw
  `ActivateConnection` or to a confirmation poll already in flight —
  arriving *after* the new owner appeared. Accepting that snapshot
  would claim `restored` for a connection of a dead incarnation
  (in-memory profiles do not survive an NM restart). Polls issued
  after the restart are routed by name to the new incarnation and are
  safe; only the straddling snapshot is stale.

### 17.2 Generation guard

The adapter now keeps an NM generation counter, advanced in
`#runNmRecovery` immediately after the client is dropped for a
(re)appeared incarnation (and only there — ordinary `close()` is
shutdown, not a new incarnation). STA restoration
(`#activateAndConfirmSta`, used for both remembered and saved STA):

1. captures the generation, issues the raw `ActivateConnection`, and
   races it against a generation change. On change, the raw result is
   discarded untrusted (late settlement swallowed, never retried —
   the mutating call is never repeated automatically) and the decision
   is made from fresh facts only. This also prevents the wedged slot
   dbus-next orphaning would otherwise cause on the restart path.
2. confirms via polling, then **always** re-confirms with
   `#confirmStaRestoredFresh`: a full `getFacts`-grade read through
   the current client requiring the intended profile to be the
   F3-verified active STA. Reads that straddle a generation change are
   discarded and re-read (bounded attempts). If the generation changed
   at any point, only this fresh read may produce `restored` /
   `restored-saved`; unverified or unreadable current facts stay
   `restore-failed`. `getFacts()` exposes `nmGeneration` as a
   diagnostic.

The saved-profile selection policy (F2) and all latches are unchanged.

### 17.3 Tests

Eight R2 tests (45 total in the file): late raw success and late raw
rejection after an NM restart (discarded, no retry, no false claim);
restart during confirmation polling with a stale Activated snapshot
(not restored) and with the STA truly back in the new incarnation
(restored via fresh facts, activation count still 1); several
consecutive restarts (generation advances monotonically); restart
reconciliation deferred behind the pending restoration; shutdown
during the wait with a late rejection; same-generation raw success
whose STA does not verify in fresh facts (no claim).
