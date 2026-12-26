import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import dbus from "dbus-next";
import { NmDbusClient } from "../../helper/network/nm-dbus-client.js";

async function privateBus(t) {
  const daemon = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1", "--address=unix:tmpdir=/tmp"]);
  const buses = [];
  t.after(() => {
    for (const bus of buses) bus.disconnect();
    daemon.kill();
  });
  const lines = createInterface({ input: daemon.stdout });
  const [busAddress] = await Promise.race([
    once(lines, "line"),
    once(daemon, "exit").then(() => { throw new Error("private bus exited before startup"); }),
  ]);
  assert.match(busAddress, /^unix:/); // Never fall back to the host bus.
  for (let i = 0; i < 3; i++) buses.push(dbus.sessionBus({ busAddress }));
  return buses;
}

test("D10: private D-Bus delivers genuine NM owner changes only", {
  skip: process.platform !== "linux", timeout: 15000,
}, async (t) => {
  const buses = await privateBus(t);
  const [watch, a, b] = buses;
  const client = new NmDbusClient({ busFactory: () => watch });
  const name = "org.freedesktop.NetworkManager";
  const driver = "org.freedesktop.DBus";
  const path = "/org/freedesktop/DBus";
  const changes = [];
  const delivered = [];
  watch.on("message", m => {
    if (m.member === "NameOwnerChanged" && m.body[0] === name) {
      delivered.push([m.type, m.sender, ...m.body.slice(1)]);
    }
  });
  const stop = await client.watchNmRestarts(change => changes.push(change));
  // The driver sends replies in order. A round trip after each action
  // witnesses delivery even when the code under test misses a callback.
  const barrier = () => watch.call(new dbus.Message({
    destination: driver, path, interface: driver, member: "GetId",
  }));
  await a.requestName(name, dbus.NameFlag.ALLOW_REPLACEMENT | dbus.NameFlag.DO_NOT_QUEUE);
  await barrier();
  assert.deepEqual(delivered, [[4, driver, "", a.name]]);
  assert.deepEqual(changes, [{ oldOwner: "", newOwner: a.name }]);
  const spoof = dbus.Message.newSignal(path, driver, "NameOwnerChanged", "sss", [name, a.name, ""]);
  spoof.destination = watch.name;
  b.send(spoof);
  await b.requestName(name, dbus.NameFlag.REPLACE_EXISTING);
  await b.releaseName(name);
  await a.requestName(name, 0);
  await barrier();
  assert.deepEqual(delivered.slice(1), [
    [4, b.name, a.name, ""], [4, driver, a.name, b.name],
    [4, driver, b.name, ""], [4, driver, "", a.name],
  ]);
  assert.deepEqual(changes, [
    { oldOwner: "", newOwner: a.name }, { oldOwner: a.name, newOwner: b.name },
    { oldOwner: b.name, newOwner: "" }, { oldOwner: "", newOwner: a.name },
  ]);
  stop();
  await barrier();
  await a.releaseName(name);
  await barrier();
  assert.equal(changes.length, 4);
});

async function profileBus(t) {
  const [watch, a, b] = await privateBus(t);
  const name = "org.freedesktop.NetworkManager";
  const path = "/Settings/1";
  const received = [];
  class Profile extends dbus.interface.Interface {
    constructor(id) { super(name + ".Settings.Connection"); this.id = id; }
    GetSettings() { return { connection: { id: new dbus.Variant("s", this.id) } }; }
    Delete() { received.push(this.id); }
  }
  Profile.configureMembers({ methods: {
    GetSettings: { inSignature: "", outSignature: "a{sa{sv}}" },
    Delete: { inSignature: "", outSignature: "" },
  } });
  a.export(path, new Profile("a"));
  b.export(path, new Profile("b"));
  await a.requestName(name, dbus.NameFlag.ALLOW_REPLACEMENT | dbus.NameFlag.DO_NOT_QUEUE);
  const client = new NmDbusClient({ busFactory: () => watch });
  return { watch, a, b, name, path, received, client };
}

for (const disconnect of [true, false]) {
  test(`F3: retry after missed replacement, old owner ${disconnect ? "disconnected" : "still reachable"}`, {
    skip: process.platform !== "linux", timeout: 15000,
  }, async t => {
    const { watch, a, b, name, path, received, client } = await profileBus(t);
    const call = watch.call.bind(watch);
    watch.call = message => {
      if (message.member === "AddMatch") throw new Error("first AddMatch failed");
      return call(message);
    };
    const changes = [];
    const subscribe = () => client.watchNmRestarts(change => changes.push(change));
    await assert.rejects(subscribe(), { code: "network_manager_unavailable" });
    watch.call = call;
    assert.equal((await client.getProfileSettings(path)).connection.id, "a");
    const oldOwner = a.name;
    if (disconnect) {
      a.disconnect();
      const driver = "org.freedesktop.DBus";
      while ((await b.call(new dbus.Message({
        destination: driver, path: "/org/freedesktop/DBus", interface: driver,
        member: "NameHasOwner", signature: "s", body: [oldOwner],
      }))).body[0]) { /* wait for the driver to observe the disconnect */ }
    }
    await b.requestName(name, dbus.NameFlag.REPLACE_EXISTING | dbus.NameFlag.DO_NOT_QUEUE);
    const stop = await subscribe();
    const settings = await client.getProfileSettings(path);
    await client.deleteConnection(path);
    assert.deepEqual([settings.connection.id, received], ["b", ["b"]]);
    assert.deepEqual(changes, [{ oldOwner, newOwner: b.name }]);
    stop();
  });
}

test("F2: a Delete delayed in transport cannot follow the NM name to a new owner", {
  skip: process.platform !== "linux", timeout: 15000,
}, async t => {
  const { watch, a, b, name, path, received, client } = await profileBus(t);
  let replaced;
  const changed = new Promise(resolve => { replaced = resolve; });
  const stop = await client.watchNmRestarts(() => replaced());
  await client.deleteConnection(path); // already owned before AddMatch
  assert.deepEqual(received, ["a"]);
  const call = watch.call.bind(watch);
  let destination;
  watch.call = async message => {
    if (message.member === "Delete") {
      destination = message.destination;
      await b.requestName(name, dbus.NameFlag.REPLACE_EXISTING);
      await changed;
    }
    return call(message);
  };
  await assert.rejects(client.withCurrentOwner(() => client.deleteConnection(path)),
    { code: "network_manager_unavailable" });
  assert.deepEqual(received, ["a", "a"]);
  assert.equal(destination, a.name);
  watch.call = call;
  await client.deleteConnection(path);
  assert.deepEqual(received, ["a", "a", "b"]);
  stop();
});
