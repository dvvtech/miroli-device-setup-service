#!/usr/bin/env python3
"""Probe AddConnection2 flag values 0..7 on NM 1.52: create fake-SSID profile
(never activated), report Unsaved/Flags/Filename/disk file/user-data readback,
delete only the spike-owned profile, verify baseline profiles unchanged."""
import sys
import uuid as u

sys.path.insert(0, "/tmp")
import nm_spike as s  # noqa: E402
import dbus  # noqa: E402

cli = s.NMClient()
base = {p["uuid"] for p in cli.snapshot()}
print("baseline_count", len(base))
for flags in (0, 1, 2, 3, 4, 5, 6, 7):
    att = str(u.uuid4())
    st = s.wireless_settings(att, s.FAKE_SSID, s.FAKE_PSK, with_user_data=True)
    try:
        path, res = cli.settings.AddConnection2(st, dbus.UInt32(flags), {}, dbus_interface=s.IFACE_SET)
        summ = cli.profile_summary(str(path))
        rb = cli.get_settings(str(path)).get("connection", {})
        print("flags=%d OK path=%s Unsaved=%s Flags=%s Filename=%s disk=%s user-data=%s result=%s"
              % (flags, path, summ["Unsaved"], summ["Flags"], summ["Filename"],
                 s.disk_file(summ["id"]), rb.get("user-data", "<absent>"), dict(res)))
        print("  deleted:", cli.safe_delete(str(path), expected_ssid=s.FAKE_SSID, why="probe-%d" % flags))
    except dbus.DBusException as e:
        print("flags=%d ERR %s: %s" % (flags, e.get_dbus_name(), str(e)[:200]))
print("baseline_unchanged:", {p["uuid"] for p in cli.snapshot()} == base)
print("profiles_now:", [(p["id"], p["uuid"]) for p in cli.snapshot()])
