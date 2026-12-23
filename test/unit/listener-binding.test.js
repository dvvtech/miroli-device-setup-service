import test from "node:test";
import assert from "node:assert/strict";
import { ListenerBindingPolicy } from "../../src/server/listener-binding.js";
import { RequestRateLimiter } from "../../src/server/request-rate-limiter.js";

test("binding policy is closed unless listener gate and setup mode are active", () => {
  const policy = new ListenerBindingPolicy();
  assert.equal(policy.resolve({ setupMode: false, listenerGate: true }), null);
  assert.equal(policy.resolve({ setupMode: true, listenerGate: false }), null);
  assert.equal(policy.resolve({ setupMode: true, listenerGate: true }), "192.168.4.1");
});

test("request rate limiter allows a configured burst and resets after the window", () => {
  let now = 0;
  const limiter = new RequestRateLimiter({
    now: () => now,
    limits: { bootstrap: { count: 2, windowMs: 100 } },
  });
  assert.equal(limiter.allow("bootstrap", "client-a"), true);
  assert.equal(limiter.allow("bootstrap", "client-a"), true);
  assert.equal(limiter.allow("bootstrap", "client-a"), false);
  assert.equal(limiter.allow("bootstrap", "client-b"), true);
  now = 101;
  assert.equal(limiter.allow("bootstrap", "client-a"), true);
});

test("test-only binding accepts loopback and rejects non-loopback hosts", () => {
  assert.equal(new ListenerBindingPolicy({ loopbackTestHost: "127.0.0.1" }).resolve({ setupMode: true, listenerGate: true }), "127.0.0.1");
  assert.throws(() => new ListenerBindingPolicy({ loopbackTestHost: "0.0.0.0" }), TypeError);
});
