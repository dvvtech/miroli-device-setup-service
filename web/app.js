const statusElement = document.querySelector("#status");
const networkList = document.querySelector("#network");
const passwordInput = document.querySelector("#password");
const refreshButton = document.querySelector("#refresh");
const togglePasswordButton = document.querySelector("#toggle-password");
const connectButton = document.querySelector("#connect");
const messageElement = document.querySelector("#message");
const openAppLink = document.querySelector("#open-app");

let sessionReady = false;
let busy = false;
let connectWatchActive = false;
// Local watcher generation: bumped per watchConnectionOutcome() run so a
// probe resolving after its watcher was superseded can never apply a stale
// outcome (or redirect) from a previous attempt.
let connectWatchGeneration = 0;
// Terminal latch for the ambiguous outcome: once set, the watcher is done
// for good and no further connect POST may be started from this page.
let connectOutcomeUnknown = false;
let selectedNetworkSsid = "";
let selectedNetworkSecurity = "";
let networkItems = [];

// Inline SVG padlock (no external assets). Shown only for secured networks.
const LOCK_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true" focusable="false"><path d="M8 10V7a4 4 0 1 1 8 0v3" fill="none" stroke="currentColor" stroke-width="2.4"/><rect x="4" y="10" width="16" height="11" rx="2.5" fill="currentColor"/><circle cx="12" cy="15.2" r="1.9" fill="#fff"/><rect x="11.15" y="15.2" width="1.7" height="3.1" rx="0.85" fill="#fff"/></svg>`;

function isSecuredNetwork(network) {
  return Boolean(network.security) && network.security !== "Open";
}

function isHiddenSetupNetwork(network) {
  return String(network.ssid ?? "").toLowerCase().startsWith("miroli-setup-");
}

function showMessage(message, kind = "") {
  messageElement.textContent = message;
  if (kind) messageElement.dataset.kind = kind;
  else delete messageElement.dataset.kind;
}

function setBusy(value) {
  busy = value;
  refreshButton.disabled = value || !sessionReady;
  for (const item of networkItems) {
    item.disabled = value || !sessionReady;
  }
  passwordInput.disabled = value || !sessionReady;
  togglePasswordButton.disabled = value || !sessionReady;
  connectButton.disabled = value || !sessionReady || !selectedNetworkSsid
    || (selectedNetworkSecurity !== "Open" && !passwordInput.value);
  connectButton.textContent = value ? "Подключение…" : "Подключить зеркало";
}

function selectNetwork(ssid, security = "") {
  selectedNetworkSsid = ssid;
  selectedNetworkSecurity = security;
  for (const item of networkItems) {
    const selected = item.value === ssid;
    item.dataset.selected = selected ? "true" : "false";
    item.setAttribute("aria-pressed", String(selected));
  }
  // While a connection attempt is being watched (or ended ambiguously) the
  // UI stays locked; only the watcher releases busy, on AP recovery.
  setBusy(connectWatchActive || connectOutcomeUnknown);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error ?? "operation_failed");
    error.code = payload.error;
    error.status = response.status;
    throw error;
  }
  return payload;
}

function displayError(error) {
  const messages = {
    invalid_ssid: "Выберите Wi-Fi сеть.",
    invalid_password: "Проверьте длину пароля Wi-Fi.",
    unsupported_security: "Этот тип защиты сети не поддерживается. Выберите другую сеть.",
    security_mismatch: "Тип защиты сети изменился. Обновите список сетей и выберите её снова.",
    network_manager_unavailable: "Сетевой адаптер временно недоступен. Обновите список сетей.",
    scan_failed: "Не удалось обновить список сетей. Попробуйте ещё раз.",
    wrong_password: "Пароль не подошёл. Подключитесь к точке настройки и повторите попытку.",
    network_not_found: "Сеть больше не видна. Обновите список и выберите её снова.",
    ipv4_not_obtained: "Зеркало подключилось к сети, но не получило IP-адрес. Проверьте роутер.",
    connection_failed: "Не удалось подключиться. Точка настройки восстановлена.",
    connect_busy: "Подключение уже выполняется. Дождитесь его завершения и попробуйте снова.",
    radio_mutations_disabled: "Подключение к реальной Wi-Fi сети пока выключено в тестовом режиме.",
    session_required: "Сессия истекла. Обновите страницу.",
    invalid_session: "Не удалось начать защищённую сессию. Обновите страницу.",
    rate_limited: "Слишком много запросов. Подождите немного и попробуйте снова.",
  };
  return messages[error.code] ?? "Что-то пошло не так. Попробуйте ещё раз.";
}

// After a 202 the attempt runs in the background: the Setup AP goes down
// while the radio switches and comes back only if the attempt failed and
// AP recovery restored it. Three outcomes are distinguished by the
// watcher, using only the existing GET /api/v1/status:
//  1. status answers again after a real outage -> AP recovery (failure,
//     retry allowed, UI unlocked);
//  2. status payload state is CONNECTED -> the only reliable positive
//     success signal the API exposes; navigate to the main application;
//  3. status stays unreachable past the deadline -> ambiguous: endpoint
//     unavailability alone never proves success, so there is no automatic
//     redirect, only a manual "Открыть Miroli" link.
// Budgets mirror the production helper defaults (helper-entry passes no
// overrides): TryConnector overall attempt 30s, then AP recovery
// 3 x 10s waits + 2 x 1s pauses = 32s. The Web outcome watch in
// src/server/api-server.js (OUTCOME_WATCH_MS) runs for 75s from acceptance
// (attempt + recovery + margin) and only then stops applying helper
// outcomes on its own timer. The frontend deadline must stay strictly past
// that Web deadline — otherwise the UI can latch "ambiguous" while the Web
// process is about to apply the terminal outcome (the old 72s vs 75s race).
// The extra margin is exactly one poll interval plus one request timeout:
// after the Web deadline a probe is still issued, and a probe that started
// just before the deadline is allowed to complete (or abort) and be
// processed before any ambiguous outcome is finalized. A reachable status
// at/after the deadline means the device is still in setup.
const MAIN_APP_URL = "https://app.miroli.tech/";
const CONNECT_ATTEMPT_TIMEOUT_MS = 30_000;
const CONNECT_RECOVERY_BUDGET_MS = 32_000;
const WEB_OUTCOME_WATCH_MS = 75_000;
const CONNECT_STATUS_POLL_MS = 2_000;
const CONNECT_STATUS_REQUEST_TIMEOUT_MS = 5_000;
const CONNECT_WATCH_DEADLINE_MS = WEB_OUTCOME_WATCH_MS + CONNECT_STATUS_POLL_MS + CONNECT_STATUS_REQUEST_TIMEOUT_MS;
// One failed probe can be a transient hiccup; only a sustained outage
// proves the radio actually left the Setup AP.
const CONNECT_OUTAGE_PROBES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns the status payload, or null when the endpoint does not answer.
async function probeStatus() {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), CONNECT_STATUS_REQUEST_TIMEOUT_MS)
    : null;
  try {
    return await api("/api/v1/status", controller ? { signal: controller.signal } : {});
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function finishConnectionFailure() {
  showMessage("Не удалось подключиться. Точка настройки восстановлена.", "error");
  statusElement.textContent = "Зеркало готово к настройке";
  setBusy(false);
}

function finishConnectionAmbiguous() {
  connectOutcomeUnknown = true;
  showMessage("Не удалось определить результат подключения. Возможно, зеркало уже подключилось к Wi-Fi. Попробуйте открыть приложение управления", "ambiguous");
  if (openAppLink) openAppLink.hidden = false;
  // busy stays latched: no repeat connect POST from this state.
}

function finishConnectionRecoveryFailed() {
  // Fail-closed terminal outcome reported by the API: the connection may
  // be up, but setup did not finish cleanly and the Setup AP was not
  // verifiably restored. No automatic redirect and no retry from here;
  // only the manual main-app link.
  connectOutcomeUnknown = true;
  showMessage("Настройка завершена не полностью: зеркало могло подключиться к Wi-Fi, но точку настройки восстановить не удалось. Попробуйте открыть приложение управления", "ambiguous");
  if (openAppLink) openAppLink.hidden = false;
  // busy stays latched: no repeat connect POST from this state.
}

async function watchConnectionOutcome() {
  if (connectWatchActive || connectOutcomeUnknown) return;
  connectWatchActive = true;
  const watchGeneration = ++connectWatchGeneration;
  const deadline = Date.now() + CONNECT_WATCH_DEADLINE_MS;
  let consecutiveFailures = 0;
  let sawOutage = false;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      await sleep(remaining > 0 ? Math.min(CONNECT_STATUS_POLL_MS, remaining) : 0);
      const payload = await probeStatus();
      if (watchGeneration !== connectWatchGeneration) return;
      const now = Date.now();
      if (payload?.state === "CONNECTED") {
        // Confirmed success reported by the existing API: hand off.
        window.location.assign(MAIN_APP_URL);
        return;
      }
      if (payload?.connectOutcome === "recovery_failed") {
        // Fail-closed terminal: checked before the reachable-again branch
        // below, because a reachable status here does NOT mean the Setup
        // AP was restored or that a retry is safe.
        finishConnectionRecoveryFailed();
        return;
      }
      if (payload?.connectOutcome === "failed" && payload?.state === "SETUP_READY") {
        // Ordinary terminal failure confirmed by the Web API (attempt
        // finished, Setup AP restored): stop watching immediately instead
        // of waiting out the deadline, unlock the UI and allow a retry.
        // No outcome, or an outcome without the confirmed SETUP_READY
        // state, simply means the attempt may still be running.
        finishConnectionFailure();
        return;
      }
      if (payload !== null) {
        // Reachable again after a real outage: AP recovery restored setup.
        // Reachable at the deadline without any outage: still in setup.
        if (sawOutage || now >= deadline) {
          finishConnectionFailure();
          return;
        }
        consecutiveFailures = 0;
        continue;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures >= CONNECT_OUTAGE_PROBES) sawOutage = true;
      if (now >= deadline) {
        // Sustained unavailability past every recovery budget proves only
        // that the Setup AP is gone, not that the connection succeeded:
        // ambiguous outcome, no automatic redirect. A lone failed probe at
        // the boundary (the previous probe answered) is a plain failure.
        if (sawOutage) finishConnectionAmbiguous();
        else finishConnectionFailure();
        return;
      }
    }
  } finally {
    connectWatchActive = false;
  }
}

async function refreshNetworks() {
  if (!sessionReady || busy) return;
  setBusy(true);
  statusElement.textContent = "Ищем Wi-Fi сети…";
  showMessage();
  try {
    const { networks } = await api("/api/v1/wifi/networks");
    const visibleNetworks = networks.filter((network) => !isHiddenSetupNetwork(network));
    networkList.replaceChildren();
    networkItems = [];
    selectedNetworkSsid = "";
    selectedNetworkSecurity = "";
    if (!visibleNetworks.length) {
      const empty = document.createElement("p");
      empty.className = "network-empty";
      empty.textContent = "Сети не найдены";
      networkList.append(empty);
    }
    for (const network of visibleNetworks) {
      const secured = isSecuredNetwork(network);
      const item = document.createElement("button");
      item.type = "button";
      item.className = "network-option";
      item.value = network.ssid;
      item.dataset.ssid = network.ssid;
      item.dataset.secured = String(secured);
      item.dataset.selected = "false";
      item.setAttribute("aria-pressed", "false");
      item.setAttribute("aria-label", secured ? `${network.ssid}, защищённая сеть` : network.ssid);
      item.addEventListener("click", () => selectNetwork(network.ssid, network.security));

      const ssidLabel = document.createElement("span");
      ssidLabel.className = "network-ssid";
      ssidLabel.textContent = network.ssid;
      item.append(ssidLabel);

      if (secured) {
        const lockIcon = document.createElement("span");
        lockIcon.className = "network-lock-icon";
        lockIcon.setAttribute("aria-hidden", "true");
        lockIcon.innerHTML = LOCK_ICON_SVG;
        item.append(lockIcon);
      }

      networkItems.push(item);
      networkList.append(item);
    }
    statusElement.textContent = visibleNetworks.length ? "Зеркало готово к настройке" : "Рядом нет видимых сетей";
  } catch (error) {
    statusElement.textContent = "Не удалось получить список сетей";
    showMessage(displayError(error), "error");
  } finally {
    setBusy(false);
  }
}

async function startSession() {
  statusElement.textContent = "Подключаемся к зеркалу…";
  try {
    const { token } = await api("/api/v1/bootstrap");
    await api("/api/v1/session", { method: "POST", body: JSON.stringify({ token }) });
    sessionReady = true;
    const status = await api("/api/v1/status");
    // Reopened page after a confirmed success: the only reliable positive
    // signal is the API state itself — hand off immediately. Anything else
    // (SETUP_READY, CONNECTING, ...) is not a success and setup proceeds.
    if (status.state === "CONNECTED" && typeof window !== "undefined" && window.location?.assign) {
      window.location.assign(MAIN_APP_URL);
      return;
    }
    if (status.connectOutcome === "recovery_failed") {
      // Reopened page onto the fail-closed terminal: same handling as the
      // watcher — message plus manual link, UI stays locked, no setup flow.
      statusElement.textContent = "Настройка сейчас недоступна";
      finishConnectionRecoveryFailed();
      setBusy(true);
      return;
    }
    statusElement.textContent = status.setupMode ? "Зеркало готово к настройке" : "Настройка сейчас недоступна";
    // Clear the initial busy state from page load only now that session
    // initialization is done, otherwise refreshNetworks() returns at its
    // busy guard and the UI wedges.
    setBusy(false);
    await refreshNetworks();
  } catch (error) {
    // Release the initial busy state even on failure: without a session
    // sessionReady keeps the controls disabled, with one the user can
    // retry refreshing the network list.
    setBusy(false);
    statusElement.textContent = "Не удалось открыть локальную настройку";
    showMessage(displayError(error), "error");
  }
}

if (openAppLink) {
  openAppLink.href = MAIN_APP_URL;
  openAppLink.textContent = "Открыть Miroli";
  openAppLink.hidden = true;
  // Manual handoff only: navigation happens on the user's click.
  openAppLink.addEventListener?.("click", (event) => {
    event?.preventDefault?.();
    window.location.assign(MAIN_APP_URL);
  });
}

refreshButton.addEventListener("click", refreshNetworks);
// Selecting a network is handled by selectNetwork() in the click handler above.
passwordInput.addEventListener("input", () => setBusy(connectWatchActive || connectOutcomeUnknown));
togglePasswordButton.addEventListener("click", () => {
  const show = passwordInput.type === "password";
  passwordInput.type = show ? "text" : "password";
  togglePasswordButton.textContent = show ? "Скрыть" : "Показать";
  togglePasswordButton.setAttribute("aria-pressed", String(show));
});

connectButton.addEventListener("click", async () => {
  if (!sessionReady || busy || connectWatchActive || connectOutcomeUnknown) return;
  if (openAppLink) openAppLink.hidden = true;
  setBusy(true);
  showMessage("Подключаемся к сети…");
  try {
    await api("/api/v1/wifi/connect", {
      method: "POST",
      body: JSON.stringify(selectedNetworkSecurity === "Open"
        ? { ssid: selectedNetworkSsid, security: selectedNetworkSecurity }
        : { ssid: selectedNetworkSsid, password: passwordInput.value, security: selectedNetworkSecurity }),
    });
    // 202 means only that the helper accepted the attempt. Keep the UI
    // locked and watch /api/v1/status: AP recovery makes it reachable
    // again (failure, retry possible); sustained unavailability past the
    // recovery deadline is ambiguous and only offers a manual link.
    passwordInput.value = "";
    showMessage("Подключаемся к сети…");
    void watchConnectionOutcome();
  } catch (error) {
    if (error?.status === undefined) {
      // No HTTP response was received at all (lost response / network
      // failure): that is NOT proof the Web/helper never accepted the
      // attempt. Do not POST again automatically — the watcher recovers
      // the terminal outcome through GET /api/v1/status instead.
      passwordInput.value = "";
      showMessage("Подключаемся к сети…");
      void watchConnectionOutcome();
      return;
    }
    showMessage(displayError(error), "error");
    setBusy(false);
  }
});

setBusy(true);
void startSession();
