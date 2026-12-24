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
                                                                                   │    успех → отдельный TO_DISK-профиль → активировать → activated+IPv4 у постоянного → Delete(temp) → AP off (§2.1 п.2)
                                                                                   │    неудача → Delete(temp) → restoreAP (§2.3)
                                                                                   └─D-Bus─► NetworkManager 1.52.1 (профили, пароли, DHCP)
Startup helper: сверка с NM → activated+IPv4 temp = тот же 7-шаговый promotion (§2.1 п.2); неактивный temp = Delete → restoreAP при разрешённом setup-триггере.
Сигнал NameOwnerChanged(NM): перезапуск NM → сверка по §2.4 (IN_MEMORY обычно уже исчез; сведения о попытке не восстанавливаются).
```

### 2.1. Поправки целевой архитектуры по spike (обязательны)

1. Временный профиль — только `IN_MEMORY (0x2)`. `VOLATILE` и `connection.user-data` из
   proposal **удаляются как недоступные** на NM 1.52.1. Идентификация попытки — тройная
   сверка: `connection.id == miroli-setup-<uuid>`, суффикс равен `connection.uuid`,
   `connection.type == 802-11-wireless`; при живой попытке дополнительно точные UUID и SSID.
   Признаки не являются security boundary и не доказывают владение против root/администратора.
2. Promotion — **утверждённый 7-шаговый контракт** (основной и единственный production-путь):
   (1) создать временный IN_MEMORY-профиль; (2) активировать его по конкретному object path;
   (3) дождаться `Activated + IPv4`; (4) создать **отдельный** постоянный TO_DISK-профиль с теми
   же настройками; (5) активировать постоянный профиль по его object path; (6) дождаться
   `Activated + IPv4` именно у постоянного профиля (сверка по `ActiveConnection.Uuid/Connection`);
   (7) только после этого удалить временный профиль. Никогда не удалять активный temp до
   подтверждённого постоянного соединения. При неудаче создания или активации постоянного
   профиля: удалить постоянного кандидата, если он был создан; **не удалять временный профиль
   до запуска AP recovery** (его первым шагом recovery удалит temp после тройной сверки);
   восстановить Setup AP и проверить `Activated + IPv4` (§2.3).
   `Connection.Update2()` основным способом promotion **не является**: spike подтвердил его только
   на неактивном профиле (тот же UUID/path, `Unsaved 1→0`); как экспериментальный вариант Update2
   допустим лишь отдельным исследованием и не меняет контракт без отдельного согласования.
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
  `ensure-setup-profile` из wire убирается (provisioning AP — не привилегия web-процесса, §2.3);
  операторский путь создания AP-профиля — предмет решения §9 п.2. Transport replay-cache (2048) — дешёвая
  защита от дублей одного frame, а не идемпотентность.
- Ошибки как сущности не вводятся: `unknown`/`operation_*` из ledger-протокола удаляются;
  наружу остаются только существующие безопасные коды (`invalid_*`, `wrong_password` может
  не дойти до телефона при разрыве AP — это нормально, результат виден по восстановленной AP).

### 2.3. Setup AP (минимальная реализация, §5 задания)

Штатные средства NM, без собственного DHCP/DNS:

| Параметр | Значение |
|---|---|
| Профиль | постоянный TO_DISK, `connection.id=miroli-setup-ap`, `autoconnect=false`, `interface-name=wlan0` |
| Wireless | `mode=ap`, `band=bg` (только 2,4 ГГц у Pi 3), канал из согласованного набора RU 1/6/11 (выбор — гейт 1B, не «наугад»: страна фактически RU подтверждена spike) |
| SSID / PSK | уникальные на устройство, генерируются при factory provisioning; PSK хранится **только** в NM-профиле (root 0600), QR/стикер — вне scope сервиса |
| IPv4 | `method=shared`, адрес `192.168.4.1/24` — NM сам поднимает DHCP и DNS-forwarder для клиентов AP |
| IPv6 | `method=ignore` (или `disabled`, если NM примет) — минимум поверхности |
| Security | `wpa-psk` (WPA2) — совместимость с телефонами; WPA3-transition только если гейт 1B подтвердит на реальном телефоне |

Профиль AP **должен существовать до начала первой попытки настройки**: без него ни включение,
ни восстановление AP невозможны. Factory provisioning в продукте **не реализован** и требует
отдельного проектного решения (§9); считать его существующим нельзя.

**Ожидаемый UUID AP-профиля (якорь идентичности).** `findSetupApProfile()` не имеет права
«проверять» профиль сравнением его `connection.uuid` с тем же значением из самого профиля —
это тавтология: подставной/пользовательский профиль с тем же `id=miroli-setup-ap` пройдёт всегда.
Ожидаемый UUID обязан поступать извне профиля, из источника, который helper только читает
и никогда не перезаписывает при несовпадении. Источник фиксируется до реализации этапа 4
(решение §9 п.2), допустимы ровно два варианта: (а) provisioning при создании **явно задаёт**
`connection.uuid`, сверяет его readback-чтением `GetSettings` и записывает тот же UUID в
root-only файл provisioning-записи (предлагается `/etc/miroli/setup-ap-uuid`, `root:root 0600`,
одна строка; это не БД и не журнал — один неизменный артефакт установки); (б) UUID детерминированно
вычисляется обеими сторонами как UUIDv5(константный namespace в коде; стабильный серийник
устройства, напр. `/proc/device-tree/serial-number`) — тогда файл не нужен, но зависимость от
доступности/стабильности серийника обязана быть проверена на гейте 1B. Предпочтителен вариант (а)
как независимый от оборудования. В обоих вариантах несовпадение или отсутствие якоря ⇒ AP-профиль
недоверенный: настройка недоступна, ошибка в journal, автоматического «ремонта»/пересоздания и
перезаписи якоря helper не делает — требуется повторный provisioning. Как и тройная сверка temp,
якорь защищает от случайного совпадения и чужих профилей, а не является security boundary против root.

**Чтение якоря (вариант (а); fail-closed).** Helper при каждом поиске AP-профиля читает файл заново
и проверяет всё до сравнения с профилем: путь — обычный файл, не symlink (открытие через
`O_NOFOLLOW` + `fstat` открытого fd либо эквивалентная проверка без TOCTOU-окна), владелец `root`,
режим ровно `0600` (никаких group/other битов), размер ограничен (36 символов UUID + завершающий
`\n`), содержимое после одной завершающей строки — строго канонический UUID
(`8-4-4-4-12` hex; регистр нормализуется в нижний; лишние строки/токены/пробелы внутри — ошибка).
Отсутствие файла, ошибка чтения, каталог вместо файла, неверные владелец/права или невалидный
формат трактуются одинаково: AP-профиль недоверенный, настройка недоступна, нормализованная
причина пишется только в journal helper (в wire/ответы не отдаётся), файл helper не создаёт и не
перезаписывает, fallback на UUID из самого профиля запрещён. Для варианта (б) файла нет, но
вычисленный UUID проходит ту же каноническую валидацию, а недоступный/нестабильный серийник
означает тот же fail-closed исход.

Жизненный цикл AP — четыре разных сценария (инициатор ≠ исполнитель во всех):

| Сценарий | Кто инициирует | Кто выполняет | Действие |
|---|---|---|---|
| 1. Первичное создание AP-профиля | Будущий provisioning-механизм продукта (factory/оператор; **пока отсутствует**) | Привилегированная provisioning-процедура через NM D-Bus (не web/API и не пользовательская страница) | Создать постоянный TO_DISK AP-профиль по таблице выше, явно задать его `connection.uuid` и зафиксировать ожидаемый UUID якорем (§2.3); PSK — только в профиле NM. До завершения этого шага первая настройка не начинается |
| 2. Включение AP при необходимости настройки | Provisioning-решение/явная команда владельца (механизм триггера — §9) | Root helper | Проверить, что AP-профиль существует; `ActivateConnection(apPath, wlan0)` → проверить `Activated + IPv4` AP-диапазона. Сам по факту потери домашней сети AP не стартует |
| 3. Восстановление после неудачной попытки | Условие внутри той же попытки в helper (failed/неверный пароль/нет IPv4/timeout/promotion-failed) — без HTTP и без пользователя | Root helper (сам) | Delete(temp после тройной сверки; при провале promotion — см. §2.1 п.2) → `ActivateConnection(apPath, wlan0)` → проверка activated+IPv4 (не сам факт вызова), до 3 повторов с паузой → при провале нормализованная ошибка в stdout/stderr (systemd journal), сетевые изменения останавливаются, чужие профили не «чинятся», NM в цикл не перезапускается |
| 4. Повторная настройка уже подключённого устройства | Явное действие владельца (канал команды — будущее продуктовое решение, §9) | Root helper | AP-профиль уже существует (заново не создаётся); переключить единственное радио: активировать AP по её object path, проверить activated+IPv4, открыть Web UI. Домашний профиль не удаляется и не изменяется |

После успешной настройки AP деактивируется (не удаляется — профиль нужен для повторов и сценария 4).
После restart helper: сверка с NM (§2.1) → висящий неактивированный temp удалить → при
разрешённом триггере сценария 2 и отсутствии рабочего профиля активировать AP и проверить
`State=activated` + IPv4 AP-диапазона; activated+IPv4 temp — сначала 7-шаговый promotion (§2.1 п.2),
потом всё остальное. Ethernet резервом разработки не является.

### 2.4. Поведение helper после перезапуска NetworkManager

Restart NM уничтожает IN_MEMORY-профиль попытки (и его runtime-keyfile в `/run`): попытка как
сущность исчезает, а helper **не может и не должен восстанавливать сведения о ней из NM** —
истории попыток у NM нет, и никакое собственное долговременное хранилище (SQLite/журнал) не
вводится. Поэтому после повторного появления владельца имени на D-Bus (`NameOwnerChanged`)
helper принимает решение **только по текущим фактам**, перечитав NM:

1. Перечислить профили и активные подключения; определить тройной сверкой, не остался ли
   где-либо подтверждённый temp (при исчезнувшем IN_MEMORY его обычно нет — и это нормально).
2. Если домашний/рабочий профиль активен и `Activated + IPv4` — обычная работа, AP не поднимать.
3. Если AP-профиль активен и `Activated + IPv4` AP-диапазона — настройка уже доступна, действий нет.
4. Если **живой** helper помнит в памяти (не на диске), что непосредственно перед restart NM
   он сам находился в сценарии 3 (восстановление AP после своей неудачной попытки) либо в
   включённой сессии настройки, и теперь нет ни рабочего домашнего подключения, ни активной AP —
   выполнить restoreAP (§2.3, сценарий 3) и проверить activated+IPv4.
5. Во всех остальных случаях отсутствия рабочего подключения и AP — **однозначного решения нет**:
   по одним фактам NM нельзя отличить «NM перезапустился посреди попытки» от «NM перезапустился
   в обычной работе с временным обрывом» или «устройство изначально без настроенной сети».
   Это явное ограничение и **блокирующее продуктовое решение** (§9, п.1): до появления
   provisioning-триггера/явной команды владельца helper лишь удаляет подтверждённые тройной
   сверкой остатки temp (если нашлись), пишет нормализованную ошибку в journal и безопасно
   бездействует; автоматически включать AP только по факту отсутствия сети нельзя.

Перезагрузка устройства — частный случай того же принципа: оценка заново по текущим профилям NM,
памяти о попытке нет ни у кого; вход в настройку — только по сценариям §2.3 пп.2/4.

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
| **Реальный NM D-Bus адаптер** | Отсутствует | **NEW** | `helper/network/` (имя — этап 1A): Settings/AddConnection2, ActivateConnection по path, ActiveConnection/IP4Config, scan, тройная сверка, promotion, AP; root только helper |
| **Setup AP provisioning** | Отсутствует (профиля на Pi нет, механизм не реализован) | **NEW (решение §9)** | Привилегированная provisioning-процедура создаёт постоянный AP-профиль по §2.3 до первой настройки; параметры — не из web-запроса |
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

### Этап 1 — Spike-проверки по гейтам риска (без production-кода)

Проверки разделены по тому, что они разблокируют: read-only разработка не ждёт радио-проверок,
а реальные радиооперации в production без целевого Pi запрещены.

**1A. Обязательно до D-Bus read-only (этап 2); радио не нужно, без активаций.**
1. **Цель:** подтвердить сигнатуры/типы D-Bus для чтения: `ListConnections`, `GetSettings`,
   устройством `wlan0`, `ActiveConnections` (`State`, `Connection/Uuid`, `Ip4Config.AddressData`),
   форма scan-результатов NM, форматы ошибок, поведение от root vs non-root (polkit).
   Бо́льшая часть уже подтверждена spike-introspection и живым чтением; доводятся варианты `a{sa{sv}}`.
2. **Файлы:** только `spike/networkmanager-wifi/*`, этот план; выбор Node D-Bus клиента делается здесь
   (чистый JS vs иной; критерий — типы вариантов, отсутствие нативного билда в проде, сигналы;
   Python-sidecar из spike в production не заносится без отдельного решения).
3. **Удалить:** ничего. **Реализовать:** ничего в prod.
4. **Тесты:** read-only introspection/scripted snapshot на Pi (существующие `nm_spike.py inventory`).
5. **Готово:** зафиксированы сигнатуры чтения и D-Bus клиент; этап 2 разблокирован.
6. **Предусловия:** нет. Это первый этап (§9).

**1B. Обязательно до реальных радиоопераций (этап 3 — tryConnect/promotion; этап 4 — AP/recovery); supervised-окно на Pi.**
1. **Цель:** подтвердить на живом радио каждый шаг утверждённого контракта §2.1 п.2 и §2.3.
2. **Файлы:** только `spike/networkmanager-wifi/*` (скрипты с гейтами как существующие), этот план.
3. **Удалить:** ничего.
4. **Реализовать/проверить:** активация temp по конкретному object path с верным и неверным паролем;
   activated без IPv4 и timeout; **7-шаговый promotion** отдельным TO_DISK-профилем целиком и его
   ветка неудачи (постоянный кандидат удалён, temp жив до AP recovery); создание AP-профиля по §2.3 и
   телефон: получил адрес по DHCP, открывается `http://192.168.4.1`, виден Web UI, перечисляются
   домашние сети **пока AP активна** (scan в AP-режиме); восстановление AP после неверного пароля с
   проверкой activated+IPv4; restart helper посреди попытки; restart NM (исчезновение IN_MEMORY и
   поведение §2.4); AP-канал/параметры и timeout tryConnect (~30 с). `Update2` на активном соединении —
   только как отдельный эксперимент, на утверждённый promotion не влияет и его не блокирует.
5. **Тесты:** ручные supervised-сценарии spike; ethernet/физический доступ — только канал наблюдения.
6. **Готово:** обновлённый spike-отчёт по каждому пункту; этапы 3–4 разблокированы. **До этого
   гейта активация/promotion/AP recovery в production не попадают** (код этапов 3–4 может писаться и
   тестироваться на fake-D-Bus, но не активируется на устройстве и не объявляется готовым).
7. **Предусловия:** 1A для фиксаций сигнатур; само окно — отдельное согласование владельца.

**1C. Можно позднее, на тестовом устройстве (не блокирует этапы 2–4; вход в чек-лист этапа 8).**
persist после reboot и выбор autoconnect при живом `netplan-*`; поведение при `netplan apply`;
совместимость каналов/телефонов и WPA3-transition; дубликаты SSID при массовой эксплуатации;
долговременная стабильность restart NM/helper. Результаты фиксируются в spike, решения по
autoconnect/netplan — продуктовые (§9), код миграции от них не блокируется.

### Этап 2 — D-Bus адаптер NM в helper (read-only контур)

1. **Цель:** helper умеет читать NM как root, без мутаций радио.
2. **Файлы:** NEW `helper/network/nm-dbus-client.js`, `helper/network/network-manager-dbus-adapter.js`
   (имена по решению этапа 1A); MODIFY `helper/service/helper-entry.js` (выбор адаптера по env,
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
7. **Предусловия:** только этап 1A (радио-проверки 1B разработку read-only не блокируют).

### Этап 3 — tryConnect в helper (фон, mutex, promotion)

1. **Цель:** один последовательный сценарий попытки внутри helper (§2, §2.1).
2. **Файлы:** NEW `helper/network/try-connect.js` (или метод адаптера); MODIFY
   `helper/service/helper-service.js`, `helper/service/helper-entry.js`.
3. **Удалить:** ничего (старый `begin-connect`→ledger ещё достижим до этапа 5; новый путь — за флагом).
4. **Реализовать:** in-memory mutex (занято → ошибка busy, которую этап-6 API превратит в 409);
   очистка старого temp тройной сверкой; утверждённый promotion §2.1 п.2 строго по шагам:
   (1) `AddConnection2(temp, IN_MEMORY=0x2, id=miroli-setup-<uuid>, uuid=<uuid>,
   autoconnect=false, interface-name=wlan0, ssid ay, wpa-psk+psk, ipv4/ipv6 auto)`;
   (2) `ActivateConnection(tempPath, devicePath, "/")`; (3) ожидание `Activated` + непустой
   `Ip4Config.AddressData` с общим timeout; (4) создать отдельный TO_DISK-профиль с теми же
   настройками (новый UUID); (5) активировать его по его object path; (6) дождаться
   `Activated + IPv4` именно у постоянного (сверка `ActiveConnection.Uuid/Connection`);
   (7) только после этого Delete(temp). Ветка неудачи на любом шаге (failed/неверный
   пароль/нет IPv4/timeout/создание или активация постоянного не удались): постоянного
   кандидата удалить, если создан; temp не удалять до AP recovery (этап 4; до него в коде
   этапа 3 — только остановка и лог в journal, радио-путь не активируется без гейта 1B).
   `Update2` основным путём не используется. Пароль в ответах/логах запрещён.
5. **Тесты:** unit на fake-D-Bus: все 7 шагов с порядком вызовов; постоянный не активирован+IPv4 ⇒
   temp не удалён; promotion-failed чистит кандидата, но не temp, и передаёт управление AP recovery;
   wrong-password, ipv4-missing, timeout; второй параллельный connect → busy; teardown не трогает
   чужие профили с похожим id (негативная тройная сверка).
6. **Готово:** сценарий детерминированно проходит fake-тесты; **production-активация на Pi разрешена
   только после гейта 1B** (верный/неверный пароль, promotion целиком и его ветка неудачи на живом радио).
7. **Предусловия:** этап 2 по коду; гейт 1B — по включению на реальном устройстве.

### Этап 4 — Setup AP: включение/restoreAP/startup-сверка (профиль создаёт provisioning)

1. **Цель:** AP поднимается штатным NM и проверенно восстанавливается без HTTP; профиль AP
   существует до первой попытки (§2.3, сценарии 1–4).
2. **Файлы:** NEW `helper/network/setup-ap.js`; MODIFY `helper-entry.js` (startup-сверка до
   listen; подписка на сигналы NM), `helper-service.js` (`get-status` отдаёт apActive/connecting).
3. **Удалить:** ничего. Factory provisioning внутри этапа **не реализуется** (отдельное решение §9):
   код лишь проверяет/находит готовый AP-профиль и отказывается начинать настройку при его отсутствии.
4. **Реализовать:** `findSetupApProfile()` (совпадение `id=miroli-setup-ap`, типа `802-11-wireless`
   и `connection.uuid` с **внешним ожидаемым UUID из якоря §2.3** — provisioning-файл либо UUIDv5
   от серийника; запрещено читать «ожидаемое» значение из самого профиля; helper якорь не пишет;
   параметры не принимать из wire); включение по сценарию 2 §2.3 только при разрешённом
   триггере; `restoreAP()` сценария 3 (Delete(temp после тройной сверки) → Activate(AP) → ждать
   activated+IPv4 AP-диапазона, ≤3 повтора); startup: list+active сверка → activated+IPv4 temp ⇒
   7-шаговый promotion; иначе Delete(temp) → включение AP **только если setup-триггер разрешён**
   (см. §2.4/§9); `NameOwnerChanged` для NM → сверка по §2.4.
5. **Тесты:** fake-D-Bus: startup с висящим temp (удаляется), с чужим похожим профилем
   (не трогается), с activated temp (promotion), отсутствие AP-профиля ⇒ настройка не начинается,
   профиль с тем же `id=miroli-setup-ap`, но чужим UUID ⇒ не доверяется (и при отсутствующем якоре);
   якорь: нет файла / symlink / не root / режим не 0600 / невалидный формат / лишний токен ⇒
   недоверенный, helper файл не создаёт и UUID из профиля не подставляет;
   restoreAP считается восстановленной только по activated+IPv4, провал restoreAP → 3 попытки и стоп
   без «чинки» чужих профилей; restart NM по §2.4 (нет фактов ⇒ бездействие+журнал, кроме случая живой памяти helper).
6. **Готово:** на Pi с телефоном после гейта 1B: AP раздаёт адрес, `http://192.168.4.1` открывается,
   после неверного пароля AP вернулась и проверена; Ethernet не участвует.
7. **Предусловия:** этап 3 по коду; гейт 1B и provisioning-параметры AP — по включению на устройстве (§9).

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
7. **Предусловия:** этапы 1A–7 и гейт 1B для включения радиоопераций; 1C — входом в чек-лист.

## 5. Зависимости между этапами

```
1A (read-only spike) ─► 2 (D-Bus read) ─► 3 (tryConnect) ─► 4 (AP/restore/startup)
                                              ▲                ▲
1B (radio spike, гейт) ───────────────────────┴────────────────┘   (нужен только для включения на Pi,
                                                                      не для кода/fake-тестов этапов 2–4)
2,3 ─► 5 (IPC v3 без epoch) ─► 6 (API/Web) ─► 7 (удаление ledger/SQLite) ─► 8 (systemd/Pi)
1C (поздние проверки) ─────────────────────────────────────────────────────────► 8 (чек-лист)
```

| Этап | Блокирует | Блокируется |
|---|---|---|
| 1A | 2 (D-Bus клиент/сигнатуры чтения) | — |
| 1B | включение этапов 3–4 на устройстве (активация, promotion, AP recovery) | 1A (для сигнатур); отдельное согласование окна |
| 1C | чек-лист этапа 8 | ничего (поздняя проверка) |
| 2 | 3, 5 | 1A |
| 3 | 4, 5, 6; включение на Pi — 1B | 2 по коду, 1B по устройству |
| 4 | 8 (startup-поведение в units); включение на Pi — 1B | 3 по коду, 1B + AP-параметры по устройству |
| 5 | 6, 7 | 2, 3 |
| 6 | 7 | 5 |
| 7 | 8 | 5, 6 |
| 8 | прод-эксплуатация | 1A–7 и гейт 1B; 1C — вход чек-листа |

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
restart NM по §2.4 (IN_MEMORY исчез: ни рабочего профиля, ни AP, живой памяти helper нет ⇒
без автоматического включения AP); все 7 шагов promotion и его ветка неудачи;
пароль отсутствует в ответах и логах (существующий
`assertResponseHasNoSecretFields` сохранить).

Уровни прогона: `npm run test:unit` (Windows CI), `node --test test/integration-helper`
(Linux CI с нативным addon), supervised radio-чеклист на Pi (этап 8) — автоматизировать
радио нельзя и не нужно.

## 7. Риски и способы их снижения

| Риск | Снижение |
|---|---|
| Утверждённый 7-шаговый promotion ещё не пройден на живом радио целиком (spike: только создание/чтение/удаление без активации) | Гейт 1B на целевом Pi до включения этапов 3–4 на устройстве; до гейта — только fake-D-Bus тесты. `Update2` не подменяет контракт (эксперимент — отдельно) |
| Restart NM посреди попытки: IN_MEMORY исчез, фактов для однозначного решения может не хватить (§2.4 п.5) | Явное ограничение + блокирующее продуктовое решение о trigger/команде владельца (§9 п.1); до него — journal и бездействие, AP по факту отсутствия сети не включается; SQLite/журнал не вводятся |
| Профиля Setup AP на устройстве нет, factory provisioning не реализован | Создание AP-профиля — предусловие первой настройки и отдельное решение (§2.3 сценарий 1, §9); helper без AP-профиля настройку не начинает, из wire параметры не принимает |
| Активация temp на единственном радио рвёт AP до результата | Заложено: неудача → Delete(temp) → проверенный restoreAP (≤3 повтора), далее journal + стоп; страница заранее предупреждает об отключении |
| Scan домашних сетей, пока `wlan0` в режиме AP, возвращает пусто/устаревшие данные (не проверено: spike сканировал в managed) | Гейт 1B измеряет именно в AP до включения на устройстве; если NM отдаёт кэш — зафиксировать приемлемость/обновление (RequestScan) |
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
2. Restart helper в середине/после попытки не оставляет висячих temp-профилей (тройная сверка)
   и не трогает пользовательские профили; activated temp после restart helper доведён
   7-шаговым promotion (§2.1 п.2) до отдельного постоянного профиля. Restart NM с исчезнувшим
   IN_MEMORY ведёт себя по §2.4: решение только по текущим фактам NM (+ живая память helper,
   если helper не перезапускался), без восстановления сведений о попытке и без собственного хранилища.
3. AP-профиль существует до первой попытки настройки (создан provisioning-процедурой, §2.3 сценарий 1);
   при его отсутствии настройка не начинается. Реальные радиооперации этапов 3–4 включены на
   устройстве только после гейта 1B.
4. `grep` по production-коду: нет `better-sqlite3`, `OperationLedger`, `deviceEpoch`,
   `operationId` как durable сущности, `get-identity`, tracker/handler/stateMachine;
   нет mock-адаптера в systemd-профиле и в default-пути `main.js`.
5. `npm test` (unit) и Linux integration-helper тесты зелёны; systemd units проходят
   `systemd-analyze verify` и установлены только согласованным окном.
6. Документы `STAGE2_*` заменены коротким контрактом упрощённой архитектуры; `README.md`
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
подпиской на `NameOwnerChanged` NM, systemd units helper+API. Новых баз данных, журналов
операций и фреймворков не создаётся (якорь UUID AP-профиля §2.3 — одна неизменная
provisioning-запись, а не хранилище).

**Какой этап является первым и почему?**
Этап **1A** — только read-only spike-проверки сигнатур D-Bus и выбор Node D-Bus клиента
(без активаций и без production-кода). Причина: этого достаточно, чтобы разблокировать
read-only этап 2; радио-проверки (1B: активация, 7-шаговый promotion, AP/recovery) гейтят
только включение этапов 3–4 на реальном устройстве и разработку read-only не блокируют.

**Какие решения ещё требуют согласования?**
1. **Блокирующее:** provisioning-триггер и явная команда владельца — кто и как разрешает
   включение AP (сценарии §2.3 пп.2/4) и что helper делает после restart NM/перезагрузки,
   когда фактов NM недостаточно (§2.4 п.5). Механизма пока нет; без него однозначного
   восстановления AP не существует, и своё хранилище ради этого не вводится.
2. Factory provisioning AP-профиля: кто создаёт уникальный SSID/PSK и постоянный профиль
   до первой настройки (§2.3 сценарий 1), как ключи попадают владельцу (QR/стикер вне scope)
   и где хранится якорь ожидаемого UUID (§2.3: provisioning-файл `/etc/miroli/setup-ap-uuid`
   либо UUIDv5 от серийника; кто пишет — только provisioning, helper — только читает).
3. Node D-Bus библиотека (чистый JS vs альтернатива) и имя/место модуля адаптера — в рамках 1A.
4. AP-параметры: канал (1/6/11), WPA2-only против WPA3-transition — по гейту 1B.
5. `ensure-setup-profile` в wire: план убирает (provisioning AP не должен принимать
   параметры из web-процесса); операторский путь создания профиля — только внутри решения п.2.
6. Автоподключение после успеха при живом `netplan-*` autoconnect-профиле: правило выбора
   NM при старте (риск §7) — продуктовое решение, проверка 1C.
7. Порт/путь установки API под systemd (80 на AP-адресе — текущее допущение) и системные
   пользователи/группы для сокета.

Promotion при этом решением не является: утверждён 7-шаговый контракт §2.1 п.2; `Update2`
остаётся лишь отдельным экспериментом и контракт без отдельного согласования не меняет.
