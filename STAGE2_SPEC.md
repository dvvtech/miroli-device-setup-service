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
  package.json
  src/
    server/             # HTTP API и статика
    setup/              # state machine, токены, валидация
    network/            # интерфейс адаптера и D-Bus клиент
  helper/
    service/            # allowlisted NetworkManager операции
    protocol/           # схема запросов/ответов Unix socket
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
- Читает статические файлы и хранит временное состояние операции только в памяти; постоянное состояние без секретов при необходимости — в `/var/lib/miroli-device-setup` с правами владельца сервиса.
- Не имеет прямого доступа к произвольному запуску команд. Не использует shell для пользовательских строк.
- HTTP listener запускается только в setup mode и только на AP-адресе `192.168.4.1`; когда AP выключен, listener закрыт. На тестовом Pi при выключенном gate listener не поднимается.

### Privileged helper

- Отдельный root-owned helper, активируемый systemd socket unit. Unix socket расположен под `/run/miroli-device-setup/`, доступ к нему имеет только service user через выделенную группу/режим `0660`; каталог `0750`.
- Helper вызывает NetworkManager D-Bus, не shell. Он не принимает произвольные D-Bus методы, произвольные настройки профиля, имя интерфейса или путь к файлу от клиента.
- Разрешённые операции и поля фиксированы: `get-status`, `scan-wifi`, `ensure-setup-profile` (неактивный профиль), `begin-connect` (выключен feature gate на live Pi), `operation-status`, `rollback` (только mock или явный radio-test gate).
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

## 7. State machine и поведение

Состояния:

1. `NORMAL` — домашний профиль активен или сохранён; AP и setup API закрыты.
2. `SETUP_STARTING` — AP активируется только при первом provisioning/no configured profile или по явной команде; в live Pi Stage 2 переход заблокирован gate.
3. `SETUP_READY` — AP активен, API слушает `192.168.4.1`, выдаётся bootstrap token.
4. `CONNECT_REQUESTED` — валидация входа, создание нового профиля без удаления старого.
5. `CONNECTING` — попытка подключения; UI показывает предупреждение о потере AP.
6. `CONNECTED` — NetworkManager сообщает activated и присутствует IPv4; завершить операцию, AP выключается в будущей разрешённой радиореализации.
7. `RECOVERY` — ошибка нового соединения; вернуть AP, повторно открыть setup API и дать пользователю безопасно повторить ввод.

После `beginConnect()` отдельный ограниченный `OperationTracker` отслеживает результат независимо от HTTP клиента: заданный интервал, общий timeout, timeout чтения статуса и максимальное число опросов. Терминальный результат передаётся `OperationCompletionHandler` ровно один раз; timeout/ошибка чтения переводят операцию в `RECOVERY`. GET status остаётся read-only и не запускает этот handler.

Потеря интернета на уже настроенном устройстве не переводит его в `SETUP_STARTING`. Ошибки scan/NetworkManager не должны оставлять сервис в бесконечном `CONNECTING`. Результат операции не содержит пароль.

На перезагрузке временное состояние операции сбрасывается. Сервис не должен стартовать AP из-за одного факта отсутствия интернета. После некорректного прерывания допускается восстановление в normal mode при работающем профиле; вход в setup mode — только по определённому provisioning состоянию/явному действию.

## 8. API и браузерная сессия

Listener существует только на AP во время setup mode. Все ответы с настройками и секретами имеют `Cache-Control: no-store`; статические ресурсы локальные.

| Endpoint | Поведение |
| --- | --- |
| `GET /` | Мобильная страница; bootstrap token выдаётся отдельным no-store ответом только в setup mode |
| `GET /api/v1/bootstrap` | Однократно выдаёт короткоживущий bootstrap token в JSON body только при активной AP-сессии |
| `POST /api/v1/session` | Принимает bootstrap token в JSON body, потребляет ровно один раз, выдаёт короткую in-memory session cookie |
| `GET /api/v1/status` | Возвращает состояние режима и operation ID |
| `GET /api/v1/wifi/networks` | Возвращает актуальный список доступных сетей |
| `POST /api/v1/wifi/connect` | Принимает `{ssid,password}` в JSON body; возвращает `202` и operation ID, пароль никогда не возвращает |
| `GET /api/v1/operations/{id}` | Возвращает состояние/нормализованную ошибку операции |
| `POST /api/v1/operations/{id}/rollback` | Отдельная изменяющая операция, разрешается только при radio gate либо явном mock-test разрешении с `MockNetworkManagerAdapter` |

Token: 32 bytes OS CSPRNG, память процесса, TTL до 10 минут, одноразовый обмен; не в URL, QR, localStorage или логах. Session cookie короткоживущая, `HttpOnly`, `SameSite=Strict`, без доступа JS к cookie; `Secure` нельзя выставить при выбранном HTTP. Проверять Host/Origin, отклонять cross-origin запросы, не включать CORS.

Хранится только один активный bootstrap token. Повторный GET выдаёт новый token и инвалидирует предыдущий. Потеря ответа GET восстанавливается новым GET; потеря ответа `POST /session` требует нового bootstrap, поскольку прежний token уже потреблён. Повторная отправка потреблённого token получает 401. GET состояния операции не вызывает rollback; rollback доступен отдельным POST за radio gate.

GET состояния операции остаётся read-only. Отдельный `OperationCompletionHandler` обрабатывает терминальный результат: `CONNECTING` → `CONNECTED` только при успешном состоянии и IPv4; ошибка или отсутствие IPv4 переводит в `RECOVERY`. Повторный вызов для уже обработанного operation ID идемпотентен и не вызывает rollback.

Пока live radio gate выключен, endpoint подключения не должен доходить до mutation helper: возвращать понятный `423 radio_mutations_disabled`. Unit/mock integration могут включать `allowMockConnectForTests` только с `MockNetworkManagerAdapter`; это разрешение не включает radio gate и не может быть использовано с иным адаптером.

SSID и пароль ограничить размером/валидным UTF-8 по возможностям Wi-Fi/NetworkManager. Пароль принимать только в POST body. Ограничить число попыток, body size и параллельные connect операции. Ошибки наружу нормализовать (например, `wrong_password`, `network_not_found`, `network_manager_unavailable`), не возвращать вывод D-Bus/NetworkManager.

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
- На ошибке AP возвращается; повторный вход показывает причину и позволяет повторить.
- На успехе AP выключается только после подтверждения NM activation и IPv4. Страница до попытки объясняет: если через 30 секунд setup SSID перестал быть виден, устройство завершило настройку; телефон можно вернуть в домашний Wi-Fi. Если setup SSID снова виден, подключиться и прочитать результат.
- Для Stage 2 UI можно проверить эмуляцией состояния. UI не должен утверждать, что реальное соединение установлено, пока helper не вернул подтверждённый результат.
- Captive portal, облачный login, account linking и автоматическое DNS interception не реализовывать.

## 12. systemd и права

- Отдельный `miroli-device-setup.service`, independent от графической сессии/MagicMirror, запускается после NetworkManager и restart on failure.
- Отдельный helper socket/service с собственными ограничениями. Helper не объединять с web process.
- Включить systemd hardening, насколько позволяет D-Bus/NetworkManager доступ: `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem`, `ProtectHome`, `RestrictAddressFamilies` и writable paths только необходимые. Не назначать `CAP_NET_ADMIN` web сервису.
- Логи через journald без SSID полного профиля, PSK, token, body, cookie или secret-bearing error. Системные profile keyfiles должны иметь root-only права `0600`.
- Не менять существующий `~/.config/labwc/autostart`, MagicMirror systemd/PM2 и конфигурацию модулей.

## 13. Проверки и критерии приёмки

### Автоматизированные проверки Stage 2

- Unit: валидация SSID/password, token TTL/одноразовость, state transitions, error normalization, отсутствие секрета в сериализованных ответах и логах.
- Helper protocol: принимаются только allowlisted операции и поля, отвергаются oversized/invalid frames, unknown operation и arbitrary command payload.
- Mock integration: scan success/failure, NM unavailable, wrong password, network disappears, activation without IPv4, successful activation, helper restart и rollback.
- Operation lifecycle: POST connect → CONNECTING → CONNECTED/RECOVERY через отдельный ограниченный tracker, timeout и повторное уведомление без повторного перехода.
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
- Созданный AP профиль имеет уникальные credentials, WPA2/WPA3, shared IPv4/DHCP параметры и `autoconnect=false`; он не активирован на live Pi в этом этапе.
- Текущий Netplan, активный домашний профиль, связь Pi и автозапуск MagicMirror остались неизменными.
- Отдельно помечено, что real AP association, телефонный DHCP и handoff на домашнюю сеть ещё не испытаны.

## 14. Реализация по порядку

1. Осмотреть папку проекта и локальные инструкции; создать структуру Node.js, минимальные зависимости и mock adapter.
2. Добавить системного пользователя/helper/socket/systemd unit как артефакты проекта; live install выполнять отдельно от разработки, web не запускается от root.
3. Реализовать NetworkManager D-Bus адаптер и тесты. На live Pi оставить read-only; не активировать профили.
4. Реализовать AP/profile factory с `autoconnect=false`, переключение и rollback как gated функции; в default development config реальная активация и домашний connect выключены.
5. Добавить API, token/session, mobile UI и безопасную обработку секретов.
6. Добавить recovery state machine, mock fault injection и критерии приёмки.
7. Выполнить локальные тесты и review артефактов. Не включать radio gate и не делать deploy/reboot без отдельного radio-stage.

## 15. Вне объёма Stage 2

Серийный генератор/печать QR-наклейки, облачный backend, учётная запись, SignalR, удалённое управление, назначение GPIO без схемы, изменение Netplan, изменение MagicMirror и тест реального переключения Wi-Fi на Raspberry Pi.

## Stage 2.2.1: Helper protocol и Unix socket transport

Реализован транспорт между независимыми непривилегированными Node.js процессами. Wire framing: 4-byte unsigned big-endian payload length и один UTF-8 JSON объект, размер 1–16 KiB. Запрос содержит ровно `version`, UUID `requestId`, allowlisted `operation` и object `payload`; ответ содержит `version`, тот же `requestId`, boolean `ok` и ровно `result` либо `error: { code }`. Неизвестные поля и версии отклоняются. Helper хранит до 2048 последних request IDs и отклоняет повторные IDs.

Helper ограничивает одновременно подключённых клиентов и очередь запросов, закрывает malformed/idle соединения и поддерживает graceful shutdown. `UnixSocketNetworkManagerAdapter` доступен при `MIROLI_NETWORK_ADAPTER=unix-socket`; mock остаётся режимом по умолчанию. Запросы не повторяются после отправки. Отказ transport нормализуется в `helper_unavailable`.

Все изменяющие операции ограничены mock adapter; rollback дополнительно требует отдельного тестового разрешения. Основной Node.js Unix server получает peer PID/UID/GID через Linux N-API binding на `accept4()`/`SO_PEERCRED`, проверяет обязательные UID и GID allowlists до передачи fd в JS и fail-closed закрывает peer при ошибке или неполных credentials. NetworkManager D-Bus adapter остаётся production prerequisite.

Linux socket parent проверяется как реальный каталог без symlink, с ожидаемыми владельцем/группой и режимом `0750`; socket получает `0660`. Stale path удаляется только если это socket текущего UID в защищённом parent и не отвечает на probe. Устойчивость удаления основана на невозможности записи других UID в проверенный каталог; полноценное устранение pathname TOCTOU предпочтительно обеспечить systemd socket activation в production. Отдельная системная группа и systemd units здесь не создаются.

`npm run test:integration-helper` запускается в Ubuntu GitHub Actions и не пропускает Linux process tests. Windows пропускает Linux-specific socket tests. Отдельный C-прототип `experiments/linux-so-peer-cred/peercred-server.c` остаётся экспериментом; основной Node server использует addon из `native/peer_credentials.cc`.

Request ID deduplication ограничена FIFO окном последних 2048 ID в памяти процесса. Повтор внутри окна отклоняется; параллельный duplicate регистрируется синхронно до первого await, поэтому side effect запускается один раз. При overflow вытесняется самый старый ID, и его последующий повтор может исполниться; после helper restart весь cache сбрасывается. Клиент автоматически повторяет только connect attempt до установления соединения, но никогда не повторяет уже отправленный запрос.
