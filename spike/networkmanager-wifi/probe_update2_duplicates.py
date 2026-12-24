#!/usr/bin/env python3
"""No-activation probes:
1) Update2(IN_MEMORY profile -> TO_DISK flag): does it persist to /etc?
2) Two IN_MEMORY profiles with the same (fake) SSID: both listed distinctly?
Cleanup deletes only spike-owned profiles; baseline must stay unchanged."""
import sys
import uuid as u

sys.path.insert(0, "/tmp")
import nm_spike as s  # noqa: E402
import dbus  # noqa: E402

cli = s.NMClient()
base = {p["uuid"] for p in cli.snapshot()}
print("baseline_count", len(base))

# 1) Update2 on inactive profile
att = str(u.uuid4())
st = s.wireless_settings(att, s.FAKE_SSID, s.FAKE_PSK, with_user_data=False)
path, _ = cli.settings.AddConnection2(st, dbus.UInt32(0x2), {}, dbus_interface=s.IFACE_SET)
before = cli.profile_summary(str(path))
print("before_Update2 Unsaved=%s Flags=%s Filename=%s" % (before["Unsaved"], before["Flags"], before["Filename"]))
obj = cli.bus.get_object(s.NM, str(path))
try:
    result = obj.Update2(st, dbus.UInt32(0x1), {}, dbus_interface=s.IFACE_CONN)
    after = cli.profile_summary(str(path))
    print("Update2(TO_DISK) result=%s after Unsaved=%s Flags=%s Filename=%s disk=%s"
          % (dict(result), after["Unsaved"], after["Flags"], after["Filename"], s.disk_file(after["id"])))
except dbus.DBusException as e:
    print("Update2 ERR %s: %s" % (e.get_dbus_name(), str(e)[:200]))
print("  deleted:", cli.safe_delete(str(path), expected_ssid=s.FAKE_SSID, why="probe-update2"))

# 2) Duplicates, create-only
paths = []
for _ in range(2):
    att = str(u.uuid4())
    st = s.wireless_settings(att, s.FAKE_SSID, s.FAKE_PSK, with_user_data=False)
    p, _ = cli.settings.AddConnection2(st, dbus.UInt32(0x2), {}, dbus_interface=s.IFACE_SET)
    paths.append(str(p))
print("duplicates_created paths=%s listed=%s" % (paths, [p for p in cli.list_connections() if p in paths]))
for p in paths:
    print("  deleted:", cli.safe_delete(p, expected_ssid=s.FAKE_SSID, why="probe-duplicates"))
print("baseline_unchanged:", {p["uuid"] for p in cli.snapshot()} == base)
