#!/usr/bin/env python3
"""Profile lifecycle spike WITHOUT activation and WITHOUT any password.

Creates a wireless profile for SSID 'realme C61' (key-mgmt wpa-psk, no PSK)
with IN_MEMORY, verifies readback/identification, deletes it after triple
check; repeats with Update2 IN_MEMORY -> TO_DISK. Never activates, never
touches existing profiles, baseline UUID set must be unchanged at the end.
Run as root (polkit denies unprivileged Settings mutations).
"""
import os
import sys
import uuid as uuidlib

sys.path.insert(0, "/tmp")
import nm_spike as s  # noqa: E402
import dbus  # noqa: E402

SSID = "realme C61"
IFACE = "wlan0"


def emit(event, **kw):
    print(s.json.dumps({"event": event, **kw}, default=str), flush=True)


def settings(u):
    return {
        "connection": {
            "id": f"miroli-setup-{u}",
            "uuid": u,
            "type": "802-11-wireless",
            "autoconnect": False,
            "interface-name": IFACE,
        },
        "802-11-wireless": {
            "ssid": dbus.ByteArray(SSID.encode()),
            "mode": "infrastructure",
        },
        "802-11-wireless-security": {"key-mgmt": "wpa-psk"},  # NO psk anywhere
        "ipv4": {"method": "auto"},
        "ipv6": {"method": "auto"},
    }


def active_wifi_ssid(cli):
    for act in cli.prop(s.NM_PATH, s.IFACE_NM, "ActiveConnections"):
        conn = str(cli.prop(act, s.IFACE_ACTIVE, "Connection"))
        summ = cli.profile_summary(conn)
        if summ["type"] == "802-11-wireless":
            return summ["ssid"], conn
    return None, None


def is_active(cli, path):
    return any(
        str(cli.prop(a, s.IFACE_ACTIVE, "Connection")) == str(path)
        for a in cli.prop(s.NM_PATH, s.IFACE_NM, "ActiveConnections"))


def etc_file(pid):
    p = os.path.join("/etc/NetworkManager/system-connections", pid + ".nmconnection")
    return p if os.path.exists(p) else None


def main():
    cli = s.NMClient()
    baseline = cli.snapshot()
    base_uuids = {p["uuid"] for p in baseline}
    wifi_ssid, _ = active_wifi_ssid(cli)
    emit("prelim", baseline_count=len(baseline),
         baseline=[{"id": p["id"], "uuid": p["uuid"], "path": p["path"]} for p in baseline],
         active_wifi_ssid=wifi_ssid)
    assert wifi_ssid == "localhost:8080", f"unexpected active Wi-Fi SSID: {wifi_ssid}"

    results = {}

    # ---- Stage 2+3+4: IN_MEMORY create -> readback -> delete -------------
    u1 = str(uuidlib.uuid4())
    path1, _res = cli.settings.AddConnection2(
        settings(u1), dbus.UInt32(s.FLAG_IN_MEMORY), {}, dbus_interface=s.IFACE_SET)
    path1 = str(path1)
    try:
        summ = cli.profile_summary(path1)
        st = cli.get_settings(path1)
        con = st.get("connection", {})
        wl = st.get("802-11-wireless", {})
        sec = st.get("802-11-wireless-security", {})
        by_uuid = cli.settings.GetConnectionByUuid(u1, dbus_interface=s.IFACE_SET)
        results["stage2"] = {
            "uuid": u1, "path": path1, "Unsaved": bool(summ["Unsaved"]),
            "conn_flags": int(summ["Flags"]), "Filename": summ["Filename"],
            "etc_file": etc_file(summ["id"]),
            "run_file_exists": bool(summ["Filename"]) and os.path.exists(str(summ["Filename"])),
        }
        results["stage3"] = {
            "ssid": bytes(wl.get("ssid", b"")).decode(),
            "type": str(con.get("type")), "interface_name": str(con.get("interface-name")),
            "uuid": str(con.get("uuid")), "path": path1,
            "get_by_uuid_same_path": str(by_uuid) == path1,
            "security_keys": sorted(str(k) for k in sec.keys()),
            "psk_present": any(str(k) == "psk" for k in sec.keys()),
            "mode": str(wl.get("mode")),
            "active": is_active(cli, path1),
        }
        ok2 = (results["stage2"]["Unsaved"] and results["stage2"]["etc_file"] is None
               and results["stage3"]["ssid"] == SSID
               and results["stage3"]["type"] == "802-11-wireless"
               and results["stage3"]["interface_name"] == IFACE
               and results["stage3"]["uuid"] == u1
               and results["stage3"]["get_by_uuid_same_path"]
               and not results["stage3"]["psk_present"]
               and not results["stage3"]["active"])
        results["stage2_3_pass"] = bool(ok2)
        emit("stage2_3", stage2=results["stage2"], stage3=results["stage3"], passed=bool(ok2))
        assert ok2, "stage2/3 check failed - aborting before delete-except-cleanup"
        assert cli.safe_delete(path1, expected_ssid=SSID, why="lifecycle-stage4")
        results["stage4"] = {
            "gone_from_nm": path1 not in cli.list_connections(),
            "filename_gone": not os.path.exists(str(summ["Filename"])),
            "etc_file": etc_file(summ["id"]),
        }
        results["stage4_pass"] = bool(results["stage4"]["gone_from_nm"]
                                      and results["stage4"]["filename_gone"])
        emit("stage4", **results["stage4"], passed=results["stage4_pass"])
        assert results["stage4_pass"]
    finally:
        # Cleanup only the just-created profile, and only if triple check passes.
        if path1 in cli.list_connections() and cli.is_spike_owned(path1) == u1 \
                and not is_active(cli, path1):
            if cli.safe_delete(path1, expected_ssid=SSID, why="lifecycle-cleanup"):
                emit("cleanup_deleted_stage2_profile", path=path1)

    # ---- Stage 5: IN_MEMORY -> Update2(TO_DISK) -> delete ----------------
    u2 = str(uuidlib.uuid4())
    path2, _ = cli.settings.AddConnection2(
        settings(u2), dbus.UInt32(s.FLAG_IN_MEMORY), {}, dbus_interface=s.IFACE_SET)
    path2 = str(path2)
    try:
        before = cli.profile_summary(path2)
        obj = cli.bus.get_object(s.NM, path2)
        obj.Update2(settings(u2), dbus.UInt32(s.FLAG_TO_DISK), {},
                    dbus_interface=s.IFACE_CONN)
        after = cli.profile_summary(path2)
        results["stage5"] = {
            "uuid": u2, "path": path2,
            "same_uuid": after["uuid"] == u2 == before["uuid"],
            "same_path": path2 in cli.list_connections(),
            "Unsaved_after": bool(after["Unsaved"]),
            "Filename_after": after["Filename"],
            "etc_file": etc_file(after["id"]),
            "run_filename_before": before["Filename"],
        }
        ok5 = (results["stage5"]["same_uuid"] and results["stage5"]["same_path"]
               and not results["stage5"]["Unsaved_after"]
               and results["stage5"]["etc_file"] is not None
               and not is_active(cli, path2))
        results["stage5_pass"] = bool(ok5)
        emit("stage5_update2", **results["stage5"], passed=bool(ok5))
        assert ok5, "stage5 check failed"
        assert cli.safe_delete(path2, expected_ssid=SSID, why="lifecycle-stage5-delete")
        results["stage5_delete"] = {
            "gone_from_nm": path2 not in cli.list_connections(),
            "etc_file_after": etc_file(after["id"]),
        }
        emit("stage5_deleted", **results["stage5_delete"])
    finally:
        if path2 in cli.list_connections() and cli.is_spike_owned(path2) == u2 \
                and not is_active(cli, path2):
            if cli.safe_delete(path2, expected_ssid=SSID, why="lifecycle-cleanup"):
                emit("cleanup_deleted_stage5_profile", path=path2)

    # ---- Stage 6: final comparison ---------------------------------------
    final = cli.snapshot()
    wifi_ssid2, _ = active_wifi_ssid(cli)
    results["stage6"] = {
        "baseline_unchanged": {p["uuid"] for p in final} == base_uuids,
        "count": len(final),
        "active_wifi_ssid": wifi_ssid2,
        "etc_dir": sorted(os.listdir("/etc/NetworkManager/system-connections")),
    }
    emit("stage6_final", **results["stage6"])
    all_pass = bool(results.get("stage2_3_pass") and results.get("stage4_pass")
                    and results.get("stage5_pass")
                    and results["stage6"]["baseline_unchanged"]
                    and results["stage6"]["active_wifi_ssid"] == "localhost:8080"
                    and not results["stage5_delete"]["etc_file_after"])
    emit("lifecycle_summary", passed=all_pass,
         stage2_3=results.get("stage2_3_pass"), stage4=results.get("stage4_pass"),
         stage5=results.get("stage5_pass"))
    sys.exit(0 if all_pass else 3)


if __name__ == "__main__":
    main()
