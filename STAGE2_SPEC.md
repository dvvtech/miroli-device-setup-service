# Miroli Device Setup Service — окончательное ТЗ Stage 2

## 1. Назначение

Реализовать локальный сервис первоначальной настройки Wi-Fi на Raspberry Pi. Владелец подключается к заводской точке `Miroli-Setup-XXXX` по индивидуальному QR-коду, выбирает домашнюю сеть и передаёт пароль локальному устройству. Работа не зависит от интернета, облачного backend, MagicMirror или графической сессии.

Stage 2 включает структуру Node.js проекта, изолированный привилегированный helper, адаптер NetworkManager, локальный API, мобильный экран и обработку ошибок. Реальная активация AP на текущем Raspberry Pi и переключение его активного `wlan0` на домашнюю сеть не входят в автоматические проверки Stage 2; это отдельный согласуемый этап.

## 2. Зафиксированные решения

- У каждого серийного зеркала собственные стабильные SSID и пароль AP, подготовленные на заводе. QR содержит SSID, тип защиты и пароль AP, но не setup token и не домашние учётные данные.
- Для разработки на тестовом Pi допускаются временные SSID/PSK. Тестовые значения должны генерироваться случайно, быть доступны только локальному владельцу через защищённый provisioning путь, не попадать в логи/репозиторий/открытый JSON и не использоваться в серийном provisioning.
- Серийная генерация QR и наклейки — будущий производственный этап. Stage 2 документирует совместимый QR payload, но не реализует производственный процесс печати.
- Веб-сервис работает от отдельного непривилегированного системного пользователя. Отдельный helper выполняет узкие операции NetworkManager через локальный Unix socket.
- Все операции с реальной радиосвязью проходят через NetworkManager. Собственное управление драйвером, `hostapd` или прямое программирование адаптера не добавлять.
- Существующие Netplan YAML, текущий NM-профиль домашней сети и автозапуск MagicMirror не менять.
- AP-профиль не автозапускается. Потеря сети сама по себе не включает setup AP.
- Архитектурный контракт операций — `STAGE2_2_3_1_OPERATION_CONTRACTS.md` (далее «контракт»): durable SQLite Operation Ledger в helper — источник истины для долговременного состояния операций; детали идемпотентности, crash recovery, resourceChanges, Factory Reset, deviceEpoch, retention/tombstones и protocol v2 определяются контрактом, а не дублируются здесь.
- `operationId` (UUID v4 клиента) стабилен для одной логической операции и используется для идемпотентности; `requestId` идентифицирует отдельный транспортный обмен Unix socket и не заменяет `operationId` (контракт §1–§2).

## 3. Ограничение на тестовом Raspberry Pi

До отдельного согласованного этапа сервис и тесты не должны активировать AP на `wlan0`, деактивировать текущий домашний профиль, подключать новое домашнее соединение или автоматически выполнять rollback через реальную радиосвязь.

В Stage 2 разрешено:

- реализовать и проверить API, UI, state machine и helper на mock NetworkManager;
- читать состояние и сканировать Wi-Fi через NetworkManager без активации профиля;
- сформировать и проверить отдельный AP-профиль как неактивную конфигурацию с `autoconnect=false`, если он нужен для интеграции; не менять существующие профили и не применять Netplan;
- проверять D-Bus сериализацию и профильные настройки без их активации.

В Stage 2 запрещено:

- запускать `nmcli device wifi hotspot`, `nmcli connection up/down`, удалять/изменять действующие профили, менять адреса `wlan0` или применять `netplan`;
- включать экспериментальный AP или пытаться тестировать AP+client concurrency на единственном live интерфейсе;
- хранить пароль реальной домашней сети в тестовых данных, fixtures, env-файлах, логах или артефактах.

Переключение радио, DHCP тест с телефоном и восстановление профиля на реальном Pi будут отдельным окном работ с подтверждённым локальным/проводным способом восстановления.

## 4. Структура проекта

Предусмотреть минимум:

```text
miroli-device-setup-service/
  README.md
  STAGE2_SPEC.md
  STAGE2_2_3_1_OPERATION_CONTRACTS.md  # авторитетный контракт операций Stage 2.2.3.1
  package.json
  src/
    server/             # HTTP API и статика
    setup/              # state machine, токены, валидация
    network/            # интерфейс адаптера и D-Bus клиент
  helper/
    service/            # allowlisted NetworkManager операции; SQLite Operation Ledger, HMAC keyring, reset journal
    protocol/           # схема запросов/ответов Unix socket (целевая версия v2, контракт §6)
  web/
    index.html
    styles.css
    app.js
  systemd/
    miroli-device-setup.service
    miroli-device-setup-helper.socket
    miroli-device-setup-helper.service
  test/
    unit/
    integration-mock/
```

Фактические имена файлов можно упростить, сохранив границы между web/API, state machine и привилегированными операциями. Node.js 22, без тяжёлого frontend framework и без зависимости от облачных npm/CDN ресурсов при runtime.

## 5. Процессы и Unix socket

### Web/API процесс

- Отдельный системный аккаунт `miroli-setup`, без интерактивного shell и без root.
- Читает статические файлы. Временное состояние сессии/bootstrap хранится только в памяти процесса; долговременное состояние **операций** в API не хранится — authoritative durable SQLite Operation Ledger находится в helper (контракт §2, §8). API может держать лишь наблюдаемый кэш состояния, который при старте/опросе синхронизируется с helper и никогда не переопределяет ledger. Постоянное состояние без секретов при необходимости — в `/var/lib/miroli-device-setup` с правами владельца соответствующего процесса.
- Не имеет прямого доступа к произвольному запуску команд. Не использует shell для пользовательских строк.
- HTTP listener запускается только в setup mode и только на AP-адресе `192.168.4.1`; когда AP выключен, listener закрыт. На тестовом Pi при выключенном gate listener не поднимается.

### Privileged helper

- Отдельный root-owned helper, активируемый systemd socket unit. Unix socket расположен под `/run/miroli-device-setup/`, доступ к нему имеет только service user через выделенную группу/режим `0660`; каталог `0750`.
- Helper вызывает NetworkManager D-Bus, не shell. Он не принимает произвольные D-Bus методы, произвольные настройки профиля, имя интерфейса или путь к файлу от клиента.
- Разрешённые операции и поля фиксированы целевой wire-версией v2 (контракт §6): `get-identity`, `get-status`, `scan-wifi`, `ensure-setup-profile` (неактивный профиль), `begin-connect` (выключен feature gate на live Pi), `operation-status`, `rollback` (только mock или явный radio-test gate), `factory-reset-request`, `factory-reset-confirm`, `factory-reset-status`. Helper принимает решения об admission и идемпотентности и владеет durable operation state; API только передаёт запрос и читает результат (контракт, «Назначение и границы»).
- Helper выполняет admission под device-wide admission lock и перед каждой изменяющей операцией заново проверяет reset journal: активный Factory Reset/barrier/`failed_recovery_required` запрещает admission независимо от зеркала в SQLite (контракт §8.1). Ledger недоступен — fail-closed, side effect не запускается (`503 ledger_unavailable`).
- В сообщениях сокета не логировать PSK/пароль, session token, полное содержимое профиля, произвольные D-Bus ошибки, если те могут содержать secret. Логи содержат operation ID, тип операции, длительность и нормализованный код результата.
- Максимальный размер frame 16 KiB, одна JSON-команда на frame, таймаут и проверка версии протокола. Ограничить частоту `scan`/`connect`.
- Socket/helper не должны иметь API-метод для запуска системной команды или чтения произвольного файла.

## 6. NetworkManager адаптер

- Реализовать узкую D-Bus обёртку над установленным NetworkManager 1.52.1. Интеграционные тесты используют mock D-Bus/adapter и не активируют Wi-Fi.
- Сканирование возвращает SSID, BSSID при необходимости, частоту/уровень сигнала и флаг защиты; не возвращает PSK. Скрытые SSID не добавлять в UI автоматически.
- Отдельный AP profile имеет фиксированный `wlan0`, режим `ap`, защищённый WPA2-PSK (WPA3 включать только после проверки клиентской совместимости), IPv4 `192.168.4.1/24`, shared IPv4/DHCP и `autoconnect=false`.
- Страна/канал не хардкодятся без подтверждённого региона. Stage 2 не меняет регуляторный домен; AP radio test заблокирован до его проверки.
- Новый домашний профиль создаётся отдельно от Netplan-generated профиля и активируется только при включённом radio-test gate. Строки SSID/password являются значениями профиля, а не shell-фрагментами.
- Домашний пароль сохраняет NetworkManager в своём системном профиле с root-only доступом. Сервис не создаёт собственную долговременную копию пароля.
- Старый профиль не удаляется до подтверждения нового соединения. Успех требует NM activation и IPv4 address. Одна лишь ассоциация с AP без IPv4 не является успехом.
- AP и managed могут конфликтовать на одном радио/канале. State machine не обещает одновременную доступность страницы после начала переключения.
- Каждое изменение ресурса протоколируется в `resourceChanges` до side effect: baseline-инвентарь, стабильный `resourceId`, доказательство владения; секреты в журнал не пишутся (контракт §4.1).
- Durable-последовательность на каждое изменение, включая rollback: отдельная транзакция intent → отдельная транзакция applying → только после её commit вызов D-Bus → отдельная транзакция outcome. Совмещение intent и applying в одной транзакции запрещено: `intent` после restart доказывает, что D-Bus не вызывался; `applying` без outcome — неопределённый результат, только reconciliation, без слепого повтора (контракт §4.4).

## 7. State machine и поведение

Состояния:

1. `NORMAL` — домашний профиль активен или сохранён; AP и setup API закрыты.
2. `SETUP_STARTING` — AP активируется только при первом provisioning/no configured profile или по явной команде; в live Pi Stage 2 переход заблокирован gate.
3. `SETUP_READY` — AP активен, API слушает `192.168.4.1`, выдаётся bootstrap token.
4. `CONNECT_REQUESTED` — валидация входа, создание нового профиля без удаления старого.
5. `CONNECTING` — попытка подключения; UI показывает предупреждение о потере AP.
6. `CONNECTED` — NetworkManager сообщает activated и присутствует IPv4; завершить операцию, AP выключается в будущей разрешённой радиореализации.
7. `RECOVERY` — только **подтверждённый** отказ нового соединения (результат подтверждён NetworkManager или reconciliation и зафиксирован в ledger как `failed`): при доказанном владении изменёнными ресурсами вернуть прежнее безопасное состояние (включая AP там, где это предусмотрено workflow), повторно открыть setup API и дать пользователю безопасно повторить ввод **новой** логической попыткой. Если отказ подтверждён, но владение доказать не удалось, AP автоматически не восстанавливается и NetworkManager не изменяется: система остаётся в безопасном состоянии, а дальнейший recovery выполняется отдельным механизмом восстановления (recovery-механизм фиксируется при его разработке; до него side effects запрещены). Чужие и ранее существовавшие профили при этом не затрагиваются. При неопределённом результате операции (`unknown`) автоматического rollback нет, состояние NetworkManager автоматически не меняется и workflow в `RECOVERY` не переходит: сначала reconciliation, до доказанного результата система остаётся в безопасном состоянии.

Состояния workflow выше — агрегат UI/API и не источник истины для отдельной операции. Состояния логической операции (`accepted`, `starting`, `in_progress`, `completed`, `failed`, `unknown`) authoritative хранятся в helper ledger (контракт §3); одновременно допускается только одна активная connect-операция (connect slot).

После `beginConnect()` отдельный ограниченный `OperationTracker` отслеживает результат независимо от HTTP клиента: заданный интервал, общий timeout ожидания, timeout чтения статуса и максимальное число опросов. Подтверждённый терминальный результат из ledger передаётся `OperationCompletionHandler` ровно один раз. Timeout ожидания или ошибка чтения статуса **не** переводят операцию в `failed` и не доказывают провал: запись остаётся в последнем известном/`unknown` состоянии до reconciliation; workflow может показать неопределённость результата (не состояние `RECOVERY` и не ложный терминальный отказ) и ждёт reconciliation либо подтверждённого результата из ledger. GET status остаётся read-only и не запускает этот handler.

Потеря интернета на уже настроенном устройстве не переводит его в `SETUP_STARTING`. Ошибки scan/NetworkManager не должны оставлять сервис в бесконечном `CONNECTING`. Результат операции не содержит пароль.

На перезагрузке временное (сессионное) состояние API сбрасывается, но durable ledger в helper сохраняется: незавершённые операции проходят startup reconciliation, недоказанный результат становится `unknown`, слепой повтор side effect запрещён (контракт §3, §8). Сервис не должен стартовать AP из-за одного факта отсутствия интернета. После некорректного прерывания допускается восстановление в normal mode при работающем профиле; вход в setup mode — только по определённому provisioning состоянию/явному действию.

## 8. API и браузерная сессия

Listener существует только на AP во время setup mode. Все ответы с настройками и секретами имеют `Cache-Control: no-store`; статические ресурсы локальные.

| Endpoint | Поведение |
| --- | --- |
| `GET /` | Мобильная страница; bootstrap token выдаётся отдельным no-store ответом только в setup mode |
| `GET /api/v1/bootstrap` | Однократно выдаёт короткоживущий bootstrap token в JSON body только при активной AP-сессии |
| `POST /api/v1/session` | Принимает bootstrap token в JSON body, потребляет ровно один раз, выдаёт короткую in-memory session cookie |
| `GET /api/v1/status` | Возвращает состояние режима, `deviceEpoch` и reset phase (bootstrap read без epoch header; при `identity_unavailable` — `503` без epoch) |
| `GET /api/v1/wifi/networks` | Возвращает актуальный список доступных сетей |
| `POST /api/v1/wifi/connect` | Требует `Idempotency-Key: <operationId>` и `X-Miroli-Device-Epoch`; принимает `{ssid,password}`; новая операция — `202`, повтор того же ID и payload — существующий результат (`202`/`200`), тот же ID с другим payload — `409 idempotency_conflict`; пароль никогда не возвращается (контракт §5) |
| `GET /api/v1/operations/{id}` | Требует epoch header; read-only возвращает authoritative состояние/нормализованную ошибку из ledger, включая `unknown` |
| `POST /api/v1/operations/{id}/rollback` | Требует epoch header; отдельная идемпотентная изменяющая операция над ресурсами исходного operationId, разрешается только при radio gate либо явном mock-test разрешении с `MockNetworkManagerAdapter` и только при доказанном владении ресурсами (контракт §4) |
| `POST /api/v1/device/factory-reset/request` | Фаза 1 двухфазного reset: создаёт одноразовый confirmation code (ответ `no-store`); barrier не ставит |
| `POST /api/v1/device/factory-reset/confirm` | Фаза 2: потребляет код, ставит barrier и запускает reset (контракт §5, §8) |
| `GET /api/v1/device/factory-reset/{resetId}` | Read-only фаза reset по тому же resetId |

Token: 32 bytes OS CSPRNG, память процесса, TTL до 10 минут, одноразовый обмен; не в URL, QR, localStorage или логах. Session cookie короткоживущая, `HttpOnly`, `SameSite=Strict`, без доступа JS к cookie; `Secure` нельзя выставить при выбранном HTTP. Проверять Host/Origin, отклонять cross-origin запросы, не включать CORS.

Хранится только один активный bootstrap token. Повторный GET выдаёт новый token и инвалидирует предыдущий. Потеря ответа GET восстанавливается новым GET; потеря ответа `POST /session` требует нового bootstrap, поскольку прежний token уже потреблён. Повторная отправка потреблённого token получает 401. GET состояния операции не вызывает rollback; rollback доступен отдельным POST за radio gate.

GET состояния операции остаётся read-only. Отдельный `OperationCompletionHandler` обрабатывает подтверждённый терминальный результат из ledger: `CONNECTING` → `CONNECTED` только при состоянии `completed` и IPv4; подтверждённый `failed` переводит workflow в `RECOVERY` (см. §7: само по себе это не разрешает действий с сетью — возврат AP и rollback допустимы только при доказанном владении ресурсами; без такого доказательства NetworkManager не изменяется, а восстановление ждёт отдельного recovery-механизма). Timeout/transport-ошибка терминальным результатом не являются: операция остаётся незавершённой/`unknown` до reconciliation, handler не фиксирует ложный `failed` и не переводит workflow в `RECOVERY`; автоматический rollback и изменение NetworkManager в этом состоянии запрещены. Повторный вызов для уже обработанного operation ID идемпотентен и не вызывает rollback.

Пока live radio gate выключен, endpoint подключения не должен доходить до mutation helper: возвращать понятный `423 radio_mutations_disabled`. Unit/mock integration могут включать `allowMockConnectForTests` только с `MockNetworkManagerAdapter`; это разрешение не включает radio gate и не может быть использовано с иным адаптером.

SSID и пароль ограничить размером/валидным UTF-8 по возможностям Wi-Fi/NetworkManager. Пароль принимать только в POST body. Ограничить число попыток, body size и параллельные connect операции: допускается ровно одна активная connect-операция, вторая с другим ID получает `409 operation_in_progress` (контракт §2). Ошибки наружу нормализовать по каталогу контракта §7 (например, `wrong_password`, `network_not_found`, `network_manager_unavailable`, `idempotency_conflict`, `ledger_unavailable`), не возвращать вывод D-Bus/NetworkManager. Коды ошибок HTTP и socket единообразны; transport `helper_unavailable` с `outcome: not_sent|unknown` не подменяет состояние операции.

### Factory Reset и deviceEpoch (кратко; детали — контракт §5, §8.1–8.2)

- Factory Reset выполняется только по двухфазному протоколу: запрос challenge → ручной ввод одноразового кода → барьер и выполнение. Confirmation code подтверждает лишь свежесть намерения в сессии и защищает от CSRF/replay; он **не** является вторым фактором аутентификации, доказательством личности владельца или права собственности — любой держатель setup-сессии может запросить код.
- Защита от перебора кода — счётчик и cooldown на уровне устройства в durable ledger, а не на resetId: новый resetId лимит не сбрасывает; счётчик переживает restart helper.
- `deviceEpoch`: первичный источник — reset journal; identity manifest, keyring manifest и SQLite metadata — согласованные реплики. Несогласованность/повреждение — `identity_unavailable`, helper в безопасном режиме без автоматической генерации epoch; на время критических фаз reset операции блокируются, а повтор старого operationId с прежним epoch после reset не оживляет старую операцию (новый epoch требует нового operationId).

## 9. HTTP и локальная безопасность

Для первого релиза допускается HTTP только в изолированной WPA2/WPA3 setup AP, без интернета/upstream routing и при короткой сессии. Это снижает настройочную сложность self-signed сертификатов на телефонах, но не обеспечивает TLS: любой участник, знающий пароль AP, находится в доверенной Wi-Fi зоне. Token не заменяет уникальный AP PSK и не является защитой от такого участника.

Если NetworkManager shared mode добавляет NAT/upstream в активном окружении, он должен быть отключён/исключён в конфигурации setup профиля или это поведение проверено отдельно; в setup сети интернет не нужен. API и helper должны быть недоступны на домашнем интерфейсе.

## 10. Уникальные credentials и QR

- Серийный SSID: `Miroli-Setup-XXXX`; XXXX — стабильный ID зеркала. Для серийной партии предпочтительно 6–8 hex символов, чтобы снизить риск коллизий; формат с 4 символами поддерживается для текущего макета.
- Серийный AP PSK создаётся на заводе CSPRNG и уникален для устройства. Он не отправляется в облако, не пишется приложением в open JSON/logs и доступен владельцу через заводской QR.
- В development режимах допускается случайный временный PSK; он не коммитится и не выводится в лог. В Stage 2 не реализовывать печать наклейки/заводской QR.
- Для разработки временные SSID/PSK показываются только локальному администратору отдельной интерактивной provisioning-командой или в контролируемом factory console output; не отдавать их через обычный web API. Не перенаправлять вывод команды в journald/build log, после настройки QR не сохранять как общий артефакт.
- QR payload совместим с Wi-Fi QR форматом, например `WIFI:T:WPA;S:Miroli-Setup-A82F;P:<AP-password>;H:false;;`. Экранировать специальные символы. QR-картинка является секретным артефактом и не сохраняется в Git/общих build artifacts.
- Setup token в QR не включать. После сканирования владелец вручную открывает `http://192.168.4.1`.

## 11. Mobile UX

- Страница mobile-first, работает офлайн, без внешних шрифтов/скриптов/CDN.
- Показывает состояния сканирования, список SSID, уровень/тип защиты, refresh, поле пароля с переключением видимости, submit, progress и нормализованную ошибку.
- Перед connect предупреждает: страница может отключиться, пока зеркало переключает сеть.
- На подтверждённой ошибке AP возвращается; повторный вход показывает причину и позволяет повторить. При неопределённом результате (`unknown`) повтор той же логической попытки использует прежний `operationId`; новый ID создаётся только для новой попытки по явному действию владельца.
- На успехе AP выключается только после подтверждения NM activation и IPv4. Страница до попытки объясняет: если через 30 секунд setup SSID перестал быть виден, устройство завершило настройку; телефон можно вернуть в домашний Wi-Fi. Если setup SSID снова виден, подключиться и прочитать результат.
- Для Stage 2 UI можно проверить эмуляцией состояния. UI не должен утверждать, что реальное соединение установлено, пока helper не вернул подтверждённый результат.
- Captive portal, облачный login, account linking и автоматическое DNS interception не реализовывать.

## 12. systemd и права

- Отдельный `miroli-device-setup.service`, independent от графической сессии/MagicMirror, запускается после NetworkManager и restart on failure.
- Отдельный helper socket/service с собственными ограничениями. Helper не объединять с web process.
- Включить systemd hardening, насколько позволяет D-Bus/NetworkManager доступ: `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem`, `ProtectHome`, `RestrictAddressFamilies` и writable paths только необходимые. Не назначать `CAP_NET_ADMIN` web сервису.
- Логи через journald без SSID полного профиля, PSK, token, body, cookie, confirmation code или secret-bearing error. Системные profile keyfiles должны иметь root-only права `0600`.
- Helper state directory (SQLite ledger, keyring с режимом `0600`, identity/keyring manifests, reset journal) доступен только helper; web/API процесс ledger не открывает. Writable paths systemd helper ограничиваются этим каталогом и socket runtime.
- Не менять существующий `~/.config/labwc/autostart`, MagicMirror systemd/PM2 и конфигурацию модулей.

## 13. Проверки и критерии приёмки

### Автоматизированные проверки Stage 2

- Unit: валидация SSID/password, token TTL/одноразовость, state transitions, error normalization, отсутствие секрета в сериализованных ответах и логах.
- Helper protocol v2: принимаются только allowlisted операции и поля, отвергаются oversized/invalid frames, unknown operation и arbitrary command payload; v1 не принимается как молчаливая замена, fallback на v1 запрещён (контракт §6).
- Operation Ledger (Stage 2.2.3.2): атомарное резервирование, HMAC fingerprint без секретов в БД/логах, идемпотентность при повторах и параллельных запросах, единственный connect slot, fail-closed при недоступности ledger, retention 7 дней с бессрочными tombstones без TTL-удаления.
- Mock integration: scan success/failure, NM unavailable, wrong password, network disappears, activation without IPv4, successful activation, helper restart и rollback.
- Operation lifecycle: POST connect → CONNECTING → CONNECTED/RECOVERY через отдельный ограниченный tracker, повторное уведомление без повторного перехода.
- Crash recovery/resourceChanges: cut-points после durable intent, после durable applying, во время D-Bus, после D-Bus до outcome — восстановление только reconciliation, слепой повтор side effect отсутствует; intent и applying никогда не пишутся одной транзакцией (контракт §4.4).
- Timeout семантика: timeout ожидания/poll и разрыв HTTP/socket не переводят операцию в `failed`; результат различает `not_sent`, подтверждённый `failed`, `unknown` и исход reconciliation. Rollback без доказанного владения не вызывает side effect.
- Factory Reset: двухфазное подтверждение, устройствонный cooldown от перебора, блокировка операций на критических фазах, согласованность epoch между journal/manifests/SQLite, запрет оживления старых operationId после reset.
- HTTP: listener gated by setup mode, body-only credentials, no-store, CORS off, Host/Origin validation, session expiry, rate limit.
- UI: viewport/mobile states для scan, connecting, failure, success/connection lost; никакой runtime зависимости от интернета.
- Service files: system user, socket permissions, restart policy и hardening можно статически проверить; установка на рабочий Pi — отдельный deploy activity.

### Реальный Pi до отдельного radio-stage

- Read-only NetworkManager status/scan допустимы.
- Не активировать никакой профиль на `wlan0`, не выполнять connect/disconnect, не запускать AP, `netplan apply` или перезагрузку.
- Любая операция, которая может переключить текущий Wi-Fi, должна проверяться только в отдельном согласованном radio-stage с локальным/проводным восстановлением.

### Готовность Stage 2

- Запускается непривилегированный web процесс и отдельный helper/socket.
- UI/API полностью проверяются mock тестами; нет зависимости от облака.
- Секреты не появляются в логах, исходниках, тестовых fixtures и UI response.
- Durable ledger в helper является источником истины по операциям; после restart незавершённые операции восстанавливаются reconciliation без повторного side effect, tombstones защищают истёкшие operationId от повторного использования.
- Созданный AP профиль имеет уникальные credentials, WPA2/WPA3, shared IPv4/DHCP параметры и `autoconnect=false`; он не активирован на live Pi в этом этапе.
- Текущий Netplan, активный домашний профиль, связь Pi и автозапуск MagicMirror остались неизменными.
- Отдельно помечено, что real AP association, телефонный DHCP и handoff на домашнюю сеть ещё не испытаны.

## 14. Реализация по порядку

1. Осмотреть папку проекта и локальные инструкции; создать структуру Node.js, минимальные зависимости и mock adapter.
2. Добавить системного пользователя/helper/socket/systemd unit как артефакты проекта; live install выполнять отдельно от разработки, web не запускается от root.
3. **Stage 2.2.3.2 — SQLite Operation Ledger в helper:** схема, HMAC keyring, атомарная admission и единственный connect slot, состояния контракта §3, retention/tombstones, startup reconciliation. Следующий этап после согласования настоящего документа; реализуется отдельным заданием по контракту, без перехода к реальному NetworkManager.
4. Перевести API/helper на стабильный клиентский `operationId`, epoch-заголовки и wire protocol v2 (контракт §5–§6), включая Factory Reset endpoints и защиту confirmation code.
5. Реализовать NetworkManager D-Bus адаптер и тесты с протоколом resourceChanges intent→applying→D-Bus→outcome (контракт §4.4). На live Pi оставить read-only; не активировать профили.
6. Реализовать AP/profile factory с `autoconnect=false`, переключение и rollback как gated функции только при доказанном владении ресурсами; в default development config реальная активация и домашний connect выключены.
7. Добавить API, token/session, mobile UI и безопасную обработку секретов.
8. Добавить recovery state machine, mock fault injection и критерии приёмки.
9. Выполнить локальные тесты и review артефактов. Не включать radio gate и не делать deploy/reboot без отдельного radio-stage.

## 15. Вне объёма Stage 2

Серийный генератор/печать QR-наклейки, облачный backend, учётная запись, SignalR, удалённое управление, назначение GPIO без схемы, изменение Netplan, изменение MagicMirror и тест реального переключения Wi-Fi на Raspberry Pi.

## Stage 2.2.1: Helper protocol и Unix socket transport

Реализован транспорт между независимыми непривилегированными Node.js процессами. Wire framing: 4-byte unsigned big-endian payload length и один UTF-8 JSON объект, размер 1–16 KiB. Запрос содержит ровно `version`, UUID `requestId`, allowlisted `operation` и object `payload`; ответ содержит `version`, тот же `requestId`, boolean `ok` и ровно `result` либо `error: { code }`. Неизвестные поля и версии отклоняются. Helper хранит до 2048 последних request IDs и отклоняет повторные IDs.

Helper ограничивает одновременно подключённых клиентов и очередь запросов, закрывает malformed/idle соединения и поддерживает graceful shutdown. `UnixSocketNetworkManagerAdapter` доступен при `MIROLI_NETWORK_ADAPTER=unix-socket`; mock остаётся режимом по умолчанию. Запросы не повторяются после отправки. Отказ transport нормализуется в `helper_unavailable`.

Все изменяющие операции ограничены mock adapter; rollback дополнительно требует отдельного тестового разрешения. Основной Node.js Unix server получает peer PID/UID/GID через Linux N-API binding на `accept4()`/`SO_PEERCRED`, проверяет обязательные UID и GID allowlists до передачи fd в JS и fail-closed закрывает peer при ошибке или неполных credentials. NetworkManager D-Bus adapter остаётся production prerequisite.

Linux socket parent проверяется как реальный каталог без symlink, с ожидаемыми владельцем/группой и режимом `0750`; socket получает `0660`. Stale path удаляется только если это socket текущего UID в защищённом parent и не отвечает на probe. Устойчивость удаления основана на невозможности записи других UID в проверенный каталог; полноценное устранение pathname TOCTOU предпочтительно обеспечить systemd socket activation в production. Отдельная системная группа и systemd units здесь не создаются.

`npm run test:integration-helper` запускается в Ubuntu GitHub Actions и не пропускает Linux process tests. Windows пропускает Linux-specific socket tests. Отдельный C-прототип `experiments/linux-so-peer-cred/peercred-server.c` остаётся экспериментом; основной Node server использует addon из `native/peer_credentials.cc`.

Request ID deduplication ограничена FIFO окном последних 2048 ID в памяти процесса. Повтор внутри окна отклоняется; параллельный duplicate регистрируется синхронно до первого await, поэтому side effect запускается один раз. При overflow вытесняется самый старый ID, и его последующий повтор может исполниться; после helper restart весь cache сбрасывается. Клиент автоматически повторяет только connect attempt до установления соединения, но никогда не повторяет уже отправленный запрос.

Примечание к актуальному контракту: описанный выше v1-транспорт и in-memory requestId cache — реализованная историческая база Stage 2.2.1, а не целевой контракт. Целевая версия — wire protocol v2 (контракт §6): строгий envelope с `deviceEpoch`, стабильный `operationId` в payload, операции factory-reset, отказ от fallback на v1. Ограничения cache (вытеснение при overflow и сброс при restart) для защиты от повторных side effects не используются: operation-level дедупликация обеспечивается durable ledger (§2 контракта).
