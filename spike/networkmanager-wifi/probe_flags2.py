#!/usr/bin/env python3
"""Follow-up probe (no activation): IN_MEMORY=0x2, TO_DISK=0x1 (values learned
from NM error text), volatile-in-options attempt, plain AddConnection.
Each case: create fake-SSID profile, observe Unsaved/Flags/Filename/disk file,
delete only the spike-owned profile, verify baseline unchanged."""
import sys
import uuid as u

sys.path.insert(0, "/tmp")
import nm_spike as s  # noqa: E402
import dbus  # noqa: E402

cli = s.NMClient()
base = {p["uuid"] for p in cli.snapshot()}
print("baseline_count", len(base))


def run(label, create_fn):
    att = str(u.uuid4())
    st = s.wireless_settings(att, s.FAKE_SSID, s.FAKE_PSK, with_user_data=False)
    try:
        path = create_fn(st)
        summ = cli.profile_summary(str(path))
        print("%s OK path=%s Unsaved=%s Flags=%s Filename=%s disk=%s"
              % (label, path, summ["Unsaved"], summ["Flags"], summ["Filename"],
                 s.disk_file(summ["id"])))
        print("  deleted:", cli.safe_delete(str(path), expected_ssid=s.FAKE_SSID, why=label))
        print("  disk_after_delete:", s.disk_file(summ["id"]))
    except dbus.DBusException as e:
        print("%s ERR %s: %s" % (label, e.get_dbus_name(), str(e)[:200]))


run("IN_MEMORY(0x2)", lambda st: cli.settings.AddConnection2(
    st, dbus.UInt32(0x2), {}, dbus_interface=s.IFACE_SET)[0])
run("TO_DISK(0x1)", lambda st: cli.settings.AddConnection2(
    st, dbus.UInt32(0x1), {}, dbus_interface=s.IFACE_SET)[0])
run("IN_MEMORY+args.volatile=True", lambda st: cli.settings.AddConnection2(
    st, dbus.UInt32(0x2), {"volatile": True}, dbus_interface=s.IFACE_SET)[0])
run("AddConnection(plain)", lambda st: cli.settings.AddConnection(st, dbus_interface=s.IFACE_SET))
print("baseline_unchanged:", {p["uuid"] for p in cli.snapshot()} == base)
print("profiles_now:", [(p["id"], p["uuid"]) for p in cli.snapshot()])
