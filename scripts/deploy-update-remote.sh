#!/bin/bash
# Miroli production update -- remote agent (runs on the Raspberry Pi as root).
#
# The SSH user is the unprivileged production user `dvv`: files are
# transferred by scp into a user-writable /tmp directory, and this script is
# started with sudo over SSH (passwordless `sudo -n`, or an interactive sudo
# prompt on an allocated tty -- see scripts/deploy-update.sh). Transferred by
# scripts/deploy-update.sh (the workstation orchestrator) and executed over SSH. This script is the
# only part that mutates the device. It NEVER touches:
#   /etc/miroli/*.env, /etc/miroli/setup-ap-uuid, systemd unit files,
#   NetworkManager profiles, users/groups, Netplan, hostname.
# It hashes those protected files before/after and STOPs if anything changed.
# It never runs provision:setup-ap, systemctl enable/disable, or a reboot.
#
# Usage: deploy-update-remote.sh <update|rollback|status> <sha> <bundle-sha256> <bundle-path> <keep>
#
# Why rename-based switching instead of a symlink: both units hard-code
# /opt/miroli/device-setup-service (WorkingDirectory + ExecStart) and the Web
# unit hard-codes ReadOnlyPaths=/opt/miroli/device-setup-service. The units
# must not change, and a symlink under ProtectSystem=strict/ReadOnlyPaths is
# unverified on the device. So the canonical path stays a real directory and
# the switch is two rename(2) calls while both services are stopped -- the
# brief absence of the path is harmless because nothing can access it then.
# The displaced directory is preserved (releases/<old-sha> or backups/) and
# is the rollback target; nothing is deleted on failure.

set -u
set -o pipefail

ACTION="${1:-}"
TARGET_SHA="${2:-}"
BUNDLE_SHA256="${3:-}"
BUNDLE_PATH="${4:-}"
KEEP_RELEASES="${5:-3}"

ROOT="${MIROLI_ROOT:-/opt/miroli}"
APP_DIR="${MIROLI_APP_DIR:-$ROOT/device-setup-service}"
RELEASES_DIR="$ROOT/releases"
BACKUPS_DIR="$ROOT/backups"
DEPLOY_DIR="$ROOT/.deploy"
ETC_DIR="${MIROLI_ETC:-/etc/miroli}"
UNITS_DIR="${MIROLI_UNITS_DIR:-/etc/systemd/system}"
NM_CONNECTIONS_DIR="${MIROLI_NM_DIR:-/etc/NetworkManager/system-connections}"
SOCKET_PATH="${MIROLI_SOCKET_PATH:-/run/miroli/helper.sock}"
SOCKET_DIR="${MIROLI_SOCKET_DIR:-/run/miroli}"
OS_RELEASE_FILE="${MIROLI_OS_RELEASE:-/etc/os-release}"
NODE_BIN="${MIROLI_NODE_BIN:-/usr/bin/node}"
HELPER_UNIT="miroli-helper.service"
WEB_UNIT="miroli-setup-web.service"
HELPER_TIMEOUT="${MIROLI_HELPER_TIMEOUT:-60}"
LOCK_DIR="$DEPLOY_DIR/lock"
STATE_FILE="$DEPLOY_DIR/state"
SANDBOX="${MIROLI_DEPLOY_SANDBOX:-0}"

# Test-only escape hatch: the local test harness runs this script against a
# temporary directory tree with stub systemctl/journalctl/npm/node binaries
# in PATH. Sandbox mode relaxes only filesystem-ownership assertions (a
# non-root test user cannot chown to root), never the structural checks.
if [ "$SANDBOX" = "1" ] && [ "$ROOT" = "/opt/miroli" ]; then
  echo "STOP: sandbox mode with the production root is forbidden"
  exit 2
fi
if [ "$SANDBOX" != "1" ] && [ "${EUID:-$(id -u)}" != "0" ]; then
  echo "STOP: this script must run as root"
  exit 2
fi

say()  { printf '%s\n' "$*"; }
pass() { printf 'PASS: %s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*"; }
stop() { printf 'STOP: %s\n' "$*"; }

TMP_WORK="$(mktemp -d)"
LOCK_HELD=""
RESTORE_DIR=""
START_SINCE=""
BASE_WEB_MODE=""

release_lock() {
  if [ -n "$LOCK_HELD" ] && [ -d "$LOCK_DIR" ]; then
    rm -rf "$LOCK_DIR"
  fi
  LOCK_HELD=""
}

cleanup() {
  release_lock
  rm -rf "$TMP_WORK"
}
trap cleanup EXIT

# If we are interrupted between the two renames (app path missing, previous
# tree preserved), put the previous version back and restart the services.
# If the interruption happened later (new tree already in place), do NOT
# guess here: the next run's reconcile_interrupted() decides from the
# recorded operation state and restores the last verified version.
interrupt_restore() {
  trap - INT TERM
  say "interrupted; attempting to restore the previous version"
  if [ -n "$RESTORE_DIR" ] && [ -d "$RESTORE_DIR" ] && [ ! -e "$APP_DIR" ]; then
    if stop_services_checked; then
      if mv "$RESTORE_DIR" "$APP_DIR"; then
        warn "previous version restored to $APP_DIR"
        start_services_quiet || warn "services did not restart cleanly; the next run will reconcile (see docs/deployment/production-update.md)"
      else
        warn "restore rename failed; manual recovery required (see docs/deployment/production-update.md)"
      fi
    else
      warn "services could not be confirmed stopped; leaving the trees untouched for reconcile/manual recovery"
    fi
  fi
  exit 130
}
trap interrupt_restore INT TERM

is_sha() {
  case "$1" in
    *[!0-9a-f]*|"") return 1 ;;
    *) [ "${#1}" -eq 40 ] ;;
  esac
}

state_get() {
  if [ -f "$STATE_FILE" ]; then
    grep -E "^$1=" "$STATE_FILE" | tail -1 | cut -d= -f2-
  fi
}

state_set() {
  mkdir -p "$DEPLOY_DIR"
  local tmp="$STATE_FILE.tmp.$$"
  {
    printf 'CURRENT_SHA=%s\n' "${CURRENT_SHA:-}"
    printf 'PREV_SHA=%s\n' "${PREV_SHA:-}"
    printf 'PREV_DIR=%s\n' "${PREV_DIR:-}"
    printf 'PHASE=%s\n' "${PHASE:-idle}"
    printf 'OP_KIND=%s\n' "${OP_KIND:-}"
    printf 'OP_SHA=%s\n' "${OP_SHA:-}"
    printf 'OP_DIR=%s\n' "${OP_DIR:-}"
    printf 'OUT_SHA=%s\n' "${OUT_SHA:-}"
    printf 'OUT_ASIDE=%s\n' "${OUT_ASIDE:-}"
    printf 'BASE_WEB_MODE=%s\n' "${BASE_WEB_MODE:-}"
  } > "$tmp" && mv "$tmp" "$STATE_FILE"
}

load_state() {
  CURRENT_SHA="$(state_get CURRENT_SHA)"
  PREV_SHA="$(state_get PREV_SHA)"
  PREV_DIR="$(state_get PREV_DIR)"
  PHASE="$(state_get PHASE)"
  OP_KIND="$(state_get OP_KIND)"
  OP_SHA="$(state_get OP_SHA)"
  OP_DIR="$(state_get OP_DIR)"
  OUT_SHA="$(state_get OUT_SHA)"
  OUT_ASIDE="$(state_get OUT_ASIDE)"
  BASE_WEB_MODE="$(state_get BASE_WEB_MODE)"
}

clear_op() {
  OP_KIND=""
  OP_SHA=""
  OP_DIR=""
  OUT_SHA=""
  OUT_ASIDE=""
}

sha256_of() {
  sha256sum "$1" 2>/dev/null | awk '{print $1}'
}

# --- protected configuration snapshot -------------------------------------
# Hashes only; contents (possible secrets) are never printed.
protected_snapshot() {
  local out="$1" f
  : > "$out"
  for f in "$ETC_DIR/helper.env" "$ETC_DIR/web.env" "$ETC_DIR/setup-ap-uuid" \
           "$UNITS_DIR/$HELPER_UNIT" "$UNITS_DIR/$WEB_UNIT"; do
    if [ -f "$f" ]; then
      printf '%s  %s\n' "$(sha256_of "$f")" "$f" >> "$out"
    else
      printf 'ABSENT  %s\n' "$f" >> "$out"
    fi
  done
  if [ -d "$NM_CONNECTIONS_DIR" ]; then
    for f in "$NM_CONNECTIONS_DIR"/*.nmconnection; do
      [ -e "$f" ] || continue
      printf '%s  %s\n' "$(sha256_of "$f")" "$f" >> "$out"
    done
  fi
}

protected_unchanged() {
  protected_snapshot "$TMP_WORK/protected-after.txt"
  cmp -s "$TMP_WORK/protected-before.txt" "$TMP_WORK/protected-after.txt"
}

# --- version detection -----------------------------------------------------
detect_app_sha() {
  local sha=""
  if [ -f "$APP_DIR/.miroli-release" ]; then
    sha="$(head -1 "$APP_DIR/.miroli-release" | tr -d '[:space:]')"
  elif [ -d "$APP_DIR/.git" ] && command -v git >/dev/null 2>&1; then
    sha="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || true)"
  fi
  if is_sha "$sha"; then printf '%s\n' "$sha"; else printf '\n'; fi
}

# SHA recorded in a tree's .miroli-release marker (empty if absent/invalid).
marker_sha() {
  local sha=""
  if [ -f "$1/.miroli-release" ]; then
    sha="$(head -1 "$1/.miroli-release" | tr -d '[:space:]')"
  fi
  if is_sha "$sha"; then printf '%s\n' "$sha"; else printf '\n'; fi
}

# --- locking ----------------------------------------------------------------
acquire_lock() {
  mkdir -p "$DEPLOY_DIR"
  local attempts=0 pid
  while [ $attempts -lt 2 ]; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '%s\n%s\n' "$$" "$(date '+%Y-%m-%d %H:%M:%S')" > "$LOCK_DIR/pid"
      LOCK_HELD=1
      return 0
    fi
    pid="$(head -1 "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      fail "another update/rollback is running (pid $pid); refusing to run in parallel"
      return 1
    fi
    warn "stale lock found (pid ${pid:-unknown} is not running); stealing it (previous run was interrupted)"
    rm -rf "$LOCK_DIR"
    attempts=$((attempts + 1))
  done
  fail "cannot acquire the deploy lock"
  return 1
}

# --- service helpers ---------------------------------------------------------
unit_state() {
  systemctl is-active "$1" 2>/dev/null || true
}

unit_show() {
  # unit_show <unit> <property>
  systemctl show "$1" -p "$2" 2>/dev/null | cut -d= -f2-
}

wait_helper_active() {
  local waited=0
  while [ $waited -lt "$HELPER_TIMEOUT" ]; do
    case "$(unit_state "$HELPER_UNIT")" in
      active) return 0 ;;
      failed) return 1 ;;
    esac
    sleep 2
    waited=$((waited + 2))
  done
  [ "$(unit_state "$HELPER_UNIT")" = "active" ]
}

# Web outcome: "active", "gated78" (the designed fail-closed exit 78 with
# gates closed, kept out of a restart loop by RestartPreventExitStatus;
# systemd shows such a unit as failed/inactive with Result=exit-code --
# only the exit code 78 is the marker), or "failed". The mode after an
# update must match the mode before it: a change either way means the new
# code changed gate behaviour.
web_mode() {
  local state status
  state="$(unit_state "$WEB_UNIT")"
  if [ "$state" = "active" ]; then
    printf 'active\n'
    return 0
  fi
  status="$(unit_show "$WEB_UNIT" ExecMainStatus)"
  if [ "$status" = "78" ]; then
    printf 'gated78\n'
  else
    printf 'failed\n'
  fi
}

journal_since() {
  # journal_since <unit> <timestamp> <outfile>
  journalctl -u "$1" --since "$2" --no-pager -o short-iso > "$3" 2>/dev/null || true
}

check_helper_journal() {
  local file="$TMP_WORK/helper-journal.txt" last_event
  journal_since "$HELPER_UNIT" "$START_SINCE" "$file"
  if grep -q 'reconciliation failed closed' "$file"; then
    fail "helper startup reconciliation failed closed in the current invocation"
    return 1
  fi
  last_event="$(grep -E 'could not watch for NetworkManager restarts|NetworkManager restart watcher registered' "$file" | tail -1 || true)"
  case "$last_event" in
    *"NetworkManager restart watcher registered"*) ;;
    *) fail "last NetworkManager watcher event is not 'NetworkManager restart watcher registered'"; return 1 ;;
  esac
  return 0
}

check_socket() {
  if [ ! -e "$SOCKET_PATH" ]; then
    fail "helper socket $SOCKET_PATH does not exist"
    return 1
  fi
  if [ "$SANDBOX" = "1" ]; then
    return 0
  fi
  local st
  st="$(stat -c '%F %U:%G %a' "$SOCKET_PATH" 2>/dev/null || true)"
  case "$st" in
    socket\ root:miroli-helper\ 660) return 0 ;;
    *) fail "helper socket has unexpected type/owner/mode: $st (want: socket root:miroli-helper 660)"; return 1 ;;
  esac
}

# End-to-end probe (production only): as the unprivileged Web user -- the
# only peer in the SO_PEERCRED allowlist -- ask the helper for get-status
# through the application\'s own Unix-socket client. Read-only; performs no
# radio or NetworkManager mutation. Only non-sensitive fields are printed.
probe_helper_socket() {
  if [ "$SANDBOX" = "1" ]; then
    return 0
  fi
  local out
  out="$(timeout 20 runuser -u miroli-web -- "$NODE_BIN" --input-type=module -e "
import { createNetworkManagerAdapter } from 'file://$APP_DIR/src/network/create-network-manager-adapter.js';
const adapter = createNetworkManagerAdapter({ mode: 'unix-socket', socketPath: '$SOCKET_PATH' });
const s = await adapter.getStatus();
console.log('available=' + s.available + ' wifiState=' + s.wifiState);
" 2>/dev/null)" || {
    fail "get-status probe as miroli-web failed (socket/SO_PEERCRED/protocol problem in the new tree)"
    return 1
  }
  case "$out" in
    *"available=true"*) pass "helper answered get-status to miroli-web over the Unix socket ($out)" ;;
    *) fail "unexpected get-status probe answer: $out"; return 1 ;;
  esac
}

check_web_journal() {
  local file="$TMP_WORK/web-journal.txt"
  journal_since "$WEB_UNIT" "$START_SINCE" "$file"
  if [ "$BASE_WEB_MODE" = "gated78" ]; then
    if grep -q 'listener_gate_closed' "$file"; then
      return 0
    fi
    fail "Web exited 78 but the listener_gate_closed marker is missing from the journal"
    return 1
  fi
  return 0
}

# Full post-(re)start verification. A successful systemctl restart alone is
# never enough: helper liveness, socket, NM watcher registration, startup
# reconciliation and the Web gate outcome are all checked.
verify_services() {
  if ! wait_helper_active; then
    fail "helper did not become active within ${HELPER_TIMEOUT}s"
    return 1
  fi
  pass "helper is active"
  check_socket || return 1
  pass "helper socket is present with the expected ownership/mode"
  check_helper_journal || return 1
  pass "startup reconciliation succeeded and the NetworkManager restart watcher is registered"
  probe_helper_socket || return 1
  local mode
  mode="$(web_mode)"
  if [ -n "${BASE_WEB_MODE:-}" ] && [ "$mode" != "$BASE_WEB_MODE" ]; then
    fail "Web outcome changed across the switch: before=$BASE_WEB_MODE after=$mode"
    return 1
  fi
  if [ -z "${BASE_WEB_MODE:-}" ] && [ "$mode" = "failed" ]; then
    fail "Web is in a failed outcome (neither active nor the designed exit-78 gate outcome)"
    return 1
  fi
  check_web_journal || return 1
  pass "Web matches its pre-update outcome ($mode)"
  return 0
}

# Stop Web, then Helper, and CONFIRM both are really not active before any
# rename is allowed. A failed/timed-out stop is a hard failure: the caller
# must not move directories while a service may still use the app tree.
STOP_TIMEOUT="${MIROLI_STOP_TIMEOUT:-30}"
stop_services_checked() {
  local unit state waited=0
  for unit in "$WEB_UNIT" "$HELPER_UNIT"; do
    if ! timeout "$STOP_TIMEOUT" systemctl stop "$unit"; then
      fail "systemctl stop $unit failed or timed out after ${STOP_TIMEOUT}s; refusing to switch while the service may still use $APP_DIR"
      return 1
    fi
  done
  while [ $waited -le "$STOP_TIMEOUT" ]; do
    local all_stopped=1
    for unit in "$WEB_UNIT" "$HELPER_UNIT"; do
      state="$(unit_state "$unit")"
      case "$state" in
        inactive|failed) ;;
        *) all_stopped=0 ;;
      esac
    done
    if [ "$all_stopped" = "1" ]; then
      pass "both units confirmed stopped (Web, Helper are not active)"
      return 0
    fi
    sleep 1
    waited=$((waited + 1))
  done
  fail "units still active after stop (Web=$(unit_state "$WEB_UNIT"), Helper=$(unit_state "$HELPER_UNIT")); refusing to switch"
  return 1
}

start_services_quiet() {
  START_SINCE="$(date '+%Y-%m-%d %H:%M:%S')"
  systemctl start "$HELPER_UNIT" >/dev/null 2>&1 || return 1
  wait_helper_active || return 1
  systemctl start "$WEB_UNIT" >/dev/null 2>&1 || true
  sleep "${MIROLI_POST_START_SETTLE:-2}"
  return 0
}

# stop -> rename app aside -> rename target into place -> start.
# $1 = directory to move into place, $2 = where the outgoing app goes.
#
# On failure this sets SWAP_RESTORED_VERIFIED=1 ONLY when the outgoing tree
# is confirmed back at $APP_DIR with its expected SHA and the services pass
# the full health checks. Callers may close the recorded operation
# (PHASE=idle) only in that case; otherwise the operation state on disk
# stays PHASE=swapping with OP_*/OUT_* intact so the next run's
# reconcile_interrupted() can recover from the recorded operation.
SWAP_RESTORED_VERIFIED=0
confirm_outgoing_restored() {
  local expected="$1"
  SWAP_RESTORED_VERIFIED=0
  if [ -z "$expected" ]; then
    fail "outgoing SHA is unknown; cannot confirm any restored state"
    return 1
  fi
  if [ ! -d "$APP_DIR" ]; then
    fail "the outgoing tree is NOT back at $APP_DIR"
    return 1
  fi
  if [ "$(detect_app_sha)" != "$expected" ]; then
    fail "$APP_DIR holds SHA '$(detect_app_sha)', expected the outgoing $expected; not confirmed restored"
    return 1
  fi
  if ! start_services_quiet; then
    fail "services did not start on the restored outgoing tree"
    return 1
  fi
  if ! verify_services; then
    fail "restored outgoing tree did not pass health checks"
    return 1
  fi
  SWAP_RESTORED_VERIFIED=1
  pass "outgoing version $expected confirmed restored at $APP_DIR and healthy"
  return 0
}

swap_to() {
  local target="$1" aside="$2"
  local outgoing_sha
  outgoing_sha="$(detect_app_sha)"
  SWAP_RESTORED_VERIFIED=0
  if ! stop_services_checked; then
    fail "rename NOT performed: the active tree stays at $APP_DIR untouched"
    confirm_outgoing_restored "$outgoing_sha" || true
    return 1
  fi
  RESTORE_DIR="$aside"
  if ! mv "$APP_DIR" "$aside"; then
    fail "cannot move the active tree aside to $aside"
    RESTORE_DIR=""
    confirm_outgoing_restored "$outgoing_sha" || true
    return 1
  fi
  if ! mv "$target" "$APP_DIR"; then
    fail "cannot move $target into place"
    if mv "$aside" "$APP_DIR"; then
      warn "active tree renamed back after the failed rename; verifying it"
      RESTORE_DIR=""
      confirm_outgoing_restored "$outgoing_sha" || true
    else
      fail "the reverse rename also FAILED; $APP_DIR is missing and the operation state is intentionally left untouched (PHASE=swapping)"
      stop "preserved trees: outgoing=$aside target=$target app_path=$APP_DIR (currently absent)"
      stop "next --status/--rollback/--ref run reconciles from the recorded operation; manual recovery if needed: check both trees above, move a known-good one into $APP_DIR, then start $HELPER_UNIT $WEB_UNIT"
    fi
    return 1
  fi
  RESTORE_DIR=""
  return 0
}

# --- preflight ---------------------------------------------------------------
preflight_fail() {
  stop "$1"
  return 1
}

check_regular() {
  # check_regular <path> <label>
  if [ -L "$1" ] || [ ! -f "$1" ]; then
    fail "$2 is missing or not a regular file: $1"
    return 1
  fi
  return 0
}

preflight() {
  local arch os_id os_ver node_ver
  arch="$(uname -m 2>/dev/null || true)"
  if [ "$arch" != "aarch64" ]; then
    preflight_fail "unexpected architecture '$arch' (want aarch64); refusing to deploy"
    return 1
  fi
  pass "architecture is aarch64"
  if [ ! -f "$OS_RELEASE_FILE" ]; then
    preflight_fail "cannot read $OS_RELEASE_FILE"
    return 1
  fi
  os_id="$(grep -E '^ID=' "$OS_RELEASE_FILE" | head -1 | cut -d= -f2- | tr -d '"')"
  os_ver="$(grep -E '^VERSION_ID=' "$OS_RELEASE_FILE" | head -1 | cut -d= -f2- | tr -d '"')"
  if [ "$os_id" != "debian" ]; then
    preflight_fail "unexpected OS ID '$os_id' (want debian)"
    return 1
  fi
  case "$os_ver" in
    13|13.*) ;;
    *) preflight_fail "unexpected Debian version '$os_ver' (want 13.x); stopping instead of guessing"; return 1 ;;
  esac
  pass "OS is Debian $os_ver"
  if [ ! -x "$NODE_BIN" ]; then
    preflight_fail "Node.js not found at $NODE_BIN"
    return 1
  fi
  node_ver="$("$NODE_BIN" --version 2>/dev/null || true)"
  case "$node_ver" in
    v22.*) ;;
    *) preflight_fail "unexpected Node.js version '$node_ver' (want v22.x at $NODE_BIN)"; return 1 ;;
  esac
  pass "Node.js $node_ver at $NODE_BIN"
  local tool
  for tool in npm python3 make g++ sha256sum tar df awk; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      preflight_fail "required build tool not found in PATH: $tool"
      return 1
    fi
  done
  pass "build toolchain (npm/python3/make/g++) is present"
  if ! id miroli-web >/dev/null 2>&1; then
    preflight_fail "user miroli-web does not exist"
    return 1
  fi
  if [ "$(id -n -g miroli-web 2>/dev/null)" != "miroli-helper" ]; then
    preflight_fail "primary group of miroli-web is not miroli-helper; stopping instead of repairing it"
    return 1
  fi
  if ! getent group miroli-helper >/dev/null 2>&1; then
    preflight_fail "group miroli-helper does not exist"
    return 1
  fi
  pass "user miroli-web (primary group miroli-helper) and group miroli-helper exist"
  if [ -L "$ROOT" ] || [ ! -d "$ROOT" ]; then
    preflight_fail "$ROOT is missing or a symlink"
    return 1
  fi
  if [ -L "$APP_DIR" ] || [ ! -d "$APP_DIR" ]; then
    preflight_fail "active application tree $APP_DIR is missing or a symlink"
    return 1
  fi
  check_regular "$UNITS_DIR/$HELPER_UNIT" "helper unit" || return 1
  check_regular "$UNITS_DIR/$WEB_UNIT" "web unit" || return 1
  local unit
  for unit in "$HELPER_UNIT" "$WEB_UNIT"; do
    if [ "$(systemctl is-enabled "$unit" 2>/dev/null)" != "enabled" ]; then
      preflight_fail "unit $unit is not enabled; update assumes the closed-out production installation (STOP, fix manually)"
      return 1
    fi
  done
  pass "both systemd units are present and enabled"
  if [ -L "$ETC_DIR" ] || [ ! -d "$ETC_DIR" ]; then
    preflight_fail "$ETC_DIR is missing or a symlink"
    return 1
  fi
  check_regular "$ETC_DIR/helper.env" "helper.env" || return 1
  check_regular "$ETC_DIR/web.env" "web.env" || return 1
  check_regular "$ETC_DIR/setup-ap-uuid" "Setup AP anchor" || return 1
  local anchor_size
  anchor_size="$(wc -c < "$ETC_DIR/setup-ap-uuid" | tr -d ' ')"
  if [ "$anchor_size" -gt 37 ]; then
    preflight_fail "Setup AP anchor has unexpected size ($anchor_size bytes)"
    return 1
  fi
  if [ "$SANDBOX" != "1" ]; then
    local st
    st="$(stat -c '%U:%G %a' "$ETC_DIR" 2>/dev/null || true)"
    if [ "$st" != "root:root 700" ]; then
      preflight_fail "$ETC_DIR is '$st' (want root:root 700)"
      return 1
    fi
    local f fst
    for f in "$ETC_DIR/helper.env" "$ETC_DIR/web.env" "$ETC_DIR/setup-ap-uuid"; do
      fst="$(stat -c '%U:%G %a' "$f" 2>/dev/null || true)"
      if [ "$fst" != "root:root 600" ]; then
        preflight_fail "$f is '$fst' (want root:root 600)"
        return 1
      fi
    done
    st="$(stat -c '%U:%G %a' "$SOCKET_DIR" 2>/dev/null || true)"
    if [ "$st" != "root:miroli-helper 750" ]; then
      warn "socket directory $SOCKET_DIR is '$st' (want root:miroli-helper 750)"
    fi
  fi
  pass "/etc/miroli configuration files are present (contents are never read or printed)"
  if [ "$(unit_state "$HELPER_UNIT")" != "active" ]; then
    preflight_fail "helper is not active before the update; fix the running installation first"
    return 1
  fi
  if ! check_socket; then
    preflight_fail "helper socket is not healthy before the update"
    return 1
  fi
  BASE_WEB_MODE="$(web_mode)"
  if [ "$BASE_WEB_MODE" = "failed" ]; then
    preflight_fail "Web is in a failed state before the update; fix the running installation first"
    return 1
  fi
  pass "baseline: helper active, Web outcome is '$BASE_WEB_MODE'"
  if [ "$(unit_state NetworkManager.service)" != "active" ]; then
    preflight_fail "NetworkManager is not active"
    return 1
  fi
  pass "NetworkManager is active"
  return 0
}

check_disk_space() {
  local avail_kb app_kb bundle_kb need_kb
  avail_kb="$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}')"
  app_kb="$(du -sk "$APP_DIR" 2>/dev/null | awk '{print $1}')"
  bundle_kb=0
  if [ -n "$BUNDLE_PATH" ] && [ -f "$BUNDLE_PATH" ]; then
    bundle_kb="$(( $(wc -c < "$BUNDLE_PATH") / 1024 + 1 ))"
  fi
  case "$avail_kb$app_kb" in
    *[!0-9]*|"") fail "cannot determine free disk space"; return 1 ;;
  esac
  need_kb=$(( app_kb + bundle_kb + 262144 ))
  if [ "$avail_kb" -lt "$need_kb" ]; then
    fail "not enough free disk space on $ROOT: available ${avail_kb}KB, need about ${need_kb}KB (app + bundle + 256MB margin)"
    return 1
  fi
  pass "free disk space is sufficient (${avail_kb}KB available)"
  return 0
}

# --- build of the new release on the device -----------------------------------
fix_permissions() {
  local dir="$1"
  if [ "$SANDBOX" != "1" ]; then
    chown -R root:root "$dir" || return 1
  fi
  find "$dir" -type d -exec chmod 0755 {} + || return 1
  find "$dir" -type f -exec chmod 0644 {} + || return 1
  find "$dir/build/Release" -maxdepth 1 -name '*.node' -exec chmod 0755 {} + 2>/dev/null || true
}

check_addon() {
  local dir="$1"
  if [ ! -f "$dir/build/Release/peer_credentials.node" ]; then
    fail "native addon build/Release/peer_credentials.node was not produced"
    return 1
  fi
  if ! (cd "$dir" && "$NODE_BIN" -e "require('./build/Release/peer_credentials.node'); console.log('addon ok')" >/dev/null 2>&1); then
    fail "native addon does not load under $NODE_BIN"
    return 1
  fi
  pass "native addon loads under Node.js"
}

check_release_tree() {
  local dir="$1"
  if [ ! -f "$dir/helper/service/helper-entry.js" ]; then
    fail "release tree is missing helper/service/helper-entry.js"
    return 1
  fi
  if [ ! -f "$dir/src/server/production-main.js" ]; then
    fail "release tree is missing src/server/production-main.js"
    return 1
  fi
  if [ ! -f "$dir/package.json" ]; then
    fail "release tree is missing package.json"
    return 1
  fi
  check_addon "$dir" || return 1
}

build_release() {
  local staging="$RELEASES_DIR/$TARGET_SHA.staging.$$"
  mkdir -p "$RELEASES_DIR" "$BACKUPS_DIR" || return 1
  rm -rf "$staging"
  mkdir -p "$staging" || return 1
  if ! tar --no-same-owner -xzf "$BUNDLE_PATH" -C "$staging"; then
    fail "release bundle extraction failed"
    rm -rf "$staging"
    return 1
  fi
  if [ ! -f "$staging/package.json" ]; then
    fail "release bundle does not contain package.json at its root"
    rm -rf "$staging"
    return 1
  fi
  printf '%s\n' "$TARGET_SHA" > "$staging/.miroli-release"
  say "running npm ci on the device (ARM64 native build; this can take several minutes)"
  if ! (cd "$staging" && timeout "${MIROLI_NPM_TIMEOUT:-1200}" npm ci --no-audit --no-fund); then
    fail "npm ci failed on the device; the running version is untouched"
    rm -rf "$staging"
    return 1
  fi
  pass "npm ci completed on the device"
  check_release_tree "$staging" || { rm -rf "$staging"; return 1; }
  fix_permissions "$staging" || { fail "cannot fix permissions of the staged release"; rm -rf "$staging"; return 1; }
  pass "release tree permissions/ownership fixed (root:root, dirs 0755, files 0644, addon 0755)"
  local final="$RELEASES_DIR/$TARGET_SHA"
  if [ -e "$final" ]; then
    if [ "$(head -1 "$final/.miroli-release" 2>/dev/null | tr -d '[:space:]')" = "$TARGET_SHA" ] && check_addon "$final" >/dev/null 2>&1; then
      warn "release $TARGET_SHA already exists and verifies; discarding the duplicate build"
      rm -rf "$staging"
      return 0
    fi
    local displaced="$BACKUPS_DIR/$TARGET_SHA-preexisting-$(date '+%Y%m%d%H%M%S')"
    warn "existing releases/$TARGET_SHA does not verify; preserving it at $displaced"
    mv "$final" "$displaced" || { rm -rf "$staging"; return 1; }
  fi
  if ! mv "$staging" "$final"; then
    fail "cannot finalise the staged release into $final"
    rm -rf "$staging"
    return 1
  fi
  pass "release staged at $RELEASES_DIR/$TARGET_SHA"
  return 0
}

# --- retention -----------------------------------------------------------------
prune_releases() {
  local keep="${KEEP_RELEASES:-3}" count=0 dir
  [ -d "$RELEASES_DIR" ] || return 0
  for dir in $(ls -1dt "$RELEASES_DIR"/* 2>/dev/null); do
    [ -d "$dir" ] || continue
    case "$(basename "$dir")" in
      *[!0-9a-f-]*|*.staging.*) continue ;;
    esac
    if [ -n "${PREV_DIR:-}" ] && [ "$dir" = "$PREV_DIR" ]; then
      continue
    fi
    count=$((count + 1))
    if [ "$count" -gt "$keep" ]; then
      warn "pruning old release $dir (retention limit $keep; the previous version is never pruned)"
      rm -rf "$dir"
    fi
  done
}

# --- rollback routine -------------------------------------------------------------
# rollback_to <dir> <expected-sha> -- stops services, swaps, starts, verifies.
# On failure the caller decides the next step; nothing is deleted here.
rollback_to() {
  local target="$1" expected="$2"
  local displaced="$BACKUPS_DIR/$(detect_app_sha)-displaced-$(date '+%Y%m%d%H%M%S')"
  [ -n "$(detect_app_sha)" ] || displaced="$BACKUPS_DIR/unknown-displaced-$(date '+%Y%m%d%H%M%S')"
  PHASE="swapping"
  OP_KIND="rollback"
  OP_SHA="$expected"
  OP_DIR="$target"
  # Only overwrite OUT_* when the outgoing tree is actually in place. If
  # $APP_DIR is already missing (a previous rename failed), the recorded
  # OUT_SHA/OUT_ASIDE from the earlier operation still point at the
  # preserved outgoing tree and must not be replaced by guesses.
  local detected_sha
  detected_sha="$(detect_app_sha)"
  if [ -n "$detected_sha" ]; then
    OUT_SHA="$detected_sha"
    OUT_ASIDE="$displaced"
  fi
  CURRENT_SHA="${CURRENT_SHA:-}"
  state_set
  if ! swap_to "$target" "$displaced"; then
    fail "rollback rename failed"
    return 1
  fi
  if ! start_services_quiet; then
    fail "services did not start after rollback"
    return 1
  fi
  if ! verify_services; then
    fail "post-rollback health check failed"
    return 1
  fi
  pass "rollback to $expected verified healthy; displaced tree preserved at $displaced"
  printf '%s\n' "$displaced" > "$TMP_WORK/displaced.txt"
  return 0
}

# --- recovery from an interrupted run ------------------------------------------------
# An operation that reached the rename phase records, BEFORE touching any
# tree: OP_SHA/OP_DIR (target being installed), OUT_SHA (the version that
# was active -- and verified -- before the operation), OUT_ASIDE (where the
# outgoing tree goes), OP_KIND and BASE_WEB_MODE. PHASE stays "swapping"
# until the new version passed ALL health checks and the success state was
# written. Existence of $APP_DIR therefore proves nothing: recovery decides
# from (recorded operation, actual SHA of $APP_DIR) and always returns to
# the last verified version unless that tree is intact in place already.
recovery_stop() {
  stop "automatic recovery is not safe; nothing further was moved or deleted:"
  stop "  $1"
  stop "  inspect: ls -la $RELEASES_DIR $BACKUPS_DIR; cat $STATE_FILE"
  stop "  manual recovery: move a known-good tree (check its .miroli-release) into $APP_DIR, then systemctl start $HELPER_UNIT $WEB_UNIT and verify per docs/deployment/production-update.md"
  PHASE="swapping"
  state_set
  return 1
}

# verify_restored: start services on the tree now in $APP_DIR and run the
# full health checks. On failure the state stays "swapping" so the next run
# retries recovery instead of believing the operation succeeded.
verify_restored() {
  if ! start_services_quiet; then
    fail "services did not start on the restored tree"
    return 1
  fi
  verify_services
}

# finish_recovery <restored-sha> <current-prev-dir-or-empty> <current-prev-sha>
finish_recovery() {
  CURRENT_SHA="$1"
  PREV_DIR="$2"
  PREV_SHA="$3"
  PHASE="idle"
  clear_op
  state_set
  pass "recovery complete: running verified version $1"
}

reconcile_interrupted() {
  load_state
  local d
  for d in "$RELEASES_DIR"/*.staging.*; do
    [ -e "$d" ] || continue
    warn "discarding incomplete staging directory from an interrupted run: $d"
    rm -rf "$d"
  done
  if [ "${PHASE:-idle}" != "swapping" ]; then
    return 0
  fi
  warn "found an unfinished operation (phase=swapping, kind=${OP_KIND:-unknown}, target=${OP_SHA:-unknown}); running crash recovery"
  local out_sha="${OUT_SHA:-$CURRENT_SHA}"
  local out_aside="${OUT_ASIDE:-$PREV_DIR}"
  local app_sha=""
  [ -d "$APP_DIR" ] && app_sha="$(detect_app_sha)"

  # Case 1: crash between the two renames -- app path missing, the outgoing
  # (verified) tree sits at OUT_ASIDE. Restore it if intact.
  if [ ! -d "$APP_DIR" ]; then
    if [ -z "$out_aside" ] || [ ! -d "$out_aside" ]; then
      recovery_stop "$APP_DIR is missing and the previous tree is not at ${out_aside:-<unset>}"
      return 1
    fi
    if [ "$(marker_sha "$out_aside")" != "$out_sha" ]; then
      recovery_stop "previous tree at $out_aside does not carry the expected marker $out_sha (found '$(marker_sha "$out_aside")')"
      return 1
    fi
    if ! check_release_tree "$out_aside"; then
      recovery_stop "previous tree at $out_aside is damaged (entrypoints/native addon)"
      return 1
    fi
    warn "restoring the verified previous version $out_sha from $out_aside"
    if ! stop_services_checked; then
      recovery_stop "services could not be confirmed stopped; refusing to rename during recovery"
      return 1
    fi
    if ! mv "$out_aside" "$APP_DIR"; then
      recovery_stop "rename of $out_aside into $APP_DIR failed"
      return 1
    fi
    if ! verify_restored; then
      recovery_stop "restored previous version $out_sha did not pass health checks"
      return 1
    fi
    if [ "${OP_KIND:-}" = "rollback" ]; then
      finish_recovery "$out_sha" "${OP_DIR:-}" "${OP_SHA:-}"
    else
      finish_recovery "$out_sha" "" ""
    fi
    return 0
  fi

  # Case 2: the outgoing verified version is (still/again) in place and the
  # target was never installed. Nothing was switched: just bring the
  # services back up healthy and close the operation as aborted.
  if is_sha "$app_sha" && [ "$app_sha" = "$out_sha" ]; then
    if ! check_release_tree "$APP_DIR"; then
      recovery_stop "the tree at $APP_DIR claims to be $out_sha but is damaged"
      return 1
    fi
    warn "the target version was never installed; $APP_DIR is still the verified $out_sha"
    if ! verify_restored; then
      recovery_stop "the still-active version $out_sha did not pass health checks (services may have been left stopped by the interrupted run)"
      return 1
    fi
    if [ "${OP_KIND:-}" = "rollback" ]; then
      finish_recovery "$out_sha" "${PREV_DIR:-}" "${PREV_SHA:-}"
    else
      finish_recovery "$out_sha" "" ""
    fi
    return 0
  fi

  # Case 3: crash after the second rename / after Helper start / after Web
  # start / after both, before success was recorded. $APP_DIR holds the
  # operation target, which was NEVER confirmed healthy: move it aside
  # (preserved, not deleted) and restore the verified outgoing tree.
  if is_sha "$app_sha" && [ -n "${OP_SHA:-}" ] && [ "$app_sha" = "$OP_SHA" ]; then
    if [ -z "$out_aside" ] || [ ! -d "$out_aside" ]; then
      recovery_stop "unverified new version $app_sha is in place but the previous tree is missing at ${out_aside:-<unset>}; leaving both untouched"
      return 1
    fi
    if [ "$(marker_sha "$out_aside")" != "$out_sha" ]; then
      recovery_stop "unverified new version $app_sha is in place but the previous tree at $out_aside has the wrong marker (want $out_sha, found '$(marker_sha "$out_aside")'); leaving both untouched"
      return 1
    fi
    if ! check_release_tree "$out_aside"; then
      recovery_stop "unverified new version $app_sha is in place but the previous tree at $out_aside is damaged; leaving both untouched"
      return 1
    fi
    warn "unverified version $app_sha is in place; restoring the verified previous version $out_sha"
    if ! stop_services_checked; then
      recovery_stop "services could not be confirmed stopped; refusing to rename during recovery"
      return 1
    fi
    local unverified_aside="$BACKUPS_DIR/$app_sha-unverified-$(date '+%Y%m%d%H%M%S')"
    if ! mv "$APP_DIR" "$unverified_aside"; then
      recovery_stop "cannot move the unverified tree aside to $unverified_aside"
      return 1
    fi
    if ! mv "$out_aside" "$APP_DIR"; then
      warn "restore rename failed; putting the unverified tree back to avoid an empty app path"
      mv "$unverified_aside" "$APP_DIR" || true
      recovery_stop "cannot move $out_aside into $APP_DIR"
      return 1
    fi
    if ! verify_restored; then
      recovery_stop "restored previous version $out_sha did not pass health checks (unverified tree preserved at $unverified_aside)"
      return 1
    fi
    warn "unverified version $app_sha preserved at $unverified_aside"
    if [ "${OP_KIND:-}" = "rollback" ]; then
      finish_recovery "$out_sha" "$unverified_aside" "$app_sha"
    else
      finish_recovery "$out_sha" "" ""
    fi
    return 0
  fi

  # Case 4: anything else (unknown SHA, SHA matching neither the recorded
  # outgoing nor the target) -- refuse to guess.
  recovery_stop "active tree SHA '${app_sha:-unknown}' matches neither the recorded outgoing version '$out_sha' nor the operation target '${OP_SHA:-<unset>}'; refusing to guess which version is trustworthy"
  return 1
}

# --- actions ---------------------------------------------------------------------------
do_status() {
  local sha version="" webm=""
  sha="$(detect_app_sha)"
  load_state
  say "== Miroli device status =="
  if is_sha "$sha"; then
    say "current_sha=$sha"
  else
    say "current_sha=unknown"
  fi
  say "state_current_sha=${CURRENT_SHA:-none}"
  say "state_previous_sha=${PREV_SHA:-none}"
  say "state_previous_dir=${PREV_DIR:-none}"
  say "state_phase=${PHASE:-idle}"
  if [ -f "$APP_DIR/package.json" ]; then
    version="$(grep -E '"version"' "$APP_DIR/package.json" | head -1 | tr -d ' ",')"
    say "package_version=${version#*:}"
  fi
  say "helper=$(unit_state "$HELPER_UNIT")"
  say "helper_enabled=$(systemctl is-enabled "$HELPER_UNIT" 2>/dev/null || echo unknown)"
  webm="$(web_mode 2>/dev/null || echo unknown)"
  say "web_state=$(unit_state "$WEB_UNIT")"
  say "web_outcome=$webm"
  say "web_enabled=$(systemctl is-enabled "$WEB_UNIT" 2>/dev/null || echo unknown)"
  say "networkmanager=$(unit_state NetworkManager.service)"
  if [ -e "$SOCKET_PATH" ]; then
    say "helper_socket=present"
  else
    say "helper_socket=missing"
  fi
  local d
  say "releases:"
  if [ -d "$RELEASES_DIR" ]; then
    for d in "$RELEASES_DIR"/*; do
      [ -e "$d" ] || continue
      say "  $d"
    done
  fi
  say "backups:"
  if [ -d "$BACKUPS_DIR" ]; then
    for d in "$BACKUPS_DIR"/*; do
      [ -e "$d" ] || continue
      say "  $d"
    done
  fi
  local avail
  avail="$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}')"
  say "disk_free_kb=${avail:-unknown}"
  return 0
}

do_update() {
  if ! is_sha "$TARGET_SHA"; then
    fail "target SHA '$TARGET_SHA' is not a full 40-hex commit SHA"
    return 1
  fi
  load_state
  protected_snapshot "$TMP_WORK/protected-before.txt"
  if ! preflight; then
    fail "preflight failed; nothing was changed"
    return 1
  fi
  local current_sha
  current_sha="$(detect_app_sha)"
  if ! is_sha "$current_sha"; then
    stop "cannot determine the currently installed version (.miroli-release and git HEAD both unavailable in $APP_DIR); refusing to update blind"
    return 1
  fi
  say "current version: $current_sha"
  say "target version:  $TARGET_SHA"
  if [ "$current_sha" = "$TARGET_SHA" ]; then
    pass "device is already on $TARGET_SHA; nothing to do"
    return 0
  fi
  if ! check_disk_space; then
    fail "disk-space check failed; nothing was changed"
    return 1
  fi
  if [ ! -f "$BUNDLE_PATH" ]; then
    fail "release bundle not found at $BUNDLE_PATH"
    return 1
  fi
  local bundle_actual
  bundle_actual="$(sha256_of "$BUNDLE_PATH")"
  if [ "$bundle_actual" != "$BUNDLE_SHA256" ]; then
    fail "release bundle checksum mismatch (expected $BUNDLE_SHA256, got $bundle_actual); refusing to install a damaged bundle"
    return 1
  fi
  pass "release bundle checksum verified"
  if ! build_release; then
    fail "release build failed; the running version is untouched"
    return 1
  fi
  # The active version must not have changed while the bundle travelled/built.
  if [ "$(detect_app_sha)" != "$current_sha" ]; then
    stop "the active version changed during transfer/build; aborting without switching"
    return 1
  fi
  if ! protected_unchanged; then
    stop "protected configuration changed during the build; aborting without switching"
    return 1
  fi
  pass "active version and protected configuration are unchanged"

  local prev_dir
  if [ -e "$RELEASES_DIR/$current_sha" ]; then
    prev_dir="$BACKUPS_DIR/$current_sha-$(date '+%Y%m%d%H%M%S')"
  else
    prev_dir="$RELEASES_DIR/$current_sha"
  fi
  CURRENT_SHA="$current_sha"
  PREV_SHA="$current_sha"
  PREV_DIR="$prev_dir"
  PHASE="swapping"
  OP_KIND="update"
  OP_SHA="$TARGET_SHA"
  OP_DIR="$RELEASES_DIR/$TARGET_SHA"
  OUT_SHA="$current_sha"
  OUT_ASIDE="$prev_dir"
  state_set
  if ! swap_to "$RELEASES_DIR/$TARGET_SHA" "$prev_dir"; then
    if [ "${SWAP_RESTORED_VERIFIED:-0}" = "1" ]; then
      fail "switch failed during rename, but the previous version was confirmed restored and healthy"
      PHASE="idle"
      CURRENT_SHA="$current_sha"
      PREV_SHA=""
      PREV_DIR=""
      clear_op
      state_set
    else
      stop "switch failed during rename and the previous version could NOT be confirmed restored/healthy; operation state intentionally left PHASE=swapping with OP_*/OUT_* intact"
      stop "paths: app=$APP_DIR outgoing=$prev_dir target=$RELEASES_DIR/$TARGET_SHA"
      stop "recover with the next --status run (it reconciles from the recorded operation), or manually: move a known-good tree into $APP_DIR, then start $HELPER_UNIT $WEB_UNIT"
    fi
    return 1
  fi
  # A legacy tree displaced on its first update gets the version marker so
  # later integrity checks are uniform.
  if [ ! -f "$prev_dir/.miroli-release" ]; then
    printf '%s\n' "$current_sha" > "$prev_dir/.miroli-release" 2>/dev/null || true
  fi
  say "switched to $TARGET_SHA; restarting services"
  local started=1
  start_services_quiet || started=0
  if [ "$started" = "1" ] && verify_services; then
    CURRENT_SHA="$TARGET_SHA"
    PREV_SHA="$current_sha"
    PREV_DIR="$prev_dir"
    PHASE="idle"
    clear_op
    state_set
    if ! protected_unchanged; then
      stop "protected configuration changed during the update (the new version is already running; investigate before any further update)"
      return 1
    fi
    pass "update to $TARGET_SHA is healthy"
    prune_releases
    return 0
  fi
  fail "new version $TARGET_SHA did not become healthy; rolling back automatically"
  if rollback_to "$prev_dir" "$current_sha"; then
    CURRENT_SHA="$current_sha"
    PREV_SHA=""
    PREV_DIR=""
    PHASE="idle"
    clear_op
    state_set
    warn "automatic rollback succeeded; the failed release is preserved for diagnostics"
    warn "diagnostics: journalctl -u $HELPER_UNIT -u $WEB_UNIT --since '-30 min' --no-pager"
    return 1
  fi
  stop "automatic rollback also failed; nothing further was deleted"
  stop "inspect: systemctl status $HELPER_UNIT $WEB_UNIT; ls -la $RELEASES_DIR $BACKUPS_DIR"
  stop "manual recovery: move a known-good tree from releases/backups into $APP_DIR, then start both units"
  # Leave PHASE=swapping with the recorded operation intact: the next run
  # (or manual inspection) sees that this switch never succeeded.
  return 1
}

do_rollback() {
  load_state
  protected_snapshot "$TMP_WORK/protected-before.txt"
  if ! preflight; then
    fail "preflight failed; rollback refused"
    return 1
  fi
  local current_sha
  current_sha="$(detect_app_sha)"
  say "current version:  ${current_sha:-unknown}"
  say "previous version: ${PREV_SHA:-none}"
  say "previous tree:    ${PREV_DIR:-none}"
  if [ -z "${PREV_DIR:-}" ] || [ -z "${PREV_SHA:-}" ]; then
    fail "no previous version is recorded; nothing to roll back to"
    return 1
  fi
  if [ ! -d "$PREV_DIR" ]; then
    fail "previous release tree is missing: $PREV_DIR"
    return 1
  fi
  if [ "$(head -1 "$PREV_DIR/.miroli-release" 2>/dev/null | tr -d '[:space:]')" != "$PREV_SHA" ]; then
    stop "previous release tree failed its integrity check (.miroli-release mismatch); refusing to activate it"
    return 1
  fi
  if ! check_release_tree "$PREV_DIR"; then
    stop "previous release tree is damaged; refusing to activate it (current version left running)"
    return 1
  fi
  pass "previous release integrity verified"
  local displaced_current="$APP_DIR"
  CURRENT_SHA="$current_sha"
  if ! rollback_to "$PREV_DIR" "$PREV_SHA"; then
    fail "rollback did not become healthy"
    if [ "${SWAP_RESTORED_VERIFIED:-0}" = "1" ] && [ "$(detect_app_sha)" = "$current_sha" ]; then
      # The outgoing (current) version never left, or was confirmed back,
      # healthy: the rollback is aborted and may be closed as such. The
      # previous-release pointer stays valid for a later retry.
      PHASE="idle"
      clear_op
      state_set
      fail "rollback aborted during rename; still running verified $current_sha (previous release preserved for a retry)"
      return 1
    fi
    say "attempting to return to $current_sha"
    local back=""
    [ -f "$TMP_WORK/displaced.txt" ] && back="$(cat "$TMP_WORK/displaced.txt")"
    if [ -z "$back" ]; then
      back="$(ls -1d "$BACKUPS_DIR"/*-displaced-* 2>/dev/null | tail -1)"
    fi
    if [ -n "$back" ] && [ -d "$back" ] && rollback_to "$back" "$current_sha"; then
      fail "returned to $current_sha; the previous version remains preserved for manual inspection"
      PHASE="idle"
      clear_op
      state_set
    else
      stop "return to $current_sha also failed; operation state intentionally left PHASE=swapping with OP_*/OUT_* intact"
      stop "paths: app=$APP_DIR previous=$PREV_DIR displaced=$back"
      stop "inspect: systemctl status $HELPER_UNIT $WEB_UNIT; ls -la $RELEASES_DIR $BACKUPS_DIR"
      stop "recover with the next --status run, or manually move a known-good tree into $APP_DIR and start both units"
    fi
    return 1
  fi
  CURRENT_SHA="$PREV_SHA"
  PREV_SHA=""
  PREV_DIR=""
  PHASE="idle"
  clear_op
  state_set
  if ! protected_unchanged; then
    stop "protected configuration changed during rollback; investigate before any further update"
    return 1
  fi
  pass "rollback complete; now running $CURRENT_SHA (the displaced tree was preserved under $BACKUPS_DIR)"
  return 0
}

main() {
  case "$ACTION" in
    update|rollback|status) ;;
    *) fail "unknown action '${ACTION}' (want update|rollback|status)"; return 1 ;;
  esac
  case "${KEEP_RELEASES}" in
    ''|*[!0-9]*) KEEP_RELEASES=3 ;;
  esac
  mkdir -p "$DEPLOY_DIR" "$RELEASES_DIR" "$BACKUPS_DIR"
  if ! acquire_lock; then
    return 1
  fi
  if ! reconcile_interrupted; then
    return 1
  fi
  case "$ACTION" in
    update) do_update ;;
    rollback) do_rollback ;;
    status) do_status ;;
  esac
}

main
