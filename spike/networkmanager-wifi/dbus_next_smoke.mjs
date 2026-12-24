// Stage 2 smoke test: dbus-next@0.10.2 against the live system bus (read-only).
// Run on the Pi: node dbus_next_smoke.mjs   (no secret values are printed)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const dbus = require("dbus-next");

const NM = "org.freedesktop.NetworkManager";
const SECRET = /psk|password|passphrase|secret/i;

function unwrap(v) {
  if (v && typeof v === "object" && "signature" in v && "value" in v) return unwrap(v.value);
  if (Array.isArray(v)) return v.map(unwrap);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = SECRET.test(k) ? "<redacted>" : unwrap(val);
    return out;
  }
  if (Buffer.isBuffer(v)) return { $bytes: v.toString("utf8") };
  return typeof v === "bigint" ? v.toString() : v;
}

const log = (step, obj) => console.log(JSON.stringify({ step, ...obj }));

async function main() {
  const bus = dbus.systemBus();
  log("bus", { created: bus.constructor.name });

  const nmObj = await bus.getProxyObject(NM, "/org/freedesktop/NetworkManager");
  const nm = nmObj.getInterface(NM);
  const props = nmObj.getInterface("org.freedesktop.DBus.Properties");
  const ver = await props.Get(NM, "Version");
  const state = await props.Get(NM, "State");
  log("nm", { version: unwrap(ver), state: unwrap(state) });

  const settingsObj = await bus.getProxyObject(NM, "/org/freedesktop/NetworkManager/Settings");
  const settings = settingsObj.getInterface(NM + ".Settings");
  const connPaths = await settings.ListConnections();
  log("profiles", { count: connPaths.length, paths: connPaths.map(String) });
  for (const p of connPaths) {
    const o = await bus.getProxyObject(NM, String(p));
    const c = o.getInterface(NM + ".Settings.Connection");
    const s = unwrap(await c.GetSettings());
    const con = s.connection ?? {};
    log("profile", { path: String(p), id: con.id ?? null, type: con.type ?? null,
      uuid_tail: String(con.uuid ?? "").slice(-4), sections: Object.keys(s) });
  }

  const devPaths = await nm.GetDevices();
  let wlanPath = null;
  const devProps = nmObj.getInterface("org.freedesktop.DBus.Properties");
  for (const dp of devPaths) {
    const o = await bus.getProxyObject(NM, String(dp));
    const dp8 = o.getInterface("org.freedesktop.DBus.Properties");
    const iface = unwrap(await dp8.Get(NM + ".Device", "Interface"));
    const dtype = unwrap(await dp8.Get(NM + ".Device", "DeviceType"));
    log("device", { path: String(dp), iface, dtype });
    if (iface === "wlan0") wlanPath = String(dp);
  }
  if (!wlanPath) throw new Error("wlan0 not found");

  const activePaths = unwrap(await props.Get(NM, "ActiveConnections"));
  for (const ap of activePaths) {
    const o = await bus.getProxyObject(NM, String(ap));
    const aprops = o.getInterface("org.freedesktop.DBus.Properties");
    const st = unwrap(await aprops.Get(NM + ".Connection.Active", "State"));
    const ip4path = unwrap(await aprops.Get(NM + ".Connection.Active", "Ip4Config"));
    let addr = null;
    if (ip4path && ip4path !== "/") {
      const i4 = await bus.getProxyObject(NM, String(ip4path));
      const i4p = i4.getInterface("org.freedesktop.DBus.Properties");
      const ad = unwrap(await i4p.Get(NM + ".IP4Config", "AddressData"));
      addr = Array.isArray(ad) && ad[0] ? ad[0].address : null;
    }
    log("active", { path: String(ap), state: st, hasIpv4: Boolean(addr) });
  }

  const wObj = await bus.getProxyObject(NM, wlanPath);
  const wireless = wObj.getInterface(NM + ".Device.Wireless");
  const aps = await wireless.GetAccessPoints();
  log("access_points_cached", { count: aps.length, requestScanCalled: false });

  // Signal subscription mechanics: attach listeners, wait briefly, report. No
  // network change is made to provoke a signal, so zero messages is inconclusive.
  let messages = 0;
  const onMsg = () => { messages += 1; };
  if (typeof bus.on === "function") bus.on("message", onMsg);
  props.on("PropertiesChanged", () => { messages += 1000; });
  await new Promise((r) => setTimeout(r, 3000));
  log("signals", { listenerAttached: typeof props.on === "function", messagesSeen: messages,
    note: messages === 0 ? "no traffic in window (inconclusive, subscription itself ok)" : "signal traffic observed" });

  log("SMOKE_PASS", {});
  process.exit(0);
}

main().catch((e) => { console.log(JSON.stringify({ step: "SMOKE_FAIL", error: String(e && e.message || e) })); process.exit(1); });
