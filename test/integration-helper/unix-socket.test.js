import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HelperClient } from "../../src/helper-client/helper-client.js";
import { UnixSocketClient } from "../../src/helper-client/unix-socket-client.js";
import { UnixSocketNetworkManagerAdapter } from "../../src/network/unix-socket-network-manager-adapter.js";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";

const onLinux = process.platform === "linux";

const helperEntry = new URL("../../helper/service/helper-entry.js", import.meta.url).pathname;

function spawnHelper(socketPath, scenario = "success", extraEnv = {}) {
  return spawn(process.execPath, [helperEntry], {
    env: {
      ...process.env,
      MIROLI_HELPER_SOCKET: socketPath,
      MIROLI_MOCK_SCENARIO: scenario,
      MIROLI_HELPER_ALLOWED_UIDS: String(process.getuid()),
      MIROLI_HELPER_ALLOWED_GIDS: String(process.getgid()),
      ...extraEnv,
    },
    stdio: "ignore",
  });
}

function waitForExit(child, timeoutMs = 1500) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await waitForExit(child);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await waitForExit(child);
  }
}

async function waitReady(child, client) {
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error("helper process exited during startup");
    try { await client.getStatus(); return; } catch { await delay(20); }
  }
  throw new Error("helper socket did not become ready");
}

async function startHelper(t, scenario = "success", extraEnv = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-helper-"));
  await chmod(directory, 0o750);
  const socketPath = path.join(directory, "helper.sock");
  const child = spawnHelper(socketPath, scenario, extraEnv);
  t.after(async () => {
    await stopChild(child);
    await rm(directory, { recursive: true, force: true });
  });
  const client = new HelperClient(new UnixSocketClient({ path: socketPath, timeoutMs: 1200 }));
  await waitReady(child, client);
  return { child, client, socketPath, directory };
}

test("independent helper and client processes exchange sequential and parallel requests", { skip: !onLinux }, async (t) => {
  const { client, socketPath } = await startHelper(t);
  assert.equal((await stat(path.dirname(socketPath))).mode & 0o777, 0o750);
  const socketInfo = await stat(socketPath);
  assert.equal(socketInfo.mode & 0o777, 0o660);
  assert.equal(socketInfo.gid, process.getgid());
  const adapter = new UnixSocketNetworkManagerAdapter(client);
  assert.equal((await adapter.getStatus()).available, true);
  assert.equal((await adapter.scanWifi()).length, 3);
  assert.equal((await adapter.scanWifi()).length, 3);
  const clients = Array.from({ length: 5 }, () => new HelperClient(new UnixSocketClient({ path: socketPath })));
  const results = await Promise.all(clients.map((item) => item.getStatus()));
  assert.equal(results.every((item) => item.available), true);
});

test("main Node Unix server rejects a client with a different real UID", { skip: !onLinux }, async (t) => {
  const { socketPath } = await startHelper(t);
  const nobodyUid = Number(spawnSync("id", ["-u", "nobody"], { encoding: "utf8" }).stdout.trim());
  assert.ok(Number.isInteger(nobodyUid));
  assert.notEqual(nobodyUid, process.getuid());
  const primaryGroup = spawnSync("getent", ["group", String(process.getgid())], { encoding: "utf8" });
  assert.equal(primaryGroup.status, 0, primaryGroup.stderr);
  const primaryGroupName = primaryGroup.stdout.split(":", 1)[0];
  const script = "const n=require('node:net');const s=n.createConnection(process.argv[1]);s.on('error',()=>process.exit(0));s.on('close',()=>process.exit(0));s.on('data',()=>process.exit(2));";
  const child = spawn("sudo", ["-n", "setpriv", "--reuid=nobody", `--regid=${primaryGroupName}`, "--clear-groups", process.execPath, "-e", script, socketPath], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (value) => { stderr += value; });
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(exitCode, 0, stderr);
});

test("helper returns normalized mock errors and accepts try-connect over the wire", { skip: !onLinux }, async (t) => {
  const { client } = await startHelper(t, "scan-error");
  await assert.rejects(client.scanWifi(), { code: "scan_failed" });
  // Stage 2C-R1: acceptance carries the reserved connect generation.
  assert.deepEqual(await client.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }), { accepted: true, connectGeneration: 1 });
});

test("helper try-connect propagates connect_busy and releases the mutex", { skip: !onLinux }, async (t) => {
  const { client } = await startHelper(t, "success", { MIROLI_MOCK_CONNECT_DELAY_MS: "120" });
  assert.deepEqual(await client.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }), { accepted: true, connectGeneration: 1 });
  await assert.rejects(
    client.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }),
    { code: "connect_busy" },
  );
  await delay(180);
  assert.deepEqual(await client.tryConnect({ ssid: "Example-Home", password: "synthetic-test-secret", security: "WPA2-PSK" }), { accepted: true, connectGeneration: 2 });
});

test("malformed client is closed without affecting a healthy client", { skip: !onLinux }, async (t) => {
  const { client, socketPath } = await startHelper(t);
  await new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => socket.write(encodeFrame(Buffer.from('{"version":1,"requestId":"bad","operation":"get-status","payload":{},"extra":1}'))));
    socket.once("close", resolve);
    socket.once("error", resolve);
  });
  assert.equal((await client.getStatus()).available, true);
});

test("client reports helper_unavailable after helper exits", { skip: !onLinux }, async (t) => {
  const { child, client } = await startHelper(t);
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  await assert.rejects(client.getStatus(), { code: "helper_unavailable" });
});

test("helper crash during a request closes the request promptly", { skip: !onLinux }, async (t) => {
  const { child, client, socketPath } = await startHelper(t, "success", { MIROLI_MOCK_DELAY_MS: "700" });
  const requestOutcome = client.getStatus().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await delay(40);
  child.kill("SIGKILL");
  await waitForExit(child);
  const outcome = await requestOutcome;
  assert.equal(outcome.error?.code, "helper_unavailable");
  await stat(socketPath); // A SIGKILL leaves a stale filesystem socket for safe startup recovery.
  const restarted = spawnHelper(socketPath);
  t.after(() => stopChild(restarted));
  const restartedClient = new HelperClient(new UnixSocketClient({ path: socketPath }));
  await waitReady(restarted, restartedClient);
  assert.equal((await restartedClient.getStatus()).available, true);
});

test("helper shutdown removes its socket and supports a clean restart", { skip: !onLinux }, async (t) => {
  const { child, client, socketPath } = await startHelper(t);
  assert.equal((await client.getStatus()).available, true);
  await stopChild(child);
  await assert.rejects(stat(socketPath), { code: "ENOENT" });

  const restarted = spawnHelper(socketPath);
  t.after(() => stopChild(restarted));
  const secondClient = new HelperClient(new UnixSocketClient({ path: socketPath }));
  await waitReady(restarted, secondClient);
  assert.equal((await secondClient.getStatus()).available, true);
});

test("client maps absent socket to helper_unavailable", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-absent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = new UnixSocketClient({ path: path.join(directory, "absent.sock"), connectAttempts: 1 });
  await assert.rejects(client.request("get-status", {}, { deviceEpoch: null }), { code: "helper_unavailable" });
});
