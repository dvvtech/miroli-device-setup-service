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
| SQLite + `better-sqlite3` (native dep) | `helper/ledger/ledger-database.js`, `ledger-schema.js`; зависимость в `package.json` | Durable состояние операций при crash helper/API | **Удалить.** NM сам является durable хранилищем профилей и состояния активации (см. §4). Потеря уникальной пользы SQLite: никакой информации, не выводимой из NM + факта «setup AP активен/нет» |
| Operation ledger (operations/connect_slot/meta) | `operation-ledger.js` (~500 строк), `ledger-repository.js` | Идемпотентность по operationId между restart, единственный connect slot | **Удалить.** Дедупликация нужна только внутри одного живого запроса: in-memory mutex «одна попытка за раз» в helper + запрет второй параллельной попытки (`409`). После crash пользователь вводит пароль заново — это новая логическая попытка, идемпотентность не теряется по смыслу |
| Operation state machine (accepted/starting/in_progress/completed/failed/unknown) | ledger + `helper-service.js` | Корректная семантика неоднозначных исходов | **Свернуть** до результата одного последовательного вызова: `connected` / `failed(code)` / `unknown` только как transient-ответ polling внутри попытки, без durable записи |
| Durable intent/applying/outcome | `operation-ledger.js` lifecycle, `resource_changes` | Гарантия «не повторить D-Bus вслепую после crash» | **Удалить.** Гарантию даёт сам NM: после restart состояние читается из NM (`ActiveConnection`, список профилей), а не из нашего журнала. Blind retry не нужен, потому что исход всегда можно перечитать у NM |
| Rollback + resource ownership proof | ledger rollback, `inspectResourceState`-контракт | Запрет трогать чужие профили | **Заменить простым правилом**: трогаем только профиль, созданный этой попыткой (известный connection path/UUID + префикс connection.id), и только если он не активирован успешно. Никакого optimistic-concurrency доказательства не нужно — чужое не находится в нашем списке кандидатов по построению |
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

- **Создание временного профиля**: `Settings.AddConnection(settings)` создаёт профиль (по умолчанию персистентно, keyfile в `/etc/NetworkManager/system-connections` или `/run` для volatile) и возвращает object path; `connection.id` задаётся нами — префикс `miroli-setup-attempt-` даёт однозначную маркировку именно наших временных профилей. Для существовавшего домашнего профиля ничего менять не требуется.
- **Проверка credentials без уничтожения рабочей конфигурации**: старый профиль не трогается и не удаляется до успеха. Активация нового: `NetworkManager.ActivateConnection(connPath, devicePath, "/")` возвращает ActiveConnection; ожидание её `State` (activated=2) или `failed` + проверка `Ip4Config` (наличие адреса). Пока идёт активация, старый профиль не активен (одно радио), но его конфигурация на диске цела.
- **Неудача (неверный пароль, нет IP)**: ActiveConnectionState → deactivated с причиной; временный профиль удаляется `Connection.Delete`; AP-профиль повторно активируется тем же `ActivateConnection` — пользователь снова видит setup AP и страницу настройки. Потерять возможность повторной настройки нельзя, пока AP-профиль сохранён в NM и helper жив.
- **Успех**: активированный временный профиль переименовывается/становится постоянным (тот же объект, просто оставляем его и меняем `connection.id` на стабильный домашний), старый домашний профиль удаляется в этот момент (или отключается autoconnect — решает политика, см. §7), AP выключается деактивацией.
- **Restart в середине попытки**: NM как демон продолжает/завершает активацию независимо от helper. После restart helper по списку профилей NM находит `miroli-setup-attempt-*`: если он активен и activated с IPv4 — попытка фактически успешна, завершаем её как успех; если нет — удаляем временный профиль, активируем AP. Журнал не нужен: NM — источник истины, а префикс имени — доказательство владения.
- **Пароль**: хранит NM в своём root-only keyfile профиля; сервис свою копию не создаёт (это и было требование Stage 2 §6).

Открытый вопрос для проверки на Pi: флаги volatile/unsaved у `AddConnection2` в конкретной версии NM — если недоступны, схема «создать → при неудаче удалить» всё равно работает, просто временный профиль короткий период существует на диске (root-only, как и любой профиль NM).

## 4. Предлагаемая минимальная архитектура

```
Телефон ──AP──► web/API (непривилег.) ──Unix socket (SO_PEERCRED)──► helper (root)
                 │  session, валидация, rate limit                    │  один последовательный
                 │  GET /status ← читает факты из NM через helper     │  сценарий tryConnect():
                 │                                                     │  1. снять список профилей, найти старые attempt-*
                 │                                                     │  2. AddConnection(temp, id=miroli-setup-attempt-<rand>)
                 │                                                     │  3. ActivateConnection(temp, wlan0)
                 │                                                     │  4. ждать activated+IPv4 (таймаут ~30с, опрос)
                 │                                                     │    ├─ успех: переименовать в постоянный,
                 │                                                     │    │        удалить старый домашний, AP off
                 │                                                     │    └─ неудача: Delete(temp), Activate(AP)
                 └─ ответ пользователю: connected / failed(code) / unknown-таймаут (страница всё равно оборвётся)
Startup helper: убрать висящие attempt-* профили (не activated) → поднять AP, если рабочего профиля нет.
```

Компоненты после упрощения: web/API + session + валидация (без изменений по сути), helper service (один сценарий + status/scan/getStatus), D-Bus клиент NM внутри helper, mock-режим адаптера env-переключателем для тестов, Unix transport как есть. Удаляются: вся папка `helper/ledger/`, `better-sqlite3`, protocol v2 epoch envelope (возврат к requestId-only), tracker/completion handler, workflow state machine как класс, HMAC/epoch/tombstones/reset-инфраструктура.

`unknown` сохраняется только как честный ответ «попытка прервалась, исход смотри в NM через status после переподключения к AP» — без durable записи и без автоматического повтора.

## 5. Схема нового процесса

```
Владелец → AP → страница → session → выбор сети+пароль
  → helper.tryConnect():
      старый attempt-профиль? удалить (не активирован)
      создать temp-профиль → активировать → poll ActiveConnection (≤30с)
      ├─ activated+IPv4 → постоянный профиль, старый домашний удалить, AP off → NORMAL
      ├─ failed/timeout → Delete(temp) → Activate(AP) → RECOVERY-view: страница снова доступна, ввод заново
      └─ helper crash в середине → (NM доводит активацию) → restart helper → startup-сверка с NM (см. §4)
```

## 6. Список удаления / упрощения / сохранения

**Удалить полностью:** `helper/ledger/` (8 файлов), зависимость `better-sqlite3`, `OperationTracker`, `OperationCompletionHandler`, `SetupStateMachine` (как класс), epoch/get-identity из protocol v2, `confirm_guard`/tombstone/retention таблицы, provisioning identity-файлов, `protected-file.js` как отдельный механизм (остаётся umask+assert каталога), `MockHelper` legacy-путь при переходе на единственный wire-формат.

**Объединить:** `NetworkManagerAdapter`-интерфейс + UnixSocket-адаптер + фабрика → один модуль клиента helper и один D-Bus/mock адаптер внутри helper; `HelperClient`+`UnixSocketClient` остаются, но без epoch-fetch.

**Переписать:** `helper-service.js` (последовательный tryConnect вместо ledger lifecycle), `helper-protocol.js` (простой envelope), `api-server.js` (connect синхронно ждёт helper-результат ограниченное время; status читает факты из NM; убрать tracker-вызовы), `helper-entry.js` (без state dir/ledger), `web/app.js` (после обрыва соединения — подсказка переподключиться к AP и прочитать результат).

**Оставить без изменений:** unix-socket-server + native peercred + build-native, session-manager, wifi-credentials, listener-binding, rate-limiter, frame codec, systemd-артефакты (когда появятся).

**Тесты удалить:** `test/unit/operation-ledger.test.js` целиком; ledger-части в `unix-socket-protocol.test.js` (переделать под простой envelope и in-memory mutex попытки). **Переписать:** `operation-completion-handler.test.js`, `state-machine.test.js` (удалить вместе с классами), integration-mock под новый flow «connect возвращает терминальный результат, при неудаче AP снова доступен (mock это эмулирует)». **Новые проверки:** startup-сверка с «висящим» attempt-профилем (mock NM с предустановленным temp-профилем), неудачная попытка не удаляет старый домашний профиль (assert по mock-состоянию), успешная — удаляет/заменяет его.

## 7. Риски упрощения и предотвращение

| Риск | Снижение |
|---|---|
| Helper crash между AddConnection и Delete(temp) оставит временный профиль с PSK на диске | Startup-сверка удаляет неактивированные `miroli-setup-attempt-*`; профиль и так root-only keyfile NM |
| Активация нового профиля на единственном радио рвёт AP раньше результата | Это уже заложено в UX Stage 2; при неудаче helper сам реактивирует AP — страница возвращается без действий пользователя |
| Двойной submit/повторный запрос во время попытки | In-memory mutex в helper: вторая попытка → `409` до завершения первой; после завершения/restart это новая попытка с новым вводом пароля |
| NM API детали (volatile-флаги, коды ошибок активации) отличаются на целевом NM 1.52 | Обязательный spike на тестовом Pi до переписывания: создать/активировать/удалить профиль вручную через D-Bus/nmcli в тестовом окне, зафиксировать поведение; архитектуру не строить на непроверенных флагах |
| Потеря идемпотентности между restart ради «успешного» профиля, который не успел очиститься от AP | Startup-сверка: activated temp-профиль превратить в постоянный (это успех), неактивный — удалить и поднять AP |
| Гонка при перезапуске API процесса | API ничего durable не хранит; состояние всегда читается из helper/NM |

## 8. Поэтапный план перехода

1. **Spike на Pi (отдельное согласованное окно):** проверить D-Bus сценарий §3 на реальном NM: temp-профиль, активация с верным/неверным паролем, получение IPv4, удаление, повторная активация AP. Зафиксировать расхождения с §3.
2. **Новый helper-сценарий за флагом:** реализовать D-Bus адаптер + tryConnect в helper рядом со старым путём, mock-режим для тестов; protocol упростить синхронно с client.
3. **API/web:** синхронный connect-ответ, status из NM-фактов, удалить tracker/handler/state machine.
4. **Удаление:** `helper/ledger/`, `better-sqlite3`, epoch/infrastructure; переписать тесты по §6.
5. **Документы:** обновить `STAGE2_SPEC.md` и заменить контракт Stage 2.2.3.1 новым коротким контрактом упрощённой архитектуры; ledger-тесты удалить.

## 9. Влияние на тесты и контракты

- `STAGE2_2_3_1_OPERATION_CONTRACTS.md` целиком заменяется коротким контрактом последовательной попытки (intent/applying/epoch/tombstones/HMAC исчезают как сущности).
- `STAGE2_SPEC.md` §5–§8, §13–§14 переписываются под §4–§5 настоящего предложения; требования про durable ledger, protocol v2 с epoch и двухфазный Factory Reset изымаются (Factory Reset — отдельная будущая задача без epoch-инфраструктуры).
- Существующие тесты: ledger/protocol-v2 тесты удаляются/переписываются (§6); SO_PEERCRED и socket security тесты сохраняются как есть; session/credentials/listener тесты — без изменений.

## 10. Ответ на главный вопрос

**Да.** Настройка Wi-Fi заменяется простым последовательным сценарием в helper поверх штатного NM D-Bus API без SQLite и без собственной системы управления операциями: NM сам хранит профили (включая пароль в root-only keyfile) и состояние активации, поэтому durable-журнал не нужен — исход всегда перечитывается из NM, временный профиль опознаётся нами по префиксу `connection.id`, а неудача завершается удалением temp-профиля и повторной активацией AP, сохраняя пользователю возможность повторной настройки. Единственное, что теряется осознанно: durable идемпотентность по operationId между restart helper (после crash в середине попытки пользователь просто вводит пароль заново — это не деградация UX сценария первичной настройки) и семантика `unknown` как долговечного состояния (остаётся transient-ответом). Привилегированный helper + SO_PEERCRED socket, session-токены, валидация и rate-limit при этом сохраняются.
