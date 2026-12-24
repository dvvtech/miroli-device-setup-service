#!/usr/bin/env python3
"""NetworkManager Wi-Fi spike experiments for Miroli (Raspberry Pi, NM 1.52).

SAFETY RULES (enforced by this script):
- Never prints Wi-Fi passwords/PSKs.
- Deletes ONLY profiles created by this spike run, after triple-check:
    connection.id == "miroli-setup-<uuid>", uuid field == that suffix,
    type == "802-11-wireless" (plus expected SSID when the attempt is live).
- Profile creation/deletion requires SPIKE_ALLOW_PROFILE_MUTATION=1.
- ANY radio activation requires additionally:
    SPIKE_ALLOW_RADIO=1 and SPIKE_CONFIRM_PHYSICAL_ACCESS=1
  (the Pi 3 has a single Wi-Fi radio; activation drops the SSH session).
- Radio experiments take the test SSID/PSK only from environment variables
  SPIKE_TEST_SSID / SPIKE_TEST_PSK. Profile-flag experiments use a fake SSID
  and a fake PSK and NEVER activate the profile.

Requires on the device: python3 + python3-dbus (dbus module).
Run as root for Settings mutations (polkit); inventory works unprivileged.
"""
import argparse
import json
import os
import sys
import time
import uuid as uuidlib

import dbus

NM = "org.freedesktop.NetworkManager"
NM_PATH = "/org/freedesktop/NetworkManager"
SETTINGS_PATH = NM_PATH + "/Settings"
IFACE_NM = NM
IFACE_SET = NM + ".Settings"
IFACE_CONN = NM + ".Settings.Connection"
IFACE_ACTIVE = NM + ".Connection.Active"
IFACE_IP4 = NM + ".IP4Config"
PROPS = "org.freedesktop.DBus.Properties"

# AddConnection2 flags on the target NM 1.52.1, confirmed empirically
# (NM error text: "Requires either to-disk (0x1) or in-memory (0x2) flags").
# There is NO volatile flag bit in 1.52: values 4..7 return "Unknown flags"
# and args {'volatile': ...} returns "Unsupported argument 'volatile'".
# VOLATILE=0x04 is kept ONLY so `flags --flag VOLATILE` reproduces that error.
FLAG_TO_DISK = 0x01
FLAG_IN_MEMORY = 0x02
FLAG_VOLATILE = 0x04  # unsupported on NM 1.52.1 (see above)
FLAGS = {"IN_MEMORY": FLAG_IN_MEMORY, "TO_DISK": FLAG_TO_DISK, "VOLATILE": FLAG_VOLATILE}

# ActiveConnection.State values
ST_UNKNOWN, ST_ACTIVATING, ST_ACTIVATED, ST_DEACTIVATING, ST_DEACTIVATED = 0, 1, 2, 3, 4

FAKE_SSID = "Miroli-Spike-NoSuchNetwork"
FAKE_PSK = "miroli-spike-fake-psk"  # not a real credential; profile never activated
PREFIX = "miroli-setup-"


def emit(event, **kw):
    print(json.dumps({"event": event, **kw}, default=str), flush=True)


def redact(settings):
    out = {}
    for section, values in settings.items():
        out[str(section)] = {
            str(k): ("<redacted>" if str(k) in ("psk", "password") else v)
            for k, v in values.items()
        }
    return out


class NMClient:
    def __init__(self):
        self.bus = dbus.SystemBus()
        self.nm = self.bus.get_object(NM, NM_PATH)
        self.settings = self.bus.get_object(NM, SETTINGS_PATH)

    def prop(self, path, iface, name):
        obj = self.bus.get_object(NM, str(path))
        return obj.Get(iface, name, dbus_interface=PROPS)

    # --- profiles -------------------------------------------------------
    def list_connections(self):
        return [str(p) for p in self.settings.ListConnections(dbus_interface=IFACE_SET)]

    def get_settings(self, path):
        obj = self.bus.get_object(NM, str(path))
        return obj.GetSettings(dbus_interface=IFACE_CONN)

    def conn_props(self, path):
        return {
            "Unsaved": self.prop(path, IFACE_CONN, "Unsaved"),
            "Flags": self.prop(path, IFACE_CONN, "Flags"),
            "Filename": self.prop(path, IFACE_CONN, "Filename"),
        }

    def profile_summary(self, path):
        st = self.get_settings(path)
        con = st.get("connection", {})
        ssid = st.get("802-11-wireless", {}).get("ssid")
        if ssid is not None:
            ssid = bytes(ssid).decode("utf-8", "replace")
        return {
            "path": str(path),
            "id": str(con.get("id", "")),
            "uuid": str(con.get("uuid", "")),
            "type": str(con.get("type", "")),
            "ssid": ssid,
            **self.conn_props(path),
        }

    def snapshot(self):
        return [self.profile_summary(p) for p in self.list_connections()]

    def is_spike_owned(self, path, settings=None):
        """Triple-check: id suffix == uuid, type wireless. Returns uuid or None."""
        st = settings or self.get_settings(path)
        con = st.get("connection", {})
        cid, cuuid, ctype = str(con.get("id", "")), str(con.get("uuid", "")), str(con.get("type", ""))
        if ctype != "802-11-wireless":
            return None
        if not cid.startswith(PREFIX):
            return None
        if cid[len(PREFIX):] != cuuid or not cuuid:
            return None
        return cuuid

    def safe_delete(self, path, expected_ssid=None, why=""):
        """Delete only a triple-checked spike profile; verify it is gone."""
        own_uuid = self.is_spike_owned(path)
        if own_uuid is None:
            emit("delete_refused_not_spike_owned", path=str(path), why=why)
            return False
        if expected_ssid is not None:
            ssid = bytes(self.get_settings(path).get("802-11-wireless", {}).get("ssid", b"")).decode("utf-8", "replace")
            if ssid != expected_ssid:
                emit("delete_refused_ssid_mismatch", path=str(path), why=why)
                return False
        obj = self.bus.get_object(NM, str(path))
        obj.Delete(dbus_interface=IFACE_CONN)
        gone = str(path) not in self.list_connections()
        emit("profile_deleted", path=str(path), uuid=own_uuid, gone=gone, why=why)
        return gone

    # --- devices / activation ------------------------------------------
    def wifi_device_path(self, iface="wlan0"):
        for dev in self.nm.GetDevices(dbus_interface=IFACE_NM):
            if str(self.prop(dev, NM + ".Device", "Interface")) == iface:
                return str(dev)
        raise RuntimeError(f"device {iface} not found")

    def activate(self, conn_path, device_path):
        return str(self.nm.ActivateConnection(
            dbus.ObjectPath(str(conn_path)), dbus.ObjectPath(str(device_path)),
            dbus.ObjectPath("/"), dbus_interface=IFACE_NM))

    def deactivate(self, active_path):
        self.nm.DeactivateConnection(dbus.ObjectPath(str(active_path)), dbus_interface=IFACE_NM)

    def wait_activated(self, active_path, timeout_s):
        """Poll State; success only at activated with IPv4 AddressData.
        Returns (ok, transitions, ip4_addresses)."""
        transitions, deadline = [], time.time() + timeout_s
        seen = None
        while time.time() < deadline:
            state = int(self.prop(active_path, IFACE_ACTIVE, "State"))
            if state != seen:
                transitions.append({"state": state, "t": round(timeout_s - (deadline - time.time()), 1)})
                seen = state
            if state == ST_ACTIVATED:
                ip4 = str(self.prop(active_path, IFACE_ACTIVE, "Ip4Config"))
                if ip4 != "/":
                    addrs = self.prop(ip4, IFACE_IP4, "AddressData")
                    if addrs:
                        return True, transitions, [dict(a) for a in addrs]
            if state == ST_DEACTIVATED:
                return False, transitions, []
            time.sleep(0.5)
        return False, transitions, []


def wireless_settings(attempt_uuid, ssid, psk, conn_id=None, with_user_data=False,
                      interface_name=None):
    con = {
        "id": conn_id or f"{PREFIX}{attempt_uuid}",
        "uuid": attempt_uuid,
        "type": "802-11-wireless",
        "autoconnect": dbus.Boolean(False),
    }
    if interface_name:
        con["interface-name"] = interface_name
    if with_user_data:
        con["user-data"] = {"miroli-spike": "1", "attempt-uuid": attempt_uuid}
    # Plain nested dicts: dbus-python marshals them using the introspected
    # a{sa{sv}} in-signature of AddConnection2/Update2. (Explicit outer
    # dbus.Dictionary(signature='a{sa{sv}}') raises in dbus-python 1.4.0.)
    return {
        "connection": con,
        "802-11-wireless": {"ssid": dbus.ByteArray(ssid.encode()), "mode": "infrastructure"},
        "802-11-wireless-security": {"key-mgmt": "wpa-psk", "psk": psk},
        "ipv4": {"method": "auto"},
        "ipv6": {"method": "auto"},
    }


def disk_file(profile_id):
    name = profile_id + ".nmconnection"
    for d in ("/etc/NetworkManager/system-connections", "/run/NetworkManager/system-connections"):
        p = os.path.join(d, name)
        if os.path.exists(p):
            return p
    # netplan-style escaped names only apply to netplan files; also scan dirs
    for d in ("/etc/NetworkManager/system-connections", "/run/NetworkManager/system-connections"):
        try:
            for f in os.listdir(d):
                if profile_id in f:
                    return os.path.join(d, f)
        except OSError:
            pass
    return None


def require(env_name):
    if os.environ.get(env_name) != "1":
        emit("gate_blocked", missing=env_name,
             hint=f"set {env_name}=1 only in a supervised spike window")
        sys.exit(2)


# --- subcommands ---------------------------------------------------------
def cmd_inventory(cli, _):
    nm = cli.nm
    info = {
        "nm_version": str(cli.prop(NM_PATH, IFACE_NM, "Version")),
        "wireless_enabled": bool(cli.prop(NM_PATH, IFACE_NM, "WirelessEnabled")),
        "devices": [],
        "active_connections": [],
        "profiles": cli.snapshot(),
    }
    for dev in nm.GetDevices(dbus_interface=IFACE_NM):
        info["devices"].append({
            "path": str(dev),
            "interface": str(cli.prop(dev, NM + ".Device", "Interface")),
            "device_type": int(cli.prop(dev, NM + ".Device", "DeviceType")),
            "state": int(cli.prop(dev, NM + ".Device", "State")),
        })
    for act in cli.prop(NM_PATH, IFACE_NM, "ActiveConnections"):
        ip4 = str(cli.prop(act, IFACE_ACTIVE, "Ip4Config"))
        info["active_connections"].append({
            "path": str(act),
            "connection": str(cli.prop(act, IFACE_ACTIVE, "Connection")),
            "uuid": str(cli.prop(act, IFACE_ACTIVE, "Uuid")),
            "state": int(cli.prop(act, IFACE_ACTIVE, "State")),
            "ip4_config": ip4,
            "ip4_addresses": [dict(a) for a in cli.prop(ip4, IFACE_IP4, "AddressData")] if ip4 != "/" else [],
        })
    emit("inventory", **info)


def cmd_snapshot(cli, args):
    with open(args.out, "w") as f:
        json.dump(cli.snapshot(), f, indent=2, default=str)
    emit("snapshot_written", path=args.out, count=len(cli.snapshot()))


def cmd_check_restart(cli, args):
    before = {p["uuid"]: p for p in json.load(open(args.snapshot))}
    now = {p["uuid"]: p for p in cli.snapshot()}
    emit("restart_diff",
         survived=sorted(set(before) & set(now)),
         disappeared=sorted(set(before) - set(now)),
         appeared=sorted(set(now) - set(before)))


def cmd_flags(cli, args):
    """Stage 2: create (never activate) a fake-SSID profile per flag, observe
    persistence, delete only that profile, verify baseline is untouched."""
    require("SPIKE_ALLOW_PROFILE_MUTATION")
    baseline = {p["uuid"] for p in cli.snapshot()}
    attempt = str(uuidlib.uuid4())
    settings = wireless_settings(attempt, FAKE_SSID, FAKE_PSK, with_user_data=True)
    result = {}
    try:
        if args.flag == "ADDCONNECTION":
            path = str(cli.settings.AddConnection(settings, dbus_interface=IFACE_SET))
            result = {}
        else:
            path, result = cli.settings.AddConnection2(
                settings, dbus.UInt32(FLAGS[args.flag]),
                dbus.Dictionary({}, signature="sv"), dbus_interface=IFACE_SET)
            path = str(path)
    except dbus.DBusException as e:
        # Retry once without user-data (records whether NM accepts it at all).
        emit("addconnection2_failed", flag=args.flag, error=str(e.get_dbus_name()),
             detail=str(e)[:300])
        settings = wireless_settings(attempt, FAKE_SSID, FAKE_PSK, with_user_data=False)
        try:
            if args.flag == "ADDCONNECTION":
                path = str(cli.settings.AddConnection(settings, dbus_interface=IFACE_SET))
                result = {}
            else:
                path, result = cli.settings.AddConnection2(
                    settings, dbus.UInt32(FLAGS[args.flag]),
                    dbus.Dictionary({}, signature="sv"), dbus_interface=IFACE_SET)
                path = str(path)
        except dbus.DBusException as e:
            emit("addconnection2_retry_failed", flag=args.flag,
                 error=str(e.get_dbus_name()), detail=str(e)[:300])
            return
        emit("addconnection2_retry_without_user_data_ok", flag=args.flag, path=path)
    summary = cli.profile_summary(path)
    readback = redact(cli.get_settings(path))
    emit("profile_created_never_activated", flag=args.flag, path=path, result=dict(result),
         summary=summary,
         user_data_readback=readback.get("connection", {}).get("user-data", "<absent>"),
         unsaved=summary["Unsaved"], conn_flags=summary["Flags"],
         filename=summary["Filename"], disk_file=disk_file(summary["id"]))
    deleted = cli.safe_delete(path, expected_ssid=FAKE_SSID, why=f"flags-{args.flag}")
    after = {p["uuid"] for p in cli.snapshot()}
    emit("baseline_restored", flag=args.flag, deleted=deleted,
         baseline_unchanged=(after == baseline),
         attempt_gone=(attempt not in after))


def radio_gate():
    require("SPIKE_ALLOW_PROFILE_MUTATION")
    require("SPIKE_ALLOW_RADIO")
    require("SPIKE_CONFIRM_PHYSICAL_ACCESS")


def test_creds(args):
    ssid = os.environ.get("SPIKE_TEST_SSID")
    psk = os.environ.get("SPIKE_TEST_PSK")
    if not ssid or not psk:
        emit("missing_test_creds", hint="set SPIKE_TEST_SSID and SPIKE_TEST_PSK (test AP only)")
        sys.exit(2)
    if args.wrong_password:
        psk = psk + "-wrong-spike"
    return ssid, psk


def cmd_connect_test(cli, args):
    """Stage 3: create temp profile, activate BY PATH, require activated+IPv4."""
    radio_gate()
    ssid, psk = test_creds(args)
    dev = cli.wifi_device_path(args.interface)
    attempt = str(uuidlib.uuid4())
    settings = wireless_settings(attempt, ssid, psk, with_user_data=args.user_data,
                                 interface_name=args.interface)
    path, _ = cli.settings.AddConnection2(
        settings, dbus.UInt32(FLAGS[args.flag]), dbus.Dictionary({}, signature="sv"),
        dbus_interface=IFACE_SET)
    emit("temp_profile_created", path=str(path), uuid=attempt, flag=args.flag)
    active = cli.activate(path, dev)
    ok, transitions, addrs = cli.wait_activated(active, args.timeout)
    emit("connect_result", ok=ok, active_path=active, transitions=transitions,
         ip4=addrs, scenario="wrong_password" if args.wrong_password else "correct_password")
    if ok:
        cli.deactivate(active)
    cli.safe_delete(path, expected_ssid=ssid, why="connect-test cleanup")


def cmd_promotion(cli, args):
    """Stage 4: temp active -> permanent (new TO_DISK profile) active by path
    -> only then delete temp. Or --mode update2: Update2(temp, TO_DISK)."""
    radio_gate()
    ssid, psk = test_creds(args)
    dev = cli.wifi_device_path(args.interface)
    attempt = str(uuidlib.uuid4())
    # VOLATILE does not exist on NM 1.52.1 -> IN_MEMORY temp (helper deletes it).
    # connection.user-data is an unknown property on 1.52.1 -> not sent.
    tmp_settings = wireless_settings(attempt, ssid, psk, with_user_data=False,
                                     interface_name=args.interface)
    tmp_path, _ = cli.settings.AddConnection2(
        tmp_settings, dbus.UInt32(FLAGS.IN_MEMORY), dbus.Dictionary({}, signature="sv"),
        dbus_interface=IFACE_SET)
    tmp_path = str(tmp_path)
    ok, tr, addrs = cli.wait_activated(cli.activate(tmp_path, dev), args.timeout)
    emit("temp_activated", ok=ok, transitions=tr, ip4=addrs)
    if not ok:
        emit("promotion_aborted_temp_not_activated")
        cli.safe_delete(tmp_path, expected_ssid=ssid, why="promotion abort")
        return
    if args.mode == "update2":
        obj = cli.bus.get_object(NM, tmp_path)
        result = obj.Update2(tmp_settings, dbus.UInt32(FLAGS.TO_DISK),
                             dbus.Dictionary({}, signature="sv"),
                             dbus_interface=IFACE_CONN)
        summary = cli.profile_summary(tmp_path)
        emit("update2_done", result=dict(result), summary=summary,
             disk_file=disk_file(summary["id"]),
             note="check same path still active, then reboot-check in supervised window")
        if args.cleanup:
            for act in cli.prop(NM_PATH, IFACE_NM, "ActiveConnections"):
                if str(cli.prop(act, IFACE_ACTIVE, "Connection")) == tmp_path:
                    cli.deactivate(act)
            cli.safe_delete(tmp_path, expected_ssid=ssid, why="update2 cleanup")
        return
    # mode == new-profile
    perm_uuid = str(uuidlib.uuid4())
    perm_settings = wireless_settings(
        perm_uuid, ssid, psk, conn_id=f"miroli-permanent-{perm_uuid}",
        interface_name=args.interface)
    perm_path, _ = cli.settings.AddConnection2(
        perm_settings, dbus.UInt32(FLAGS.TO_DISK), dbus.Dictionary({}, signature="sv"),
        dbus_interface=IFACE_SET)
    perm_path = str(perm_path)
    perm_active = cli.activate(perm_path, dev)
    ok2, tr2, addrs2 = cli.wait_activated(perm_active, args.timeout)
    active_uuid = str(cli.prop(perm_active, IFACE_ACTIVE, "Uuid"))
    emit("permanent_activation", ok=ok2, transitions=tr2, ip4=addrs2,
         path=perm_path, active_uuid_is_permanent=(active_uuid == perm_uuid))
    if not ok2:
        emit("permanent_failed_temp_kept_for_ap_restore")
        # Safe: remove only the failed permanent profile; temp is NOT deleted here.
        # (Temp id obeys the spike prefix; permanent id uses miroli-permanent-,
        # so delete it by exact uuid match via a dedicated check.)
        st = cli.get_settings(perm_path)
        if str(st["connection"].get("uuid")) == perm_uuid:
            cli.bus.get_object(NM, perm_path).Delete(dbus_interface=IFACE_CONN)
            emit("failed_permanent_deleted", path=perm_path)
        return
    cli.safe_delete(tmp_path, expected_ssid=ssid, why="promotion: permanent confirmed")
    still = str(cli.prop(perm_active, IFACE_ACTIVE, "Uuid")) == perm_uuid
    emit("promotion_done", permanent_still_active=still, permanent_path=perm_path)
    if not args.keep_permanent:
        cli.deactivate(perm_active)
        st = cli.get_settings(perm_path)
        if str(st["connection"].get("uuid")) == perm_uuid:
            cli.bus.get_object(NM, perm_path).Delete(dbus_interface=IFACE_CONN)
            emit("permanent_cleaned_up", path=perm_path)


def cmd_duplicates(cli, args):
    """Stage 5: two profiles, same SSID. Activate the SECOND by explicit path
    (requires radio gate); also try auto-select via connection '/'."""
    radio_gate()
    ssid, psk = test_creds(args)
    dev = cli.wifi_device_path(args.interface)
    paths = []
    for _ in range(2):
        u = str(uuidlib.uuid4())
        s = wireless_settings(u, ssid, psk, interface_name=args.interface)
        p, _ = cli.settings.AddConnection2(
            s, dbus.UInt32(FLAGS.IN_MEMORY), dbus.Dictionary({}, signature="sv"),
            dbus_interface=IFACE_SET)
        paths.append((str(p), u))
    emit("duplicates_created", paths=[p for p, _ in paths])
    active = cli.activate(paths[1][0], dev)
    ok, tr, addrs = cli.wait_activated(active, args.timeout)
    emit("explicit_second_activation", ok=ok, transitions=tr, ip4=addrs,
         active_uuid=str(cli.prop(active, IFACE_ACTIVE, "Uuid")),
         expected_second_uuid=paths[1][1])
    if ok:
        cli.deactivate(active)
    auto_active = cli.nm.ActivateConnection(
        dbus.ObjectPath("/"), dbus.ObjectPath(dev), dbus.ObjectPath("/"),
        dbus_interface=IFACE_NM)
    ok3, tr3, _ = cli.wait_activated(str(auto_active), args.timeout)
    emit("auto_select_activation", ok=ok3, transitions=tr3,
         active_uuid=str(cli.prop(str(auto_active), IFACE_ACTIVE, "Uuid")) if ok3 else None)
    if ok3:
        cli.deactivate(str(auto_active))
    for p, _u in paths:
        cli.safe_delete(p, expected_ssid=ssid, why="duplicates cleanup")


def cmd_restore_ap(cli, args):
    """Stage 6: delete only the triple-checked temp profile, then activate the
    EXISTING Setup AP profile by uuid and require activated+IPv4."""
    radio_gate()
    by_uuid = {p["uuid"]: p["path"] for p in cli.snapshot()}
    if args.ap_uuid not in by_uuid:
        emit("ap_profile_not_found", ap_uuid=args.ap_uuid,
             known=sorted(by_uuid))
        sys.exit(2)
    if args.temp_path:
        cli.safe_delete(args.temp_path, why="restore-ap step 1")
    dev = cli.wifi_device_path(args.interface)
    active = cli.activate(by_uuid[args.ap_uuid], dev)
    ok, tr, addrs = cli.wait_activated(active, args.timeout)
    emit("ap_restore_result", ok=ok, transitions=tr, ip4=addrs,
         active_uuid=str(cli.prop(active, IFACE_ACTIVE, "Uuid")))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("inventory")
    p = sub.add_parser("snapshot"); p.add_argument("--out", required=True)
    p = sub.add_parser("check-restart"); p.add_argument("--snapshot", required=True)
    p = sub.add_parser("flags"); p.add_argument("--flag", required=True,
                   choices=["VOLATILE", "IN_MEMORY", "TO_DISK", "ADDCONNECTION"])
    for name in ("connect-test", "promotion", "duplicates"):
        p = sub.add_parser(name)
        p.add_argument("--timeout", type=float, default=30.0)
        p.add_argument("--interface", default="wlan0")
        if name == "connect-test":
            p.add_argument("--flag", default="IN_MEMORY",
                           choices=["IN_MEMORY", "TO_DISK"])
            p.add_argument("--wrong-password", action="store_true")
            p.add_argument("--user-data", action="store_true")
        if name == "promotion":
            p.add_argument("--mode", default="new-profile", choices=["new-profile", "update2"])
            p.add_argument("--keep-permanent", action="store_true")
            p.add_argument("--cleanup", action="store_true", help="update2 mode: delete after")
    p = sub.add_parser("restore-ap")
    p.add_argument("--ap-uuid", required=True)
    p.add_argument("--temp-path", default=None)
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--interface", default="wlan0")
    args = ap.parse_args()

    cli = NMClient()
    {"inventory": cmd_inventory, "snapshot": cmd_snapshot,
     "check-restart": cmd_check_restart, "flags": cmd_flags,
     "connect-test": cmd_connect_test, "promotion": cmd_promotion,
     "duplicates": cmd_duplicates, "restore-ap": cmd_restore_ap}[args.cmd](cli, args)


if __name__ == "__main__":
    main()
