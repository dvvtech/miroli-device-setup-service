# Linux SO_PEERCRED experiment

This isolated C prototype demonstrates Linux peer credentials for an accepted
Unix domain stream socket. `getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ...)`
returns the connecting process PID, UID, and GID. The server compares the
kernel-reported UID with an expected UID, returns the observed values, and
rejects a mismatch. The socket is unlinked after the single connection.

Run on Linux with a C compiler:

```sh
cc -Wall -Wextra -Werror -O2 peercred-server.c -o /tmp/peercred-server
/tmp/peercred-server /tmp/peercred.sock "$(id -u)"
```

The automated integration test compiles into a temporary directory, launches
the server as the current unprivileged user, verifies the observed PID/UID/GID,
then connects as the `nobody` user and verifies that the different UID is
rejected. The Ubuntu workflow uses the runner's preconfigured `sudo` access
only to launch this unprivileged client. This experiment is intentionally
separate from the Node.js runtime and does not add a native addon.
