// Stage 2B security gate for the Setup Mode Controller integration.
//
// `MIROLI_SETUP_CONTROLLER_GATE=1` is the ONLY value that enables the
// capability. Absent, empty, or any other value ("0", "true", "yes", ...)
// means OFF: no SMC instance is created, no control IPC socket is opened,
// and the pre-2B Helper behaviour is preserved exactly. The gate is read
// once at process start; it never changes dynamically.
//
// The gate is independent of `MIROLI_ENABLE_TRY_CONNECT`: opening this
// capability enables explicit Setup AP enter/exit through the SMC only.
// It does not enable Wi-Fi station connections (`try-connect` keeps its
// own gate) and it never activates the Setup AP by itself.

import path from "node:path";

// Socket paths are a Linux concept (the socket server refuses non-Linux
// platforms); resolve them with POSIX semantics on every platform so
// validation behaves identically in tests and production.
const posix = path.posix;

export const SETUP_CONTROLLER_GATE_ENV = "MIROLI_SETUP_CONTROLLER_GATE";
export const SETUP_CONTROL_SOCKET_ENV = "MIROLI_SETUP_CONTROL_SOCKET";
export const DEFAULT_SETUP_CONTROL_SOCKET = "/run/miroli/helper-control.sock";

export function isSetupControllerGateOpen(env = process.env) {
  return env?.[SETUP_CONTROLLER_GATE_ENV] === "1";
}

// Resolve the privileged control socket path. The path comes from the
// (root-owned, systemd-managed) Helper environment, never from a client.
// It must be absolute and distinct from the legacy Web-facing Helper
// socket; the socket server additionally validates the parent directory
// (real directory, owner root/self, mode 0750, no symlinks) before binding.
export function resolveSetupControlSocketPath(env = process.env, { legacySocketPath = null } = {}) {
  const configured = env?.[SETUP_CONTROL_SOCKET_ENV];
  const socketPath = configured === undefined || configured === ""
    ? DEFAULT_SETUP_CONTROL_SOCKET
    : String(configured);
  if (!posix.isAbsolute(socketPath)) {
    throw new Error(`${SETUP_CONTROL_SOCKET_ENV} must be an absolute path`);
  }
  if (legacySocketPath && posix.resolve(socketPath) === posix.resolve(legacySocketPath)) {
    throw new Error(`${SETUP_CONTROL_SOCKET_ENV} must differ from the legacy Helper socket path`);
  }
  return posix.resolve(socketPath);
}
