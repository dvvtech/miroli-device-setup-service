# Stage 2.2.3.1 — Operation Contracts

## Назначение и границы

Документ фиксирует контракт логических операций перед реализацией SQLite Operation Ledger. Это целевая спецификация следующего этапа, а не описание уже работающей функции. Сейчас нет ledger, стабильного клиентского `operationId`, operation-level idempotency, rollback status или реального NetworkManager adapter. Runtime-код не меняется.

Владелец операции — helper: он единственный принимает решение о side effect, хранит authoritative state и отвечает за дедупликацию. HTTP API передаёт идентификатор и читает состояние. Это разделение необходимо, потому что helper находится рядом с NetworkManager и переживает потерю отдельного HTTP/socket ответа. Для настоящего NetworkManager запись в SQLite не может атомарно охватить внешний D-Bus side effect; после crash между вызовом NM и записью результата требуется reconciliation, а не повтор команды.

## 1. Идентификаторы

### `deviceEpoch`

- Случайный UUID v4, создаётся криптографически стойким генератором при первоначальном provisioning, а затем только внутри подтверждённого Factory Reset.
- **Первичный источник истины — durable reset journal**: monotonic файл в защищённом helper state directory, атомарно заменяемый и fsync-нутый. Identity manifest, keyring manifest и SQLite metadata — проверяемые реплики. Вне активного reset все четыре значения обязаны совпадать; во время reset допустимые old/target значения определяются фазой journal (см. §8.1). Он не секрет, но его целостность важна.
- Остаётся неизменным при reboot, обновлении ПО и HMAC key rotation. Factory Reset генерирует новый epoch; прежний больше не принимается ни одной изменяющей операцией.
- Клиент получает epoch из `GET /api/v1/status` (поле `deviceEpoch`) после установления session и повторно после ошибки `device_epoch_mismatch`. Клиент держит его для текущей setup session и отправляет при каждой operation-scoped HTTP команде. Не получать новый epoch автоматически в середине повторной отправки старой операции.
- Helper сравнивает переданное значение с текущим до admission, lookup, lock reservation и любого side effect. Отсутствующий, malformed или устаревший epoch отклоняется. Epoch, который ещё не установлен, также не принимается.
- Область уникальности логической операции — `(deviceEpoch, operationId)`. `deviceEpoch` не заменяет operationId; `requestId` по-прежнему только transport correlation.

UUID валидация и нормализация совпадают с operationId/requestId. Внутренне UUID хранится как 16-byte value; внешнее представление — lowercase canonical UUID.

### `operationId`

- UUID v4, создаётся клиентом до первой отправки логической connect-команды.
- Клиент сохраняет тот же ID до получения достоверного результата и использует его при повторе HTTP запроса. После переподключения socket ID также остаётся прежним.
- API передаёт его в helper. Helper использует его как ключ записи операции и возвращает его в каждом статусе/результате.
- Рекомендуемое wire/API представление — стандартная строка UUID `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`, где `y` — `8`, `9`, `a` или `b`. При валидации разрешить hex в любом регистре, затем нормализовать UUID в lowercase перед lookup/fingerprint; не принимать пробелы, braces, URN и частичные UUID.
- Один operationId означает одну операцию одного типа с одним набором входных параметров. После удаления полного результата helper хранит бессрочный минимальный tombstone с operationId; этот ID никогда не становится новым разрешением на side effect. Изменённые параметры требуют нового ID.
- После Factory Reset клиент обязан получить новый deviceEpoch и создать новый operationId для новой логической попытки. Старый клиентский retry с прежним epoch отклоняется; сервер не переписывает epoch запроса и не превращает старый operationId в новую операцию.
- При истёкшем tombstone fingerprint уже удалён, поэтому повтор даже с изменённым payload нельзя отличить от повтора с исходным: любой запрос с tombstone-tuple получает `operation_unknown` (не `idempotency_conflict`) и не запускает side effect (см. §8).

### `requestId`

- UUID v4, создаётся `UnixSocketClient` отдельно для каждого конкретного socket exchange. Каждый новый обмен, включая безопасный retry status/повтора логической операции, получает новый requestId.
- Используется исключительно для сопоставления одного ответа с одним transport request и для короткоживущей защиты от повторной доставки одинакового frame.
- Не является ключом сетевого side effect, не переживает повтор HTTP запроса и не заменяет operationId.
- Валидация UUID и нормализация такая же, как для operationId. Ответ обязан содержать ровно тот нормализованный requestId, который был в запросе.

Transport replay cache может оставаться коротким и ограниченным, но operation-level дедупликация не зависит от него. Один и тот же operationId с разными requestId должен вернуть одну запись и не запускать второй side effect. Повтор **того же** requestId внутри окна cache (включая параллельный дубликат) отклоняется на транспорте как `invalid_request` и не запускает side effect повторно; восстановление после этого — новый обмен с новым requestId и тем же operationId. Вытеснение из cache или restart helper не создают права на второй side effect: защита выше cache обеспечивается ledger (§2).

## 2. Канонизация входа и idempotency

Для connect fingerprint — `HMAC-SHA-256(K_v, canonicalBytes)`, где `K_v` — отдельный секретный ключ helper с номером версии `v`; сам ключ не хранится в SQLite. При первоначальном provisioning helper генерирует ключ криптографически стойким системным генератором. Ключевой файл хранится отдельно от SQLite в каталоге, доступном только helper, и сохраняется между обычными перезапусками.

Автоматическая генерация допустима только при первичной установке, когда ledger ещё не существует и нет существующего install/reset marker. Создание keyring выполняется create-only/эксклюзивно, чтобы два процесса не перезаписали ключ друг друга. Если БД существует, а keyring отсутствует, повреждён или не содержит версию ключа, указанную в fingerprint записи, helper **не генерирует замену автоматически**. Он переходит в safe mode: connect/rollback side effects запрещены; допустимы только безопасное чтение/диагностика и read-only reconciliation. Side effects вновь разрешаются только после восстановления проверенного keyring и reconciliation всех незавершённых записей. Если ключ восстановить нельзя, требуется отдельно подтверждённый factory reset по процедуре ниже.

Ротация — versioned keyring, не замена ключа на месте. Каждая запись fingerprint хранит `keyVersion`; helper использует текущую версию для новых записей и подходящую сохранённую версию для сравнения повторов. При ротации новый CSPRNG key добавляется как current, прежний остаётся доступен для проверки. Старую версию можно удалить только когда нет живых operation records, которым она нужна; unresolved записи могут удерживать старый ключ бессрочно. Ротация не пересчитывает и не инвалидирует существующие fingerprint. Keyring обновляется атомарной заменой файла с проверкой owner/mode и fsync по принятой политике durability. Потеря/повреждение файла переводит helper в описанный safe mode.

Каноническая структура connect задаётся версией `connect-fingerprint-v2` и включает тип операции и поля в фиксированном порядке: `deviceEpoch` в lowercase, `operationId` в lowercase, `ssid`, `password`. Канонизация не меняет строку SSID/password (не trim и не Unicode-normalize); поля уже прошли обычную валидацию credentials. Кодирование — UTF-8 JSON с фиксированным порядком полей и без пробелов либо эквивалентная однозначная length-prefixed кодировка. Версия и тип включаются в HMAC-вход, чтобы исключить межоперационные совпадения. Сравнение HMAC выполняется constant-time.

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

Разные operationId при наличии активной connect операции не создают параллельный connect: вернуть `409 operation_in_progress` и безопасный `activeOperationId`. Состояния `accepted`, `starting`, `in_progress` и `unknown` удерживают единственный device-wide connect lock. `failed` освобождает slot только если `resourceChanges` доказывает, что rollback не требуется (`required: false`), либо rollback завершился `completed`; rollback в `requested/in_progress/unknown/failed` удерживает slot (§4.3). Release slot выполняется в одной транзакции с переходом state. Повтор **того же** operationId после `completed` возвращает терминальный результат (`200`), а **новый** operationId после `completed` — `409 invalid_operation_state` до завершения/сброса setup workflow. Переключение уже настроенного устройства на другую сеть не входит в этот контракт.

Ledger недоступен/не открылся/не может выполнить транзакцию — fail closed: не запускать новый side effect и вернуть `503 ledger_unavailable`. Ошибка ledger не считается отказом NetworkManager.

### Атомарное резервирование и запуск

Helper выполняет admission в `BEGIN IMMEDIATE` (или эквивалентной write transaction): проверяет operationId/fingerprint и строку единственного device connect slot; затем атомарно вставляет `accepted` и резервирует slot на этот operationId. Уникальные ограничения защищают operationId и slot. Если слот занят, транзакция не создаёт вторую connect запись и возвращает `operation_in_progress`. После commit один worker пытается выполнить условное обновление `accepted → starting` и получает право запуска только если изменил ровно одну строку. Переход `starting` фиксируется и commit-ится **до** adapter side effect. Ни один другой worker/process не вправе вызывать adapter для `starting`.

Terminal `failed` освобождает slot в той же транзакции только когда journal доказывает, что rollback не требуется. Иначе slot остаётся зарезервированным до `rollback.completed`; terminal connect `completed` освобождает operation slot, но workflow guard всё равно запрещает новый setup connect до reset workflow.

SQLite обеспечивает atomicity/изоляцию записей, уникальные constraints и durable commit в рамках настроенной durability policy. SQLite сам по себе не сериализует вызов внешнего adapter и не гарантирует exactly-once между commit и D-Bus. Helper обязан использовать транзакции, conditional state update, единый slot, не держать DB transaction открытой во время внешнего вызова и никогда не делать takeover/retry `starting` по истечении времени.

Если процесс падает после commit `accepted`, но до commit `starting`, восстановление может claim-нуть `accepted` только если durable запись доказывает, что никакой worker не зафиксировал start claim: на уровне операции `accepted` — аналог ресурсного `intent` (§4.4), D-Bus-вызов гарантированно не начинался, так как единственный путь к нему проходит через отдельный durable commit `starting`. Если crash случился после commit `starting`, решает фактическое состояние resourceChanges каждой записи: если все записи в `intent` (или intent ещё не созданы) — D-Bus доказуемо не вызывался, и helper может безопасно продолжить последовательность §4.4 с отдельной транзакции applying при всё ещё допустимых admission conditions; если хотя бы одна запись в `applying` без outcome — только reconciliation, повторный side effect запрещён, недоказанное состояние становится `unknown`.

## 3. Состояния connect операции

`failed` разрешён только при подтверждённой терминальной ошибке adapter или при окончательном отказе admission до side effect. Ошибка транспорта и timeout status poll не доказывают провал. `unknown` — состояние знания системы, не ошибка подключения и не терминальное состояние.

| Состояние | Значение | Терминальное | Повтор того же operationId | Поведение после restart helper |
|---|---|---:|---|---|
| `accepted` | Operation record и единственный connect slot атомарно зафиксированы; start claim не зафиксирован и adapter side effect не разрешён (аналог ресурсного `intent`: вызов гарантированно не начинался) | Нет | Вернуть `accepted`; только один worker может получить start claim | Можно продолжить через отдельный durable commit `starting` при доказанном отсутствии start claim; повреждённая/неоднозначная запись → `unknown` |
| `starting` | Единственный worker получил durable start claim отдельным commit после `accepted`; фактический вызов возможен только после отдельных durable intent→applying по каждой ресурсной записи (§4.4) | Нет | Вернуть текущее состояние, не начинать второй вызов | Все ресурсные записи в `intent`/отсутствуют → доказуемо без D-Bus, безопасно продолжить с транзакции applying при допустимых admission conditions; есть `applying` без outcome → только reconciliation, недоказанное → `unknown` |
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

Для каждого изменения adapter должен указать: `resourceId`, `resourceType`, `existedBefore`, `createdForOperation`, `changedByOperation`, `applied`, `canRestore`, `currentlyInUse` и безопасную ссылку/описание исходного значения, если оно нужно для восстановления. `resourceChanges` ведётся по протоколу intent → applying → D-Bus → outcome (§4.4): intent и applying — обязательные отдельные durable-транзакции до вызова D-Bus, outcome — отдельной транзакцией после него; adapter уточняет его при status reconciliation. Он отличает временный ресурс, созданный текущей операцией, от существовавшего ранее и не приписывает чужие изменения этой операции. Поле `rollback.required` выдаётся только после достаточной reconciliation: `false` для доказанно пустого change set, `true` для доказанно непустого безопасно восстанавливаемого набора. Пока полнота/безопасность не доказана, поле отсутствует.

### 4.1. Контракт владения ресурсами и разделение ответственности

**Adapter (обнаружение/создание/активация/проверка, без права решения о rollback):**

- До любого side effect adapter снимает **baseline-инвентарь** ресурсов, которые он может затронуть (минимум: существующие NM-профили по стабильному `resourceId` — NM UUID профиля, — их тип, признак принадлежности сервису/чужие, активен ли профиль, и безопасные несекретные поля, которые операция намерена менять). Старый рабочий домашний профиль входит в baseline как `existedBefore=true, createdForOperation=false`; он сохраняется до подтверждённого успеха новой операции и никогда не является целью создания «рядом» с тем же UUID.
- Каждое создаваемое изменение заносится в `resourceChanges` до или атомарно с вызовом adapter, со способом доказательства владения одним из: (a) ресурс появился после baseline-снапшота и его стабильный ID записан adapter в журнал создания этой операции; (b) ресурс создан с сервисной маркировкой, которую adapter может прочитать обратно (например, фиксированный префикс connection id для временных профилей) **и** ID совпадает с записанным в журнале; (c) для существовавшего ресурса — записанный до-изменённый снапшот несекретных полей и ожидаемое после-значение. Одного имени/SSID недостаточно: SSID не уникален, чужие профили с тем же SSID не принадлежат операции.
- Adapter никогда не изменяет существовавший профиль, чей секретный материал (PSK) он не может снять в восстанавливаемую форму без хранения секрета в ledger. Если восстановление до-значения невозможно без секрета, изменение либо не делается (создаётся новый профиль), либо запись помечается `canRestore: false`, что запрещает rollback (§4.2) и оставляет операцию в безопасном `unknown`.
- Adapter сообщает `resourceChanges.completeness: complete|incomplete` и доказательства текущего состояния: для каждого ресурса — существует ли сейчас, равен ли его ID записанному, активен/используется ли кем-то, совпадают ли несекретные поля с ожидаемым после-значением. Adapter **не** принимает решение о rollback и не исполняет его по собственной инициативе.

**Operation Ledger (хранение):** хранит baseline-снапшот доказательств владения (resourceId, тип, `existedBefore`, `createdForOperation`, метод доказательства, несекретные before/after значения либо их HMAC для полей с секретом), список применённых изменений, `completeness` и состояние rollback — в записи операции до её retention-истечения. Секреты, полные профили с PSK и снапшоты секретных полей в ledger не пишутся никогда. После `rollback.completed` либо доказанного `required: false` журнал ресурсов может быть сокращён вместе с остальной записью при retention; до этого он не удаляется даже при терминальном `failed` connect.

**Helper (решение о допустимости rollback):** проверяет условия §4.2 по журналу и свежим доказательствам adapter и только helper переводит rollback в `requested/in_progress/completed/failed/unknown`. Ни API, ни adapter не могут инициировать side effect rollback в обход helper.

### 4.2. Условия безопасного rollback (проверяет helper)

Rollback разрешён только при одновременном выполнении всех условий:

1. Connect-операция в терминальном `failed` (не `unknown/in_progress/completed`); из `unknown` сначала reconciliation.
2. `resourceChanges.completeness == complete` и набор непуст (`rollback.required == true`).
3. Для **каждой** записи: `applied == true`, владение доказано методом §4.1, текущий `resourceId` совпадает с записанным, ресурс не активен и не используется другим процессом/профилем, а его текущие несекретные поля равны ожидаемому после-значению операции (optimistic-concurrency проверка: если кто-то ещё изменил ресурс после операции, rollback запрещён).
4. Целевое действие для записи определено и безопасно: для `createdForOperation && !existedBefore` — удаление именно этого временного ресурса; для изменённого существовавшего — восстановление записанных несекретных before-значений; для деактивированного существовавшего профиля повторная активация допускается только как отдельное доказанно идемпотентное действие adapter с записью в журнал.
5. Ни одна запись не ссылается на чужой ресурс (`createdForOperation == false && changedByOperation == false`) — такие записи в rollback-набор не включаются и не трогаются.

Если хотя бы одно условие не доказано, helper **не выполняет ни одного** side effect (частичный rollback запрещён), переводит rollback в `unknown` с `reason: safety_not_proven` и оставляет connect slot занятым (§4.3). Ошибка connect сама по себе основанием не является: при пустом доказанном наборе изменений ответ — `not_requested/required:false` без side effect.

### 4.3. Rollback и connect slot

`failed` освобождает единственный connect slot только когда доказано `required: false` либо rollback достиг `completed`. Rollback в `requested/in_progress/unknown` **и терминальный `failed`** удерживают slot: ресурсы при этом не восстановлены, и новая connect-операция запрещена до отдельного recovery-решения. Это исправляет прежнюю двусмысленность, при которой `failed` rollback мог ошибочно освободить slot при невосстановленных ресурсах.

### 4.4. Долговечность resourceChanges: intent → D-Bus → outcome

SQLite и вызов NetworkManager через D-Bus не образуют одну транзакцию, поэтому журнал ресурсов ведётся в три строго последовательных durable шага на каждое изменение (включая rollback-side effects). Порядок intent → applying → D-Bus → outcome не может быть изменён или объединён:

1. **Intent (отдельная транзакция A).** Helper записывает для каждой изменяемой сущности intent-запись: стабильный `resourceId` (для нового ресурса adapter заранее генерирует UUID профиля и передаёт его в создаваемые настройки; если backend не позволяет предзадать ID, intent содержит запланированную сервисную маркировку и критерии постфактум-привязки), `resourceType`, `existedBefore`, метод доказательства владения, ожидаемое целевое состояние и baseline-снапшот. Статус записи — `intent`. Транзакция A коммитится и fsync-ится по durability policy.
2. **Applying (отдельная транзакция B).** Только после успешного durable commit транзакции A helper отдельным CAS/uUPDATE переводит запись `intent → applying` в транзакции B и ждёт её durable commit. Запись `applying` в одной транзакции с `intent` **запрещена**. Только после commit B разрешается вызов D-Bus.
3. **Вызов D-Bus.** Вызывается строго между commit B и outcome; реализация обязана не иметь пути к вызову D-Bus, минующего commit B.
4. **Outcome (отдельная транзакция C после вызова).** Результат фиксируется отдельной транзакцией: `applied_confirmed` (с фактическим `resourceId`, если он назначен backend, и наблюдаемым состоянием) или `failed_confirmed`. Пока outcome не зафиксирован, запись остаётся `applying/unknown` и rollback по ней недоступен.
5. **Reconciliation.** При неоднозначности (crash, timeout D-Bus, потеря ответа) helper сверяет intent с фактическим состоянием NM: ищет ресурс по предзаданному ID либо по маркировке + отсутствию в baseline, сверяет поля с ожидаемыми. Доказано — outcome фиксируется постфактум; не доказано — запись и операция остаются `unknown`, повторный side effect запрещён.

Crash-сценарии:

| Момент crash | Что доказано после restart | Восстановление | Запрещено |
|---|---|---|---|
| После durable intent (транзакция A), до applying (транзакция B) | Запись в состоянии `intent`. D-Bus гарантированно не вызывался: единственный путь к вызову проходит через commit B, который не завершён, поэтому состояние недвусмысленно | Безопасно продолжить именно с шага 2: отдельная транзакция B (`intent → applying`), затем D-Bus — при условии, что admission conditions всё ещё допускают (нет reset/barrier, epoch актуален, операция не отменена recovery-решением). Альтернатива — отменить intent как `not_applied` отдельным recovery-решением до любого D-Bus | Вызывать D-Bus без транзакции B; считать запись `applying` |
| После durable applying (транзакция B), до фактического D-Bus-вызова | Запись в состоянии `applying`, outcome нет. Вызов мог начаться в любой момент после commit B; отсутствие вызова недоказуемо по самой записи | Только reconciliation (§4.4 п.5): доказать применение/неприменение по фактическому состоянию NM и зафиксировать outcome постфактум либо `unknown` | Автоматически повторно вызывать D-Bus («наверное, не успел») |
| Во время вызова D-Bus | Запись `applying`, outcome нет; вызов мог примениться частично или полностью | Только reconciliation; при доказанном применении — outcome постфактум, при недоказанном — `unknown` | Повторный вызов того же изменения; rollback до reconciliation |
| После успешного D-Bus, до outcome commit (транзакция C) | Запись `applying`; ресурс фактически изменён, ledger отстаёт | Reconciliation привязывает фактический resourceId и фиксирует outcome; если привязка неоднозначна — `unknown` | Считать изменение неприменённым; удалять ресурс по SSID/имени |
| После outcome commit (транзакция C) | Intent, applying и outcome согласованы | Использовать outcome с проверкой фактического состояния (§4.2 optimistic-concurrency); обычные переходы §3/§4.2 | Перезапись outcome более поздним «запоздалым» результатом без reconciliation-проверки |

Rollback-side effects используют тот же протокол без исключений: отдельная транзакция intent на удаление/восстановление каждого ресурса, затем отдельная транзакция `applying`, только после её commit D-Bus, затем отдельная транзакция outcome. Crash в состоянии intent разрешает безопасное продолжение через applying (если admission всё ещё допускает), crash в applying или позже — только reconciliation; rollback в `requested` без applying-записей может быть продолжен, rollback с applying-записью без outcome остаётся в `unknown` до reconciliation (§4).

Rollback не запускается просто потому, что connect завершился ошибкой. Для rollback требуется доказуемый непустой набор применённых изменений, принадлежащих исходной операции, и доказуемо безопасное целевое состояние. Пример: неправильный пароль без изменения профиля или AP — `resourceChanges` пуст, rollback не требуется, side effect не вызывается; созданный этой попыткой временный профиль после подтверждённого failed connect может быть удалён, если он не активен и не используется; профиль, существовавший до операции, либо ресурс, который активен/используется другим процессом, автоматически не удаляется и не переписывается. Если adapter не может доказать владельца, исходное состояние или отсутствие использования, автоматическое восстановление запрещено.

| Состояние rollback | Значение/правило |
|---|---|
| `not_requested` | Rollback не запрошен. Начальное состояние; также возвращается с `required: false`, если доказано, что операция не внесла resource changes и rollback не нужен. |
| `requested` | Намерение и уникальная admission rollback зафиксированы в ledger. |
| `in_progress` | Adapter подтвердил начало rollback или имеет native handle. |
| `completed` | Требуемое целевое восстановленное состояние подтверждено. Повторы возвращают это состояние. |
| `failed` | Adapter-вызов rollback был начат и завершился подтверждённой терминальной ошибкой (не «безопасность не доказана» — это `unknown`). Повтор POST возвращает прежний результат; новый side effect без отдельного recovery решения не запускается, connect slot остаётся занятым (§4.3). |
| `unknown` | Исход rollback не доказан. Не повторять автоматически. |

Переходы: `not_requested → requested → in_progress → completed|failed|unknown`. Переход `requested → unknown` (без side effect) — если вызов доказанно не начался, а безопасность не доказана (`reason: safety_not_proven`), либо исход admission неоднозначен; `failed` из `requested` без начавшегося adapter-вызова недопустим — иначе терминальный `failed` ошибочно выглядел бы завершённым отказом при невосстановленных ресурсах. Из `unknown` допускается переход в `in_progress`, `completed` или `failed` только по reconciliation. `completed` и `failed` терминальны. Для операции без resource changes перехода нет: запрос отвечает `200`, `rollback.state: not_requested`, `rollback.required: false`, `reason: no_resource_changes`; rollback side effect отсутствует. До окончания connect/reconciliation `required` отсутствует, а не утверждает false.

Endpoint rollback принимает operationId исходного connect. Первая допустимая команда атомарно создаёт `requested`. Одновременный/повторный POST возвращает ту же rollback запись. Rollback допускается только если connect `failed` и adapter доказывает полный и безопасно восстанавливаемый `resourceChanges` набор. Если изменений нет — возвращается `not_requested/required:false` без side effect. Если изменения есть, но безопасность не доказана, rollback переводится в `unknown` без side effect и повторов. Connect `completed`, `unknown`, `accepted`, `starting` или `in_progress` даёт `409 invalid_operation_state`; из `unknown` требуется сначала reconciliation. Удалять/изменять чужой или уже используемый домашний профиль нельзя. Успешный rollback не делает исходный connect успешным.

Если helper перезапущен в `requested`/`in_progress`, сначала сверить `resourceChanges` и целевое состояние. Не запускать повторный rollback до доказательства, что первое действие не произошло, изменения всё ещё принадлежат операции и повтор безопасен по контракту конкретного adapter. Если доказательства нет — `unknown`, без автоматического повтора. В текущем коде такого adapter контракта нет — фактический rollback не реализуется до его определения. Отдельный `rollbackId` для публичного API не нужен: повтор защищает уникальная пара (исходный operationId, rollback action); транспорт всё равно получает новый requestId.

Внешний operation status показывает только безопасное резюме `resourceChanges` (например, количество изменённых ресурсов и `rollbackRequired`); внутренние snapshots/IDs не выдаются без UX/безопасностной необходимости. Любая выдаваемая метаинформация проходит secret-field validation. Сам rollback state остаётся доступен через status API даже если детали resource journal скрыты.

## 5. HTTP API

Все operation endpoints требуют действительную session cookie, существующие Host/Origin проверки и rate limit. JSON body остаётся ограниченным. Пароль принимается только на connect и никогда не возвращается. HTTP endpoint URI остаётся `/api/v1`; это версия HTTP API, отдельная от helper wire protocol.

Все operation-scoped HTTP запросы, включая connect, operation GET и rollback POST, несут `X-Miroli-Device-Epoch: <canonical UUID>`. Сверка helper выполняется до operationId lookup/admission. `GET /api/v1/status` — bootstrap read без epoch header: он возвращает текущий epoch и reset phase; это не mutation и не принимает/запускает старую операцию. После `device_epoch_mismatch` клиент может обновить epoch через этот GET, но должен попросить владельца начать новую логическую операцию с новым operationId; автоматический retry старого connect под новым epoch запрещён.

### `POST /api/v1/wifi/connect`

Headers `X-Miroli-Device-Epoch: <deviceEpoch UUID v4>` и `Idempotency-Key: <operationId UUID v4>`. Body строго `{ "ssid": string, "password": string }`.

- Новая принятая операция: `202 Accepted`, `state: accepted` (либо актуальный более поздний state, если helper успел перейти дальше).
- Повтор с тем же payload: если незавершённая/unknown — `202`; если completed/failed — `200`. ID/state/result всегда совпадают с ledger.
- Тот же ID с другим payload: `409 idempotency_conflict`.
- Другая connect операция при active/unknown lock: `409 operation_in_progress` и `activeOperationId`.
- После completed connect, пока workflow не сброшен: `409 invalid_operation_state`.
- Ledger недоступен до admission: `503 ledger_unavailable`; helper/transport недоступен до подтверждения отправки: `503 helper_unavailable` с `outcome: "not_sent"`. Если запрос мог быть отправлен/принят, `503 helper_unavailable` с `outcome: "unknown"` и тем же operationId. Клиенту предписано сделать GET/retry того же ID, не создавать новый ID.
- Невалидный/missing ID: `400 invalid_request`; тело/credentials невалидны: `400 invalid_ssid|invalid_password|invalid_request`; закрытый radio gate: `423 radio_mutations_disabled`.
- Невалидный/missing epoch: `400 invalid_device_epoch`; другой/устаревший epoch: `409 device_epoch_mismatch` до ledger admission. Helper не переписывает epoch запроса.

Принятие:

```json
{
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
  "state": "accepted",
  "rollback": { "state": "not_requested" }
}
```

Дубликат завершённой операции:

```json
{
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
  "state": "completed",
  "ipv4Address": "192.0.2.20",
  "rollback": { "state": "not_requested", "required": false }
}
```

Неопределённый ответ transport:

```json
{
  "error": "helper_unavailable",
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
  "outcome": "unknown",
  "retry": "GET /api/v1/operations/7c9e6679-7425-40de-944b-e07fc9b6736f"
}
```

Конфликт:

```json
{
  "error": "idempotency_conflict",
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f"
}
```

### `GET /api/v1/operations/:operationId`

Требует `X-Miroli-Device-Epoch`. `200` для любой существующей записи текущего epoch, включая state `unknown`, с актуальными connect и rollback состояниями. Не запускает connect и не вызывает rollback. Несуществующий или недоступный по истёкшему retention ID даёт `404 operation_unknown`; этот error означает «запись не найдена», а не состояние операции unknown. Если epoch старый — `409 device_epoch_mismatch`, не lookup другой epoch.

```json
{
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
  "state": "unknown",
  "error": "operation_outcome_unknown",
  "rollback": { "state": "not_requested" },
  "createdAt": "2026-02-14T12:00:00.000Z",
  "updatedAt": "2026-02-14T12:00:03.000Z"
}
```

`operation_outcome_unknown` — статусный marker, не ошибка подключения. Для `completed` возвращается IPv4, если он имеется; для `failed` — только нормализованный подтверждённый код. Никогда не возвращать payload, fingerprint, HMAC или пароль.

### `POST /api/v1/operations/:operationId/rollback`

Требует `X-Miroli-Device-Epoch`. Без body. Первая разрешённая команда: `202` с `requested`/`in_progress`. Повтор: `202`, пока активен, `200` при completed/failed/unknown; ни один повтор не запускает второй side effect. Несуществующий ID — `404 operation_unknown`; connect не в разрешённом состоянии — `409 invalid_operation_state`; ledger unavailable — `503 ledger_unavailable`; helper transport error — `503 helper_unavailable` с `outcome` по факту отправки. Rollback неизвестного результата не начинается.

```json
{
  "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
  "state": "failed",
  "rollback": { "state": "requested", "required": true }
}
```

### Factory Reset endpoints

Подтверждение — **двухфазное**: обычного одного HTTP POST (и тем более `{confirm: true}` без свежего доказательства) недостаточно. Аутентификация — существующая setup-сессия + пароль AP; код подтверждения не является новым секретом-из-облака, а служит одноразовым доказательством свежего намерения именно этого клиента (защита от случайного/подделанного/CSRF-вызова и от replay), см. §8.2.

Фаза 1 — запрос намерения. `POST /api/v1/device/factory-reset/request` требует заголовки `X-Miroli-Device-Epoch: <current epoch>` и `Idempotency-Key: <resetId UUID v4>`, без body (либо пустой объект). Не создаёт barrier и не блокирует обычные операции. Helper атомарно записывает в reset control row состояние `confirmation_pending` с `resetId`, сроком действия (5 минут), счётчиком попыток и HMAC-SHA-256 кода подтверждения (код — 6 цифр CSPRNG, генерируется helper; в открытом виде хранится никогда, показывается только в этом ответе владельцу в сессии). Ответ: `202 { "resetId": ..., "state": "confirmation_pending", "confirmationCode": "<6 цифр>", "expiresAt": ..., "deviceEpoch": <current> }` с заголовком `Cache-Control: no-store`. Повтор той же пары `(epoch, resetId)` до истечения не может восстановить уже показанный код (в ledger только его HMAC), поэтому повторный request возвращает `409 operation_in_progress` с `expiresAt`, а код повторно не выдаётся; после истечения тот же resetId создаёт свежий challenge. Другой resetId при живом pending — `409 operation_in_progress`. Потеря ответа фазы 1 означает: клиент не знает код и должен дождаться истечения TTL (5 минут), после чего тот же resetId создаёт свежий challenge; автоматическая генерация нового resetId без явного действия владельца запрещена. Создание нового challenge невозможно в cooldown (§8.2): `409 reset_confirmation_cooldown` с `retryAfterSeconds`; новый resetId cooldown не обходит.

Фаза 2 — подтверждение. `POST /api/v1/device/factory-reset/confirm` требует `X-Miroli-Device-Epoch: <current epoch>` и body ровно `{ "resetId": <uuid>, "confirmationCode": "<6 цифр>" }`. Helper под admission lock сверяет HMAC кода (constant-time), срок и попытки; успех: сначала durable записывает journal `requested`, затем одной транзакцией помечает challenge потреблённым, ставит зеркальный DB barrier и запускает reset-машину §8. Все последующие повторы фазы 2 с тем же resetId возвращают текущую фазу (idempotent recovery при потере ответа), код повторно не проверяется на side effect и второй reset не запускается. Неверный код: `400 reset_confirmation_invalid`; каждая неудача сначала durable увеличивается в счётчике устройства (§8.2) и только потом API отвечает, при исчерпании challenge инвалидируется. Истёкший/инвалидированный: `409 reset_confirmation_expired`. Без кода/полей: `400 reset_confirmation_required`. Во время cooldown любая фаза отклоняется `409 reset_confirmation_cooldown`.

Обращение с кодом подтверждения: ответ фазы 1 всегда несёт `Cache-Control: no-store`; код никогда не пишется в логи API/helper, диагностические сообщения, access-log или тела ошибок, не передаётся через URL/query/fragment, не сохраняется в открытом виде в постоянном хранилище (только HMAC в ledger) и не возвращается повторными ответами фазы 1, reset-status или `GET /api/v1/status`. Тело фазы 2 с кодом также не логируется. Клиент не обязан и не должен сохранять код дольше экрана подтверждения (память вкладки; не localStorage).

`GET /api/v1/status` возвращает `{ "deviceEpoch": "<current UUID>", "factoryReset": { "state": "not_requested" } }` при обычной работе. При активном reset — reset state/resetId; до reset `completed` current epoch остаётся oldEpoch, а target при наличии возвращается отдельно как `targetDeviceEpoch`. При `identity_unavailable` (см. §8.1) status возвращает `503 identity_unavailable` без epoch — клиент не должен выдумывать epoch. Epoch нужен клиенту для operation headers; он не является секретом.

`GET /api/v1/device/factory-reset/:resetId` read-only и требует `X-Miroli-Device-Epoch` с **текущим на момент запроса** epoch. Он возвращает фазу, если resetId совпадает с текущей/последней записью journal, включая `completed` после epoch switch: тогда клиент сначала получает новый epoch через `GET /api/v1/status`, затем запрашивает status с новым epoch. Во время незавершённого reset текущий epoch — старый; повтор фазы 2 с прежними resetId и исходным epoch возвращает фазу. Клиент не генерирует новый resetId автоматически.

Пример active/completed status:

```json
{
  "resetId": "b26d4328-f8a9-4c5d-884e-4a05aaef1200",
  "state": "network_baseline_verified",
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "mutationsBlocked": true
}
```

Ошибки: отсутствующий/невалидный epoch — `400 invalid_device_epoch`; другой epoch — `409 device_epoch_mismatch`; identity/ledger/keyring disagreement — `503 identity_unavailable`; нет кода — `400 reset_confirmation_required`; неверный код — `400 reset_confirmation_invalid`; истёк/исчерпан — `409 reset_confirmation_expired`; cooldown защиты от перебора — `409 reset_confirmation_cooldown` с `retryAfterSeconds`; reset в `failed_recovery_required` — `503 reset_recovery_required`. Никакая ошибка не снимает reset barrier.

## 6. Unix Socket Protocol

Текущий протокол строго принимает v1 request shape `{version, requestId, operation, payload}` и отклоняет незнакомые поля. V1 `begin-connect` не принимает operationId и helper result не задаёт ledger state. Поэтому для описанного контракта требуется **wire protocol version 2**. Не принимать новый формат как v1 и не пытаться молча угадывать формат по наличию поля.

V2 envelope сохраняет текущую framing и response correlation, но требует ровно `{version, requestId, deviceEpoch, operation, payload}`. Ответ содержит current helper `deviceEpoch` (или null при identity corruption) и transport requestId. Для всех helper requests, включая operation-status и rollback, epoch обязателен и helper сверяет его с current identity до dispatch. Единственное исключение — read-only операция `get-identity`, у которой `deviceEpoch: null`; она нужна API при старте и клиенту для получения текущей identity, не создаёт side effect и не принимает operationId. При `identity_unavailable` она возвращает `deviceEpoch: null` и `identityState: "unavailable"` (см. §8.1), а не выдумывает epoch. Добавляются allowlisted `factory-reset-request`, `factory-reset-confirm` и `factory-reset-status` (раздельные операции ради строгой валидации payload каждой фазы); все требуют текущий epoch, resetId остаётся логическим reset key.

Для production перехода API/helper должны выпускаться согласованной парой: старый helper ответит `unsupported_version` на v2, старый API не будет отправлять v2 helper запросы. Никакого fallback на v1 `begin-connect` после v2 ошибки/timeout: это могло бы запустить неидемпотентную команду. Если временная mixed-version работа станет обязательной, потребуется отдельный handshake/capability protocol и отдельное решение; сейчас не поддерживать её.

`begin-connect` payload v2:

```json
{
  "version": 2,
  "requestId": "f8db364c-7185-4f34-9915-31a86232f720",
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "operation": "begin-connect",
  "payload": {
    "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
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
  "deviceEpoch": "9e6d3ff0-9077-4ea6-9a75-71a90154bf6c",
  "ok": true,
  "result": {
    "operationId": "7c9e6679-7425-40de-944b-e07fc9b6736f",
    "state": "in_progress",
    "rollback": { "state": "not_requested" }
  }
}
```

Другой requestId с тем же `(deviceEpoch, operationId)` и payload возвращает тот же operation object. Другой payload для этого tuple возвращает `error.code: idempotency_conflict`. `operation-status` и `rollback` также требуют current epoch в envelope. Устаревший epoch отклоняется `device_epoch_mismatch` до lookup. Ошибка status transport не меняет ledger state. Rollback state возвращается через `operation-status`; отдельная команда `rollback-status` не нужна.

`get-identity` request использует тот же строгий envelope, но передаёт `deviceEpoch: null`; он возвращает current epoch (или null при unavailable), target epoch при активном reset и reset phase. `factory-reset-request` передаёт resetId в payload и создаёт challenge фазы 1 (§5, §8.2) — без кода и без barrier; `factory-reset-confirm` передаёт resetId и код подтверждения; `factory-reset-status` — resetId и текущий на момент запроса epoch. После reset старый epoch не принимается ни одной изменяющей командой; read-only status после completion запрашивается уже с новым epoch, полученным через `get-identity`/`GET /api/v1/status`.

## 7. Каталог ошибок

Коды — стабильные machine-readable строки, HTTP и socket error envelope используют одинаковые значения. Socket response код помещается в `error.code`; HTTP использует `{ "error": code, ...context }`. Подтверждённый failure хранится в operation state `failed`; API/transport errors не подменяют его.

| Категория | Код | Значение и HTTP mapping |
|---|---|---|
| Ввод | `invalid_request` | Невалидный JSON, ID, заголовок или форма запроса; HTTP 400 |
| Identity | `invalid_device_epoch` | Epoch отсутствует/не является canonical UUID; HTTP 400, до ledger lookup |
| Identity | `device_epoch_mismatch` | Epoch не равен текущему (включая старый после Factory Reset); HTTP 409, admission и side effect отсутствуют |
| Identity | `identity_unavailable` | Epoch manifest, DB metadata, keyring и reset journal отсутствуют/повреждены/не согласованы; HTTP 503 и safe mode |
| Ввод | `invalid_ssid` | Некорректный SSID; HTTP 400 |
| Ввод | `invalid_password` | Некорректный пароль; HTTP 400 |
| Идемпотентность | `idempotency_conflict` | Тот же operationId связан с иным canonical fingerprint/type; HTTP 409 |
| Состояние | `operation_unknown` | Запись с operationId не найдена/полный результат истёк; HTTP 404 для GET, HTTP 409 при повторной mutation по tombstone. Не путать со state `unknown` |
| Состояние | `operation_in_progress` | Другой operationId блокирует единственный connect slot; HTTP 409 |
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
| Reset | `reset_confirmation_required` | Factory Reset не содержит кода подтверждения; HTTP 400, barrier не снимается |
| Reset | `reset_confirmation_invalid` | Неверный одноразовый код подтверждения; HTTP 400, попытка засчитана, challenge после 5 попыток инвалидируется |
| Reset | `reset_confirmation_expired` | Срок кода истёк или challenge исчерпан/потреблён другим путём; HTTP 409, нужен новый запрос фазы 1 |
| Reset | `reset_confirmation_cooldown` | Достигнут лимит устройства неудачных подтверждений; HTTP 409 с `retryAfterSeconds`, новый resetId не сбрасывает cooldown |
| Reset | `reset_recovery_required` | Reset перешёл в `failed_recovery_required`; HTTP 503, mutations закрыты |
| Конфигурация/gate | `radio_mutations_disabled` | Mutation выключена gate; HTTP 423 |
| Протокол | `unsupported_version` | Версия wire protocol не поддерживается; соединение не переходит на v1 автоматически |
| Протокол | `invalid_response` | Некорректный/несопоставленный ответ helper; исход уже отправленной команды считается неопределённым |
| Протокол | `operation_failed` | Безопасный fallback для неизвестной внутренней ошибки, без утечки D-Bus деталей |

Существующие `setup_mode_disabled`, `session_required`, `invalid_session`, `rate_limited` и `helper_unavailable` остаются HTTP transport/access errors; они не являются operation states. Ошибки ввода до admission не создают operation запись. Ошибка helper до любого отправленного frame отличается от ошибки после отправки.

## 8. Retention и восстановление

- Durable reset journal в helper-owned state directory является источником истины для `deviceEpoch` и reset phase. Identity manifest, keyring manifest (epoch + версии ключей; секретный материал ключей — в отдельном защищённом keyring-файле с режимом `0600`, manifest его не содержит) и SQLite metadata (epoch, schema version, reset state) — проверяемые replicas. Initial provisioning явно создаёт journal первым и связывает с ним остальные артефакты. В operation records ключ — `(deviceEpoch, operationId)`; tombstone также scoped по этой паре. В reset `not_requested/completed` current epoch в replicas должен совпадать с journal. Во время активного reset допустимые old/target значения определяются фазой и journal; любые другие значения считаются несогласованностью. Отсутствующий/повреждённый journal/epoch, disagreement вне ожидаемого reset шага или невозможность определить фазу означает `identity_unavailable`/safe mode. Helper не генерирует epoch автоматически и не допускает mutations. Подробная матрица сравнения, порядок обновления и правила частичного обновления — §8.1.
- Полные завершённые `completed`/`failed` записи хранятся 7 суток от `completedAt`, затем заменяются бессрочным компактным tombstone. Обязательные поля tombstone: `deviceEpoch`, `operationId` и `expired: true`; допустимы только несекретные служебные поля формата/создания tombstone. Он не содержит SSID, пароль/PSK, resource snapshot, fingerprint или HMAC key. GET по истёкшему ID даёт `404 operation_unknown`, а POST повторного connect с ним также не создаёт side effect и возвращает `409 operation_unknown`. Клиент создаёт новый ID только для новой логической попытки после подтверждённого срока/нового workflow.
- Tombstone — компактная таблица с composite primary key `(deviceEpoch, operationId)` как два 16-byte UUID BLOB и флагом `expired=1`, предпочтительно `WITHOUT ROWID`; отдельные индексы не нужны. Уникальный primary key не позволяет повторно принять истёкший tuple. Любой запрос с tombstone tuple (даже с иным payload) получает `operation_unknown`, потому что fingerprint удалён; side effect не запускается. TTL cleanup к tombstones не применяется: автоматическое удаление позволило бы старому retry выглядеть как новая операция и повторить side effect. Factory Reset контролируемо удаляет старые tombstones только после безопасного сброса baseline; старые epoch после этого всё равно отвергаются.
- Неограниченный рост бессрочных tombstone нельзя одновременно исключить и сохранить бесконечную защиту от повторного использования всех operationId. Поэтому строка минимальна, вторичных индексов нет, а предел задаётся как `MAX_TOMBSTONES = 1_000_000` записей с capacity monitoring. При достижении лимита helper прекращает принимать новые уникальные операции с `ledger_unavailable` и `reason: capacity_reached`, но продолжает status/replay lookup и никогда не удаляет tombstones автоматически. Расширение лимита/архивация допускается только контролируемо с сохранением lookup гарантий.
- `accepted`, `starting`, `in_progress`, `unknown` и незавершённый rollback автоматически не удаляются. Они удерживают connect lock, пока reconciliation не разрешит операцию или пока не выполнено отдельное операторское recovery решение.
- При boot helper проверяет integrity/schema ledger, epoch manifest, keyring и reset journal до открытия mutation endpoint. Initial provisioning создаёт epoch/keyring только как явный provisioning workflow, не как реакцию на missing files при обычном старте. Существующая БД без ключа/epoch, повреждённый keyring/epoch либо отсутствие требуемой `keyVersion` переводит helper в safe mode: no connect/rollback side effect и no automatic identity regeneration. Read-only status/reconciliation разрешены; после восстановления keyring helper должен reconcile все незавершённые записи до открытия mutations. Reconciliation не повторяет connect/rollback side effect. HMAC key rotation не меняет `deviceEpoch`.
- Для `accepted` durable record доказывает, что adapter вызов не начинался (нет commit `starting`); продолжить можно с отдельного durable claim. Для `starting` startup смотрит resourceChanges: все записи `intent`/нет записей — D-Bus доказуемо не вызывался (§4.4), допустимо продолжить с отдельной транзакции applying при отсутствии reset/barrier и прочих admission conditions; есть `applying` без outcome или `in_progress` — сверка с backend/reconciliation, нет достоверного ответа — `unknown`.
- API restart не сбрасывает authoritative operation. На старте API получает текущую запись/active operation от helper; status endpoint перед ответом читает актуальное helper state. Недоступность helper не преобразует last-known in-progress/unknown в failed.
- Закрытие HTTP или Unix socket не отменяет operation. Отмена не входит в контракт; если будет нужна, это отдельная операция с backend-specific guarantees.
- Потеря клиентом HTTP response не отменяет reset. Клиент проверяет актуальный epoch и reset status, используя тот же resetId; если старый epoch уже сменился, старый POST отвергается, а read-only reset status запрашивается с новым current epoch.

### 8.1. Согласованность deviceEpoch между хранилищами

Хранилища epoch: **J** — reset journal (первичный), **I** — identity manifest, **K** — keyring manifest (метаданные; секреты отдельно), **S** — SQLite metadata. Все хранят также `resetId` последней записи reset journal и фазу, чтобы сравнивать не только UUID, но и контекст.

Сравнение при старте и перед admission каждой операции:

| Ситуация | Ожидаемое совпадение | Результат при несовпадении |
|---|---|---|
| `not_requested` / `completed` | J = I = K = S = current epoch | `identity_unavailable`, safe mode, mutations запрещены; новый epoch не генерируется |
| Активный reset до `ledger_reset` | J = I = K = S = oldEpoch; target epoch записан только в J | Любое другое значение в реплике — `identity_unavailable` |
| `ledger_reset` / `new_identity_created` | J содержит oldEpoch+targetEpoch; I/K уже могут быть target, S ещё может быть old (частичное обновление допустимо только в этой фазе и только в направлении J) | Значение, не равное ни old, ни target, либо target не из J — `identity_unavailable` |
| Journal отсутствует/повреждён, реплики расходятся | — | `identity_unavailable`; «починить» генерацией нового epoch запрещено, требуется явный provisioning/recovery |

Порядок обновления при Factory Reset (единственно допустимый; см. также §8 «Последовательность и durability barrier»):

0. **Admission lock и проверка journal.** Helper держит единственный device-wide admission lock на все критические секции допуска: проверку journal/epoch, резервирование операции и начало каждой фазы reset. Lock удерживается только на коротких checkpoint-участках (проверка + запись journal/БД), но не на время D-Bus-вызовов (их сериализует connect slot §2 и reconciliation). Перед **каждой** новой изменяющей операцией внутри lock helper заново читает и парсит J с диска: если J показывает активный reset (`requested`…`new_identity_created`), barrier или `failed_recovery_required`, операция не допускается независимо от отстающего зеркала S; отсутствующий/повреждённый J при существующей БД — `identity_unavailable`, fail-closed. Параллельный worker поэтому не может пройти проверку одновременно с началом reset: он ждёт lock и после него перепроверяет journal.
1. Фаза записывается durable в J первой (включая targetEpoch и targetKeyVersion до любых изменений файлов и БД). Исключений «DB раньше journal» нет: прежняя DB-first формулировка отменена. Для `requested` сначала J, затем SQLite-транзакция зеркала, потребляющая код и ставящая barrier; повторный confirm с тем же кодом при отстающем зеркале только доводит зеркало.
2. I и K заменяются атомарным rename новых temp-файлов (fsync файла и каталога); повреждённый/неполный temp отбрасывается, валидный target применим повторно.
3. S обновляется одной SQLite-транзакцией (epoch + reset state), очистка operation/tombstone таблиц — отдельной транзакцией §8.
4. Финальный `completed` фиксируется сначала в J, затем зеркалится в S; mutations открываются **только** когда обе записи `completed`, J=I=K=S=newEpoch, keyring валиден и таблицы операций пусты. Crash между любыми двумя шагами оставляет J впереди зеркала: mutations остаются закрыты, reset продолжается с фазы J; ни одна фаза не «пропускается» по времени, а отмена reset в обычный режим из промежуточной фазы запрещена.

Приемлемость клиентских запросов:

- API сообщает epoch только из helper (`get-identity`); при unavailable — `503 identity_unavailable` без epoch. Клиент не хранит epoch дольше setup-сессии и обновляет его только через `GET /api/v1/status` после явной ошибки mismatch, с обязательным новым operationId для новой логической попытки.
- Helper сверяет переданный epoch с J **до** любого lookup/admission/side effect. Старый (предыдущий reset), будущий (ещё не установленный) и отсутствующий epoch отклоняются одинаково до ledger: `device_epoch_mismatch`/`invalid_device_epoch`. Повтор старой операции никогда не «переносится» в новый epoch автоматически — клиент обязан создать новый operationId.
- Обычный старт никогда не создаёт epoch. Автоматическое создание допустимо только в явном initial provisioning, когда одновременно отсутствуют J, I, K, S и установочный marker; наличие частичного набора артефактов — это оборванный provisioning, обрабатываемый явным recovery, а не генерацией.

### 8.2. Подтверждение Factory Reset и будущая физическая кнопка

Последовательность (фазы 1–2 — подтверждение, далее — выполнение §8):

1. **Request**: владелец в сессии setup AP нажимает «Factory Reset» и подтверждает на экране последствия. Helper под admission lock проверяет отсутствие cooldown и создаёт `confirmation_pending` (resetId, TTL 5 мин, остаток попыток challenge, HMAC кода в ledger, код только в ответе с `Cache-Control: no-store`). Barrier ещё нет: обычные операции не блокируются, но второй pending запрещён.
2. **Confirm**: владелец вручную вводит показанный 6-значный код в отдельном поле и нажимает Confirm. Helper под admission lock сверяет код, срок и оба счётчика (§8.2.1); при успехе сначала durable пишет в journal фазу `requested`, затем одной транзакцией потребляет код, ставит DB-зеркало barrier и сбрасывает счётчик неудач в 0 (§8.1). До этого момента никакого изменения состояния устройства не произошло, и «отмена» — просто истечение TTL.
3. **Execute**: helper проходит `preparing → network_baseline_verified → ledger_reset → new_identity_created → completed` (§8). Потеря HTTP-соединения на этом этапе ничего не отменяет и не перезапускает: клиент поллит `factory-reset-status` с тем же resetId; повторный confirm с тем же resetId лишь возвращает фазу.
4. **Recovery после restart**: `confirmation_pending` переживает restart как запись в control row (код в открытом виде не восстанавливается — только HMAC, срок и попытки); истёкший pending при старте отбрасывается в `not_requested`. Активный reset после barrier возобновляется с фазы J (§8.1) или уходит в `failed_recovery_required`; перезапуск с нуля запрещён.

Свойства: одноразовость — успешное потребление кода необратимо даже при повторной отправке; replay старого кода после истечения/потребления не проходит (сверка с HMAC + TTL + попытки); привязка — код действует только для пары `(deviceEpoch, resetId)` и только внутри setup-сессии с валидными Host/Origin. Код не является паролем и не заменяет аутентификацию сессии/AP.

#### 8.2.1. Смысл кода и защита от перебора на уровне устройства

Код подтверждает только **свежесть намерения** пользователя в этой сессии и защищает от CSRF, replay и случайного запуска destructive-действия. Он **не является**: вторым фактором аутентификации, доказательством личности владельца или самостоятельным доказательством права собственности на устройство. Любой пользователь setup AP, имеющий доступ к сессии, потенциально может запросить код в фазе 1; это ограничение модели доверия AP/сессии (см. STAGE2_SPEC §9) и документ не выдаёт код за аутентификацию владельца.

Защита от перебора не привязана к resetId и не сбрасывается новым resetId:

- В ledger singleton-запись `confirmation_guard` (вместе с reset control row, не в journal): `consecutiveFailures`, `cooldownUntil` (epoch ms), `lastFailureAt`. Запись обновляется только SQLite-транзакцией с durability-commit **до** ответа о неудаче, поэтому crash после неудачи не откатывает счётчик, а ограничения переживают restart helper и смену resetId/сессии.
- Лимит: 5 последовательных неверных подтверждений (суммарно по всем resetId и challenge) → challenge инвалидируется и устанавливается cooldown 15 минут. Во время cooldown фазы 1 и 2 отклоняются `409 reset_confirmation_cooldown` с `retryAfterSeconds`; выдача нового кода запрещена.
- Эффективные попытки challenge = минимум остатка challenge и остатка до лимита устройства: создание нового resetId даёт новый код, но не новые попытки сверх устройства.
- Сброс: (a) успешное подтверждение обнуляет `consecutiveFailures` в той же транзакции, что ставит barrier; (b) после истечения cooldown счётчик сбрасывается при первой последующей попытке; (c) успешное завершение Factory Reset очищает guard вместе с ledger. Истечение TTL одного challenge счётчик **не** сбрасывает. Откат настенных часов не может сократить cooldown: если wall-clock раньше сохранённого `cooldownUntil`, cooldown действует до сохранённого дедлайна.
- Повреждённая/отсутствующая при существующей БД или недоступная запись guard — fail-closed для reset-эндпоинтов: фазы 1–2 отвечают `503 ledger_unavailable`/`identity_unavailable`, новый epoch или случайный счётчик не генерируются, а код не выдаётся и не проверяется «в обход». Обычные операции при этом блокируются общим fail-closed правилом ledger (§2).

Будущая физическая кнопка (GPIO не определяется этим документом и не привязывается к схеме): кнопка моделируется как **абстрактный источник локального присутствия** за интерфейсом helper, недоступным HTTP API для подделки. Событие кнопки может создать `confirmation_pending` (эквивалент фазы 1, источник `physical`) или — только если будущая аппаратная спецификация определит различимое второе событие (например, отдельное длительное нажатие) — подтвердить его тем же потреблением challenge. До определения аппаратной семантики кнопка не обходит код и не открывает reset сама; HTTP-клиент не может передать `source: physical` — источник устанавливает только helper по факту сигнала. Это даёт путь «нажал на устройстве → приложение показывает код → владелец подтвердил» без привязки к GPIO.

Factory reset — отдельная контролируемая процедура, запускаемая только после явного подтверждения владельца/оператора. SQLite и файловую систему нельзя объединить общей транзакцией, поэтому reset не является одной атомарной очисткой. Для него существует durable reset journal (отдельный защищённый файл, атомарно заменяемый и fsync-нутый) и reset state в ledger. На каждом старте helper проверяет оба источника; расхождение блокирует mutations и требует продолжить reset recovery либо перейти в `failed_recovery_required`.

Reset state machine:

| Состояние | Значение и разрешённые действия |
|---|---|
| `not_requested` | Нет reset intent; обычные проверки epoch/ledger/keyring обязательны. |
| `confirmation_pending` | Фаза 1 (§8.2): resetId, TTL, попытки и HMAC кода записаны в control row. Barrier нет, обычные операции не блокируются; второй pending запрещён. Истечение или исчерпание попыток возвращает в `not_requested`. |
| `requested` | Явное подтверждение (потреблённый одноразовый код фазы 2) и resetId проверены; фаза уже durable в journal, DB-зеркало barrier доводится той же или повторной транзакцией. Все mutations уже закрыты — admission смотрит прежде всего в journal (§8.1). |
| `preparing` | Ledger и journal согласованы; helper выполняет read-only reconciliation всех connect/rollback и проверяет `resourceChanges`. Никакие новые сетевые side effects не допускаются. |
| `network_baseline_verified` | Reconciliation доказала, что незавершённых/unknown операций нет, ресурсы безопасны, сеть приведена к согласованному исходному состоянию. До этого состояния ledger, tombstones, epoch и keyring не очищаются/не заменяются. |
| `ledger_reset` | После durable journal transition в эту фазу SQLite transaction очистила operation records и tombstones, но сохранила reset control metadata/barrier. В journal зафиксированы oldEpoch, resetId, целевой newEpoch и target keyVersion. |
| `new_identity_created` | Epoch file, keyring и metadata epoch пустого ledger созданы/проверены и совпадают с target значениями. Все mutations всё ещё закрыты. |
| `completed` | Финальная проверка целостности успешна; journal и ledger указывают на один новый epoch, ключевой файл валиден, operation/tombstone tables пусты. Только теперь можно открыть mutation path. |
| `failed_recovery_required` | Несогласованность, повреждение или невозможность доказать safe baseline. Mutations закрыты; автоматическая очистка и обычный provisioning запрещены до операторского recovery. |

Переходы reset state:

```mermaid
stateDiagram-v2
    [*] --> not_requested
    not_requested --> confirmation_pending: factory-reset-request, challenge issued
    confirmation_pending --> not_requested: expired or attempts exhausted
    confirmation_pending --> requested: valid one-time code consumed + DB fence
    completed --> confirmation_pending: new explicit resetId, challenge issued
    requested --> preparing: journal durable
    preparing --> network_baseline_verified: all operations/resources reconciled
    preparing --> failed_recovery_required: unknown resource or reconciliation failure
    network_baseline_verified --> ledger_reset: durable phase marker, then DB cleanup
    network_baseline_verified --> failed_recovery_required: baseline drift or missing proof
    ledger_reset --> new_identity_created: epoch/keyring/ledger metadata match
    ledger_reset --> failed_recovery_required: identity cannot be safely reconciled
    new_identity_created --> completed: final cross-store validation
    new_identity_created --> failed_recovery_required: validation failure
    failed_recovery_required --> preparing: explicit operator recovery, same resetId
```

No transition from `failed_recovery_required` opens mutations directly. `completed → requested` starts a new reset with new resetId under the current epoch; prior resetId is never reused. While phase is not `completed`, `GET /api/v1/status` reports the old epoch as current (from durable journal), plus target epoch separately if allocated. Only after completed does it report the new epoch as current.

Последовательность и durability barrier:

1. Под единственным device-wide admission lock (§8.1 п.0) helper при каждой изменяющей операции сначала заново читает journal J с диска; параллельный допуск в это время невозможен. Для фазы 2 helper внутри lock проверяет текущий `deviceEpoch`, resetId, код, TTL и guard устройства (§8.2.1), затем **сначала** durable пишет в J фазу `requested` (atomic rename + fsync файла и каталога), и только после этого SQLite-транзакцией доводит зеркало: потребляет код, ставит barrier/state `requested`, сбрасывает guard-счётчик и блокирует новые mutations. С этого момента любая проверка видит barrier в J, даже если транзакция зеркала не успела. Crash между J и зеркалом: mutations закрыты по J, повторный confirm с тем же кодом только доводит зеркало; crash во время записи J: atomic rename оставляет либо предыдущее состояние (код не потреблён, confirm можно повторить), либо целый `requested`. Запрос фазы 1 (`confirmation_pending`) barrier не создаёт и journal не трогает, но так же идёт под admission lock и запрещён в cooldown.
2. Каждую следующую фазу писать сначала в J, затем зеркалить в S: записать `preparing`, reconcile все операции и rollback. Любой `unknown` или недоказуемый resource state переводит reset (сначала J) в `failed_recovery_required`. После доказательства безопасного исходного состояния записать в J, затем в S `network_baseline_verified`.
3. До удаления данных записать в journal `ledger_reset`, целевой `newEpoch` и `targetKeyVersion`. Затем отдельной SQLite transaction удалить operation records/tombstones, сохранив reset control row и barrier. Journal не удаляется. Crash в любом порядке остаётся fail-closed.
4. В рамках активного reset создать новый epoch и keyring в temp files, validate и fsync, атомарно rename каждого файла и fsync каталога. Обновить пустой ledger metadata на newEpoch транзакцией. Между этими файловыми/DB действиями нет общей атомарности; reset journal удерживает barrier и содержит ожидаемые target identifiers, по которым можно продолжить или безопасно пересоздать неполный новый keyring. Новый ключ можно сгенерировать повторно только внутри этого всё ещё подтверждённого reset, пока ни одна mutation не разрешалась.
5. Проверить epoch file, keyring (включая `targetKeyVersion`), ledger metadata/empty operation tables и reset journal. Перевести reset в `new_identity_created` (J, затем зеркало S), затем зафиксировать `completed` сначала в durable journal и затем зеркально в БД. Mutations открываются только если оба control record имеют completed, текущие epochs совпадают, keyring валиден и ledger пуст. Если любой шаг не доказан, остаётся safe mode.

После создания journal он является monotonic phase record и первичным источником фазы; SQLite reset control row — обязательное зеркало и fence для транзакций, но не источник истины при расхождении. Каждая фаза пишется durable в journal до зеркального DB phase update, без исключений — включая `requested` и `completed`. Если journal впереди DB, mutations закрыты по journal, а startup/повторный запрос идемпотентно доводит зеркало только после проверки файлов/ledger, соответствующих фазе. Никакой phase не продвигается только по времени или отсутствию файла.

Reset journal сохраняется как completed identity control record; не удалять его сразу после reset. Каждая операция в ledger/tombstone имеет `deviceEpoch`, а helper не ищет и не принимает записи другого epoch. Старый tombstone не переносится в новый epoch: безопасность после Factory Reset обеспечивают обязательная проверка текущего epoch и запрет принимать старые эпохи. Клиент хранит epoch вместе с pending operationId и никогда не обновляет только epoch при повторе; смена epoch инвалидирует все client-side pending operation retries и требует явного нового connect действия с новым operationId. Helper никогда сам не переписывает epoch запроса.

Crash cases:

| Сбой | Обнаружение и достоверные данные после старта | Разрешено | Запрещено / снятие safe mode |
|---|---|---|---|
| После durable journal `requested`, до DB-зеркала | Journal доказывает начало и ставит barrier; код ещё не потреблён зеркалом, прежние ledger/identity ещё авторитетны | Повторный confirm с тем же кодом доводит зеркало (потребление кода + barrier) и продолжает с `preparing`; новые mutations запрещены уже по journal | Любые mutations и повторный запуск reset; снять barrier можно только после успешного полного reset |
| Во время записи journal фазы | Atomic rename: либо предыдущая фаза целиком, либо новая целиком; temp может быть неполон | Перепроверить J при старте/допуске и продолжить с фактически записанной фазы | Считать фазу продвинутой по отсутствию/наличию temp-файла |
| После reset journal, до/во время `preparing` | Journal и DB state показывают активный reset; исходные ledger/identity сохранены | Продолжить read-only reconciliation | Очистка ledger при unresolved/unknown; обычный provisioning |
| После проверки baseline, до ledger очистки | `network_baseline_verified` сохранён; старая операция история ещё доступна | Продолжить SQLite reset transaction | Mutations и отмена reset в обычный режим; при baseline drift — `failed_recovery_required` |
| После очистки ledger, пока старый keyring/epoch file ещё на месте | Journal указывает `ledger_reset`; DB operation tables пусты, barrier и target IDs сохранены; старые файлы не считаются текущей identity | Создать/проверить target epoch/keyring и обновить metadata | Принимать старый epoch/keyring или открыть mutations |
| После установки нового epoch, до создания нового ключа | Journal `ledger_reset` содержит target epoch/keyVersion; ledger пуст и заблокирован | Создать target keyring в подтверждённом reset workflow | Автоматически считать provisioning завершённым или открыть mutations |
| Питание потеряно при записи keyring | Atomic rename гарантирует либо старый файл, либо целый новый; temp может быть неполон. Journal/ledger barrier сохраняет reset state | Проверить target keyring; валидный переиспользовать, отсутствующий/повреждённый пересоздать внутри reset | Использовать повреждённый/старый keyring; обычная генерация вне reset |
| Новый keyring создан, но reset не завершён | Target epoch/keyVersion и валидный keyring сверяются с journal; ledger может быть ещё старой metadata version | Завершить metadata update, cross-check и reset phases | Connect/rollback side effects до общего `completed` |
| Клиент потерял HTTP ответ | resetId известен клиенту; `GET /api/v1/status` возвращает текущий epoch/reset phase, если доступна session | Повторить GET/reset status; повторить фазу 2 только с тем же resetId и исходным epoch, чтобы получить текущую фазу | Создавать новый resetId автоматически или считать HTTP disconnect отменой. После завершения старый epoch отвергается; GET status с актуальным epoch показывает completed |
| Клиент потерял ответ фазы 1 (код не получен) | Challenge живёт до TTL, код повторно не выдаётся и не восстанавливается из HMAC | Дождаться истечения либо явно начать новый запрос с новым resetId | Подбирать код перебором сверх лимита попыток; считать pending подтверждённым reset |
| Неверный/истёкший код фазы 2 | Счётчик попыток challenge, TTL и guard устройства в control row | Повторить ввод в пределах лимитов или запросить новый challenge после истечения | Открывать mutations или начинать reset без валидного кода |
| Достигнут лимит неудач / cooldown | Guard durable с `cooldownUntil`; новый resetId и restart helper лимит не сбрасывают | Дождаться `retryAfterSeconds`; после истечения счётчик сбрасывается первой попыткой | Выдавать новый код, принимать confirm или сбрасывать guard сменой resetId |

Reset idempotency привязана к `(deviceEpoch, resetId)`: фаза 1 идемпотентно создаёт один challenge, фаза 2 атомарно потребляет код один раз. Параллельный/повторный confirm с той же парой после потребления возвращает активный reset state и не запускает вторую очистку. Reset с другим ID пока pending активен или reset выполняется получает `operation_in_progress`. После завершения повторный confirm со старым epoch отклоняется как `device_epoch_mismatch`; статус завершения узнаётся read-only GET с текущим epoch и тем же resetId. Это безопасно при потере HTTP response и не принимает старый epoch.

## 9. Тестовые сценарии

1. UUID parsing: canonical v4 valid, uppercase normalized, malformed/brace/URN/version-invalid rejected; requestId correlation mismatch rejected.
2. Device epoch: correct current epoch accepted; missing/malformed, stale epoch after reset and uninstalled future epoch rejected before ledger lookup/admission. Missing/damaged epoch or cross-store disagreement blocks mutations and never auto-generates identity.
3. Первый `(deviceEpoch, operationId)` принят и ровно один adapter call; same tuple/same payload последовательно и параллельно при разных requestId возвращает один record.
4. Same tuple, иной SSID/password/type возвращает `idempotency_conflict`; same operationId with old epoch returns `device_epoch_mismatch`; neither changes record nor calls adapter.
5. Разные operationId одновременно: один принят, второй получает `operation_in_progress`; active `unknown` продолжает удерживать slot.
6. HTTP response loss после helper commit и socket response loss после side effect; повтор и GET восстанавливают прежнее состояние без повторного вызова adapter.
7. Разрыв до socket send → `helper_unavailable/not_sent`; разрыв после send → `helper_unavailable/unknown`; никакая transport ошибка не пишет `failed`.
8. Перезапуск helper на каждом cut point: перед adapter call, после durable `starting`, после side effect до result commit, после result commit. Reconciliation либо находит доказанное состояние, либо возвращает `unknown`, не replay-ит side effect.
9. Два helper worker/process одновременно пытаются claim-нуть один `accepted`; ровно один CAS меняет состояние на `starting` и вызывает adapter. Crash до claim позволяет безопасно продолжить; crash после durable `starting` никогда не вызывает второй begin.
10. Status polling timeout оставляет state; поздний status terminal применяет ровно один допустимый переход. `Promise.race` timeout не означает cancellation underlying operation.
11. Терминальные duplicates после API/helper restart возвращают сохранённый результат; никакой повторной state transition/rollback.
12. Rollback без resource changes (wrong password) остаётся `not_requested/required:false` и не вызывает adapter; созданный временный профиль с доказанным ownership можно восстановить; активный/используемый чужой или недоказуемый ресурс приводит к запрету side effect и `unknown`.
13. Rollback: valid failed connect, duplicate/parallel POST, successful connect rejection, unknown connect rejection, missing operation, crash во время rollback и status recovery; side effect rollback ровно один.
14. Ledger/HMAC: same canonical input gives same HMAC; changed epoch changes fingerprint; raw password absent in DB dump, WAL, logs, status and errors. Missing/corrupt key with existing DB does not generate a key and blocks connect/rollback; restoring correct key permits reconciliation; versioned rotation retains old verification key until no live row depends on it.
15. Tombstones: composite `(epoch, operationId)`, required expired marker, no SSID/password/fingerprint/key, no TTL deletion, quota blocks new admissions without deleting tombstones; confirmed factory reset clears history only after all operations reconcile and safe network baseline is proven.
16. Reset crash matrix: crash after DB marker, during preparing, after baseline, after ledger reset, after new epoch, during key write, after valid key before completed; restart never opens mutations early and safely resumes or stays `failed_recovery_required`.
17. Потеря HTTP-ответа Factory Reset и повтор `(oldEpoch, resetId)` return phase; old epoch after completion rejected; a new resetId cannot run in parallel; connect during any non-completed reset is blocked.
18. Successful reset verifies fresh epoch, matching keyring/DB/journal, empty operation/tombstone tables; stale client operation never replays under new epoch.
19. Protocol v1↔v2: exact rejection/`unsupported_version`; no fallback; strict fields and frame limit remain enforced; every v2 request except `get-identity` must carry current epoch.
20. HTTP response codes/schema and socket error codes are consistent; credentials, fingerprint and key never appear in JSON output.
21. Factory Reset confirmation: request без кода не создаёт barrier; неверный код durable увеличивает счётчик устройства до ответа и после 5 суммарных неудач (включая смену resetId и restart helper) устанавливает cooldown, во время которого новый код не выдаётся и confirm не принимается; истёкший/потреблённый код не запускает reset; валидный код потребляется ровно один раз (journal `requested` пишется до DB-зеркала), параллельные/повторные confirm с тем же resetId не запускают вторую очистку; потеря ответа фазы 1 не даёт восстановить код; pending не блокирует обычные операции, после journal-barrier — блокирует; ответ фазы 1 содержит `Cache-Control: no-store`, код отсутствует в логах, URL, status-ответах и постоянном хранилище в открытом виде.
25. Admission/reset mutual exclusion (§8.1 п.0): параллельный worker не может пройти journal-проверку одновременно с началом reset; после crash между journal и DB-зеркалом mutations закрыты, а повторный confirm только доводит зеркало.
26. ResourceChanges durability (§4.4), crash после durable intent (транзакция A), до applying (транзакция B): запись `intent` доказывает отсутствие D-Bus-вызова; восстановление продолжает именно с транзакции B при допустимых admission conditions (либо отменяет intent как `not_applied` до любого D-Bus), без пропуска B.
27. Crash после durable applying (транзакция B), до фактического D-Bus-вызова: запись `applying` без outcome; восстановление — только reconciliation по фактическому состоянию NM, автоматический повторный вызов запрещён, недоказанное → `unknown`.
28. Crash во время D-Bus-вызова и crash после D-Bus, но до outcome commit (транзакция C): запись `applying`; только reconciliation с постфактум-фиксацией outcome либо `unknown`, слепой повтор side effect и rollback до reconciliation запрещены. Все четыре сценария также проверяются для rollback-side effects.
22. Epoch consistency matrix (§8.1): каждая комбинация J/I/K/S и фаза reset даёт либо ожидаемое совпадение, либо `identity_unavailable` без генерации epoch; частичное обновление допустимо только в `ledger_reset/new_identity_created` и только к target из J; mutations открываются только при полном совпадении и двойном `completed`.
23. Rollback safety (§4.2–4.3): неполный `completeness`, недоказанное владение, изменённый после операции ресурс, активный/чужой ресурс или `canRestore: false` дают `unknown/safety_not_proven` без единого side effect и с занятым slot; терминальный `failed` rollback не освобождает slot; pre-existing профиль с тем же SSID не становится целью по одному SSID.
24. Будущий физический источник присутствует только как helper-side сигнал: HTTP-запрос не может заявить `source: physical`, а неопределённая аппаратная семантика не открывает reset без кода.

## 10. Решения для согласования

Предложенный контракт выше однозначен для реализации как исходный вариант. Эти вопросы требуют продуктового подтверждения до включения реальных операций:

1. Можно ли начинать новую connect после уже `completed` подключения? Здесь выбран fail-closed запрет до отдельного workflow reset; Stage 2 описывает первоначальную настройку, но не повторную смену сети.
2. Допустима ли пожизненная блокировка unresolved `unknown` без ручного recovery? Контракт фиксирует safe fail-closed поведение; recovery workflow должен быть спроектирован до production deployment.
3. Какие конкретные NetworkManager объекты/поля составляют baseline-инвентарь и доказательства владения для реального adapter? Критерии §4.1–4.2 (baseline до side effect, стабильный resourceId, метод доказательства, optimistic-concurrency) зафиксированы; перечень полей зависит от ещё не реализованного adapter.
4. При старом helper во время обновления нужен ли rolling/mixed-version deployment? Текущий контракт выбирает coordinated v2 upgrade с fail-closed отказом; capability negotiation пока не задан.
5. Какая аппаратная семантика у будущей физической кнопки (какое событие = request, какое = confirm) и кто выполняет операторское recovery из `failed_recovery_required`? Двухфазный код (§8.2) и роль кнопки как helper-side источника зафиксированы, GPIO и схема не определяются этим документом.
6. Требует ли UI/клиент явного отображения `unknown` и ручного recovery пути? API значение зафиксировано, UX/операторский инструмент пока не определён.

## 11. Аудит контракта (Stage 2.2.3.1, закрытие)

Полный проход по пунктам задания — operationId/requestId (§1, дубликат requestId теперь явный), HMAC и жизненный цикл ключей (§2; при первоначальном provisioning ключ создаётся только при полном отсутствии артефактов, иначе safe mode), атомарное резервирование и единственный connect slot (§2, §4.3), состояния и переходы (§3), восстановление и reconciliation (§3, §8), семантика `unknown` (§3), rollback и `resourceChanges` (§4, §4.1–4.3), tombstone/retention (§8), Factory Reset (§5, §8, §8.2), deviceEpoch (§1, §8.1), HTTP API (§5), Unix socket v2 (§6), защита от повтора побочных эффектов (§2–§4, §8).

Исправленные противоречия:

1. Подтверждение reset одним `{confirm: true}` заменено двухфазным одноразовым кодом с TTL и лимитом попыток (§5, §8.2); добавлены состояния `confirmation_pending` и ошибки `reset_confirmation_invalid/expired`. Единый crash-safe порядок reset — journal первым под admission lock (§8.1), DB-first исключения отменены; защита от перебора — durable guard устройства с cooldown (§8.2.1), а не счётчик одного resetId; долговечность `resourceChanges` — протокол intent → D-Bus → outcome (§4.4).
2. `failed` rollback мог ошибочно освободить connect slot при невосстановленных ресурсах; теперь slot освобождают только доказанное `required: false` или `rollback.completed`, а `requested → failed` без adapter-вызова запрещён (это `unknown/safety_not_proven`).
3. Первичный источник epoch был назван то identity manifest, то journal; теперь journal — единственный первичный, остальные — реплики с матрицей сравнения и порядком обновления (§8.1).
4. Путь `GET /api/v1/device/status` исправлен на `GET /api/v1/status`; уточнено, каким epoch запрашивается reset-status до и после epoch switch.
5. Различаются повтор того же operationId после `completed` (`200` результат) и новый operationId после `completed` (`409`); убран факультативный код `operation_completed` из основного пути.
6. Для tombstone уточнено: повтор с любым payload — `operation_unknown`, а не `idempotency_conflict`, так как fingerprint удалён.
7. Для `resourceChanges` добавлены baseline-инвентарь до side effect, методы доказательства владения, `completeness`, optimistic-concurrency проверка и разделение ответственности ledger/adapter/helper (§4.1–4.2); прежний текст позволял трактовать rollback как автоматическое следствие ошибки connect.
8. Для недоступной identity добавлен явный `503 identity_unavailable` без epoch в status/`get-identity` вместо молчаливого предположения о текущем epoch.
9. Ресурсный протокол усилен до intent → applying → D-Bus → outcome с отдельными durable-транзакциями A/B/C (§4.4): совмещение intent и applying в одной транзакции запрещено, поэтому `intent` однозначно означает «D-Bus не вызывался», а `applying` — «результат неопределён, только reconciliation»; §3 (`accepted`/`starting`) и startup recovery (§8) приведены к той же семантике, rollback-side effects следуют тому же протоколу.

Ранее согласованные решения не изменены: UUIDv4 operationId/requestId, HMAC-SHA-256 fingerprint без хранения секретов, fail-closed ledger, шесть состояний операции, семантика `unknown` без слепого повтора, одна активная connect-операция, 7-дневный retention с бессрочными tombstone и лимитом, смена epoch только при подтверждённом Factory Reset.

## Сверка с фактическим кодом и STAGE2_SPEC

### Фактические несовпадения с кодом (ожидаемые для подготовительного этапа)

- `src/server/api-server.js` не читает `Idempotency-Key`, сам получает operationId от adapter и не гарантирует HTTP retry safety.
- `MockNetworkManagerAdapter.beginConnect()` генерирует operationId внутри процесса; helper protocol v1 `begin-connect` payload разрешает только `ssid/password`.
- `HelperService` дедуплицирует только 2048 requestId в process memory, повтор отвергает как `invalid_request`; eviction и restart снимают защиту.
- `operation-tracker.js` через `Promise.race()` не отменяет status Promise и переводит timeout/ошибку чтения в `failed`; это противоречит предлагаемому правилу, что timeout не является доказанным operation failure.
- `OperationCompletionHandler` и `SetupStateMachine` хранят состояние только в памяти; обработка терминальности — Map с лимитом 256, переход глобально проверяет лишь `CONNECTING`.
- HTTP status GET не возвращает unknown state из ledger; rollback endpoint напрямую вызывает adapter и не имеет rollback state/idempotency.
- `UnixSocketClient` использует новый requestId на каждый вызов и не повторяет уже отправленный frame; протокол версии 1 строго отвергает неизвестные поля.
- Текущий код не имеет `deviceEpoch`, identity manifest, reset journal или Factory Reset endpoint; epoch и reset flow — будущий контракт, не существующая гарантия.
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

