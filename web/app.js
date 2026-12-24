const statusElement = document.querySelector("#status");
const networkSelect = document.querySelector("#network");
const passwordInput = document.querySelector("#password");
const refreshButton = document.querySelector("#refresh");
const togglePasswordButton = document.querySelector("#toggle-password");
const connectButton = document.querySelector("#connect");
const messageElement = document.querySelector("#message");

let sessionReady = false;
let busy = false;

function showMessage(message, kind = "") {
  messageElement.textContent = message;
  if (kind) messageElement.dataset.kind = kind;
  else delete messageElement.dataset.kind;
}

function setBusy(value) {
  busy = value;
  refreshButton.disabled = value || !sessionReady;
  networkSelect.disabled = value || !sessionReady || networkSelect.options.length < 2;
  passwordInput.disabled = value || !sessionReady;
  togglePasswordButton.disabled = value || !sessionReady;
  connectButton.disabled = value || !sessionReady || !networkSelect.value || !passwordInput.value;
  connectButton.textContent = value ? "Подключение…" : "Подключить зеркало";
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
    networkSelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = networks.length ? "Выберите сеть" : "Сети не найдены";
    networkSelect.append(placeholder);
    for (const network of networks) {
      const option = document.createElement("option");
      option.value = network.ssid;
      option.textContent = `${network.ssid} · ${network.security} · ${network.signal}%`;
      networkSelect.append(option);
    }
    statusElement.textContent = networks.length ? "Зеркало готово к настройке" : "Рядом нет видимых сетей";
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
networkSelect.addEventListener("change", () => setBusy(false));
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
      body: JSON.stringify({ ssid: networkSelect.value, password: passwordInput.value }),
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
