// End-to-end tests for scripts/deploy-update.sh + scripts/deploy-update-remote.sh
// against a fake Pi in a temporary directory. SSH/SCP/systemctl/journalctl/
// npm/node/uname/id/df are stubbed through PATH (the stub `ssh` executes the
// remote command locally against the sandbox tree). No real radio, D-Bus or
// device operations happen. Skipped when no usable bash is available.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLIENT_SCRIPT = path.join(REPO_ROOT, "scripts", "deploy-update.sh");

function findBash() {
  const candidates = process.platform === "win32"
    ? ["C:\\Program Files\\Git\\bin\\bash.exe", "bash"]
    : ["bash"];
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ["-c", "true"], { encoding: "utf8" });
      if (r.status === 0) return c;
    } catch { /* try next */ }
  }
  return null;
}
const BASH = findBash();

function bashPath(p) {
  if (process.platform !== "win32") return p;
  return p.replace(/\\/g, "/").replace(/^([a-zA-Z]):/, (m, d) => "/" + d.toLowerCase());
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  return r;
}

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Builds a fake git repo (two commits/tags), a fake Pi tree (current install
// at OLD_SHA, protected config, stub binaries) and returns a runner.
function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "miroli-deploy-test-"));
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "helper", "service"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src", "server"), { recursive: true });
  writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "miroli-device-setup-service", version: "0.1.0" }, null, 2) + "\n");
  writeFile(path.join(repo, "helper", "service", "helper-entry.js"), "// helper V1\n");
  writeFile(path.join(repo, "src", "server", "production-main.js"), "// web V1\n");
  const git = (a) => run("git", ["-C", repo, ...a]);
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "v1"]);
  const OLD_SHA = git(["rev-parse", "HEAD"]).stdout.trim();
  git(["tag", "v1.0.0"]);
  writeFile(path.join(repo, "helper", "service", "helper-entry.js"), "// helper V2\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "v2"]);
  const NEW_SHA = git(["rev-parse", "HEAD"]).stdout.trim();
  git(["tag", "v1.1.0"]);

  const pi = path.join(base, "pi");
  const root = path.join(pi, "opt", "miroli");
  const appDir = path.join(root, "device-setup-service");
  const etcDir = path.join(pi, "etc", "miroli");
  const unitsDir = path.join(pi, "etc", "systemd", "system");
  const nmDir = path.join(pi, "etc", "NetworkManager", "system-connections");
  const sockDir = path.join(pi, "run", "miroli");
  const stateDir = path.join(base, "state");
  const stubBin = path.join(base, "stubbin");
  for (const d of [appDir, etcDir, unitsDir, nmDir, sockDir, stateDir, stubBin]) fs.mkdirSync(d, { recursive: true });

  // Current (old) installed tree on the fake Pi.
  writeFile(path.join(appDir, ".miroli-release"), OLD_SHA + "\n");
  writeFile(path.join(appDir, "package.json"), JSON.stringify({ name: "miroli-device-setup-service", version: "0.1.0" }) + "\n");
  writeFile(path.join(appDir, "helper", "service", "helper-entry.js"), "// helper V1\n");
  writeFile(path.join(appDir, "src", "server", "production-main.js"), "// web V1\n");
  writeFile(path.join(appDir, "build", "Release", "peer_credentials.node"), "fake-addon-v1");
  writeFile(path.join(appDir, "node_modules", "stale.txt"), "stale");

  // Protected configuration (sentinels must never appear in any output).
  writeFile(path.join(etcDir, "helper.env"), "MIROLI_HELPER_ALLOWED_UIDS=999\nMIROLI_HELPER_ALLOWED_GIDS=998\n# SECRET_SENTINEL_HELPER\n");
  writeFile(path.join(etcDir, "web.env"), "MIROLI_HTTP_HOST=192.168.4.1\nMIROLI_HTTP_PORT=80\n# SECRET_SENTINEL_WEB\n");
  writeFile(path.join(etcDir, "setup-ap-uuid"), "11111111-2222-3333-4444-555555555555\n");
  writeFile(path.join(unitsDir, "miroli-helper.service"), "[Service]\nExecStart=/usr/bin/node helper\n");
  writeFile(path.join(unitsDir, "miroli-setup-web.service"), "[Service]\nExecStart=/usr/bin/node web\n");
  writeFile(path.join(nmDir, "miroli-setup-ap.nmconnection"), "[connection]\nid=miroli-setup-ap\n# SECRET_SENTINEL_NM\n");
  writeFile(path.join(pi, "os-release"), 'ID=debian\nVERSION_ID="13"\n');

  const protectedFiles = [
    path.join(etcDir, "helper.env"), path.join(etcDir, "web.env"),
    path.join(etcDir, "setup-ap-uuid"),
    path.join(unitsDir, "miroli-helper.service"), path.join(unitsDir, "miroli-setup-web.service"),
    path.join(nmDir, "miroli-setup-ap.nmconnection"),
  ];
  const protectedHashes = () => protectedFiles.map((f) => sha256(f));

  // --- stub binaries -----------------------------------------------------
  const stub = (name, lines) => writeFile(path.join(stubBin, name), "#!/bin/sh\n" + lines.join("\n") + "\n", 0o755);

  stub("ssh", [
    'echo "ssh $*" >> "$MIROLI_TEST_STATE/ssh.log"',
    "for last; do :; done",
    'exec bash -c "$last"',
  ]);
  stub("scp", [
    'src=""; dest=""; skipnext=""',
    "for a in \"$@\"; do",
    '  [ -n "$skipnext" ] && { skipnext=""; continue; }',
    '  case "$a" in',
    '    -o) skipnext=1 ;;',
    "    *@*:*) dest=\"$a\" ;;",
    '    -*) ;;',
    '    *) [ -z "$src" ] && src="$a" ;;',
    "  esac",
    "done",
    'target=${dest#*:}',
    'mkdir -p "$(dirname "$target")"',
    'cp "$src" "$target" || exit 1',
    'case "$target" in',
    '  *bundle.tar.gz) [ -f "$MIROLI_TEST_STATE/corrupt" ] && printf "X" >> "$target" ;;',
    "esac",
    "exit 0",
  ]);
  stub("systemctl", [
    'S="$MIROLI_TEST_STATE"; verb="$1"; unit="$2"',
    'app_sha=$(head -1 "$MIROLI_APP_DIR/.miroli-release" 2>/dev/null || true)',
    'bad=$(cat "$S/badsha" 2>/dev/null || true)',
    'getv() { cat "$S/$1" 2>/dev/null || echo 0; }',
    'case "$verb" in',
    "  is-active)",
    '    case "$unit" in',
    '      NetworkManager.service) echo active; exit 0 ;;',
    '      miroli-helper.service) [ "$(getv helper.active)" = "1" ] && { echo active; exit 0; }; echo inactive; exit 3 ;;',
    '      miroli-setup-web.service) [ "$(getv web.active)" = "1" ] && { echo active; exit 0; }; echo inactive; exit 3 ;;',
    "    esac ;;",
    "  is-enabled) echo enabled; exit 0 ;;",
    '  show)',
    '    shift; unit="$1"; shift; [ "$1" = "-p" ] && shift; prop="$1"',
    '    case "$prop" in',
    '      MainPID) case "$unit" in *helper*) [ "$(getv helper.active)" = "1" ] && echo "MainPID=4242" || echo "MainPID=0" ;; *) [ "$(getv web.active)" = "1" ] && echo "MainPID=4343" || echo "MainPID=0" ;; esac ;;',
    '      ExecMainStatus) echo "ExecMainStatus=$(cat "$S/web.status" 2>/dev/null || echo 0)" ;;',
    '      Result) echo "Result=$(cat "$S/web.result" 2>/dev/null || echo success)" ;;',
    "    esac; exit 0 ;;",
    "  start)",
    '    case "$unit" in',
    "      miroli-helper.service)",
    '        if [ -n "$bad" ] && [ "$app_sha" = "$bad" ]; then',
    '          echo 0 > "$S/helper.active"',
    '          printf "%s\\n" "helper startup reconciliation failed closed (code=nm_unavailable); connect retry blocked" "could not watch for NetworkManager restarts; will retry at the next reconciliation" > "$S/journal-helper.txt"',
    "        else",
    '          echo 1 > "$S/helper.active"',
    '          printf "%s\\n" "NetworkManager restart watcher registered" "helper startup reconciliation ok" > "$S/journal-helper.txt"',
    '          mkdir -p "$MIROLI_SOCKET_DIR" && : > "$MIROLI_SOCKET_DIR/helper.sock"',
    "        fi ;;",
    "      miroli-setup-web.service)",
    '        if [ -n "$bad" ] && [ "$app_sha" = "$bad" ] && [ "$(getv webfail)" = "1" ]; then',
    '          echo 0 > "$S/web.active"; echo 1 > "$S/web.status"; echo failure > "$S/web.result"',
    '          echo "miroli-setup-web not started: startup_failed" > "$S/journal-web.txt"',
    '        elif [ "$(getv webmode)" = "gated78" ]; then',
    '          echo 0 > "$S/web.active"; echo 78 > "$S/web.status"; echo success > "$S/web.result"',
    '          echo "miroli-setup-web not started: listener_gate_closed" > "$S/journal-web.txt"',
    "        else",
    '          echo 1 > "$S/web.active"; echo 0 > "$S/web.status"; echo success > "$S/web.result"',
    '          echo "miroli-setup-web listening on http://192.168.4.1:80" > "$S/journal-web.txt"',
    "        fi ;;",
    "    esac; exit 0 ;;",
    "  stop)",
    '    case "$unit" in',
    '      miroli-helper.service)',
    '        [ -f "$S/stopfail-helper" ] && { echo "Failed to stop helper" >&2; exit 1; }',
    '        [ -f "$S/stophang-helper" ] && exit 0',
    '        echo 0 > "$S/helper.active" ;;',
    '      miroli-setup-web.service)',
    '        [ -f "$S/stopfail-web" ] && { echo "Failed to stop web" >&2; exit 1; }',
    '        [ -f "$S/stophang-web" ] && exit 0',
    '        echo 0 > "$S/web.active"; echo 0 > "$S/web.status"; echo success > "$S/web.result" ;;',
    "    esac; exit 0 ;;",
    "esac",
    "exit 0",
  ]);
  stub("sudo", [
    'if [ -f "$MIROLI_TEST_STATE/sudodenied" ]; then echo "sudo: a password is required" >&2; exit 1; fi',
    'if [ "$1" = "-n" ]; then',
    '  [ -f "$MIROLI_TEST_STATE/sudopassrequired" ] && exit 1',
    "  shift",
    "fi",
    'exec "$@"',
  ]);
  stub("mv", [
    'S="$MIROLI_TEST_STATE"; src="$1"; dest="$2"; app="$MIROLI_APP_DIR"',
    'mode=$(cat "$S/mvfail-mode" 2>/dev/null || true)',
    'tbase=$(cat "$S/mvfail-target" 2>/dev/null || true)',
    'bbase=$(cat "$S/mvfail-back" 2>/dev/null || true)',
    'base=$(basename "$src"); shouldfail=0',
    'if [ "$dest" = "$app" ] && [ -n "$tbase" ] && [ "$base" = "$tbase" ]; then shouldfail=1; fi',
    'if [ "$mode" = "both" ] && [ "$dest" = "$app" ]; then',
    '  case "$base" in *displaced*) shouldfail=1 ;; esac',
    '  if [ -n "$bbase" ] && [ "$base" = "$bbase" ]; then shouldfail=1; fi',
    "fi",
    'if [ "$shouldfail" = "1" ]; then echo "mv: simulated rename failure ($src -> $dest)" >&2; exit 1; fi',
    'for p in /usr/bin/mv /bin/mv; do [ -x "$p" ] && exec "$p" "$@" ; done',
    'exec /usr/bin/mv "$@"',
  ]);
  stub("journalctl", [
    'for a in "$@"; do case "$a" in *helper*) cat "$MIROLI_TEST_STATE/journal-helper.txt" 2>/dev/null; exit 0 ;; *web*) cat "$MIROLI_TEST_STATE/journal-web.txt" 2>/dev/null; exit 0 ;; esac; done',
    "exit 0",
  ]);
  stub("npm", [
    'if [ -f "$MIROLI_TEST_STATE/npmfail" ]; then echo "npm ci boom" >&2; exit 9; fi',
    'mkdir -p node_modules build/Release',
    ': > node_modules/.keep',
    '[ -f "$MIROLI_TEST_STATE/noaddon" ] || : > build/Release/peer_credentials.node',
    "exit 0",
  ]);
  stub("node", [
    'case "$1" in -v|--version) echo v22.14.0; exit 0 ;; esac',
    'case "$*" in *peer_credentials*) if [ -f "$MIROLI_TEST_STATE/addonfail" ]; then exit 3; fi; echo "addon ok"; exit 0 ;; esac',
    'exec "$MIROLI_REAL_NODE" "$@"',
  ]);
  stub("uname", ['echo aarch64']);
  stub("id", [
    'case "$*" in',
    '  "-n -g miroli-web") echo miroli-helper ;;',
    '  *miroli-web*) echo "uid=999(miroli-web) gid=998(miroli-helper) groups=998(miroli-helper)" ;;',
    "esac",
    "exit 0",
  ]);
  stub("getent", ['echo "miroli-helper:x:998:"', "exit 0"]);
  stub("df", [
    'if [ -f "$MIROLI_TEST_STATE/lowspace" ]; then',
    '  printf "%s\\n" "Filesystem 1K-blocks Used Available Use% Mounted on" "/dev/root 100000 99000 1024 99% /"',
    "  exit 0",
    "fi",
    'for p in /usr/bin/df /bin/df; do [ -x "$p" ] && exec "$p" "$@" ; done',
    'exec /usr/bin/df "$@"',
  ]);
  for (const tool of ["python3", "make", "g++"]) stub(tool, ["exit 0"]);

  // Initial service state: helper active; Web in the gated-78 outcome.
  writeFile(path.join(stateDir, "helper.active"), "1");
  writeFile(path.join(stateDir, "web.active"), "0");
  writeFile(path.join(stateDir, "web.status"), "78");
  writeFile(path.join(stateDir, "web.result"), "success");
  writeFile(path.join(stateDir, "webmode"), "gated78");
  writeFile(path.join(sockDir, "helper.sock"), "");
  writeFile(path.join(stateDir, "journal-helper.txt"), "NetworkManager restart watcher registered\n");
  writeFile(path.join(stateDir, "journal-web.txt"), "miroli-setup-web not started: listener_gate_closed\n");

  const env = {
    ...process.env,
    MIROLI_ROOT: bashPath(root),
    MIROLI_APP_DIR: bashPath(appDir),
    MIROLI_ETC: bashPath(etcDir),
    MIROLI_UNITS_DIR: bashPath(unitsDir),
    MIROLI_NM_DIR: bashPath(nmDir),
    MIROLI_SOCKET_DIR: bashPath(sockDir),
    MIROLI_SOCKET_PATH: bashPath(path.join(sockDir, "helper.sock")),
    MIROLI_OS_RELEASE: bashPath(path.join(pi, "os-release")),
    MIROLI_NODE_BIN: bashPath(path.join(stubBin, "node")),
    MIROLI_REAL_NODE: bashPath(process.execPath),
    MIROLI_TEST_STATE: bashPath(stateDir),
    MIROLI_DEPLOY_SANDBOX: "1",
    MIROLI_POST_START_SETTLE: "0",
    MIROLI_HELPER_TIMEOUT: "10",
    MIROLI_STOP_TIMEOUT: "3",
    MIROLI_INCOMING_BASE: bashPath(path.join(base, "tmp", "miroli-deploy")),
  };

  function runClient(args, extraEnv = {}) {
    const cmd = 'export PATH="$1:$PATH"; shift; exec bash "$@"';
    const r = spawnSync(BASH, ["-c", cmd, "-", bashPath(stubBin), bashPath(CLIENT_SCRIPT), "--repo", bashPath(repo), ...args],
      { encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 180000 });
    return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
  }

  // Builds a minimal but structurally valid app tree with a version marker.
  function makeTree(dir, sha, ver = "V1") {
    writeFile(path.join(dir, ".miroli-release"), sha + "\n");
    writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "miroli-device-setup-service", version: "0.1.0" }) + "\n");
    writeFile(path.join(dir, "helper", "service", "helper-entry.js"), `// helper ${ver}\n`);
    writeFile(path.join(dir, "src", "server", "production-main.js"), `// web ${ver}\n`);
    writeFile(path.join(dir, "build", "Release", "peer_credentials.node"), "fake-addon");
  }

  // Writes the device state of an interrupted update operation and returns
  // the important paths, for crash-recovery fixtures.
  function crashFixture({ appSha, prevSha, prevIntact = true, services = {} }) {
    const prevDir = path.join(root, "releases", prevSha);
    makeTree(prevDir, prevSha, "V1");
    if (!prevIntact) fs.rmSync(path.join(prevDir, "helper", "service", "helper-entry.js"));
    if (appSha) makeTree(appDir, appSha, appSha === prevSha ? "V1" : "V2");
    fs.writeFileSync(path.join(stateDir, "helper.active"), String(services.helper ?? 0));
    fs.writeFileSync(path.join(stateDir, "web.active"), String(services.web ?? 0));
    if (services.webMode) {
      fs.writeFileSync(path.join(stateDir, "webmode"), services.webMode);
      fs.writeFileSync(path.join(stateDir, "web.status"), services.webMode === "gated78" ? "78" : "0");
    }
    writeFile(path.join(root, ".deploy", "state"), [
      `CURRENT_SHA=${prevSha}`,
      `PREV_SHA=${prevSha}`,
      `PREV_DIR=${bashPath(prevDir)}`,
      "PHASE=swapping",
      "OP_KIND=update",
      `OP_SHA=${appSha && appSha !== prevSha ? appSha : NEW_SHA}`,
      `OP_DIR=${bashPath(path.join(root, "releases", NEW_SHA))}`,
      `OUT_SHA=${prevSha}`,
      `OUT_ASIDE=${bashPath(prevDir)}`,
      `BASE_WEB_MODE=${services.webMode ?? "gated78"}`,
      "",
    ].join("\n"));
    return { prevDir };
  }

  const treeSha = (dir) => {
    const f = path.join(dir, ".miroli-release");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : "";
  };
  const readState = () => {
    const f = path.join(root, ".deploy", "state");
    const m = {};
    if (fs.existsSync(f)) for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      const i = line.indexOf("="); if (i > 0) m[line.slice(0, i)] = line.slice(i + 1);
    }
    return m;
  };

  return { base, repo, root, appDir, etcDir, unitsDir, nmDir, stateDir, stubBin, OLD_SHA, NEW_SHA, runClient, treeSha, readState, protectedHashes, git, makeTree, crashFixture };
}

const skip = !BASH;
const opts = { skip: skip ? "no usable bash found" : false, timeout: 240000 };

test("normal update: deploys pinned tag, preserves previous release and protected config", opts, () => {
  const s = makeSandbox();
  const before = s.protectedHashes();
  const r = s.runClient(["--host", "192.168.0.189", "--ref", "v1.1.0"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PASS: update to/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
  assert.match(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), /V2/u);
  // Previous version retained, state points at it.
  const st = s.readState();
  assert.equal(st.CURRENT_SHA, s.NEW_SHA);
  assert.equal(st.PREV_SHA, s.OLD_SHA);
  assert.ok(fs.existsSync(path.join(s.root, "releases", s.OLD_SHA)), "previous release retained");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  // Protected files byte-identical and no secret sentinels leaked to output.
  assert.deepEqual(s.protectedHashes(), before);
  assert.ok(!r.out.includes("SECRET_SENTINEL"), "secret sentinel leaked into output");
});

test("normal update with an active (gates-open) Web stays active", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "webmode"), "active");
  fs.writeFileSync(path.join(s.stateDir, "web.active"), "1");
  fs.writeFileSync(path.join(s.stateDir, "web.status"), "0");
  const r = s.runClient(["--host", "192.168.0.189", "--ref", s.NEW_SHA]);
  assert.equal(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
});

test("re-running the same update is an idempotent PASS", opts, () => {
  const s = makeSandbox();
  assert.equal(s.runClient(["--host", "h", "--ref", "v1.1.0"]).status, 0);
  const r2 = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.equal(r2.status, 0, r2.out);
  assert.match(r2.out, /already on/u);
});

test("dirty working tree is refused before any SSH", opts, () => {
  const s = makeSandbox();
  fs.appendFileSync(path.join(s.repo, "package.json"), "\n// dirty\n");
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /not clean/u);
  assert.ok(!fs.existsSync(path.join(s.stateDir, "ssh.log")), "SSH must not be called");
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("unknown ref / branch name is refused locally", opts, () => {
  const s = makeSandbox();
  const r = s.runClient(["--host", "h", "--ref", "main"]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /not an existing tag/u);
  assert.ok(!fs.existsSync(path.join(s.stateDir, "ssh.log")));
});

test("damaged bundle is rejected by checksum; running version untouched", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "corrupt"), "1"); // stub scp appends a byte
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /checksum mismatch/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  assert.ok(!fs.existsSync(path.join(s.root, "releases", s.NEW_SHA)));
});

test("insufficient disk space stops the update", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "lowspace"), "1");
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /not enough free disk space/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("parallel update is refused via the device lock", async (t) => {
  const s = makeSandbox();
  const pidFile = path.join(s.stateDir, "lock-pid.txt");
  const sleeper = spawn(BASH, ["-c", `echo $$ > "${bashPath(pidFile)}"; exec sleep 120`]);
  t.after(() => { try { sleeper.kill("SIGKILL"); } catch { /* ignore */ } });
  for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await new Promise((res) => setTimeout(res, 100));
  assert.ok(fs.existsSync(pidFile), "sleeper did not start");
  const lockDir = path.join(s.root, ".deploy", "lock");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "pid"), fs.readFileSync(pidFile, "utf8"));
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /another update\/rollback is running/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("npm ci failure leaves the running version untouched", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "npmfail"), "1");
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /npm ci failed/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  assert.ok(!fs.existsSync(path.join(s.root, "releases", s.NEW_SHA)));
});

test("native build failure (addon missing) leaves the running version untouched", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "noaddon"), "1");
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /native addon.*not produced/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("helper fails to start after the switch -> automatic rollback", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "badsha"), s.NEW_SHA);
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /rolling back automatically/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA, "previous version restored");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  const backups = fs.readdirSync(path.join(s.root, "backups"));
  assert.ok(backups.some((b) => b.includes("displaced")), `failed tree preserved: ${backups}`);
});

test("Web fails to start after the switch -> automatic rollback", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "badsha"), s.NEW_SHA);
  fs.writeFileSync(path.join(s.stateDir, "webfail"), "1");
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /Web outcome changed|did not become healthy|rolling back/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("manual rollback after a successful update", opts, () => {
  const s = makeSandbox();
  assert.equal(s.runClient(["--host", "h", "--ref", "v1.1.0"]).status, 0);
  const r = s.runClient(["--host", "h", "--rollback"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.match(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), /V1/u);
});

test("rollback refuses a damaged previous release and keeps the current one", opts, () => {
  const s = makeSandbox();
  assert.equal(s.runClient(["--host", "h", "--ref", "v1.1.0"]).status, 0);
  const st = s.readState();
  const prevDirWin = process.platform === "win32"
    ? st.PREV_DIR.replace(/^\/([a-z])\//, (m, d) => d.toUpperCase() + ":/").replace(/\//g, "\\")
    : st.PREV_DIR;
  fs.rmSync(path.join(prevDirWin, "helper", "service", "helper-entry.js"));
  const r = s.runClient(["--host", "h", "--rollback"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /damaged|integrity/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA, "current version left running");
});

test("rollback with no previous version fails cleanly", opts, () => {
  const s = makeSandbox();
  const r = s.runClient(["--host", "h", "--rollback"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /no previous version/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
});

test("interrupted switch is recovered by --status, then update succeeds", opts, () => {
  const s = makeSandbox();
  // Simulate: crash between the two renames. App path missing, previous tree
  // preserved in releases/, stale lock from a dead pid, state PHASE=swapping.
  const prevDir = path.join(s.root, "releases", s.OLD_SHA);
  fs.mkdirSync(path.join(prevDir, "helper", "service"), { recursive: true });
  fs.mkdirSync(path.join(prevDir, "src", "server"), { recursive: true });
  fs.mkdirSync(path.join(prevDir, "build", "Release"), { recursive: true });
  writeFile(path.join(prevDir, ".miroli-release"), s.OLD_SHA + "\n");
  writeFile(path.join(prevDir, "package.json"), "{}\n");
  writeFile(path.join(prevDir, "helper", "service", "helper-entry.js"), "// helper V1\n");
  writeFile(path.join(prevDir, "src", "server", "production-main.js"), "// web V1\n");
  writeFile(path.join(prevDir, "build", "Release", "peer_credentials.node"), "fake");
  fs.rmSync(s.appDir, { recursive: true, force: true });
  const deployDir = path.join(s.root, ".deploy");
  fs.mkdirSync(path.join(deployDir, "lock"), { recursive: true });
  const dead = run(BASH, ["-c", "echo $$"]).stdout.trim();
  fs.writeFileSync(path.join(deployDir, "lock", "pid"), dead + "\n");
  writeFile(path.join(deployDir, "state"),
    `CURRENT_SHA=${s.OLD_SHA}\nPREV_SHA=${s.OLD_SHA}\nPREV_DIR=${bashPath(prevDir)}\nPHASE=swapping\n`);
  fs.writeFileSync(path.join(s.stateDir, "helper.active"), "0");

  const st = s.runClient(["--host", "h", "--status"]);
  assert.equal(st.status, 0, st.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA, "previous version restored by status reconcile");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");

  const up = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.equal(up.status, 0, up.out);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
});

test("status on a healthy install reports versions and services", opts, () => {
  const s = makeSandbox();
  const r = s.runClient(["--host", "h", "--status"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`current_sha=${s.OLD_SHA}`, "u"));
  assert.match(r.out, /helper=active/u);
  assert.ok(!r.out.includes("SECRET_SENTINEL"));
});

// --- v1.1: SSH user dvv + sudo ------------------------------------------------

test("update as SSH user dvv runs the remote agent via passwordless sudo", opts, () => {
  const s = makeSandbox();
  const r = s.runClient(["--host", "192.168.0.189", "--user", "dvv", "--ref", "v1.1.0"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /passwordless sudo verified for dvv/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
  // Incoming files went to the user-writable temp area, not /opt/miroli.
  assert.ok(!r.out.includes(".deploy/incoming"), "incoming dir must not be under /opt/miroli");
});

test("sudo requiring a password falls back to the interactive tty path", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "sudopassrequired"), "1"); // sudo -n fails
  const r = s.runClient(["--host", "h", "--user", "dvv", "--ref", "v1.1.0"], { MIROLI_SUDO_INTERACTIVE: "1" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /interactive sudo/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
});

test("sudo denied: update fails without changing the device", opts, () => {
  const s = makeSandbox();
  fs.writeFileSync(path.join(s.stateDir, "sudodenied"), "1");
  const before = s.protectedHashes();
  const r = s.runClient(["--host", "h", "--user", "dvv", "--ref", "v1.1.0"], { MIROLI_SUDO_INTERACTIVE: "1" });
  assert.notEqual(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.deepEqual(s.protectedHashes(), before);
  assert.ok(!fs.existsSync(path.join(s.root, "releases", s.NEW_SHA)), "no release may be built without root");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
});

// --- v1.1: checked stop before rename ------------------------------------------

for (const [name, marker] of [["Web", "stopfail-web"], ["Helper", "stopfail-helper"], ["Web hangs active", "stophang-web"], ["Helper hangs active", "stophang-helper"]]) {
  test(`systemctl stop failure (${name}) forbids the rename; active tree untouched`, opts, () => {
    const s = makeSandbox();
    fs.writeFileSync(path.join(s.stateDir, marker), "1");
    if (marker === "stophang-web") {
      // A hanging stop is only observable when Web is really active
      // (gates-off Web is already inactive, so there is nothing to hang).
      fs.writeFileSync(path.join(s.stateDir, "webmode"), "active");
      fs.writeFileSync(path.join(s.stateDir, "web.active"), "1");
      fs.writeFileSync(path.join(s.stateDir, "web.status"), "0");
    }
    const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /rename NOT performed|refusing to switch/u);
    assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
    assert.match(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), /V1/u);
    assert.ok(!fs.existsSync(path.join(s.root, "releases", s.OLD_SHA)), "outgoing tree must not have been moved aside");
  });
}

// --- v1.1: crash recovery ---------------------------------------------------------

test("crash after second rename (before Helper start): unverified new version is replaced by the verified previous", opts, () => {
  const s = makeSandbox();
  s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, services: { helper: 0, web: 0, webMode: "gated78" } });
  const r = s.runClient(["--host", "h", "--status"]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /unfinished operation.*crash recovery|restoring the verified previous/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.match(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), /V1/u);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1", "restored version is healthy/running");
  const backups = fs.readdirSync(path.join(s.root, "backups"));
  assert.ok(backups.some((b) => b.includes("unverified")), `unverified tree preserved: ${backups}`);
  assert.equal(s.readState().PHASE, "idle");
  assert.equal(s.readState().CURRENT_SHA, s.OLD_SHA);
});

test("crash after Helper start (before Web): recovery still restores the verified previous version", opts, () => {
  const s = makeSandbox();
  s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, services: { helper: 1, web: 0, webMode: "gated78" } });
  const r = s.runClient(["--host", "h", "--status"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
});

test("crash after Web start (both running, success not recorded): recovery restores the verified previous version", opts, () => {
  const s = makeSandbox();
  s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, services: { helper: 1, web: 1, webMode: "active" } });
  fs.writeFileSync(path.join(s.stateDir, "web.status"), "0");
  const r = s.runClient(["--host", "h", "--status"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "web.active"), "utf8").trim(), "1", "Web outcome (active) preserved for the restored version");
});

test("crash recovery with a damaged previous tree: STOP, both trees preserved", opts, () => {
  const s = makeSandbox();
  const { prevDir } = s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, prevIntact: false, services: { helper: 0, web: 0 } });
  const r = s.runClient(["--host", "h", "--status"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /STOP: automatic recovery is not safe/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA, "unverified tree left in place, not deleted/moved");
  assert.ok(fs.existsSync(prevDir), "damaged previous tree left untouched");
});

test("crash recovery with a missing previous tree: STOP, unverified tree preserved", opts, () => {
  const s = makeSandbox();
  const { prevDir } = s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, services: { helper: 0, web: 0 } });
  fs.rmSync(prevDir, { recursive: true, force: true });
  const r = s.runClient(["--host", "h", "--status"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /STOP: automatic recovery is not safe/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
});

test("crash recovery with an unknown active SHA: STOP, nothing touched", opts, () => {
  const s = makeSandbox();
  s.crashFixture({ appSha: s.NEW_SHA, prevSha: s.OLD_SHA, services: { helper: 1, web: 0 } });
  fs.writeFileSync(path.join(s.appDir, ".miroli-release"), "not-a-sha\n");
  const entryBefore = fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8");
  const r = s.runClient(["--host", "h", "--status"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /matches neither the recorded outgoing/u);
  assert.equal(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), entryBefore);
});

// --- v1.1 fix: rename failure must not lose the recovery state -------------------

function setMvFail(s, mode, targetBasename, backBasename) {
  fs.writeFileSync(path.join(s.stateDir, "mvfail-mode"), mode);
  fs.writeFileSync(path.join(s.stateDir, "mvfail-target"), targetBasename);
  if (backBasename) fs.writeFileSync(path.join(s.stateDir, "mvfail-back"), backBasename);
}
function clearMvFail(s) {
  for (const f of ["mvfail-mode", "mvfail-target", "mvfail-back"]) {
    fs.rmSync(path.join(s.stateDir, f), { force: true });
  }
}

test("second rename fails, reverse rename succeeds: old version restored+verified, operation closed", opts, () => {
  const s = makeSandbox();
  setMvFail(s, "target", s.NEW_SHA);
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /confirmed restored and healthy/u);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.match(fs.readFileSync(path.join(s.appDir, "helper", "service", "helper-entry.js"), "utf8"), /V1/u);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1", "services verified running on the restored version");
  const st = s.readState();
  assert.equal(st.PHASE, "idle");
  assert.equal(st.CURRENT_SHA, s.OLD_SHA);
  assert.equal(st.OP_SHA, "");
});

test("both renames fail on update: APP_DIR missing, both trees preserved, state stays swapping; next --status recovers", opts, () => {
  const s = makeSandbox();
  setMvFail(s, "both", s.NEW_SHA, s.OLD_SHA);
  const r = s.runClient(["--host", "h", "--ref", "v1.1.0"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /reverse rename also FAILED/u);
  assert.ok(!fs.existsSync(s.appDir), "APP_DIR missing after double rename failure");
  assert.ok(fs.existsSync(path.join(s.root, "releases", s.OLD_SHA)), "outgoing tree preserved");
  assert.ok(fs.existsSync(path.join(s.root, "releases", s.NEW_SHA)), "target tree preserved");
  let st = s.readState();
  assert.equal(st.PHASE, "swapping");
  assert.equal(st.OP_SHA, s.NEW_SHA);
  assert.equal(st.OUT_SHA, s.OLD_SHA);

  // Fault persists: --status must STOP without moving anything.
  const stuck = s.runClient(["--host", "h", "--status"]);
  assert.notEqual(stuck.status, 0, stuck.out);
  assert.match(stuck.out, /STOP: automatic recovery is not safe/u);
  assert.ok(!fs.existsSync(s.appDir), "no rename performed while the fault persists");
  assert.ok(fs.existsSync(path.join(s.root, "releases", s.OLD_SHA)));
  assert.equal(s.readState().PHASE, "swapping");

  // Fault cleared: --status recovers from the recorded operation.
  clearMvFail(s);
  const fixed = s.runClient(["--host", "h", "--status"]);
  assert.equal(fixed.status, 0, fixed.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  st = s.readState();
  assert.equal(st.PHASE, "idle");
  assert.equal(st.CURRENT_SHA, s.OLD_SHA);
});

test("second rename fails on rollback, reverse rename succeeds: current version confirmed, rollback aborted cleanly", opts, () => {
  const s = makeSandbox();
  assert.equal(s.runClient(["--host", "h", "--ref", "v1.1.0"]).status, 0);
  setMvFail(s, "target", s.OLD_SHA);
  const r = s.runClient(["--host", "h", "--rollback"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /rollback aborted during rename; still running verified/u);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA);
  const st = s.readState();
  assert.equal(st.PHASE, "idle");
  assert.equal(st.CURRENT_SHA, s.NEW_SHA);
  assert.equal(st.PREV_SHA, s.OLD_SHA, "previous pointer kept for a retry");
});

test("both renames fail on rollback: state stays swapping, trees preserved; cleared fault lets --status recover the pre-rollback version", opts, () => {
  const s = makeSandbox();
  assert.equal(s.runClient(["--host", "h", "--ref", "v1.1.0"]).status, 0);
  setMvFail(s, "both", s.OLD_SHA);
  const r = s.runClient(["--host", "h", "--rollback"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /reverse rename also FAILED|operation state intentionally left/u);
  assert.ok(!fs.existsSync(s.appDir), "APP_DIR missing after double rename failure");
  assert.ok(fs.existsSync(path.join(s.root, "releases", s.OLD_SHA)), "rollback target tree preserved");
  const displaced = fs.readdirSync(path.join(s.root, "backups")).filter((b) => b.includes("displaced"));
  assert.ok(displaced.length >= 1, `outgoing tree preserved in backups: ${displaced}`);
  const st = s.readState();
  assert.equal(st.PHASE, "swapping", `state must stay swapping, got ${JSON.stringify(st)}`);

  clearMvFail(s);
  const fixed = s.runClient(["--host", "h", "--status"]);
  assert.equal(fixed.status, 0, fixed.out);
  assert.equal(s.treeSha(s.appDir), s.NEW_SHA, "recovery returns to the pre-rollback (verified) version");
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1");
  assert.equal(s.readState().PHASE, "idle");
  assert.equal(s.readState().CURRENT_SHA, s.NEW_SHA);
});

test("crash before any rename (old version in place, services stopped): services are verified, operation closed as aborted", opts, () => {
  const s = makeSandbox();
  s.crashFixture({ appSha: s.OLD_SHA, prevSha: s.OLD_SHA, services: { helper: 0, web: 0, webMode: "gated78" } });
  // OP_SHA points at NEW (target never installed); the fixture's state has
  // OUT_SHA == app sha, which is the pre-rename crash case.
  const r = s.runClient(["--host", "h", "--status"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(s.treeSha(s.appDir), s.OLD_SHA);
  assert.equal(fs.readFileSync(path.join(s.stateDir, "helper.active"), "utf8").trim(), "1", "services brought back healthy");
  assert.equal(s.readState().PHASE, "idle");
});
