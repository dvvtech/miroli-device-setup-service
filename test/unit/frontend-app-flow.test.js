import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

class StubElement {
  constructor(tag) {
    this.tagName = tag;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
    this.type = "";
    this.dataset = {};
    this.options = [];
    this.listeners = {};
  }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  setAttribute() {}
  append(child) { this.options.push(child); }
  replaceChildren(...children) { this.options = [...children]; }
}

async function flush(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("app.js initializes a session and loads networks without wedging busy state", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const calls = [];
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? "GET" });
    const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") return reply(200, { setupMode: true, state: "SETUP_READY" });
    if (path === "/api/v1/wifi/networks") {
      return reply(200, { networks: [{ ssid: "Example-Home", signal: 80, security: "WPA2-PSK" }] });
    }
    return reply(404, { error: "operation_failed" });
  };

  vm.runInNewContext(source, { document, fetch, console }, { filename: "app.js" });
  await flush();

  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    ["GET /api/v1/bootstrap", "POST /api/v1/session", "GET /api/v1/status", "GET /api/v1/wifi/networks"],
  );
  const networkSelect = byId("network");
  assert.deepEqual(networkSelect.options.map((option) => option.value), ["", "Example-Home"]);
  assert.equal(byId("refresh").disabled, false);
  assert.equal(byId("status").textContent, "Зеркало готово к настройке");
});

test("app.js keeps Refresh disabled until status resolves and ignores clicks during initialization", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const calls = [];
  let refreshDisabledAtStatus = null;
  let resolveStatus;
  const statusGate = new Promise((resolve) => { resolveStatus = resolve; });
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? "GET" });
    const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") {
      refreshDisabledAtStatus = byId("refresh").disabled;
      await statusGate;
      return reply(200, { setupMode: true, state: "SETUP_READY" });
    }
    if (path === "/api/v1/wifi/networks") {
      return reply(200, { networks: [{ ssid: "Example-Home", signal: 80, security: "WPA2-PSK" }] });
    }
    return reply(404, { error: "operation_failed" });
  };

  vm.runInNewContext(source, { document, fetch, console }, { filename: "app.js" });
  await flush(10);

  // Status is still in flight: initial busy state must keep Refresh disabled.
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    ["GET /api/v1/bootstrap", "POST /api/v1/session", "GET /api/v1/status"],
  );
  assert.equal(refreshDisabledAtStatus, true);
  assert.equal(byId("refresh").disabled, true);

  // A user click during initialization must not start a networks request.
  byId("refresh").listeners.click();
  await flush(10);
  assert.equal(calls.some((call) => call.path === "/api/v1/wifi/networks"), false);
  assert.equal(byId("refresh").disabled, true);

  resolveStatus();
  await flush();

  // After status resolves, the automatic refresh runs exactly once.
  assert.equal(calls.filter((call) => call.path === "/api/v1/wifi/networks").length, 1);
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    ["GET /api/v1/bootstrap", "POST /api/v1/session", "GET /api/v1/status", "GET /api/v1/wifi/networks"],
  );
  assert.equal(byId("refresh").disabled, false);
  assert.deepEqual(byId("network").options.map((option) => option.value), ["", "Example-Home"]);
});

test("app.js releases busy state when status fails so the user can retry refreshing", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const calls = [];
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? "GET" });
    const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") return reply(500, { error: "operation_failed" });
    if (path === "/api/v1/wifi/networks") {
      return reply(200, { networks: [{ ssid: "Example-Home", signal: 80, security: "WPA2-PSK" }] });
    }
    return reply(404, { error: "operation_failed" });
  };

  vm.runInNewContext(source, { document, fetch, console }, { filename: "app.js" });
  await flush();

  // Session was created but status failed: initialization stops in catch,
  // yet busy must be released so Refresh is usable again.
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    ["GET /api/v1/bootstrap", "POST /api/v1/session", "GET /api/v1/status"],
  );
  assert.equal(byId("status").textContent, "Не удалось открыть локальную настройку");
  assert.equal(byId("refresh").disabled, false);

  byId("refresh").listeners.click();
  await flush();

  assert.equal(calls.filter((call) => call.path === "/api/v1/wifi/networks").length, 1);
  assert.deepEqual(byId("network").options.map((option) => option.value), ["", "Example-Home"]);
  assert.equal(byId("refresh").disabled, false);
});
