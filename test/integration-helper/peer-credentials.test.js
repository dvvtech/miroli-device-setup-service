import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const isLinux = process.platform === "linux";
const source = fileURLToPath(new URL("../../experiments/linux-so-peer-cred/peercred-server.c", import.meta.url));

async function connectAndRead(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { response += chunk; });
    socket.once("end", () => resolve(response.trim()));
    socket.once("error", reject);
  });
}

async function waitForSocket(socketPath) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { await stat(socketPath); return; } catch { await delay(10); }
  }
  throw new Error("peer credential socket did not appear");
}

function waitForChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode ?? (child.signalCode ? 128 : null));
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : null)));
  });
}

async function runCase(binary, directory, expectedUid) {
  const socketPath = path.join(directory, `peer-${expectedUid}.sock`);
  const server = spawn(binary, [socketPath, String(expectedUid)], { stdio: "ignore" });
  const serverExit = waitForChildExit(server);
  await waitForSocket(socketPath);
  const response = await connectAndRead(socketPath);
  const exitCode = await serverExit;
  return { response, exitCode, socketPath };
}

async function runAsNobody(socketPath) {
  const script = "const n=require('node:net');let d='';const s=n.createConnection(process.argv[1]);s.setEncoding('utf8');s.on('data',x=>d+=x);s.on('end',()=>process.stdout.write(d));";
  const child = spawn("sudo", ["-n", "-u", "nobody", process.execPath, "-e", script, socketPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (value) => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", (value) => { stderr += value; });
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(exitCode, 0, stderr);
  return stdout.trim();
}

test("Linux SO_PEERCRED returns PID/UID/GID and rejects a different UID", { skip: !isLinux }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "miroli-peercred-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o711);
  const binary = path.join(directory, "peercred-server");
  const compile = spawnSync("cc", ["-Wall", "-Wextra", "-Werror", "-O2", source, "-o", binary], { encoding: "utf8" });
  assert.equal(compile.status, 0, compile.stderr);

  const uid = process.getuid();
  const accepted = await runCase(binary, directory, uid);
  assert.equal(accepted.exitCode, 0);
  assert.match(accepted.response, new RegExp(`^accepted pid=${process.pid} uid=${uid} gid=${process.getgid()}$`, "u"));
  await assert.rejects(stat(accepted.socketPath), { code: "ENOENT" });

  const nobody = spawnSync("id", ["-u", "nobody"], { encoding: "utf8" });
  assert.equal(nobody.status, 0, nobody.stderr);
  const nobodyUid = Number(nobody.stdout.trim());
  assert.ok(Number.isInteger(nobodyUid));
  assert.notEqual(nobodyUid, uid);
  assert.equal(spawnSync("sudo", ["-n", "true"]).status, 0, "Ubuntu CI must permit an unprivileged nobody client");
  const socketPath = path.join(directory, "peer-different-uid.sock");
  const server = spawn(binary, [socketPath, String(uid)], { stdio: "ignore" });
  const serverExit = waitForChildExit(server);
  await waitForSocket(socketPath);
  const rejectedResponse = await runAsNobody(socketPath);
  const rejectedExit = await serverExit;
  assert.equal(rejectedExit, 3);
  assert.match(rejectedResponse, new RegExp(`^rejected pid=\\d+ uid=${nobodyUid} gid=\\d+$`, "u"));
  await assert.rejects(stat(socketPath), { code: "ENOENT" });
});
