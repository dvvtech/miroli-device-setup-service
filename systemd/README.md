# systemd artifacts

Two units run the production services on the Pi. Installing the unit
files with `systemctl enable` is part of the deployment procedure on
the device (not done from the development workstation); both units are
declared for autostart at boot:

- `miroli-helper.service` — runs as root (group `miroli-helper`), serves
  the Unix socket `/run/miroli/helper.sock` through
  `helper/service/helper-entry.js` with `MIROLI_NM_ADAPTER=dbus-next`.
  Socket directory `/run/miroli` is `0750` `root:miroli-helper`; the
  socket itself is `0660` (enforced by `UnixSocketServer`).
  SO_PEERCRED UID/GID allowlists come from `/etc/miroli/helper.env`
  (`MIROLI_HELPER_ALLOWED_UIDS` / `MIROLI_HELPER_ALLOWED_GIDS`, numeric
  IDs of the web user/group). `MIROLI_ENABLE_TRY_CONNECT` is not set by
  the unit, so the helper stays read-only unless the env file enables
  it. Ordering: `After=network.target dbus.service
  NetworkManager.service`, `Wants=NetworkManager.service`,
  `Requires=dbus.service` (no `network-online.target` — connectivity is
  not required for the helper to start). The helper additionally waits
  (bounded, in code) for NetworkManager to actually answer on D-Bus
  before startup reconciliation, retries transient reconciliation
  failures a bounded number of times, and — since D10 — watches for
  NetworkManager (re)appearance (`NameOwnerChanged`): on reappearance
  it drops the old D-Bus connection and cached proxies, re-subscribes
  and runs a forced re-reconciliation. Three journal facts are distinct:
  a historical `could not watch for NetworkManager restarts` (one failed
  registration attempt; registration is automatically retried at the
  next reconciliation opportunity, Stage 4K-F/-R1, still bounded), and
  `NetworkManager restart watcher registered` (Stage 4N-R1), written
  only after the asynchronous registration has actually completed with
  a current generation and an open adapter — never for a pending,
  closed, or stale registration. The deployment check therefore
  requires the registered marker to be the last watcher event of the
  current invocation. Starting the helper never
  activates the Setup AP: the AP profile is provisioned with
  `autoconnect=false`, and reconciliation restores the AP only after
  an explicit setup trigger, never on boot or NM (re)appearance alone.
- `miroli-setup-web.service` — runs as the unprivileged `miroli-web`
  user (primary group `miroli-helper`, so its effective GID matches the
  socket allowlist), executes `src/server/production-main.js`, and
  reaches NetworkManager only via the helper socket.
  `CAP_NET_BIND_SERVICE` (ambient) is the only privilege, for binding
  port 80. Ordering is `After=`+`Wants=miroli-helper.service` (never
  `Requires=`/`BindsTo=`: a helper restart must not tear down the Web
  process or its sessions; requests return `helper_unavailable` until
  the helper is back). Gates/host/port are configured in
  `/etc/miroli/web.env`; production-main defaults to host
  `192.168.4.1`, port 80, all gates off, and refuses wildcard/loopback
  hosts.

## Autostart and restart policy (D10)

Both units declare `[Install] WantedBy=multi-user.target`,
`Restart=on-failure`, `RestartSec=5s` and
`StartLimitIntervalSec=60s` + `StartLimitBurst=5`, so on the device
`systemctl enable` starts them at boot and systemd restarts them after
failures, with a bounded restart rate (at most 5 starts per 60 s —
a persistently broken configuration ends in the `failed` state with
diagnostics in the journal instead of a tight boot loop).

Service autostart is **not** Setup AP activation. The AP profile stays
`autoconnect=false`; neither service activates it on boot (see above).

### Web listener behaviour at boot

- Any of `MIROLI_LISTENER_GATE` / `MIROLI_SETUP_MODE` closed → the
  process exits immediately with status **78** (`listener_gate_closed`,
  the fail-closed outcome the D1 first-launch check expects). The unit
  lists 78 in `RestartPreventExitStatus`, so systemd does not restart
  a gates-off Web into a loop.
- Both gates open but `192.168.4.1` does not exist yet (Setup AP not
  activated) → the process stays alive and retries the bind with a
  capped backoff (1s, 2s, 4s, 5s, 5s, …). The wait performs no radio
  or NetworkManager operations — it only re-attempts the local bind —
  and SIGTERM/SIGINT abort it promptly. Once the address appears
  (operator activates the Setup AP), the listener starts by itself.
- Any other bind error (e.g. port occupied) is not deferred: the
  process exits non-zero and `Restart=on-failure` applies.

### Helper recovery after NetworkManager restart

If NetworkManager appears only after the initial bounded readiness
deadline, or is restarted while the helper runs, the helper detects
the new D-Bus name owner, discards the stale connection/proxies,
reconciles again with the same bounded retries, and stays fail-closed
(`connect_busy`) until a reconciliation confirms a safe state.
Concurrent (re)appearance signals coalesce; reconciliation never runs
in parallel with itself. A failed watcher registration (`could not
watch…`) is historical per attempt and is automatically retried at
the next reconciliation opportunity (bounded, Stage 4K-F/-R1); only
`NetworkManager restart watcher registered` confirms that the
asynchronous registration actually completed (Stage 4N-R1). If the
last watcher event of an invocation is a failure — or there is no
registration event at all — the deployment check fails closed.

## Files on the device

- Code: `/opt/miroli/device-setup-service` (matches both units'
  `WorkingDirectory`).
- `/etc/miroli`: `root:root`, mode exactly `0700` (D4).
- Env files `/etc/miroli/helper.env` and `/etc/miroli/web.env`:
  `root:root`, mode `0600` (D4). systemd reads `EnvironmentFile` as
  root before dropping privileges, so the Web user never reads these
  files directly.
