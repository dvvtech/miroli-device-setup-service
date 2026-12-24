#!/usr/bin/env node
/**
 * One-off privileged provisioning of the permanent Setup AP profile and its
 * external UUID anchor (/etc/miroli/setup-ap-uuid) — MIGRATION_PLAN §2.3.
 * Run as root on the device (factory/operator step), NOT by the runtime
 * helper and NOT automatically at service start. Creates the profile only;
 * it never activates the AP. The AP PSK is generated per the README recipe,
 * stored only in the NetworkManager profile, and never printed here.
 *
 * Required env: MIROLI_SETUP_AP_CHANNEL — one of the agreed RU channels
 * 1/6/11 (operator/Gate-1B decision; this script does not choose one).
 * Optional env: MIROLI_SETUP_AP_ANCHOR_PATH (default /etc/miroli/setup-ap-uuid),
 *               MIROLI_SETUP_AP_INTERFACE (default wlan0).
 */
import { NmDbusClient } from "../helper/network/nm-dbus-client.js";
import { provisionSetupAp } from "../helper/provisioning/setup-ap-provisioning.js";

if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
  console.error("provision-setup-ap must run as root (it writes a root:root 0600 anchor and a TO_DISK NM profile)");
  process.exit(2);
}
const channel = Number(process.env.MIROLI_SETUP_AP_CHANNEL);
if (!Number.isInteger(channel)) {
  console.error("MIROLI_SETUP_AP_CHANNEL is required and must be 1, 6 or 11 (agreed RU channel set)");
  process.exit(2);
}

const client = new NmDbusClient();
try {
  const result = await provisionSetupAp({
    client,
    anchorPath: process.env.MIROLI_SETUP_AP_ANCHOR_PATH || "/etc/miroli/setup-ap-uuid",
    channel,
    interfaceName: process.env.MIROLI_SETUP_AP_INTERFACE || "wlan0",
  });
  // No PSK in output: it lives only in the NetworkManager profile.
  console.log(JSON.stringify({
    outcome: result.outcome, uuid: result.uuid, path: result.path, ssid: result.ssid, anchorPath: result.anchorPath,
  }));
} finally {
  // A live D-Bus connection keeps the event loop alive: without this the
  // process hangs after printing its result instead of exiting 0.
  client.close();
}
