// Stage 2A: production Setup Mode adapter primitives on
// NetworkManagerDbusAdapter, exercised against an in-memory fake
// NetworkManager client (mock D-Bus surface). No real radio, D-Bus bus,
// systemd unit or production entrypoint is involved.
import test from "node:test";
import assert from "node:assert/strict";
import { NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import { SetupModeController } from "../../helper/setup-mode/controller.js";
import { SetupModeControlService } from "../../helper/control/setup-mode-control-service.js";

const AP_UUID = "11111111-1111-4111-8111-111111111111";
const HOME_UUID = "22222222-2222-4222-8222-222222222222";
const OTHER_UUID = "99999999-9999-4999-8999-999999999999";
const DEVICE_PATH = "/Devices/3";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(10);
  }
  return false;
}

class FakeNmClient {
  constructor({ apActive = false, staActive = true } = {}) {
    this.profiles = new Map([
      ["/Settings/AP", {
        connection: {
          id: "miroli-setup-ap", uuid: AP_UUID, type: "802-11-wireless",
          "interface-name": "wlan0",
        },
        "802-11-wireless": { mode: "ap", ssid: Buffer.from("Miroli-Setup") },
      }],
      ["/Settings/Home", {
        connection: {
          id: "home", uuid: HOME_UUID, type: "802-11-wireless",
          "interface-name": "wlan0", autoconnect: true,
        },
        "802-11-wireless": { mode: "infrastructure", ssid: Buffer.from("HomeNet") },
      }],
    ]);
    this.actives = new Map();
    this.activeSeq = 0;
    this.profileSeq = 0;
    this.device = {
      path: DEVICE_PATH, interfaceName: "wlan0", deviceType: 2, state: 30, mode: 2,
    };
    this.calls = {
      activateConnection: [], deactivateConnection: 0, addConnection2: 0, deleteConnection: 0,
    };
    this.apActivateGate = null; // deferred awaited only for AP activations
    this.staActivateGate = null; // deferred awaited only for STA activations
    this.getActiveConnectionGate = null; // deferred awaited in getActiveConnection
    this.autoconnectProfilePath = null; // profile NM autoconnects on AP deactivate
    this.activateError = null;
    this.failTempActivation = false;
    this.devicesError = null;
    this.wrongDeviceType = false;
    if (staActive && !apActive) this.#installActive("/Settings/Home");
    if (apActive) this.#installActive("/Settings/AP");
  }

  #installActive(connectionPath, { deactivated = false } = {}) {
    this.actives.clear();
    const settings = this.profiles.get(connectionPath);
    const isAp = settings?.connection?.id === "miroli-setup-ap";
    const path = `/ActiveConnection/${++this.activeSeq}`;
    this.actives.set(path, {
      path,
      connection: connectionPath,
      uuid: settings?.connection?.uuid ?? null,
      id: settings?.connection?.id ?? null,
      state: deactivated ? 4 : 2,
      devices: [DEVICE_PATH],
      ipv4Addresses: deactivated ? [] : [{
        address: isAp ? "192.168.4.1" : "192.168.0.10", prefix: 24,
      }],
    });
    this.device.mode = isAp ? 3 : 2;
    this.device.state = deactivated ? 50 : 100;
    return path;
  }

  // Test helper: activate an arbitrary profile path, bypassing gates.
  forceActive(connectionPath) { return this.#installActive(connectionPath); }

  // Simulate a NetworkManager restart — all active connections of
  // the old incarnation are gone; profiles (keyfiles) persist. Optionally
  // the new incarnation already autoconnected the home profile.
  simulateNmRestart({ homeActive = false } = {}) {
    this.actives.clear();
    this.device.state = 30;
    this.device.mode = 2;
    if (homeActive) this.#installActive("/Settings/Home");
  }

  async getDevices() {
    if (this.devicesError) throw this.devicesError;
    return [
      { path: "/Devices/2", interfaceName: "eth0", deviceType: 1, state: 100, mode: null },
      {
        ...this.device,
        deviceType: this.wrongDeviceType ? 1 : 2,
        state: this.device.state,
        mode: this.device.mode,
      },
    ];
  }

  async getActiveConnections() { return [...this.actives.values()]; }

  async getActiveConnection(path) {
    const live = this.actives.get(path);
    // Capture the snapshot at call time: a gated read returns the
    // pre-restart snapshot after the gate opens (straddling reply).
    const active = live ? {
      ...live,
      devices: [...live.devices],
      ipv4Addresses: live.ipv4Addresses.map((a) => ({ ...a })),
    } : null;
    if (this.getActiveConnectionGate) await this.getActiveConnectionGate.promise;
    if (!active) {
      const error = new Error("UnknownObject");
      error.name = "DBusError";
      error.type = "org.freedesktop.DBus.Error.UnknownObject";
      throw error;
    }
    return active;
  }

  async listProfilePaths() { return [...this.profiles.keys()]; }

  async getProfileSettings(path) {
    const settings = this.profiles.get(path);
    if (!settings) {
      const error = new Error(`no such profile ${path}`);
      error.code = "network_manager_unavailable";
      throw error;
    }
    return structuredClone(settings);
  }

  async activateConnection(connectionPath) {
    this.calls.activateConnection.push(connectionPath);
    if (connectionPath === "/Settings/AP" && this.apActivateGate) {
      await this.apActivateGate.promise;
    } else if (connectionPath !== "/Settings/AP" && this.staActivateGate) {
      await this.staActivateGate.promise;
    }
    if (this.activateError) throw this.activateError;
    const settings = this.profiles.get(connectionPath);
    if (!settings) throw new Error(`no such profile ${connectionPath}`);
    const id = String(settings.connection.id ?? "");
    const isTemp = id.startsWith("miroli-setup-") && id !== "miroli-setup-ap";
    if (isTemp && this.failTempActivation) {
      return this.#installActive(connectionPath, { deactivated: true });
    }
    return this.#installActive(connectionPath);
  }

  async deactivateConnection(activePath) {
    this.calls.deactivateConnection += 1;
    this.actives.delete(activePath);
    this.device.state = 30;
    this.device.mode = 2;
    // Simulate NetworkManager's own autoconnect after the AP goes away.
    if (this.autoconnectProfilePath && this.profiles.has(this.autoconnectProfilePath)) {
      this.#installActive(this.autoconnectProfilePath);
    }
  }

  async addConnection2(settings) {
    this.calls.addConnection2 += 1;
    const path = `/Settings/${++this.profileSeq}`;
    this.profiles.set(path, settings);
    return { path, result: {} };
  }

  async deleteConnection(path) {
    this.calls.deleteConnection += 1;
    this.profiles.delete(path);
    for (const [activePath, active] of this.actives) {
      if (active.connection === path) {
        this.actives.delete(activePath);
        this.device.state = 30;
        this.device.mode = 2;
      }
    }
  }

  async getAccessPointPaths() { return ["/AP/1"]; }

  async getAccessPointProps() {
    return {
      ssidBytes: Buffer.from("HomeNet"), strength: 80, flags: 1, wpaFlags: 0, rsnFlags: 0x108,
    };
  }
}

function makeAdapter(client, { setupModeOptions = {}, setupAp = {}, enableSetupModeMutations = true, logger = null } = {}) {
  let uuidSeq = 0;
  return new NetworkManagerDbusAdapter({
    client,
    enableTryConnect: true,
    enableSetupModeMutations,
    tryConnectOptions: {
      timeoutMs: 5000,
      pollIntervalMs: 5,
      uuidFactory: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, "0")}`,
    },
    setupAp: {
      expectedApUuid: AP_UUID,
      restoreOptions: { attempts: 2, pauseMs: 5, pollIntervalMs: 5, waitTimeoutMs: 1000 },
      ...setupAp,
    },
    setupModeOptions: {
      callTimeoutMs: 1000, operationTimeoutMs: 2000, waitTimeoutMs: 2000, pollIntervalMs: 5,
      ...setupModeOptions,
    },
    logger,
  });
}

test("getFacts: confirmed STA home connection, no AP, no latches", async () => {
  const adapter = makeAdapter(new FakeNmClient());
  const facts = await adapter.getFacts();
  assert.equal(facts.available, true);
  assert.equal(facts.apActive, false);
  assert.equal(facts.staConfirmed, true);
  assert.equal(facts.connecting, false);
  assert.equal(facts.retryBlocked, false);
  assert.equal(facts.startupBlocked, false);
  assert.equal(facts.connectGeneration, 0);
  assert.equal(facts.deviceState, 100);
  assert.equal(facts.ipv4Address, "192.168.0.10");
});

test("getFacts: strictly verified AP active (anchored UUID), not STA", async () => {
  const adapter = makeAdapter(new FakeNmClient({ apActive: true, staActive: false }));
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, true);
  assert.equal(facts.staConfirmed, false);
  assert.equal(facts.deviceState, 100);
  assert.equal(facts.ipv4Address, "192.168.4.1");
});

test("getFacts: idle device derives neither AP nor STA", async () => {
  const adapter = makeAdapter(new FakeNmClient({ staActive: false }));
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, false);
  assert.equal(facts.staConfirmed, false);
});

test("activate then deactivate: trusted AP only, previous STA restored, profiles untouched", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const afterActivate = await adapter.activateSetupAp();
  assert.equal(afterActivate.apActive, true);
  assert.deepEqual(client.calls.activateConnection, ["/Settings/AP"]);
  assert.equal(client.profiles.has("/Settings/Home"), true, "home profile not deleted");

  const afterDeactivate = await adapter.deactivateSetupAp();
  assert.equal(afterDeactivate.apActive, false);
  assert.equal(client.calls.deactivateConnection, 1);
  // Best-effort restoration re-activated the remembered home profile.
  assert.equal(afterDeactivate.staConfirmed, true);
  assert.equal(afterDeactivate.ipv4Address, "192.168.0.10");
  assert.equal(client.profiles.has("/Settings/Home"), true);
  assert.equal(client.profiles.has("/Settings/AP"), true);
});

test("idempotent activate/deactivate perform no redundant radio calls", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  assert.equal(client.calls.activateConnection.length, 0, "already-active AP not re-activated");

  const idle = new FakeNmClient({ staActive: false });
  const idleAdapter = makeAdapter(idle);
  await idleAdapter.deactivateSetupAp();
  assert.equal(idle.calls.deactivateConnection, 0, "no AP: nothing deactivated");
});

test("wrong anchored UUID: activation refused, no ActivateConnection issued", async () => {
  const client = new FakeNmClient({ staActive: false });
  const adapter = makeAdapter(client, { setupAp: { expectedApUuid: OTHER_UUID } });
  await assert.rejects(adapter.activateSetupAp(), { code: "setup_ap_unavailable" });
  assert.equal(client.calls.activateConnection.length, 0);
});

test("unverifiable AP-shaped active connection fails closed in getFacts", async () => {
  const client = new FakeNmClient({ staActive: false });
  client.profiles.set("/Settings/FakeAp", {
    connection: {
      id: "miroli-setup-ap", uuid: OTHER_UUID, type: "802-11-wireless",
      "interface-name": "wlan0",
    },
    "802-11-wireless": { mode: "ap", ssid: Buffer.from("Miroli-Setup") },
  });
  client.forceActive("/Settings/FakeAp");
  const adapter = makeAdapter(client);
  await assert.rejects(adapter.getFacts(), { code: "setup_ap_ambiguous" });
  // Deactivation must not touch the unverified connection either.
  await assert.rejects(adapter.deactivateSetupAp(), { code: "setup_ap_ambiguous" });
  assert.equal(client.calls.deactivateConnection, 0);
});

test("non-Wi-Fi wlan0 device is refused everywhere (strict deviceType 2)", async () => {
  const client = new FakeNmClient({ staActive: false });
  client.wrongDeviceType = true;
  const adapter = makeAdapter(client);
  await assert.rejects(adapter.getFacts(), { code: "network_manager_unavailable" });
  await assert.rejects(adapter.activateSetupAp(), { code: "network_manager_unavailable" });
  assert.equal(client.calls.activateConnection.length, 0);
});

test("mutations disabled by default: activate/deactivate refuse, getFacts still works", async () => {
  const adapter = makeAdapter(new FakeNmClient(), { enableSetupModeMutations: false });
  await assert.rejects(adapter.activateSetupAp(), { code: "radio_mutations_disabled" });
  await assert.rejects(adapter.deactivateSetupAp(), { code: "radio_mutations_disabled" });
  assert.equal((await adapter.getFacts()).staConfirmed, true);
});

test("D-Bus failure during activation rejects and releases the slot", async () => {
  const client = new FakeNmClient({ staActive: false });
  const boom = new Error("nm gone");
  boom.code = "network_manager_unavailable";
  client.activateError = boom;
  const adapter = makeAdapter(client);
  await assert.rejects(adapter.activateSetupAp(), { code: "network_manager_unavailable" });
  client.activateError = null;
  // Slot released after physical settlement: a later operation proceeds.
  const facts = await adapter.activateSetupAp();
  assert.equal(facts.apActive, true);
});

test("NetworkManager loss surfaces from getFacts (fail-closed for SMC)", async () => {
  const client = new FakeNmClient();
  const error = new Error("bus down");
  error.code = "network_manager_unavailable";
  client.devicesError = error;
  const adapter = makeAdapter(client);
  await assert.rejects(adapter.getFacts(), { code: "network_manager_unavailable" });
});

test("parallel conflicts: opposite op and connect refused, same op joins once", async () => {
  const client = new FakeNmClient({ staActive: false });
  const adapter = makeAdapter(client);
  client.apActivateGate = deferred();
  const first = adapter.activateSetupAp();
  const joined = adapter.activateSetupAp();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "connect_busy" });
  await assert.rejects(adapter.beginConnect({ ssid: "HomeNet", password: "secret" }), { code: "connect_busy" });
  assert.throws(
    () => adapter.tryConnect({ ssid: "HomeNet", password: "secret" }),
    { code: "connect_busy" },
  );
  client.apActivateGate.resolve();
  const [a, b] = await Promise.all([first, joined]);
  assert.equal(a.apActive, true);
  assert.equal(b.apActive, true);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/AP").length, 1,
    "joined callers share one physical activation",
  );
});

test("caller timeout does not release the slot before physical settlement", async () => {
  const client = new FakeNmClient({ staActive: false });
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 30 } });
  client.apActivateGate = deferred();
  await assert.rejects(adapter.activateSetupAp(), { code: "operation_timeout" });
  // The physical activation is still pending: slot must still be held.
  assert.equal((await adapter.getFacts()).connecting, true);
  await assert.rejects(adapter.deactivateSetupAp(), { code: "connect_busy" });
  client.apActivateGate.resolve();
  assert.equal(
    await waitUntil(async () => {
      const facts = await adapter.getFacts();
      return facts.apActive && !facts.connecting;
    }),
    true,
    "physical activation eventually confirmed and slot released",
  );
  assert.equal(client.calls.activateConnection.filter((p) => p === "/Settings/AP").length, 1);
});

test("beginConnect/waitForConnectOutcome: connected, generation-tagged, not stale", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  const adapter = makeAdapter(client);
  const begun = await adapter.beginConnect({ ssid: "HomeNet", password: "secret" });
  assert.deepEqual(begun, { accepted: true, generation: 1 });
  const outcome = await adapter.waitForConnectOutcome();
  assert.equal(outcome.outcome, "connected");
  assert.equal(outcome.generation, 1);
  let facts = await adapter.getFacts();
  assert.equal(facts.staConfirmed, true);
  assert.equal(facts.apActive, false);
  assert.equal(facts.connectGeneration, 1);

  const begun2 = await adapter.beginConnect({ ssid: "HomeNet", password: "secret" });
  assert.equal(begun2.generation, 2);
  const outcome2 = await adapter.waitForConnectOutcome();
  assert.equal(outcome2.generation, 2, "second wait reports its own generation, never the stale first");
  assert.equal(outcome2.outcome, "connected");
  facts = await adapter.getFacts();
  assert.equal(facts.connectGeneration, 2);
});

test("waitForConnectOutcome drains AP recovery: attempt settlement alone is not completion", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  client.failTempActivation = true;
  const adapter = makeAdapter(client);
  await adapter.beginConnect({ ssid: "HomeNet", password: "secret" });
  client.apActivateGate = deferred();
  // The raw connector attempt fails fast…
  await assert.rejects(adapter.waitForCurrentAttempt(), { code: "connection_failed" });
  let outcomeSettled = false;
  const outcomePromise = adapter.waitForConnectOutcome()
    .then((o) => { outcomeSettled = true; return o; });
  await tick(50);
  assert.equal(outcomeSettled, false, "wait still pending while AP recovery is gated");
  assert.equal((await adapter.getFacts()).connecting, true);
  client.apActivateGate.resolve();
  const outcome = await outcomePromise;
  assert.equal(outcome.outcome, "failed");
  assert.equal(outcome.generation, 1);
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, true, "recovery restored the AP before wait returned");
  assert.equal(facts.connecting, false);
  assert.equal(facts.retryBlocked, false);
});

test("recovery failure latches retryBlocked and blocks connect + activation", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  client.failTempActivation = true;
  const boom = new Error("nm gone during recovery");
  boom.code = "network_manager_unavailable";
  const adapter = makeAdapter(client);
  await adapter.beginConnect({ ssid: "HomeNet", password: "secret" });
  client.activateError = boom; // AP restore activations will fail
  const outcome = await adapter.waitForConnectOutcome();
  assert.equal(outcome.outcome, "recovery_failed");
  const facts = await adapter.getFacts();
  assert.equal(facts.retryBlocked, true, "latch preserved and exposed via facts");
  assert.equal(facts.connecting, false);
  await assert.rejects(adapter.activateSetupAp(), { code: "recovery_failed_latched" });
  await assert.rejects(
    adapter.beginConnect({ ssid: "HomeNet", password: "secret" }),
    { code: "connect_busy" },
  );
});

test("failed STA restoration does not fail deactivation", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  client.profiles.delete("/Settings/Home"); // remembered STA vanished meanwhile
  const facts = await adapter.deactivateSetupAp();
  assert.equal(facts.apActive, false);
  assert.equal(facts.apDeactivated, true, "AP-off is reported separately from STA restoration");
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.staConfirmed, false);
  assert.equal(client.calls.deactivateConnection, 1);
});

test("SMC end-to-end over the production adapter (enter/connect/exit, restart reconcile)", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const smc = new SetupModeController({ adapter });

  await smc.reconcile();
  assert.equal(smc.getSetupModeStatus().state, "NORMAL");

  await smc.enterSetupMode();
  assert.equal(smc.getSetupModeStatus().state, "SETUP_ACTIVE");

  await smc.connectWifi({ ssid: "HomeNet", password: "secret" });
  assert.equal(smc.getSetupModeStatus().state, "NORMAL");
  assert.equal((await adapter.getFacts()).staConfirmed, true);

  // Re-enter, then exit without connecting: previous STA (home) restored.
  await smc.enterSetupMode();
  assert.equal(smc.getSetupModeStatus().state, "SETUP_ACTIVE");
  await smc.exitSetupMode();
  assert.equal(smc.getSetupModeStatus().state, "NORMAL");
  assert.equal((await adapter.getFacts()).staConfirmed, true);

  // Helper-restart style adoption: a fresh controller derives state from
  // confirmed facts only.
  await smc.enterSetupMode();
  const restarted = new SetupModeController({ adapter });
  await restarted.reconcile();
  assert.equal(restarted.getSetupModeStatus().state, "SETUP_ACTIVE");
});

test("SMC over production adapter: failed connect returns to SETUP_ACTIVE via confirmed recovery", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  client.failTempActivation = true;
  const adapter = makeAdapter(client);
  const smc = new SetupModeController({ adapter });
  await smc.reconcile();
  assert.equal(smc.getSetupModeStatus().state, "SETUP_ACTIVE");
  await assert.rejects(
    smc.connectWifi({ ssid: "HomeNet", password: "wrong" }),
    { code: "connect_failed" },
  );
  assert.equal(smc.getSetupModeStatus().state, "SETUP_ACTIVE");
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, true);
  assert.equal(facts.retryBlocked, false);
});

// =====================================================================
// Stage 2A-R1: F1 late ActivateConnection, F2 STA after Helper restart,
// F3 strict STA identity verification.
// =====================================================================

function addSavedStaProfile(client, path, { uuid, autoconnect = true, interfaceName = "wlan0", mode = "infrastructure" } = {}) {
  const connection = {
    id: `saved-${path.split("/").pop().toLowerCase()}`, uuid, type: "802-11-wireless",
  };
  if (interfaceName !== null) connection["interface-name"] = interfaceName;
  if (autoconnect !== null) connection.autoconnect = autoconnect;
  client.profiles.set(path, {
    connection,
    "802-11-wireless": { mode, ssid: Buffer.from("SomeNet") },
  });
}

test("F1 late success: caller times out but slot stays busy until NM settles, then STA restored once", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 60 } });
  await adapter.activateSetupAp();
  client.staActivateGate = deferred();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "operation_timeout" });
  // Caller-visible timeout != physical completion: slot still held.
  let facts = await adapter.getFacts();
  assert.equal(facts.apActive, false, "AP is already off");
  assert.equal(facts.connecting, true, "radio slot still occupied by pending STA activation");
  assert.equal(facts.staRestorePending, true);
  assert.equal(facts.staConfirmed, false);
  await assert.rejects(adapter.activateSetupAp(), { code: "connect_busy" });
  await assert.rejects(
    adapter.beginConnect({ ssid: "HomeNet", password: "secret" }),
    { code: "connect_busy" },
  );
  // Late success of the original D-Bus call is observed by the still-held
  // physical operation — no new activation is issued.
  client.staActivateGate.resolve();
  assert.equal(await waitUntil(async () => {
    const f = await adapter.getFacts();
    return !f.connecting && f.staConfirmed;
  }), true);
  facts = await adapter.getFacts();
  assert.equal(facts.staRestoreOutcome, "restored");
  assert.equal(facts.staRestorePending, false);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/Home").length, 1,
    "exactly one physical STA activation",
  );
});

test("F1 late rejection: slot frees only after NM answers, later operations proceed", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 60 } });
  await adapter.activateSetupAp();
  client.staActivateGate = deferred();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "operation_timeout" });
  const boom = new Error("nm went away");
  boom.code = "network_manager_unavailable";
  client.activateError = boom;
  client.staActivateGate.resolve(); // late rejection now reaches the physical op
  assert.equal(await waitUntil(async () => !(await adapter.getFacts()).connecting), true);
  let facts = await adapter.getFacts();
  assert.equal(facts.apActive, false);
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.staConfirmed, false);
  client.activateError = null;
  facts = await adapter.activateSetupAp();
  assert.equal(facts.apActive, true, "slot was released after physical settlement, not before");
});

test("F1 NM restart during STA restoration: rejection handled, facts stay honest, adapter reusable", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 60 } });
  await adapter.activateSetupAp();
  client.staActivateGate = deferred();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "operation_timeout" });
  // Simulate NM restarting underneath the pending call: the bus call made
  // before the restart rejects when it finally settles.
  const restartError = new Error("connection reset by restart");
  restartError.code = "network_manager_unavailable";
  client.activateError = restartError;
  client.staActivateGate.resolve();
  assert.equal(await waitUntil(async () => !(await adapter.getFacts()).connecting), true);
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, false);
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.retryBlocked, false, "NM restart during restore does not set recovery latch");
  client.activateError = null;
  assert.equal((await adapter.activateSetupAp()).apActive, true);
});

test("F1 close() during pending STA restoration: no hang, no stray completion, new ops refused", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 60 } });
  await adapter.activateSetupAp();
  client.staActivateGate = deferred();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "operation_timeout" });
  assert.equal((await adapter.getFacts()).connecting, true);
  adapter.close();
  await assert.rejects(adapter.activateSetupAp(), { code: "network_manager_unavailable" });
  // The in-flight physical operation cannot be cancelled; releasing the
  // pending D-Bus call lets it settle and free the slot without hanging.
  client.staActivateGate.resolve();
  assert.equal(await waitUntil(async () => !(await adapter.getFacts()).connecting), true);
  const facts = await adapter.getFacts();
  assert.equal(facts.staRestorePending, false);
});

test("F1 hung call: caller still times out (no unbounded wait), slot remains blocked-uncertain", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { setupModeOptions: { operationTimeoutMs: 50 } });
  await adapter.activateSetupAp();
  client.staActivateGate = deferred(); // never resolved within this test's window
  const started = Date.now();
  await assert.rejects(adapter.deactivateSetupAp(), { code: "operation_timeout" });
  assert.ok(Date.now() - started < 2000, "caller-visible wait is bounded");
  const facts = await adapter.getFacts();
  assert.equal(facts.connecting, true, "slot not released on timeout");
  assert.equal(facts.staRestorePending, true);
  client.staActivateGate.resolve(); // cleanup so no activity leaks past the test
  assert.equal(await waitUntil(async () => !(await adapter.getFacts()).connecting), true);
});

test("F2 Helper restart in Setup Mode: single eligible saved STA restored without memory or SSID choice", async () => {
  const client = new FakeNmClient();
  const adapter1 = makeAdapter(client);
  await adapter1.activateSetupAp(); // remembers Home in adapter1 memory only
  // Helper restarts: a fresh adapter over the same NM state has no memory.
  const adapter2 = makeAdapter(client);
  assert.equal((await adapter2.getFacts()).apActive, true);
  const facts = await adapter2.deactivateSetupAp();
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "restored-saved");
  assert.equal(facts.staConfirmed, true);
  assert.equal(facts.ipv4Address, "192.168.0.10");
});

test("F2 Helper restart, previous STA profile gone: honest no-eligible outcome, nothing activated", async () => {
  const client = new FakeNmClient();
  const adapter1 = makeAdapter(client);
  await adapter1.activateSetupAp();
  client.profiles.delete("/Settings/Home");
  const adapter2 = makeAdapter(client, { setupModeOptions: { waitTimeoutMs: 80 } });
  const before = client.calls.activateConnection.length;
  const facts = await adapter2.deactivateSetupAp();
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "no-eligible-saved-sta");
  assert.equal(facts.staConfirmed, false, "STA is never claimed when none was restored");
  assert.equal(client.calls.activateConnection.length, before, "no profile guessed or activated");
});

test("F2 several eligible saved profiles: ambiguous, we activate none", async () => {
  const client = new FakeNmClient();
  addSavedStaProfile(client, "/Settings/Home2", {
    uuid: "33333333-3333-4333-8333-333333333333",
  });
  const adapter1 = makeAdapter(client);
  await adapter1.activateSetupAp();
  const adapter2 = makeAdapter(client, { setupModeOptions: { waitTimeoutMs: 80 } });
  const before = client.calls.activateConnection.length;
  const facts = await adapter2.deactivateSetupAp();
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "ambiguous-saved-sta");
  assert.equal(facts.staConfirmed, false);
  assert.equal(client.calls.activateConnection.length, before, "no arbitrary choice among saved profiles");
});

test("F2 autoconnect disabled on the only saved profile: not eligible, not activated", async () => {
  const client = new FakeNmClient();
  client.profiles.get("/Settings/Home").connection.autoconnect = false;
  const adapter1 = makeAdapter(client);
  await adapter1.activateSetupAp();
  const adapter2 = makeAdapter(client, { setupModeOptions: { waitTimeoutMs: 80 } });
  const before = client.calls.activateConnection.length;
  const facts = await adapter2.deactivateSetupAp();
  assert.equal(facts.staRestoreOutcome, "no-eligible-saved-sta");
  assert.equal(facts.staConfirmed, false);
  assert.equal(client.calls.activateConnection.length, before);
});

test("F2 NM autoconnect (profile without interface-name) restores STA without us choosing it", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  client.profiles.delete("/Settings/Home");
  addSavedStaProfile(client, "/Settings/Cafe", {
    uuid: "44444444-4444-4444-8444-444444444444", interfaceName: null,
  });
  client.autoconnectProfilePath = "/Settings/Cafe"; // NM itself reconnects it
  const adapter = makeAdapter(client);
  const before = client.calls.activateConnection.length;
  const facts = await adapter.deactivateSetupAp();
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "restored-autoconnect");
  assert.equal(facts.staConfirmed, true);
  assert.equal(client.calls.activateConnection.length, before, "restoration was NM autoconnect, not our activation");
});

test("F2 remembered STA in same process is restored regardless of its autoconnect flag", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  client.profiles.get("/Settings/Home").connection.autoconnect = false;
  const facts = await adapter.deactivateSetupAp();
  assert.equal(facts.staRestoreOutcome, "restored");
  assert.equal(facts.staConfirmed, true);
});

test("F3 fake non-AP active connection with IPv4 but AP-mode profile is not STA", async () => {
  const client = new FakeNmClient({ staActive: false });
  addSavedStaProfile(client, "/Settings/FakeSta", {
    uuid: "55555555-5555-4555-8555-555555555555", mode: "ap",
  });
  client.forceActive("/Settings/FakeSta");
  const adapter = makeAdapter(client);
  const facts = await adapter.getFacts();
  assert.equal(facts.staConfirmed, false);
  assert.equal(facts.apActive, false);
});

test("F3 own setup temp profile active with IPv4 is not STA proof", async () => {
  const client = new FakeNmClient({ staActive: false });
  const tempUuid = "66666666-6666-4666-8666-666666666666";
  client.profiles.set("/Settings/Temp1", {
    connection: {
      id: `miroli-setup-${tempUuid}`, uuid: tempUuid, type: "802-11-wireless",
      "interface-name": "wlan0", autoconnect: false,
    },
    "802-11-wireless": { mode: "infrastructure", ssid: Buffer.from("HomeNet") },
  });
  client.forceActive("/Settings/Temp1");
  const adapter = makeAdapter(client);
  assert.equal((await adapter.getFacts()).staConfirmed, false);
});

test("F3 active UUID not matching its profile UUID is not STA", async () => {
  const client = new FakeNmClient();
  const [active] = client.actives.values();
  active.uuid = OTHER_UUID; // active object lies about its connection UUID
  const adapter = makeAdapter(client);
  assert.equal((await adapter.getFacts()).staConfirmed, false);
});

test("F3 active connection whose profile vanished is not STA (and getFacts still resolves)", async () => {
  const client = new FakeNmClient();
  client.profiles.delete("/Settings/Home");
  const adapter = makeAdapter(client);
  const facts = await adapter.getFacts();
  assert.equal(facts.staConfirmed, false);
  assert.equal(facts.available, true);
});

test("F3 device in AP mode contradicts an STA claim", async () => {
  const client = new FakeNmClient();
  client.device.mode = 3;
  const adapter = makeAdapter(client);
  assert.equal((await adapter.getFacts()).staConfirmed, false);
});

test("F3 trusted AP active plus a second non-AP active is never STA-confirmed", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  // Inject a contradictory second active connection on the same device.
  client.actives.set("/ActiveConnection/extra", {
    path: "/ActiveConnection/extra", connection: "/Settings/Home", uuid: HOME_UUID,
    id: "home", state: 2, devices: [DEVICE_PATH],
    ipv4Addresses: [{ address: "192.168.0.10", prefix: 24 }],
  });
  const adapter = makeAdapter(client);
  const facts = await adapter.getFacts();
  assert.equal(facts.apActive, true);
  assert.equal(facts.staConfirmed, false);
});

test("diagnostics: getFacts exposes last STA restore outcome and pending flag", async () => {
  const adapter = makeAdapter(new FakeNmClient());
  let facts = await adapter.getFacts();
  assert.equal(facts.staRestoreOutcome, null);
  assert.equal(facts.staRestorePending, false);
  const idle = await adapter.deactivateSetupAp(); // no AP: no-op
  assert.equal(idle.apDeactivated, false);
  assert.equal(idle.staRestoreOutcome, "not-applicable");
  assert.equal((await adapter.getFacts()).staRestoreOutcome, null, "no-op does not rewrite history");
});

// =====================================================================
// Stage 2A-R2: NM generation safety during STA restoration.
// =====================================================================

async function startGatedRestore(client, adapter) {
  await adapter.activateSetupAp();
  client.staActivateGate = deferred();
  const promise = adapter.deactivateSetupAp();
  assert.equal(
    await waitUntil(() => client.calls.activateConnection.includes("/Settings/Home")),
    true,
    "raw STA activation was issued and is pending",
  );
  return { promise };
}

test("R2 late raw success after NM restart is discarded; no retry, no false restored", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const { promise: result } = await startGatedRestore(client, adapter);
  client.simulateNmRestart({ homeActive: false });
  await adapter.onNetworkManagerReappeared();
  const facts = await result;
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.staConfirmed, false);
  // The orphaned pre-restart call now settles successfully in the fake
  // (in reality its bus was dropped). It must not be retried, must not
  // rewrite the recorded outcome, and must not crash anything.
  client.staActivateGate.resolve();
  await tick(30);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/Home").length, 1,
    "no automatic repeat of the mutating call",
  );
  assert.equal((await adapter.getFacts()).staRestoreOutcome, "restore-failed");
});

test("R2 late raw rejection after NM restart is swallowed, outcome stays honest", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const { promise: result } = await startGatedRestore(client, adapter);
  client.simulateNmRestart({ homeActive: false });
  await adapter.onNetworkManagerReappeared();
  const facts = await result;
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  const boom = new Error("late failure from dead incarnation");
  boom.code = "network_manager_unavailable";
  client.activateError = boom;
  client.staActivateGate.resolve();
  await tick(30); // an unhandled rejection here would fail the test run
  assert.equal((await adapter.getFacts()).staRestoreOutcome, "restore-failed");
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/Home").length, 1,
  );
});

test("R2 restart during confirmation polling: stale Activated snapshot cannot create restored", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  client.getActiveConnectionGate = deferred();
  const result = adapter.deactivateSetupAp();
  // Restore raw call succeeds and installs STA; the first confirmation
  // poll captures its Activated snapshot, then blocks on the gate.
  assert.equal(await waitUntil(
    () => client.calls.activateConnection.includes("/Settings/Home"),
  ), true);
  await tick(30);
  client.simulateNmRestart({ homeActive: false });
  await adapter.onNetworkManagerReappeared();
  client.getActiveConnectionGate.resolve(); // stale snapshot delivered now
  const facts = await result;
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "restore-failed", "stale poll snapshot must not claim restored");
  assert.equal(facts.staConfirmed, false);
});

test("R2 restart during polling with STA truly back in new incarnation: fresh facts confirm restored", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  client.getActiveConnectionGate = deferred();
  const result = adapter.deactivateSetupAp();
  assert.equal(await waitUntil(
    () => client.calls.activateConnection.includes("/Settings/Home"),
  ), true);
  await tick(30);
  client.simulateNmRestart({ homeActive: true }); // new incarnation autoconnected Home
  await adapter.onNetworkManagerReappeared();
  client.getActiveConnectionGate.resolve();
  const facts = await result;
  assert.equal(facts.staRestoreOutcome, "restored");
  assert.equal(facts.staConfirmed, true);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/Home").length, 1,
    "confirmation came from fresh facts, not a repeated mutation",
  );
});

test("R2 several consecutive NM restarts during one restoration: generation advances, still no false restored", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const generationBefore = (await adapter.getFacts()).nmGeneration;
  const { promise: result } = await startGatedRestore(client, adapter);
  client.simulateNmRestart({ homeActive: false });
  await adapter.onNetworkManagerReappeared();
  client.simulateNmRestart({ homeActive: false });
  await adapter.onNetworkManagerReappeared();
  const facts = await result;
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.ok(
    (await adapter.getFacts()).nmGeneration >= generationBefore + 2,
    "each restart pass advances the NM generation",
  );
  client.staActivateGate.resolve();
  await tick(30);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/Home").length, 1,
  );
  // Adapter remains usable against the current incarnation.
  assert.equal((await adapter.activateSetupAp()).apActive, true);
});

test("R2 NM restart reconciliation does not run parallel to pending STA restoration", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const { promise: result } = await startGatedRestore(client, adapter);
  client.simulateNmRestart({ homeActive: false });
  const recovery = await adapter.onNetworkManagerReappeared();
  assert.equal(recovery.action, "reconciliation-deferred");
  client.staActivateGate.resolve();
  const facts = await result;
  assert.equal(facts.apDeactivated, true);
  // After the slot freed, the deferred forced reconciliation runs on
  // its own; facts remain readable and consistent afterwards.
  await tick(50);
  const after = await adapter.getFacts();
  assert.equal(after.apActive, false);
  assert.equal(after.retryBlocked, false);
});

test("R2 shutdown during STA restoration wait: late rejection settles honestly, nothing claimed", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  const { promise: result } = await startGatedRestore(client, adapter);
  result.catch(() => {});
  adapter.close();
  const boom = new Error("bus gone at shutdown");
  boom.code = "network_manager_unavailable";
  client.activateError = boom;
  client.staActivateGate.resolve();
  assert.equal(
    await waitUntil(async () => !(await adapter.getFacts()).connecting),
    true,
    "physical operation settles even after close()",
  );
  const facts = await adapter.getFacts();
  assert.equal(facts.staRestorePending, false);
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.staConfirmed, false);
});

// =====================================================================
// Stage 2B: NM-restart recovery-settled hook drives SMC reconciliation.
// =====================================================================

test("2B NM restart triggers SMC re-reconciliation from fresh facts, without re-activating the AP", async () => {
  const client = new FakeNmClient(); // home STA active, no AP
  const adapter = makeAdapter(client);
  const controller = new SetupModeController({ adapter });
  const control = new SetupModeControlService({ controller });
  let notifications = 0;
  adapter.setOnNmRecoverySettled(async () => {
    notifications += 1;
    await control.reconcileAndNote();
  });

  await control.reconcileAndNote();
  assert.equal(controller.getSetupModeStatus().state, "NORMAL");

  await controller.enterSetupMode();
  assert.equal(controller.getSetupModeStatus().state, "SETUP_ACTIVE");
  const apActivations = client.calls.activateConnection.filter((p) => p === "/Settings/AP").length;

  // NM restarts; the new incarnation autoconnected the home STA (no AP).
  client.simulateNmRestart({ homeActive: true });
  await adapter.onNetworkManagerReappeared();

  assert.equal(notifications, 1, "hook fired once after the recovery pass settled");
  assert.equal(control.reconciled, true);
  assert.equal(controller.getSetupModeStatus().state, "NORMAL", "SMC derived NORMAL from fresh STA facts");
  assert.equal((await adapter.getFacts()).apActive, false);
  assert.equal(
    client.calls.activateConnection.filter((p) => p === "/Settings/AP").length,
    apActivations,
    "reconciliation never activates the Setup AP",
  );
});

test("2B a throwing recovery-settled listener never breaks NM recovery", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client, { logger: { warn() {}, info() {}, error() {} } });
  adapter.setOnNmRecoverySettled(async () => { throw new Error("listener boom"); });
  client.simulateNmRestart({ homeActive: true });
  const result = await adapter.onNetworkManagerReappeared();
  assert.notEqual(result.action, "closed");
  assert.equal((await adapter.getFacts()).staConfirmed, true);
  // Unsubscribe works and clearing with null is accepted.
  const off = adapter.setOnNmRecoverySettled(null);
  off();
});

// =====================================================================
// Stage 2C-R1 F3: getStatus apVerified uses the anchored AP profile,
// not merely a same-named/same-id profile.
// =====================================================================

test("F3 getStatus: anchored AP verifies; same-id rogue profile with another UUID does not", async () => {
  const client = new FakeNmClient({ apActive: true, staActive: false });
  const adapter = makeAdapter(client);
  let status = await adapter.getStatus();
  assert.equal(status.apActive, true);
  assert.equal(status.apVerified, true, "anchored AP profile active+IPv4 verifies");

  // Rogue profile reusing the AP id ("miroli-setup-ap") under a foreign
  // UUID becomes the active connection: legacy id-based apActive reads
  // true, anchored verification must not.
  client.profiles.set("/Settings/Rogue", {
    connection: {
      id: "miroli-setup-ap", uuid: OTHER_UUID, type: "802-11-wireless", "interface-name": "wlan0",
    },
    "802-11-wireless": { mode: "ap", ssid: Buffer.from("Miroli-Setup") },
  });
  client.forceActive("/Settings/Rogue");
  status = await adapter.getStatus();
  assert.equal(status.apActive, true, "id-based legacy field still reads true (documented weakness)");
  assert.equal(status.apVerified, false, "foreign UUID never verifies as the anchored AP");
});

test("F3 getStatus: apVerified is false without AP config or STA active", async () => {
  const client = new FakeNmClient(); // home STA active
  const adapter = makeAdapter(client);
  assert.equal((await adapter.getStatus()).apVerified, false);

  const unconfigured = new NetworkManagerDbusAdapter({ client, enableTryConnect: true });
  client.forceActive("/Settings/AP");
  assert.equal((await unconfigured.getStatus()).apVerified, false, "no anchor configured → never verified");
});

test("R2 raw success in same generation but STA not verified in fresh facts: no restored claim", async () => {
  const client = new FakeNmClient();
  const adapter = makeAdapter(client);
  await adapter.activateSetupAp();
  // Home profile stops verifying as STA before restoration runs.
  client.profiles.get("/Settings/Home")["802-11-wireless"].mode = "ap";
  const facts = await adapter.deactivateSetupAp();
  assert.equal(facts.apDeactivated, true);
  assert.equal(facts.staRestoreOutcome, "restore-failed");
  assert.equal(facts.staConfirmed, false);
});
