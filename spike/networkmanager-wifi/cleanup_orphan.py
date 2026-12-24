#!/usr/bin/env python3
"""Delete exactly one orphaned spike profile (uuid from argv) after the
triple-check in nm_spike.safe_delete; verify baseline restored."""
import sys

sys.path.insert(0, "/tmp")
import nm_spike as s  # noqa: E402

target = sys.argv[1]
cli = s.NMClient()
for p in cli.snapshot():
    if p["uuid"] == target:
        print("found:", p)
        print("deleted:", cli.safe_delete(p["path"], expected_ssid=s.FAKE_SSID,
                                          why="orphan-cleanup"))
print("profiles_now:", [(p["id"], p["uuid"]) for p in cli.snapshot()])
