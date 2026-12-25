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
  stored, logged, or placed in errors/status. Outcomes: confirmed
  connect + AP displaced → `NORMAL`; failure with AP recovery confirmed
  → `SETUP_ACTIVE`; failure with recovery unconfirmed or latched →
  `RECOVERY_FAILED`.
- `getSetupModeStatus()` — synchronous snapshot `{state, changedAt,
  operation, lastErrorCode}`; contains no secrets.
- `reconcile(facts?)` — startup/restart adoption path (§4). Bumps an
  internal epoch: any operation still in flight whose adapter call
  completes afterwards is discarded as `stale_operation` and cannot
  move the state. This is covered by an explicit test.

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
| `getFacts()` | `NetworkManagerDbusAdapter.getStatus()` fields (`apActive`, `connecting`, …) + read-only latch accessors for `#retryBlocked`/`#startupBlocked` | status yes; latch accessors **no** |
| `activateSetupAp()` | new adapter method: verify anchor UUID + `isSetupApProfile`, `NmDbusClient.activateConnection(apPath, devicePath)`, await Activated+IPv4 (reuse recovery verification helpers); must take the adapter's single-flight slot | **no** |
| `deactivateSetupAp()` | new `NmDbusClient.deactivateConnection()` (D-Bus `DeactivateConnection`) with readback confirmation; alternative: activate a saved permanent STA profile, which displaces the AP implicitly | **no** |
| `beginConnect(creds)` | existing `NetworkManagerDbusAdapter.tryConnect()` (synchronous `{accepted:true}`; requires `MIROLI_ENABLE_TRY_CONNECT=1`) | yes |
| `waitForConnectOutcome()` | existing `waitForCurrentAttempt()` + `getStatus().connectOutcome/connectGeneration` adoption pattern already used by Web | yes |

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
- `test/unit/setup-mode-controller.test.js` — 37 tests (see §11).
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

## 11. Test coverage (Stage 1)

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
