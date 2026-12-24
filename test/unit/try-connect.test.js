import test from "node:test";
import assert from "node:assert/strict";
import { Variant } from "dbus-next";
import {
  TryConnector, TryConnectError, buildConnectionSettings, isOwnTempProfile,
  FLAG_IN_MEMORY, FLAG_TO_DISK,
} from "../../helper/network/try-connect.js";
import { NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import {
  wrapDbusSettings, NmDbusUnavailableError, isUnknownObjectError, dbusErrorNameOf,
  DBUS_UNKNOWN_OBJECT_ERROR,
} from "../../helper/network/nm-dbus-client.js";

/** Typed dbus-next style error: name/reply carry the wire name, message does not matter. */
function dbusError(type, text = "bus error") {
  const error = new Error(text);
  error.name = "DBusError";
  error.type = type;
  error.text = text;
  error.reply = { errorName: type };
  return error;
}

const OLD_UUID = "11111111-1111-4111-8111-111111111111";
const FOREIGN_UUID_IN_ID = "22222222-2222-4222-8222-222222222222";
const HOME_UUID = "33333333-3333-4333-8333-333333333333";
const AP_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function settingsFor({ id, uuid, ssid = "HomeNet", type = "802-11-wireless" }) {
  return {
    connection: { id, uuid, type, autoconnect: false },
    "802-11-wireless": { ssid: Buffer.from(ssid, "utf8"), mode: "infrastructure" },
    "802-11-wireless-security": { "key-mgmt": "wpa-psk" },
  };
}

class FakeNmClient {
  constructor({ tempBehavior = "ok", permanentBehavior = "ok", throwOnPermanentCreate = false, holdActivation = false, failPermanentDelete = false, failTempDeleteAfterPermanent = false, tempMismatchAfterPermanent = false, withApProfile = false, hangOn = null, latePermanentCreateMs = 0, hangPermanentCreate = false } = {}) {
    this.failPermanentDelete = failPermanentDelete;
    this.failTempDeleteAfterPermanent = failTempDeleteAfterPermanent;
    this.tempMismatchAfterPermanent = tempMismatchAfterPermanent;
    this.withApProfile = withApProfile;
    this.permanentCreated = false;
    this.hangOn = hangOn;
    this.latePermanentCreateMs = latePermanentCreateMs;
    this.hangPermanentCreate = hangPermanentCreate;
    this.calls = [];
    this.profiles = new Map([
      ["/Settings/90", settingsFor({ id: `miroli-setup-${OLD_UUID}`, uuid: OLD_UUID, ssid: "OldNet" })],
      // Lookalike: id suffix != connection.uuid, so the triple check must refuse it.
      ["/Settings/91", settingsFor({ id: `miroli-setup-${FOREIGN_UUID_IN_ID}`, uuid: HOME_UUID, ssid: "HomeNet" })],
      ["/Settings/1", { connection: { id: "netplan-home", uuid: HOME_UUID, type: "802-11-wireless" }, "802-11-wireless": { ssid: Buffer.from("HomeNet") } }],
      // Opt-in Setup AP profile for adapter AP-recovery scenarios.
      ...(withApProfile ? [["/Settings/50", {
        connection: { id: "miroli-setup-ap", uuid: AP_UUID, type: "802-11-wireless" },
        "802-11-wireless": { ssid: Buffer.from("Miroli-Setup-TEST"), mode: "ap" },
        ipv4: { method: "shared" },
      }]] : []),
    ]);
    this.tempBehavior = tempBehavior;
    this.permanentBehavior = permanentBehavior;
    this.throwOnPermanentCreate = throwOnPermanentCreate;
    this.holdActivation = holdActivation;
    this.releaseActivation = null;
    this.nextPath = 100;
    this.nextActive = 50;
    this.actives = new Map();
    this.pollCounts = new Map();
  }
  mutations() { return this.calls.filter((c) => ["add", "activate", "delete"].includes(c.m)); }
  async listProfilePaths() { this.calls.push({ m: "list" }); return [...this.profiles.keys()]; }
  async getProfileSettings(path) {
    this.calls.push({ m: "settings", path });
    const settings = this.profiles.get(path);
    // After promotion, the temp profile readback no longer matches the
    // attempt (different SSID): step 7 must refuse to delete it and report
    // tempDeleted=false instead of deleting blindly.
    if (this.tempMismatchAfterPermanent && this.permanentCreated && settings
      && String(settings.connection?.id ?? "").startsWith("miroli-setup-")) {
      return { ...settings, "802-11-wireless": { ...settings["802-11-wireless"], ssid: Buffer.from("OtherNet") } };
    }
    return settings;
  }
  async deleteConnection(path) {
    this.calls.push({ m: "delete", path });
    if (this.failPermanentDelete && String(this.profiles.get(path)?.connection?.id ?? "").startsWith("miroli-permanent-")) {
      throw new Error("delete-boom");
    }
    // Step-7 temp deletion fails only after promotion created the permanent
    // profile (preclean deletions of leftover temps still succeed).
    if (this.failTempDeleteAfterPermanent && this.permanentCreated
      && String(this.profiles.get(path)?.connection?.id ?? "").startsWith("miroli-setup-")) {
      throw new Error("temp-delete-boom");
    }
    this.profiles.delete(path);
  }
  async getActiveConnections() { return []; }
  async getAccessPointPaths() { return ["/AP/1"]; }
  async getAccessPointProps() {
    return { ssidBytes: Buffer.from("HomeNet"), strength: 80, flags: 1, wpaFlags: 0, rsnFlags: 0x100 };
  }
  async getDevices() {
    if (this.hangOn === "getDevices") return new Promise(() => {});
    this.calls.push({ m: "devices" });
    return [{ path: "/Devices/3", interfaceName: "wlan0", deviceType: 2, state: 100, mode: 2 }];
  }
  async addConnection2(settings, flags) {
    const isPermanent = settings.connection.id.startsWith("miroli-permanent-");
    if (isPermanent && this.throwOnPermanentCreate) throw new Error("create-permanent-boom");
    if (isPermanent && this.hangPermanentCreate) await new Promise(() => {});
    if (isPermanent && this.latePermanentCreateMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latePermanentCreateMs));
    }
    if (isPermanent) this.permanentCreated = true;
    const path = `/Settings/${this.nextPath++}`;
    this.calls.push({ m: "add", path, flags, id: settings.connection.id, uuid: settings.connection.uuid, autoconnect: settings.connection.autoconnect });
    this.profiles.set(path, settings);
    return { path, result: {} };
  }
  async activateConnection(connPath) {
    this.calls.push({ m: "activate", path: connPath });
    this.activateCount = (this.activateCount ?? 0) + 1;
    if (this.holdActivation && this.activateCount === 1) {
      await new Promise((resolve) => { this.releaseActivation = resolve; });
    }
    const settings = this.profiles.get(connPath);
    const isPermanent = settings.connection.id.startsWith("miroli-permanent-");
    const isAp = settings.connection.id === "miroli-setup-ap";
    const path = `/ActiveConnection/${this.nextActive++}`;
    this.actives.set(path, {
      connection: connPath, uuid: settings.connection.uuid,
      // AP activations always succeed in the fake, independent of the
      // temp-attempt behavior that is under test.
      behavior: isAp ? "ok" : isPermanent ? this.permanentBehavior : this.tempBehavior,
    });
    return path;
  }
  async getActiveConnection(path) {
    if (this.hangOn === "getActiveConnection") return new Promise(() => {});
    const rec = this.actives.get(path);
    const n = (this.pollCounts.get(path) ?? 0) + 1;
    this.pollCounts.set(path, n);
    const base = { path, connection: rec.connection, uuid: rec.uuid, devices: ["/Devices/3"] };
    if (rec.behavior === "object-gone") {
      if (n < 2) return { ...base, state: 1, ipv4Addresses: [] };
      // Real NM 1.52 behaviour: the object is removed, not left at Deactivated.
      this.actives.delete(path);
      throw new NmDbusUnavailableError("NetworkManager properties is unavailable",
        { cause: dbusError(DBUS_UNKNOWN_OBJECT_ERROR, "No such object") });
    }
    if (rec.behavior === "dbus-error") {
      if (n < 2) return { ...base, state: 1, ipv4Addresses: [] };
      const error = new Error("properties unavailable (transient)");
      error.code = "network_manager_unavailable";
      throw error;
    }
    if (rec.behavior === "wrong-password") return { ...base, state: 4, ipv4Addresses: [] };
    if (rec.behavior === "no-ipv4") return { ...base, state: 2, ipv4Addresses: [] };
    if (rec.behavior === "timeout") return { ...base, state: 1, ipv4Addresses: [] };
    if (n < 2) return { ...base, state: 1, ipv4Addresses: [] };
    return { ...base, state: 2, ipv4Addresses: [{ address: "192.168.1.50", prefix: 24 }] };
  }
}

function makeConnector(client, uuids = ["attempt-uuid-1", "perm-uuid-1"]) {
  let i = 0;
  return new TryConnector({
    client, timeoutMs: 60, pollIntervalMs: 1,
    uuidFactory: () => uuids[i++] ?? `uuid-${i}`,
  });
}

// --- Gate 3 Stage 4B (F5/F6) adapter helpers ---------------------------------

const FOREGROUND = { ssid: "HomeNet", password: "pw-123456" };

function makeAdapter(client, { setupAp = null, timeoutMs = 5000, uuids = [] } = {}) {
  let i = 0;
  return new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    ...(setupAp ? { setupAp } : {}),
    tryConnectOptions: {
      timeoutMs, pollIntervalMs: 1,
      uuidFactory: () => uuids[i++] ?? `uuid-${i}`,
    },
  });
}

const FAST_RESTORE = { pauseMs: 1, waitTimeoutMs: 1000, pollIntervalMs: 1 };
const apSetup = (extra = {}) => ({ expectedApUuid: AP_UUID, restoreOptions: FAST_RESTORE, ...extra });

/** Wait until the adapter's busy slot is released (outcome already recorded). */
async function waitForAdapterIdle(adapter) {
  for (let n = 0; n < 5000 && adapter.waitForCurrentAttempt() !== null; n += 1) {
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal(adapter.waitForCurrentAttempt(), null, "busy slot must be released");
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const apActivations = (client) =>
  client.mutations().filter((c) => c.m === "activate" && c.path === "/Settings/50");

test("happy path: exact 7-step order, temp deleted only last, foreign profiles untouched", async () => {
  const client = new FakeNmClient();
  const result = await makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" });

  assert.equal(result.outcome, "connected");
  assert.equal(result.attemptUuid, "attempt-uuid-1");
  assert.equal(result.permanentUuid, "perm-uuid-1");
  assert.equal(result.ipv4Address, "192.168.1.50");
  assert.equal(result.tempDeleted, true);

  const muts = client.mutations();
  assert.deepEqual(muts.map((c) => c.m), ["delete", "add", "activate", "add", "activate", "delete"]);
  // Pre-clean deletes only the old temp; the lookalike and the real home profile survive.
  assert.equal(muts[0].path, "/Settings/90");
  const deletedPaths = muts.filter((c) => c.m === "delete").map((c) => c.path);
  assert.ok(!deletedPaths.includes("/Settings/91"), "foreign lookalike must never be deleted");
  assert.ok(!deletedPaths.includes("/Settings/1"), "existing home profile must never be deleted");
  // Temp creation parameters.
  assert.equal(muts[1].flags, FLAG_IN_MEMORY);
  assert.equal(muts[1].id, "miroli-setup-attempt-uuid-1");
  assert.equal(muts[1].autoconnect, false);
  // Permanent creation: separate profile, new UUID, autoconnect on.
  assert.equal(muts[3].flags, FLAG_TO_DISK);
  assert.equal(muts[3].uuid, "perm-uuid-1");
  assert.equal(muts[3].autoconnect, true);
  // Temp deletion is the very last mutation, after permanent activation.
  assert.equal(muts.at(-1).m, "delete");
  assert.equal(deletedPaths.at(-1), muts[1].path, "last delete targets the temp profile created first");
  assert.ok(client.profiles.has("/Settings/91"));
  assert.ok(client.profiles.has("/Settings/1"));
});

test("wrong password: temp activation deactivates, no permanent created, temp kept for AP recovery", async () => {
  const client = new FakeNmClient({ tempBehavior: "wrong-password" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "wrong-pw-123" }),
    (e) => e instanceof TryConnectError && e.stage === "activate-temp" && e.code === "connection_failed",
  );
  const muts = client.mutations();
  assert.equal(muts.filter((c) => c.m === "add").length, 1, "only the temp profile was created");
  assert.deepEqual(muts.filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"]);
});

test("Gate 1C regression: ActiveConnection object vanishes mid-activation (UnknownObject)", async () => {
  const client = new FakeNmClient({ tempBehavior: "object-gone" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "wrong-pw-123" }),
    (e) => {
      assert.equal(e instanceof TryConnectError, true);
      assert.equal(e.code, "connection_failed");
      assert.equal(e.stage, "activate-temp");
      assert.equal(e.activeConnectionGone, true);
      assert.ok(e.tempPath, "tempPath preserved for recovery");
      assert.equal(e.attemptUuid, "attempt-uuid-1");
      assert.equal(e.cause?.objectGone, true);
      return true;
    },
  );
  // The fake really removed the object (not merely left it Deactivated).
  assert.equal(client.actives.size, 0);
  const muts = client.mutations();
  assert.equal(muts.filter((c) => c.m === "add").length, 1, "only the temp profile was created");
  assert.deepEqual(muts.filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"],
    "connector itself does not delete temp; adapter recovery owns that");
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept for AP recovery");
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "no permanent profile");
});

test("undefined D-Bus read error is not relabelled as gone/deactivated, but keeps tempPath", async () => {
  const client = new FakeNmClient({ tempBehavior: "dbus-error" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => {
      assert.equal(e.code, "network_manager_unavailable", "original code preserved, not connection_failed");
      assert.equal(e.stage, "activate-temp");
      assert.equal(e.activeConnectionGone, undefined);
      assert.ok(e.tempPath, "tempPath preserved so recovery can fail closed visibly");
      assert.equal(e.attemptUuid, "attempt-uuid-1");
      assert.ok(e.cause);
      return true;
    },
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept; connector never deletes it");
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "no permanent profile");
});

test("UnknownObject classification is typed (cause/reply/type), never message text", () => {
  assert.equal(isUnknownObjectError(dbusError(DBUS_UNKNOWN_OBJECT_ERROR)), true);
  assert.equal(isUnknownObjectError(new NmDbusUnavailableError("properties is unavailable",
    { cause: dbusError(DBUS_UNKNOWN_OBJECT_ERROR) })), true);
  assert.equal(isUnknownObjectError(new Error("wrapper", { cause: dbusError(DBUS_UNKNOWN_OBJECT_ERROR) })), true);
  assert.equal(dbusErrorNameOf(dbusError(DBUS_UNKNOWN_OBJECT_ERROR)), DBUS_UNKNOWN_OBJECT_ERROR);
  // Other wire errors and plain message text are NOT evidence of disappearance.
  assert.equal(isUnknownObjectError(dbusError("org.freedesktop.DBus.Error.NoReply", "timeout")), false);
  assert.equal(isUnknownObjectError(new NmDbusUnavailableError("NetworkManager properties is unavailable",
    { cause: dbusError("org.freedesktop.DBus.Error.ServiceUnknown") })), false);
  assert.equal(isUnknownObjectError(new Error("org.freedesktop.DBus.Error.UnknownObject mentioned in text")), false);
  assert.equal(isUnknownObjectError(new Error("boom")), false);
  assert.equal(isUnknownObjectError(null), false);
  const unavailable = new NmDbusUnavailableError("x", { cause: dbusError(DBUS_UNKNOWN_OBJECT_ERROR) });
  assert.equal(unavailable.objectGone, true);
  assert.equal(unavailable.dbusErrorName, DBUS_UNKNOWN_OBJECT_ERROR);
});

test("no IPv4 after activation: ipv4_not_obtained, temp kept, no permanent", async () => {
  const client = new FakeNmClient({ tempBehavior: "no-ipv4" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "ipv4_not_obtained" && e.stage === "activate-temp",
  );
  assert.equal(client.mutations().filter((c) => c.m === "add").length, 1);
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"]);
});

test("activation timeout: activation_timeout, temp kept", async () => {
  const client = new FakeNmClient({ tempBehavior: "timeout" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "activation_timeout",
  );
  assert.deepEqual(client.mutations().filter((c) => c.m === "delete").map((c) => c.path), ["/Settings/90"]);
});

test("permanent activation fails: candidate deleted, temp NOT deleted", async () => {
  const client = new FakeNmClient({ permanentBehavior: "wrong-password" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.stage === "activate-permanent" && Boolean(e.permanentPath) && Boolean(e.tempPath),
  );
  const deleted = client.mutations().filter((c) => c.m === "delete").map((c) => c.path);
  assert.equal(deleted[0], "/Settings/90"); // pre-clean only
  assert.equal(deleted.length, 2); // + permanent candidate cleanup
  assert.notEqual(deleted[1], deleted[0]);
  assert.ok(client.profiles.has(deleted[1]) === false, "candidate removed from NM");
  // Temp profile still exists (stage-4 AP recovery will delete it first).
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept for AP recovery");
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "candidate gone");
});

test("permanent creation throws: wrapped stage create-permanent, temp kept", async () => {
  const client = new FakeNmClient({ throwOnPermanentCreate: true });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e instanceof TryConnectError && e.stage === "create-permanent",
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"));
});

test("candidate delete failure is surfaced: permanent may remain, temp kept", async () => {
  const client = new FakeNmClient({ permanentBehavior: "wrong-password", failPermanentDelete: true });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => {
      assert.equal(e.code, "permanent_candidate_cleanup_failed");
      assert.equal(e.permanentMayRemain, true);
      assert.ok(e.permanentPath, "permanent path reported");
      assert.equal(e.cause?.message, "delete-boom");
      assert.equal(e.promotionError?.stage, "activate-permanent");
      return true;
    },
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.some((id) => id.startsWith("miroli-permanent-")), "candidate indeed still present");
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp still kept");
});

test("overall deadline bounds a hanging D-Bus call (getDevices)", async () => {
  const client = new FakeNmClient({ hangOn: "getDevices" });
  const started = Date.now();
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "attempt_timeout" && e.stage === "find-device",
  );
  assert.ok(Date.now() - started < 2000, "attempt must not hang past the deadline");
});

test("overall deadline bounds a hanging poll, mapped to activation_timeout", async () => {
  const client = new FakeNmClient({ hangOn: "getActiveConnection" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "activation_timeout" && e.stage === "activate-temp",
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept");
});

test("ordinary candidate cleanup still runs after the overall deadline expires", async () => {
  // Permanent activation never completes: the overall deadline expires inside
  // the permanent wait. Cleanup must still delete the candidate (grace window)
  // instead of being short-circuited by the already-passed deadline.
  const client = new FakeNmClient({ permanentBehavior: "timeout" });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => e.code === "activation_timeout" && e.stage === "activate-permanent",
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "candidate deleted despite expired deadline");
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept for AP recovery");
});

test("late AddConnection2(TO_DISK) success after deadline is deleted by compensation", async () => {
  // Permanent creation takes 90ms: past the 60ms deadline, within the grace window:
  // the profile appears in NM only after the timeout error has been decided.
  const client = new FakeNmClient({ latePermanentCreateMs: 90 });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => {
      assert.equal(e.code, "attempt_timeout");
      assert.ok(e.permanentPath, "late-created permanent path is reported, not lost");
      return true;
    },
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(!remainingIds.some((id) => id.startsWith("miroli-permanent-")), "late permanent must be deleted");
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept for AP recovery");
  assert.ok(
    client.mutations().filter((c) => c.m === "delete").some((c) => c.path !== "/Settings/90"),
    "compensation delete was issued for the late profile",
  );
});

test("undeletable late permanent: permanent_candidate_cleanup_failed with permanentMayRemain", async () => {
  const client = new FakeNmClient({ latePermanentCreateMs: 90, failPermanentDelete: true });
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => {
      assert.equal(e.code, "permanent_candidate_cleanup_failed");
      assert.equal(e.permanentMayRemain, true);
      assert.ok(e.permanentPath);
      assert.equal(e.cause?.message, "delete-boom");
      assert.equal(e.promotionError?.code, "attempt_timeout");
      return true;
    },
  );
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.some((id) => id.startsWith("miroli-permanent-")), "candidate indeed remains");
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp still kept");
});

test("never-settling AddConnection2(TO_DISK): bounded grace, outcome explicitly unknown", async () => {
  const client = new FakeNmClient({ hangPermanentCreate: true });
  const started = Date.now();
  await assert.rejects(
    makeConnector(client).run({ ssid: "HomeNet", password: "secret-home-pw" }),
    (e) => {
      assert.equal(e.code, "permanent_creation_outcome_unknown");
      assert.equal(e.permanentOutcomeUnknown, true);
      assert.equal(e.permanentMayRemain, true);
      assert.equal(e.permanentPath, null);
      assert.equal(e.cause?.code, "attempt_timeout");
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000, "run() must not hang on the late result");
  const remainingIds = [...client.profiles.values()].map((s) => s.connection.id);
  assert.ok(remainingIds.includes("miroli-setup-attempt-uuid-1"), "temp kept");
});

test("isOwnTempProfile triple check incl. lookalike and SSID mismatch", () => {
  const good = settingsFor({ id: `miroli-setup-${OLD_UUID}`, uuid: OLD_UUID });
  assert.equal(isOwnTempProfile(good), true);
  assert.equal(isOwnTempProfile(good, { expectedUuid: OLD_UUID, expectedSsid: "HomeNet" }), true);
  assert.equal(isOwnTempProfile(settingsFor({ id: `miroli-setup-${OLD_UUID}`, uuid: HOME_UUID })), false);
  assert.equal(isOwnTempProfile(settingsFor({ id: `x-${OLD_UUID}`, uuid: OLD_UUID })), false);
  assert.equal(isOwnTempProfile({ ...good, connection: { ...good.connection, type: "802-3-ethernet" } }), false);
  assert.equal(isOwnTempProfile(good, { expectedUuid: "other" }), false);
  assert.equal(isOwnTempProfile(good, { expectedSsid: "OtherNet" }), false);
});

test("adapter tryConnect: disabled by default, mutex gives connect_busy, then completes", async () => {
  const disabled = new NetworkManagerDbusAdapter({ client: new FakeNmClient() });
  assert.throws(() => disabled.tryConnect({ ssid: "HomeNet", password: "pw" }), { code: "radio_mutations_disabled" });

  const client = new FakeNmClient({ holdActivation: true });
  let i = 0;
  const uuids = ["attempt-uuid-9", "perm-uuid-9"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { code: "connect_busy" });
  const done = adapter.waitForCurrentAttempt();
  for (let n = 0; n < 1000 && !client.releaseActivation; n += 1) await new Promise((r) => setTimeout(r, 1));
  assert.ok(client.releaseActivation, "first activation should be held by the fake");
  client.releaseActivation();
  const outcome = await done;
  assert.equal(outcome.outcome, "connected");
  assert.equal(adapter.waitForCurrentAttempt(), null);
});

test("adapter getStatus reports the terminal outcome only after full success; new attempt clears it", async () => {
  const client = new FakeNmClient();
  let i = 0;
  const uuids = ["outcome-attempt-1", "outcome-perm-1", "outcome-attempt-2", "outcome-perm-2"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  const first = adapter.waitForCurrentAttempt();
  // Immediately after reservation the attempt is still running (its polls
  // include real 1ms sleeps), so no outcome may be reported yet.
  let status = await adapter.getStatus();
  assert.equal(status.connectOutcome, null);
  assert.equal(status.connectGeneration, 1);
  const outcome = await first;
  assert.equal(outcome.outcome, "connected");
  assert.equal(outcome.tempDeleted, true);
  status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "connected");
  assert.equal(status.connectGeneration, 1);
  assert.equal(status.connecting, false);

  // A new attempt clears the previous outcome synchronously at reservation:
  // a generation-1 "connected" must never be reported for generation 2.
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  status = await adapter.getStatus();
  assert.equal(status.connectOutcome, null);
  assert.equal(status.connectGeneration, 2);
  await adapter.waitForCurrentAttempt();
  status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "connected");
  assert.equal(status.connectGeneration, 2);
});

test("adapter getStatus never reports connected on promotion or temp-cleanup failure", async () => {
  for (const [label, options] of [
    ["promotion failure", { throwOnPermanentCreate: true }],
    ["temp cleanup failure", { failTempDeleteAfterPermanent: true }],
  ]) {
    const client = new FakeNmClient(options);
    let i = 0;
    const uuids = [`${label}-attempt`, `${label}-perm`];
    const adapter = new NetworkManagerDbusAdapter({
      client, enableTryConnect: true,
      // No setupAp configured: after a temp profile existed, AP recovery
      // cannot even be launched, so the Setup AP state is unconfirmed and
      // F6 requires fail-closed recovery_failed (retry latched), not a
      // retryable plain "failed". (With a configured, confirmed recovery
      // the same failures report plain "failed" — see scenarios C/D below.)
      tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
    });
    assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true }, label);
    await assert.rejects(adapter.waitForCurrentAttempt(), undefined, label);
    await waitForAdapterIdle(adapter);
    const status = await adapter.getStatus();
    assert.equal(status.connectOutcome, "recovery_failed", label);
    assert.equal(status.connecting, false, label);
    assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { code: "connect_busy" }, label);
    assert.equal(
      [...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")),
      false, `${label}: no permanent profile may remain`,
    );
  }
});

test("adapter: tempDeleted=false is recovery_failed, retry latched, unverified temp left untouched", async () => {
  const client = new FakeNmClient({ tempMismatchAfterPermanent: true });
  let i = 0;
  const uuids = ["incomplete-attempt", "incomplete-perm"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    setupAp: { expectedApUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  const result = await adapter.waitForCurrentAttempt();
  // Connector semantics are unchanged: permanent is up, temp not deleted.
  assert.equal(result.outcome, "connected");
  assert.equal(result.tempDeleted, false);

  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed", "neither connected nor plain failed");
  assert.equal(status.connectGeneration, 1);
  assert.equal(status.connecting, false);
  assert.equal(status.apActive, false);

  // The unverified temp profile was NOT deleted and no foreign cleanup ran;
  // the permanent profile remains (no AP activation tore it down).
  const tempPath = client.mutations().find((c) => c.m === "add" && c.id === "miroli-setup-incomplete-attempt")?.path;
  assert.ok(tempPath, "temp profile was created");
  assert.ok(client.profiles.has(tempPath), "mismatched temp profile left untouched");
  assert.equal(client.mutations().filter((c) => c.m === "delete" && c.path === tempPath).length, 0);
  assert.ok([...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")));
  assert.equal(client.mutations().filter((c) => c.m === "activate").length, 2, "only temp+permanent activations, no blind AP activation");

  // Retry stays blocked and the blocked attempt does not clear the outcome.
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { code: "connect_busy" });
  const after = await adapter.getStatus();
  assert.equal(after.connectOutcome, "recovery_failed");
  assert.equal(after.connectGeneration, 1);
});

test("adapter: AP restore returning restored=false latches retryBlocked (connect_busy)", async () => {
  // Wrong temp password fails the attempt; recovery then aborts because the
  // trusted AP profile (anchored UUID) is not the one in NM: restoreSetupAp
  // throws, #recoverAfterFailure converts that to { restored: false }.
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  let i = 0;
  const uuids = ["restore-false-attempt", "restore-false-perm"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    setupAp: { expectedApUuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", restoreOptions: { pauseMs: 1, waitTimeoutMs: 100, pollIntervalMs: 1 } },
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt());
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, false);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed");
  assert.equal(status.connecting, false);
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { code: "connect_busy" });
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
});

test("adapter: AP restore throwing inside recovery latches retryBlocked (connect_busy)", async () => {
  // Recovery throws at device lookup (client blows up after the attempt):
  // restoreSetupAp's exception is converted to { restored: false } by
  // #recoverAfterFailure and must latch exactly like the restored:false
  // return — both funnel through recordOutcome("recovery_failed").
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  const realGetDevices = client.getDevices.bind(client);
  let deviceReads = 0;
  client.getDevices = async () => {
    deviceReads += 1;
    // Attempt-time reads (verify + connector) succeed; recovery-time reads fail.
    if (deviceReads > 2) throw new Error("device lookup boom");
    return realGetDevices();
  };
  let i = 0;
  const uuids = ["restore-throws-attempt", "restore-throws-perm"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: { pauseMs: 1, waitTimeoutMs: 100, pollIntervalMs: 1 } },
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt());
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, false);
  // Restore device reads so getStatus can report the recorded outcome.
  deviceReads = -1_000_000;
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed");
  assert.equal(status.connecting, false);
  assert.throws(() => adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { code: "connect_busy" });
});

test("adapter: confirmed AP recovery reports failed and retry stays allowed", async () => {
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  let i = 0;
  const uuids = ["recover-ok-attempt-1", "recover-ok-perm-1", "recover-ok-attempt-2", "recover-ok-perm-2"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    setupAp: { expectedApUuid: AP_UUID, restoreOptions: { pauseMs: 1, waitTimeoutMs: 1000, pollIntervalMs: 1 } },
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt());
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, true);
  let status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "failed");
  assert.equal(status.connectGeneration, 1);

  // Retry is accepted (and recovered the same way, without latching).
  assert.deepEqual(adapter.tryConnect({ ssid: "HomeNet", password: "pw-123456" }), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt());
  assert.equal((await adapter.waitForCurrentRecovery()).restored, true);
  status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "failed");
  assert.equal(status.connectGeneration, 2);
});

// --- Gate 3 Stage 4B, F5: permanent candidate cleanup ------------------------

test("F5-A: permanent_candidate_cleanup_failed (permanentMayRemain) is recovery_failed, retry blocked, no blind AP activation", async () => {
  const client = new FakeNmClient({ permanentBehavior: "wrong-password", failPermanentDelete: true, withApProfile: true });
  const adapter = makeAdapter(client, { setupAp: apSetup() });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => {
    assert.equal(e.code, "permanent_candidate_cleanup_failed");
    assert.equal(e.permanentMayRemain, true);
    return true;
  });
  await waitForAdapterIdle(adapter);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed", "not a retryable plain failed");
  assert.equal(status.connecting, false);
  assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });

  // The connector already attempted the candidate delete exactly once; the
  // adapter must not delete again by path/UUID and must not activate the AP
  // (a remaining active candidate could lose its Wi-Fi connection).
  const permanentPath = [...client.profiles.entries()]
    .find(([, s]) => s.connection.id.startsWith("miroli-permanent-"))?.[0];
  assert.ok(permanentPath, "candidate indeed still in NM");
  assert.equal(client.mutations().filter((c) => c.m === "delete" && c.path === permanentPath).length, 1);
  assert.equal(apActivations(client).length, 0, "no automatic Setup AP activation");
  assert.ok([...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-setup-uuid-1")),
    "temp left untouched (fail-closed, recovery skipped)");
});

test("F5-B: permanent_creation_outcome_unknown is recovery_failed, retry blocked, unverified profile never deleted", async () => {
  const client = new FakeNmClient({ hangPermanentCreate: true, withApProfile: true });
  const adapter = makeAdapter(client, { setupAp: apSetup(), timeoutMs: 60 });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => {
    assert.equal(e.code, "permanent_creation_outcome_unknown");
    assert.equal(e.permanentOutcomeUnknown, true);
    assert.equal(e.permanentMayRemain, true);
    assert.equal(e.permanentPath, null);
    return true;
  });
  await waitForAdapterIdle(adapter);
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed");
  assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });
  // No unverified permanent delete was issued (creation never settled, so
  // there is no verified path) and the AP was never activated blindly.
  assert.ok(![...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")));
  assert.equal(
    client.mutations().filter((c) => c.m === "delete" && c.path !== "/Settings/90").length, 0,
    "only the preclean delete ran",
  );
  assert.equal(apActivations(client).length, 0);
});

test("F5-C: permanent creation definitively throws (nothing created) keeps plain failed and retry allowed", async () => {
  const client = new FakeNmClient({ throwOnPermanentCreate: true, withApProfile: true });
  const adapter = makeAdapter(client, { setupAp: apSetup() });
  for (let round = 1; round <= 2; round += 1) {
    assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true }, `round ${round}`);
    await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "create-permanent");
    assert.equal((await adapter.waitForCurrentRecovery()).restored, true);
    const status = await adapter.getStatus();
    assert.equal(status.connectOutcome, "failed", `round ${round}: confirmed recovery, retryable`);
    assert.equal(status.connectGeneration, round);
  }
  assert.ok(![...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")),
    "no permanent profile was ever created");
});

test("F5-D: ordinary promotion failure with candidate deleted recovers to plain failed, retry allowed", async () => {
  const client = new FakeNmClient({ permanentBehavior: "wrong-password", withApProfile: true });
  const adapter = makeAdapter(client, { setupAp: apSetup() });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-permanent");
  const recovery = await adapter.waitForCurrentRecovery();
  assert.equal(recovery.restored, true);
  assert.equal(recovery.tempDeleted, true, "temp safely handled by recovery");
  assert.equal((await adapter.getStatus()).connectOutcome, "failed");
  assert.ok(![...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")));
  assert.equal(apActivations(client).length, 1, "AP restored exactly once");
  // Retry is accepted (and recovered the same way).
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-permanent");
  assert.equal((await adapter.waitForCurrentRecovery()).restored, true);
  assert.equal((await adapter.getStatus()).connectGeneration, 2);
});

// --- Gate 3 Stage 4B, F6: strict AP recovery contract ------------------------

const CONFIRMED_RECOVERY = {
  restored: true, apPath: "/Settings/50", ipv4Address: "192.168.4.1", attemptsUsed: 1, tempDeleted: true,
};

async function driveWithControlledRecovery(result) {
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  const gate = deferred();
  let restoreArgs = null;
  const adapter = makeAdapter(client, {
    setupAp: apSetup({
      restoreSetupAp: async (args) => { restoreArgs = args; return gate.promise; },
    }),
  });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp" && Boolean(e.tempPath));
  // While the controlled recovery promise is pending the busy slot is held.
  assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });
  gate.resolve(result);
  const recovery = await adapter.waitForCurrentRecovery();
  await waitForAdapterIdle(adapter);
  return { client, adapter, recovery, restoreArgs };
}

for (const [label, result] of [
  ["F6-E: recovery undefined", undefined],
  ["F6-F: recovery null", null],
  ["F6-G: recovery {}", {}],
  ["F6-H: recovery { restored: false }", { restored: false }],
  ["F6-I(incomplete): recovery { restored: true } without mandatory fields", { restored: true }],
  ["F6-I(temp): restored:true but tempDeleted=false with a temp profile", { ...CONFIRMED_RECOVERY, tempDeleted: false }],
]) {
  test(`${label} is recovery_failed with retry blocked`, async () => {
    const { adapter, recovery, restoreArgs } = await driveWithControlledRecovery(result);
    assert.equal(recovery, result, "the malformed result is what recovery produced");
    assert.ok(restoreArgs?.temp?.path, "recovery was invoked with the attempt temp path");
    const status = await adapter.getStatus();
    assert.equal(status.connectOutcome, "recovery_failed");
    assert.equal(status.connecting, false);
    assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });
    assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed", "blocked retry does not clear the outcome");
  });
}

test("F6-I(complete): fully confirmed recovery is plain failed and retry is allowed", async () => {
  const { adapter, recovery } = await driveWithControlledRecovery(CONFIRMED_RECOVERY);
  assert.equal(recovery.restored, true);
  assert.equal((await adapter.getStatus()).connectOutcome, "failed");
  // Retry accepted; the stub resolves with the same confirmed result again.
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt());
  assert.equal((await adapter.waitForCurrentRecovery()).restored, true);
  await waitForAdapterIdle(adapter);
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "failed");
  assert.equal(status.connectGeneration, 2);
});

test("F6-J: error after temp creation but recovery cannot launch (no setupAp) is recovery_failed, retry blocked, no blind AP activation", async () => {
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  const adapter = makeAdapter(client, {}); // no setupAp: #recoverAfterFailure cannot launch
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp" && Boolean(e.tempPath));
  await waitForAdapterIdle(adapter);
  assert.equal(adapter.waitForCurrentRecovery(), null, "recovery never launched");
  assert.equal((await adapter.getStatus()).connectOutcome, "recovery_failed", "not an ordinary failed");
  assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });
  assert.equal(apActivations(client).length, 0, "AP never activated blindly");
});

test("F6-K: ordinary confirmed recovery keeps the pre-existing plain failed outcome (real restoreSetupAp)", async () => {
  const client = new FakeNmClient({ tempBehavior: "wrong-password", withApProfile: true });
  const adapter = makeAdapter(client, { setupAp: apSetup() });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  await assert.rejects(adapter.waitForCurrentAttempt(), (e) => e.stage === "activate-temp");
  const recovery = await adapter.waitForCurrentRecovery();
  assert.deepEqual(
    { restored: recovery.restored, apPath: recovery.apPath, tempDeleted: recovery.tempDeleted },
    { restored: true, apPath: "/Settings/50", tempDeleted: true },
  );
  assert.equal((await adapter.getStatus()).connectOutcome, "failed");
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true }, "retry allowed");
  await assert.rejects(adapter.waitForCurrentAttempt());
  await adapter.waitForCurrentRecovery();
  await waitForAdapterIdle(adapter);
});

// --- F3-R3 temp deletion read-back confirmation -------------------------------

test("F3-R3: temp gone from profile list after delete confirms tempDeleted=true", async () => {
  const client = new FakeNmClient();
  const connector = makeConnector(client);
  const result = await connector.run({ ssid: "HomeNet", password: "pw-123456" });
  assert.equal(result.outcome, "connected");
  assert.equal(result.tempDeleted, true);
  assert.ok(client.profiles.has(result.permanentPath), "permanent remains");
  assert.ok([...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")));
  assert.ok(![...client.profiles.keys()].includes(
    client.calls.find((c) => c.m === "add" && c.id.startsWith("miroli-setup-"))?.path));
});

test("F3-R3: delete without error but temp still present yields tempDeleted=false, permanent kept", async () => {
  const client = new FakeNmClient();
  const realDelete = client.deleteConnection.bind(client);
  client.deleteConnection = async (path) => {
    const id = String(client.profiles.get(path)?.connection?.id ?? "");
    // Silent no-op for the step-7 temp delete (after promotion): the call
    // succeeds but the profile remains in NetworkManager.
    if (client.permanentCreated && id.startsWith("miroli-setup-")) { client.calls.push({ m: "delete", path }); return; }
    return realDelete(path);
  };
  const connector = makeConnector(client);
  const result = await connector.run({ ssid: "HomeNet", password: "pw-123456" });
  assert.equal(result.outcome, "connected");
  assert.equal(result.tempDeleted, false, "still-present temp is never reported deleted");
  assert.ok(client.profiles.has(result.permanentPath), "permanent profile preserved");
  assert.ok([...client.profiles.values()].some((s) => s.connection.id.startsWith("miroli-permanent-")));
  assert.ok(client.profiles.has("/Settings/91"), "foreign lookalike untouched");
  assert.ok(client.profiles.has("/Settings/1"), "home profile untouched");
  assert.equal(client.mutations().filter((c) => c.m === "delete" && c.path === "/Settings/91").length, 0);
});

test("F3-R3: read-back error after delete never reports connected deletion; permanent kept, adapter recovery_failed", async () => {
  const client = new FakeNmClient();
  const realList = client.listProfilePaths.bind(client);
  client.listProfilePaths = async () => {
    // Preclean runs before any permanent exists; the step-7 read-back (after
    // promotion) is the one that fails.
    if (client.permanentCreated) throw new Error("list-readback-boom");
    return realList();
  };
  let i = 0;
  const uuids = ["r3-readback-attempt", "r3-readback-perm"];
  const adapter = new NetworkManagerDbusAdapter({
    client, enableTryConnect: true,
    tryConnectOptions: { timeoutMs: 5000, pollIntervalMs: 1, uuidFactory: () => uuids[i++] },
  });
  assert.deepEqual(adapter.tryConnect(FOREGROUND), { accepted: true });
  const result = await adapter.waitForCurrentAttempt();
  assert.equal(result.outcome, "connected");
  assert.equal(result.tempDeleted, false, "unconfirmed deletion is not tempDeleted");
  assert.ok(client.profiles.has(result.permanentPath), "permanent profile preserved on read-back error");
  const status = await adapter.getStatus();
  assert.equal(status.connectOutcome, "recovery_failed", "adapter never reports plain connected");
  assert.throws(() => adapter.tryConnect(FOREGROUND), { code: "connect_busy" });
});

test("wrapDbusSettings produces a{sa{sv}} Variants with correct signatures", () => {
  const settings = buildConnectionSettings({
    id: "miroli-setup-u1", uuid: "u1", ssid: "HomeNet", password: "pw-123456",
    interfaceName: "wlan0", autoconnect: false,
  });
  const wrapped = wrapDbusSettings(settings, Variant);
  assert.equal(wrapped.connection.id.signature, "s");
  assert.equal(wrapped.connection.autoconnect.signature, "b");
  assert.equal(wrapped.connection.autoconnect.value, false);
  assert.equal(wrapped["802-11-wireless"].ssid.signature, "ay");
  assert.equal(Buffer.from(wrapped["802-11-wireless"].ssid.value).toString(), "HomeNet");
  assert.equal(wrapped["802-11-wireless-security"].psk.signature, "s");
});
