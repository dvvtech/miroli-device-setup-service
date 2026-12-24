# План миграции Miroli Wi-Fi Setup на упрощённую архитектуру

Статус: план (production-код, тесты, systemd и NetworkManager этим документом не изменяются).
Целевая архитектура: `ARCHITECTURE_SIMPLIFICATION_PROPOSAL.md` с поправками по результатам
spike на Raspberry Pi (`spike/networkmanager-wifi/REPORT.md`,
`PROFILE_LIFECYCLE_REPORT.md`). Ревизия кода на момент аудита: HEAD `c583c32`.

Продуктовый сценарий после миграции: телефон подключается к Setup AP → открывает страницу →
выбирает домашнюю сеть и вводит пароль → root helper в фоне проверяет подключение →
при успехе постоянный профиль NM сохранён на диск, AP выключена, устройство работает как
обычное → при ошибке временный профиль удалён, Setup AP проверенно восстановлена,
пользователь переподключается к AP и повторяет ввод.

## 1. Текущее состояние

### 1.1. Фактическая цепочка вызовов (проверено по коду)

```
Телефон ──GET /──► web/app.js ──GET /api/v1/bootstrap──► POST /api/v1/session (cookie)
        └──GET /api/v1/wifi/networks──► api-server ──► adapter.scanWifi()
        └──POST /api/v1/wifi/connect {ssid,password}
              ├─ validateWifiCredentials (src/setup/wifi-credentials.js)
              ├─ SetupStateMachine: CONNECT_REQUESTED (src/setup/state-machine.js)
              ├─ adapter.beginConnect(credentials)                       ─┐
              └─ OperationTracker.start(operationId)  (polling 500мс/30с) │
                                                                            ▼
   in-process (mock/dev): MockNetworkManagerAdapter (src/network/mock-…)
   unix-socket (prod-путь): UnixSocketNetworkManagerAdapter
     ─► HelperClient (ленивый get-identity → deviceEpoch, src/helper-client/)
     ─► UnixSocketClient (4-байта length-prefixed JSON, без replay после отправки)
     ─► UnixSocketServer (helper/service/, native SO_PEERCRED, native/peer_credentials.cc)
     ─► HelperService.handle (helper/service/helper-service.js)
          replay-cache requestId (2048) → epoch-gate → mock-only mutation gate
          ─► OperationLedger.beginConnect (helper/ledger/, SQLite)
               admission txn (accepted + connect_slot)
               CAS starting → txn A resourceChanges=intent
               → txn B applying → adapter.beginConnect()  ← MockNetworkManagerAdapter
               → txn C outcome=applied_confirmed, state=in_progress ─┘
   ◄── OperationTracker poll: GET operation-status ─► ledger.refreshOperation
        ─► adapter.getOperationStatus(nativeId)
        ─► OperationCompletionHandler ─► stateMachine CONNECTED / RECOVERY
```

Эндпоинты `src/server/api-server.js`: `/`, `/styles.css`, `/app.js`,
`GET /api/v1/bootstrap`, `POST /api/v1/session`, `GET /api/v1/status`
(snapshot state machine, не факты NM), `GET /api/v1/wifi/networks`,
`POST /api/v1/wifi/connect` (202 `{operationId,state:"connecting"}` сразу после
`beginConnect`, но tracker в API-процессе продолжает polling ownership),
`GET /api/v1/operations/:id`, `POST /api/v1/operations/:id/rollback`.
Web (`web/app.js`) результат операции **не опрашивает**: после 202 очищает пароль и
показывает «Попытка началась (operationId)»; итог пользователь узнаёт по доступности AP/сети.

### 1.2. Инвентаризация компонентов

| Компонент | Файлы | Фактическая роль сейчас |
|---|---|---|
| Web UI | `web/{index.html,app.js,styles.css}` (134+47+74 стр.) | bootstrap→session→scan→fire-and-forget connect; тексты про отключение страницы |
| HTTP API | `src/server/api-server.js` (411 стр.), `listener-binding.js`, `request-rate-limiter.js` | Host/Origin allowlist, listener только на AP-адресе 192.168.4.1 (или loopback в тестах), все роуты, SAFE_ERRORS |
| Session | `src/setup/session-manager.js` | In-memory одноразовый bootstrap (TTL 10 мин) + cookie-сессия (TTL 15 мин), только SHA-256 хэши |
| Credentials validation | `src/setup/wifi-credentials.js` | SSID 1–32 байта UTF-8; пароль 8–63 или 64-hex PSK; отказ лишним полям |
| Workflow state machine | `src/setup/state-machine.js` | Процессные состояния NORMAL…RECOVERY (7), не durable; источник `GET /status` |
| Operation tracker | `src/setup/operation-tracker.js` | Polling статуса, кэши completed до 256; **timeout/ошибка чтения → `failed`** (известное отклонение от контракта Stage 2.2.3.1) |
| Completion handler | `src/setup/operation-completion-handler.js` | Перевод CONNECTING→CONNECTED только при IPv4, иначе RECOVERY; дедупликация terminal |
| NM adapter interface | `src/network/network-manager-adapter.js` (25 стр.) | Абстрактные getStatus/scanWifi/ensureSetupProfile/beginConnect/getOperationStatus/rollback |
| Mock NM adapter | `src/network/mock-network-manager-adapter.js` (141 стр.), `MOCK_SCENARIOS` | **Единственная реализация**; `completeOperation()` дёргается только тестами; `planResourceChanges/inspectResourceState` не реализует (ledger-rollback фактически no-op) |
| Unix-адаптер + фабрика | `src/network/unix-socket-network-manager-adapter.js`, `create-network-manager-adapter.js` | Прокси в helper; выбор `mock|unix-socket` через `MIROLI_NETWORK_ADAPTER`, по умолчанию `mock` |
| Helper client | `src/helper-client/{helper-client,unix-socket-client}.js` | Ленивый epoch-fetch (`get-identity`), framing, timeout 3 с, retry только до отправки |
| Helper protocol | `helper/protocol/helper-protocol.js` (313 стр.) | **Две версии одновременно**: legacy v1 `{version,id,operation,payload}` для in-process MockHelper и wire v2 `{version,requestId,deviceEpoch,operation,payload}` для сокета (epoch обязателен во всех операциях, кроме `get-identity`); лимит 16 KiB; запрет secret-полей в ответах |
| Helper service | `helper/service/helper-service.js` (81 стр.), `mock-helper.js` | Replay-cache 2048 requestId, epoch-gate, mock-only gate для мутаций; делегирование ledger/adapter; legacy `#legacyStatus` без ledger |
| Operation ledger | `helper/ledger/` — 8 файлов, ~1 300 стр. | См. §1.3 |
| Unix socket server | `helper/service/unix-socket-server.js` (225 стр.) + `native/peer_credentials.cc` + `scripts/build-native.js` | SO_PEERCRED через N-API на `accept4`, UID/GID allowlist, каталог 0750, сокет 0660, stale-socket cleanup с probe-проверкой |
| Helper entry | `helper/service/helper-entry.js` | Требует `MIROLI_HELPER_SOCKET`, `MIROLI_HELPER_STATE_DIR`, при первой установке `MIROLI_INITIAL_PROVISIONING=1`; открывает ledger, поднимает сервер; адаптер всегда Mock |
| Entrypoints | `src/server/main.js`, `src/server/mock-main.js` | `main.js` listener никогда не открывает (gate закрыт); `mock-main.js` — loopback 4173, `SETUP_READY`, `radioGate:false` (connect отвечает 423) |
| systemd | `systemd/README.md` (3 строки) | **Units отсутствуют**: только заглушка «добавить позже» |
| Зависимости | `package.json` | Node ≥22 <23; единственная runtime-зависимость `better-sqlite3 ^12.11.1` (+ `node-gyp` dev). Node D-Bus библиотеки **нет** |

### 1.3. Ledger в деталях (что именно придётся удалять)

- SQLite (`helper/ledger/ledger-database.js`, `ledger-schema.js`): WAL, `synchronous=FULL`,
  `integrity_check`, миграции; таблицы `metadata`, `device_identity`, `operations`,
  `connect_slot`, `tombstones`, `resource_changes`, `confirmation_guard`.
- Operation ledger (`operation-ledger.js`, 547 стр., `ledger-repository.js`): admission
  (accepted + единственный connect slot), CAS `accepted→starting`, durable
  intent/applying/outcome по `resource_changes` (txn A/B/C), состояния
  `accepted/starting/in_progress/completed/failed/unknown`, rollback с ownership-proof.
- HMAC keyring (`hmac-keyring.js`, `canonicalize-operation.js`): fingerprint payload
  (epoch+operationId+ssid+password), ротация версий ключей; хранение пароля не требуется,
  но каноническая байтовая строка пароля живёт в памяти helper.
- deviceEpoch и provisioning: `reset-journal.json`, `identity-manifest.json`,
  `keyring-manifest.json` в `MIROLI_HELPER_STATE_DIR` (0700), сверка epoch между артефактами
  при открытии; `recover()` переводит `starting+applying → unknown`.
- Tombstones/retention: терминальные операции старше 7 дней → tombstone (лимит 1 000 000),
  повторное использование operationId запрещено навсегда после sweep.
- Protected files (`protected-file.js`): проверка owner/mode 0600 для DB, манифестов, keyring.

### 1.4. Результаты spike на Raspberry Pi (факты и границы)

Подтверждено на целевом Pi (NM 1.52.1, Debian 13, Pi 3 BCM43430 2,4 ГГц, регион RU, каналы 1–13 видны):

| Факт | Источник |
|---|---|
| `IN_MEMORY=0x2`, `TO_DISK=0x1`; `VOLATILE` **не существует** (флаги 4–7 → `Unknown flags`) | `REPORT.md` §3.1 |
| `connection.user-data` **не поддерживается** (`unknown property` на 1.52.1) | `REPORT.md` §2 |
| IN_MEMORY-профиль: `Unsaved=true`, keyfile в `/run/NetworkManager/system-connections/` (tmpfs), в `/etc` не пишется; переживает restart helper | `PROFILE_LIFECYCLE_REPORT.md` §2 |
| `Connection.Update2(settings, TO_DISK=0x1)` на **неактивном** IN_MEMORY: тот же UUID и object path, `Unsaved 1→0`, файл переезжает в `/etc` | `PROFILE_LIFECYCLE_REPORT.md` §5 |
| Тройная сверка (id `miroli-setup-<uuid>` + `connection.uuid` + тип `802-11-wireless`) + Delete работают; чужие профили не тронуты | оба отчёта |
| Активный профиль однозначно определяется: `ActiveConnection.Connection/Uuid`, `State=2` (activated), `Ip4Config.AddressData` читается | `REPORT.md` §1–2 |
| Мутации Settings требуют root (polkit: не-root → `PermissionDenied` при `CanModify=true`) | `REPORT.md` §3.3 |
| Профиля Setup AP на устройстве **нет**; `/etc/NetworkManager/system-connections/` пуст | `REPORT.md` §4 |

**НЕ проверено (NOT TESTED)** — это открытые риски, а не факты: активация конкретного
профиля по object path на живом радио; неверный пароль / отсутствие IPv4 / timeout на
реальной активации; `Update2` на **активном** соединении (непрерывность); promotion на
живом соединении; дубликаты SSID при активации; восстановление AP; restart NM;
перезагрузка; сканирование **пока wlan0 в режиме AP**; поведение IN_MEMORY при restart NM.
Ethernet в поздних spike использовался как SSH-канал разработки — в штатном продукте
обязательным условием быть не должен.

## 2. Целевая архитектура

```
Телефон ──Setup AP (NM, shared DHCP)──► web/API (непривилегированный процесс)
                                          │  session, валидация, rate limit, Host/Origin
                                          │  GET /api/v1/status  ← факты NM через helper
                                          │  GET /api/v1/wifi/networks
                                          │  POST /api/v1/wifi/connect ──202 сразу / 409 если занято
                                          └─Unix socket (SO_PEERCRED, UID/GID)─► helper (root)
                                                                                   │ один фоновый tryConnect под in-memory mutex
                                                                                   │ 1. тройной сверкой найти/удалить старый temp
                                                                                   │ 2. AddConnection2(temp, IN_MEMORY=0x2, id=miroli-setup-<uuid попытки>)
                                                                                   │ 3. ActivateConnection(tempPath, wlan0, "/")
                                                                                   │ 4. ждать ActiveConnection State=activated + Ip4Config.AddressData (≤ ~30 с)
                                                                                   │    успех → promotion (см. ниже) → AP off
                                                                                   │    неудача → Delete(temp) → restoreAP (§2.3)
                                                                                   └─D-Bus─► NetworkManager 1.52.1 (профили, пароли, DHCP)
Startup helper: сверка с NM → activated+IPv4 temp = promotion; неактивный temp = Delete → restoreAP при разрешённом setup-триггере.
Сигнал NameOwnerChanged(NM): перезапуск NM → та же сверка без HTTP.
```

### 2.1. Поправки целевой архитектуры по spike (обязательны)

1. Временный профиль — только `IN_MEMORY (0x2)`. `VOLATILE` и `connection.user-data` из
   proposal **удаляются как недоступные** на NM 1.52.1. Идентификация попытки — тройная
   сверка: `connection.id == miroli-setup-<uuid>`, суффикс равен `connection.uuid`,
   `connection.type == 802-11-wireless`; при живой попытке дополнительно точные UUID и SSID.
   Признаки не являются security boundary и не доказывают владение против root/администратора.
2. Promotion: основной путь по заданию — `Connection.Update2(temp, TO_DISK=0x1)` с сохранением
   UUID/object path; удаление отдельного временного профиля после успеха **не требуется и
   запрещено** для того же UUID (это тот же профиль, уже постоянный). Отдельный путь
   «новый TO_DISK-профиль → активировать → activated+IPv4 → Delete(temp)» сохраняется только
   как fallback, если этап 1 не подтвердит `Update2` на **активном** соединении (spike пока
   подтвердил только неактивный профиль). Выбор фиксируется на этапе 1 до кода promotion.
   В обоих путях: никогда не удалять активный temp до подтверждённого постоянного соединения;
   при провале promotion постоянный кандидат удаляется, temp не трогается до restoreAP.
3. Пароль существует только в transient D-Bus-вызове при создании профиля и далее в root-only
   keyfile NM (`/etc` для постоянного, `/run` tmpfs для IN_MEMORY). Сервис свою копию не создаёт.
4. Существующие пользовательские профили (включая `netplan-*`) автоматически не удаляются
   и не изменяются никогда. Service не пишет свои профили в Netplan YAML.

### 2.2. Контракты после миграции

- HTTP: `GET /api/v1/bootstrap`, `POST /api/v1/session` — без изменений.
  `GET /api/v1/status` — производное из фактов NM (`setupMode`/`apActive`,
  `connecting: boolean`, наличие рабочего домашнего профиля); состояние не создаёт.
  `GET /api/v1/wifi/networks` — без изменений. `POST /api/v1/wifi/connect` — **202 Accepted
  сразу после принятия попытки helper в фоне** (не ждёт Wi-Fi); занято → **409**;
  невалидные credentials → 400; helper недоступен → 503. Роуты
  `GET /api/v1/operations/:id` и `POST …/rollback` **удаляются** (их потребители — tracker/web,
  которых больше нет).
- IPC (новый простой envelope, версия повышается, fallback на v2 нет):
  `{version, requestId, operation, payload}`. Операции: `get-status`, `scan-wifi`,
  `begin-connect` (payload `{ssid,password}`; helper сам генерирует UUID попытки;
  ответ — принятие или `busy`). `get-identity`, `operation-status`, `rollback` удаляются.
  `ensure-setup-profile` из wire убирается (см. §5.4: provisioning AP — не привилегия web-процесса),
  если этап 1 не решит иначе. Transport replay-cache requestId (2048) сохраняется как дешёвая
  защита от дублей одного frame, а не как идемпотентность.
- Ошибки как сущности не вводятся: `unknown`/`operation_*` из ledger-протокола удаляются;
  наружу остаются только существующие безопасные коды (`invalid_*`, `wrong_password` может
  не дойти до телефона при разрыве AP — это нормально, результат виден по восстановленной AP).

### 2.3. Setup AP (минимальная реализация, §5 задания)

Штатные средства NM, без собственного DHCP/DNS:

| Параметр | Значение |
|---|---|
| Профиль | постоянный TO_DISK, `connection.id=miroli-setup-ap`, `autoconnect=false`, `interface-name=wlan0` |
| Wireless | `mode=ap`, `band=bg` (только 2,4 ГГц у Pi 3), канал из согласованного набора RU 1/6/11 (выбор — этап 1, не «наугад»: страна фактически RU подтверждена spike) |
| SSID / PSK | уникальные на устройство, генерируются при factory provisioning; PSK хранится **только** в NM-профиле (root 0600), QR/стикер — вне scope сервиса |
| IPv4 | `method=shared`, адрес `192.168.4.1/24` — NM сам поднимает DHCP и DNS-forwarder для клиентов AP |
| IPv6 | `method=ignore` (или `disabled`, если NM примет) — минимум поверхности |
| Security | `wpa-psk` (WPA2) — совместимость с телефонами; WPA3-transition только если этап 1 подтвердит на реальном телефоне |

Жизненный цикл: helper создаёт/находит AP-профиль при provisioning; активирует его только
при разрешённом setup-триггере (первый provisioning / явная команда владельца / восстановление
после собственной неудачной попытки). Сам по факту потери домашней сети AP не стартует.
После успешной настройки AP деактивируется (не удаляется — профиль нужен для повторов).
После restart helper: сверка с NM (§2.1) → висящий неактивированный temp удалить → при
разрешённом триггере и отсутствии рабочего профиля активировать AP и проверить
`State=activated` + IPv4 AP-диапазона; activated+IPv4 temp — сначала promotion, потом всё остальное.
RestoreAP после неудачи: Delete(temp после тройной сверки) → `ActivateConnection(apPath, wlan0)`
→ проверка activated+IPv4 (не сам факт вызова), до 3 повторов с паузой → при провале
нормализованная ошибка в stdout/stderr (systemd journal), сетевые изменения останавливаются,
чужие профили не «чинятся», NM в цикл не перезапускается. Ethernet резервом разработки не является.

## 3. Таблица KEEP / REPLACE / REMOVE / MODIFY / NEW

| Текущий компонент | Текущее назначение | Решение | Целевой компонент |
|---|---|---|---|
| `web/index.html`, `web/styles.css` | Разметка/стили страницы настройки | **KEEP** (текст handoff в index.html уже корректен) | Без изменений |
| `web/app.js` | Bootstrap/session/scan/connect fire-and-forget | **MODIFY** | Убрать вывод `operationId`; добавить обработку 409 («подключение уже выполняется») и подсказку переподключиться к AP при обрыве; polling не добавлять |
| `src/server/api-server.js` | HTTP API, роуты, tracker-вызовы | **MODIFY** | Connect: 202 по принятию helper, 409 при busy; status из NM-фактов; удалить tracker/handler/stateMachine-вызовы, роуты operations/rollback, `operationTrackerOptions` |
| `src/server/listener-binding.js` | Gate listener на AP-адресе | **KEEP** | Без изменений (setupMode на старте выставляет уже helper/AP, см. этап 8) |
| `src/server/request-rate-limiter.js` | Лимиты bootstrap/session/scan/connect/operation/rollback | **MODIFY** | Убрать бакеты `operation`/`rollback` вместе с роутами |
| `src/setup/session-manager.js` | Bootstrap token + cookie-сессия | **KEEP** | Без изменений |
| `src/setup/wifi-credentials.js` | Валидация SSID/пароля | **KEEP** | Используется API и (defence-in-depth) helper-протоколом |
| `src/setup/state-machine.js` | Workflow 7 состояний | **REMOVE** | Производный статус из фактов NM в helper `get-status` |
| `src/setup/operation-tracker.js` | Polling операции в API-процессе | **REMOVE** | Фоновая попытка целиком внутри helper |
| `src/setup/operation-completion-handler.js` | Terminal-переходы CONNECTED/RECOVERY | **REMOVE** | — (helper сам решает успех по activated+IPv4) |
| `src/network/network-manager-adapter.js` | Интерфейс адаптера (6 методов) | **REPLACE** | Узкий внутренний интерфейс helper: `getStatus/scanWifi/tryConnect` (+ AP-операции §5); `getOperationStatus/rollback/ensureSetupProfile` в wire/интерфейсе нет |
| `src/network/mock-network-manager-adapter.js` | Единственная реализация NM; сценарии для тестов | **REMOVE из production** | Только test/dev: `dev:mock` и unit-тесты; production-default больше не mock; в helper — fake-реализация того же интерфейса для тестов без D-Bus (не «mock в production») |
| `src/network/unix-socket-network-manager-adapter.js` + `create-network-manager-adapter.js` | Фабрика + прокси-адаптер | **REPLACE** | Один тонкий клиент helper в API-процессе (`HelperClient` напрямую); фабрика режимов `mock|unix-socket` удаляется из prod-пути |
| `src/helper-client/helper-client.js` | Epoch-fetch + операции | **MODIFY** | Без `get-identity`/epoch; методы `getStatus/scanWifi/tryConnect(busy→409)` |
| `src/helper-client/unix-socket-client.js` | Framing/timeout/no-replay-after-send | **KEEP** (мелкий MODIFY сигнатуры) | Тот же transport, envelope без epoch |
| `helper/protocol/helper-protocol.js` | v1 legacy + v2 wire с epoch | **REPLACE** | Один простой envelope `{version,requestId,operation,payload}`, 3 операции, без epoch/operationId/rollback |
| `helper/protocol/frame-encoder.js`, `frame-decoder.js` | 4-байта length-prefix, лимит 16 KiB | **KEEP** | Без изменений |
| `helper/service/helper-service.js` | Epoch-gate, mock-only gate, делегирование ledger | **REPLACE** | Mutex на одну попытку; `begin-connect` → фоновый tryConnect, сразу accepted/busy; `get-status/scan-wifi` прокси в NM-адаптер |
| `helper/service/mock-helper.js` | Legacy v1 in-process helper | **REMOVE** | Единый wire-формат; тесты переходят на HelperService |
| `helper/service/unix-socket-server.js` + native addon | SO_PEERCRED, 0660/0750, stale cleanup | **KEEP** | Реальная граница безопасности; без изменений |
| `helper/service/helper-entry.js` | Открывает ledger + socket server, всегда Mock | **REPLACE** | Без `MIROLI_HELPER_STATE_DIR`/provisioning-флага ledger; выбирает D-Bus или fake по явному env (production systemd — только D-Bus); startup-сверка с NM до listen |
| **SQLite + миграции** (`ledger-database.js`, `ledger-schema.js`, `better-sqlite3`) | Durable БД операций, WAL, integrity_check | **REMOVE** | NM keyfiles (`/etc` TO_DISK, `/run` IN_MEMORY) — единственное хранилище профилей/паролей |
| **Operation ledger** (`operation-ledger.js`, `ledger-repository.js`) | Admission, connect slot, lifecycle | **REMOVE** | In-memory mutex в helper (одна попытка, вторая → 409) |
| **Operation state machine** (ledger states) | accepted/starting/in_progress/completed/failed/unknown | **REMOVE** | Внутреннее ожидание D-Bus в tryConnect; сущности `unknown` нет нигде |
| **Durable intent/applying/outcome** (`resource_changes`) | «Не повторять D-Bus вслепую после crash» | **REMOVE** | После restart состояние перечитывается из NM; попытка после crash = новый ввод пароля |
| **HMAC keyring + fingerprints** (`hmac-keyring.js`, `canonicalize-operation.js`) | Сравнение payload при повторе operationId | **REMOVE** | Пароль только в transient D-Bus-вызове и keyfile NM |
| **deviceEpoch + manifests + reset journal** | Область уникальности, anti-replay после Factory Reset | **REMOVE** | Factory Reset — отдельная будущая задача поверх NM-фактов, без epoch-инфраструктуры |
| **Tombstones + retention** (7 дн / 1e6) | Запрет повторного operationId | **REMOVE** | operationId как durable сущность исчезает вместе с ledger |
| `helper/ledger/protected-file.js` | Mode 0600 для секретных файлов helper | **REMOVE как механизм** | Секретных файлов у сервиса нет; остаётся `umask 077` + одна проверка режима каталога сокета при старте (уже есть в unix-socket-server) |
| `helper/ledger/ledger-errors.js` | Ошибки ledger/identity | **REMOVE** | Ошибки маппит NM-адаптер в существующие безопасные коды |
| **Реальный NM D-Bus адаптер** | Отсутствует | **NEW** | `helper/network/` (имя — этап 1): Settings/AddConnection2, ActivateConnection по path, ActiveConnection/IP4Config, scan, тройная сверка, promotion, AP; root только helper |
| **Setup AP provisioning** | Отсутствует (профиля на Pi нет) | **NEW** | Создание постоянного AP-профиля по §2.3 при factory provisioning; параметры — не из web-запроса |
| **AP recovery / startup reconciliation** | Отсутствует | **NEW** | `restoreAP()` в helper (§2.3), startup-сверка, подписка на `NameOwnerChanged` NM |
| **IPC Web↔helper** | v2 с epoch + 7 операций | **REPLACE** | §2.2: 3 операции, requestId сохранён, без epoch |
| **systemd units** | Только `systemd/README.md` | **NEW** | Units helper (root, после NM/dbus, `Restart=on-failure`) и web/API; каталог сокета, пользователи, env — этап 8 |
| `src/server/main.js` | Skeleton без listener | **MODIFY** | Production entrypoint: unix-socket клиент, listener только при AP/setupMode от helper |
| `src/server/mock-main.js` | Dev loopback mock UI | **KEEP (dev only)** | Не устанавливается systemd; маркируется как dev/test вход |
| `STAGE2_SPEC.md`, `STAGE2_2_3_1_OPERATION_CONTRACTS.md`, `STAGE2_2_3_ARCHITECTURE.md` | Контракты ledger/epoch | **REPLACE (документы, этап 7)** | Короткий контракт упрощённой архитектуры; ledger-требования изымаются |

### Зависимости перед удалением (REMOVE-gates)

| Удаляемое | Сначала устранить зависимости |
|---|---|
| SQLite/ledger целиком | `helper-entry` не вызывает `openOperationLedger`; `helper-service` не обращается к `ledger.*` ни в одной ветке; протокол не требует epoch (клиент+сервер синхронно); тесты не фикстурют ledger |
| HMAC/keyring, epoch, tombstones, manifests | `HelperClient` перестаёт делать `get-identity`; API перестаёт генерировать/пробрасывать operationId; `parseHelperRequest`/ответы без `deviceEpoch` |
| Operation state machine (ledger) | tryConnect внутри helper заменяет lifecycle; `connect_slot` заменён in-memory mutex |
| Tracker + completion handler + workflow state machine | `api-server` не создаёт их; `GET /status` читает helper; `main.js`/`mock-main.js` не требуют `stateMachine` |
| Mock из production | `main.js` default = unix-socket→helper(D-Bus); systemd env без mock; `createNetworkManagerAdapter` больше не вызывается prod-кодом |
| Legacy v1 (`MockHelper`, `parseHelperFrame`) | Все тесты переведены на HelperService/новый envelope; `test/unit/helper-protocol.test.js` переписан |

## 4. Последовательность этапов миграции

Каждый этап завершается зелёными тестами затронутого контура; этапы 2–4 реализуются за
явным env-флагом выключенными по умолчанию, чтобы не ломать текущий mock-путь до этапа 6.

### Этап 1 — Закрытие spike и фиксация решений (без production-кода)

1. **Цель:** превратить NOT TESTED в факты и зафиксировать решения, блокирующие код.
2. **Файлы:** только `spike/networkmanager-wifi/*` (отчёт-scripts), этот план.
3. **Удалить:** ничего.
4. **Реализовать (supervised-окно на Pi, по Ethernet или физическому доступу):** активация temp
   по object path с верным/неверным паролем; activated без IPv4 и timeout; `Update2` на
   **активном** IN_MEMORY (непрерывность) vs fallback «новый TO_DISK → activated+IPv4 →
   Delete(temp)»; AP-профиль по §2.3 с телефоном (DHCP, `http://192.168.4.1`, scan-enumeration
   домашних сетей **пока AP активна**); restart NM (`NameOwnerChanged`); restart helper
   посреди попытки. Выбор Node D-Bus клиента (чистый JS `dbus-next` vs иной; критерий —
   типы вариантов a{sa{sv}}, отсутствие нативного билда в проде, поддержка сигналов;
   Python-sidecar из spike в production **не** заносится без отдельного решения).
5. **Тесты:** ручные сценарии spike со скриптами-гейтами (как существующие `nm_spike.py`).
6. **Готово:** обновлённый spike-отчёт; зафиксированы promotion-путь, D-Bus клиент,
   AP-канал/параметры, timeout tryConnect (~30 с), поведение scan-в-AP.
7. **Предусловия:** нет. Это первый этап (§9).

### Этап 2 — D-Bus адаптер NM в helper (read-only контур)

1. **Цель:** helper умеет читать NM как root, без мутаций радио.
2. **Файлы:** NEW `helper/network/nm-dbus-client.js`, `helper/network/network-manager-dbus-adapter.js`
   (имена по решению этапа 1); MODIFY `helper/service/helper-entry.js` (выбор адаптера по env,
   по умолчанию прежний mock до этапа 6).
3. **Удалить:** ничего.
4. **Реализовать:** `ListConnections/GetSettings/GetConnectionByUuid`, устройства (`wlan0`),
   `ActiveConnections` (+`State`, `Ip4Config.AddressData`), `scanWifi` (RequestScan/кэш NM →
 `{ssid,signal,security}` в существующей форме), нормализация ошибок в безопасные коды;
   интерфейс адаптера с инъекцией транспорта для тестов без D-Bus.
5. **Тесты:** unit на fake-транспорте (парсинг ответов NM, маппинг signal/security, ошибки);
   на Pi — read-only smoke (status/scan) тем же helper.
6. **Готово:** `get-status`/`scan-wifi` через D-Bus дают те же формы ответов, что mock;
   fake-тесты зелёны на Windows CI; на Pi — только чтение.
7. **Предусловия:** этап 1.

### Этап 3 — tryConnect в helper (фон, mutex, promotion)

1. **Цель:** один последовательный сценарий попытки внутри helper (§2, §2.1).
2. **Файлы:** NEW `helper/network/try-connect.js` (или метод адаптера); MODIFY
   `helper/service/helper-service.js`, `helper/service/helper-entry.js`.
3. **Удалить:** ничего (старый `begin-connect`→ledger ещё достижим до этапа 5; новый путь — за флагом).
4. **Реализовать:** in-memory mutex (занято → ошибка busy, которую этап-6 API превратит в 409);
   очистка старого temp тройной сверкой; `AddConnection2(IN_MEMORY=0x2, id=miroli-setup-<uuid>,
   uuid=<uuid>, autoconnect=false, interface-name=wlan0, ssid ay, wpa-psk+psk, ipv4/ipv6 auto)`;
   `ActivateConnection(path, devicePath, "/")`; ожидание `activated` + непустой
   `Ip4Config.AddressData` с общим timeout; ветка успеха — promotion по решению этапа 1
   (Update2 активного temp ИЛИ новый TO_DISK→активировать→проверить→Delete(temp));
   ветка неудачи (failed/неверный пароль/нет IPv4/timeout) — Delete(temp после сверки) →
   `restoreAP` (этап 4; до него — только Delete и лог в journal). Пароль в ответах/логах запрещён.
5. **Тесты:** unit на fake-D-Bus: успех (включая порядок «сначала постоянный activated+IPv4,
   потом удаление temp» в fallback-пути), wrong-password, ipv4-missing, timeout,
   второй параллельный connect → busy, teardown не трогает чужие профили с похожим id
   (негативная тройная сверка), promotion-failed чистит кандидата, но не temp.
6. **Готово:** сценарий детерминированно проходит fake-тесты; на Pi в supervised-окне —
   верный/неверный пароль с тестовой сетью.
7. **Предусловия:** этапы 1–2.

### Этап 4 — Setup AP: provisioning-профиль, restoreAP, startup-сверка

1. **Цель:** AP поднимается штатным NM и проверенно восстанавливается без HTTP.
2. **Файлы:** NEW `helper/network/setup-ap.js`; MODIFY `helper-entry.js` (startup-сверка до
   listen; подписка на сигналы NM), `helper-service.js` (`get-status` отдаёт apActive/connecting).
3. **Удалить:** ничего.
4. **Реализовать:** `ensureSetupApProfile()` по §2.3 (идемпотентно: найти по
   `id=miroli-setup-ap`+uuid сохранённому в профиле; параметры не принимать из wire);
   `restoreAP()` (Delete(temp) → Activate(AP) → ждать activated+IPv4 AP-диапазона, ≤3 повтора);
   startup: list+active сверка → activated+IPv4 temp ⇒ promotion; иначе Delete(temp) →
   restoreAP **только если setup-триггер разрешён** (см. §9, вопрос 5); `NameOwnerChanged`
   для `org.freedesktop.NetworkManager` → повторная сверка.
5. **Тесты:** fake-D-Bus: startup с висящим temp (удаляется), с чужим похожим профилем
   (не трогается), с activated temp (promotion), restoreAP считается восстановленной только
   по activated+IPv4, провал restoreAP → 3 попытки и стоп без «чинки» чужих профилей.
6. **Готово:** на Pi с телефоном: AP раздаёт адрес, `http://192.168.4.1` открывается,
   после неверного пароля AP вернулась и проверена; Ethernet не участвует.
7. **Предусловия:** этапы 1–3 (provisioning-параметры — этап 1).

### Этап 5 — Упрощение IPC-протокола (helper + client атомарно)

1. **Цель:** убрать epoch/operation-идемпотентность из wire синхронно на обеих сторонах.
2. **Файлы:** REPLACE `helper/protocol/helper-protocol.js`; MODIFY `helper-service.js`,
   `src/helper-client/helper-client.js`, `src/helper-client/unix-socket-client.js`,
   `src/network/unix-socket-network-manager-adapter.js` (или удалить его — этап 6).
3. **Удалить:** операции `get-identity`, `operation-status`, `rollback`; поля `deviceEpoch`,
   `operationId` в `begin-connect`; legacy v1 (`parseHelperFrame/serializeHelperMessage/
   serializeHelperResponse`) вместе с `helper/service/mock-helper.js`; коды ошибок
   `idempotency_conflict/operation_unknown/invalid_device_epoch/device_epoch_mismatch/
   identity_unavailable/ledger_unavailable/reset_*` из SAFE_ERRORS.
4. **Реализовать:** envelope `{version,requestId,operation,payload}`; `begin-connect`
   возвращает принятие (`{accepted:true}`) или ошибку `busy`; replay-cache requestId оставить.
5. **Тесты:** переписать `test/unit/helper-protocol.test.js`,
   `test/unit/unix-socket-protocol.test.js` (без ledger-фикстур; parallel duplicate requestId →
   один side-effect); `test/integration-helper/*.test.js` — helper без `MIROLI_HELPER_STATE_DIR`.
6. **Готово:** сокетная пара проходит без единого упоминания epoch/ledger; старые frame-форматы отклоняются.
7. **Предусловия:** этап 3 (helper умеет новый сценарий), этап 2.

### Этап 6 — API и Web без operation-треккинга

1. **Цель:** HTTP не зависит от длительности переключения Wi-Fi; состояние — из NM-фактов.
2. **Файлы:** MODIFY `src/server/api-server.js`, `src/server/request-rate-limiter.js`,
   `src/server/main.js`, `src/server/mock-main.js`, `web/app.js`; DELETE
   `src/setup/operation-tracker.js`, `src/setup/operation-completion-handler.js`,
   `src/setup/state-machine.js`, роуты operations/rollback.
3. **Удалить:** tracker/handler/stateMachine и их тесты; `allowMockConnectForTests`/
   `allowMockRollbackForTests` semantics переписать под новый helper-контракт (mock только в тестах).
4. **Реализовать:** connect → валидация → `tryConnect` в helper → 202 сразу
   (`{accepted:true}`, без operationId) или 409 при busy; status →
   `adapter.getStatus()` helper (факты: `apActive`, `connecting`, рабочий профиль);
   web: сообщение «попытка выполняется, страница может отключиться; при неудаче
   переподключитесь к точке настройки», обработка 409.
5. **Тесты:** переписать `test/integration-mock/api-server.test.js` (202 немедленно,
   второй connect → 409, status из fake-helper); удалить
   `test/unit/operation-completion-handler.test.js`, `test/unit/state-machine.test.js`;
   `test/unit/session-manager.test.js`, `wifi-credentials.test.js`, `listener-binding.test.js` — без изменений.
6. **Готово:** ни один prod-файл не импортирует tracker/handler/stateMachine; web не опрашивает операции.
7. **Предусловия:** этап 5.

### Этап 7 — Удаление ledger/SQLite и остатков mock-пути

1. **Цель:** физически убрать durable-подсистему и зависимости.
2. **Файлы:** DELETE `helper/ledger/` (все 8 файлов), `helper/service/mock-helper.js` (если не
   удалён на этапе 5), `test/unit/operation-ledger.test.js`;
   MODIFY `package.json`/`package-lock.json` (убрать `better-sqlite3`),
   `helper/service/helper-entry.js` (нет stateDir), `src/network/create-network-manager-adapter.js`
   и DEFAULT mode в `main.js` (prod = unix-socket), документы `STAGE2_*`.
3. **Удалить:** также env `MIROLI_HELPER_STATE_DIR`, `MIROLI_INITIAL_PROVISIONING` из
   helper-entry и всех тестов/скриптов (`grep`-контроль по репозиторию).
4. **Реализовать:** production-default D-Bus за флагом становится единственным prod-путём;
   fake/mock остаётся только test/dev-инструментом и не подключается systemd-профилем.
5. **Тесты:** `npm test` целиком; `grep` подтверждает отсутствие `better-sqlite3`,
   `openOperationLedger`, `deviceEpoch`, `operationId` в prod-коде (кроме spike/исторических доков).
6. **Готово:** репозиторий собирается без native sqlite; helper стартует без state dir.
7. **Предусловия:** этапы 5–6 (иначе удаления ломают живой путь).

### Этап 8 — systemd и установка на устройство

1. **Цель:** helper и API стартуют сами, в правильном порядке, от правильных пользователей.
2. **Файлы:** NEW `systemd/miroli-helper.service`, `systemd/miroli-setup.service`
   (имена/пути — по месту установки Node-сервиса, этап решает); MODIFY `src/server/main.js`
   (setupMode/listener по факту AP от helper), `systemd/README.md`.
3. **Удалить:** ничего.
4. **Реализовать:** helper: `User=root`, `After=NetworkManager.service dbus.service`,
   `Restart=on-failure`, `UMask=0077`, каталог сокета 0750 (`root:miroli-setup` или принятая
   группа), `MIROLI_HELPER_ALLOWED_UIDS/GIDS` = uid/gid API-пользователя, socket 0660;
   API: отдельный непривилегированный пользователь, `After=` helper, listener только
   `192.168.4.1:80` (или согласованный порт), hardening без лишнего (`NoNewPrivileges`,
   `ProtectSystem` — не должен ломать чтение `web/` и сокета; согласуется на установке).
   Порядок: NM/dbus → helper (startup-сверка, при триггере — AP) → API слушает AP-адрес.
   Никакого fallback на mock и никакого требования Ethernet.
5. **Тесты:** `systemd-analyze verify`, пробный install на тестовом Pi только в согласованном
   окне; ручной чек-лист §7 (перезагрузка, restart helper, restart NM, неверный пароль,
   нет IPv4, повторная попытка с телефона).
6. **Готово:** после reboot без Ethernet устройство либо в обычной работе (есть рабочий
   профиль), либо — при разрешённом триггере — в Setup AP с доступной страницей.
7. **Предусловия:** этапы 1–7.

## 5. Зависимости между этапами

```
1 (spike-решения) ─► 2 (D-Bus read) ─► 3 (tryConnect) ─► 4 (AP/restore/startup)
                                              │                │
                                              └───────┬────────┘
                                                      ▼
2,3 ─► 5 (IPC v3 без epoch) ─► 6 (API/Web) ─► 7 (удаление ledger/SQLite) ─► 8 (systemd/Pi)
```

| Этап | Блокирует | Блокируется |
|---|---|---|
| 1 | 2 (клиент/сигнатуры), 3 (promotion), 4 (AP-параметры) | — |
| 2 | 3, 5 | 1 |
| 3 | 4, 5, 6 | 1, 2 |
| 4 | 8 (startup-поведение в units) | 1, 3 |
| 5 | 6, 7 | 2, 3 |
| 6 | 7 | 5 |
| 7 | 8 | 5, 6 |
| 8 | прод-эксплуатация | 1–7 |

## 6. Тестовая стратегия

Существующие тесты и их судьба (изменять тесты в рамках **этой** задачи нельзя; ниже — план на этапы реализации):

| Тестовый файл | Судьба |
|---|---|
| `test/unit/session-manager.test.js`, `wifi-credentials.test.js`, `listener-binding.test.js` | KEEP без изменений |
| `test/unit/helper-protocol.test.js` | REWRITE под простой envelope (этап 5) |
| `test/unit/unix-socket-protocol.test.js` | REWRITE: убрать ledger-фикстуры, оставить replay-cache и parallel-duplicate проверки |
| `test/unit/operation-ledger.test.js` (344 стр.) | DELETE (этап 7) |
| `test/unit/state-machine.test.js`, `operation-completion-handler.test.js` | DELETE (этап 6, вместе с классами) |
| `test/integration-mock/api-server.test.js` | REWRITE: 202-немедленно, 409 при busy, status-из-fake-helper, отсутствие operation polling |
| `test/integration-mock/network-manager.test.js` | MODIFY под суженный интерфейс (без getOperationStatus/rollback) |
| `test/integration-helper/unix-socket.test.js`, `unix-socket-security.test.js`, `peer-credentials.test.js` | KEEP по смыслу; MODIFY: без `MIROLI_HELPER_STATE_DIR`/ledger provisioning |

Новые проверки (этапы 2–4, fake-D-Bus транспорт, без радио): тройная сверка позитивная и
негативная (похожий пользовательский профиль не удаляется); успех оставляет
пользовательские профили нетронутыми; wrong-password/ipv4-missing/timeout → Delete(temp) →
restoreAP, восстановленность только по activated+IPv4; параллельный connect → busy/409;
startup-сверка трёх видов (temp неактивен / activated+IPv4 / чужой профиль);
promotion-порядок при fallback-пути; пароль отсутствует в ответах и логах (существующий
`assertResponseHasNoSecretFields` сохранить).

Уровни прогона: `npm run test:unit` (Windows CI), `node --test test/integration-helper`
(Linux CI с нативным addon), supervised radio-чеклист на Pi (этап 8) — автоматизировать
радио нельзя и не нужно.

## 7. Риски и способы их снижения

| Риск | Снижение |
|---|---|
| `Update2` на активном соединении ведёт себя иначе, чем на неактивном (подтверждён только неактивный) | Этап 1 проверяет на живом радио; fallback — новый TO_DISK-профиль с проверкой activated+IPv4 до Delete(temp) (§2.1) |
| Активация temp на единственном радио рвёт AP до результата | Заложено: неудача → Delete(temp) → проверенный restoreAP (≤3 повтора), далее journal + стоп; страница заранее предупреждает об отключении |
| Scan домашних сетей, пока `wlan0` в режиме AP, возвращает пусто/устаревшие данные (не проверено: spike сканировал в managed) | Этап 1 измеряет именно в AP; если NM отдаёт кэш — зафиксировать приемлемость/обновление (RequestScan) до кода UI |
| Crash helper между созданием temp и promotion оставляет IN_MEMORY с PSK в `/run` | Startup-сверка: activated+IPv4 ⇒ promotion; иначе Delete по тройной сверке. `/run` — tmpfs, на SD не пишется |
| Двойной submit / повторный запрос во время попытки | In-memory mutex: одна попытка, вторая → 409 до её завершения; после завершения/restart — новая попытка новым вводом пароля |
| Нет Node D-Bus клиента в проекте; нативная сборка или экзотика вариантов `a{sa{sv}}` | Решение и spike на этапе 1 (предпочтительно чистый JS); fake-транспорт изолирует unit-тесты от выбора либы |
| AP: неверный канал/страна regulatory (Pi 3 только 2,4 ГГц; мир = DE в `iw reg get`, кернел RU) | Фиксированный согласованный канал 1/6/11 проверяется с телефоном на этапе 1; канал не выводится из web-запроса |
| Netplan при `netplan apply` может пересоздать `netplan-*` профили и обойти новый домашний | Автоперехват не делается (продуктовое решение вне scope); проверять на этапе 8: новый профиль — обычный NM TO_DISK с `autoconnect=true`, старый не удаляется; порядок автоподключения — отдельный вопрос (§9) |
| Прежняя netplan-конфигурация — источник текущего профиля; сервис не должен писать в YAML | Свои профили только через NM D-Bus Settings; netplan не трогается |
| Потеря durable-идемпотентности между restart | Осознанно принято proposal: после crash пользователь вводит пароль заново; история операций продукту не нужна |
| Helper как root — широкая поверхность | Узкий протокол (3 операции), SO_PEERCRED+UID/GID как сейчас, валидация в helper повторно, без shell/nmcli, без приёма AP-параметров из wire |

## 8. Критерии завершения всей миграции

1. Сценарий с телефона на Pi 3 проходит полностью без Ethernet: Setup AP → страница →
   выбор сети → пароль → AP гаснет, устройство в домашней сети после reboot;
   неверный пароль и отсутствие IPv4 → temp удалён, AP восстановлена и проверена по
   activated+IPv4, повторная попытка успешна.
2. Restart helper и restart NM в середине/после попытки не оставляют висячих temp-профилей
   (тройная сверка) и не трогают пользовательские профили; activated temp после restart
   helper доведён promotion до постоянного.
3. `grep` по production-коду: нет `better-sqlite3`, `OperationLedger`, `deviceEpoch`,
   `operationId` как durable сущности, `get-identity`, tracker/handler/stateMachine;
   нет mock-адаптера в systemd-профиле и в default-пути `main.js`.
4. `npm test` (unit) и Linux integration-helper тесты зелёны; systemd units проходят
   `systemd-analyze verify` и установлены только согласованным окном.
5. Документы `STAGE2_*` заменены коротким контрактом упрощённой архитектуры; `README.md`
   не описывает ledger/epoch как действующую систему.

## 9. Ответы на вопросы

**Можно ли сохранить существующий Web-интерфейс практически без изменений?**
Да. `index.html`/`styles.css` — без изменений; `app.js` — точечные правки (этап 6):
убрать operationId из сообщения, добавить ветку 409 и текст про переподключение к AP
при неудаче. Bootstrap/session/scan/password-toggle уже соответствуют целевой схеме —
polling в web никогда не было.

**Какие компоненты можно удалить целиком?**
`helper/ledger/` целиком (SQLite, ledger, keyring, epoch/manifests, tombstones,
protected-file как механизм), `better-sqlite3`, `operation-tracker.js`,
`operation-completion-handler.js`, `state-machine.js`, legacy v1-протокол и
`mock-helper.js`, операции `get-identity`/`operation-status`/`rollback` из wire,
роуты `/operations/*`, бакеты rate-limit `operation`/`rollback`, `MockNetworkManagerAdapter`
из production-пути (остаётся только dev/test-инструментом).

**Какой минимальный набор новых компонентов необходим?**
Один D-Bus адаптер NM внутри helper (чтение профилей/активных подключений/scan +
мутации tryConnect/promotion/AP) с инъектируемым транспортом, один сценарий
`tryConnect` под in-memory mutex, одна процедура `restoreAP` со startup-сверкой и
подпиской на `NameOwnerChanged` NM, systemd units helper+API. Новых хранилищ, журналов
и фреймворков не создаётся.

**Какой этап является первым и почему?**
Этап 1 (spike-закрытие и решения, без production-кода — только supervised-окно на Pi и
документы spike). Причина: ключевые опоры целевой схемы — активация по object path,
promotion активного профиля, scan-в-режиме-AP, восстановление AP — в spike помечены
NOT TESTED, а выбор Node D-Bus клиента и AP-параметров блокирует любой код этапов 2–4.
Это самый дешёвый способ не построить production-код на непроверенных допущениях 1.52.1.

**Какие решения ещё требуют согласования?**
1. Promotion: `Update2` активного профиля против fallback «новый TO_DISK + Delete(temp)» —
   по результату этапа 1 (в плане основной путь — Update2, fallback обязателен при неподтверждении).
2. Node D-Bus библиотека (чистый JS vs альтернатива) и имя/место модуля адаптера.
3. AP-параметры: SSID-суффикс и генерация PSK при factory provisioning, канал (1/6/11),
   WPA2-only против WPA3-transition.
4. Setup-триггер после перезагрузки без рабочего профиля: существующий provisioning-механизм
   продукта не реализован — helper сам критерий не определяет; до его появления startup-AP
   ограничивается восстановлением после собственной попытки и явной командой владельца.
5. `ensure-setup-profile` в wire: план убирает (provisioning AP не должен принимать
   параметры из web-процесса); если нужен операторский путь — отдельное решение.
6. Автоподключение после успеха при живом `netplan-*` autoconnect-профиле: правило выбора
   NM при старте (риск §7) — продуктовое решение вне scope кода миграции.
7. Порт/путь установки API под systemd (80 на AP-адресе — текущее допущение) и системные
   пользователи/группы для сокета.
