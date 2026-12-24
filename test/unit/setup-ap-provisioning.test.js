import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, stat, chmod, symlink, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  buildSetupApSettings, generateSetupApCredentials, provisionSetupAp,
  isProvisionedApSettings, writeApUuidAnchor, assertAnchorDirectory,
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

async function makeExistingAnchorDir(anchorPath) {
  const dir = path.dirname(anchorPath);
  await mkdir(dir, { recursive: true });
  if (process.platform !== "win32") await chmod(dir, 0o700);
}

function foreignApProfile(uuid) {
  return {
    connection: { id: "miroli-setup-ap", uuid, type: "802-11-wireless", autoconnect: false, "interface-name": "wlan0" },
    "802-11-wireless": { ssid: Buffer.from(SSID), mode: "ap", band: "bg", channel: 1 },
    "802-11-wireless-security": { "key-mgmt": "wpa-psk", psk: "<redacted>" },
    ipv4: { method: "shared", "address-data": [{ address: "192.168.4.1", prefix: 24 }] },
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
  assert.deepEqual(s.ipv4, { method: "shared", "address-data": [{ address: "192.168.4.1", prefix: 24 }] });
  assert.equal("addresses" in s.ipv4, false, "deprecated NM key must not be sent");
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

test("wrapDbusSettings sends ipv4.address-data (exact NM 1.52 key) as aa{sv} for AddConnection2", () => {
  // Official NM 1.52 nm-settings-dbus (ipv4): "address-data" = array of
  // vardict {address:s, prefix:u}; "addresses" is a deprecated aau and the
  // daemon ignores address-data if it is also sent.
  const { Variant } = require("dbus-next");
  const wrapped = wrapDbusSettings(
    buildSetupApSettings({ uuid: AP_UUID, ssid: SSID, psk: PSK, channel: 1 }), Variant);
  assert.equal("addresses" in wrapped.ipv4, false);
  const addressData = wrapped.ipv4["address-data"];
  assert.ok(addressData, "exact property name address-data must be present");
  assert.equal(addressData.signature, "aa{sv}");
  assert.equal(addressData.value.length, 1);
  assert.equal(addressData.value[0].address.signature, "s");
  assert.equal(addressData.value[0].address.value, "192.168.4.1");
  assert.equal(addressData.value[0].prefix.signature, "u");
  assert.equal(addressData.value[0].prefix.value, 24);
  assert.equal(wrapped["802-11-wireless"].channel.signature, "u");
  assert.equal(wrapped["802-11-wireless"].channel.value, 1);
});

// --- strict readback ------------------------------------------------------------

const READBACK_EXPECTED = { uuid: AP_UUID, ssid: SSID, channel: 6 };
function validReadback() {
  const s = buildSetupApSettings({ uuid: AP_UUID, ssid: SSID, psk: PSK, channel: 6 });
  s["802-11-wireless-security"].psk = "<redacted>"; // as NmDbusClient returns it
  return s;
}

test("readback: fully provisioned settings pass", () => {
  assert.equal(isProvisionedApSettings(validReadback(), READBACK_EXPECTED), true);
});

test("readback: legacy aau addresses representation is accepted as equivalent", () => {
  const s = validReadback();
  delete s.ipv4["address-data"];
  const be32 = ((192 << 24) | (168 << 16) | (4 << 8) | 1) >>> 0;
  s.ipv4.addresses = [[be32, 24, 0]];
  assert.equal(isProvisionedApSettings(s, READBACK_EXPECTED), true);
});

test("readback: present-but-wrong address-data is authoritative over legacy addresses", () => {
  const s = validReadback();
  const be32 = ((192 << 24) | (168 << 16) | (4 << 8) | 1) >>> 0;
  s.ipv4["address-data"] = [{ address: "192.168.4.2", prefix: 24 }];
  s.ipv4.addresses = [[be32, 24, 0]];
  assert.equal(isProvisionedApSettings(s, READBACK_EXPECTED), false);
});

// Exactly-one-entry rule for IPv4 addresses (both representations).
for (const form of ["address-data", "addresses"]) {
  const entry = (address, prefix, gateway = 0) => (form === "address-data"
    ? { address, prefix }
    : [(((Number(address.split(".")[0]) << 24) | (Number(address.split(".")[1]) << 16)
      | (Number(address.split(".")[2]) << 8) | Number(address.split(".")[3])) >>> 0), prefix, gateway]);
  const withEntries = (entries) => {
    const s = validReadback();
    delete s.ipv4["address-data"];
    delete s.ipv4.addresses;
    s.ipv4[form] = entries;
    return s;
  };

  test(`readback ipv4 ${form}: single correct entry passes`, () => {
    assert.equal(isProvisionedApSettings(
      withEntries([entry("192.168.4.1", 24)]), READBACK_EXPECTED), true);
  });
  test(`readback ipv4 ${form}: correct entry plus an extra wrong entry fails`, () => {
    assert.equal(isProvisionedApSettings(withEntries([
      entry("192.168.4.1", 24), entry("192.168.4.2", 24),
    ]), READBACK_EXPECTED), false);
    assert.equal(isProvisionedApSettings(withEntries([
      entry("192.168.4.2", 24), entry("192.168.4.1", 24),
    ]), READBACK_EXPECTED), false);
  });
  test(`readback ipv4 ${form}: several correct entries fail (exactly one required)`, () => {
    assert.equal(isProvisionedApSettings(withEntries([
      entry("192.168.4.1", 24), entry("192.168.4.1", 24),
    ]), READBACK_EXPECTED), false);
  });
  test(`readback ipv4 ${form}: empty array fails`, () => {
    assert.equal(isProvisionedApSettings(withEntries([]), READBACK_EXPECTED), false);
  });
}

const READBACK_REJECTIONS = [
  ["uuid mismatch", (s) => { s.connection.uuid = FOREIGN_UUID; }],
  ["uuid missing", (s) => { delete s.connection.uuid; }],
  ["id mismatch", (s) => { s.connection.id = "miroli-setup-other"; }],
  ["type mismatch", (s) => { s.connection.type = "802-3-ethernet"; }],
  ["autoconnect true", (s) => { s.connection.autoconnect = true; }],
  ["autoconnect missing", (s) => { delete s.connection.autoconnect; }],
  ["interface-name missing", (s) => { delete s.connection["interface-name"]; }],
  ["interface-name mismatch", (s) => { s.connection["interface-name"] = "wlan1"; }],
  ["ssid missing", (s) => { delete s["802-11-wireless"].ssid; }],
  ["ssid mismatch", (s) => { s["802-11-wireless"].ssid = Buffer.from("Miroli-Setup-FFFF"); }],
  ["mode missing", (s) => { delete s["802-11-wireless"].mode; }],
  ["mode mismatch", (s) => { s["802-11-wireless"].mode = "infrastructure"; }],
  ["band missing", (s) => { delete s["802-11-wireless"].band; }],
  ["band mismatch", (s) => { s["802-11-wireless"].band = "a"; }],
  ["channel missing", (s) => { delete s["802-11-wireless"].channel; }],
  ["channel mismatch", (s) => { s["802-11-wireless"].channel = 11; }],
  ["key-mgmt missing", (s) => { delete s["802-11-wireless-security"]["key-mgmt"]; }],
  ["key-mgmt mismatch", (s) => { s["802-11-wireless-security"]["key-mgmt"] = "sae"; }],
  ["security section missing", (s) => { delete s["802-11-wireless-security"]; }],
  ["ipv4 method mismatch", (s) => { s.ipv4.method = "auto"; }],
  ["ipv4 section missing", (s) => { delete s.ipv4; }],
  ["address-data missing (and no legacy)", (s) => { delete s.ipv4["address-data"]; }],
  ["address mismatch", (s) => { s.ipv4["address-data"] = [{ address: "192.168.4.2", prefix: 24 }]; }],
  ["prefix mismatch", (s) => { s.ipv4["address-data"] = [{ address: "192.168.4.1", prefix: 25 }]; }],
  ["address-data empty", (s) => { s.ipv4["address-data"] = []; }],
  ["ipv6 method mismatch", (s) => { s.ipv6.method = "auto"; }],
  ["ipv6 method missing", (s) => { delete s.ipv6.method; }],
  ["ipv6 section missing", (s) => { delete s.ipv6; }],
];
for (const [name, mutate] of READBACK_REJECTIONS) {
  test(`readback rejects: ${name}`, () => {
    const s = validReadback();
    mutate(s);
    assert.equal(isProvisionedApSettings(s, READBACK_EXPECTED), false);
  });
}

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
    const dirStat = await stat(path.dirname(anchorPath));
    assert.equal(dirStat.mode & 0o777, 0o700, "anchor directory pinned 0700");
    assert.equal(dirStat.uid, uid);
    assert.equal(dirStat.gid, gid);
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
  const { anchorPath, uid, gid } = await anchorOpts(t);
  await makeExistingAnchorDir(anchorPath);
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
  const { anchorPath, uid, gid } = await anchorOpts(t);
  await makeExistingAnchorDir(anchorPath);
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
  const { anchorPath, uid, gid } = await anchorOpts(t);
  await makeExistingAnchorDir(anchorPath);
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

test("provision: non-directory anchor parent fails before any profile mutation", async (t) => {
  const { dir, uid, gid } = await anchorOpts(t);
  // Anchor parent path is an existing regular file, not a directory.
  const blocker = path.join(dir, "blocker");
  await writeFile(blocker, "x");
  const anchorPath = path.join(blocker, "setup-ap-uuid");
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "validate-anchor-dir",
  );
  assert.equal(client.addCalls.length, 0, "fail-closed before creating the profile");
  assert.equal(client.profiles.size, 0);
  assert.equal(existsSync(anchorPath), false);
});

test("provision: anchor write failure deletes the created profile (no anchor left behind)", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient();
  const failingWriteAnchor = async () => {
    throw new SetupApProvisioningError("write-anchor", "simulated anchor write failure");
  };
  await assert.rejects(
    provisionSetupAp({
      client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID, writeAnchor: failingWriteAnchor,
    }),
    (e) => e.stage === "write-anchor" && e.profileDeleted === true,
  );
  assert.equal(client.profiles.size, 0, "orphan AP profile compensated away");
  assert.equal(existsSync(anchorPath), false);
});

test("provision: anchor failure + delete failure reports profileMayRemain and still no anchor", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const client = new FakeProvisionClient({ failDelete: true });
  const failingWriteAnchor = async () => {
    throw new SetupApProvisioningError("write-anchor", "simulated anchor write failure");
  };
  await assert.rejects(
    provisionSetupAp({
      client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID, writeAnchor: failingWriteAnchor,
    }),
    (e) => e.stage === "write-anchor" && e.profileMayRemain === true && e.profileDeleted === false,
  );
  assert.equal(existsSync(anchorPath), false, "helper stays fail-closed: no anchor, no trusted AP");
  assert.equal(client.profiles.size, 1, "orphan remains visible for operator recovery, untrusted without anchor");
});

// --- anchor directory security ----------------------------------------------------

test("anchor dir: provisioning creates an absent directory as uid:gid 0700 and the file inside stays 0600", async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  await writeApUuidAnchor(anchorPath, AP_UUID, { uid, gid });
  const dirStat = await stat(path.dirname(anchorPath));
  assert.ok(dirStat.isDirectory());
  if (process.platform !== "win32") {
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(dirStat.uid, uid);
    assert.equal(dirStat.gid, gid);
    assert.equal((await stat(anchorPath)).mode & 0o777, 0o600);
  }
});

test("anchor dir: pre-existing 0755 directory is refused and NOT repaired (blocker test)", { skip: process.platform === "win32" }, async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const dir = path.dirname(anchorPath);
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o755);
  await assert.rejects(writeApUuidAnchor(anchorPath, AP_UUID, { uid, gid }),
    (e) => e.stage === "write-anchor");
  assert.equal((await stat(dir)).mode & 0o777, 0o755, "directory mode must be left untouched");
  assert.equal(existsSync(anchorPath), false);
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "validate-anchor-dir",
  );
  assert.equal(client.addCalls.length, 0, "no profile may be created against a bad anchor directory");
  assert.equal((await stat(dir)).mode & 0o777, 0o755);
});

test("anchor dir: wrong owner is refused without changes (POSIX)", { skip: process.platform === "win32" }, async (t) => {
  const { anchorPath, uid, gid } = await anchorOpts(t);
  const dir = path.dirname(anchorPath);
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o700);
  // Demand a different owner than the directory actually has: must fail closed.
  await assert.rejects(assertAnchorDirectory(dir, { uid: uid + 1, gid }),
    (e) => e.stage === "validate-anchor-dir");
  assert.equal(await assertAnchorDirectory(dir, { uid, gid }), true);
});

test("anchor dir: symlink directory is refused (POSIX)", { skip: process.platform === "win32" }, async (t) => {
  const { dir, anchorPath, uid, gid } = await anchorOpts(t);
  const real = path.join(dir, "real-miroli");
  await mkdir(real);
  const link = path.join(dir, "miroli");
  await symlink(real, link, "dir");
  await assert.rejects(assertAnchorDirectory(link, { uid, gid }),
    (e) => e.stage === "validate-anchor-dir");
  const client = new FakeProvisionClient();
  await assert.rejects(
    provisionSetupAp({ client, anchorPath, ...BASE, uid, gid, uuidFactory: () => AP_UUID }),
    (e) => e.stage === "validate-anchor-dir",
  );
  assert.equal(client.addCalls.length, 0);
  assert.equal(existsSync(path.join(real, "setup-ap-uuid")), false);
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
