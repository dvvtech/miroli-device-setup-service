// Stage 2A: production Setup Mode adapter primitives on
// NetworkManagerDbusAdapter, exercised against an in-memory fake
// NetworkManager client (mock D-Bus surface). No real radio, D-Bus bus,
// systemd unit or production entrypoint is involved.
import test from "node:test";
import assert from "node:assert/strict";
import { NetworkManagerDbusAdapter } from "../../helper/network/network-manager-dbus-adapter.js";
import { SetupModeController } from "../../helper/setup-mode/controller.js";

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
          "interface-name": "wlan0",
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
    const active = this.actives.get(path);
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
