# Stage 2.2.3.1 — Operation Contracts

## Назначение и границы

Документ фиксирует контракт логических операций перед реализацией SQLite Operation Ledger. Это целевая спецификация следующего этапа, а не описание уже работающей функции. Сейчас нет ledger, стабильного клиентского `operationId`, operation-level idempotency, rollback status или реального NetworkManager adapter. Runtime-код не меняется.

Владелец операции — helper: он единственный принимает решение о side effect, хранит authoritative state и отвечает за дедупликацию. HTTP API передаёт идентификатор и читает состояние. Это разделение необходимо, потому что helper находится рядом с NetworkManager и переживает потерю отдельного HTTP/socket ответа. Для настоящего NetworkManager запись в SQLite не может атомарно охватить внешний D-Bus side effect; после crash между вызовом NM и записью результата требуется reconciliation, а не повтор команды.

## 1. Идентификаторы

### `operationId`

- UUID v4, создаётся клиентом до первой отправки логической connect-команды.
- Клиент сохраняет тот же ID до получения достоверного результата и использует его при повторе HTTP запроса. После переподключения socket ID также остаётся прежним.
- API передаёт его в helper. Helper использует его как ключ записи операции и возвращает его в каждом статусе/результате.
- Рекомендуемое wire/API представление — стандартная строка UUID `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`, где `y` — `8`, `9`, `a` или `b`. При валидации разрешить hex в любом регистре, затем нормализовать UUID в lowercase перед lookup/fingerprint; не принимать пробелы, braces, URN и частичные UUID.
- Один operationId означает одну операцию одного типа с одним набором входных параметров. После удаления полного результата helper хранит бессрочный минимальный tombstone с operationId; этот ID никогда не становится новым разрешением на side effect. Изменённые параметры требуют нового ID.

### `requestId`

- UUID v4, создаётся `UnixSocketClient` отдельно для каждого конкретного socket exchange. Каждый новый обмен, включая безопасный retry status/повтора логической операции, получает новый requestId.
- Используется исключительно для сопоставления одного ответа с одним transport request и для короткоживущей защиты от повторной доставки одинакового frame.
- Не является ключом сетевого side effect, не переживает повтор HTTP запроса и не заменяет operationId.
- Валидация UUID и нормализация такая же, как для operationId. Ответ обязан содержать ровно тот нормализованный requestId, который был в запросе.

Transport replay cache может оставаться коротким и ограниченным, но operation-level дедупликация не зависит от него. Один и тот же operationId с разными requestId должен вернуть одну запись и не запускать второй side effect.

## 2. Канонизация входа и idempotency

Для connect fingerprint — `HMAC-SHA-256(K, canonicalBytes)`, где K — отдельный секретный ключ helper, не хранящийся в SQLite. Ключ должен иметь права только helper и сохраняться между обычными перезапусками. Потеря/ротация ключа при наличии незавершённых записей делает их сопоставление недоказуемым: такие записи становятся `unknown`, side effect не повторяется.

Каноническая структура connect задаётся версией `connect-fingerprint-v1` и включает тип операции и поля в фиксированном порядке: `operationId` в lowercase, `ssid`, `password`. Канонизация не меняет строку SSID/password (не trim и не Unicode-normalize); поля уже прошли обычную валидацию credentials. Кодирование — UTF-8 JSON с фиксированным порядком полей и без пробелов либо эквивалентная однозначная length-prefixed кодировка. Версия и тип включаются в HMAC-вход, чтобы исключить межоперационные совпадения. Сравнение HMAC выполняется constant-time.

В SQLite записывается только HMAC fingerprint, никогда пароль/PSK и никакая другая открытая копия секрета. Обычный несекретный хеш password запрещён: он допускает перебор слабых паролей. Fingerprint и ключ не включаются в HTTP/socket ответы или логи. Не включать в логи сырое тело запроса.

| Сценарий | Контракт |
|---|---|
| Новый operationId | Helper в транзакции проверяет глобальный lock устройства и сохраняет `accepted`; только после успешного commit разрешено продолжать к side effect. |
| Тот же ID, тот же fingerprint | Вернуть текущую authoritative запись. `accepted/starting/in_progress/unknown` не создают новую операцию; `completed/failed` возвращают тот же терминальный результат. |
| Тот же ID, другой fingerprint или тип операции | `409 idempotency_conflict`; исходная запись не меняется, side effect не вызывается. |
| Два одинаковых запроса одновременно | Уникальность operationId и транзакционная admission сериализуют запросы. Победитель создаёт запись; второй после ожидания возвращает её. Допускается ровно один вызов adapter. |
| HTTP ответ потерян | Повтор с прежним ID возвращает запись. `GET /operations/:operationId` даёт recovery независимо от того, дошёл ли ответ первому клиенту. |
| Socket ответ потерян | API может послать новый socket requestId с прежним operationId. Helper возвращает запись, второй connect не запускается. |
| Helper перезапущен | Состояние читается из ledger. Незавершённое состояние сверяется с backend; если исход не доказан, оно `unknown`, а команда не повторяется. |
| Результат неоднозначен | Не запускать повторный side effect автоматически. Сохранить `unknown`, пока reconciliation не докажет терминальный результат или активную операцию. |

Разные operationId при наличии активной connect операции не создают параллельный connect: вернуть `409 operation_in_progress` и безопасный `activeOperationId`. Состояния `accepted`, `starting`, `in_progress` и `unknown` удерживают единственный device-wide connect lock. Новая connect операция допускается после `failed`; после `completed` требуется завершение/сброс setup workflow, иначе `409 invalid_operation_state`. Переключение уже настроенного устройства на другую сеть не входит в этот контракт.

Ledger недоступен/не открылся/не может выполнить транзакцию — fail closed: не запускать новый side effect и вернуть `503 ledger_unavailable`. Ошибка ledger не считается отказом NetworkManager.

## 3. Состояния connect операции

`failed` разрешён только при подтверждённой терминальной ошибке adapter или при окончательном отказе admission до side effect. Ошибка транспорта и timeout status poll не доказывают провал. `unknown` — состояние знания системы, не ошибка подключения и не терминальное состояние.

| Состояние | Значение | Терминальное | Повтор того же operationId | Поведение после restart helper |
|---|---|---:|---|---|
| `accepted` | Запись и fingerprint зафиксированы; adapter side effect ещё не вызван | Нет | Вернуть `accepted`; процессировать только владельцу записи | Если из атомарного журнала доказано, что вызов не начинался, можно продолжить к `starting`; иначе `unknown` |
| `starting` | Намерение вызвать adapter зафиксировано; вызов мог начаться | Нет | Вернуть текущее состояние, не начинать второй вызов | Всегда начать с reconciliation; если нельзя доказать исход, `unknown` |
| `in_progress` | Backend подтверждает запущенную операцию либо известен native operation handle | Нет | Вернуть `in_progress`; status polling допустим | Восстановить handle и продолжить только status/reconciliation; не вызывать begin заново |
| `completed` | Backend подтвердил успешное подключение и обязательные критерии успеха (в текущем контракте — IPv4) | Да | Вернуть тот же результат | Оставить терминальной записью до retention cleanup |
| `failed` | Backend подтвердил терминальную ошибку/неуспех | Да | Вернуть тот же код результата | Оставить запись до retention cleanup |
| `unknown` | Запись есть, но достоверно определить, применился ли side effect, пока нельзя | Нет | Вернуть `unknown`; не повторять connect/rollback автоматически | Сохранить и повторять только безопасную reconciliation, не side effect |

Допустимые переходы:

```mermaid
stateDiagram-v2
    [*] --> accepted: ledger commit
    accepted --> starting: зафиксировано намерение вызвать adapter
    accepted --> failed: подтверждённый отказ до side effect
    accepted --> unknown: невозможно доказать, выполнялся ли вызов
    starting --> in_progress: backend подтвердил запуск
    starting --> completed: backend сразу подтвердил успех
    starting --> failed: backend подтвердил отказ
    starting --> unknown: crash / неоднозначный результат
    in_progress --> completed: успех и IPv4 подтверждены
    in_progress --> failed: подтверждена терминальная ошибка
    in_progress --> unknown: backend state недоступен или неоднозначен
    unknown --> in_progress: reconciliation доказала продолжающуюся операцию
    unknown --> completed: reconciliation доказала успех
    unknown --> failed: reconciliation доказала терминальный провал
    completed --> [*]
    failed --> [*]
```

Из `completed`/`failed` переходов нет. Timeout polling меняет только результат конкретного ожидания клиента/трекера; он не переводит запись из `in_progress` в `failed`. Переход `unknown` → доказанное состояние возможен через reconciliation, но никогда через слепой повтор side effect.

Обычный процессный restart, сохранение активной HTTP-сессии и состояние state machine API не являются источником истины для операции. API при старте/опросе синхронизируется с helper ledger. Если helper сам не может определить состояние, возвращает `unknown`. Текущая `SetupStateMachine` остаётся workflow-агрегатом; она не должна переопределять состояние отдельной записи.

## 4. Rollback

Rollback — отдельное действие над ресурсами исходного connect operationId; он не меняет `operationId` исходной операции и не считается автоматической частью повторного connect. В ledger rollback хранится внутри записи connect с состоянием и безопасным результатом. GET operation status возвращает и connect, и rollback state.

| Состояние rollback | Значение/правило |
|---|---|
| `not_requested` | Запрос rollback не принят. Начальное состояние. |
| `requested` | Намерение и уникальная admission rollback зафиксированы в ledger. |
| `in_progress` | Adapter подтвердил начало rollback или имеет native handle. |
| `completed` | Требуемое целевое восстановленное состояние подтверждено. Повторы возвращают это состояние. |
| `failed` | Подтверждённая терминальная ошибка rollback. Повтор POST возвращает прежний результат; новый side effect без отдельного recovery решения не запускается. |
| `unknown` | Исход rollback не доказан. Не повторять автоматически. |

Переходы: `not_requested → requested → in_progress → completed|failed|unknown`; `requested → failed|unknown` также допустим, если вызов доказанно не начался либо исход admission неоднозначен. Из `unknown` допускается переход в `in_progress`, `completed` или `failed` только по reconciliation. `completed` и `failed` терминальны.

Endpoint rollback принимает operationId исходного connect. Первая допустимая команда атомарно создаёт `requested`. Одновременный/повторный POST возвращает ту же rollback запись. Rollback допускается только если connect `failed` и helper имеет точный snapshot/идентификатор ресурсов, принадлежащих этой попытке. Connect `completed`, `unknown`, `accepted`, `starting` или `in_progress` даёт `409 invalid_operation_state`; из `unknown` требуется сначала reconciliation. Удалять/изменять чужой или уже используемый домашний профиль нельзя. Успешный rollback не делает исходный connect успешным.

Если helper перезапущен в `requested`/`in_progress`, сначала сверить целевое состояние. Не запускать повторный rollback до доказательства, что первое действие не произошло и повтор безопасен по контракту конкретного adapter. В текущем коде такого adapter контракта нет — реализация блокируется до его определения. Отдельный `rollbackId` для публичного API не нужен: повтор защищает уникальная пара (исходный operationId, rollback action); транспорт всё равно получает новый requestId.

## 5. HTTP API

Все operation endpoints требуют действительную session cookie, существующие Host/Origin проверки и rate limit. JSON body остаётся ограниченным. Пароль принимается только на connect и никогда не возвращается. HTTP endpoint URI остаётся `/api/v1`; это версия HTTP API, отдельная от helper wire protocol.

### `POST /api/v1/wifi/connect`

Header `Idempotency-Key: <operationId UUID v4>`. Body строго `{ "ssid": string, "password": string }`.

- Новая принятая операция: `202 Accepted`, `state: accepted` (либо актуальный более поздний state, если helper успел перейти дальше).
- Повтор с тем же payload: если незавершённая/unknown — `202`; если completed/failed — `200`. ID/state/result всегда совпадают с ledger.
- Тот же ID с другим payload: `409 idempotency_conflict`.
- Другая connect операция при active/unknown lock: `409 operation_in_progress` и `activeOperationId`.
- После completed connect, пока workflow не сброшен: `409 invalid_operation_state`.
- Ledger недоступен до admission: `503 ledger_unavailable`; helper/transport недоступен до подтверждения отправки: `503 helper_unavailable` с `outcome: "not_sent"`. Если запрос мог быть отправлен/принят, `503 helper_unavailable` с `outcome: "unknown"` и тем же operationId. Клиенту предписано сделать GET/retry того же ID, не создавать новый ID.
- Невалидный/missing ID: `400 invalid_request`; тело/credentials невалидны: `400 invalid_ssid|invalid_password|invalid_request`; закрытый radio gate: `423 radio_mutations_disabled`.

Принятие:

```json
{
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "state": "accepted",
  "rollback": { "state": "not_requested" }
}
```

Дубликат завершённой операции:

```json
{
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "state": "completed",
  "ipv4Address": "192.0.2.20",
  "rollback": { "state": "not_requested" }
}
```

Неопределённый ответ transport:

```json
{
  "error": "helper_unavailable",
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "outcome": "unknown",
  "retry": "GET /api/v1/operations/9e6d3ff0-9077-4ea6-9a75-71a90154bf6c"
}
```

Конфликт:

```json
{
  "error": "idempotency_conflict",
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c"
}
```

### `GET /api/v1/operations/:operationId`

`200` для любой существующей записи, включая state `unknown`, с актуальными connect и rollback состояниями. Не запускает connect и не вызывает rollback. Несуществующий или недоступный по истёкшему retention ID даёт `404 operation_unknown`; этот error означает «запись не найдена», а не состояние операции unknown.

```json
{
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "state": "unknown",
  "error": "operation_outcome_unknown",
  "rollback": { "state": "not_requested" },
  "createdAt": "2026-02-14T12:00:00.000Z",
  "updatedAt": "2026-02-14T12:00:03.000Z"
}
```

`operation_outcome_unknown` — статусный marker, не ошибка подключения. Для `completed` возвращается IPv4, если он имеется; для `failed` — только нормализованный подтверждённый код. Никогда не возвращать payload, fingerprint, HMAC или пароль.

### `POST /api/v1/operations/:operationId/rollback`

Без body. Первая разрешённая команда: `202` с `requested`/`in_progress`. Повтор: `202`, пока активен, `200` при completed/failed/unknown; ни один повтор не запускает второй side effect. Несуществующий ID — `404 operation_unknown`; connect не в разрешённом состоянии — `409 invalid_operation_state`; ledger unavailable — `503 ledger_unavailable`; helper transport error — `503 helper_unavailable` с `outcome` по факту отправки. Rollback неизвестного результата не начинается.

```json
{
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "state": "failed",
  "rollback": { "state": "requested" }
}
```

## 6. Unix Socket Protocol

Текущий протокол строго принимает v1 request shape `{version, requestId, operation, payload}` и отклоняет незнакомые поля. V1 `begin-connect` не принимает operationId и helper result не задаёт ledger state. Поэтому для описанного контракта требуется **wire protocol version 2**. Не принимать новый формат как v1 и не пытаться молча угадывать формат по наличию поля.

V2 envelope сохраняет текущую framing и response correlation, но `version: 2`. Для production перехода API/helper должны выпускаться согласованной парой: старый helper ответит `unsupported_version` на v2, старый API не будет отправлять operationId v2 helper. Никакого fallback на v1 `begin-connect` после v2 ошибки/timeout: это могло бы запустить неидемпотентную команду. Если временная mixed-version работа станет обязательной, потребуется отдельный handshake/capability protocol и отдельное решение; сейчас не поддерживать её.

`begin-connect` payload v2:

```json
{
  "version": 2,
  "requestId": "f8db364c-7185-4f34-9915-31a86232f720",
  "operation": "begin-connect",
  "payload": {
    "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
    "ssid": "Example-Home",
    "password": "<передаётся только в транзитном запросе>"
  }
}
```

`operation-status` и rollback уже принимают operationId в v1 payload, но v2 меняет версию и контракт результата; requestId на каждый status/rollback обмен новый.

Ответ остаётся коррелирован транспортным ID и отдаёт operation object:

```json
{
  "version": 2,
  "requestId": "f8db364c-7185-4f34-9915-31a86232f720",
  "ok": true,
  "result": {
    "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
    "state": "in_progress",
    "rollback": { "state": "not_requested" }
  }
}
```

Другой requestId с тем же operationId и payload возвращает тот же operation object. Другой payload для этого operationId возвращает `error.code: idempotency_conflict`. Ошибка status transport не меняет ledger state. Rollback state возвращается через `operation-status`; отдельная команда `rollback-status` не нужна.

## 7. Каталог ошибок

Коды — стабильные machine-readable строки, HTTP и socket error envelope используют одинаковые значения. Socket response код помещается в `error.code`; HTTP использует `{ "error": code, ...context }`. Подтверждённый failure хранится в operation state `failed`; API/transport errors не подменяют его.

| Категория | Код | Значение и HTTP mapping |
|---|---|---|
| Ввод | `invalid_request` | Невалидный JSON, ID, заголовок или форма запроса; HTTP 400 |
| Ввод | `invalid_ssid` | Некорректный SSID; HTTP 400 |
| Ввод | `invalid_password` | Некорректный пароль; HTTP 400 |
| Идемпотентность | `idempotency_conflict` | Тот же operationId связан с иным canonical fingerprint/type; HTTP 409 |
| Состояние | `operation_unknown` | Запись с operationId не найдена/полный результат истёк; HTTP 404 для GET, HTTP 409 при повторной mutation по tombstone. Не путать со state `unknown` |
| Состояние | `operation_in_progress` | Другой operationId блокирует единственный connect slot; HTTP 409 |
| Состояние | `operation_completed` | Опциональный явный guard-код при попытке запрещённого нового действия в completed workflow; HTTP 409. Обычный duplicate completed connect возвращает результат, не ошибку |
| Состояние | `invalid_operation_state` | Запрошенное действие запрещено текущим state (например rollback после успеха или при unknown); HTTP 409 |
| Выполнение | `wrong_password` | Подтверждённый отказ авторизации домашней сети; state `failed` |
| Выполнение | `network_not_found` | Подтверждённое отсутствие сети; state `failed` |
| Выполнение | `ipv4_not_obtained` | Adapter завершил попытку, но критерий IPv4 не выполнен; state `failed` |
| Выполнение | `connection_failed` | Подтверждённый терминальный отказ, не покрытый более точным кодом; state `failed` |
| Выполнение | `network_manager_unavailable` | NM вызов/доступность завершились подтверждённой ошибкой. Если side effect мог начаться, operation state `unknown`, а не `failed` |
| Выполнение | `scan_failed` | Ошибка read-only scan; не operation failure connect |
| Transport | `helper_unavailable` | Socket/helper unavailable. До отправки: `outcome: not_sent`; после возможной отправки: `outcome: unknown`; HTTP 503. Не фиксировать connect как failed |
| Состояние | `operation_outcome_unknown` | Status marker в поле `error` для state `unknown`; не является ошибкой подключения или terminal failure и не означает state `failed` |
| Transport | `operation_timeout` | Timeout ожидания конкретного ответа/poll. Сам по себе не изменяет operation state; API 504 допустим только для локального ожидания, с operationId и указанием повторить GET |
| Хранилище | `ledger_unavailable` | Не удалось надёжно читать/записывать ledger; HTTP 503, side effect admission закрыта |
| Конфигурация/gate | `radio_mutations_disabled` | Mutation выключена gate; HTTP 423 |
| Протокол | `unsupported_version` | Версия wire protocol не поддерживается; соединение не переходит на v1 автоматически |
| Протокол | `invalid_response` | Некорректный/несопоставленный ответ helper; исход уже отправленной команды считается неопределённым |
| Протокол | `operation_failed` | Безопасный fallback для неизвестной внутренней ошибки, без утечки D-Bus деталей |

Существующие `setup_mode_disabled`, `session_required`, `invalid_session`, `rate_limited` и `helper_unavailable` остаются HTTP transport/access errors; они не являются operation states. Ошибки ввода до admission не создают operation запись. Ошибка helper до любого отправленного frame отличается от ошибки после отправки.

## 8. Retention и восстановление

- Полные завершённые `completed`/`failed` записи хранятся 7 суток от `completedAt`, затем удаляются пакетно. При удалении полного результата остаётся бессрочный компактный tombstone с operationId и признаком истечения срока (без credentials и fingerprint). GET по истёкшему ID даёт `404 operation_unknown`, а POST повторного connect с ним также не создаёт side effect и возвращает `409 operation_unknown`. Клиент создаёт новый ID только для новой логической попытки после подтверждённого срока/нового workflow.
- `accepted`, `starting`, `in_progress`, `unknown` и незавершённый rollback автоматически не удаляются. Они удерживают connect lock, пока reconciliation не разрешит операцию или пока не выполнено отдельное операторское recovery решение.
- При boot helper проверяет integrity/schema ledger до открытия mutation endpoint. Ошибка миграции, повреждение DB или недоступность HMAC key закрывает mutation path fail-closed. Read-only диагностика может оставаться доступной, если безопасна.
- Для `accepted` можно продолжить только если durable record доказывает, что adapter вызов не начинался. `starting` и `in_progress` всегда сверяются с backend. Нет достоверного ответа — `unknown`.
- API restart не сбрасывает authoritative operation. На старте API получает текущую запись/active operation от helper; status endpoint перед ответом читает актуальное helper state. Недоступность helper не преобразует last-known in-progress/unknown в failed.
- Закрытие HTTP или Unix socket не отменяет operation. Отмена не входит в контракт; если будет нужна, это отдельная операция с backend-specific guarantees.

## 9. Тестовые сценарии

1. UUID parsing: canonical v4 valid, uppercase normalized, malformed/brace/URN/version-invalid rejected; requestId correlation mismatch rejected.
2. Первый operationId принят и ровно один adapter call; same ID/same payload последовательно и параллельно при разных requestId возвращает один record.
3. Same ID, иной SSID/password/type возвращает `idempotency_conflict`, не меняет запись и не вызывает adapter повторно.
4. Разные operationId одновременно: один принят, второй получает `operation_in_progress`; active `unknown` продолжает удерживать slot.
5. HTTP response loss после helper commit и socket response loss после side effect; повтор и GET восстанавливают прежнее состояние без повторного вызова adapter.
6. Разрыв до socket send → `helper_unavailable/not_sent`; разрыв после send → `helper_unavailable/unknown`; никакая transport ошибка не пишет `failed`.
7. Перезапуск helper на каждом cut point: перед adapter call, после durable `starting`, после side effect до result commit, после result commit. Reconciliation либо находит доказанное состояние, либо возвращает `unknown`, не replay-ит side effect.
8. Status polling timeout оставляет state; поздний status terminal применяет ровно один допустимый переход. `Promise.race` timeout не означает cancellation underlying operation.
9. Терминальные duplicates после API/helper restart возвращают сохранённый результат; никакой повторной state transition/rollback.
10. Rollback: valid failed connect, duplicate/parallel POST, successful connect rejection, unknown connect rejection, missing operation, crash во время rollback и status recovery; side effect rollback ровно один.
11. Ledger/HMAC: same canonical input gives same HMAC; changed field changes fingerprint; raw password absent in DB dump, WAL, logs, status and errors; key unavailable and DB unavailable block side effect.
12. Retention: completed/failed deleted only after 7 days; pending/unknown never age out automatically; expired ID tombstone cannot silently start a new side effect.
13. Protocol v1↔v2: exact rejection/`unsupported_version`; no fallback; strict fields and frame limit remain enforced.
14. HTTP response codes/schema and socket error codes are consistent; credentials, fingerprint and key never appear in JSON output.

## 10. Решения для согласования

Предложенный контракт выше однозначен для реализации как исходный вариант. Эти вопросы требуют продуктового подтверждения до включения реальных операций:

1. Можно ли начинать новую connect после уже `completed` подключения? Здесь выбран fail-closed запрет до отдельного workflow reset; Stage 2 описывает первоначальную настройку, но не повторную смену сети.
2. Допустима ли заявленная retention/пожизненная блокировка unresolved `unknown` без ручного recovery? Здесь unknown не удаляется и блокирует connect, потому что автоматическая очистка могла бы разрешить опасный повтор.
3. Какие именно ресурсы и целевое состояние должен восстанавливать rollback на реальном NetworkManager, и как adapter докажет, что повтор действия безопасен? Текущий код не определяет это.
4. Как provision/backup/rotate HMAC key и как восстановить систему после его потери? Ключ нужен для сравнения повторного payload без хранения пароля.
5. При старом helper во время обновления нужен ли rolling/mixed-version deployment? Текущий контракт выбирает coordinated v2 upgrade с fail-closed отказом; capability negotiation пока не задан.
6. Требует ли UI/клиент явного отображения `unknown` и ручного recovery пути? API значение зафиксировано, UX/операторский инструмент пока не определён.

## Сверка с фактическим кодом и STAGE2_SPEC

### Фактические несовпадения с кодом (ожидаемые для подготовительного этапа)

- `src/server/api-server.js` не читает `Idempotency-Key`, сам получает operationId от adapter и не гарантирует HTTP retry safety.
- `MockNetworkManagerAdapter.beginConnect()` генерирует operationId внутри процесса; helper protocol v1 `begin-connect` payload разрешает только `ssid/password`.
- `HelperService` дедуплицирует только 2048 requestId в process memory, повтор отвергает как `invalid_request`; eviction и restart снимают защиту.
- `operation-tracker.js` через `Promise.race()` не отменяет status Promise и переводит timeout/ошибку чтения в `failed`; это противоречит предлагаемому правилу, что timeout не является доказанным operation failure.
- `OperationCompletionHandler` и `SetupStateMachine` хранят состояние только в памяти; обработка терминальности — Map с лимитом 256, переход глобально проверяет лишь `CONNECTING`.
- HTTP status GET не возвращает unknown state из ledger; rollback endpoint напрямую вызывает adapter и не имеет rollback state/idempotency.
- `UnixSocketClient` использует новый requestId на каждый вызов и не повторяет уже отправленный frame; протокол версии 1 строго отвергает неизвестные поля.
- Единственный adapter реализации — mock; `helper-entry.js` создаёт mock, реального NetworkManager/D-Bus поведения и reconciliation нет.

### Несовпадения/уточнения относительно `STAGE2_SPEC.md`

- В разделе 5 `STAGE2_SPEC.md` API процесс описан как хранящий временную операцию только в памяти, а в разделе 8 сказано, что при reboot временное состояние сбрасывается. Предложенный будущий helper SQLite ledger сохраняет operation contract и unresolved записи между рестартами; это осознанное изменение/уточнение исходной модели, которое нужно внести в спецификацию перед реализацией.
- `STAGE2_SPEC.md` (раздел 8) предписывает переводить timeout/ошибку чтения status в `RECOVERY`; здесь уточнено, что tracker timeout не доказывает провал операции и не меняет durable state на `failed`. Workflow state может показать recovery/неопределённость только без ложного operation terminal. Требуется явно обновить исходное требование.
- В `STAGE2_SPEC.md` уже описаны ограничение параллельных connect и отдельный rollback POST, но нет точных правил для параллельных ID, changed-payload retry, rollback после успеха или unknown. Этот документ выбирает один connect lock и запрет rollback в неразрешённых состояниях.
- Stage 2 spec задаёт socket v1 и ограниченную process-local requestId deduplication (разделы Stage 2.2.1). Wire v2 с обязательным operationId и coordinated upgrade — новая несовместимая версия; старый формат не должен приниматься молча.
- `STAGE2_SPEC.md` разрешает постоянное состояние без секретов при необходимости в `/var/lib/miroli-device-setup`; SQLite helper ledger и HMAC fingerprint здесь согласуются с запретом хранения секретов, но путь/права/владелец helper требуют уточнения в packaging/systemd (systemd units фактически ещё нет).
- В исходном ТЗ rollback допустим как gated функция, но его точная семантика безопасности не определена. Запрет rollback после completed/unknown и допуск только при подтверждённом failed — предложение этого контракта, а не существующее поведение.

Проверка выполнена по текущему коду и `STAGE2_SPEC.md`; никаких runtime файлов, зависимостей, SQLite/DB, systemd или настроек ОС не изменено.


