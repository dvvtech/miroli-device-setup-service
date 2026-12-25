#!/bin/bash
# Miroli production update -- workstation orchestrator.
#
# Runs on the developer workstation and drives the update over SSH/Ethernet.
# All device-side mutations happen in scripts/deploy-update-remote.sh, which
# is transferred verbatim to the device for every run (so the remote logic
# always matches this orchestrator, and rollback works even when the new
# release on the device is broken).
#
#   ./scripts/deploy-update.sh --host 192.168.0.189 --user dvv --ref v1.1.0
#   ./scripts/deploy-update.sh --host 192.168.0.189 --user dvv --rollback
#   ./scripts/deploy-update.sh --host 192.168.0.189 --user dvv --status
# (--user dvv is the default; the remote agent runs via sudo.)
#
# Safety properties (see docs/deployment/production-update.md):
#   - requires a clean git working tree;
#   - --ref must be a tag or a full 40-hex commit SHA (never a branch);
#   - the release bundle is created with `git archive` from the exact
#     resolved SHA, never from the working-directory contents;
#   - bundle SHA-256 is verified on the device before anything is built;
#   - no passwords or env-file contents are ever passed or printed;
#   - the remote agent refuses pre-existing config mismatches (STOP).
#
# Exit codes: 0 = PASS, 1 = FAIL (nothing changed, or rolled back),
#             2 = STOP (safety refusal), 130 = interrupted.

set -u
set -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO="$(dirname "$SCRIPT_DIR")"
REMOTE_SCRIPT_SRC="$SCRIPT_DIR/deploy-update-remote.sh"

HOST=""
USER_NAME="${MIROLI_SSH_USER:-dvv}"
REF=""
ACTION="update"
KEEP_RELEASES=3
REPO="$DEFAULT_REPO"

say()  { printf '%s\n' "$*"; }
pass() { printf 'PASS: %s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*"; }
stop() { printf 'STOP: %s\n' "$*"; }

usage() {
  cat <<'EOF'
Usage:
  deploy-update.sh --host <pi> --ref <tag|full-sha> [--keep <n>] [--user <ssh-user>]
  deploy-update.sh --host <pi> --rollback
  deploy-update.sh --host <pi> --status

  --host    Raspberry Pi address (SSH over Ethernet recommended)
  --ref     release tag (e.g. v1.1.0) or full 40-character commit SHA;
            branch names are refused
  --keep    how many releases to retain on the device (default 3, min 2)
  --user    SSH user (default: $MIROLI_SSH_USER or dvv, the production user;
            the remote agent is then started via sudo -- passwordless when
            available, otherwise interactively on a tty; set
            MIROLI_SUDO_INTERACTIVE=1 to assert a tty indirectly, e.g. tmux)
  --repo    repository to release from (default: this script's repository)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host|-h) [ $# -ge 2 ] || { stop "--host needs a value"; exit 2; }; HOST="$2"; shift 2 ;;
    --user)    [ $# -ge 2 ] || { stop "--user needs a value"; exit 2; }; USER_NAME="$2"; shift 2 ;;
    --ref)     [ $# -ge 2 ] || { stop "--ref needs a value"; exit 2; }; REF="$2"; ACTION="update"; shift 2 ;;
    --keep)    [ $# -ge 2 ] || { stop "--keep needs a value"; exit 2; }; KEEP_RELEASES="$2"; shift 2 ;;
    --repo)    [ $# -ge 2 ] || { stop "--repo needs a value"; exit 2; }; REPO="$2"; shift 2 ;;
    --rollback) ACTION="rollback"; shift ;;
    --status)   ACTION="status"; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) stop "unknown argument: $1"; usage; exit 2 ;;
  esac
done

if [ -z "$HOST" ]; then
  stop "--host is required"
  usage
  exit 2
fi
case "$HOST" in
  -*|*[!A-Za-z0-9._-]*|"") stop "unsafe --host value: $HOST"; exit 2 ;;
esac
case "$USER_NAME" in
  -*|*[!A-Za-z0-9._-]*|"") stop "unsafe --user value: $USER_NAME"; exit 2 ;;
esac
case "$KEEP_RELEASES" in
  ''|*[!0-9]*) stop "--keep must be an integer"; exit 2 ;;
esac
if [ "$KEEP_RELEASES" -lt 2 ] || [ "$KEEP_RELEASES" -gt 10 ]; then
  stop "--keep must be between 2 and 10 (the previous version must always be retainable)"
  exit 2
fi
if [ "$ACTION" = "update" ] && [ -z "$REF" ]; then
  stop "--ref <tag|full-sha> is required for an update (or use --rollback / --status)"
  exit 2
fi
if [ "$ACTION" != "update" ] && [ -n "$REF" ]; then
  stop "--ref cannot be combined with --rollback/--status"
  exit 2
fi

# Files are transferred as the (unprivileged) SSH user into a user-writable
# /tmp directory on the device; only the remote agent itself runs via sudo.
# MIROLI_INCOMING_BASE exists for the local test harness (redirects the base
# into a sandbox); production uses the default /tmp path.
REMOTE_INCOMING="${MIROLI_INCOMING_BASE:-/tmp/miroli-deploy}-$(date '+%Y%m%d%H%M%S')-$$"
REMOTE_CREATED=""
SSH_OPTS=(-o "ConnectTimeout=${MIROLI_SSH_TIMEOUT:-15}" -o ServerAliveInterval=5 -o ServerAliveCountMax=6)
TARGET="${USER_NAME}@${HOST}"
SUDO_PREFIX=""
SSH_TTY=0

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

check_tools() {
  local missing=""
  for t in git ssh scp; do
    command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
  done
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    missing="$missing sha256sum/shasum"
  fi
  if [ -n "$missing" ]; then
    fail "required local tools missing:$missing"
    return 1
  fi
  pass "local tools present (git, ssh, scp, sha256)"
}

resolve_ref() {
  local sha=""
  if git -C "$REPO" rev-parse --verify --quiet "refs/tags/$REF^{commit}" >/dev/null 2>&1; then
    sha="$(git -C "$REPO" rev-parse "refs/tags/$REF^{commit}")"
  elif printf '%s' "$REF" | grep -Eq '^[0-9a-f]{40}$' && git -C "$REPO" cat-file -e "${REF}^{commit}" 2>/dev/null; then
    sha="$(git -C "$REPO" rev-parse "${REF}^{commit}")"
  else
    printf 'STOP: %s\n' "'$REF' is not an existing tag or a full 40-hex commit SHA in $REPO (branch names are refused)" >&2
    return 1
  fi
  printf '%s\n' "$sha"
}

# Decide how the remote agent gets root. The sudo password is NEVER read by
# this script, passed in arguments/env, or logged: passwordless sudo is
# probed with `sudo -n true`; otherwise the agent is started with plain
# `sudo` over an allocated tty and sudo prompts the operator directly.
prepare_sudo() {
  if [ "$USER_NAME" = "root" ]; then
    SUDO_PREFIX=""
    return 0
  fi
  if ssh "${SSH_OPTS[@]}" "$TARGET" 'sudo -n true' </dev/null >/dev/null 2>&1; then
    SUDO_PREFIX="sudo -n"
    pass "passwordless sudo verified for $USER_NAME on $HOST"
    return 0
  fi
  if [ -t 0 ] || [ "${MIROLI_SUDO_INTERACTIVE:-0}" = "1" ]; then
    SUDO_PREFIX="sudo"
    SSH_TTY=1
    warn "sudo for $USER_NAME needs a password: the remote agent will run under interactive sudo (tty) -- you may be prompted for the sudo password; it is never passed through this script"
    return 0
  fi
  stop "sudo -n failed for $USER_NAME on $HOST and no interactive terminal is available; run this script from a terminal (interactive sudo prompt), set MIROLI_SUDO_INTERACTIVE=1 under a tty wrapper, or arrange passwordless sudo for $USER_NAME"
  return 1
}

run_remote() {
  local sha="${1:-}" bundle_sha="${2:-}" bundle_remote="${3:-}"
  # The remote script is copied first (see main flow), then executed as root.
  local tty_flag=""
  [ "$SSH_TTY" = "1" ] && tty_flag="-tt"
  ssh $tty_flag "${SSH_OPTS[@]}" "$TARGET" \
    "$SUDO_PREFIX bash '$REMOTE_INCOMING/deploy-update-remote.sh' '$ACTION' '$sha' '$bundle_sha' '$bundle_remote' '$KEEP_RELEASES'"
}

cleanup_remote_incoming() {
  if [ -n "$REMOTE_CREATED" ]; then
    ssh "${SSH_OPTS[@]}" "$TARGET" "rm -rf '$REMOTE_INCOMING'" </dev/null >/dev/null 2>&1 || true
    REMOTE_CREATED=""
  fi
}

WORK_TMP=""
cleanup_local() {
  [ -n "$WORK_TMP" ] && rm -rf "$WORK_TMP"
  cleanup_remote_incoming
}
trap cleanup_local EXIT INT TERM

main() {
  if ! check_tools; then
    return 1
  fi
  if [ ! -d "$REPO/.git" ] && ! git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
    stop "not a git repository: $REPO"
    return 2
  fi
  if [ ! -f "$REMOTE_SCRIPT_SRC" ]; then
    stop "remote agent not found: $REMOTE_SCRIPT_SRC"
    return 2
  fi

  local sha="" bundle_sha="" bundle_remote=""
  if [ "$ACTION" = "update" ]; then
    if [ -n "$(git -C "$REPO" status --porcelain)" ]; then
      stop "git working tree is not clean in $REPO; commit/stash first (releases are built from a pinned SHA only)"
      return 2
    fi
    pass "git working tree is clean"
    sha="$(resolve_ref)" || return 2
    pass "release ref '$REF' pinned to commit $sha"
    WORK_TMP="$(mktemp -d)"
    local bundle_local="$WORK_TMP/bundle.tar.gz"
    if ! git -C "$REPO" archive --format=tar.gz --output="$bundle_local" "$sha"; then
      fail "git archive failed for $sha"
      return 1
    fi
    bundle_sha="$(sha256_file "$bundle_local")"
    case "$bundle_sha" in
      *[!0-9a-f]*|"") fail "cannot compute the bundle SHA-256"; return 1 ;;
    esac
    pass "release bundle created from $sha (sha256 $bundle_sha)"
  else
    sha="none"
    bundle_sha="none"
  fi

  say "connecting to $TARGET ..."
  if ! ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p '$REMOTE_INCOMING' && chmod 0700 '$REMOTE_INCOMING'"; then
    fail "SSH to $TARGET failed (check reachability, key/agent and --user)"
    return 1
  fi
  REMOTE_CREATED=1
  if ! prepare_sudo; then
    cleanup_remote_incoming
    return 2
  fi
  if ! scp "${SSH_OPTS[@]}" "$REMOTE_SCRIPT_SRC" "$TARGET:$REMOTE_INCOMING/deploy-update-remote.sh"; then
    fail "cannot transfer the remote agent"
    cleanup_remote_incoming
    return 1
  fi
  if [ "$ACTION" = "update" ]; then
    bundle_remote="$REMOTE_INCOMING/bundle.tar.gz"
    if ! scp "${SSH_OPTS[@]}" "$bundle_local" "$TARGET:$bundle_remote"; then
      fail "cannot transfer the release bundle"
      cleanup_remote_incoming
      return 1
    fi
    pass "bundle transferred; SHA-256 will be re-verified on the device before use"
  fi

  local rc=0
  run_remote "$sha" "$bundle_sha" "$bundle_remote" || rc=$?
  cleanup_remote_incoming
  if [ "$rc" -eq 0 ]; then
    case "$ACTION" in
      update)   pass "device updated to $sha" ;;
      rollback) pass "device rolled back" ;;
      status)   pass "status printed above" ;;
    esac
  else
    fail "remote action '$ACTION' exited with code $rc (see FAIL/STOP lines above)"
  fi
  return "$rc"
}

main
