import test from "node:test";
import assert from "node:assert/strict";
import { SetupSessionManager } from "../../src/setup/session-manager.js";

test("bootstrap token is random and can be exchanged only once", () => {
  const sessions = new SetupSessionManager();
  const token = sessions.createBootstrapToken();
  assert.equal(Buffer.from(token, "base64url").byteLength, 32);
  const session = sessions.exchangeBootstrapToken(token);
  assert.ok(session?.sessionId);
  assert.equal(sessions.isSessionValid(session.sessionId), true);
  assert.equal(sessions.exchangeBootstrapToken(token), null);
});

test("a repeated bootstrap request rotates the active token", () => {
  const sessions = new SetupSessionManager();
  const firstToken = sessions.createBootstrapToken();
  const secondToken = sessions.createBootstrapToken();
  assert.notEqual(firstToken, secondToken);
  assert.equal(sessions.exchangeBootstrapToken(firstToken), null);
  assert.ok(sessions.exchangeBootstrapToken(secondToken));
});

test("a token whose response was lost can be replaced by a new bootstrap request", () => {
  const sessions = new SetupSessionManager();
  const lostResponseToken = sessions.createBootstrapToken();
  // The client did not retain the first response and asks for a fresh bootstrap.
  const retryToken = sessions.createBootstrapToken();
  assert.notEqual(lostResponseToken, retryToken);
  assert.equal(sessions.exchangeBootstrapToken(lostResponseToken), null);
  assert.ok(sessions.exchangeBootstrapToken(retryToken));
});

test("bootstrap token expires", () => {
  let now = 1_000;
  const sessions = new SetupSessionManager({ now: () => now, bootstrapTtlMs: 500 });
  const token = sessions.createBootstrapToken();
  now += 501;
  assert.equal(sessions.exchangeBootstrapToken(token), null);
});

test("session expires and can be revoked", () => {
  let now = 10;
  const sessions = new SetupSessionManager({ now: () => now, sessionTtlMs: 100 });
  const { sessionId } = sessions.exchangeBootstrapToken(sessions.createBootstrapToken());
  assert.equal(sessions.isSessionValid(sessionId), true);
  sessions.revokeSession(sessionId);
  assert.equal(sessions.isSessionValid(sessionId), false);

  const secondSession = sessions.exchangeBootstrapToken(sessions.createBootstrapToken());
  now += 101;
  assert.equal(sessions.isSessionValid(secondSession.sessionId), false);
});
