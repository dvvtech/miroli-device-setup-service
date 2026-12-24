# Stage 2.2.3 — надёжность операций и идемпотентность

## Область и подтверждённые границы

Это предложение основано на текущем коде `miroli-device-setup-service`. На момент анализа реальные NetworkManager/D-Bus операции отсутствуют: `src/network/network-manager-adapter.js` — интерфейс, а `src/network/mock-network-manager-adapter.js` — единственная реализация. `helper/service/helper-entry.js` создаёт mock adapter, а `src/server/main.js` по умолчанию выбирает mock. Поэтому поведение реального NetworkManager при повторном запросе, восстановлении профиля или перезапуске пока нельзя подтвердить кодом; эти свойства должен обеспечить будущий adapter и проверить отдельными тестами.

## 1. Текущая архитектура

- `src/server/api-server.js` обслуживает `POST /api/v1/wifi/connect`, `GET /api/v1/operations/:id` и `POST /api/v1/operations/:id/rollback`. Connect валидирует credentials, переводит state machine в `CONNECT_REQUESTED`, вызывает `adapter.beginConnect()`, переходит в `CONNECTING` и отвечает `202` с `operationId`. Клиентского operation ID или `Idempotency-Key` сейчас нет.
- `src/setup/state-machine.js` хранит один процессный state (`NORMAL`, `SETUP_READY`, `CONNECTING`, `CONNECTED`, `RECOVERY` и др.). Восстановления состояния после перезапуска нет.
- `src/setup/operation-tracker.js` хранит активные и последние завершённые результаты в `Map`. Он опрашивает `adapter.getOperationStatus()` и ограничивает ожидание общим timeout, timeout одного status-вызова и `maxPolls`.
- `src/setup/operation-completion-handler.js` дедуплицирует завершение в памяти по operationId и переводит текущую state machine из `CONNECTING` в `CONNECTED` или `RECOVERY`. Хранилище ограничено 256 результатами.
- `src/helper-client/unix-socket-client.js` создаёт случайный UUID `requestId` на каждый вызов. Повторяет соединение только до подключения; после `connect` не переотправляет запрос. Таймаут/разрыв после отправки приводит к `helper_unavailable` с неясным для клиента исходом операции.
- `helper/service/helper-service.js` проверяет последние 2048 транспортных `requestId` в `Set`. ID добавляется до выполнения операции, что предотвращает одновременное выполнение одинакового requestId в одном процессе, но повтор получает `invalid_request`, а не исходный результат. FIFO cache теряет старые записи и очищается при перезапуске helper.
- `helper/protocol/helper-protocol.js` задаёт version 1, JSON length-prefixed framing (кадр до 16 KiB), транспортные UUID и allowlist. В `begin-connect` payload содержит SSID и пароль; ответы проходят проверку на поля-секреты. Это проверка протокола, но не постоянное хранилище.
- `helper/service/unix-socket-server.js` принимает несколько соединений, упорядочивает frames в одном socket и применяет лимиты очереди. Закрытие socket останавливает доставку ответа/дальнейшее чтение, но явно не отменяет уже переданный adapter вызов.
- `src/network/unix-socket-network-manager-adapter.js` просто проксирует методы в `HelperClient`; persistent operation ledger отсутствует.
- Тесты `test/unit/unix-socket-protocol.test.js` проверяют ограниченный cache и параллельный дубль transport requestId; `test/integration-helper/unix-socket.test.js` проверяет потерю соединения при остановке helper. В `test/unit/operation-completion-handler.test.js` timeout зависшего status вызова заканчивается `failed/operation_timeout` и `RECOVERY`. Отдельного `operation-tracker.test.js` в текущем дереве нет.

## 2. Проблемы и риски

1. **Нет стабильного ключа логической команды.** HTTP повтор создаёт новый helper requestId; два запроса connect могут вызвать две операции. Helper requestId — корреляция одного socket обмена, а не идентификатор пользовательской попытки.
2. **Нет атомарного результата при повторе.** Текущий helper cache отклоняет повтор transport ID и не сохраняет результат. При новом requestId повтор считается новой командой.
3. **Изменённые параметры с тем же будущим ID не выявляются**, поскольку такого ID в HTTP/API/helper пока нет.
4. **Таймаут tracker не останавливает underlying Promise.** `Promise.race()` прекращает ожидание, но не отменяет вызов `getOperationStatus`. После timeout handler фиксирует ошибку как terminal result в памяти и переводит state machine в `RECOVERY`; поздний успешный результат может быть проигнорирован. Аналогично, helper timeout после отправки оставляет результат неопределённым.
5. **`operation_not_found` и транспортная ошибка превращаются в terminal failure.** Для реального adapter `operation_not_found` после перезапуска helper может означать потерю локальной записи, а не доказанный провал подключения.
6. **Два слоя истины расходятся.** HTTP tracker/completion cache и state machine находятся в API процессе; фактическое состояние adapter находится в helper. Перезапуск любого процесса забывает часть состояния. GET status читает adapter напрямую, но может не совпадать с уже закэшированным API результатом.
7. **Rollback не оформлен как операция.** Он вызывается повторно на каждый POST; в mock каждый вызов увеличивает `rollbackCount`. Нет состояния rollback, отдельного ID/результата, проверки исходной операции, фиксации успешного подключения или защиты от удаления уже активного домашнего профиля.
8. **Секреты нельзя класть в ledger.** Пароль передаётся по HTTP/socket в payload `begin-connect`; он не должен попасть в SQLite, журналы, ответ или fingerprint в открытом виде.

## 3. Сравнение хранения операций

| Вариант | Плюсы | Минусы | Оценка |
|---|---|---|---|
| Только память | Простая реализация; нет файлов и обслуживания | Потеря при crash/restart; cache ограничен; не закрывает главный сценарий потери ответа | Недостаточно для надёжной idempotency |
| JSON/временный файл | Не требует новой зависимости; можно сохранять между стартами | Нужны блокировки/атомарная запись, восстановление частичной записи и уборка; конкурентный доступ и транзакция сложнее; секреты легко случайно сериализовать | Не рекомендую как ledger |
| SQLite в helper | Транзакции и уникальный operationId; компактное постоянное состояние; конкурентные запросы можно сериализовать и дедуплицировать; удобно тестировать crash recovery | Нужны схема, миграции, резервные права/путь и политика WAL/checkpoint; SQLite не делает внешний NetworkManager side effect транзакционным | Рекомендуется |
| Внешняя БД/daemon | Общая координация для нескольких API/helper экземпляров | Для локального single-device сервиса лишняя эксплуатационная сложность и новая точка отказа | Сейчас не нужно |

Предлагается SQLite ledger только в helper, в защищённом каталоге с ограниченными правами. Путь/владелец и политики размещения нужно определить вместе с будущим packaging/systemd; systemd units сейчас отсутствуют. На операцию хранить: `operationId`, тип, состояние, время создания/обновления/завершения, нормализованный безопасный результат/код ошибки, состояние rollback и fingerprint входа. Для fingerprint использовать HMAC-SHA-256 от канонического запроса с ключом, отдельным от БД и доступным только helper. Не хранить пароль, PSK, сырые credentials или обычный хеш пароля. HMAC позволяет сравнить retry после restart без сохранения открытого пароля; ключ потерян/изменён — состояние входа нельзя уверенно сопоставить, поэтому запрос должен стать `operation_unknown`, а не запускаться снова.

Хранить незавершённые и неопределённые записи до явного разрешения/сервисного восстановления. Завершённые записи хранить 7 дней, затем удалять пакетно; период можно вынести в конфигурацию. Клиентские operationId после истечения срока считаются неизвестными, а не новыми разрешениями на выполнение. Не удалять незавершённые записи ради лимита FIFO.

## 4. Предлагаемая архитектура idempotency

Основная логика находится **в helper**, рядом с вызовом NetworkManager и постоянным ledger. API отвечает за аутентификацию, валидацию и передачу стабильного operationId; API tracker становится наблюдателем/кешем, а не арбитром side effect.

- Клиент генерирует случайный стабильный `operationId` (UUID) до первой отправки `POST /api/v1/wifi/connect` и повторно использует его для всех retry этой логической попытки. Можно принять его как `Idempotency-Key` header или поле тела; рекомендуется header с обязательной UUID валидацией.
- `operationId` идентифицирует логическую Wi-Fi попытку и сохраняется в helper ledger. Транспортный `requestId` остаётся новым UUID для каждого socket обмена, используется только для связывания response с запросом.
- Helper до side effect атомарно вставляет запись `accepted/starting` с operationId и fingerprint. Уникальность operationId сериализует параллельные одинаковые запросы. Та же пара ID+fingerprint возвращает сохранённое состояние/result; тот же ID с другим fingerprint возвращает `idempotency_conflict` и ничего не запускает.
- Для реального NetworkManager нельзя обещать exactly-once между записью SQLite и внешним side effect без поддержки idempotency со стороны самого backend. Практическая безопасная модель — **не повторять неоднозначный side effect**: ledger сначала фиксирует `starting`; после вызова записывает native operation handle и статус. При crash между этими точками запись становится `unknown` и требует сверки с текущим состоянием NetworkManager/профилей. До сверки тот же ID возвращает unknown; новый connect блокируется, если безопасное состояние нельзя доказать.
- HTTP disconnect, socket close и timeout означают только, что вызывающая сторона не получила ответ. Они не означают cancel. Отмена должна быть отдельной явной командой только если конкретный backend поддерживает безопасную отмену и она является отдельной бизнес-операцией.

### Rollback

Rollback — отдельная идемпотентная команда, привязанная к `operationId` исходного connect (при необходимости отдельный `rollbackId` для повторов). Helper ledger хранит `rollback_state`: `not_requested`, `requested`, `completed`, `failed`, `unknown`.

- Повтор rollback возвращает текущее/завершённое состояние, не выполняя второе изменение.
- Разрешать rollback только для известной операции, которая не завершена успешно и для которой сохранён безопасный снимок/идентификатор ресурсов, принадлежащих именно попытке. Не возвращать/удалять чужой или уже используемый домашний профиль.
- После подтверждённого `connected` rollback для connect отклоняется как `invalid_operation_state`; восстановление AP или очистка временного профиля должны иметь отдельную спецификацию и guard.
- После helper restart повторять rollback автоматически нельзя. Сначала сверить состояние ресурсов; если оно неоднозначно — `unknown`, оставить безопасный AP/профиль без разрушительного изменения и требовать повторной проверки/операторского восстановления.
- Повторный запуск rollback допустим лишь когда adapter доказывает, что действие безопасно и идемпотентно (например, обеспечить конкретный целевой профиль/состояние); текущий mock такого контракта не реализует.

### Модель состояний

```mermaid
stateDiagram-v2
    [*] --> accepted: атомарно записан ID и fingerprint
    accepted --> starting: helper начинает adapter вызов
    starting --> in_progress: side effect подтверждён / получен native ID
    starting --> unknown: helper restart или неоднозначный timeout
    in_progress --> completed: подключение и IPv4 подтверждены
    in_progress --> failed: подтверждённая терминальная ошибка
    in_progress --> unknown: backend недоступен / результат не доказан
    unknown --> in_progress: сверка доказала активную операцию
    unknown --> completed: сверка доказала успех
    unknown --> failed: сверка доказала провал и безопасное восстановление
    completed --> [*]
    failed --> [*]
```

`unknown` — нетерминальное состояние знания системы, а не утверждение, что подключение провалено. Нельзя переводить его в `failed` только из-за transport timeout. Повтор с тем же ID возвращает это состояние, пока сверка не завершена.

## 5. API и protocol

### HTTP

- `POST /api/v1/wifi/connect` принимает `Idempotency-Key: <UUID>` и обычное тело `{ "ssid": "...", "password": "..." }`.
- Первое принятие: `202 { "operationId": "...", "state": "accepted" }` или `in_progress`.
- Повтор того же ID и fingerprint: `202` с текущей записью либо `200` с тем же завершённым результатом; side effect не повторяется.
- Тот же ID, другой payload: `409 { "error": "idempotency_conflict", "operationId": "..." }`.
- `GET /api/v1/operations/:operationId` — основной путь восстановления после потерянного ответа. `200` возвращает одинаковую структуру для всех состояний, включая `unknown`; неизвестный ID даёт `404 { "error": "operation_unknown" }`.
- Сетевой timeout API/helper после принятия не должен отвечать как доказанный `failed`. Если API не может получить запись, ответить `202`/`503` с `operationId` и `state: "unknown"` (предпочтительно, если ID известен) и указать клиенту опросить GET. Не возвращать сам пароль.
- `POST /api/v1/operations/:id/rollback` запускает/повторно читает rollback той же операции; возвращает `202` пока выполняется и стабильный результат после завершения. Нужен четкий `409 invalid_operation_state` для rollback после успеха.

Пример статуса:

```json
{
  "operationId": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "state": "in_progress",
  "createdAt": "2026-02-14T12:00:00.000Z",
  "updatedAt": "2026-02-14T12:00:03.000Z"
}
```

Завершённый результат может иметь `state: "completed", "ipv4Address": "192.0.2.20"` либо `state: "failed", "error": "wrong_password"`. Не включать SSID/password в ответ без отдельной UX необходимости.

### Unix socket

Каждый новый запрос получает новый `requestId`; `operationId` передаётся в payload `begin-connect` и rollback. Добавить узкие операции `operation-status` (уже есть) и `rollback-status` при необходимости, либо возвращать состояние rollback через `operation-status`. Не передавать operationId вместо transport ID.

```json
{
  "version": 1,
  "requestId": "<новый UUID на обмен>",
  "operation": "begin-connect",
  "payload": {
    "operationId": "<стабильный UUID логической попытки>",
    "ssid": "Example-Home",
    "password": "<только в транзитном запросе>"
  }
}
```

Ответы остаются коррелированными по `requestId`; result содержит устойчивое состояние. Протокольные ошибки: `operation_in_progress`, `operation_completed` как состояния/результаты; `operation_unknown` для отсутствующей записи или ещё не разрешённого результата (можно различать `not_found` от `unknown` в поле `state`); `idempotency_conflict`; обычные подтверждённые ошибки (`wrong_password`, `network_not_found` и т. п.). Текущая `SAFE_ERROR_CODES` не включает `idempotency_conflict`, `operation_unknown`, `invalid_operation_state`; добавить их при реализации и синхронизировать HTTP allowlist. Транспортный `helper_unavailable` остаётся локальной ошибкой вызова и не должен подменять статус операции.

Префикс length и версия протокола уже есть. Добавление полей требует обновить строгую валидацию `helper/protocol/helper-protocol.js`; если семантика breaking change, поднять protocol version, чтобы старый helper не принял новые команды молча.

## 6. Tracker и согласованность

`OperationTracker` должен перестать трактовать timeout ожидания как доказанное завершение операции. Timeout должен прекращать только ожидание данного poll, не записывать terminal `failed`, а сохранять `unknown`/последнее известное состояние и продолжать reconciliation отдельным bounded worker или при следующем GET/status poll. Ограничения `maxPolls`, интервал и статус-вызов оставить как защиту ресурсов.

`Promise.race()` не отменяет проигравший Promise. Если adapter поддерживает `AbortSignal`, передавать signal для чтения статуса и отменять только status read, не сетевую операцию. Если abort отсутствует, помечать вызов как detached/неизвестный и не запускать дублирующий side effect. Обеспечить обработку late result так, чтобы он сверялся с ledger и не менял завершённое состояние назад.

Completion handler должен делать атомарный переход только из допустимого текущего состояния операции; повтор terminal результата возвращает сохранённый результат без повторного перехода. Сейчас проверяется лишь глобальное `stateMachine.state === "CONNECTING"`, а `processed` cache живёт в памяти. После введения ledger helper публикует authoritative result, API восстанавливает snapshot из него при старте/опросе. Для первой версии достаточно одной активной connect операции на устройстве; параллельные connect с разными ID получать `operation_in_progress`, пока предыдущая не разрешена.

## 7. План реализации небольшими этапами

1. **Контракты и модель:** описать поля, состояния, HTTP коды и правила одновременных запросов; добавить валидацию operationId и безопасных ошибок. Без production radio mutation.
2. **Helper ledger:** добавить SQLite schema/repository, уникальность ID, fingerprint HMAC, retention завершённых записей и запрет сохранения секретных полей. Unit-тесты repository и миграций.
3. **Idempotent admission:** helper атомарно принимает connect/rollback, возвращает существующую запись при совпадающем fingerprint, conflict при несовпадении; транспортный cache оставить только для request correlation/защиты от replay в коротком окне.
4. **API и клиент:** передавать stable ID, добавить status recovery и согласованные ответы после потери HTTP/socket ответа; обновить UI retry так, чтобы он повторял тот же ключ.
5. **Tracker/reconciliation:** отделить timeout polling от terminal outcome; добавить late-result handling и восстановление API state из helper ledger.
6. **Rollback contract:** определить реальные ресурсы и предусловия до включения радио; реализовать как отдельное идемпотентное состояние. Не включать реальный rollback в этом reliability-only этапе.
7. **Fault injection и Linux CI:** проверить crash points и конкурентные запросы; production adapter/systemd остаются отдельным этапом после появления их кода.

## 8. Тесты надёжности

- Один operationId + один payload последовательно и параллельно: ровно один adapter begin вызов, одинаковый ответ/состояние.
- Один operationId + отличающиеся SSID или пароль: `idempotency_conflict`, второй side effect отсутствует. Проверить, что БД/логи/ответы не содержат пароль или PSK; fingerprint не является открытым/обычным хешем.
- Разные requestId для одного operationId после разрыва socket: результат восстанавливается из helper ledger.
- Повтор того же requestId, включая параллельные запросы: политика транспорта чётко определена; не допускать второго вызова adapter. В отличие от operationId эта дедупликация ограниченная и не должна быть единственной защитой.
- Перезапуск helper до вызова adapter, во время операции и после side effect до записи результата: после старта корректно возвращаются accepted/in_progress/unknown/completed; неизвестный outcome не переигрывает connect.
- API restart при продолжающемся helper operation: GET возвращает helper authoritative state; HTTP retry использует прежний operationId.
- Потеря HTTP ответа до/после helper acceptance, socket close после отправки, helper timeout, helper unavailable, поздний ответ. Клиент узнаёт исход через status GET и повтор не запускает side effect.
- Timeout status вызова: Promise не приводит к ложному terminal failure; отмена status read при поддержке; late result не откатывает более новое terminal состояние.
- Повторные и одновременные чтения/переходы terminal состояния не вызывают второй переход state machine или rollback.
- Rollback retry, параллельный rollback, rollback после connected, rollback неизвестной/неопределённой операции и helper restart во время rollback. Для неизвестного состояния нет автоматического разрушительного действия.
- Удаление completed записей после retention, незавершённые записи не удаляются, лимит/повреждение/ошибка БД fail closed без запуска side effect.
- SQLite права/закрытие/восстановление после некорректного завершения; версия схемы; Linux CI на Node.js 22.
- Согласованность ошибок и схем HTTP/Unix protocol; совместимость версии; секретные поля отвергаются и в результатах tracker/API.

## Заключение

**Обязательно до включения реальных сетевых изменений:** стабильный operationId клиента, постоянный helper ledger с атомарным admission и fingerprint без открытого секрета, возврат исхода по повтору, состояние `unknown` для неоднозначных случаев, запрет повтора side effect после timeout/restart, авторитетный helper status, idempotent rollback contract и тесты потерянного ответа/перезапуска/конкурентного запроса.

**Можно отложить:** внешний coordination service, распределённый lock, сложная очередь/событийная шина, отдельный rollback worker и долговременная история свыше retention. Нельзя откладывать защиту от повторного connect и безопасное разрешение unknown при переходе к реальному NetworkManager. Текущая реализация mock-only и не подтверждает production crash recovery; предложенная гарантия появится только после реализации ledger и backend reconciliation.
