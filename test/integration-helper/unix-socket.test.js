import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HelperClient } from "../../src/helper-client/helper-client.js";
import { UnixSocketClient } from "../../src/helper-client/unix-socket-client.js";
import { UnixSocketNetworkManagerAdapter } from "../../src/network/unix-socket-network-manager-adapter.js";
import { encodeFrame } from "../../helper/protocol/frame-encoder.js";

const onUnix = process.platform !== "win32";

async function startHelper(t, scenario = "success", extraEnv = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-helper-"));
  const socketPath = path.join(directory, "helper.sock");
  const child = spawn(process.execPath, [new URL("../../helper/service/helper-entry.js", import.meta.url).pathname], {
    env: { ...process.env, MIROLI_HELPER_SOCKET: socketPath, MIROLI_MOCK_SCENARIO: scenario, ...extraEnv },
    stdio: "ignore",
  });
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => { if (child.exitCode !== null) resolve(); else { child.once("exit", resolve); setTimeout(resolve, 1000).unref(); } });
    await rm(directory, { recursive: true, force: true });
  });
  const client = new HelperClient(new UnixSocketClient({ path: socketPath, timeoutMs: 1200 }));
  for (let i = 0; i < 50; i += 1) {
    if (child.exitCode !== null) throw new Error("helper process exited during startup");
    try { await client.getStatus(); return { child, client, socketPath }; } catch { await delay(20); }
  }
  throw new Error("helper socket did not become ready");
}

test("independent helper and client processes exchange sequential and parallel requests", { skip: !onUnix }, async (t) => {
  const { client, socketPath } = await startHelper(t);
  const adapter = new UnixSocketNetworkManagerAdapter(client);
  assert.equal((await adapter.getStatus()).available, true);
  assert.equal((await adapter.scanWifi()).length, 3);
  assert.equal((await adapter.scanWifi()).length, 3);
  const clients = Array.from({ length: 5 }, () => new HelperClient(new UnixSocketClient({ path: socketPath })));
  const results = await Promise.all(clients.map((item) => item.getStatus()));
  assert.equal(results.every((item) => item.available), true);
});

test("helper returns normalized mock errors and never enables rollback by default", { skip: !onUnix }, async (t) => {
  const { client } = await startHelper(t, "scan-error");
  await assert.rejects(client.scanWifi(), { code: "scan_failed" });
  await assert.rejects(client.rollback("123e4567-e89b-42d3-a456-426614174000"), { code: "radio_mutations_disabled" });
});

test("malformed client is closed without affecting a healthy client", { skip: !onUnix }, async (t) => {
  const { client, socketPath } = await startHelper(t);
  await new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => socket.write(encodeFrame(Buffer.from('{"version":1,"requestId":"bad","operation":"get-status","payload":{},"extra":1}'))));
    socket.once("close", resolve);
    socket.once("error", resolve);
  });
  assert.equal((await client.getStatus()).available, true);
});

test("client reports helper_unavailable after helper exits", { skip: !onUnix }, async (t) => {
  const { child, client } = await startHelper(t);
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  await assert.rejects(client.getStatus(), { code: "helper_unavailable" });
});

test("client maps absent socket to helper_unavailable", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-absent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = new UnixSocketClient({ path: path.join(directory, "absent.sock"), connectAttempts: 1 });
  await assert.rejects(client.request("get-status"), { code: "helper_unavailable" });
});
