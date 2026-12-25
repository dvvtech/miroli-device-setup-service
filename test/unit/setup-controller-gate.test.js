// Stage 2B: MIROLI_SETUP_CONTROLLER_GATE parsing and control socket
// path resolution. The gate is exact-match "1" only; everything else OFF.
import test from "node:test";
import assert from "node:assert/strict";
import {
  isSetupControllerGateOpen,
  resolveSetupControlSocketPath,
  DEFAULT_SETUP_CONTROL_SOCKET,
} from "../../helper/service/setup-controller-gate.js";

test("gate is open only for the exact value '1'", () => {
  assert.equal(isSetupControllerGateOpen({ MIROLI_SETUP_CONTROLLER_GATE: "1" }), true);
  for (const value of [undefined, "", "0", "true", "yes", "on", " 1", "1 ", "2", "01"]) {
    assert.equal(
      isSetupControllerGateOpen({ MIROLI_SETUP_CONTROLLER_GATE: value }),
      false,
      `value ${JSON.stringify(value)} must be OFF`,
    );
  }
  assert.equal(isSetupControllerGateOpen({}), false);
});

test("control socket path defaults to the dedicated privileged socket", () => {
  assert.equal(
    resolveSetupControlSocketPath({}, { legacySocketPath: "/run/miroli/helper.sock" }),
    DEFAULT_SETUP_CONTROL_SOCKET,
  );
  assert.notEqual(DEFAULT_SETUP_CONTROL_SOCKET, "/run/miroli/helper.sock");
});

test("control socket path accepts an explicit absolute path", () => {
  assert.equal(
    resolveSetupControlSocketPath(
      { MIROLI_SETUP_CONTROL_SOCKET: "/run/miroli/custom-control.sock" },
      { legacySocketPath: "/run/miroli/helper.sock" },
    ),
    "/run/miroli/custom-control.sock",
  );
});

test("control socket path rejects relative paths and the legacy socket path", () => {
  assert.throws(
    () => resolveSetupControlSocketPath(
      { MIROLI_SETUP_CONTROL_SOCKET: "relative/control.sock" },
      { legacySocketPath: "/run/miroli/helper.sock" },
    ),
    /absolute/u,
  );
  assert.throws(
    () => resolveSetupControlSocketPath(
      { MIROLI_SETUP_CONTROL_SOCKET: "/run/miroli/helper.sock" },
      { legacySocketPath: "/run/miroli/helper.sock" },
    ),
    /differ/u,
  );
});
