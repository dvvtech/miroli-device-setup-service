# Проект Miroli Device Setup Service — контекст

## Назначение

Локальный (offline) сервис первоначальной настройки Wi-Fi для зеркала Miroli на
Raspberry Pi: владелец подключает телефон к временной защищённой точке доступа
Setup AP зеркала, открывает локальную страницу (`http://192.168.4.1`), выбирает
домашнюю сеть и передаёт её пароль напрямую устройству. Облачный backend для
первоначальной настройки не требуется; пароль домашней сети не покидает устройство
(его хранит NetworkManager в root-only профиле). Источник замысла и UX —
`README.md` (исторические разделы Stage 1–2) и эта документация.

Сервис **не** настраивает модули MagicMirror, не привязывает зеркало к аккаунту и не
даёт удалённого управления через интернет.

## Платформа и технологии

| Элемент | Значение | Источник |
|---|---|---|
| Аппаратная платформа | Raspberry Pi 3 Model B Rev 1.2, Debian 13 (Trixie) ARM64, ядро 6.18.65+rpt-rpi-v8 | Подтверждено владельцем; `README.md` «Результаты Stage 1» |
| Wi-Fi | `wlan0`, драйвер `brcmfmac`; один радиоканал (managed+AP одновременно на разных каналах не гарантируется); поддержка AP подтверждена `iw list` | `README.md` Stage 1/1.1 |
| NetworkManager | 1.52.1, профили system-wide; домашний профиль устройства создаётся не сервисом (Netplan — источник текущего профиля) | `README.md` Stage 1.1 |
| Node.js | 22.x (engines `>=22 <23`), встроенные модули; на Pi — системный v22.24.0 | `package.json`, `README.md` |
| Native binding | `native/peer_credentials.cc` (`accept4` + `SO_PEERCRED`, N-API), собирается на устройстве (`node-gyp`) | D5, `docs/deployment/` |
| MagicMirror | запускается через labwc autostart; Device Setup Service его не трогает | `README.md` Stage 1 |

⚠️ Схема GPIO и фактический выбранный канал/страна радиорегулирования —
**ТРЕБУЮТ ПОДТВЕРЖДЕНИЯ ВЛАДЕЛЬЦЕМ** (в репозитории зафиксировано лишь: глобальная
страна в `iw` — DE, для phy — world/unset; каналы 1/6/11 по D6; deployment Stage 4O
на устройстве выполнен, см. `docs/PROJECT_STATUS.md`).

## Компоненты и границы привилегий

```
Телефон владельца ──WPA2/WPA3── Setup AP (wlan0, 192.168.4.1) ── HTTP ── Web (miroli-web)
                                                              │
Web ── legacy Unix IPC (0660, SO_PEERCRED uid/gid allowlist) ─┤
                                                              ▼
                    Helper (root, группа miroli-helper)
                      ├─ NetworkManagerDbusAdapter (D-Bus, единственный радио-исполнитель)
                      ├─ Setup Mode Controller (SMC): authority состояния, single-flight
                      └─ control Unix IPC (0600, только uid0/gid0): enter/exit/status
NetworkManager ── профили (AP: autoconnect=false; домашний: отдельный managed)
```

- **Web** (`src/server/`, `src/setup/`, `web/`): пользовательская сессия (bootstrap-token
  → HttpOnly cookie), HTTP API (`/api/v1/bootstrap|session|status|wifi/networks|wifi/connect`),
  динамический HTTP listener (Stage 2C). Работает от `miroli-web`, напрямую в
  NetworkManager не ходит, режимами enter/exit не управляет.
- **Helper** (`helper/`): ровно один процесс от root. Legacy IPC обслуживает Web;
  отдельный privileged control IPC — только root-клиентов при включённом SMC.
  В production Helper при `MIROLI_SETUP_CONTROLLER_GATE=1` SMC управляет входом и
  выходом из Setup Mode. Запрос legacy IPC `try-connect` идёт через
  `SMC.connectWifiAccepted` только при этой capability и `MIROLI_ENABLE_TRY_CONNECT=1`.
  В остальных комбинациях сохраняется legacy-вызов адаптера. При выключенном
  разрешении try-connect адаптер отклоняет его до радиооперации. Одна capability
  подключение не разрешает, одно разрешение SMC не включает. Независимый
  `MIROLI_RADIO_GATE` Web ограничивает HTTP-запрос подключения.
- **SMC** (`helper/setup-mode/`): состояния `NORMAL/ENTERING_SETUP/SETUP_ACTIVE/
  CONNECTING/EXITING_SETUP/RECOVERY_FAILED`, подтверждение каждого перехода свежими
  фактами адаптера, recovery latch не сбрасывает сам. Детали —
  `docs/architecture/setup-mode-controller.md`.
- **Адаптер NM** (`helper/network/`): строгие факты (`getFacts` — anchored UUID AP,
  вычисленный `staConfirmed`), примитивы activate/deactivate AP, `TryConnector`,
  startup/NM-restart reconciliation, generation/outcome учёт.
- **Provisioning** (`helper/provisioning/`, `scripts/provision-setup-ap.js`): разовое
  создание AP-профиля и anchor `/etc/miroli/setup-ap-uuid` (root-only).
- **systemd** (`systemd/`): два юнита (Helper от root, Web от `miroli-web` +
  `CAP_NET_BIND_SERVICE` только); `RestartPreventExitStatus=78` у Web.

## IPC и протоколы

| Канал | Сокет | Кто допускается | Операции |
|---|---|---|---|
| Legacy Helper IPC | `/run/miroli/helper.sock` (0660) | SO_PEERCRED uid/gid из env-allowlist (Web) | `get-status`, `get-setup-mode-status` (read-only), `scan-wifi`, `try-connect` (под gates) |
| Privileged control IPC | `/run/miroli/helper-control.sock` (0600, только при capability ON) | только uid 0 **и** gid 0, проверка до разбора фрейма | `get-setup-mode-status`, `enter-setup-mode`, `exit-setup-mode`; payload всегда пустой |

Общие свойства: length-prefixed фреймы, лимиты размера/очереди/таймаутов (read vs
operation разделены с Stage 2B-R1), ответы без секретов (whitelist полей и кодов ошибок).

## Модель безопасности (кратко)

- Все gates default-off (`"1"` — единственное ON-значение); env читаются один раз на старте.
- Штатный адрес production Web — `192.168.4.1:80`. Условия открытия HTTP
  зависят от режима Web и описаны ниже.
- Setup AP сам не активируется от старта/рестарта/потери сети; autoconnect у AP выключен.
- Anchored AP UUID — единственный источник доверия к AP (env-override существует в коде,
  в deployment задавать запрещено — D2).
- Пароли/PSK только в памяти и в root-only профилях NM; не логируются и не возвращаются API.
- HTTP предназначен для защищённой AP. CORS отключён, Host/Origin проверяются,
  rate limiting на bootstrap/session/scan/connect.

## HTTP listener в production Web

[Разбор env](../src/server/production-main.js) предшествует запуску. Требуется
непустой после trim `MIROLI_HELPER_SOCKET`. Ошибка конфигурации возникает до
проверки gates на запуск и не означает exit 78.

- `MIROLI_HTTP_HOST` после trim по умолчанию равен `192.168.4.1` (включая
  пустую строку). Без учёта регистра отвергаются `0.0.0.0`, `::`, `[::]`,
  `localhost`, префикс `127.` и оставшиеся пробельные символы. Это проверка
  строки без разрешения имени и без полной проверки всех форм IP-адресов.
  Другой host может пройти разбор.
- `MIROLI_HTTP_PORT` при отсутствии или пустой строке даёт 80. Иначе результат
  `Number` должен быть целым от 1 до 65535. Оба режима используют выбранный
  порт. Порт 0 и подмена bind через `loopbackTestHost` доступны при прямом
  вызове фабрики для тестов, через production env они не задаются.

| `MIROLI_SETUP_CONTROLLER_GATE` Web | Остальные условия | Что делает Web |
|---|---|---|
| OFF (legacy) | Хотя бы один из `MIROLI_LISTENER_GATE`, `MIROLI_SETUP_MODE` выключен | `listener_gate_closed`, без bind, exit 78 |
| OFF (legacy) | Оба включены | Статический bind настроенного host и порта без сверки с SMC или закрепления за `192.168.4.1`. При `EADDRNOTAVAIL` повтор с задержкой до остановки или успеха, прочие ошибки bind завершают запуск с кодом 1 |
| ON (динамический) | `MIROLI_LISTENER_GATE` выключен | Контроллер опроса не запускается, bind нет, ветка exit 78 не используется |
| ON (динамический) | `MIROLI_LISTENER_GATE` включён | Запускается опрос. `MIROLI_SETUP_MODE` в обоих динамических случаях игнорируется. Для bind требуются все подтверждения ниже |

[Динамический контроллер](../src/server/dynamic-listener-controller.js) требует
host ровно `192.168.4.1` и в одном актуальном раунде `reconciled=true`,
состояние `SETUP_ACTIVE` либо `CONNECTING`, `available=true`, `interface=wlan0`,
`apActive=true`, `apVerified=true`, `wifiState=ap` и `ipv4Address=192.168.4.1`.
При отказе IPC или потере подтверждения контроллер оставляет listener закрытым
либо инициирует закрытие. После ошибки bind повтор возможен в следующем раунде.
`MIROLI_RADIO_GATE` управляет HTTP connect, в решение о bind не входит.

[Политика bind](../src/server/listener-binding.js) возвращает переданный host
при открытых внутренних gates. В динамическом режиме фабрика открывает их
внутри сервера, а запуском управляет контроллер. Фактическое прослушивание
подтверждает событие `listening` [HTTP-сервера](../src/server/api-server.js).
Описание относится к коду репозитория. Значения env и версия на Pi неизвестны.

Полный перечень требований безопасности — в `docs/architecture/DECISIONS.md` и
`docs/architecture/stage2c-web-integration.md`.
