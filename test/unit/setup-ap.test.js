import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, chown, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  readApUuidAnchor, expectedApUuidAnchorOwner, findSetupApProfile, restoreSetupAp, reconcileStartup, SetupApError,
} from "../../helper/network/setup-ap.js";
import {
  NetworkManagerDbusAdapter, isTransientStartupReconciliationError,
} from "../../helper/network/network-manager-dbus-adapter.js";
import { HelperService } from "../../helper/service/helper-service.js";
import {
  NmDbusUnavailableError, DBUS_UNKNOWN_OBJECT_ERROR,
} from "../../helper/network/nm-dbus-client.js";

/** Typed dbus-next style UnknownObject, as thrown by the real client wrapper. */
function unknownObjectError() {
  const cause = new Error("No such object");
  cause.name = "DBusError";
  cause.type = DBUS_UNKNOWN_OBJECT_ERROR;
  cause.reply = { errorName: DBUS_UNKNOWN_OBJECT_ERROR };
  return new NmDbusUnavailableError("NetworkManager properties is unavailable", { cause });
}
import { buildConnectionSettings } from "../../helper/network/try-connect.js";
import { readFile } from "node:fs/promises";

const AP_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OLD_UUID = "11111111-1111-4111-8111-111111111111";
const FOREIGN_ID_UUID = "22222222-2222-4222-8222-222222222222";
const HOME_UUID = "33333333-3333-4333-8333-333333333333";
const FAST = { pauseMs: 1, waitTimeoutMs: 200, pollIntervalMs: 1 };

function profile(id, uuid, ssid, extra = {}) {
  return {
    connection: { id, uuid, type: "802-11-wireless", autoconnect: false },
    "802-11-wireless": { ssid: Buffer.from(ssid), mode: "infrastructure" },
    ...extra,
  };
}

class FakeClient {
  constructor({ tempBehavior = "ok", apFailTimes = 0, apBehavior = "ok", apDevices = null } = {}) {
    this.calls = [];
    this.apDevices = apDevices;
    this.tempBehavior = tempBehavior;
    this.apBehavior = apBehavior;
    this.apFailRemaining = apFailTimes;
    this.nextPath = 100;
    this.nextActive = 50;
    this.actives = new Map();
    this.profiles = new Map([
      ["/Settings/90", profile(`miroli-setup-${OLD_UUID}`, OLD_UUID, "OldNet")],
      ["/Settings/91", profile(`miroli-setup-${FOREIGN_ID_UUID}`, HOME_UUID, "HomeNet")],
      ["/Settings/1", profile("netplan-home", HOME_UUID, "HomeNet")],
      ["/Settings/50", profile("miroli-setup-ap", AP_UUID, "Miroli-Setup-TEST", {
        "802-11-wireless": { ssid: Buffer.from("Miroli-Setup-TEST"), mode: "ap" },
      })],
    ]);
  }
  mutations() { return this.calls.filter((c) => ["add", "activate", "delete"].includes(c.m)); }
  presetActive({ connection, uuid, id, state = 2, ipv4 = "192.168.1.50" }) {
    const p = `/ActiveConnection/${this.nextActive++}`;
    this.actives.set(p, {
      path: p, connection, uuid, id, devices: ["/Devices/3"],
      behavior: "preset", state, ipv4Addresses: ipv4 ? [{ address: ipv4, prefix: 24 }] : [],
    });
    return p;
  }
  #shape(rec) {
    if (rec.behavior === "preset") return rec;
    rec.polls = (rec.polls ?? 0) + 1;
    if (rec.behavior === "wrong") return { ...rec, state: 4, ipv4Addresses: [] };
    if (rec.behavior === "timeout") return { ...rec, state: 1, ipv4Addresses: [] };
    if (rec.polls < 2) return { ...rec, state: 1, ipv4Addresses: [] };
    return { ...rec, state: 2, ipv4Addresses: [{ address: rec.ipv4, prefix: 24 }] };
  }
  async listProfilePaths() { return [...this.profiles.keys()]; }
  async getProfileSettings(path) { return this.profiles.get(path); }
  async deleteConnection(path) {
    this.calls.push({ m: "delete", path });
    this.profiles.delete(path);
  }
  async getDevices() {
    return [{ path: "/Devices/3", interfaceName: "wlan0", deviceType: 2, state: 100, mode: 2 }];
  }
  async addConnection2(settings) {
    const p = `/Settings/${this.nextPath++}`;
    this.calls.push({ m: "add", path: p, id: settings.connection.id });
    this.profiles.set(p, settings);
    return { path: p, result: {} };
  }
  async activateConnection(connPath) {
    this.calls.push({ m: "activate", path: connPath });
    const settings = this.profiles.get(connPath);
    const p = `/ActiveConnection/${this.nextActive++}`;
    let behavior = "ok";
    let ipv4 = "192.168.1.50";
    if (settings.connection.id === "miroli-setup-ap") {
      ipv4 = "192.168.4.1";
      if (this.apFailRemaining > 0) { this.apFailRemaining -= 1; behavior = "wrong"; }
      else behavior = this.apBehavior;
    } else if (settings.connection.id.startsWith("miroli-setup-")) {
      behavior = this.tempBehavior;
    }
    this.actives.set(p, {
      path: p, connection: connPath, uuid: settings.connection.uuid,
      id: settings.connection.id,
      devices: settings.connection.id === "miroli-setup-ap" && this.apDevices ? this.apDevices : ["/Devices/3"],
      behavior, ipv4, polls: 0,
    });
    return p;
  }
  async getActiveConnection(path) {
    const rec = this.actives.get(path);
    if (rec?.behavior === "gone") {
      rec.polls = (rec.polls ?? 0) + 1;
      if (rec.polls < 2) return { ...rec, state: 1, ipv4Addresses: [] };
      // Real NM 1.52: the object is removed from the bus, not left Deactivated.
      this.actives.delete(path);
      throw unknownObjectError();
    }
    return this.#shape(rec);
  }
  async getActiveConnections() {
    // Like real NM, deactivated connections disappear from the active list.
    return [...this.actives.values()].map((r) => this.#shape(r)).filter((r) => r.state !== 4);
  }
  async getAccessPointPaths() { return ["/AP/1"]; }
  async getAccessPointProps() {
    return { ssidBytes: Buffer.from("HomeNet"), strength: 80, flags: 1, wpaFlags: 0, rsnFlags: 0x100 };
  }
}

// --- UUID anchor ------------------------------------------------------------

test("anchor: valid file returns lowercase UUID", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ap-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "setup-ap-uuid");
  await writeFile(file, `${AP_UUID.toUpperCase()}\n`);
  if (process.platform !== "win32") await chmod(file, 0o600);
  assert.equal(await readApUuidAnchor({ anchorPath: file }), AP_UUID);
});

test("anchor owner: root reader expects 0:0 regardless of its primary group (B9)", () => {
  // systemd User=root + Group=miroli-helper: uid 0, egid = the group, not 0.
  // Provisioning writes the anchor as root:root, so a root reader must not
  // derive the expected GID from its own (non-root) primary group.
  assert.deepEqual(expectedApUuidAnchorOwner({ uid: 0, gid: 0 }), { uid: 0, gid: 0 });
  assert.deepEqual(expectedApUuidAnchorOwner({ uid: 0, gid: 1001 }), { uid: 0, gid: 0 });
  // Unprivileged reader (dev/CI) still expects exactly its own uid/gid.
  assert.deepEqual(expectedApUuidAnchorOwner({ uid: 1000, gid: 1000 }), { uid: 1000, gid: 1000 });
  assert.deepEqual(expectedApUuidAnchorOwner({ uid: 1000, gid: 0 }), { uid: 1000, gid: 0 });
});

test("anchor: missing file and malformed content fail closed", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ap-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    readApUuidAnchor({ anchorPath: path.join(dir, "absent") }),
    (e) => e instanceof SetupApError && e.code === "setup_ap_unavailable" && e.anchorReason === "anchor_unreadable",
  );
  const bad = path.join(dir, "bad");
  await writeFile(bad, "not-a-uuid\n");
  if (process.platform !== "win32") await chmod(bad, 0o600);
  await assert.rejects(readApUuidAnchor({ anchorPath: bad }),
    (e) => e.code === "setup_ap_unavailable" && e.anchorReason === "anchor_invalid");
  const extra = path.join(dir, "extra");
  await writeFile(extra, `${AP_UUID} extra\n`);
  if (process.platform !== "win32") await chmod(extra, 0o600);
  await assert.rejects(readApUuidAnchor({ anchorPath: extra }),
    (e) => e.code === "setup_ap_unavailable" && e.anchorReason === "anchor_invalid");
});

test("anchor: non-0600 mode is rejected (POSIX)", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ap-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "setup-ap-uuid");
  await writeFile(file, `${AP_UUID}\n`);
  await chmod(file, 0o644);
  await assert.rejects(readApUuidAnchor({ anchorPath: file }),
    (e) => e.code === "setup_ap_unavailable" && e.anchorReason === "anchor_permissions");
});

test("anchor: foreign group is rejected (POSIX, when chown is possible)", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ap-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "setup-ap-uuid");
  await writeFile(file, `${AP_UUID}\n`);
  await chmod(file, 0o600);
  const otherGid = (process.getgroups?.() ?? []).find((g) => g !== process.getgid());
  if (otherGid === undefined) { t.skip("no supplementary group available to re-own the file"); return; }
  try {
    await chown(file, process.getuid(), otherGid);
  } catch {
    t.skip("chown to a foreign group is not permitted in this environment");
    return;
  }
  await assert.rejects(readApUuidAnchor({ anchorPath: file }),
    (e) => e.code === "setup_ap_unavailable" && e.anchorReason === "anchor_permissions");
});

test("findSetupApProfile matches only id + anchored UUID", async () => {
  const client = new FakeClient();
  assert.deepEqual(await findSetupApProfile(client, AP_UUID), { path: "/Settings/50", uuid: AP_UUID });
  assert.equal(await findSetupApProfile(client, "99999999-9999-4999-8999-999999999999"), null);
  assert.equal(await findSetupApProfile(client, null), null);
});

// --- restoreSetupAp ----------------------------------------------------------

test("restore: verified temp deleted first, AP activated and confirmed", async () => {
  const client = new FakeClient();
  const result = await restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...FAST,
  });
  assert.equal(result.restored, true);
  assert.equal(result.attemptsUsed, 1);
  assert.equal(result.ipv4Address, "192.168.4.1");
  assert.equal(result.tempDeleted, true);
  const muts = client.mutations();
  assert.deepEqual(muts.map((c) => c.m), ["delete", "activate"]);
  assert.equal(muts[0].path, "/Settings/90");
  assert.equal(muts[1].path, "/Settings/50");
  assert.ok(client.profiles.has("/Settings/91"), "foreign lookalike untouched");
  assert.ok(client.profiles.has("/Settings/1"), "home profile untouched");
});

test("restore refuses to delete a temp lookalike and does not activate the AP", async () => {
  const client = new FakeClient();
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/91", expectedUuid: FOREIGN_ID_UUID, expectedSsid: "HomeNet" },
    ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "delete-temp");
  assert.ok(client.profiles.has("/Settings/91"));
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

test("restore retries activation a bounded number of times, then reports failure", async () => {
  const flaky = new FakeClient({ apFailTimes: 2 });
  const ok = await restoreSetupAp({ client: flaky, expectedApUuid: AP_UUID, temp: null, ...FAST });
  assert.equal(ok.attemptsUsed, 3);

  const broken = new FakeClient({ apBehavior: "wrong" });
  await assert.rejects(restoreSetupAp({ client: broken, expectedApUuid: AP_UUID, temp: null, ...FAST }),
    (e) => e.code === "setup_ap_recovery_failed" && e.attempts === 3);
  assert.equal(broken.mutations().filter((c) => c.m === "activate").length, 3);
});

test("restore with missing AP profile: temp is kept, no activation attempted", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/50");
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "find-ap" && e.tempDeleted === false);
  assert.ok(client.profiles.has("/Settings/90"), "temp kept until AP existence is confirmed");
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, 0);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

test("restore does not count activation on the wrong device as success", async () => {
  // AP profile, Activated state and IPv4 are all fine, but the active
  // connection is not on the found Wi-Fi device (/Devices/3).
  const client = new FakeClient({ apDevices: ["/Devices/99"] });
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID, temp: null, ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.attempts === 3);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 3);
});

test("restore refuses an AP profile whose wireless mode is not ap", async () => {
  const client = new FakeClient();
  const ap = client.profiles.get("/Settings/50");
  client.profiles.set("/Settings/50", {
    ...ap,
    "802-11-wireless": { ...ap["802-11-wireless"], mode: "infrastructure" },
  });
  assert.equal(await findSetupApProfile(client, AP_UUID), null);
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "find-ap");
  assert.ok(client.profiles.has("/Settings/90"), "temp kept when AP mode check fails");
});

test("restore requires a real Wi-Fi device (DeviceType check) before deleting temp", async () => {
  const client = new FakeClient();
  client.getDevices = async () => [
    { path: "/Devices/3", interfaceName: "wlan0", deviceType: 1, state: 100, mode: null },
  ];
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "find-device");
  assert.ok(client.profiles.has("/Settings/90"), "temp kept when no Wi-Fi device");
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, 0);
});

// --- reconcileStartup --------------------------------------------------------

test("reconcile: activated temp is promoted, never deleted first", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/90", uuid: OLD_UUID, id: `miroli-setup-${OLD_UUID}` });
  let promotedWith = null;
  const result = await reconcileStartup({
    client, expectedApUuid: AP_UUID,
    promoteTemp: async (input) => { promotedWith = input; return { outcome: "connected" }; },
  });
  assert.equal(result.action, "promoted");
  assert.equal(promotedWith.tempPath, "/Settings/90");
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, 0);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

test("reconcile: activated temp without promoter is an explicit error, temp kept", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/90", uuid: OLD_UUID, id: `miroli-setup-${OLD_UUID}` });
  await assert.rejects(reconcileStartup({ client, expectedApUuid: AP_UUID }),
    (e) => e.code === "temp_promotion_unavailable");
  assert.ok(client.profiles.has("/Settings/90"));
});

test("reconcile: inactive temp deleted; AP restored only when triggered", async () => {
  const triggered = new FakeClient();
  const r1 = await reconcileStartup({
    client: triggered, expectedApUuid: AP_UUID, setupTriggered: true, restoreOptions: FAST,
  });
  assert.equal(r1.action, "ap-restored");
  assert.ok(!triggered.profiles.has("/Settings/90"));

  const idle = new FakeClient();
  const r2 = await reconcileStartup({ client: idle, expectedApUuid: AP_UUID, restoreOptions: FAST });
  assert.equal(r2.action, "idle");
  assert.equal(r2.reason, "setup_not_triggered");
  assert.ok(!idle.profiles.has("/Settings/90"), "leftover temp deleted even when idle");
  assert.equal(idle.mutations().filter((c) => c.m === "activate").length, 0);
});

test("reconcile: working home profile means normal operation, no AP activation", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/1", uuid: HOME_UUID, id: "netplan-home" });
  const result = await reconcileStartup({
    client, expectedApUuid: AP_UUID, setupTriggered: true, restoreOptions: FAST,
  });
  assert.equal(result.action, "normal");
  assert.equal(result.deletedTemp, true);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

// --- adapter integration ------------------------------------------------------

test("failed tryConnect triggers AP recovery: temp deleted first, AP confirmed", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  let i = 0;
  const uuids = ["attempt-uuid-1", "perm-uuid-1"];
  const adapter = new NetworkManagerDbusAdapter({
    client,
    enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: FAST },
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp");
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, true);

  const muts = client.mutations();
  const tempCreateIdx = muts.findIndex((c) => c.m === "add");
  const recoveryDeleteIdx = muts.findIndex((c, idx) => c.m === "delete" && idx > tempCreateIdx);
  const apActivateIdx = muts.findIndex((c) => c.m === "activate" && c.path === "/Settings/50");
  assert.ok(recoveryDeleteIdx > tempCreateIdx && apActivateIdx > recoveryDeleteIdx,
    "recovery deletes temp before activating AP");
  const status = await adapter.getStatus();
  assert.equal(status.apActive, true);
  assert.equal(status.connecting, false);
});

test("Gate 1C regression: vanished ActiveConnection still triggers verified AP recovery", async () => {
  const client = new FakeClient({ tempBehavior: "gone" });
  let i = 0;
  const uuids = ["gone-attempt-uuid", "gone-perm-uuid", "gone-attempt-uuid-2", "gone-perm-uuid-2"];
  const adapter = new NetworkManagerDbusAdapter({
    client,
    enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: FAST },
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }), { accepted: true });
  let errorTempPath = null;
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => {
    errorTempPath = e.tempPath;
    assert.equal(e.stage, "activate-temp");
    assert.equal(e.code, "connection_failed");
    assert.equal(e.activeConnectionGone, true);
    assert.ok(e.tempPath, "tempPath preserved through the vanished object");
    assert.equal(e.attemptUuid, "gone-attempt-uuid");
    return true;
  });
  const tempPath = client.mutations().find((c) => c.m === "add")?.path;
  assert.ok(tempPath, "temp profile created");
  assert.equal(errorTempPath, tempPath);
  // The fake really removed the ActiveConnection object (no Deactivated record).
  assert.ok(![...client.actives.values()].some((r) => r.connection === tempPath));
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, true, "AP recovery ran despite the vanished object");
  assert.equal(recovery.apPath, "/Settings/50", "restored by exact Settings object path");
  assert.equal(recovery.ipv4Address, "192.168.4.1");
  assert.equal(recovery.tempDeleted, true);
  // Temp actually gone; no permanent candidate; foreign/home/AP untouched.
  const remainingPaths = await client.listProfilePaths();
  assert.ok(!remainingPaths.includes(tempPath), "temp path really gone from NM");
  assert.ok(!remainingPaths.includes("/Settings/90"), "precleaned old temp also gone");
  assert.deepEqual(new Set(remainingPaths), new Set(["/Settings/91", "/Settings/1", "/Settings/50"]));
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "no permanent profile");
  assert.ok(!remainingIds.some((id) => id === "miroli-setup-gone-attempt-uuid"), "temp profile deleted");
  assert.ok(client.profiles.has("/Settings/91"), "foreign lookalike untouched");
  assert.ok(client.profiles.has("/Settings/1"), "home profile untouched");
  // Delete-verified-temp happened before AP activation, by exact path.
  const muts = client.mutations();
  const deleteIdx = muts.findIndex((c) => c.m === "delete" && c.path === tempPath);
  const apActivateIdx = muts.findIndex((c) => c.m === "activate" && c.path === "/Settings/50");
  assert.ok(deleteIdx > -1 && apActivateIdx > deleteIdx);
  // AP confirmed Activated on wlan0 with IPv4 (adapter status reads the same facts).
  const status = await adapter.getStatus();
  assert.equal(status.apActive, true);
  assert.equal(status.ipv4Address, "192.168.4.1");
  assert.equal(status.connecting, false, "mutex released only after recovery settled");
  // Retry is allowed after successful recovery (fails the same way, recovers again).
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp" && Boolean(e.tempPath));
  const retryRecovery = await adapter.waitForCurrentRecovery();
  assert.equal(retryRecovery.restored, true);
  assert.equal(adapter.waitForCurrentAttempt(), null);
});

test("restore: deletion that does not remove the temp profile aborts recovery, AP untouched", async () => {
  const client = new FakeClient();
  const originalDelete = client.deleteConnection.bind(client);
  client.deleteConnection = async (path) => {
    client.calls.push({ m: "delete", path });
    if (path !== "/Settings/90") await originalDelete(path);
    // /Settings/90 silently remains: delete must not be taken on faith.
  };
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "delete-temp" && e.tempDeleted === false);
  assert.ok(client.profiles.has("/Settings/90"));
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0,
    "AP activation must not proceed when temp deletion did not take effect");
});

// --- D-Bus call deadlines in recovery (Gate 3 Stage 4A, finding F4) --------
// A pending-forever promise stands in for a hung D-Bus call: dbus-next cannot
// be cancelled, so recovery must stop waiting at the per-call deadline and
// fail closed; the late settlement (when a test resolves it) is discarded.

const HANG_FAST = { ...FAST, callTimeoutMs: 25 };
const never = () => new Promise(() => {});
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("restore: hanging getProfileSettings in find-ap times out fail-closed, nothing touched", async () => {
  const client = new FakeClient();
  client.getProfileSettings = () => never();
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...HANG_FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "find-ap" && e.callTimeout === true);
  assert.ok(client.profiles.has("/Settings/90"), "temp kept: AP existence never confirmed");
  assert.equal(client.mutations().length, 0, "no blind delete/activate after timeout");
});

test("restore: hanging deleteConnection times out, no blind retry of the delete", async () => {
  const client = new FakeClient();
  client.deleteConnection = async (path) => {
    client.calls.push({ m: "delete", path });
    return never();
  };
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...HANG_FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "delete-temp"
    && e.tempDeleted === false && e.cause?.callTimeout === true);
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, 1,
    "delete attempted exactly once; timeout is not retried blindly");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  assert.ok(client.profiles.has("/Settings/90"), "unverified outcome: profile left as-is");
  assert.ok(client.profiles.has("/Settings/91") && client.profiles.has("/Settings/1"),
    "no other profile touched");
});

test("restore: hanging activateConnection times out without a parallel retry activation", async () => {
  const client = new FakeClient();
  client.activateConnection = async (path) => {
    client.calls.push({ m: "activate", path });
    return never();
  };
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID,
    temp: { path: "/Settings/90", expectedUuid: OLD_UUID, expectedSsid: "OldNet" },
    ...HANG_FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "activate-ap" && e.callTimeout === true);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 1,
    "timed-out activation is not retried while its late completion is still possible");
  assert.ok(!client.profiles.has("/Settings/90"), "verified temp was already deleted before activation");
});

test("restore: hanging getActiveConnection poll aborts recovery instead of retrying activation", async () => {
  const client = new FakeClient();
  client.getActiveConnection = () => never();
  await assert.rejects(restoreSetupAp({
    client, expectedApUuid: AP_UUID, temp: null, ...HANG_FAST,
  }), (e) => e.code === "setup_ap_recovery_failed" && e.stage === "activate-ap" && e.callTimeout === true);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 1,
    "poll timeout must not spawn another activation attempt");
});

function hangingAdapter(client) {
  let i = 0;
  const uuids = ["hang-uuid-1", "hang-uuid-2"];
  return new NetworkManagerDbusAdapter({
    client,
    enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: HANG_FAST },
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
}

async function driveToRecoveryFailure(adapter) {
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp");
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, false, "timed-out recovery is never a successful restore");
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed");
  assert.equal(status.connecting, false, "busy slot released only after the fail-closed outcome");
  assert.equal(adapter.waitForCurrentAttempt(), null);
  assert.throws(
    () => adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }),
    (e) => e.code === "connect_busy",
    "retryBlocked latched: a new attempt is refused",
  );
  return recovery;
}

test("adapter: hanging getProfileSettings during recovery ends recovery_failed + latched retry", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  // Preclean reads the AP profile once during the attempt; hang from the
  // recovery find-ap read (2nd read of /Settings/50) onwards.
  let apReads = 0;
  const origGet = client.getProfileSettings.bind(client);
  client.getProfileSettings = async (p) => {
    if (p === "/Settings/50") { apReads += 1; if (apReads >= 2) return never(); }
    return origGet(p);
  };
  await driveToRecoveryFailure(hangingAdapter(client));
  assert.equal(client.mutations().filter((c) => c.m === "activate" && c.path === "/Settings/50").length, 0,
    "AP never activated blindly after the timeout");
});

test("adapter: hanging deleteConnection during recovery stays fail-closed, delete not retried", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  // Preclean deletes the leftover /Settings/90 during the attempt; hang every
  // later delete (the recovery delete of the attempt temp).
  const origDelete = client.deleteConnection.bind(client);
  client.deleteConnection = async (p) => {
    if (p !== "/Settings/90") { client.calls.push({ m: "delete", path: p }); return never(); }
    return origDelete(p);
  };
  await driveToRecoveryFailure(hangingAdapter(client));
  const tempPath = client.mutations().find((c) => c.m === "add")?.path;
  assert.equal(client.mutations().filter((c) => c.m === "delete" && c.path === tempPath).length, 1,
    "recovery delete attempted once, never retried after timeout");
  assert.equal(client.mutations().filter((c) => c.m === "activate" && c.path === "/Settings/50").length, 0);
  assert.ok(client.profiles.has("/Settings/91") && client.profiles.has("/Settings/1"), "foreign/home untouched");
});

test("adapter: hanging activateConnection + late completion cannot change the latched outcome", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  const late = deferred();
  let apActivations = 0;
  const origActivate = client.activateConnection.bind(client);
  client.activateConnection = async (conn, dev) => {
    if (conn === "/Settings/50") {
      apActivations += 1;
      client.calls.push({ m: "activate", path: conn });
      return late.promise;
    }
    return origActivate(conn, dev);
  };
  const adapter = hangingAdapter(client);
  await driveToRecoveryFailure(adapter);
  assert.equal(apActivations, 1, "no parallel/second activation after the timeout");
  // The original D-Bus call finally settles, after recovery already failed closed.
  late.resolve("/ActiveConnection/999");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apActivations, 1, "late completion starts no further operations");
  assert.ok(!client.actives.has("/ActiveConnection/999"), "late path never polled or adopted");
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed",
    "late completion does not rewrite the terminal outcome");
  assert.throws(
    () => adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }),
    (e) => e.code === "connect_busy",
    "retryBlocked survives the late completion",
  );
});

test("adapter: hanging getActiveConnection poll is recovery_failed, never plain failed", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  let apActivated = false;
  const origActivate = client.activateConnection.bind(client);
  client.activateConnection = async (conn, dev) => {
    const p = await origActivate(conn, dev);
    if (conn === "/Settings/50") apActivated = true;
    return p;
  };
  const origGetActive = client.getActiveConnection.bind(client);
  client.getActiveConnection = async (p) => (apActivated ? never() : origGetActive(p));
  await driveToRecoveryFailure(hangingAdapter(client));
  assert.equal(client.mutations().filter((c) => c.m === "activate" && c.path === "/Settings/50").length, 1,
    "poll timeout aborts recovery instead of re-activating the AP");
});

test("adapter: fast successful recovery still reports plain failed and retry is allowed", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  let i = 0;
  const uuids = ["fast-uuid-1", "fast-uuid-2", "fast-uuid-3", "fast-uuid-4"];
  const adapter = new NetworkManagerDbusAdapter({
    client,
    enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: FAST },
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  for (let round = 0; round < 2; round += 1) {
    assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }), { accepted: true });
    await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp");
    assert.equal((await adapter.waitForCurrentRecovery()).restored, true);
    assert.equal((await adapter.getStatus()).connectOutcome, "failed",
      "confirmed AP recovery reports plain failed, not a latched block");
  }
});

// --- F3 startup reconciliation (adapter.reconcileStartupOnce) -----------------

const PERM_UUID = "44444444-4444-4444-8444-444444444444";

function permanentProfile(uuid, ssid = "HomeNet", { idUuid = uuid } = {}) {
  return {
    connection: {
      id: `miroli-permanent-${idUuid}`, uuid, type: "802-11-wireless",
      autoconnect: true, "interface-name": "wlan0",
    },
    "802-11-wireless": { ssid: Buffer.from(ssid), mode: "infrastructure" },
    ipv4: { method: "auto" },
    ipv6: { method: "auto" },
  };
}

function startupAdapter(client, { enableTryConnect = true, startupOptions = {}, setupAp = { expectedApUuid: AP_UUID }, logger = null } = {}) {
  let n = 0;
  return new NetworkManagerDbusAdapter({
    client, enableTryConnect,
    setupAp, logger,
    requireStartupReconciliation: true,
    startupOptions,
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => `startup-uuid-${++n}` },
  });
}

function assertConnectBlocked(adapter) {
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "connect_busy");
}

test("F3-A/N: clean startup (no temps) claims no outcome and does not block retry", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.equal(client.mutations().length, 0);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, null);
  assert.equal(status.connectGeneration, 0, "no artificial generation created");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
});

test("F3-B: verified own inactive temp is deleted and confirmed gone; others kept", async () => {
  const client = new FakeClient();
  const adapter = startupAdapter(client);
  await adapter.reconcileStartupOnce();
  assert.ok(!client.profiles.has("/Settings/90"), "triple-verified temp deleted");
  assert.ok(client.profiles.has("/Settings/91"), "lookalike kept");
  assert.ok(client.profiles.has("/Settings/1"), "home profile kept");
  assert.ok(client.profiles.has("/Settings/50"), "AP profile kept");
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"]);
  assert.deepEqual(client.mutations().filter((c) => c.m === "activate"), []);
});

test("F3-C: permanent and same-SSID profiles are never deleted at startup", async () => {
  const client = new FakeClient();
  client.profiles.set("/Settings/60", permanentProfile(PERM_UUID));
  // User profile with the very same SSID as the temp profile.
  client.profiles.set("/Settings/61", profile("user-oldnet", HOME_UUID, "OldNet"));
  const adapter = startupAdapter(client);
  await adapter.reconcileStartupOnce();
  assert.ok(client.profiles.has("/Settings/60"), "permanent kept");
  assert.ok(client.profiles.has("/Settings/61"), "same-SSID user profile kept");
  assert.ok(!client.mutations().some((c) => c.path === "/Settings/60" || c.path === "/Settings/61"));
});

test("F3-D/F: working home STA at startup is normal — no outcome, no AP activation, no block", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/1", uuid: HOME_UUID, id: "netplan-home" });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "normal");
  assert.equal(result.permanentActive, false);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "AP not activated");
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, null, "user home connection is not a restored attempt outcome");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
});

test("F3-E: correctly active Setup AP (anchored UUID + Activated + IPv4 on wlan0) is not re-activated", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/50", uuid: AP_UUID, id: "miroli-setup-ap" });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "ap-active");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "failed");
  assert.equal(status.apActive, true);
});

test("F3-E2: AP-shaped active connection with a foreign UUID fails closed, temp untouched AP not activated", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/50", uuid: FOREIGN_ID_UUID, id: "miroli-setup-ap" });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

test("F3-G: unknown / partially matching profiles are left untouched", async () => {
  const client = new FakeClient();
  client.profiles.set("/Settings/62", {
    connection: { id: `miroli-setup-${OLD_UUID}`, uuid: HOME_UUID, type: "802-11-wireless" },
    "802-11-wireless": { ssid: Buffer.from("Whatever"), mode: "infrastructure" },
  });
  const adapter = startupAdapter(client);
  await adapter.reconcileStartupOnce();
  assert.ok(client.profiles.has("/Settings/91"));
  assert.ok(client.profiles.has("/Settings/62"));
  assert.ok(!client.mutations().some((c) => c.path === "/Settings/91" || c.path === "/Settings/62"));
});

test("F3-H: temp deletion failure fails closed (recovery_failed + retry blocked)", async () => {
  const client = new FakeClient();
  client.deleteConnection = async (p) => { client.calls.push({ m: "delete", path: p }); throw new Error("NM refused delete"); };
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.ok(client.profiles.has("/Settings/90"), "temp kept when delete fails");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("F3-I: NetworkManager unavailable at startup — no cleanup, connect blocked", async () => {
  const client = new FakeClient();
  client.listProfilePaths = async () => { throw new Error("NM unreachable"); };
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(client.mutations().length, 0, "no destructive cleanup without NM facts");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("F3-J: repeated startup reconciliation is idempotent", async () => {
  const client = new FakeClient();
  client.profiles.set("/Settings/60", permanentProfile(PERM_UUID));
  const adapter = startupAdapter(client);
  await adapter.reconcileStartupOnce();
  const afterFirst = [...client.profiles.keys()].sort();
  const deletesAfterFirst = client.mutations().filter((c) => c.m === "delete").length;
  const second = await adapter.reconcileStartupOnce();
  assert.equal(second.action, "already-reconciled");
  assert.deepEqual([...client.profiles.keys()].sort(), afterFirst);
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, deletesAfterFirst);
  // Direct reconcileStartup is likewise safe to re-run on the cleaned state.
  const again = await reconcileStartup({ client, expectedApUuid: AP_UUID });
  assert.equal(again.action, "idle");
  assert.ok(client.profiles.has("/Settings/60"));
});

test("F3-K: connected restored only for strictly owned permanent Activated+IPv4 with no temp", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  client.profiles.set("/Settings/60", permanentProfile(PERM_UUID));
  client.presetActive({ connection: "/Settings/60", uuid: PERM_UUID, id: `miroli-permanent-${PERM_UUID}` });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "normal");
  assert.equal(result.permanentActive, true);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "connected");
  assert.equal(status.connectGeneration, 0);
});

test("F3-L: ambiguous permanent profile (id/uuid mismatch) never yields connected", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  client.profiles.set("/Settings/60", permanentProfile(PERM_UUID, "HomeNet", { idUuid: HOME_UUID }));
  client.presetActive({ connection: "/Settings/60", uuid: PERM_UUID, id: `miroli-permanent-${HOME_UUID}` });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "normal");
  assert.equal(result.permanentActive, false);
  assert.equal((await adapter.getStatus()).connectOutcome, null, "no false connected");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
});

test("F3-M: retry is blocked before reconciliation completes; entry reconciles before listen()", async () => {
  const client = new FakeClient();
  const adapter = startupAdapter(client);
  assertConnectBlocked(adapter);
  const entry = await readFile(new URL("../../helper/service/helper-entry.js", import.meta.url), "utf8");
  const reconcileIdx = entry.indexOf("reconcileStartupOnce()");
  const listenIdx = entry.indexOf(".listen()");
  assert.ok(reconcileIdx > 0 && listenIdx > reconcileIdx,
    "helper-entry awaits reconciliation before opening the Unix socket");
});

test("F3-promoted: activated temp is promoted at startup and reports connected", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/90", uuid: OLD_UUID, id: `miroli-setup-${OLD_UUID}` });
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "promoted");
  assert.equal(result.promoted.outcome, "connected");
  assert.equal(result.promoted.tempDeleted, true);
  assert.ok(!client.profiles.has("/Settings/90"), "temp gone after promotion");
  assert.ok([...client.profiles.values()].some((p) => p.connection.id.startsWith("miroli-permanent-")),
    "permanent profile created by promotion");
  assert.equal((await adapter.getStatus()).connectOutcome, "connected");
});

test("F3-promoted-blocked: activated temp without a promoter (radio disabled) fails closed, temp kept", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/90", uuid: OLD_UUID, id: `miroli-setup-${OLD_UUID}` });
  const adapter = startupAdapter(client, { enableTryConnect: false });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.ok(client.profiles.has("/Settings/90"), "unverifiable-promotion temp left untouched");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

// --- F3-R1 strict wlan0 device confirmation ----------------------------------

test("F3-R1: empty device list fails closed before any deletion or activation", async () => {
  const client = new FakeClient();
  client.getDevices = async () => [];
  client.presetActive({ connection: "/Settings/50", uuid: AP_UUID, id: "miroli-setup-ap" });
  await assert.rejects(reconcileStartup({ client, expectedApUuid: AP_UUID, setupTriggered: true }),
    (e) => e.code === "wifi_device_not_found" && e.stage === "find-device");
  assert.equal(client.mutations().length, 0, "no deletion/activation without confirmed device");
  assert.ok(client.profiles.has("/Settings/90"), "temp kept");
});

test("F3-R1: wlan0 absent (other interfaces only) fails closed", async () => {
  const client = new FakeClient();
  client.getDevices = async () => [
    { path: "/Devices/1", interfaceName: "eth0", deviceType: 2, state: 100, mode: 2 },
    { path: "/Devices/2", interfaceName: "wlan1", deviceType: 2, state: 100, mode: 2 },
  ];
  await assert.rejects(reconcileStartup({ client, expectedApUuid: AP_UUID }),
    (e) => e.code === "wifi_device_not_found");
  assert.equal(client.mutations().length, 0);
  assert.ok(client.profiles.has("/Settings/90"));
});

test("F3-R1: wlan0 with wrong deviceType is not a confirmed Wi-Fi device", async () => {
  const client = new FakeClient();
  client.getDevices = async () => [
    { path: "/Devices/3", interfaceName: "wlan0", deviceType: 1, state: 100, mode: null },
  ];
  client.presetActive({ connection: "/Settings/1", uuid: HOME_UUID, id: "netplan-home" });
  await assert.rejects(reconcileStartup({ client, expectedApUuid: AP_UUID }),
    (e) => e.code === "wifi_device_not_found");
  assert.equal(client.mutations().length, 0, "STA on unconfirmed device is never accepted/deleted around");
  assert.ok(client.profiles.has("/Settings/90"));
});

test("F3-R1: active AP/STA on a foreign device path is not confirmed without the right device path", async () => {
  const client = new FakeClient();
  client.presetActive({ connection: "/Settings/50", uuid: AP_UUID, id: "miroli-setup-ap" });
  // Move the (only) active connection off /Devices/3 (the fake's wlan0 path).
  for (const rec of client.actives.values()) rec.devices = ["/Devices/99"];
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  // AP on the wrong device cannot be verified: no "failed" outcome claimed.
  assert.notEqual((await adapter.getStatus()).connectOutcome, "failed");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  assert.ok(result.action === "idle" || result.action === "reconciliation-failed");
});

test("F3-R1: correct wlan0 keeps previous successful startup behaviour", async () => {
  const client = new FakeClient(); // getDevices: wlan0, deviceType 2, /Devices/3
  const adapter = startupAdapter(client);
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.ok(!client.profiles.has("/Settings/90"), "verified temp still deleted with confirmed device");
});

// --- F3-R2 separate startup block, explicit successful re-check ---------------

test("F3-R2: transient NM failure blocks connect; successful re-check releases only the startup block", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  const realList = client.listProfilePaths.bind(client);
  let nmDown = true;
  client.listProfilePaths = async () => { if (nmDown) throw new Error("NM temporarily unavailable"); return realList(); };
  const adapter = startupAdapter(client);
  const first = await adapter.reconcileStartupOnce();
  assert.equal(first.action, "reconciliation-failed");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assert.equal(client.mutations().length, 0, "no cleanup while NM facts are unavailable");

  nmDown = false;
  const second = await adapter.reconcileStartupOnce();
  assert.equal(second.action, "idle");
  assert.equal((await adapter.getStatus()).connectOutcome, null, "startup placeholder outcome cleared by successful re-check");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true },
    "connect allowed again after confirmed safe state");
  await adapter.waitForCurrentAttempt().catch(() => {});
});

test("F3-R2: re-check that fails again keeps connect blocked", async () => {
  const client = new FakeClient();
  client.listProfilePaths = async () => { throw new Error("NM still unavailable"); };
  const adapter = startupAdapter(client);
  assert.equal((await adapter.reconcileStartupOnce()).action, "reconciliation-failed");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.reconcileStartupOnce()).action, "reconciliation-failed");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assert.equal(client.mutations().length, 0);
});

test("F3-R2: ordinary recovery_failed latch survives startup reconciliation (never cleared)", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  client.profiles.delete("/Settings/90");
  let n = 0;
  // No setupAp configured: a failed attempt with a temp profile cannot run AP
  // recovery, so it ends recovery_failed and latches the ordinary block.
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true, requireStartupReconciliation: true,
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => `r2-uuid-${++n}` },
  });
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assertConnectBlocked(adapter);
  // Explicit startup re-check must be a no-op for outcome and latch.
  assert.equal((await adapter.reconcileStartupOnce()).action, "already-reconciled");
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed", "confirmed ordinary outcome not lost");
  assertConnectBlocked(adapter);
});

test("F3-R2: repeat call after clean success changes neither outcome nor block state", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  client.profiles.set("/Settings/60", permanentProfile(PERM_UUID));
  client.presetActive({ connection: "/Settings/60", uuid: PERM_UUID, id: `miroli-permanent-${PERM_UUID}` });
  const adapter = startupAdapter(client);
  await adapter.reconcileStartupOnce();
  assert.equal((await adapter.getStatus()).connectOutcome, "connected");
  assert.equal((await adapter.reconcileStartupOnce()).action, "already-reconciled");
  assert.equal((await adapter.getStatus()).connectOutcome, "connected");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
});

// --- Stage 4J (D9): NetworkManager startup readiness + bounded retry ---------

/** Deterministic clock/sleep for startup-readiness tests. */
function fakeClock(start = 1_000) {
  const clock = { now: start, sleeps: [] };
  clock.nowFn = () => clock.now;
  clock.sleep = async (ms) => { clock.sleeps.push(ms); clock.now += ms; };
  return clock;
}

/** NmDbusUnavailableError carrying a typed dbus-next style cause, as the real client produces. */
function nmDbusError(errorName) {
  const cause = new Error(errorName);
  cause.name = "DBusError";
  cause.type = errorName;
  cause.reply = { errorName };
  return new NmDbusUnavailableError("NetworkManager is unavailable", { cause });
}

function nmUnavailable() {
  return nmDbusError("org.freedesktop.DBus.Error.ServiceUnknown");
}

test("D9-1: NetworkManager available immediately — reconciliation runs exactly once", async () => {
  const client = new FakeClient();
  let probes = 0;
  let deviceReads = 0;
  client.getVersion = async () => { probes += 1; return "1.52"; };
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => { deviceReads += 1; return realDevices(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: { sleep: clock.sleep, now: clock.nowFn, readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100 },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.equal(result.attempts, 1);
  assert.equal(probes, 1, "one readiness probe");
  assert.equal(deviceReads, 1, "reconciliation executed once (one device read per attempt)");
  assert.deepEqual(clock.sleeps, [], "no waiting when NM is ready at once");
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"]);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
});

test("D9-2: NetworkManager appears after several probes — Helper waits, then startup proceeds", async () => {
  const client = new FakeClient();
  let probes = 0;
  client.getVersion = async () => {
    probes += 1;
    if (probes < 3) throw nmUnavailable();
    return "1.52";
  };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: { sleep: clock.sleep, now: clock.nowFn, readinessTimeoutMs: 5_000, readinessPollIntervalMs: 250 },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.equal(probes, 3);
  assert.deepEqual(clock.sleeps, [250, 250], "bounded poll intervals between probes");
  // No mutation happened before readiness (probes are read-only): the only
  // mutation overall is the verified temp deletion during reconciliation.
  assert.deepEqual(client.mutations().map((c) => c.m), ["delete"]);
  assert.ok(client.profiles.has("/Settings/91"), "lookalike profile untouched");
});

test("D9-3: NetworkManager never appears before the deadline — fail-closed, no reconciliation, no mutation", async () => {
  const client = new FakeClient();
  let probes = 0;
  let lists = 0;
  client.getVersion = async () => { probes += 1; throw nmUnavailable(); };
  const realList = client.listProfilePaths.bind(client);
  client.listProfilePaths = async () => { lists += 1; return realList(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 300, readinessPollIntervalMs: 100, probeTimeoutMs: 50,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(result.errorCode, "network_manager_unavailable");
  assert.equal(result.attempts, 0, "no reconciliation attempted without NM readiness");
  assert.ok(probes >= 3, "probed repeatedly until the deadline");
  assert.ok(clock.sleeps.every((ms) => ms <= 100), "poll sleeps bounded by the poll interval");
  assert.equal(lists, 0, "reconciliation never started");
  assert.equal(client.mutations().length, 0, "no deletion/activation without NM facts");
  assert.ok(client.profiles.has("/Settings/90"), "temp left untouched, not deleted blindly");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("D9-4: first reconciliation fails transiently, bounded retry succeeds — no unauthorized mutation", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  const realList = client.listProfilePaths.bind(client);
  let lists = 0;
  client.listProfilePaths = async () => {
    lists += 1;
    if (lists === 1) throw nmUnavailable();
    return realList();
  };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 1_000,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.equal(result.attempts, 2);
  assert.deepEqual(clock.sleeps, [1_000], "one bounded retry delay");
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"],
    "verified temp deleted exactly once across attempts");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "Setup AP never activated");
  assert.ok(client.profiles.has("/Settings/91"), "foreign lookalike kept");
  assert.ok(client.profiles.has("/Settings/1"), "user profile kept");
  assert.ok(client.profiles.has("/Settings/50"), "AP profile kept");
  assert.equal((await adapter.getStatus()).connectOutcome, null);
});

test("D9-5: all reconciliation attempts fail transiently — stays startup-blocked, bounded try count", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  let lists = 0;
  client.listProfilePaths = async () => { lists += 1; throw nmUnavailable(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 500,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(result.attempts, 3);
  assert.equal(lists, 3, "exactly maxAttempts reconciliation tries, no infinite loop");
  assert.deepEqual(clock.sleeps, [500, 1_000], "bounded doubling delays between attempts");
  assert.equal(client.mutations().length, 0);
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("D9-6: permanent errors are not retried (ambiguous AP, anchor, timeout, permanent-May-remain)", async () => {
  // Classifier contract (whitelist, fail-closed default).
  assert.equal(isTransientStartupReconciliationError(nmUnavailable()), true,
    "ServiceUnknown (NM name has no owner yet) is confirmed unavailability");
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.DBus.Error.NameHasNoOwner")), true);
  assert.equal(isTransientStartupReconciliationError(nmDbusError(DBUS_UNKNOWN_OBJECT_ERROR)), true,
    "the NM object itself is not on the bus yet");
  // Stage 4J-R1: the NmDbusUnavailableError wrapper alone proves nothing —
  // NmDbusClient wraps almost any D-Bus failure into it. Only confirmed
  // unavailability names are transient; everything else fails closed.
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.DBus.Error.AccessDenied")), false,
    "AccessDenied is permanent, not NM-still-starting");
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.DBus.Error.UnknownMethod")), false,
    "UnknownMethod is permanent");
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.DBus.Error.InvalidArgs")), false);
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.DBus.Error.NoReply")), false,
    "NoReply is an unknown outcome, not confirmed unavailability");
  assert.equal(isTransientStartupReconciliationError(nmDbusError("org.freedesktop.NetworkManager.UnknownConnection")), false);
  assert.equal(isTransientStartupReconciliationError(new NmDbusUnavailableError("no typed name")), false,
    "a wrapper without a typed D-Bus name proves nothing");
  assert.equal(isTransientStartupReconciliationError({ code: "network_manager_unavailable" }), false,
    "the bare code without a confirmed D-Bus name is not transient");
  assert.equal(isTransientStartupReconciliationError(new SetupApError("wifi_device_not_found", "x")), true);
  assert.equal(isTransientStartupReconciliationError(new SetupApError("setup_ap_ambiguous", "x")), false);
  assert.equal(isTransientStartupReconciliationError(new SetupApError("setup_ap_unavailable", "x")), false);
  assert.equal(isTransientStartupReconciliationError(new SetupApError("temp_profile_mismatch", "x")), false);
  assert.equal(isTransientStartupReconciliationError(new Error("plain")), false);
  const timedOut = nmUnavailable();
  timedOut.callTimeout = true;
  assert.equal(isTransientStartupReconciliationError(timedOut), false, "timed-out calls are never blindly retried");
  const mayRemain = new Error("x");
  mayRemain.code = "permanent_creation_outcome_unknown";
  mayRemain.permanentMayRemain = true;
  assert.equal(isTransientStartupReconciliationError(mayRemain), false, "possibly-remaining permanent candidate: no retry");

  // Behavioural: an ambiguous AP-shaped active connection fails closed after
  // exactly one reconciliation attempt despite retry budget being available.
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  client.presetActive({ connection: "/Settings/50", uuid: FOREIGN_ID_UUID, id: "miroli-setup-ap" });
  let deviceReads = 0;
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => { deviceReads += 1; return realDevices(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 100,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(result.errorCode, "setup_ap_ambiguous");
  assert.equal(result.attempts, 1, "permanent error: no pointless retries");
  assert.equal(deviceReads, 1, "getDevices called by exactly one reconciliation attempt");
  assert.deepEqual(clock.sleeps, [], "no retry delays spent");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  assertConnectBlocked(adapter);
});

test("D9-7: concurrent reconciliation calls share one in-flight run (never parallel)", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  let deviceReads = 0;
  let releaseLists;
  const gate = new Promise((resolve) => { releaseLists = resolve; });
  const realList = client.listProfilePaths.bind(client);
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => { deviceReads += 1; return realDevices(); };
  client.listProfilePaths = async () => { await gate; return realList(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: { sleep: clock.sleep, now: clock.nowFn, readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100 },
  });
  const first = adapter.reconcileStartupOnce();
  const second = adapter.reconcileStartupOnce();
  releaseLists();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.action, "idle");
  assert.strictEqual(r2, r1, "concurrent callers observe the same single run");
  assert.equal(deviceReads, 1, "reconciliation body executed once, not in parallel");
});

test("D9-8: successful reconciliation is not re-run on a later call", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  let deviceReads = 0;
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => { deviceReads += 1; return realDevices(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: { sleep: clock.sleep, now: clock.nowFn, readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100 },
  });
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  assert.equal(deviceReads, 1);
  assert.equal((await adapter.reconcileStartupOnce()).action, "already-reconciled");
  assert.equal(deviceReads, 1, "no second reconciliation after clean success");
  assert.equal(client.mutations().filter((c) => c.m === "delete").length, 1);
});

test("D9-9/10: at final startup failure the socket service still answers read-only status, connect stays blocked", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  client.listProfilePaths = async () => { throw nmUnavailable(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 2, retryDelayMs: 10,
    },
  });
  assert.equal((await adapter.reconcileStartupOnce()).action, "reconciliation-failed");
  // The Unix socket opens after startup failure (entry order is covered by
  // F3-M); the service over it must keep answering read-only status while
  // refusing connect — the preserved fail-closed contract.
  const service = new HelperService({ adapter });
  const request = (requestId, operation, payload = {}) => Buffer.from(JSON.stringify({
    version: 2, requestId, deviceEpoch: null, operation, payload,
  }));
  const statusReply = JSON.parse(await service.handle(request("11111111-1111-4111-8111-111111111111", "get-status")));
  assert.equal(statusReply.ok, true);
  assert.equal(statusReply.result.connectOutcome, "recovery_failed");
  assert.equal(statusReply.result.available, true);
  const connectReply = JSON.parse(await service.handle(request(
    "22222222-2222-4222-8222-222222222222", "try-connect",
    { ssid: "HomeNet", password: "secret-home-pw", security: "WPA2-PSK" },
  )));
  assert.equal(connectReply.ok, false);
  assert.equal(connectReply.error.code, "connect_busy", "connect blocked until a successful reconciliation");
  assert.equal(client.mutations().length, 0, "no mutation slipped through");
});

test("D9-11: transient-failure recovery does not clear an ordinary retry-blocked latch", async () => {
  const client = new FakeClient({ tempBehavior: "wrong" });
  client.profiles.delete("/Settings/90");
  client.getVersion = async () => "1.52";
  const clock = fakeClock();
  let n = 0;
  // No setupAp: a failed attempt with a temp profile ends recovery_failed
  // and latches the ordinary F5/F6 block. Startup reconciliation (even a
  // successful bounded retry sequence) must never clear that latch.
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true, requireStartupReconciliation: true,
    startupOptions: { sleep: clock.sleep, now: clock.nowFn, readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100 },
    tryConnectOptions: { timeoutMs: 2000, pollIntervalMs: 1, uuidFactory: () => `d9-uuid-${++n}` },
  });
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.reconcileStartupOnce()).action, "already-reconciled");
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed", "ordinary latch survives startup re-checks");
  assertConnectBlocked(adapter);
});

test("D9-readiness: a hanging readiness probe is bounded by probeTimeoutMs and does not hang startup", async () => {
  const client = new FakeClient();
  let probes = 0;
  client.getVersion = async () => {
    probes += 1;
    if (probes === 1) return new Promise(() => {}); // never settles
    return "1.52";
  };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100, probeTimeoutMs: 20,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle", "startup proceeded after the bounded probe timed out and NM answered");
  assert.ok(probes >= 2);
});

test("D9-anchor: unreadable anchor is permanent — one attempt, fail-closed, no mutation before anchor check", async () => {
  const client = new FakeClient();
  client.getVersion = async () => "1.52";
  let lists = 0;
  const realList = client.listProfilePaths.bind(client);
  client.listProfilePaths = async () => { lists += 1; return realList(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    setupAp: { anchorPath: "/nonexistent/miroli-setup-ap-uuid" },
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 100,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(result.errorCode, "setup_ap_unavailable");
  assert.equal(result.attempts, 1, "anchor failure is permanent: no retries");
  assert.equal(lists, 0, "reconciliation body never ran without a trusted anchor");
  assert.equal(client.mutations().length, 0);
  assertConnectBlocked(adapter);
});

// --- Stage 4J-R1: Setup AP lookup errors are never swallowed as "absent" ----

test("D9-R1: genuine absence of the Setup AP profile stays null and reconciles idle", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/50");
  assert.equal(await findSetupApProfile(client, AP_UUID), null, "absent profile is a plain null");
  const result = await reconcileStartup({ client, expectedApUuid: AP_UUID });
  assert.equal(result.action, "idle");
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"],
    "only the verified temp was deleted");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "no AP activation on absence alone");
});

test("D9-R1: a NetworkManager read error during AP lookup propagates instead of becoming idle", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  const realList = client.listProfilePaths.bind(client);
  let lists = 0;
  // 1st list: temp scan; 2nd list: findSetupApProfile — NM drops out there.
  client.listProfilePaths = async () => {
    lists += 1;
    if (lists === 2) throw nmUnavailable();
    return realList();
  };
  await assert.rejects(
    reconcileStartup({ client, expectedApUuid: AP_UUID }),
    (e) => e.code === "network_manager_unavailable",
    "the lookup error must surface, not be swallowed into ap=null → idle",
  );
  assert.equal(client.mutations().length, 0, "nothing deleted or activated on unverified state");
  assert.ok(client.profiles.has("/Settings/50"), "AP profile untouched");
});

test("D9-R1: transient AP-lookup error retries the whole reconciliation and then succeeds", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  client.getVersion = async () => "1.52";
  const realList = client.listProfilePaths.bind(client);
  let lists = 0;
  client.listProfilePaths = async () => {
    lists += 1;
    if (lists === 2) throw nmUnavailable();
    return realList();
  };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 700,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle");
  assert.equal(result.attempts, 2, "first attempt failed at AP lookup; bounded retry re-read NM facts");
  assert.deepEqual(clock.sleeps, [700]);
  assert.equal(client.mutations().length, 0, "no deletion/activation around the unverified lookup");
  assert.ok(client.profiles.has("/Settings/50"), "AP profile kept");
  assert.equal((await adapter.getStatus()).connectOutcome, null);
});

test("D9-R1: permanent AP-lookup error (AccessDenied) fails closed without retries or mutations", async () => {
  const client = new FakeClient();
  client.profiles.delete("/Settings/90");
  client.getVersion = async () => "1.52";
  const realList = client.listProfilePaths.bind(client);
  let lists = 0;
  client.listProfilePaths = async () => {
    lists += 1;
    if (lists === 2) throw nmDbusError("org.freedesktop.DBus.Error.AccessDenied");
    return realList();
  };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 5_000, readinessPollIntervalMs: 100,
      maxAttempts: 3, retryDelayMs: 700,
    },
  });
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "reconciliation-failed");
  assert.equal(result.errorCode, "network_manager_unavailable");
  assert.equal(result.attempts, 1, "AccessDenied is permanent: no retries (classified by D-Bus name, not wrapper)");
  assert.deepEqual(clock.sleeps, [], "no retry delay spent");
  assert.equal(client.mutations().length, 0, "no profile deleted, Setup AP not activated");
  assert.ok(client.profiles.has("/Settings/50"), "AP profile intact");
  assert.ok(client.profiles.has("/Settings/1"), "user profile intact");
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

// --- D10: recovery after NetworkManager (re)appearance -----------------------

/**
 * FakeClient upgraded with the watch/close surface of NmDbusClient:
 * `available` gates the readiness probe, `close()` simulates dropping
 * the bus + cached proxies (and bumps a generation counter so tests can
 * prove no pre-close read happens after recovery), and the captured
 * watch callback simulates a NameOwnerChanged for NM.
 */
function watchableClient(clientOptions = {}) {
  const client = new FakeClient(clientOptions);
  const state = {
    available: false,
    closeCalls: 0,
    generation: 0,
    watchCallback: null,
    deviceGenerations: [],
    lists: 0,
  };
  client.getVersion = async () => {
    if (!state.available) throw nmUnavailable();
    return "1.52";
  };
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => {
    state.deviceGenerations.push(state.generation);
    return realDevices();
  };
  const realList = client.listProfilePaths.bind(client);
  client.listProfilePaths = async () => { state.lists += 1; return realList(); };
  client.watchNmRestarts = (callback) => {
    state.watchCallback = callback;
    return () => { if (state.watchCallback === callback) state.watchCallback = null; };
  };
  client.close = () => { state.closeCalls += 1; state.generation += 1; };
  return { client, state };
}

function d10Adapter(client, logs = null) {
  const clock = fakeClock();
  return startupAdapter(client, {
    logger: logs ? { info: (msg) => logs.push(msg), warn: () => {}, error: () => {}, debug: () => {} } : null,
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 300, readinessPollIntervalMs: 100, probeTimeoutMs: 50,
    },
  });
}

function reconciliationsCompleted(logs) {
  return logs.filter((m) => m === "startup reconciliation complete").length;
}

test("D10-1: NM appears after the initial readiness deadline — fresh client, forced re-reconciliation clears the block", async () => {
  const { client, state } = watchableClient();
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  const first = await adapter.reconcileStartupOnce();
  assert.equal(first.action, "reconciliation-failed");
  assert.equal(first.attempts, 0, "initial deadline expired without NM");
  assertConnectBlocked(adapter);

  state.available = true;
  const recovered = await adapter.onNetworkManagerReappeared();
  assert.equal(recovered.action, "idle");
  assert.equal(state.closeCalls, 1, "stale bus/proxies dropped exactly once");
  assert.ok(state.watchCallback, "watch re-subscribed on the fresh bus");
  assert.ok(!client.profiles.has("/Settings/90"), "verified temp deleted by the recovery reconciliation");
  assert.ok(client.profiles.has("/Settings/91"), "foreign lookalike still kept");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "NM appearance alone never activates the Setup AP");
  assert.equal((await adapter.getStatus()).connectOutcome, null);
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await adapter.waitForCurrentAttempt().catch(() => {});
});

test("D10-2: NM restarted mid-run — watch callback recovers and no pre-restart proxy generation is read afterwards", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  const readsBefore = state.deviceGenerations.length;
  assert.ok(state.deviceGenerations.every((g) => g === 0));

  const listsBefore = state.lists;
  state.watchCallback(); // simulated NameOwnerChanged for NM
  for (let i = 0; i < 100 && state.lists === listsBefore; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  // Let the recovery run settle without triggering another one.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.closeCalls, 1, "watch callback triggered exactly one recovery");
  assert.ok(state.lists > listsBefore, "forced reconciliation ran to completion");
  assert.ok(state.deviceGenerations.slice(readsBefore).every((g) => g === 1),
    "every device read after recovery uses the fresh client generation");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "NM restart alone never activates the Setup AP");
});

test("D10-3: repeated (re)appearance signals coalesce — recovery and reconciliation never run in parallel", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();
  const readsBefore = state.deviceGenerations.length;

  const [a, b] = await Promise.all([
    adapter.onNetworkManagerReappeared(),
    adapter.onNetworkManagerReappeared(),
  ]);
  assert.equal(a, b, "concurrent callers share the single recovery run");
  assert.equal(state.closeCalls, 1, "client reset exactly once");
  assert.equal(state.deviceGenerations.length - readsBefore, 1,
    "exactly one forced reconciliation attempt (one strict device read per attempt)");
});

test("D10-4: NM stays unavailable after reappearance — bounded wait, fail-closed latch preserved", async () => {
  const { client, state } = watchableClient();
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "reconciliation-failed");

  const recovered = await adapter.onNetworkManagerReappeared();
  assert.equal(recovered.action, "reconciliation-failed");
  assert.equal(recovered.attempts, 0, "readiness deadline again bounded: no reconciliation attempted");
  assert.equal(state.closeCalls, 1);
  assert.ok(state.watchCallback, "watch still armed for the next appearance");
  assert.equal(client.mutations().length, 0, "no deletion/activation without NM facts");
  assert.ok(client.profiles.has("/Settings/90"), "temp left untouched, not deleted blindly");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0);
  assertConnectBlocked(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("D10-5: NM restart with a working home STA is normal operation — AP not activated, retryable", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  client.presetActive({ connection: "/Settings/1", uuid: HOME_UUID, id: "netplan-home" });
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "normal");

  const recovered = await adapter.onNetworkManagerReappeared();
  assert.equal(recovered.action, "normal");
  assert.equal(recovered.permanentActive, false);
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0, "Setup AP never activated by an NM restart");
  assert.equal((await adapter.getStatus()).connectOutcome, null);
});

test("D10-6: adapter close() unsubscribes the watch, closes the client, and stops further recovery", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const adapter = d10Adapter(client);
  const stop = adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();
  const listsBefore = state.lists;

  adapter.close();
  assert.equal(state.watchCallback, null, "watch unsubscribed on close");
  assert.equal(state.closeCalls, 1, "D-Bus client closed on shutdown");
  adapter.close();
  assert.equal(state.closeCalls, 2, "close is safe to call again (client close is idempotent)");

  assert.deepEqual(await adapter.onNetworkManagerReappeared(), { action: "closed" });
  assert.equal(state.lists, listsBefore, "no reconciliation after close");
  stop(); // the entry-point unsubscribe stays safe after adapter close
});

test("D10 loss immediately retires facts without recovery, replacement rejects a stale pass", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();
  const first = (await adapter.getFacts()).nmGeneration;
  const notify = state.watchCallback;
  let settled = 0, invalidations = 0;
  adapter.setOnNmRecoverySettled(() => { settled++; }, () => { invalidations++; });
  const lists = state.lists;
  const devices = client.getDevices.bind(client);
  let release;
  client.getDevices = () => new Promise(resolve => { release = () => resolve(devices()); });
  const read = adapter.getStatus();
  notify({ oldOwner: ":1.2", newOwner: "" });
  assert.equal(invalidations, 1);
  release();
  await assert.rejects(read, { code: "network_manager_unavailable" });
  await assert.rejects(adapter.getFacts(), { code: "network_manager_unavailable" });
  assertConnectBlocked(adapter);
  assert.equal(state.lists, lists);
  assert.equal(settled, 0);
  assert.equal(state.watchCallback, notify);

  release = null;
  notify({ oldOwner: "", newOwner: ":1.3" });
  await until(() => release, "first recovery entered device read");
  const completed = reconciliationsCompleted(logs);
  notify({ oldOwner: ":1.3", newOwner: ":1.4" });
  assert.equal(invalidations, 3);
  assertConnectBlocked(adapter);
  client.getDevices = devices;
  release();
  await until(() => settled === 1, "latest owner reconciled");
  assert.equal(reconciliationsCompleted(logs), completed + 1);
  const facts = await adapter.getFacts();
  assert.equal(facts.nmGeneration, first + 3);
  assert.equal(facts.startupBlocked, false);
  assert.equal(client.mutations().filter(c => c.m === "activate").length, 0);
  adapter.close();
  notify({ oldOwner: ":1.4", newOwner: "" });
  assert.equal(invalidations, 3);
});

test("D10 loss during startup blocks late success until a fresh owner appears", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const adapter = d10Adapter(client);
  let release;
  client.getVersion = () => new Promise(resolve => { release = resolve; });
  const startup = adapter.reconcileStartupOnce();
  await until(() => release, "startup probe entered");
  state.watchCallback({ oldOwner: ":1.1", newOwner: "" });
  release("1.52");
  assert.equal((await startup).action, "reconciliation-failed");
  assert.equal(state.lists, 0);
  assertConnectBlocked(adapter);
  client.getVersion = async () => "1.52";
  let settled = false;
  adapter.setOnNmRecoverySettled(() => { settled = true; });
  state.watchCallback({ oldOwner: "", newOwner: ":1.2" });
  await until(() => settled, "new owner reconciled");
  assert.equal((await adapter.getFacts()).startupBlocked, false);
  adapter.close();
});

// --- D10-R1: deferred forced reconciliation (signal must not be lost) --------

/** Poll a condition on the real timer without depending on fake-clock sleeps. */
async function until(condition, label) {
  for (let i = 0; i < 200; i += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`condition never became true: ${label}`);
}

/**
 * One forced reconciliation attempt reads the profile list twice
 * (reconcileStartup's own scan + findSetupApProfile). Counting lists
 * therefore counts forced attempts.
 */
const LISTS_PER_RECONCILE_ATTEMPT = 2;

test("D10-R1-1: NM restart during an active connect — signal latched, exactly one forced reconciliation after the attempt completes", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");

  // Hold the attempt inside its AP security verification.
  let releaseVerify;
  const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });
  let verifyEntered = false;
  const realProps = client.getAccessPointProps.bind(client);
  client.getAccessPointProps = async (...args) => {
    verifyEntered = true;
    await verifyGate;
    return realProps(...args);
  };
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }), { accepted: true });
  await until(() => verifyEntered, "attempt entered security verification");
  const reconciliationsAtSignal = reconciliationsCompleted(logs);

  const deferred = await adapter.onNetworkManagerReappeared();
  assert.equal(deferred.action, "reconciliation-deferred");
  assert.equal(state.closeCalls, 1, "client was reset for the fresh NM incarnation");
  assert.equal(reconciliationsCompleted(logs), reconciliationsAtSignal,
    "no reconciliation ran while the attempt owned the client");
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "connect_busy", "attempt still holding the busy slot");

  releaseVerify();
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "network_manager_unavailable" });
  await until(() => reconciliationsCompleted(logs) > reconciliationsAtSignal, "deferred reconciliation ran");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(reconciliationsCompleted(logs) - reconciliationsAtSignal, 1,
    "exactly one deferred forced reconciliation after the attempt released the client");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0,
    "pre-restart security verification cannot authorize activation on the new owner");
  const status = await adapter.getStatus();
  assert.equal(status.connecting, false);
  assert.notEqual(status.connectOutcome, "recovery_failed");
});

test("D10-R1-2: NM restart during AP recovery — deferred reconciliation runs once recovery settles, AP restored by recovery itself", async () => {
  const { client, state } = watchableClient({ tempBehavior: "wrong" });
  state.available = true;
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  client.profiles.delete("/Settings/90"); // consumed by the initial reconciliation baseline

  // Gate only the AP activation performed by AP recovery.
  let releaseAp;
  const apGate = new Promise((resolve) => { releaseAp = resolve; });
  let apGateEntered = false;
  const realActivate = client.activateConnection.bind(client);
  client.activateConnection = async (path) => {
    if (client.profiles.get(path)?.connection?.id === "miroli-setup-ap" && !apGateEntered) {
      apGateEntered = true;
      await apGate;
    }
    return realActivate(path);
  };

  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "wrong-pw-123456" }), { accepted: true });
  await until(() => apGateEntered, "AP recovery entered its activation");
  assert.ok(adapter.waitForCurrentRecovery(), "AP recovery is running");
  const listsAtSignal = state.lists;

  const deferred = await adapter.onNetworkManagerReappeared();
  assert.equal(deferred.action, "reconciliation-deferred");
  assert.equal(state.lists, listsAtSignal, "no reconciliation while attempt+recovery own the client");

  releaseAp();
  await adapter.waitForCurrentRecovery();
  await until(() => state.lists >= listsAtSignal + LISTS_PER_RECONCILE_ATTEMPT, "deferred reconciliation ran");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.lists - listsAtSignal, LISTS_PER_RECONCILE_ATTEMPT,
    "exactly one deferred forced reconciliation after attempt+recovery completed");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 2,
    "temp activation + recovery AP activation; deferred reconciliation added none");
  assert.equal((await adapter.getStatus()).connectOutcome, "failed",
    "confirmed AP recovery outcome preserved (ap-active reconciliation reports failed)");
});

test("D10-R1-3: several NM signals during one active attempt coalesce into one deferred reconciliation", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();

  let releaseVerify;
  const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });
  let verifyEntered = false;
  const realProps = client.getAccessPointProps.bind(client);
  client.getAccessPointProps = async (...args) => {
    verifyEntered = true;
    await verifyGate;
    return realProps(...args);
  };
  adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" });
  await until(() => verifyEntered, "attempt entered security verification");
  const reconciliationsAtSignal = reconciliationsCompleted(logs);

  assert.equal((await adapter.onNetworkManagerReappeared()).action, "reconciliation-deferred");
  assert.equal((await adapter.onNetworkManagerReappeared()).action, "reconciliation-deferred");
  if (state.watchCallback) state.watchCallback();
  await new Promise((resolve) => setTimeout(resolve, 10));

  releaseVerify();
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "network_manager_unavailable" });
  await until(() => reconciliationsCompleted(logs) > reconciliationsAtSignal, "deferred reconciliation ran");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(reconciliationsCompleted(logs) - reconciliationsAtSignal, 1,
    "multiple signals during one attempt produced exactly one forced reconciliation");
});

test("D10-R1-4: shutdown cancels a latched deferred reconciliation — nothing runs after close", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();

  let releaseVerify;
  const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });
  let verifyEntered = false;
  const realProps = client.getAccessPointProps.bind(client);
  client.getAccessPointProps = async (...args) => {
    verifyEntered = true;
    await verifyGate;
    return realProps(...args);
  };
  adapter.tryConnect({ ssid: "HomeNet", password: "secret-home-pw" });
  await until(() => verifyEntered, "attempt entered security verification");

  assert.equal((await adapter.onNetworkManagerReappeared()).action, "reconciliation-deferred");
  const reconciliationsAtClose = reconciliationsCompleted(logs);
  adapter.close();
  assert.equal(state.watchCallback, null, "watch unsubscribed at shutdown");

  releaseVerify();
  await adapter.waitForCurrentAttempt().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reconciliationsCompleted(logs), reconciliationsAtClose,
    "no deferred reconciliation after shutdown");
});

// --- D10-R2: trailing-edge NM signal during the recovery reconciliation ------

test("D10-R2-1: signals during the recovery reconciliation itself latch exactly one trailing forced pass", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  const reconciliationsBaseline = reconciliationsCompleted(logs);

  // Gate the first fact read (strict device list) of the recovery pass, so
  // the extra signals provably arrive while that reconciliation is running.
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let gateEntered = false;
  let gateArmed = true;
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => {
    if (gateArmed) { gateArmed = false; gateEntered = true; await gate; }
    return realDevices();
  };

  state.watchCallback(); // signal 1: starts the recovery run
  await until(() => gateEntered, "recovery reconciliation entered its fact reads");
  const inFlight = adapter.onNetworkManagerReappeared(); // signal 2 (direct entry, same run)
  state.watchCallback(); // signal 3 via the re-subscribed watch
  state.watchCallback(); // signal 4: coalesces onto the same trailing latch

  releaseGate();
  const recovered = await inFlight;
  assert.equal(recovered.action, "idle");
  assert.equal(reconciliationsCompleted(logs) - reconciliationsBaseline, 2,
    "exactly one trailing forced reconciliation after the interrupted pass");
  assert.equal(state.closeCalls, 2, "one client reset per recovery pass, never in parallel");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0,
    "trailing reconciliation never activates the Setup AP");
  assert.ok(state.watchCallback, "watch still armed after the trailing pass");
});

test("D10-R2-2: a signal during the trailing pass latches one further pass, sequentially", async () => {
  const { client, state } = watchableClient();
  state.available = true;
  const logs = [];
  const adapter = d10Adapter(client, logs);
  adapter.startNmRestartWatch();
  assert.equal((await adapter.reconcileStartupOnce()).action, "idle");
  const reconciliationsBaseline = reconciliationsCompleted(logs);

  // Gate the device reads of the first two recovery passes (one read per
  // pass); the third pass runs ungated.
  let recoveryReads = 0;
  const releases = [];
  const realDevices = client.getDevices.bind(client);
  client.getDevices = async () => {
    recoveryReads += 1;
    if (recoveryReads <= 2) await new Promise((resolve) => releases.push(resolve));
    return realDevices();
  };

  state.watchCallback(); // signal 1: pass 1
  await until(() => recoveryReads >= 1, "pass 1 entered its fact reads");
  const inFlight = adapter.onNetworkManagerReappeared(); // signal during pass 1 -> trailing pass 2
  releases.shift()();
  await until(() => recoveryReads >= 2, "pass 2 entered its fact reads");
  state.watchCallback(); // signal during pass 2 -> trailing pass 3
  releases.shift()();

  const recovered = await inFlight;
  assert.equal(recovered.action, "idle");
  assert.equal(reconciliationsCompleted(logs) - reconciliationsBaseline, 3,
    "pass 1 + one trailing pass per latched signal, strictly sequential");
  assert.equal(state.closeCalls, 3, "one client reset per recovery pass");
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0,
    "no trailing reconciliation activates the Setup AP");
});

// --- Stage 4K-F-R1: watch re-registration after a failed initial AddMatch ----

/**
 * FakeClient whose watchNmRestarts registrations are settled manually by
 * the test: each call records its callback and returns a promise the
 * test resolves (with an unsubscribe spy) or rejects. NetworkManager
 * itself is available (readiness probe passes), mirroring the production
 * sequence where the bus exists but the first AddMatch fails.
 */
function controllableWatchClient() {
  const { client, state } = watchableClient();
  state.available = true;
  const watch = { calls: 0, callbacks: [], pending: [], unsubscribed: 0 };
  client.watchNmRestarts = (callback) => {
    watch.calls += 1;
    watch.callbacks.push(callback);
    return new Promise((resolve, reject) => {
      watch.pending.push({
        resolve: () => resolve(() => { watch.unsubscribed += 1; }),
        reject,
      });
    });
  };
  return { client, state, watch };
}

function addMatchBoom() {
  return Object.assign(new Error("AddMatch boom"), { code: "network_manager_unavailable" });
}

test("4K-F-R1-1: failed initial AddMatch is retried automatically once NM is available (production sequence)", async () => {
  const logs = [];
  const { client, state, watch } = controllableWatchClient();
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    logger: {
      info: () => {}, debug: () => {}, error: () => {},
      warn: (...items) => logs.push(items.join(" ")),
    },
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 300, readinessPollIntervalMs: 100, probeTimeoutMs: 50,
    },
  });

  // Production order: watch first, reconciliation immediately after —
  // the first registration is still pending when reconciliation starts.
  adapter.startNmRestartWatch();
  assert.equal(watch.calls, 1, "initial registration attempt started");
  const reconciling = adapter.reconcileStartupOnce();

  watch.pending[0].reject(addMatchBoom());
  await until(() => watch.calls >= 2, "automatic retry registration started without another reconcile call");
  assert.equal(watch.calls, 2, "exactly one automatic retry from the latched request");
  assert.match(logs.join("\n"), /could not watch for NetworkManager restarts/u,
    "the initial failure stays diagnosable");

  watch.pending[1].resolve(); // replacement registration confirms
  assert.equal((await reconciling).action, "idle", "startup reconciliation itself was unaffected");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watch.calls, 2, "successful retry does not register again");

  // The retried watcher is the live one: its signal drives normal D10 recovery.
  watch.callbacks[1]();
  await until(() => state.closeCalls >= 1, "retried watcher triggered NM recovery");
  assert.equal(watch.unsubscribed, 1, "recovery unsubscribed the retried watch before re-subscribing");
  assert.equal(watch.calls, 3, "recovery re-subscribes exactly once");
  watch.pending[2].resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 0,
    "NM (re)appearance alone never activates the Setup AP");
});

test("4K-F-R1-2: successful initial registration never re-registers (no duplicate AddMatch/callback)", async () => {
  const { client, watch } = controllableWatchClient();
  const adapter = d10Adapter(client);

  adapter.startNmRestartWatch();
  const reconciling = adapter.reconcileStartupOnce();
  watch.pending[0].resolve();
  assert.equal((await reconciling).action, "idle");
  await new Promise((resolve) => setImmediate(resolve));

  adapter.startNmRestartWatch(); // redundant explicit starts...
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce(); // ...and a repeat reconciliation entry
  assert.equal(client.profiles.has("/Settings/91"), true);
  assert.equal(watch.calls, 1, "installed watch is reused; no second registration");
  assert.equal(watch.callbacks.length, 1, "exactly one live callback");
});

test("4K-F-R1-3: parallel installation requests share the single in-flight registration", async () => {
  const { client, watch } = controllableWatchClient();
  const adapter = d10Adapter(client);

  adapter.startNmRestartWatch();
  adapter.startNmRestartWatch();
  const [a, b] = await Promise.all([
    Promise.resolve(adapter.reconcileStartupOnce()),
    Promise.resolve(adapter.reconcileStartupOnce()),
    Promise.resolve().then(() => adapter.startNmRestartWatch()),
  ].map((p) => p.catch(() => null)));
  assert.equal(watch.calls, 1, "parallel starts/reconciles created no duplicate registration");
  assert.ok(a?.action || b?.action, "callers still completed");

  watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watch.calls, 1, "settling the shared registration installed exactly one watch");
  assert.equal(watch.callbacks.length, 1);
});

test("4K-F-R1-4: repeated registration failures stay bounded (no infinite retry loop)", async () => {
  const logs = [];
  const { client, state } = watchableClient();
  state.available = true;
  let watchCalls = 0;
  client.watchNmRestarts = async () => { watchCalls += 1; throw addMatchBoom(); };
  const clock = fakeClock();
  const adapter = startupAdapter(client, {
    logger: {
      info: () => {}, debug: () => {}, error: () => {},
      warn: (...items) => logs.push(items.join(" ")),
    },
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 300, readinessPollIntervalMs: 100, probeTimeoutMs: 50,
    },
  });

  adapter.startNmRestartWatch();
  const result = await adapter.reconcileStartupOnce();
  assert.equal(result.action, "idle", "watch failure never blocks or fails startup reconciliation");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const settledCalls = watchCalls;
  assert.ok(settledCalls >= 1 && settledCalls <= 3,
    `bounded attempts only (initial + latched/readiness retry), got ${settledCalls}`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(watchCalls, settledCalls, "no further attempts without a new real opportunity");
  assert.match(logs.join("\n"), /could not watch for NetworkManager restarts/u,
    "failures remain diagnosable in the log");
});

test("4K-F-R1-5: shutdown during a pending retry leaves no subscription, callback or retry behind", async () => {
  // (a) Close while the automatic retry registration is in flight.
  const { client, state, watch } = controllableWatchClient();
  const adapter = d10Adapter(client);
  adapter.startNmRestartWatch();
  const reconciling = adapter.reconcileStartupOnce();
  watch.pending[0].reject(addMatchBoom());
  await until(() => watch.calls >= 2, "retry registration in flight");
  adapter.close();
  assert.equal(state.closeCalls, 1, "adapter close reached the client");

  watch.pending[1].resolve(); // late confirmation of the stopped attempt
  await reconciling.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watch.unsubscribed, 1, "late-arriving unsubscribe is invoked immediately, not stored");
  assert.equal(watch.calls, 2, "no further registration after shutdown");

  const closeCallsAfterClose = state.closeCalls;
  watch.callbacks[1](); // a stale callback firing after shutdown is inert
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.closeCalls, closeCallsAfterClose, "stale callback triggers no recovery after close");
  assert.deepEqual(await adapter.onNetworkManagerReappeared(), { action: "closed" });

  // (b) Close while the INITIAL registration is pending, then it rejects:
  // the latched retry request must not survive shutdown.
  const second = controllableWatchClient();
  const adapter2 = d10Adapter(second.client);
  adapter2.startNmRestartWatch();
  const reconciling2 = adapter2.reconcileStartupOnce();
  adapter2.close();
  second.watch.pending[0].reject(addMatchBoom());
  await reconciling2.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(second.watch.calls, 1, "rejection after shutdown triggers no retry registration");
  assert.equal(second.watch.unsubscribed, 0, "no subscription was ever installed");
});

// --- Stage 4N-R1: positive watcher-registration observability ----------------

/**
 * Capturing logger that preserves warn/info ordering, so tests can prove
 * a historical registration failure followed by the one factual success
 * confirmation ("NetworkManager restart watcher registered").
 */
function watcherLogCapture() {
  const events = [];
  return {
    events,
    logger: {
      info: (msg) => events.push(`info:${msg}`),
      warn: (...items) => events.push(`warn:${items.join(" ")}`),
      error: () => {}, debug: () => {},
    },
    registeredCount() {
      return events.filter((e) => e === "info:NetworkManager restart watcher registered").length;
    },
  };
}

function watcherObservabilityAdapter(client, logger) {
  const clock = fakeClock();
  return startupAdapter(client, {
    logger,
    startupOptions: {
      sleep: clock.sleep, now: clock.nowFn,
      readinessTimeoutMs: 300, readinessPollIntervalMs: 100, probeTimeoutMs: 50,
    },
  });
}

test("4N-R1-1: successful AddMatch logs exactly one confirmed registration", async () => {
  const { client, watch } = controllableWatchClient();
  const capture = watcherLogCapture();
  const adapter = watcherObservabilityAdapter(client, capture.logger);

  adapter.startNmRestartWatch();
  watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(watch.calls, 1, "one registration attempt");
  assert.equal(capture.registeredCount(), 1,
    "exactly one success confirmation after the async registration completed");
});

test("4N-R1-2: failed first registration then successful retry logs warning before registered", async () => {
  const { client, watch } = controllableWatchClient();
  const capture = watcherLogCapture();
  const adapter = watcherObservabilityAdapter(client, capture.logger);

  adapter.startNmRestartWatch();
  const reconciling = adapter.reconcileStartupOnce(); // production order: latches the retry
  watch.pending[0].reject(addMatchBoom());
  await until(() => watch.calls >= 2, "automatic retry registration started");
  watch.pending[1].resolve();
  assert.equal((await reconciling).action, "idle", "startup reconciliation itself was unaffected");
  await new Promise((resolve) => setImmediate(resolve));

  const warnIndex = capture.events.findIndex(
    (e) => e.startsWith("warn:") && e.includes("could not watch for NetworkManager restarts"));
  const registeredIndex = capture.events.findIndex(
    (e) => e === "info:NetworkManager restart watcher registered");
  assert.ok(warnIndex >= 0, "historical first failure stays diagnosable");
  assert.ok(registeredIndex > warnIndex,
    "the later factual confirmation supersedes the historical failure");
  assert.equal(capture.registeredCount(), 1, "exactly one confirmation for the retried subscription");
});

test("4N-R1-3: failed retry leaves no registered confirmation", async () => {
  const { client, watch } = controllableWatchClient();
  const capture = watcherLogCapture();
  const adapter = watcherObservabilityAdapter(client, capture.logger);

  adapter.startNmRestartWatch();
  const reconciling = adapter.reconcileStartupOnce();
  // Reject the initial attempt and every bounded retry attempt that the
  // existing 4K-F/-R1 machinery legitimately starts, until none remain.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const pending = watch.pending[attempt];
    if (!pending) break;
    pending.reject(addMatchBoom());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await reconciling.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(capture.registeredCount(), 0,
    "no success confirmation when every registration attempt failed");
  assert.ok(capture.events.some(
    (e) => e.startsWith("warn:") && e.includes("could not watch for NetworkManager restarts")),
  "failures remain diagnosable");
});

test("4N-R1-4: pending registration promise never logs registered prematurely", async () => {
  const { client, watch } = controllableWatchClient();
  const capture = watcherLogCapture();
  const adapter = watcherObservabilityAdapter(client, capture.logger);

  adapter.startNmRestartWatch();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(watch.calls, 1, "registration still in flight");
  assert.equal(capture.registeredCount(), 0,
    "pending AddMatch must not produce a success confirmation");

  watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(capture.registeredCount(), 1, "confirmation appears only after factual completion");
});

test("4N-R1-5: shutdown or stale generation never logs a false registered", async () => {
  // (a) Adapter closed while the registration is pending; late resolve.
  const first = controllableWatchClient();
  const captureA = watcherLogCapture();
  const adapterA = watcherObservabilityAdapter(first.client, captureA.logger);
  adapterA.startNmRestartWatch();
  adapterA.close();
  first.watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureA.registeredCount(), 0,
    "late confirmation after shutdown is not logged as registered");
  assert.equal(first.watch.unsubscribed, 1, "the late unsubscribe is still invoked immediately");

  // (b) Watch stopped (generation superseded) while pending; late resolve.
  const second = controllableWatchClient();
  const captureB = watcherLogCapture();
  const adapterB = watcherObservabilityAdapter(second.client, captureB.logger);
  adapterB.startNmRestartWatch();
  adapterB.stopNmRestartWatch();
  second.watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureB.registeredCount(), 0,
    "confirmation from a stale generation is not logged as registered");
  assert.equal(second.watch.unsubscribed, 1, "the stale unsubscribe is still invoked immediately");
});

test("4N-R1-6: repeated registration requests do not duplicate the confirmation", async () => {
  const { client, watch } = controllableWatchClient();
  const capture = watcherLogCapture();
  const adapter = watcherObservabilityAdapter(client, capture.logger);

  adapter.startNmRestartWatch();
  adapter.startNmRestartWatch(); // duplicate while pending: shared attempt
  adapter.startNmRestartWatch();
  watch.pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await adapter.reconcileStartupOnce();
  adapter.startNmRestartWatch(); // duplicates after installation: no-ops
  adapter.startNmRestartWatch();
  await adapter.reconcileStartupOnce();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(watch.calls, 1, "one subscription, one registration attempt");
  assert.equal(watch.callbacks.length, 1, "exactly one live callback");
  assert.equal(capture.registeredCount(), 1,
    "exactly one confirmation for the single installed subscription");
});
