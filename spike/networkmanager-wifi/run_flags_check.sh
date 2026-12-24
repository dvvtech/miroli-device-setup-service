#!/bin/bash
# Runs nm_spike flags experiment for each variant (as root via sudo -S).
for f in IN_MEMORY TO_DISK ADDCONNECTION VOLATILE; do
  echo "== $f =="
  SPIKE_ALLOW_PROFILE_MUTATION=1 python3 /tmp/nm_spike.py flags --flag "$f" 2>&1 \
    | grep -E 'profile_created|addconnection2|baseline_restored|Unknown|ERR|Error' | head -6
done
python3 /tmp/nm_spike.py snapshot --out /tmp/before.json
python3 /tmp/nm_spike.py check-restart --snapshot /tmp/before.json
ip -brief addr show wlan0
ls /etc/NetworkManager/system-connections/
