const statusElement = document.querySelector("#status");
const networkList = document.querySelector("#network");
const passwordInput = document.querySelector("#password");
const refreshButton = document.querySelector("#refresh");
const togglePasswordButton = document.querySelector("#toggle-password");
const connectButton = document.querySelector("#connect");
const messageElement = document.querySelector("#message");

let sessionReady = false;
let busy = false;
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
  setBusy(false);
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
passwordInput.addEventListener("input", () => setBusy(false));
togglePasswordButton.addEventListener("click", () => {
  const show = passwordInput.type === "password";
  passwordInput.type = show ? "text" : "password";
  togglePasswordButton.textContent = show ? "Скрыть" : "Показать";
  togglePasswordButton.setAttribute("aria-pressed", String(show));
});

connectButton.addEventListener("click", async () => {
  if (!sessionReady || busy) return;
  setBusy(true);
  showMessage("Запускаем подключение. Эта страница может отключиться во время переключения сети.");
  try {
    const result = await api("/api/v1/wifi/connect", {
      method: "POST",
      body: JSON.stringify(selectedNetworkSecurity === "Open"
        ? { ssid: selectedNetworkSsid, security: selectedNetworkSecurity }
        : { ssid: selectedNetworkSsid, password: passwordInput.value, security: selectedNetworkSecurity }),
    });
    // 202 means the helper accepted the attempt; the password field is
    // cleared only now, never on a failed submission (e.g. 409 busy).
    passwordInput.value = "";
    showMessage("Попытка подключения началась. Эта страница может отключиться; при неудаче переподключитесь к точке настройки и повторите попытку.", "success");
  } catch (error) {
    showMessage(displayError(error), "error");
  } finally {
    setBusy(false);
  }
});

setBusy(true);
void startSession();
