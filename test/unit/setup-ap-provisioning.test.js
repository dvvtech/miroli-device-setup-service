import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, chmod, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  buildSetupApSettings, generateSetupApCredentials, provisionSetupAp,
  SetupApProvisioningError,
} from "../../helper/provisioning/setup-ap-provisioning.js";
import { readApUuidAnchor, findSetupApProfile } from "../../helper/network/setup-ap.js";
import { wrapDbusSettings } from "../../helper/network/nm-dbus-client.js";
import { FLAG_TO_DISK } from "../../helper/network/try-connect.js";

const require = createRequire(import.meta.url);
const AP_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FOREIGN_UUID = "22222222-2222-4222-8222-222222222222";
const SSID = "Miroli-Setup-AB12";
const PSK = "test-only-psk-16ch";
const BASE = { channel: 6, ssid: SSID, psk: PSK };

class FakeProvisionClient {
  constructor({ failAdd = false, failDelete = false, tamperReadback = false } = {}) {
    this.failAdd = failAdd;
    this.failDelete = failDelete;
    this.tamperReadback = tamperReadback;
    this.addCalls = [];
    this.deleteCalls = [];
    this.activateCalls = 0;
    this.nextPath = 100;
    this.profiles = new Map();
  }
  async listProfilePaths() { return [...this.profiles.keys()]; }
  async getProfileSettings(p) {
    const s = this.profiles.get(p);
    if (!s) throw new Error("unknown profile");
    // Simulate NM redacting secrets on readback (as NmDbusClient does by default).
    const clone = structuredClone(s);
    if (clone["802-11-wireless-security"]) clone["802-11-wireless-security"].psk = "<redacted>";
    if (this.tamperReadback && s.connection.id === "miroli-setup-ap") {
      clone["802-11-wireless"].mode = "infrastructure";
    }
    return clone;
  }
  async addConnection2(settings, flags) {
    if (this.failAdd) throw new Error("simulated AddConnection2 failure");
    const p = `/Settings/${this.nextPath++}`;
    this.addCalls.push({ path: p, flags, settings });
    this.profiles.set(p, settings);
    return { path: p, result: {} };
  }
  async deleteConnection(p) {
    this.deleteCalls.push(p);
    if (this.failDelete) throw new Error("simulated Delete failure");
    this.profiles.delete(p);
  }
  async activateConnection() { this.activateCalls += 1; throw new Error("provisioning must never activate"); }
}

async function anchorOpts(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ap-provision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    anchorPath: path.join(dir, "miroli", "setup-ap-uuid"),
    uid: process.platform === "win32" ? 0 : process.getuid(),
    gid: process.platform === "win32" ? 0 : process.getgid(),
  };
}

function foreignApProfile(uuid) {
  return {
    connection: { id: "miroli-setup-ap", uuid, type: "802-11-wireless", autoconnect: false, "interface-name": "wlan0" },
    "802-11-wireless": { ssid: Buffer.from(SSID), mode: "ap", band: "bg", channel: 1 },
    "802-11-wireless-security": { "key-mgmt": "wpa-psk", psk: "<redacted>" },
    ipv4: { method: "shared", addresses: [{ address: "192.168.4.1", prefix: 24 }] },
    ipv6: { method: "ignore" },
  };
}

// --- pure builder / generators -------------------------------------------------

test("buildSetupApSettings follows the MIGRATION_PLAN 2.3 table exactly", () => {
  const s = buildSetupApSettings({ uuid: AP_UUID.toUpperCase(), ssid: SSID, psk: PSK, channel: 11 });
  assert.deepEqual(s.connection, {
    id: "miroli-setup-ap", uuid: AP_UUID, type: "802-11-wireless",
    autoconnect: false, "interface-name": "wlan0",
  });
  assert.equal(Buffer.from(s["802-11-wireless"].ssid).toString(), SSID);
  assert.equal(s["802-11-wireless"].mode, "ap");
  assert.equal(s["802-11-wireless"].band, "bg");
  assert.equal(s["802-11-wireless"].channel, 11);
  assert.deepEqual(s["802-11-wireless-security"], { "key-mgmt": "wpa-psk", psk: PSK });
  assert.deepEqual(s.ipv4, { method: "shared", addresses: [{ address: "192.168.4.1", prefix: 24 }] });
  assert.deepEqual(s.ipv6, { method: "ignore" });
});

test("builder refuses invented/invalid parameters (channel, SSID, PSK, UUID)", () => {
  const bad = (over) => () => buildSetupApSettings({ uuid: AP_UUID, ssid: SSID, psk: PSK, channel: 6, ...over });
  assert.throws(bad({ channel: 3 }), (e) => e instanceof SetupApProvisioningError && e.stage === "validate");
  assert.throws(bad({ channel: undefined }), (e) => e.stage === "validate");
  assert.throws(bad({ ssid: "Miroli-Setup-TEST" }), (e) => e.stage === "validate");
  assert.throws(bad({ psk: "short" }), (e) => e.stage === "validate");
  assert.throws(bad({ uuid: "not-a-uuid" }), (e) => e.stage === "validate");
});

test("generated credentials follow the README recipes (deterministic bytes)", () => {
  // 0xAB 0x12 -> suffix AB12; 12 zero bytes -> 16-char Base64URL PSK.
  const fixed = (n) => (n === 2 ? Buffer.from([0xab, 0x12]) : Buffer.alloc(12));
  const c = generateSetupApCredentials(fixed);
  assert.equal(c.ssid, "Miroli-Setup-AB12");
  assert.equal(c.psk.length, 16);
  assert.match(c.psk, /^[A-Za-z0-9_-]{16}$/u);
});

test("wrapDbusSettings wraps ipv4.addresses as aa{sv} for AddConnection2", () => {
  const { Variant } = require("dbus-next");
  const wrapped = wrapDbusSettings(
    buildSetupApSettings({ uuid: AP_UUID, ssid: SSID, psk: PSK, channel: 1 }), Variant);
  const addresses = wrapped.ipv4.addresses;
  assert.equal(addresses.signature, "aa{sv}");
  assert.equal(addresses.value[0].address.signature, "s");
  assert.equal(addresses.value[0].address.value, "192.168.4.1");
  assert.equal(addresses.value[0].prefix.signature, "u");
  assert.equal(addresses.value[0].prefix.value, 24);
  assert.equal(wrapped["802-11-wireless"].channel.signature, "u");
  assert.equal(wrapped["802-11-wireless"].channel.value, 1);
});

// --- provisionSetupAp -----------------------------------------------------------

test("provision: creates TO_DISK profile first, then 0600 anchor; never activates", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  const result = await provisionSetupAp({
    client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID,
  });
  assert.equal(result.outcome, "created");
  assert.equal(result.uuid, AP_UUID);
  assert.equal(result.ssid, SSID);
  assert.equal(client.activateCalls, 0);
  assert.equal(client.addCalls.length, 1);
  assert.equal(client.addCalls[0].flags, FLAG_TO_DISK);
  assert.equal(client.addCalls[0].settings.connection.uuid, AP_UUID);

  assert.equal(await readFile(anchorPath, "utf8"), `${AP_UUID}\n`);
  const st = await stat(anchorPath);
  assert.ok(st.isFile());
  if (process.platform !== "win32") {
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.uid, uid);
    assert.equal(st.gid, gid);
  }
  // The runtime helper's own readers accept what provisioning produced.
  if (process.platform !== "win32") await chmod(anchorPath, 0o600);
  assert.equal(await readApUuidAnchor({ anchorPath }), AP_UUID);
  assert.deepEqual(await findSetupApProfile(client, AP_UUID), { path: result.path, uuid: AP_UUID });
  assert.equal(result.psk, undefined);
});

test("provision: rerun is idempotent — already-provisioned, no duplicate profile, anchor untouched", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  const first = await provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID });
  const anchorBefore = await readFile(anchorPath, "utf8");
  const second = await provisionSetupAp({
    client, anchorPath, ...BASE, uid, gid, uuidFactory: () => FOREIGN_UUID,
  });
  assert.equal(second.outcome, "already-provisioned");
  assert.equal(second.uuid, AP_UUID);
  assert.equal(second.path, first.path);
  assert.equal(client.addCalls.length, 1, "no duplicate profile created");
  assert.equal(client.deleteCalls.length, 0);
  assert.equal(await readFile(anchorPath, "utf8"), anchorBefore);
});

test("provision: foreign miroli-setup-ap profile without anchor is refused untouched", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  client.profiles.set("/Settings/9", foreignApProfile(FOREIGN_UUID));
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e instanceof SetupApProvisioningError && e.stage === "scan-existing",
  );
  assert.equal(client.addCalls.length, 0);
  assert.equal(client.deleteCalls.length, 0, "unknown profile must not be deleted/overwritten");
  assert.ok(client.profiles.has("/Settings/9"));
  assert.equal(existsSync(anchorPath), false, "unknown profile UUID must not become the anchor");
});

test("provision: anchor without a matching profile is refused; anchor not overwritten", async (t) => {
  const { anchorPath, uid, gid, dir } = await anchorOpts(t);
  const sub = path.join(dir, "miroli");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(sub, { recursive: true });
  await writeFile(anchorPath, `${AP_UUID}\n`);
  if (process.platform !== "win32") await chmod(anchorPath, 0o600);
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => FOREIGN_UUID }),
    (e) => e.stage === "scan-existing",
  );
  assert.equal(client.addCalls.length, 0);
  assert.equal(await readFile(anchorPath, "utf8"), `${AP_UUID}\n`, "anchor unchanged");
});

test("provision: anchor pointing at a foreign-UUID profile is refused, nothing touched", async (t) => {
  const { anchorPath, uid, gid, dir } = await anchorOpts(t);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(dir, "miroli"), { recursive: true });
  await writeFile(anchorPath, `${AP_UUID}\n`);
  if (process.platform !== "win32") await chmod(anchorPath, 0o600);
  const client = new FakeProvisionClient();
  client.profiles.set("/Settings/9", foreignApProfile(FOREIGN_UUID));
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid }),
    (e) => e.stage === "scan-existing",
  );
  assert.equal(client.addCalls.length + client.deleteCalls.length, 0);
  assert.ok(client.profiles.has("/Settings/9"));
});

test("provision: invalid existing anchor fails closed before any mutation", async (t) => {
  const { anchorPath, uid, gid, dir } = await anchorOpts(t);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(dir, "miroli"), { recursive: true });
  await writeFile(anchorPath, "not-a-uuid\n");
  if (process.platform !== "win32") await chmod(anchorPath, 0o600);
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid }),
    (e) => e.stage === "read-anchor",
  );
  assert.equal(client.addCalls.length, 0);
});

test("provision: profile creation failure leaves no anchor and no profile", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient({ failAdd: true });
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "create-profile",
  );
  assert.equal(existsSync(anchorPath), false);
  assert.equal(client.profiles.size, 0);
});

test("provision: readback mismatch deletes the created profile and writes no anchor", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient({ tamperReadback: true });
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "verify-profile" && e.profileDeleted === true && e.profileMayRemain === false,
  );
  assert.equal(client.profiles.size, 0, "created profile compensated away");
  assert.equal(existsSync(anchorPath), false);
});

test("provision: anchor write failure deletes the created profile (no anchor left behind)", async (t) => {
  const { dir, uid, gid } = await anchorOpts(t);
  // Anchor parent path is an existing regular file: mkdir/open must fail.
  const blocker = path.join(dir, "blocker");
  await writeFile(blocker, "x");
  const anchorPath = path.join(blocker, "setup-ap-uuid");
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "write-anchor" && e.profileDeleted === true,
  );
  assert.equal(client.profiles.size, 0, "orphan AP profile compensated away");
  assert.equal(existsSync(anchorPath), false);
});

test("provision: anchor failure + delete failure reports profileMayRemain and still no anchor", async (t) => {
  const { dir, uid, gid } = await anchorOpts(t);
  const blocker = path.join(dir, "blocker");
  await writeFile(blocker, "x");
  const anchorPath = path.join(blocker, "setup-ap-uuid");
  const client = new FakeProvisionClient({ failDelete: true });
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "write-anchor" && e.profileMayRemain === true && e.profileDeleted === false,
  );
  assert.equal(existsSync(anchorPath), false, "helper stays fail-closed: no anchor, no trusted AP");
  assert.equal(client.profiles.size, 1, "orphan remains visible for operator recovery, untrusted without anchor");
});

test("provision: generated credentials are used when ssid/psk are not supplied", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  const result = await provisionSetupAp({
    client, anchorPath, channel: 1, uid, gid,
    uuidFactory: () => AP_UUID,
    randomBytes: (n) => (n === 2 ? Buffer.from([0xcd, 0xef]) : Buffer.alloc(12, 7)),
  });
  assert.equal(result.outcome, "created");
  assert.equal(result.ssid, "Miroli-Setup-CDEF");
  const stored = client.profiles.get(result.path);
  assert.equal(stored["802-11-wireless-security"].psk.length, 16);
  assert.equal(result.psk, undefined, "PSK is never returned by provisioning");
});

test("provision: missing/invalid channel is rejected before any D-Bus or file mutation", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ssid: SSID, psk: PSK, uid, gid }),
    (e) => e.stage === "validate",
  );
  assert.equal(client.addCalls.length, 0);
  assert.equal(existsSync(anchorPath), false);
});
