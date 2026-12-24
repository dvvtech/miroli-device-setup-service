# systemd artifacts

Two units are prepared for the production runtime (Gate 2, Stage 1). They are
**not enabled** (`systemctl enable` is never run for them in Stage 1):

- `miroli-helper.service` — runs as root (group `miroli-helper`), serves the
  Unix socket `/run/miroli/helper.sock` through the existing
  `helper/service/helper-entry.js` with `MIROLI_NM_ADAPTER=dbus-next`.
  Socket directory `/run/miroli` is `0750` `root:miroli-helper`; the socket
  itself is `0660` (enforced by `UnixSocketServer`). SO_PEERCRED UID/GID
  allowlists come from `/etc/miroli/helper.env`
  (`MIROLI_HELPER_ALLOWED_UIDS` / `MIROLI_HELPER_ALLOWED_GIDS`, numeric IDs of
  the web user/group). `MIROLI_ENABLE_TRY_CONNECT` is not set in Stage 1, so
  the helper is read-only. Starting the helper never activates the Setup AP.
- `miroli-setup-web.service` — runs as the unprivileged `miroli-web` user
  (primary group `miroli-helper`, so its effective GID matches the socket
  allowlist), executes `src/server/production-main.js`, and reaches
  NetworkManager only via the helper socket. `CAP_NET_BIND_SERVICE` (ambient)
  is the only privilege, for binding port 80. Gates/host/port are configured
  in `/etc/miroli/web.env`; production-main defaults to host `192.168.4.1`,
  port 80, all gates off, and refuses wildcard/loopback hosts.

Install location on the Pi: code in `/opt/miroli/device-setup-service`,
env files in `/etc/miroli/` (`0640 root:miroli-helper`; the web user reads
`web.env` through its primary group `miroli-helper`).
Neither unit has an `[Install]` section and neither is enabled; the web unit
is not started until a separately approved stage activates the Setup AP.
