import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Stage 4K-F (F5): these checks parse the actual unit files shipped in
// systemd/ — nothing here consults a mock or a copied expectation object,
// so a drift in the units themselves fails the test. They verify file
// contents only; whether systemd accepts/honors them on a real host can
// only be proven with a real systemd (see the stage report).

function parseUnit(path) {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const sections = new Map();
  let current = null;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.+)\]$/u.exec(line);
    if (section) {
      current = section[1];
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    const eq = line.indexOf("=");
    assert.ok(eq > 0 && current, `malformed unit line in ${path}: ${rawLine}`);
    sections.get(current).push([line.slice(0, eq).trim(), line.slice(eq + 1).trim()]);
  }
  return sections;
}

/** All values of `key` in `section`, in file order. */
function values(unit, section, key) {
  return (unit.get(section) ?? []).filter(([k]) => k === key).map(([, v]) => v);
}

/** Whitespace-separated tokens across every occurrence of `key` in `section`. */
function tokens(unit, section, key) {
  return values(unit, section, key).flatMap((v) => v.split(/\s+/u).filter(Boolean));
}

const helper = parseUnit("../../systemd/miroli-helper.service");
const web = parseUnit("../../systemd/miroli-setup-web.service");

test("4K-F systemd helper unit: install target, restart policy and start limits", () => {
  assert.deepEqual(values(helper, "Install", "WantedBy"), ["multi-user.target"]);
  assert.deepEqual(values(helper, "Service", "Restart"), ["on-failure"]);
  assert.deepEqual(values(helper, "Service", "RestartSec"), ["5s"]);
  assert.deepEqual(values(helper, "Unit", "StartLimitIntervalSec"), ["60s"]);
  assert.deepEqual(values(helper, "Unit", "StartLimitBurst"), ["5"]);
});

test("4K-F systemd helper unit: ordered after and requires D-Bus, wants NetworkManager", () => {
  assert.ok(tokens(helper, "Unit", "After").includes("dbus.service"), "After=dbus.service");
  assert.ok(tokens(helper, "Unit", "After").includes("NetworkManager.service"),
    "After=NetworkManager.service");
  assert.ok(tokens(helper, "Unit", "After").includes("network.target"), "After=network.target");
  assert.ok(tokens(helper, "Unit", "Requires").includes("dbus.service"), "Requires=dbus.service");
  assert.ok(tokens(helper, "Unit", "Wants").includes("NetworkManager.service"),
    "Wants=NetworkManager.service");
});

test("4K-F systemd web unit: install target, restart policy, start limits and exit-78 guard", () => {
  assert.deepEqual(values(web, "Install", "WantedBy"), ["multi-user.target"]);
  assert.deepEqual(values(web, "Service", "Restart"), ["on-failure"]);
  assert.deepEqual(values(web, "Service", "RestartSec"), ["5s"]);
  assert.deepEqual(values(web, "Unit", "StartLimitIntervalSec"), ["60s"]);
  assert.deepEqual(values(web, "Unit", "StartLimitBurst"), ["5"]);
  assert.deepEqual(values(web, "Service", "RestartPreventExitStatus"), ["78"],
    "gate-closed exit 78 must never be restarted into a boot loop");
});

test("4K-F systemd web unit: After+Wants the helper, but never Requires/BindsTo it", () => {
  assert.ok(tokens(web, "Unit", "After").includes("miroli-helper.service"), "After=miroli-helper.service");
  assert.ok(tokens(web, "Unit", "Wants").includes("miroli-helper.service"), "Wants=miroli-helper.service");
  assert.ok(!tokens(web, "Unit", "Requires").includes("miroli-helper.service"),
    "web must not hard-require the helper");
  assert.ok(!tokens(web, "Unit", "BindsTo").includes("miroli-helper.service"),
    "web must not bind to the helper lifecycle");
});
