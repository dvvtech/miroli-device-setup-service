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
    this.children = [];
    this.className = "";
    this.innerHTML = "";
    this.attributes = {};
    this.listeners = {};
  }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(child) { this.options.push(child); this.children.push(child); }
  replaceChildren(...children) { this.options = [...children]; this.children = [...children]; }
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
  assert.deepEqual(networkSelect.children.map((item) => item.value), ["Example-Home"]);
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
  assert.deepEqual(byId("network").children.map((item) => item.value), ["Example-Home"]);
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
  assert.deepEqual(byId("network").children.map((item) => item.value), ["Example-Home"]);
  assert.equal(byId("refresh").disabled, false);
});

function collectText(element) {
  const parts = [element.textContent ?? ""];
  for (const child of element.children ?? []) parts.push(collectText(child));
  return parts.filter(Boolean).join(" ");
}

test("app.js shows SSID with a lock for secured networks only, without security label or signal", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../../web/index.html", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const fetch = async (path) => {
    const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") return reply(200, { setupMode: true, state: "SETUP_READY" });
    if (path === "/api/v1/wifi/networks") {
      return reply(200, {
        networks: [
          { ssid: "Secure-Home", signal: 80, security: "WPA2-PSK" },
          { ssid: "Cafe-Guest", signal: 54, security: "Open" },
          { ssid: "Future-Net", signal: 67, security: "WPA3-SAE" },
        ],
      });
    }
    return reply(404, { error: "operation_failed" });
  };

  vm.runInNewContext(source, { document, fetch, console }, { filename: "app.js" });
  await flush();

  const items = byId("network").children;
  assert.deepEqual(items.map((item) => item.value), ["Secure-Home", "Cafe-Guest", "Future-Net"]);
  assert.deepEqual(items.map((item) => item.dataset.ssid), ["Secure-Home", "Cafe-Guest", "Future-Net"]);

  // Accessibility semantics: plain group of toggle buttons, not listbox/option.
  assert.match(html, /id="network"[^>]*role="group"/u);
  assert.doesNotMatch(html, /role="listbox"/u);
  assert.equal(source.includes('setAttribute("role", "option")'), false);
  for (const item of items) {
    assert.equal(item.attributes.role, undefined);
    assert.equal(item.attributes["aria-selected"], undefined);
    assert.equal(item.attributes["aria-pressed"], "false");
  }

  // SSID is displayed exactly, and neither security labels nor signal percentages leak into visible text.
  const visibleText = items.map(collectText).join(" ");
  assert.equal(collectText(items[0]).includes("Secure-Home"), true);
  assert.equal(collectText(items[1]).includes("Cafe-Guest"), true);
  assert.equal(visibleText.includes("WPA2-PSK"), false);
  assert.equal(visibleText.includes("WPA3"), false);
  assert.equal(visibleText.includes("Open"), false);
  assert.equal(visibleText.includes("80%"), false);
  assert.equal(visibleText.includes("54%"), false);
  assert.equal(visibleText.includes("67%"), false);

  const lockOf = (item) => item.children.find((child) => child.className.split(/\s+/).includes("network-lock-icon"));

  // Secured networks (WPA2-PSK and WPA3-SAE) show the inline SVG lock; the open network does not.
  assert.equal(items[0].dataset.secured, "true");
  assert.match(lockOf(items[0])?.innerHTML ?? "", /<svg\b/u);
  assert.equal(items[2].dataset.secured, "true");
  assert.match(lockOf(items[2])?.innerHTML ?? "", /<svg\b/u);
  assert.equal(items[1].dataset.secured, "false");
  assert.equal(lockOf(items[1]), undefined);

  // Selection still drives the connect flow: pick the secured network, then type a password.
  items[0].listeners.click();
  assert.equal(items[0].dataset.selected, "true");
  assert.equal(items[0].attributes["aria-pressed"], "true");
  assert.equal(items[1].attributes["aria-pressed"], "false");
  assert.equal(items[2].attributes["aria-pressed"], "false");
  byId("password").value = "correct-password";
  byId("password").listeners.input();
  assert.equal(byId("connect").disabled, false);
});

test("app.js hides Miroli-Setup- networks case-insensitively and keeps ordinary networks", async () => {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  const hidden = [
    "Miroli-Setup-E406",
    "miroli-setup-abc123",
    "MIROLI-SETUP-XYZ",
    "MiRoLi-SeTuP-001",
    "Miroli-Setup-",
  ];
  const kept = [
    "HomeNet",
    "Miroli-Home",
    "Miroli-Setup",
    "Miroli-SetupX",
    "My-Miroli-Setup-1",
    "Setup-Home",
  ];
  const fetch = async (path) => {
    const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") return reply(200, { setupMode: true, state: "SETUP_READY" });
    if (path === "/api/v1/wifi/networks") {
      return reply(200, {
        networks: [
          ...hidden.map((ssid) => ({ ssid, signal: 90, security: "WPA2-PSK" })),
          { ssid: "HomeNet", signal: 80, security: "WPA2-PSK" },
          { ssid: "Miroli-Home", signal: 70, security: "Open" },
          { ssid: "Miroli-Setup", signal: 60, security: "WPA3-SAE" },
          { ssid: "Miroli-SetupX", signal: 55, security: "Open" },
          { ssid: "My-Miroli-Setup-1", signal: 50, security: "WPA2-PSK" },
          { ssid: "Setup-Home", signal: 45, security: "Open" },
        ],
      });
    }
    return reply(404, { error: "operation_failed" });
  };

  vm.runInNewContext(source, { document, fetch, console }, { filename: "app.js" });
  await flush();

  const items = byId("network").children;
  // Every Miroli-Setup- prefix variant (any case, any suffix) is hidden...
  assert.deepEqual(items.map((item) => item.value), kept);
  for (const ssid of hidden) {
    assert.equal(items.some((item) => item.value === ssid), false, ssid);
  }
  // ...while ordinary networks are untouched, including lookalikes without the exact prefix.
  for (const ssid of kept) {
    assert.equal(items.some((item) => item.value === ssid), true, ssid);
  }
  // Lock semantics for the kept networks are unaffected by the filter.
  assert.equal(items[0].dataset.secured, "true");
  assert.equal(items[1].dataset.secured, "false");
  assert.equal(byId("status").textContent, "Зеркало готово к настройке");

  // Selecting a kept network still works after filtering.
  items[0].listeners.click();
  assert.equal(items[0].attributes["aria-pressed"], "true");
});
