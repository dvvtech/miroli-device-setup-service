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

// --- Post-202 connection watcher: failure / confirmed success / ambiguous ---

const MAIN_APP_URL = "https://app.miroli.tech/";

function createFakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(cb, ms = 0, ...args) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), cb, args });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let best = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!best || t.at < best.t.at)) best = { id, t };
        }
        if (!best) break;
        timers.delete(best.id);
        now = best.t.at;
        best.t.cb(...best.t.args);
        await flush(10);
      }
      now = target;
      await flush(10);
    },
  };
}

async function loadAppForConnect({ statusReachable = () => true, statusState = () => "CONNECTING", statusOutcome = () => undefined } = {}) {
  const source = await readFile(new URL("../../web/app.js", import.meta.url), "utf8");
  const clock = createFakeClock();
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new StubElement(id));
    return elements.get(id);
  };
  const calls = [];
  const redirects = [];
  const reply = (status, payload) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });
  const state = { statusReachable, statusState, statusOutcome, connectNetworkFails: false };
  let connectPosted = false;
  const fetch = async (path, options = {}) => {
    calls.push({ path, method: options.method ?? "GET" });
    if (path === "/api/v1/bootstrap") return reply(200, { token: "test-bootstrap-token" });
    if (path === "/api/v1/session") return reply(201, { authenticated: true });
    if (path === "/api/v1/status") {
      // The init-time status call must succeed; the scenario only applies
      // to probes after the connect POST.
      const reachable = !connectPosted || state.statusReachable(clock.now());
      const outcome = state.statusOutcome(clock.now());
      return reachable
        ? reply(200, { setupMode: true, state: state.statusState(clock.now()), ...(outcome !== undefined ? { connectOutcome: outcome } : {}) })
        : reply(500, { error: "operation_failed" });
    }
    if (path === "/api/v1/wifi/networks") {
      return reply(200, { networks: [{ ssid: "HomeNet", signal: 80, security: "Open" }] });
    }
    if (path === "/api/v1/wifi/connect") {
      connectPosted = true;
      // Simulated lost HTTP response: the request reached the server (the
      // call is recorded) but the client never sees a response.
      if (state.connectNetworkFails) throw new TypeError("fetch failed");
      return reply(202, { accepted: true });
    }
    return reply(404, { error: "operation_failed" });
  };
  const document = {
    querySelector: (selector) => byId(selector.replace(/^#/, "")),
    createElement: (tag) => new StubElement(tag),
  };
  vm.runInNewContext(source, {
    document, fetch, console,
    window: { location: { assign: (url) => redirects.push(url) } },
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    Date: { now: clock.now },
    AbortController,
  }, { filename: "app.js" });
  await flush();
  const count = (method, path) => calls.filter((c) => c.method === method && c.path === path).length;
  return { byId, clock, calls, redirects, count, state, source };
}

async function startOpenConnect(app) {
  const item = app.byId("network").children[0];
  assert.equal(item.value, "HomeNet");
  item.listeners.click();
  assert.equal(app.byId("connect").disabled, false);
  app.byId("connect").listeners.click();
  await flush();
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
}

// Budgets as wired in app.js (F7): the frontend deadline (82s) stays past
// the Web outcome watch (75s in src/server/api-server.js) by one poll
// interval (2s) plus one status-request timeout (5s), so a terminal
// outcome applied by the Web process near its own deadline is still read
// by the browser instead of being pre-empted by an ambiguous latch.
const POLL_MS = 2_000;
const WEB_OUTCOME_WATCH_MS = 75_000;
const WATCH_DEADLINE_MS = WEB_OUTCOME_WATCH_MS + POLL_MS + 5_000;

test("app.js: HTTP 202 does not redirect immediately and locks the UI during connection", async () => {
  const app = await loadAppForConnect();
  await startOpenConnect(app);

  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("connect").disabled, true);
  assert.equal(app.byId("message").textContent, "Подключаемся к сети…");

  // Repeat connect clicks, network selection and password input while the
  // attempt is being watched must not POST again or unlock the button.
  app.byId("connect").listeners.click();
  app.byId("network").children[0].listeners.click();
  app.byId("password").value = "whatever";
  app.byId("password").listeners.input();
  await flush();
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
  assert.equal(app.byId("connect").disabled, true);

  // Still no redirect shortly after the 202 (status reachable, no outage yet).
  await app.clock.advance(3 * POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("connect").disabled, true);
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
});

test("app.js: status reachable again after an outage shows failure and allows retry", async () => {
  let reachable = true;
  const app = await loadAppForConnect({ statusReachable: () => reachable });
  await startOpenConnect(app);
  const statusCallsAtStart = app.count("GET", "/api/v1/status");

  // Radio away from the Setup AP: sustained unavailability.
  reachable = false;
  await app.clock.advance(3 * POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("connect").disabled, true);

  // AP recovery restored the Setup AP: failure UI, unlocked, no redirect.
  reachable = true;
  await app.clock.advance(POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.match(app.byId("message").textContent, /Не удалось подключиться/u);
  assert.equal(app.byId("status").textContent, "Зеркало готово к настройке");
  assert.equal(app.byId("connect").disabled, false);
  assert.equal(app.byId("open-app").hidden, true, "manual main-app link stays hidden on confirmed recovery");

  // The watcher has stopped: no more polling, and a retry may POST again.
  const statusCallsAfterRecovery = app.count("GET", "/api/v1/status");
  assert.ok(statusCallsAfterRecovery > statusCallsAtStart);
  await app.clock.advance(10 * POLL_MS);
  assert.equal(app.count("GET", "/api/v1/status"), statusCallsAfterRecovery);
  app.byId("connect").listeners.click();
  await flush();
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 2);
});

test("app.js: a single status timeout neither redirects nor ends the watch", async () => {
  let reachable = true;
  const app = await loadAppForConnect({ statusReachable: () => reachable });
  await startOpenConnect(app);

  reachable = false;
  await app.clock.advance(POLL_MS); // exactly one failed probe
  reachable = true;
  await app.clock.advance(3 * POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("connect").disabled, true);
  assert.equal(app.byId("message").textContent, "Подключаемся к сети…");

  // A later sustained outage followed by recovery is still a failure, not
  // a redirect, and is detected after the earlier transient timeout.
  reachable = false;
  await app.clock.advance(2 * POLL_MS);
  reachable = true;
  await app.clock.advance(POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.equal(app.byId("connect").disabled, false);
});

test("app.js: sustained unavailability past the 82s deadline is ambiguous — no auto redirect, manual link only", async () => {
  const app = await loadAppForConnect({ statusReachable: () => false });
  await startOpenConnect(app);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("open-app").hidden, true);

  await app.clock.advance(WATCH_DEADLINE_MS - POLL_MS);
  assert.deepEqual(app.redirects, [], "no redirect before the maximum recovery deadline");
  assert.equal(app.byId("message").textContent, "Подключаемся к сети…");

  await app.clock.advance(POLL_MS);
  // Endpoint unavailability alone is not confirmed success: no redirect.
  assert.deepEqual(app.redirects, []);
  assert.equal(
    app.byId("message").textContent,
    "Не удалось определить результат подключения. Возможно, зеркало уже подключилось к Wi-Fi. Попробуйте открыть приложение управления",
  );
  assert.equal(app.byId("message").dataset.kind, "ambiguous");
  const link = app.byId("open-app");
  assert.equal(link.hidden, false);
  assert.equal(link.href, MAIN_APP_URL);
  assert.equal(link.textContent, "Открыть Miroli");

  // Watcher has finished for good: no more polling, no restart, no repeat
  // POST connect, however the (stubbed) UI is poked or time passes.
  const statusCalls = app.count("GET", "/api/v1/status");
  app.byId("connect").listeners.click();
  app.byId("network").children[0].listeners.click();
  app.byId("password").listeners.input();
  await app.clock.advance(600_000);
  assert.equal(app.count("GET", "/api/v1/status"), statusCalls);
  assert.ok(statusCalls <= WATCH_DEADLINE_MS / POLL_MS + 2, `bounded polls, got ${statusCalls}`);
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
  assert.deepEqual(app.redirects, [], "still no automatic redirect");
  assert.equal(app.byId("connect").disabled, true);

  // Navigation happens only now, on the user's click, to the exact URL.
  link.listeners.click({ preventDefault() {} });
  assert.deepEqual(app.redirects, [MAIN_APP_URL]);
});

test("app.js F7: terminal failed outcome arriving after the old 72s frontend deadline (within the Web 75s watch) is applied, not latched ambiguous", async () => {
  // AP is unreachable while the attempt + recovery run, then the Setup AP
  // comes back at 74s with the Web-confirmed terminal failure. The old
  // frontend deadline (72s) would already have latched ambiguous; the
  // reconciled deadline (82s) must read this outcome instead.
  const app = await loadAppForConnect({
    statusReachable: (now) => now >= 74_000,
    statusState: () => "SETUP_READY",
    statusOutcome: () => "failed",
  });
  await startOpenConnect(app);

  await app.clock.advance(73_000);
  assert.equal(app.byId("message").textContent, "Подключаемся к сети…", "still watching past the old 72s deadline");
  assert.notEqual(app.byId("message").dataset.kind, "ambiguous", "not latched ambiguous at 72s");
  assert.equal(app.byId("open-app").hidden, true);

  await app.clock.advance(2_000);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.match(app.byId("message").textContent, /Не удалось подключиться/u);
  assert.equal(app.byId("connect").disabled, false, "UI unlocked by the confirmed failure, retry allowed");
  assert.equal(app.byId("open-app").hidden, true, "no ambiguous manual-link state");
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
});

test("app.js F7: recovery_failed arriving after the old 72s deadline stays fail-closed, not ambiguous", async () => {
  const app = await loadAppForConnect({
    statusReachable: (now) => now >= 74_000,
    statusState: () => "RECOVERY",
    statusOutcome: (now) => (now >= 74_000 ? "recovery_failed" : undefined),
  });
  await startOpenConnect(app);

  await app.clock.advance(74_000);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "ambiguous");
  assert.match(app.byId("message").textContent, /Настройка завершена не полностью/u);
  assert.equal(app.byId("open-app").hidden, false);
  assert.equal(app.byId("connect").disabled, true, "retry stays locked after recovery_failed");
});

test("app.js: confirmed CONNECTED state from the existing status API navigates to the main app", async () => {
  const app = await loadAppForConnect({ statusReachable: () => true });
  await startOpenConnect(app);
  assert.deepEqual(app.redirects, []);

  app.state.statusState = () => "CONNECTED";
  await app.clock.advance(POLL_MS);
  assert.deepEqual(app.redirects, [MAIN_APP_URL]);

  const statusCalls = app.count("GET", "/api/v1/status");
  await app.clock.advance(10 * POLL_MS);
  assert.equal(app.count("GET", "/api/v1/status"), statusCalls);
  assert.deepEqual(app.redirects, [MAIN_APP_URL]);
});

test("app.js: reopened page observing CONNECTED at init redirects without starting setup", async () => {
  const app = await loadAppForConnect({ statusState: () => "CONNECTED" });
  await flush();
  assert.deepEqual(app.redirects, [MAIN_APP_URL]);
  assert.equal(app.count("GET", "/api/v1/wifi/networks"), 0, "redirect happens before any setup refresh");
});

test("app.js: recovery_failed from the status API is fail-closed — no redirect, no retry, manual link", async () => {
  const app = await loadAppForConnect({ statusReachable: () => true });
  await startOpenConnect(app);
  assert.deepEqual(app.redirects, []);

  app.state.statusState = () => "RECOVERY";
  app.state.statusOutcome = () => "recovery_failed";
  await app.clock.advance(POLL_MS);

  assert.deepEqual(app.redirects, [], "recovery_failed never redirects");
  assert.equal(app.byId("message").dataset.kind, "ambiguous");
  assert.match(app.byId("message").textContent, /Настройка завершена не полностью/u);
  assert.equal(app.byId("open-app").hidden, false, "manual Miroli link shown");
  assert.equal(app.byId("connect").disabled, true, "retry stays locked");

  // Watcher has stopped and no retry POST can be started from this state.
  const statusCalls = app.count("GET", "/api/v1/status");
  app.byId("connect").listeners.click();
  await app.clock.advance(10 * POLL_MS);
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);
  assert.equal(app.count("GET", "/api/v1/status"), statusCalls);
  assert.deepEqual(app.redirects, []);
});

test("app.js: reopened page onto recovery_failed shows the fail-closed message and starts no setup", async () => {
  const app = await loadAppForConnect({
    statusState: () => "RECOVERY",
    statusOutcome: () => "recovery_failed",
  });
  await flush();
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "ambiguous");
  assert.match(app.byId("message").textContent, /Настройка завершена не полностью/u);
  assert.equal(app.byId("open-app").hidden, false);
  assert.equal(app.byId("connect").disabled, true);
  assert.equal(app.count("GET", "/api/v1/wifi/networks"), 0, "no setup refresh from the latched state");
});

test("app.js F1-A/E: connectOutcome failed with confirmed SETUP_READY ends the watch immediately, UI unlocked, retry allowed", async () => {
  const app = await loadAppForConnect({ statusReachable: () => true });
  await startOpenConnect(app);
  assert.deepEqual(app.redirects, []);

  // Helper/Web report the ordinary terminal failure on the very first
  // probe — no preceding outage, no waiting for the watch deadline.
  app.state.statusState = () => "SETUP_READY";
  app.state.statusOutcome = () => "failed";
  await app.clock.advance(POLL_MS);

  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.match(app.byId("message").textContent, /Не удалось подключиться/u);
  assert.equal(app.byId("status").textContent, "Зеркало готово к настройке");
  assert.equal(app.byId("connect").disabled, false, "UI unlocked, retry available");
  assert.equal(app.byId("open-app").hidden, true);

  // Watcher stopped: no more polling past the failure.
  const statusCalls = app.count("GET", "/api/v1/status");
  await app.clock.advance(10 * POLL_MS);
  assert.equal(app.count("GET", "/api/v1/status"), statusCalls);

  // Retry works: a second POST goes out (and is again terminal-failed).
  app.byId("connect").listeners.click();
  await flush();
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 2);
});

test("app.js F1-C: connectOutcome connected alone never redirects — only the confirmed CONNECTED Web state does", async () => {
  const app = await loadAppForConnect({ statusReachable: () => true });
  await startOpenConnect(app);

  app.state.statusOutcome = () => "connected";
  await app.clock.advance(3 * POLL_MS);
  assert.deepEqual(app.redirects, [], "outcome field without confirmed Web state is not a success signal");
  assert.equal(app.byId("connect").disabled, true, "still watching");

  app.state.statusState = () => "CONNECTED";
  await app.clock.advance(POLL_MS);
  assert.deepEqual(app.redirects, [MAIN_APP_URL]);
});

test("app.js F1/J: lost connect POST response starts the watcher (no repeat POST) and recovers the outcome via GET status", async () => {
  const app = await loadAppForConnect({ statusReachable: () => true });
  app.state.connectNetworkFails = true;
  await startOpenConnect(app);

  // The fetch threw without any HTTP response: no immediate error surface,
  // the UI stays locked in the connecting state and no second POST is sent.
  assert.equal(app.byId("message").textContent, "Подключаемся к сети…");
  assert.equal(app.byId("connect").disabled, true);
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1);

  // The attempt had in fact been accepted and failed: GET status reports
  // the terminal outcome, which the watcher applies without a new POST.
  app.state.connectNetworkFails = false;
  app.state.statusState = () => "SETUP_READY";
  app.state.statusOutcome = () => "failed";
  await app.clock.advance(POLL_MS);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.match(app.byId("message").textContent, /Не удалось подключиться/u);
  assert.equal(app.byId("connect").disabled, false);
  assert.equal(app.count("POST", "/api/v1/wifi/connect"), 1, "no automatic repeat POST after a lost response");
  assert.deepEqual(app.redirects, []);
});

test("app.js: status still reachable at the deadline is a failure, not a redirect", async () => {
  // Device never left the Setup AP (attempt failed before/outside the radio
  // switch): every probe answers, so even at the deadline it is still in
  // setup mode and must not be redirected.
  const app = await loadAppForConnect({ statusReachable: () => true });
  await startOpenConnect(app);

  await app.clock.advance(WATCH_DEADLINE_MS + POLL_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.match(app.byId("message").textContent, /Не удалось подключиться/u);
  assert.equal(app.byId("connect").disabled, false);

  const statusCalls = app.count("GET", "/api/v1/status");
  await app.clock.advance(10 * POLL_MS);
  assert.equal(app.count("GET", "/api/v1/status"), statusCalls);
});

test("app.js: a lone failed probe exactly at the deadline does not redirect", async () => {
  // Race at the boundary: probes answer until the deadline probe, which is
  // the first and only failure. A single timeout never redirects.
  const app = await loadAppForConnect({
    statusReachable: (now) => now < WATCH_DEADLINE_MS,
  });
  await startOpenConnect(app);

  await app.clock.advance(WATCH_DEADLINE_MS);
  assert.deepEqual(app.redirects, []);
  assert.equal(app.byId("message").dataset.kind, "error");
  assert.equal(app.byId("connect").disabled, false);
});

test("app.js: main application URL is exactly the HTTPS target, in JS and in the static link", async () => {
  const app = await loadAppForConnect({ statusReachable: () => false });
  const html = await readFile(new URL("../../web/index.html", import.meta.url), "utf8");
  assert.match(app.source, /const MAIN_APP_URL = "https:\/\/app\.miroli\.tech\/";/u);
  assert.match(app.source, /window\.location\.assign\(MAIN_APP_URL\)/u);
  assert.equal(MAIN_APP_URL, "https://app.miroli.tech/");
  assert.match(html, /id="open-app"[^>]*href="https:\/\/app\.miroli\.tech\/"[^>]*>Открыть Miroli<\/a>/u);

  // Ambiguous outcome: the static link is revealed, navigation waits for
  // the click, and then goes to the exact URL exactly once.
  await startOpenConnect(app);
  await app.clock.advance(WATCH_DEADLINE_MS + POLL_MS);
  assert.deepEqual(app.redirects, []);
  app.byId("open-app").listeners.click({ preventDefault() {} });
  assert.deepEqual(app.redirects, ["https://app.miroli.tech/"]);
});
