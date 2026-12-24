# Gate 3 — Stage 4: аудит сквозного сценария перед deployment

Read-only аудит. Код не изменялся, коммитов нет, SSH/радио/NM на устройстве не затрагивались.

## 1. Общий вердикт: **PASS WITH FINDINGS**

Главный сквозной путь (frontend → Web API → Unix socket → Helper → `TryConnector.run()` →
terminal outcome через существующий `get-status` → Web reconciliation → frontend) по
production-коду корректен: ложного `CONNECTED` в основном пути не найдено, `recovery_failed`
fail-closed на обоих слоях, неоднозначный исход не трактуется как успех.

Блокеров уровня «ложный CONNECTED / retry после `recovery_failed` в штатном пути» нет.
Есть находки средней и низкой серьёзности (раздел 6), прежде всего: неполное adoption
состояния после перезапуска Web (кроме `recovery_failed`), полная потеря состояния при
перезапуске Helper, отсутствие deadline у D-Bus-вызовов внутри AP recovery, игнорирование
frontend outcome `failed` без outage, а также то, что Linux-only integration-тесты на этом
хосте (Windows) не выполнялись, а systemd-юниты остались в Stage-1 конфигурации.

## 2. Схема полного production flow

Production entrypoints: Web — `src/server/production-main.js` (`runProductionMain` →
`createProductionServer`, адаптер всегда `unix-socket`); Helper — `helper/service/helper-entry.js`
(`MIROLI_NM_ADAPTER=dbus-next` → `NetworkManagerDbusAdapter({enableTryConnect, setupAp})`).

1. Frontend (`web/app.js:startSession`): `GET /api/v1/bootstrap` → `POST /api/v1/session`
   (cookie, `SetupSessionManager`) → `GET /api/v1/status` → `GET /api/v1/wifi/networks`
   (`refreshNetworks` → `adapter.scanWifi()` через Helper `scan-wifi`).
2. Клик Connect (`app.js` connect handler): `POST /api/v1/wifi/connect`
   {ssid, password?, security}.
3. Web (`src/server/api-server.js`, POST handler): rate limit → radio gate → валидация
   credentials → guard `lastConnectOutcome === "recovery_failed"` → `adapter.tryConnect()`
   (`UnixSocketNetworkManagerAdapter` → `HelperClient` → `UnixSocketClient`, wire v2,
   `deviceEpoch: null`) → HelperService `try-connect` → `NetworkManagerDbusAdapter.tryConnect`.
4. Helper adapter (`helper/network/network-manager-dbus-adapter.js:tryConnect`): синхронно
   проверяет `#currentAttempt/#currentRecovery/#retryBlocked`, инкрементит
   `#connectGeneration`, очищает прошлый outcome, запускает фоновую async-попытку
   (`#verifyApSecurity` по кэшу AP NM → `TryConnector.run()`), возвращает `{accepted:true}` немедленно.
5. Web переводит state machine `CONNECT_REQUESTED → CONNECTING`, бампит локальный
   `connectEpoch`, сбрасывает `activeConnectGeneration/lastConnectOutcome`, стартует bounded
   watch (poll 1s, общий бюджет 75s) и отвечает **202 `{accepted:true}`** — без operation id.
6. `TryConnector.run()` (`helper/network/try-connect.js`): preclean верифицированных temp →
   (1) IN_MEMORY temp → readback-проверка (triple check + security) → (2)(3) activate + ожидание
   Activated+IPv4 по пути/UUID → (4) отдельный TO_DISK permanent → readback security →
   (5)(6) activate permanent + Activated+IPv4 → (7) только затем удаление temp после повторной
   верификации. Общий deadline 30s на каждый D-Bus-вызов (`#call`).
7. Успех: adapter записывает outcome `connected` **только** при `outcome==="connected" && tempDeleted===true`;
   при `tempDeleted===false` — `recovery_failed` + latch `#retryBlocked`, AP вслепую не активируется,
   непроверенный temp не трогается.
8. Ошибка после создания temp: `#recoverAfterFailure` → `restoreSetupAp`
   (`helper/network/setup-ap.js`): сначала проверка доверенного AP-профиля (anchor UUID,
   `/etc/miroli/setup-ap-uuid`) и устройства, затем верифицированное удаление temp, затем
   активация AP по пути с подтверждением Activated+IPv4 (3 попытки × 10s). Только
   `restored:true` → outcome `failed`; любое отклонение/`restored:false` → `recovery_failed`.
9. Web reconciliation (`reconcileConnectOutcome` в `api-server.js`): своего watch-таймера и на
   `GET /api/v1/status`; отбрасывает ответы со stale epoch; привязывается к helper generation;
   `connected → CONNECTED`, `failed → RECOVERY → SETUP_READY`, `recovery_failed → RECOVERY`
   (без SETUP_READY) + `lastConnectOutcome`, что блокирует POST (409).
10. Frontend watcher (`watchConnectionOutcome`, deadline 72s): redirect на
    `https://app.miroli.tech/` — **только** при payload `state==="CONNECTED"`;
    `connectOutcome==="recovery_failed"` — fail-closed сообщение + ручная ссылка, без retry;
    достижимость status после outage — обычная ошибка, разблокировка UI;
    устойчивая недоступность за deadline — ambiguous, ручная ссылка, без авто-redirect.

Файлы ledger (`helper/ledger/*`, `operation-tracker/completion-handler`, `better-sqlite3`)
в production entrypoints не импортируются: `helper-entry.js` без SQLite/state-dir,
`HelperClient` всегда `deviceEpoch:null`. Это мёртвый код репозитория, не production flow.

## 3. Сценарии A–F

### A. Успешное подключение — PASS (с оговоркой F7)
Temp создан/проверен, Activated+IPv4 по temp и по permanent, permanent TO_DISK создан/подтверждён,
temp удалён только последним шагом; `connected` записывается только после полного контракта
(`tempDeleted===true`). Web → CONNECTED только по helper outcome; frontend redirect только при
`state==="CONNECTED"`. Повторные status reconciliation идемпотентны (после terminal outcome
возвращает `true`, состояние не меняется). Покрыто: `try-connect.test` happy path 7 шагов,
`adapter getStatus reports terminal outcome only after full success`, `api-server.test`
full success CONNECTING→CONNECTED, frontend tests 425/547/562.
Оговорка: после успеха Setup AP выключен, поэтому браузер физически не может получить
CONNECTED по status — на реальном радио срабатывает ветка D (ambiguous + ручная ссылка через
72s), авто-redirect достижим только если endpoint остался достижим (mock/колоцированный тест).

### B. Ошибка с успешным восстановлением AP — PASS
`restoreSetupAp`: temp удаляется первым (после проверки предусловий), AP активируется и
подтверждается Activated+IPv4; только тогда helper сообщает `failed`, Web уходит
`RECOVERY → SETUP_READY`, frontend по «reachable again after outage» разблокирует UI, retry
возможен (новый POST проходит state machine из SETUP_READY, helper mutex свободен).
Покрыто: unit `confirmed AP recovery reports failed and retry stays allowed`,
`restore: verified temp deleted first, AP activated and confirmed`, frontend test 450,
api-server test 301 (retry can succeed), e2e wrong-credentials (skip на Windows, см. §5).

### C. Неудачное восстановление AP — PASS по всем вариантам
- `restored:false` → adapter: `restored?.restored===false` → `recovery_failed` + `#retryBlocked`
  (unit test 564). В production-коде `restoreSetupAp` сам `restored:false` не возвращает
  (бросает), но `catch` в `#recoverAfterFailure` конвертирует throw в `{restored:false}`.
- Исключение / rejected Promise из restore → тот же catch → `recovery_failed` (unit test 587;
  отдельная ветка `recovery.then(onOk, onErr)` в адаптере фактически недостижима, т.к.
  `#recoverAfterFailure` никогда не reject-ится, — мёртвый, но безопасный код).
- `tempDeleted===false` на успехе → `recovery_failed`, AP не активируется вслепую (activate
  permanent-connection разорвал бы), непроверенный temp оставлен (unit test 527).
Во всех вариантах: Helper ставит `#retryBlocked` на весь срок жизни процесса, Web остаётся в
RECOVERY, POST → 409 `connect_busy` (guard по `lastConnectOutcome` в Web + latch в Helper),
frontend не делает redirect, retry заблокирован (`connectOutcomeUnknown`), доступна только
ручная ссылка. Покрыто: try-connect tests 527/564/587, api-server test 414, frontend 569/593.

### D. Неоднозначный результат — PASS
Недоступность API никогда не трактуется как успех: watcher различает outage только по
нескольким подряд failed probes, за deadline (72s = 30s попытка + 32s recovery + 10s margin)
показывает ambiguous-сообщение и открывает ручную ссылку, авто-redirect нет. Если позже
(Web internal watch за 75s, или повторный заход) подтвердился CONNECTED — redirect только по
подтверждённому `state==="CONNECTED"`. Покрыто frontend tests 506/625/607.

### E. Перезапуск Web — PARTIAL
- Helper продолжает работу, outcome хранит в памяти и отдаёт через `get-status` — PASS.
- `recovery_failed`: новый Web adoption только этого latch при `generation>0` на первом
  `GET /status` (frontend делает его при init), состояние RECOVERY, POST 409 — PASS, покрыто
  api-server test 465.
- После `connected`: новый Web **не** adopt-ит CONNECTED (adoption-ветка обрабатывает только
  `recovery_failed`); состояние остаётся SETUP_READY, redirect на переоткрытой странице не
  произойдёт. Практически страница после успеха недоступна (AP выключен), но формально
  сценарий «Web перезапущен после connected» не закрыт — находка F2.
- После `failed`: начальное состояние нового Web и так SETUP_READY, функционально retry
  возможен, но `connectOutcome:"failed"` не экспонируется — PASS по поведению, не по букве.
- Во время CONNECTING: попытка продолжается в Helper; новый Web узнает только
  `recovery_failed`. Устаревшие ответы прежних poll-ов отбрасываются по epoch — PASS (test 322).
- Перезапуск самого Helper — см. F3 (состояние теряется полностью; зафиксировано как
  принятое ограничение дизайна, durable storage не предлагается).

### F. Конкурентность и гонки — PASS (с оговоркой по Helper restart)
Два POST: Helper резервирует слот синхронно (`#currentAttempt` ставится в том же тике),
второй получает `connect_busy` → Web 409, epoch/watch первой попытки не трогаются
(ветка busy в catch не бампит epoch). POST во время recovery: слот занят до settlement
recovery (`#currentAttempt` + `#currentRecovery`) → 409. POST после `recovery_failed`:
409 на обоих слоях. Stale poll после новой попытки: epoch-check после await. Поздний
результат предыдущей попытки: helper generation-check в `recordOutcome` + Web
generation-binding. Повторный terminal outcome: идемпотентен (Web не делает round-trip,
когда `lastConnectOutcome` уже применён вне CONNECTING). Расхождение generation при живом
Helper не обнаружено; при перезапуске Helper generation сбрасывается в 0 и Web-watch
зависает до своего deadline (F3).

## 4. Архитектурные инварианты

| Инвариант | Вердикт |
|---|---|
| Helper — отдельный root-процесс | PASS (systemd `User=root`; unit не enabled — deployment) |
| Web без прямого NM D-Bus | PASS (`production-main` всегда unix-socket; dbus-next только в Helper и provisioning-скрипте) |
| Unix socket + SO_PEERCRED | PASS по коду / NOT VERIFIED по runtime на этом хосте (Linux-only тесты skip) |
| Нет новых протоколов/SQLite/ledger/opID/polling API в production flow | PASS (wire v2, переиспользование get-status; ledger — мёртвый код) |
| HTTP 202 = только принятие | PASS |
| CONNECTED только после полного подтверждения | PASS |
| `recovery_failed` блокирует retry на срок жизни Helper | PASS |
| Новый Web восстанавливает блокировку через get-status | PASS (для `recovery_failed`; тесты 465) |
| Обычный `failed` разрешает retry только после подтверждённого восстановления AP | PASS (оговорка F6) |
| Неоднозначный исход никогда не трактуется как успех | PASS |

## 5. Тесты

- Целевые (`try-connect`, `setup-ap`, `frontend-app-flow`, `api-server`): **pass** (76 pass,
  2 skipped — POSIX-only проверки anchor/package на Windows).
- `npm run test:unit`: 197 pass, 0 fail, 6 skipped.
- `npm test`: 222 pass, 0 fail, **26 skipped**.
- `npm run test:integration-helper`: 1 pass, **20 skipped** — весь Linux-only набор
  (SO_PEERCRED native, Unix socket в отдельном процессе, полный HTTP→Unix→Helper→TryConnector
  e2e, wrong-password с восстановлением AP, POST во время recovery) на Windows не выполнялся:
  **NOT VERIFIED в этом окружении**, нужен прогон на Linux перед deployment.
- `node --check` по production JS (production-main, api-server, main, helper-client,
  unix-socket-client, unix-socket adapter, create-adapter, state-machine, session-manager,
  helper-entry/service/unix-socket-server, dbus-adapter, try-connect, setup-ap, nm-dbus-client,
  helper-protocol, web/app.js): PASS.
- `git diff --check`: exit 0.

Пробелы покрытия (не исправлялись в рамках аудита):
1. Web restart во время CONNECTING с последующим `connected`/`failed` adoption (есть только
   `recovery_failed`, api-server test 465).
2. Helper restart: потеря outcome/latch, reset generation (по дизайну не покрыто).
3. Frontend: `connectOutcome:"failed"` без предшествующего outage (F1).
4. Зависание D-Bus-вызова внутри `restoreSetupAp` (F4).
5. `permanentMayRemain`/`permanent_creation_outcome_unknown` на уровне outcome/Web (F5) —
   есть только unit shape ошибки в TryConnector.
6. Одновременные POST строго в один момент на Web-слое (mutex покрыт unit/e2e, e2e — skip).
7. Mock-адаптер не умеет `recovery_failed`/`#retryBlocked` и сообщает `connected` без
   `tempDeleted` — тесты C держатся на кастомных fake-адаптерах, а не на mock (расхождение
   production/mock, F8).

## 6. Находки и потенциальные дефекты

- **F1 (средняя, UX) — frontend игнорирует `connectOutcome:"failed"` без outage.**
  `web/app.js:watchConnectionOutcome` (ветка reachable, строки 192–200) завершает ожидание
  только при `sawOutage` или по deadline. Ошибки до создания temp (например
  `security_mismatch` из фонового `#verifyApSecurity`, preclean/device-not-found) дают helper
  outcome `failed` при живом AP без outage: Web сразу уходит в SETUP_READY, но браузер ждёт
  до 72s deadline, показывая «Подключаемся». Ложного успеха нет; задержка разблокировки и
  неприцельное сообщение пользователю.
- **F2 (средняя) — adoption после перезапуска Web неполная.** `api-server.js:107–118`:
  вне CONNECTING adopt-ится только `recovery_failed`. `connected` после рестарта теряется
  (нет redirect, состояние SETUP_READY), `failed` не экспонируется. Связано: POST-error путь
  (`api-server.js:324–329`) при потере ответа от Helper (акцепт уже произошёл) сбрасывает
  watch и ставит RECOVERY; последующий GET status игнорирует `connected/failed` — terminal
  outcome теряется до следующего POST (вероятность низкая: Helper отвечает accepted синхронно).
- **F3 (средняя, принятое ограничение) — перезапуск Helper.** `#connectGeneration`,
  `#lastConnectOutcome`, `#retryBlocked`, `#currentAttempt` — только память процесса
  (`network-manager-dbus-adapter.js:75–83`). После рестарта: latch `recovery_failed` снят,
  поколение сброшено в 0 (Web watch в CONNECTING упирается в generation mismatch до 75s
  deadline), in-flight попытка осирочена в NM (IN_MEMORY temp и возможный TO_DISK permanent
  остаются; `reconcileStartup` в `setup-ap.js:223` реализован, но в `helper-entry.js:38–40`
  не подключён — отложен отдельной задачей). Preclean следующей попытки удалит leftover temp,
  но только если пользователь сможет открыть страницу при живом AP.
- **F4 (средняя) — recovery без deadline на D-Bus.** `TryConnector.#call` ограничивает каждый
  вызов общим дедлайном, а `restoreSetupAp`/`waitForApActivated` (`setup-ap.js`) — нет:
  deadline проверяется только между poll-ами. Зависший вызов `getProfileSettings`/
  `deleteConnection`/`activateConnection`/`getActiveConnection` может повесить
  `#recoverAfterFailure` навсегда: `#currentAttempt` не освободится, terminal outcome не
  запишется, Web-watch истечёт (CONNECTING), frontend уйдёт в ambiguous, POST — вечный 409.
  Реальный timeout dbus-next в этом аудите не верифицирован (нет Linux/NM).
- **F5 (низкая–средняя) — permanent-кандидат может остаться невидимо.** Ошибки
  `permanent_candidate_cleanup_failed` и `permanent_creation_outcome_unknown`
  (`try-connect.js:320–340, 451–475`, `permanentMayRemain:true`) имеют tempPath, поэтому
  recovery восстанавливает AP и adapter записывает обычный `failed`: retry разрешён, а
  autoconnect-permanent профиль может остаться в NM (влияет на следующую попытку/загрузку).
  Флаги не доходят до outcome/Web.
- **F6 (низкая, хрупкость контракта) — `failed` по умолчанию.** Adapter трактует всё, кроме
  явного `restored===false`, как успех recovery (`network-manager-dbus-adapter.js:248`), а при
  отсутствии tempPath/`setupAp` записывает `failed` без проверки AP (строка 245). Сегодня это
  безопасно только из-за инварианта «до temp AP не трогается» и того, что production
  `restoreSetupAp` не возвращает `false`; при цепочке F3 (preclean удалил активный leftover
  temp, затем ошибка) возможен `failed`/SETUP_READY без восстановленного AP.
- **F7 (низкая, UX-ожидание) — авто-redirect при успехе недостижим по Setup AP.** См. A/D:
  корректно «только при CONNECTED», но фактически пользователю достаётся ambiguous-ветка с
  ручной ссылкой через 72s. Плюс Web-frontend deadline расходятся (75s vs 72s): outcome,
  пришедший в окно 72–75s, Web применит, но браузер уже залатчен в ambiguous.
- **F8 (низкая) — расхождение mock/production.** `MockNetworkManagerAdapter` возвращает
  `connected` без `tempDeleted` и засчитывает его как успех; `recovery_failed` mock не
  выражает. Production-main всегда unix-socket, поэтому на deployment не влияет; влияет на
  доказательность тестов, использующих только mock.
- **F9 (deployment) — systemd-юниты Stage-1.** `miroli-helper.service` сознательно не ставит
  `MIROLI_ENABLE_TRY_CONNECT=1` (строки 14–15), web-гейты по умолчанию выключены,
  `Restart=no`, `[Install]` нет. С юнитами как есть connect работать не будет
  (423/`radio_mutations_disabled`, listener не встанет). Назначение env/гейтов и enablement —
  отдельное deployment-решение; на Pi не верифицировалось (SSH запрещён аудитом).

## 7. Риски перезапуска

- **Web**: состояние сбрасывается в начальное (SETUP_READY при setupMode). Восстанавливается
  только `recovery_failed`-latch (по первому GET status). `connected` теряется (F2); сессия
  браузера тоже теряется (новый bootstrap). Watch-таймер умирает вместе с процессом.
- **Helper**: теряется всё in-memory состояние (F3): блокировка retry, terminal outcome,
  поколение, идёт ли попытка. Попытка, оборванная рестартом Helper, остаётся в NM как есть;
  автоматической реконсиляции при старте нет (`reconcileStartup` не подключён). Повторный
  старт Helper при живом Web с `activeConnectGeneration>0` даёт mismatch до истечения watch.

## 8. Рекомендации для следующего этапа (без исправлений в этом аудите)

1. Прогнать Linux-only набор (`test:integration-helper`, полный e2e) на Linux-хосте/CI до
   deployment; зафиксировать результат.
2. Решить по F1/F2: frontend — завершать watch по `connectOutcome:"failed"` без outage;
   Web — расширить adoption на `connected` (с generation-привязкой) либо явно
   задокументировать, что reconnect-после-рестарта не обязан восстанавливать успех.
3. Подключить или явно отложить `reconcileStartup` в `helper-entry` (F3) и решить судьбу
   generation-reset (как минимум — не wedging Web-watch до deadline).
4. Добавить deadline-обёртку вокруг D-Bus-вызовов в AP recovery по образцу `TryConnector.#call`
   (F4) и тест на зависший вызов.
5. Пробросить `permanentMayRemain`/unknown-outcome в outcome или запретить retry при этих
   флагах (F5); ужесточить трактовку recovery-результата (F6).
6. Подготовить deployment-конфигурацию: env-гейты (`MIROLI_ENABLE_TRY_CONNECT=1`,
   `MIROLI_LISTENER_GATE/SETUP_MODE/RADIO_GATE=1` в web.env), anchor UUID provisioning,
   решение по `Restart=` и enablement юнитов (F9); убрать или изолировать мёртвый ledger-код
   при упаковке артефакта.
7. Согласовать с UX фактический happy-path: ручная ссылка после ambiguous-окна (F7), а не
   авто-redirect, и выровнять frontend/Web deadlines.

## 9. Git status и неизменность исходников

До создания этого отчёта рабочее дерево было чистым (`git status --porcelain` пуст, HEAD —
`a2af3b4`). Изменений исходников, коммитов и push аудитом не выполнялось; единственный новый
файл — этот отчёт (`gate3-stage4-audit-report.md`, untracked). Проверка неизменности
остальных файлов — повторным `git status --porcelain` при ревью.

**Остановка: deployment и любые действия на Raspberry Pi — только после отдельного согласования.**
