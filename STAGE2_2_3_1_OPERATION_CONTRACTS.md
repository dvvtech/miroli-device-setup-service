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

Для connect fingerprint — `HMAC-SHA-256(K_v, canonicalBytes)`, где `K_v` — отдельный секретный ключ helper с номером версии `v`; сам ключ не хранится в SQLite. При первоначальном provisioning helper генерирует ключ криптографически стойким системным генератором. Ключевой файл хранится отдельно от SQLite в каталоге, доступном только helper, и сохраняется между обычными перезапусками.

Автоматическая генерация допустима только при первичной установке, когда ledger ещё не существует и нет существующего install/reset marker. Создание keyring выполняется create-only/эксклюзивно, чтобы два процесса не перезаписали ключ друг друга. Если БД существует, а keyring отсутствует, повреждён или не содержит версию ключа, указанную в fingerprint записи, helper **не генерирует замену автоматически**. Он переходит в safe mode: connect/rollback side effects запрещены; допустимы только безопасное чтение/диагностика и read-only reconciliation. Side effects вновь разрешаются только после восстановления проверенного keyring и reconciliation всех незавершённых записей. Если ключ восстановить нельзя, требуется отдельно подтверждённый factory reset по процедуре ниже.

Ротация — versioned keyring, не замена ключа на месте. Каждая запись fingerprint хранит `keyVersion`; helper использует текущую версию для новых записей и подходящую сохранённую версию для сравнения повторов. При ротации новый CSPRNG key добавляется как current, прежний остаётся доступен для проверки. Старую версию можно удалить только когда нет живых operation records, которым она нужна; unresolved записи могут удерживать старый ключ бессрочно. Ротация не пересчитывает и не инвалидирует существующие fingerprint. Keyring обновляется атомарной заменой файла с проверкой owner/mode и fsync по принятой политике durability. Потеря/повреждение файла переводит helper в описанный safe mode.

Каноническая структура connect задаётся версией `connect-fingerprint-v1` и включает тип операции и поля в фиксированном порядке: `operationId` в lowercase, `ssid`, `password`. Канонизация не меняет строку SSID/password (не trim и не Unicode-normalize); поля уже прошли обычную валидацию credentials. Кодирование — UTF-8 JSON с фиксированным порядком полей и без пробелов либо эквивалентная однозначная length-prefixed кодировка. Версия и тип включаются в HMAC-вход, чтобы исключить межоперационные совпадения. Сравнение HMAC выполняется constant-time.

В SQLite записываются только HMAC fingerprint и его несекретный `keyVersion`, никогда пароль/PSK и никакая другая открытая копия секрета. Обычный несекретный хеш password запрещён: он допускает перебор слабых паролей. Fingerprint и ключ не включаются в HTTP/socket ответы или логи. Не включать в логи сырое тело запроса.

| Сценарий | Контракт |
|---|---|
| Новый operationId | Helper в одной транзакции проверяет глобальный lock устройства, создаёт operation record `accepted` и резервирует единственный connect slot. Только после commit разрешено получить claim на запуск. |
| Тот же ID, тот же fingerprint | Вернуть текущую authoritative запись. `accepted/starting/in_progress/unknown` не создают новую операцию; `completed/failed` возвращают тот же терминальный результат. |
| Тот же ID, другой fingerprint или тип операции | `409 idempotency_conflict`; исходная запись не меняется, side effect не вызывается. |
| Два одинаковых запроса одновременно | Уникальность operationId, сериализованная admission и compare-and-swap состояния сериализуют запросы. Победитель создаёт запись; второй после ожидания возвращает её. Только один worker может атомарно claim-нуть `accepted → starting`; допускается ровно один вызов adapter. |
| HTTP ответ потерян | Повтор с прежним ID возвращает запись. `GET /operations/:operationId` даёт recovery независимо от того, дошёл ли ответ первому клиенту. |
| Socket ответ потерян | API может послать новый socket requestId с прежним operationId. Helper возвращает запись, второй connect не запускается. |
| Helper перезапущен | Состояние читается из ledger. Незавершённое состояние сверяется с backend; если исход не доказан, оно `unknown`, а команда не повторяется. |
| Результат неоднозначен | Не запускать повторный side effect автоматически. Сохранить `unknown`, пока reconciliation не докажет терминальный результат или активную операцию. |

Разные operationId при наличии активной connect операции не создают параллельный connect: вернуть `409 operation_in_progress` и безопасный `activeOperationId`. Состояния `accepted`, `starting`, `in_progress` и `unknown` удерживают единственный device-wide connect lock. `failed` освобождает slot только если `resourceChanges` доказывает, что rollback не требуется, либо rollback завершился; если требуется rollback или rollback `requested/in_progress/unknown`, slot удерживается до подтверждённого восстановления. Release slot выполняется в одной транзакции с переходом state. После `completed` требуется завершение/сброс setup workflow, иначе `409 invalid_operation_state`. Переключение уже настроенного устройства на другую сеть не входит в этот контракт.

Ledger недоступен/не открылся/не может выполнить транзакцию — fail closed: не запускать новый side effect и вернуть `503 ledger_unavailable`. Ошибка ledger не считается отказом NetworkManager.

### Атомарное резервирование и запуск

Helper выполняет admission в `BEGIN IMMEDIATE` (или эквивалентной write transaction): проверяет operationId/fingerprint и строку единственного device connect slot; затем атомарно вставляет `accepted` и резервирует slot на этот operationId. Уникальные ограничения защищают operationId и slot. Если слот занят, транзакция не создаёт вторую connect запись и возвращает `operation_in_progress`. После commit один worker пытается выполнить условное обновление `accepted → starting` и получает право запуска только если изменил ровно одну строку. Переход `starting` фиксируется и commit-ится **до** adapter side effect. Ни один другой worker/process не вправе вызывать adapter для `starting`.

Terminal `failed` освобождает slot в той же транзакции только когда journal доказывает, что rollback не требуется. Иначе slot остаётся зарезервированным до `rollback.completed`; terminal connect `completed` освобождает operation slot, но workflow guard всё равно запрещает новый setup connect до reset workflow.

SQLite обеспечивает atomicity/изоляцию записей, уникальные constraints и durable commit в рамках настроенной durability policy. SQLite сам по себе не сериализует вызов внешнего adapter и не гарантирует exactly-once между commit и D-Bus. Helper обязан использовать транзакции, conditional state update, единый slot, не держать DB transaction открытой во время внешнего вызова и никогда не делать takeover/retry `starting` по истечении времени.

Если процесс падает после commit `accepted`, но до commit `starting`, восстановление может claim-нуть `accepted` только если durable запись доказывает, что никакой worker не зафиксировал start claim. Если crash случился после commit `starting`, включая окно до фактического вызова adapter, helper после старта выполняет только reconciliation. Даже если adapter, вероятно, ещё не был вызван, повторный connect side effect запрещён: без доказательства безопасного отсутствия вызова состояние становится `unknown`.

## 3. Состояния connect операции

`failed` разрешён только при подтверждённой терминальной ошибке adapter или при окончательном отказе admission до side effect. Ошибка транспорта и timeout status poll не доказывают провал. `unknown` — состояние знания системы, не ошибка подключения и не терминальное состояние.

| Состояние | Значение | Терминальное | Повтор того же operationId | Поведение после restart helper |
|---|---|---:|---|---|
| `accepted` | Operation record и единственный connect slot атомарно зафиксированы; start claim не зафиксирован и adapter side effect не разрешён | Нет | Вернуть `accepted`; только один worker может получить start claim | Можно продолжить только при доказанном отсутствии start claim; иначе `unknown` |
| `starting` | Единственный worker получил durable start claim; adapter вызов мог начаться | Нет | Вернуть текущее состояние, не начинать второй вызов | Всегда только reconciliation; недоказанный результат → `unknown`, side effect не повторять |
| `in_progress` | Backend подтверждает запущенную операцию либо известен native operation handle | Нет | Вернуть `in_progress`; status polling допустим | Восстановить handle и продолжить только status/reconciliation; не вызывать begin заново |
| `completed` | Backend подтвердил успешное подключение и обязательные критерии успеха (в текущем контракте — IPv4) | Да | Вернуть тот же результат | Оставить терминальной записью до retention cleanup |
| `failed` | Backend подтвердил терминальную ошибку/неуспех | Да | Вернуть тот же код результата | Оставить запись до retention cleanup |
| `unknown` | Запись есть, но достоверно определить, применился ли side effect, пока нельзя | Нет | Вернуть `unknown`; не повторять connect/rollback автоматически | Сохранить и повторять только безопасную reconciliation, не side effect |

Допустимые переходы:

```mermaid
stateDiagram-v2
    [*] --> accepted: ledger commit
    accepted --> starting: CAS claim и commit до вызова adapter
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

Обычный процессный restart, сохранение активной HTTP-сессии и состояние state machine API не являются источником истины для операции. API при старте/опросе синхронизируется с helper ledger. Если helper сам не может определить состояние, возвращает `unknown`. Текущая `SetupStateMachine` остаётся workflow-агрегатом; она не должна переопределять состояние отдельной записи. Поскольку после `starting` нет повторного claim, диаграмма не имеет перехода назад в `accepted/starting` и не допускает повторный connect side effect.

## 4. Rollback

Rollback — отдельное действие над ресурсами исходного connect operationId; он не меняет `operationId` исходной операции и не считается автоматической частью повторного connect. В ledger rollback хранится внутри записи connect с состоянием и безопасным результатом. GET operation status возвращает и connect, и rollback state.

До принятия решения adapter формирует `resourceChanges` — журнал изменений, связанных с исходным operationId. Он содержит только безопасные метаданные: opaque/stable resource ID (например, NetworkManager UUID), тип ресурса, был ли ресурс до операции, был ли создан специально этой операцией, какие поля/состояние были изменены, безопасный snapshot исходного состояния только если он не содержит секреты, какие изменения уже применены и доказательство текущего owner/use состояния. Пароль, PSK, секретный профиль целиком и любые secret поля не сохраняются.

Для каждого изменения adapter должен указать: `resourceId`, `resourceType`, `existedBefore`, `createdForOperation`, `changedByOperation`, `applied`, `canRestore`, `currentlyInUse` и безопасную ссылку/описание исходного значения, если оно нужно для восстановления. `resourceChanges` фиксируется durable до/в ходе side effect по возможности; adapter уточняет его при status reconciliation. Он отличает временный ресурс, созданный текущей операцией, от существовавшего ранее и не приписывает чужие изменения этой операции. Поле `rollback.required` выдаётся только после достаточной reconciliation: `false` для доказанно пустого change set, `true` для доказанно непустого безопасно восстанавливаемого набора. Пока полнота/безопасность не доказана, поле отсутствует.

Rollback не запускается просто потому, что connect завершился ошибкой. Для rollback требуется доказуемый непустой набор применённых изменений, принадлежащих исходной операции, и доказуемо безопасное целевое состояние. Пример: неправильный пароль без изменения профиля или AP — `resourceChanges` пуст, rollback не требуется, side effect не вызывается; созданный этой попыткой временный профиль после подтверждённого failed connect может быть удалён, если он не активен и не используется; профиль, существовавший до операции, либо ресурс, который активен/используется другим процессом, автоматически не удаляется и не переписывается. Если adapter не может доказать владельца, исходное состояние или отсутствие использования, автоматическое восстановление запрещено.

| Состояние rollback | Значение/правило |
|---|---|
| `not_requested` | Rollback не запрошен. Начальное состояние; также возвращается с `required: false`, если доказано, что операция не внесла resource changes и rollback не нужен. |
| `requested` | Намерение и уникальная admission rollback зафиксированы в ledger. |
| `in_progress` | Adapter подтвердил начало rollback или имеет native handle. |
| `completed` | Требуемое целевое восстановленное состояние подтверждено. Повторы возвращают это состояние. |
| `failed` | Подтверждённая терминальная ошибка rollback. Повтор POST возвращает прежний результат; новый side effect без отдельного recovery решения не запускается. |
| `unknown` | Исход rollback не доказан. Не повторять автоматически. |

Переходы: `not_requested → requested → in_progress → completed|failed|unknown`; `requested → failed|unknown` также допустим, если вызов доказанно не начался, безопасность изменения не доказана (`reason: safety_not_proven`) либо исход admission неоднозначен. Из `unknown` допускается переход в `in_progress`, `completed` или `failed` только по reconciliation. `completed` и `failed` терминальны. Для операции без resource changes перехода нет: запрос отвечает `200`, `rollback.state: not_requested`, `rollback.required: false`, `reason: no_resource_changes`; rollback side effect отсутствует. До окончания connect/reconciliation `required` отсутствует, а не утверждает false.

Endpoint rollback принимает operationId исходного connect. Первая допустимая команда атомарно создаёт `requested`. Одновременный/повторный POST возвращает ту же rollback запись. Rollback допускается только если connect `failed` и adapter доказывает полный и безопасно восстанавливаемый `resourceChanges` набор. Если изменений нет — возвращается `not_requested/required:false` без side effect. Если изменения есть, но безопасность не доказана, rollback переводится в `unknown` без side effect и повторов. Connect `completed`, `unknown`, `accepted`, `starting` или `in_progress` даёт `409 invalid_operation_state`; из `unknown` требуется сначала reconciliation. Удалять/изменять чужой или уже используемый домашний профиль нельзя. Успешный rollback не делает исходный connect успешным.

Если helper перезапущен в `requested`/`in_progress`, сначала сверить `resourceChanges` и целевое состояние. Не запускать повторный rollback до доказательства, что первое действие не произошло, изменения всё ещё принадлежат операции и повтор безопасен по контракту конкретного adapter. Если доказательства нет — `unknown`, без автоматического повтора. В текущем коде такого adapter контракта нет — фактический rollback не реализуется до его определения. Отдельный `rollbackId` для публичного API не нужен: повтор защищает уникальная пара (исходный operationId, rollback action); транспорт всё равно получает новый requestId.

Внешний operation status показывает только безопасное резюме `resourceChanges` (например, количество изменённых ресурсов и `rollbackRequired`); внутренние snapshots/IDs не выдаются без UX/безопасностной необходимости. Любая выдаваемая метаинформация проходит secret-field validation. Сам rollback state остаётся доступен через status API даже если детали resource journal скрыты.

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
  "rollback": { "state": "not_requested", "required": false }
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
  "rollback": { "state": "requested", "required": true }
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

- Полные завершённые `completed`/`failed` записи хранятся 7 суток от `completedAt`, затем заменяются бессрочным компактным tombstone. Обязательные поля tombstone: `operationId` и `expired: true`; допустимы только несекретные служебные поля формата/создания tombstone. Он не содержит SSID, пароль/PSK, resource snapshot, fingerprint или HMAC key. GET по истёкшему ID даёт `404 operation_unknown`, а POST повторного connect с ним также не создаёт side effect и возвращает `409 operation_unknown`. Клиент создаёт новый ID только для новой логической попытки после подтверждённого срока/нового workflow.
- Tombstone — компактная таблица только с primary key `operationId` в 16-byte UUID BLOB и флагом `expired=1`, предпочтительно `WITHOUT ROWID`; отдельные индексы не нужны. Уникальный primary key не позволяет повторно принять истёкший ID. Любой запрос с tombstone ID (даже с иным payload) получает `operation_unknown`, потому что fingerprint удалён; side effect не запускается. TTL cleanup к tombstones не применяется: автоматическое удаление позволило бы старому retry выглядеть как новая операция и повторить side effect.
- Неограниченный рост бессрочных tombstone нельзя одновременно исключить и сохранить бесконечную защиту от повторного использования всех operationId. Поэтому строка минимальна, вторичных индексов нет, а предел задаётся как `MAX_TOMBSTONES = 1_000_000` записей с capacity monitoring. При достижении лимита helper прекращает принимать новые уникальные операции с `ledger_unavailable` и `reason: capacity_reached`, но продолжает status/replay lookup и никогда не удаляет tombstones автоматически. Расширение лимита/архивация допускается только контролируемо с сохранением lookup гарантий.
- `accepted`, `starting`, `in_progress`, `unknown` и незавершённый rollback автоматически не удаляются. Они удерживают connect lock, пока reconciliation не разрешит операцию или пока не выполнено отдельное операторское recovery решение.
- При boot helper проверяет integrity/schema ledger и versioned keyring до открытия mutation endpoint. Ключ генерируется автоматически только при подтверждённой первичной установке, когда ledger отсутствует. Существующая БД без ключа, повреждённый ключевой файл либо отсутствие требуемой `keyVersion` переводит helper в safe mode: no new connect/rollback side effect и no automatic key regeneration. Read-only status/reconciliation разрешены; после восстановления keyring helper должен reconcile все незавершённые записи до открытия mutations. Reconciliation не повторяет connect/rollback side effect.
- Для `accepted` можно продолжить только если durable record доказывает, что adapter вызов не начинался. `starting` и `in_progress` всегда сверяются с backend. Нет достоверного ответа — `unknown`.
- API restart не сбрасывает authoritative operation. На старте API получает текущую запись/active operation от helper; status endpoint перед ответом читает актуальное helper state. Недоступность helper не преобразует last-known in-progress/unknown в failed.
- Закрытие HTTP или Unix socket не отменяет operation. Отмена не входит в контракт; если будет нужна, это отдельная операция с backend-specific guarantees.

### Factory reset

Factory reset — отдельная контролируемая процедура с явным подтверждением сброса устройства (не обычная cleanup задача, reboot или обслуживание БД). До удаления истории/reset ключей helper блокирует новые mutations, разрешает/reconcile все операции и rollback, не оставляет `accepted/starting/in_progress/unknown`, и проверяет, что сетевое состояние приведено к безопасному исходному состоянию. Если результат или состояние ресурсов неизвестны, reset не очищает данные и требует операторского восстановления.

Только после проверки безопасного исходного состояния и отдельного подтверждения разрешается очистить ledger, tombstones и keyring как единый reset workflow. Процедура должна иметь durable reset phase marker и переживать crash fail-closed: пока reset не завершён, mutation path закрыт и ключ не генерируется заново. По завершении создаётся новый install epoch и новый CSPRNG key; это единственный предусмотренный случай удаления tombstones и создания новой key hierarchy. Очистка SQLite без подтверждения и безопасного network baseline запрещена.

## 9. Тестовые сценарии

1. UUID parsing: canonical v4 valid, uppercase normalized, malformed/brace/URN/version-invalid rejected; requestId correlation mismatch rejected.
2. Первый operationId принят и ровно один adapter call; same ID/same payload последовательно и параллельно при разных requestId возвращает один record.
3. Same ID, иной SSID/password/type возвращает `idempotency_conflict`, не меняет запись и не вызывает adapter повторно.
4. Разные operationId одновременно: один принят, второй получает `operation_in_progress`; active `unknown` продолжает удерживать slot.
5. HTTP response loss после helper commit и socket response loss после side effect; повтор и GET восстанавливают прежнее состояние без повторного вызова adapter.
6. Разрыв до socket send → `helper_unavailable/not_sent`; разрыв после send → `helper_unavailable/unknown`; никакая transport ошибка не пишет `failed`.
7. Перезапуск helper на каждом cut point: перед adapter call, после durable `starting`, после side effect до result commit, после result commit. Reconciliation либо находит доказанное состояние, либо возвращает `unknown`, не replay-ит side effect.
8. Два helper worker/process одновременно пытаются claim-нуть один `accepted`; ровно один CAS меняет состояние на `starting` и вызывает adapter. Crash до claim позволяет безопасно продолжить; crash после durable `starting` никогда не вызывает второй begin.
9. Status polling timeout оставляет state; поздний status terminal применяет ровно один допустимый переход. `Promise.race` timeout не означает cancellation underlying operation.
10. Терминальные duplicates после API/helper restart возвращают сохранённый результат; никакой повторной state transition/rollback.
11. Rollback без resource changes (wrong password) остаётся `not_requested/required:false` и не вызывает adapter; созданный временный профиль с доказанным ownership можно восстановить; активный/используемый чужой или недоказуемый ресурс приводит к запрету side effect и `unknown`.
12. Rollback: valid failed connect, duplicate/parallel POST, successful connect rejection, unknown connect rejection, missing operation, crash во время rollback и status recovery; side effect rollback ровно один.
13. Ledger/HMAC: same canonical input gives same HMAC; changed field changes fingerprint; raw password absent in DB dump, WAL, logs, status and errors. Missing/corrupt key with existing DB does not generate a key and blocks connect/rollback; restoring correct key permits reconciliation; versioned rotation retains old verification key until no live row depends on it.
14. Tombstones: required operationId+expired marker, no SSID/password/fingerprint/key, no TTL deletion, quota blocks new admissions without deleting tombstones; confirmed factory reset clears history only after all operations reconcile and safe network baseline is proven.
15. Protocol v1↔v2: exact rejection/`unsupported_version`; no fallback; strict fields and frame limit remain enforced.
16. HTTP response codes/schema and socket error codes are consistent; credentials, fingerprint and key never appear in JSON output.

## 10. Решения для согласования

Предложенный контракт выше однозначен для реализации как исходный вариант. Эти вопросы требуют продуктового подтверждения до включения реальных операций:

1. Можно ли начинать новую connect после уже `completed` подключения? Здесь выбран fail-closed запрет до отдельного workflow reset; Stage 2 описывает первоначальную настройку, но не повторную смену сети.
2. Допустима ли пожизненная блокировка unresolved `unknown` без ручного recovery? Контракт фиксирует safe fail-closed поведение; recovery workflow должен быть спроектирован до production deployment.
3. Какие конкретные NetworkManager объекты/поля составляют safe `resourceChanges` и исходный baseline? Модель владения и запрет недоказуемого rollback заданы; значения зависят от ещё не реализованного adapter.
4. При старом helper во время обновления нужен ли rolling/mixed-version deployment? Текущий контракт выбирает coordinated v2 upgrade с fail-closed отказом; capability negotiation пока не задан.
5. Как именно владелец подтверждает factory reset физически/операторски и какой процесс устанавливает новый install epoch? Без этого trigger reset implementation не включать.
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
- Ожидание `STAGE2_SPEC.md` возвращать AP после неудачи должно выполняться через `resourceChanges`: если попытка реально изменила AP/профиль, recovery допустим только при доказанном ownership и безопасном исходном состоянии; если изменений не было, rollback лишний. Это требует конкретизации при проектировании будущего NetworkManager adapter, но не разрешает unconditional rollback.
- `STAGE2_SPEC.md` пока не описывает lifecycle HMAC key, бессрочные tombstones, capacity quota или controlled factory reset. Эти правила дополняют исходный контракт ledger и сохраняют запрет на постоянное хранение паролей/PSK.

Проверка выполнена по текущему коду и `STAGE2_SPEC.md`; никаких runtime файлов, зависимостей, SQLite/DB, systemd или настроек ОС не изменено.

