# Proposal: упрощение архитектуры настройки Wi-Fi Miroli

Статус: предложение для согласования. Код, тесты и утверждённые документы этим документом не изменяются.
Ревизия аудита: HEAD `a065c64` (Stage 2.2.3.2 — SQLite Operation Ledger в helper, protocol v2).

## 1. Текущее устройство системы

### 1.1. Компоненты

| Компонент | Файлы | Роль |
|---|---|---|
| Web UI | `web/{index.html,app.js,styles.css}` | Мобильная страница: bootstrap→session, список сетей, ввод пароля, fire-and-forget POST connect (статус не опрашивает, пароль очищает после 202) |
| HTTP API | `src/server/api-server.js` (380 строк), `listener-binding.js`, `request-rate-limiter.js` | Listener только на AP-адресе; bootstrap/session токены; роуты status/networks/connect/operations/rollback; валидация Host/Origin |
| Session | `src/setup/session-manager.js` | In-memory bootstrap token (TTL 10 мин, одноразовый) и session cookie (TTL 15 мин), только хэши в памяти |
| Workflow state machine | `src/setup/state-machine.js` | Процессное состояние NORMAL…RECOVERY (не durable) |
| Operation tracker + completion handler | `src/setup/operation-tracker.js`, `operation-completion-handler.js` | Polling статуса операции, in-memory кэши до 256 результатов; **timeout и ошибка чтения статуса трактуются как `failed`** (известное отклонение от контракта Stage 2.2.3.1, отложено) |
| Валидация | `src/setup/wifi-credentials.js` | SSID 1–32 байта UTF-8, пароль 8–63 или 64-hex PSK |
| Адаптер NM (интерфейс) | `src/network/network-manager-adapter.js` | Абстрактные getStatus/scanWifi/ensureSetupProfile/beginConnect/getOperationStatus/rollback |
| Mock NM | `src/network/mock-network-manager-adapter.js` | Единственная реализация; сценарии success/wrong-password/ipv4-missing/…; `completeOperation()` дёргается только тестами |
| Unix-адаптер | `src/network/unix-socket-network-manager-adapter.js`, `src/helper-client/{helper-client,unix-socket-client}.js` | Проксирование в helper по Unix socket; HelperClient лениво получает epoch через get-identity |
| Helper protocol | `helper/protocol/*` | Wire v2 для сокета + legacy v1 id-based helpers для in-process MockHelper; framing 4-байта длина, лимит 16 KiB |
| Helper service | `helper/service/helper-service.js` | Transport replay cache (2048 requestId), gate-проверки, делегирование ledger/adapter |
| Operation Ledger | `helper/ledger/*` (8 модулей, ~900 строк) | SQLite (`better-sqlite3`), HMAC keyring, admission/connect slot, lifecycle, resourceChanges, tombstones, retention, startup recovery, protected files, identity provisioning |
| Unix socket server | `helper/service/unix-socket-server.js` + native addon `native/peer_credentials.cc` (`scripts/build-native.js`, node-gyp) | SO_PEERCRED, UID/GID allowlists, 0660/0750, stale socket cleanup |
| Helper entry | `helper/service/helper-entry.js` | Требует MIROLI_HELPER_STATE_DIR (+ provisioning flag при первой установке), открывает ledger, поднимает socket server |

Реального NetworkManager/D-Bus адаптера в проекте **нет**: все сетевые действия выполняет mock. `systemd/` содержит только README, units не реализованы.

### 1.2. Схема текущего процесса настройки

```
Телефон (AP Miroli-Setup)
  │  GET / → bootstrap → POST /session
  ▼
web/app.js ──POST /api/v1/wifi/connect {ssid,password}──► api-server.js
                                                          │ stateMachine CONNECT_REQUESTED
                                                          │ adapter.beginConnect(credentials)
                                                          ▼ (unix-socket mode)
                                        UnixSocketClient ──v2 envelope──► UnixSocketServer (SO_PEERCRED)
                                                          │ HelperService#handle
                                                          ▼
                                        OperationLedger.beginConnect
                                          ├─ admission txn: accepted + connect slot
                                          ├─ CAS starting
                                          ├─ txn A: resourceChanges intent (gate + planned)
                                          ├─ txn B: applying
                                          ├─ adapter.beginConnect()  ← MockNetworkManagerAdapter (!)
                                          └─ txn C: outcome applied_confirmed, state=in_progress
                                                          ▲
                          OperationTracker (API) ──poll── operation-status ──► ledger.refreshOperation
                                                          │ adapter.getOperationStatus(nativeId)
                                                          ▼
                          completed (connected+IPv4) / failed / unknown → OperationCompletionHandler
                                                          ▼
                                        stateMachine CONNECTED / RECOVERY
```

Ответ пользователю при этом отдаётся сразу после `beginConnect` (`202 {operationId, state: "connecting"}`), а web-страница результат не опрашивает — пользователь узнаёт итог только по поведению устройства (AP исчез/появился).

## 2. Инвентаризация сложности

| Механизм | Файлы/тесты | Что защищает сейчас | Можно ли проще / удалить |
|---|---|---|---|
| SQLite + `better-sqlite3` (native dep) | `helper/ledger/ledger-database.js`, `ledger-schema.js`; зависимость в `package.json` | Durable состояние операций при crash helper/API | **Удалить.** NM долговечно хранит профили; runtime-подключения он не архивирует (истории операций нет ни у NM, ни после упрощения у нас — и она не нужна, §3). Потеря уникальной пользы SQLite: никакой информации, не выводимой из текущих профилей/подключений NM + факта «setup AP активен/нет» |
| Operation ledger (operations/connect_slot/meta) | `operation-ledger.js` (~500 строк), `ledger-repository.js` | Идемпотентность по operationId между restart, единственный connect slot | **Удалить.** Дедупликация нужна только внутри одного живого запроса: in-memory mutex «одна попытка за раз» в helper + запрет второй параллельной попытки (`409`). После crash пользователь вводит пароль заново — это новая логическая попытка, идемпотентность не теряется по смыслу |
| Operation state machine (accepted/starting/in_progress/completed/failed/unknown) | ledger + `helper-service.js` | Корректная семантика неоднозначных исходов | **Свернуть** до результата одного последовательного вызова: `connected` / `failed(code)` / `unknown` только как transient-ответ polling внутри попытки, без durable записи |
| Durable intent/applying/outcome | `operation-ledger.js` lifecycle, `resource_changes` | Гарантия «не повторить D-Bus вслепую после crash» | **Удалить.** Гарантию даёт сам NM: после restart состояние читается из NM (`ActiveConnection`, список профилей), а не из нашего журнала. Blind retry не нужен, потому что исход всегда можно перечитать у NM |
| Rollback + resource ownership proof | ledger rollback, `inspectResourceState`-контракт | Запрет трогать чужие профили | **Заменить простым правилом**: удаляется только профиль самой попытки после тройной сверки §3 (префикс+UUID суффикса, `connection.uuid`, тип wireless; при живой попытке — точный UUID и SSID). Существующие пользовательские профили автоматически не удаляются никогда |
| Keyring + HMAC fingerprints | `hmac-keyring.js`, `canonicalize-operation.js` | Сравнение payload при повторе с тем же operationId без хранения пароля | **Удалить.** Без durable идемпотентности сравнивать нечего; пароль живёт только в transient D-Bus вызове и в keyfile NM (root 0600) |
| deviceEpoch + manifests + reset journal | `operation-ledger.js` (provisioning/identity), `protected-file.js` частично | Область уникальности операций, защита от replay после Factory Reset | **Удалить на этом этапе.** Epoch нужен только чтобы старая операция не ожила после сброса; без durable операций оживлять нечего. Factory Reset — отдельная будущая задача, её контракт можно спроектировать позже поверх NM-состояния |
| Reset metadata / confirmation_guard | таблицы в схеме | Будущий двухфазный reset | **Удалить** вместе с ledger; guard при необходимости — одна строка в NM-профиле или файле настроек сервиса позже |
| Tombstones + retention 7д/лимит 1e6 | `ledger-schema.js`, sweep | Защита от повторного использования истёкших operationId | **Удалить.** Без durable дедупликации понятие «истёкший operationId» исчезает |
| Protected-file infrastructure | `protected-file.js`, проверки в keyring/db/manifests | Права 0600 на секретных файлах helper | **Свернуть** до одного места: umask 077 процесса helper + проверка режима каталога состояния одним утверждением при старте. Файлов с секретами у сервиса после упрощения нет (пароль хранит NM) |
| Адаптеры и абстракции: `NetworkManagerAdapter` интерфейс + Mock + UnixSocket + фабрика | `src/network/*` (4 файла) | Подменяемость адаптера | **Свернуть**: один D-Bus адаптер в helper + mock-режим внутри него (env). Unix-адаптер на стороне API остаётся тонким прокси (или API ходит в тот же helper client напрямую) |
| Tracker + CompletionHandler (API-процесс) | 2 файла, ~220 строк | Polling и перевод workflow в CONNECTED/RECOVERY | **Удалить.** Helper выполняет попытку последовательно до терминального исхода (или unknown) и возвращает результат в ответе на connect-запрос (соединение при этом может оборваться по радио — см. §5); опрашивать после обрыва нечего: пользователь переподключится к AP и прочитает состояние из NM через status |
| Workflow state machine (7 состояний) | `state-machine.js` | UI-агрегат | **Удалить** как класс; достаточно производного статуса из фактов: AP-профиль активен? + есть ли рабочий домашний профиль? (читается из NM при каждом status-запросе) |
| Protocol v2 + deviceEpoch envelope, get-identity | `helper-protocol.js`, client | Идентичность устройства в каждом запросе | **Упростить** до `{version, requestId, operation, payload}` (requestId сохраняется для корреляции и peer-защиты); epoch не нужен без ledger |
| Transport replay cache 2048 requestId | `helper-service.js` | Защита от дублей одного frame | Оставить как дешёвую защиту транспорта (не идемпотентность), ok |
| Startup recovery ledger | `recover()` | Переход starting+applying → unknown | **Удалить.** Startup-проверка становится одной сверкой с NM: есть временный профиль попытки? Если не активирован успешно — удалить, поднять AP (см. §5) |

Что **не** является избыточным и должно остаться: привилегированный helper как отдельный процесс + Unix socket с SO_PEERCRED/UID-GID (web-процесс не должен иметь root-доступа к NM — это реальная граница безопасности, а не церемония); bootstrap/session менеджер; валидация credentials; rate limiting; gate на radio mutations для тестового Pi.

## 3. Анализ возможностей NetworkManager

В проекте сейчас нет ни одного вызова настоящего NM, поэтому выводы ниже — по документированному D-Bus API NM 1.52 (org.freedesktop.NetworkManager), с обязательной проверкой на целевом Pi на этапе реализации (см. риски §7).

- **Создание временного профиля**: `Settings.AddConnection(settings)` создаёт профиль (по умолчанию персистентно, keyfile в `/etc/NetworkManager/system-connections`) и возвращает object path. Для существовавшего домашнего профиля ничего менять не требуется.
- **Идентификация временного профиля**: один префикс `connection.id` доказательством принадлежности **не является** (пользователь мог создать профиль с похожим именем). Используется тройная сверка без отдельной ownership-инфраструктуры: (1) `connection.id` имеет вид `miroli-setup-<uuid попытки>`; (2) суффикс равен полю `connection.uuid` профиля; (3) тип — `802-11-wireless`. Пока попытка жива в памяти helper, дополнительно сверяется точный UUID попытки и ожидаемый SSID, прежде чем что-либо удалять. После restart helper без памяти о попытке удаляет только профили, прошедшие тройную сверку; всё прочее не трогает. Дополнительно, если spike на NM 1.52.1 подтвердит доступность, в профиль пишется `connection.user-data` с маркером Miroli и идентификатором попытки — как ещё один признак сверки. Эти признаки — только защита от случайного совпадения профилей; они **не являются криптографическим доказательством владения и не security boundary** против root или локального администратора, и сложной системы proof на них не строится.
- **Проверка credentials без уничтожения рабочей конфигурации**: существующие профили пользователя не трогаются и не удаляются никогда. Активация нового: `NetworkManager.ActivateConnection(connPath, devicePath, "/")` возвращает ActiveConnection; ожидание её `State` (activated=2) или `failed` + проверка `Ip4Config` (наличие адреса). Пока идёт активация на единственном радио, старый профиль не активен, но его конфигурация цела.
- **Успех**: активированный временный профиль становится постоянным (сохраняется как есть; при IN_MEMORY-варианте ниже — пересохраняется на диск с теми же настройками), AP выключается деактивацией. Другие пользовательские профили не удаляются и не изменяются.
- **Неудача**: временный профиль удаляется (только после тройной сверки выше), затем выполняется восстановление AP по §3.1.
- **Перезапуск helper**: NM как отдельный демон продолжает жить; helper при старте заново перечисляет профили и текущие активные подключения NM. Найден подтверждённо принадлежащий попытке профиль, который активен+activated+IPv4, — попытка фактически успешна; найден неактивированный — удалить и восстанавливать AP (§3.1). NM не хранит историю операций: это разовая сверка текущего состояния, а не восстановление журнала.
- **Перезагрузка устройства**: после reboot helper и NM стартуют с нуля — runtime-состояние ActiveConnection не переживает перезагрузку как история попытки, а профили NM остаются. Оценка делается заново по текущим фактам: есть ли активированный рабочий домашний профиль (успех до перезагрузки) — обычная работа; есть только подтверждённый тройной сверкой висящий temp-профиль — удалить его. Вход в настройку после перезагрузки без рабочего профиля — существующий provisioning-триггер продукта (AP сама по факту отсутствия сети не стартует, Stage 2 §2); helper его не подменяет.
- **Пароль**: хранит NM в своём root-only keyfile профиля; сервис свою копию не создаёт (требование Stage 2 §6).

#### 3.0.1. AddConnection2: IN_MEMORY / TO_DISK / VOLATILE

`Settings.AddConnection2(settings, flags, options)` в NM 1.52 принимает флаги `IN_MEMORY`, `TO_DISK`, `VOLATILE` (поведение на целевой версии подтвердить spike-ом на Pi до реализации):

| Флаг | Поведение профиля | Пригодность для попытки |
|---|---|---|
| `VOLATILE` | Только в памяти NM, автоматически удаляется при деактивации; на диск не пишется | **Лучший кандидат, если доступен**: неудачная попытка не оставляет следа в keyfiles; успешная требует решения ниже |
| `IN_MEMORY` | Только в памяти NM, но не удаляется сам при деактивации | Допустим: helper обязан сам удалить после попытки |
| `TO_DISK` (обычный AddConnection) | Персистентный keyfile root-only | Запасной вариант: создать → при неудаче удалить; при успехе уже постоянный |

Промоушн volatile/in-memory профиля в постоянный после успеха: пересохранить те же настройки обычным `AddConnection` (TO_DISK) и удалить временный, либо `Connection.Update` с TO_DISK, если поддерживается конкретной версией — уточняется spike-ом. При перезапуске helper in-memory/volatile профиль продолжает существовать в NM (демон жив), и его можно найти тройной сверкой; при перезапуске NM или перезагрузке устройства он исчезает — попытка просто потеряна, пользователь входит в настройку заново. VOLATILE **не является обязательным условием** архитектуры: если механизм на NM 1.52 недоступен или ведёт себя иначе, используется TO_DISK-вариант с последующим удалением.

#### 3.1. Восстановление Setup AP (критично для Pi 3 с одним радио)

Вызов `ActivateConnection` сам по себе восстановлением **не считается**. Восстановление AP — отдельная проверяемая процедура helper после любой неудачной/прерванной попытки:

1. Удалить временный профиль попытки (только после тройной сверки §3).
2. `ActivateConnection(AP-профиль, wlan0)` → дождаться ActiveConnection AP в состоянии activated.
3. Проверить, что у устройства появился IPv4-адрес AP-диапазона (`Ip4Config.AddressData`).
4. Только при выполнении пп. 2–3 считать AP восстановленным и открывать пользователю повторную настройку.

Поведение по сценариям:

| Сценарий | Поведение helper |
|---|---|
| Неверный пароль | Активация temp завершается failed/deactivated → Delete(temp) → восстановление AP по пп. 1–4 |
| Нет DHCP/IPv4 | Активация не переходит в полноценный activated с адресом за таймаут попытки → то же: Delete(temp) → восстановление AP |
| Таймаут активации | Прервать ожидание на границе таймаута попытки, Delete(temp) → восстановление AP; исход для пользователя — «не удалось подключиться» |
| Перезапуск helper во время попытки | При старте: сверка с NM (§3); активированный temp = успех, иначе Delete(temp) → восстановление AP |
| Перезапуск NetworkManager | In-memory/volatile temp теряется, активные подключения сброшены: helper при следующем обращении видит отсутствие temp и неактивный рабочий профиль → восстановление AP по пп. 2–4 (если provisioning-состояние это разрешает) |
| Перезагрузка устройства | См. выше: оценка заново по профилям NM; временный (если персистентный) удалить после тройной сверки; вход в AP — через provisioning-триггер продукта |
| **Повторная активация AP тоже вернула ошибку** | Не считать настройку восстановленной. Helper повторяет активацию ограниченное число раз (например, 3 попытки с паузой), каждый раз проверяя activated+IPv4 по пп. 2–3. Если AP так и не поднялся: нормализованная ошибка пишется в stdout/stderr helper (стандартный systemd journal; собственного файла журнала и хранилища истории нет), сетевые изменения прекращаются, устройство остаётся в последнем состоянии NM. Восстановление после этого — существующий provisioning/физический доступ владельца; автоматически «чинить» чужие профили или перезапускать NM в цикле helper не должен |

#### 3.2. Кто и когда восстанавливает AP (независимо от HTTP)

Ответственный компонент — **привилегированный helper**, а не HTTP-слой и не пользователь: восстановление запускается самим helper по фактам NM, даже если HTTP-запрос уже не может поступить (AP мёртв — обращаться к устройству по HTTP нечем, но helper продолжает работу внутри устройства).

Helper узнаёт о необходимости восстановления из трёх источников, без собственного журнала:

1. **Собственный startup** (первоначальный запуск устройства / запуск helper): разовая сверка профилей и активных подключений NM (§3). Если рабочего домашнего профиля нет и provisioning-состояние требует настройки — активировать AP по пп. 1–4 выше. Это работает при первой загрузке и при каждом старте helper, включая его restart.
2. **Завершение собственной попытки** (§5): неудача/таймаут попытки внутри helper сразу запускает пп. 1–4.
3. **Сигналы NM**: helper подписан на D-Bus сигналы NM (`NameOwnerChanged` для `org.freedesktop.NetworkManager` и изменение состояния устройства); перезапуск NM обнаруживается появлением владельца имени на шине, после чего helper заново сверяется с NM и при необходимости восстанавливает AP. Периодический фоновый опрос при этом не нужен.

Будущая systemd-конфигурация (необходимая часть реализации, **сейчас отсутствует** — в `systemd/` только README): unit helper должен стартовать после NetworkManager и перезапускаться при падении, чтобы startup-сверка п. 1 выполнялась без ручного запуска. До появления units поведение пп. 1–3 обеспечивается самим процессом helper при его запуске.

## 4. Предлагаемая минимальная архитектура

```
Телефон ──AP──► web/API (непривилег.) ──Unix socket (SO_PEERCRED)──► helper (root)
                 │  session, валидация, rate limit                    │  один последовательный
                 │  GET /status ← читает факты из NM через helper     │  сценарий tryConnect():
                 │                                                     │  in-memory mutex: одна попытка за раз
                 │                                                     │  1. снять список профилей, тройной сверкой найти старые temp
                 │                                                     │  2. AddConnection2(temp, VOLATILE если доступен;
                 │                                                     │     id=miroli-setup-<uuid попытки>, uuid=тот же)
                 │                                                     │  3. ActivateConnection(temp, wlan0)
                 │                                                     │  4. ждать activated+IPv4 (таймаут ~30с, опрос)
                 │                                                     │    ├─ успех: сделать профиль постоянным, AP off
                 │                                                     │    │        (пользовательские профили не трогать)
                 │                                                     │    └─ неудача: Delete(temp) → восстановить AP (§3.1)
                 └─ 202 Accepted сразу после принятия попытки в фоне (результат по HTTP не ждётся)
Startup helper: убрать висящие temp-профили, прошедшие тройную сверку и не activated → восстановить AP по §3.1, если рабочего профиля нет и provisioning это разрешает.
```

Компоненты после упрощения: web/API + session + валидация (без изменений по сути), helper service (один сценарий + status/scan/getStatus), D-Bus клиент NM внутри helper, mock-режим адаптера env-переключателем для тестов, Unix transport как есть. Удаляются: вся папка `helper/ledger/`, `better-sqlite3`, protocol v2 epoch envelope (возврат к requestId-only), tracker/completion handler, workflow state machine как класс, HMAC/epoch/tombstones/reset-инфраструктура.

Фоновое выполнение: helper держит простой in-memory mutex на время попытки. Команда принята при свободном mutex → попытка запускается в фоне, ответ `202` уходит сразу; попытка уже идёт → признак занятости, API отвечает `409 Conflict`. Очереди, tracker, durable status и системы управления заданиями нет. После restart helper незавершённая попытка как операция не восстанавливается: состояние определяется по фактам NM (§3), а пользователь при необходимости вводит пароль заново.

## 5. Схема нового процесса

```
Владелец → AP → страница → session → выбор сети+пароль
  → helper.tryConnect():
      старый temp-профиль (тройная сверка, не activated)? удалить
      создать temp-профиль → активировать → poll ActiveConnection (≤30с)
      ├─ activated+IPv4 → профиль постоянный, AP off → NORMAL
      │     (существующие пользовательские профили не удаляются)
      ├─ failed/timeout → Delete(temp) → восстановить AP (§3.1, с проверкой activated+IPv4)
      │     → страница снова доступна после переподключения к AP, ввод заново
      └─ helper crash в середине → (NM доводит активацию) → restart helper → startup-сверка с NM (§3)
```

### 5.1. HTTP API и Web UI (без системы управления операциями)

- Страница отправляет POST connect и показывает «устройство пытается подключиться к выбранной сети; страница может отключиться».
- **Единый контракт — асинхронный**: `POST /api/v1/wifi/connect` возвращает `202 Accepted` сразу после принятия попытки helper в фоне; API не ждёт завершения подключения к Wi-Fi (при переключении единственного радио соединение оборвётся в любом случае — и при успехе, когда AP гаснет). Если попытка уже выполняется, API отвечает `409 Conflict`. UI не использует polling и не получает историю операций; результат пользователь определяет по текущему состоянию устройства (AP/домашняя сеть) и при необходимости читает `GET /status` с фактическим состоянием NM.
- При неудаче helper восстанавливает AP (§3.1); пользователь по понятной инструкции на странице переподключается к Setup AP, открывает страницу заново и повторяет ввод. Успех пользователь видит по исчезновению AP и доступности устройства в домашней сети.
- `GET /status` остаётся дешёвым чтением текущих фактов из NM через helper (активен ли AP / есть ли рабочий профиль) — это не operation polling и не создаёт состояния.

## 6. Список удаления / упрощения / сохранения

**Удалить полностью:** `helper/ledger/` (8 файлов), зависимость `better-sqlite3`, `OperationTracker`, `OperationCompletionHandler`, `SetupStateMachine` (как класс), epoch/get-identity из protocol v2, `confirm_guard`/tombstone/retention таблицы, provisioning identity-файлов, `protected-file.js` как отдельный механизм (остаётся umask+assert каталога), `MockHelper` legacy-путь при переходе на единственный wire-формат.

**Объединить:** `NetworkManagerAdapter`-интерфейс + UnixSocket-адаптер + фабрика → один модуль клиента helper и один D-Bus/mock адаптер внутри helper; `HelperClient`+`UnixSocketClient` остаются, но без epoch-fetch.

**Переписать:** `helper-service.js` (фоновый tryConnect под in-memory mutex вместо ledger lifecycle), `helper-protocol.js` (простой envelope), `api-server.js` (connect сразу возвращает `202` после принятия попытки helper и не ждёт Wi-Fi; занятость → `409`; status читает факты из NM; убрать tracker-вызовы), `helper-entry.js` (без state dir/ledger), `web/app.js` (после обрыва соединения — подсказка переподключиться к AP и прочитать результат).

**Оставить без изменений:** unix-socket-server + native peercred + build-native, session-manager, wifi-credentials, listener-binding, rate-limiter, frame codec, systemd-артефакты (когда появятся).

**Тесты удалить:** `test/unit/operation-ledger.test.js` целиком; ledger-части в `unix-socket-protocol.test.js` (переделать под простой envelope и in-memory mutex попытки). **Переписать:** `operation-completion-handler.test.js`, `state-machine.test.js` (удалить вместе с классами), integration-mock под новый flow «connect возвращает терминальный результат, при неудаче AP снова доступен (mock это эмулирует)». **Новые проверки:** startup-сверка с «висящим» temp-профилем (mock NM с предустановленным профилем, прошедшим тройную сверку; и негативный случай — похожий пользовательский профиль не удаляется), неудачная попытка не удаляет и не меняет существующие пользовательские профили, успешная оставляет их нетронутыми, восстановление AP проверяется по activated+IPv4, а не по факту вызова ActivateConnection.

## 7. Риски упрощения и предотвращение

| Риск | Снижение |
|---|---|
| Helper crash между AddConnection и Delete(temp) оставит временный профиль с PSK на диске | Startup-сверка удаляет неактивированные temp-профили только после тройной сверки; при VOLATILE профиль NM сам удаляет при деактивации/перезапуске NM; персистентный вариант — root-only keyfile NM |
| Активация нового профиля на единственном радио рвёт AP раньше результата | Это уже заложено в UX Stage 2; при неудаче helper восстанавливает AP процедурой §3.1 с проверкой activated+IPv4 и ограниченными повторами при ошибке самой реактивации |
| Двойной submit/повторный запрос во время попытки | In-memory mutex в helper: вторая попытка → `409` до завершения первой; после завершения/restart это новая попытка с новым вводом пароля |
| NM API детали (volatile-флаги, коды ошибок активации) отличаются на целевом NM 1.52 | Обязательный spike на тестовом Pi до переписывания: создать/активировать/удалить профиль вручную через D-Bus/nmcli в тестовом окне, зафиксировать поведение; архитектуру не строить на непроверенных флагах |
| Потеря идемпотентности между restart ради «успешного» профиля, который не успел очиститься от AP | Startup-сверка по текущим фактам NM: activated temp (тройная сверка) сделать постоянным, неактивный — удалить и восстановить AP. После перезагрузки устройства история попытки не восстанавливается и не утверждается — только текущие профили/подключения |
| Гонка при перезапуске API процесса | API ничего durable не хранит; состояние всегда читается из helper/NM |

## 8. Поэтапный план перехода

1. **Spike на Pi (отдельное согласованное окно):** проверить D-Bus сценарий §3 на реальном NM 1.52.1: AddConnection2 с VOLATILE/IN_MEMORY (доступность флагов, поведение при деактивации и перезапуске NM, промоушн в постоянный), temp-профиль, активация с верным/неверным паролем, получение IPv4, удаление, повторная активация AP с проверкой. Зафиксировать расхождения с §3; если VOLATILE недоступен — зафиксировать TO_DISK-вариант.
2. **Новый helper-сценарий за флагом:** реализовать D-Bus адаптер + tryConnect в helper рядом со старым путём, mock-режим для тестов; protocol упростить в той же итерации вместе с client.
3. **API/web:** асинхронный connect (`202` о принятии, `409` при занятости), status из NM-фактов, удалить tracker/handler/state machine.
4. **Удаление:** `helper/ledger/`, `better-sqlite3`, epoch/infrastructure; переписать тесты по §6.
5. **Документы:** обновить `STAGE2_SPEC.md` и заменить контракт Stage 2.2.3.1 новым коротким контрактом упрощённой архитектуры; ledger-тесты удалить.

## 9. Влияние на тесты и контракты

- `STAGE2_2_3_1_OPERATION_CONTRACTS.md` целиком заменяется коротким контрактом последовательной попытки (intent/applying/epoch/tombstones/HMAC исчезают как сущности).
- `STAGE2_SPEC.md` §5–§8, §13–§14 переписываются под §4–§5 настоящего предложения; требования про durable ledger, protocol v2 с epoch и двухфазный Factory Reset изымаются (Factory Reset — отдельная будущая задача без epoch-инфраструктуры).
- Существующие тесты: ledger/protocol-v2 тесты удаляются/переписываются (§6); SO_PEERCRED и socket security тесты сохраняются как есть; session/credentials/listener тесты — без изменений.

## 10. Ответ на главный вопрос

**Да.** Настройка Wi-Fi заменяется простым последовательным сценарием в helper поверх штатного NM D-Bus API без SQLite и без собственной системы управления операциями: NM сам хранит профили (включая пароль в root-only keyfile) и состояние активации, поэтому durable-журнал не нужен — текущее состояние всегда перечитывается из NM (истории операций NM не хранит — ни после restart helper, ни после перезагрузки), временный профиль опознаётся тройной сверкой (префикс с UUID попытки + `connection.uuid` + тип wireless, при живой попытке — точный UUID и SSID), существующие пользовательские профили никогда автоматически не удаляются, а неудача завершается удалением temp-профиля и проверяемым восстановлением AP (§3.1), сохраняя пользователю возможность повторной настройки. Единственное, что теряется осознанно: durable идемпотентность по operationId между restart helper (после crash в середине попытки пользователь просто вводит пароль заново — это не деградация UX сценария первичной настройки) и семантика `unknown` как долговечного состояния (остаётся transient-ответом). Привилегированный helper + SO_PEERCRED socket, session-токены, валидация и rate-limit при этом сохраняются.

## 11. Архитектурные решения, предлагаемые к утверждению

1. **Удаляемые подсистемы:** SQLite Operation Ledger со всеми таблицами, HMAC keyring/fingerprints, deviceEpoch и identity-manifests, reset journal infrastructure, tombstones/retention, durable intent/applying/outcome, operation tracker/completion handler в API, workflow state machine как класс, epoch в protocol v2. `better-sqlite3` удаляется из зависимостей.
2. **Остающиеся компоненты:** web/API с session и валидацией, привилегированный helper, Unix socket с SO_PEERCRED и UID/GID allowlists, один последовательный сценарий попытки подключения, D-Bus клиент NM в helper (mock-режим для тестов).
3. **Попытка подключения:** helper под in-memory mutex запускает попытку в фоне и сразу возвращает `202` (занято → `409`); создать temp-профиль (предпочтительно VOLATILE через AddConnection2, если spike на NM 1.52.1 подтвердит; иначе обычный с последующим удалением) с UUID попытки в `connection.id` (`miroli-setup-<uuid>`), `connection.uuid` и необязательным маркером `connection.user-data`; активировать; ждать activated+IPv4 не более ~30 с. Успех → профиль становится постоянным. Неудача → удалить только подтверждённый тройной сверкой temp-профиль. Признаки идентификации — не криптографическое доказательство владения и не security boundary.
4. **Возврат Setup AP:** ответственность — helper (не HTTP): startup-сверка, завершение неудачной попытки и сигналы NM (§3.2); после неудачи helper повторно активирует AP и проверяет activated + IPv4; ограниченные повторы при ошибке реактивации, далее — нормализованная ошибка в stdout/stderr (systemd journal, без собственного журнала) и безопасное бездействие до provisioning/физического доступа владельца. Существующие пользовательские профили автоматически не удаляются никогда. Будущий systemd unit helper (после NM, restart on-failure) — необходимая часть реализации, сейчас отсутствует.
5. **Перезапуски:** restart helper — разовая сверка текущих профилей/подключений NM (activated temp = успех, неактивный = удалить → AP). Restart NM и перезагрузка устройства — оценка заново по текущим профилям; история незавершённой операции не восстанавливается и не утверждается. Вход в настройку после перезагрузки без рабочего профиля — существующий provisioning-триггер продукта.
6. **Данные в NetworkManager:** профили (root-only keyfiles для персистентных), в т.ч. пароль домашнего Wi-Fi — только там; сервис собственной копии секретов и журнала операций не хранит.
7. **Сознательно не реализуется:** durable идемпотентность по operationId между restart, долговечное состояние `unknown`, история попыток, автоматическое удаление/изменение пользовательских профилей, мгновенный синхронный результат connect по HTTP (только `202` о принятии; исход пользователь видит по доступности AP/домашней сети).
