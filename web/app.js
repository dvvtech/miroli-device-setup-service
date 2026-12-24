const statusElement = document.querySelector("#status");
const networkList = document.querySelector("#network");
const passwordInput = document.querySelector("#password");
const refreshButton = document.querySelector("#refresh");
const togglePasswordButton = document.querySelector("#toggle-password");
const connectButton = document.querySelector("#connect");
const messageElement = document.querySelector("#message");

let sessionReady = false;
let busy = false;
let connectWatchActive = false;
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
  // While a connection attempt is being watched the UI stays locked; only
  // the watcher releases busy (on AP recovery) before navigating away.
  setBusy(connectWatchActive);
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
// while the radio switches, comes back only if the attempt failed and AP
// recovery restored it, and stays down on success. The watcher tells the
// two apart purely by whether /api/v1/status answers again. Budgets mirror
// the production helper defaults (helper-entry passes no overrides):
// TryConnector overall attempt 30s, then AP recovery 3 x 10s waits + 2 x 1s
// pauses = 32s; plus a small margin. A reachable status at/after the
// deadline means the device is still in setup (failure), never a success.
const MAIN_APP_URL = "https://app.miroli.tech/";
const CONNECT_ATTEMPT_TIMEOUT_MS = 30_000;
const CONNECT_RECOVERY_BUDGET_MS = 32_000;
const CONNECT_WATCH_MARGIN_MS = 10_000;
const CONNECT_WATCH_DEADLINE_MS = CONNECT_ATTEMPT_TIMEOUT_MS + CONNECT_RECOVERY_BUDGET_MS + CONNECT_WATCH_MARGIN_MS;
const CONNECT_STATUS_POLL_MS = 2_000;
const CONNECT_STATUS_REQUEST_TIMEOUT_MS = 5_000;
// One failed probe can be a transient hiccup; only a sustained outage
// proves the radio actually left the Setup AP.
const CONNECT_OUTAGE_PROBES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeStatusReachable() {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), CONNECT_STATUS_REQUEST_TIMEOUT_MS)
    : null;
  try {
    await api("/api/v1/status", controller ? { signal: controller.signal } : {});
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function finishConnectionFailure() {
  showMessage("Не удалось подключиться. Точка настройки восстановлена.", "error");
  statusElement.textContent = "Зеркало готово к настройке";
  setBusy(false);
}

async function watchConnectionOutcome() {
  connectWatchActive = true;
  const deadline = Date.now() + CONNECT_WATCH_DEADLINE_MS;
  let consecutiveFailures = 0;
  let sawOutage = false;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      await sleep(remaining > 0 ? Math.min(CONNECT_STATUS_POLL_MS, remaining) : 0);
      const reachable = await probeStatusReachable();
      const now = Date.now();
      if (reachable) {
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
        // Sustained unavailability past every recovery budget: the device
        // left the Setup AP for good. A lone failed probe at the boundary
        // (the previous probe answered) never redirects.
        if (sawOutage) window.location.assign(MAIN_APP_URL);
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

refreshButton.addEventListener("click", refreshNetworks);
// Selecting a network is handled by selectNetwork() in the click handler above.
passwordInput.addEventListener("input", () => setBusy(connectWatchActive));
togglePasswordButton.addEventListener("click", () => {
  const show = passwordInput.type === "password";
  passwordInput.type = show ? "text" : "password";
  togglePasswordButton.textContent = show ? "Скрыть" : "Показать";
  togglePasswordButton.setAttribute("aria-pressed", String(show));
});

connectButton.addEventListener("click", async () => {
  if (!sessionReady || busy || connectWatchActive) return;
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
    // again (failure, retry possible), success keeps it unreachable past
    // the recovery deadline (then leave for the main application).
    passwordInput.value = "";
    showMessage("Подключаемся к сети…");
    void watchConnectionOutcome();
  } catch (error) {
    showMessage(displayError(error), "error");
    setBusy(false);
  }
});

setBusy(true);
void startSession();
