import test from "node:test";
import assert from "node:assert/strict";
import { SetupStateMachine, SetupStateTransitionError } from "../../src/setup/state-machine.js";

test("state machine accepts the setup and connection path", () => {
  let now = 100;
  const machine = new SetupStateMachine({ initialState: "NORMAL", now: () => now });
  machine.transition("SETUP_STARTING");
  now += 10;
  machine.transition("SETUP_READY");
  machine.transition("CONNECT_REQUESTED");
  machine.transition("CONNECTING");
  machine.transition("CONNECTED");
  assert.deepEqual(machine.snapshot(), { state: "CONNECTED", changedAt: 110 });
});

test("state machine rejects invalid transitions with a typed error", () => {
  const machine = new SetupStateMachine();
  assert.throws(() => machine.transition("CONNECTED"), (error) => {
    assert.ok(error instanceof SetupStateTransitionError);
    assert.equal(error.code, "invalid_state_transition");
    assert.equal(error.from, "NORMAL");
    return true;
  });
});

test("unknown states are rejected", () => {
  assert.throws(() => new SetupStateMachine({ initialState: "UNKNOWN" }), TypeError);
});
