# Аудит готовности Miroli к ручному тестированию Wi-Fi Setup

Только инспекция кода и read-only диагностика устройства. Ничего не
исправлялось, не запускалось и не переключалось; коммит не создавался.

## Вердикт: NOT READY

Ручной сценарий «телефон → Setup AP → веб-интерфейс → credentials → helper →
реальное подключение по NetworkManager» на текущем коде и устройстве
**выполнить невозможно**: в production нет ни реального NM/D-Bus адаптера,
ни создания/запуска Setup AP, ни systemd units, а на самом Pi сервис не
развёрнут. Детали по разделам — ниже.

## 1. Запуск Setup AP

| Вопрос | Статус | Факт |
|---|---|---|
| Где/создаётся ли AP | FAIL | Реального создания нет. Единственная реализация — `MockNetworkManagerAdapter.ensureSetupProfile()` (`src/network/mock-network-manager-adapter.js:74`): возвращает `{id:"mock-setup-profile", autoconnect:false, active:false}`, ничего не создаёт и не активирует. Вызывающих мест в рабочем потоке сервера нет (только helper-протокол `ensure-setup-profile`) |
| SSID / диапазон / канал / защита / пароль AP | FAIL (в коде отсутствуют) | В production-коде не заданы. Только проектные описания в `README.md`/`STAGE2_SPEC.md` (Miroli-Setup-…, 192.168.4.1/24, shared DHCP, WPA2-PSK, autoconnect=false) — не реализованы. Вызовов `nmcli hotspot`/D-Bus AP в коде нет |
| Кто запускает AP | FAIL | Никто. `systemd/` содержит только README («units deliberately does not install»); `src/server/main.js` стартует с `setupMode:false, listenerGate:false, radioGate:false` и сразу останавливает listener. `mock-main.js` — dev-UI на 127.0.0.1:4173 |
| Автозапуск при старте устройства | FAIL | Units нет, provisioning AP нет |
| AP при подключённом wlan0 к домашней сети | FAIL (не реализовано) | Кода переключения wlan0 в AP-режим нет; на устройстве wlan0 подключён к домашней `localhost:8080`, AP не поднимается |
| Восстановление AP после неудачи | FAIL | Процедуры нет. `rollback()` мока всегда `{restored:true}`; §3.1 предложения не реализован |
| Профиль Setup AP на устройстве | FAIL | Отсутствует: в NM ровно 3 профиля (`netplan-wlan0-localhost:8080`, `netplan-eth0`, `lo`), AP-профиля нет, `/etc/NetworkManager/system-connections/` пуст |

## 2. Веб-интерфейс

| Вопрос | Статус | Факт |
|---|---|---|
| Как открывается страница | PASS (по коду) | Телефон в AP открывает `http://192.168.4.1/` (дефолт `host` в `api-server.js:46`); сервер отдаёт страницу только при `setupEnabled`, Host/Origin проверяются allowlist'ом |
| Сессия | PASS (по коду) | `GET /api/v1/bootstrap` → токен → `POST /api/v1/session` → httpOnly cookie (15 мин). Frontend (`web/app.js:90`) соответствует |
| Список сетей | FAIL (данные мока) | `GET /api/v1/wifi/networks` → `adapter.scanWifi()`. Реальная реализация одна — mock: возвращает фиктивные `Example-Home/Guest/IoT`. Реального скана NM нет |
| Передача SSID/пароля | PASS (по коду) | `POST /api/v1/wifi/connect {ssid,password}` (`web/app.js:120`), валидация на сервере; пароль после ответа очищается на странице |
| Endpoint подключения | PASS по контракту / FAIL по готовности | Endpoint есть, но без `radioGate` или mock-разрешения отвечает `423 radio_mutations_disabled` (`api-server.js:170`) — в production-входе gate выключен |
| Зависимость от постоянного соединения | PASS (по коду) | Web после успешной отправки показывает operationId и результат не опрашивает (polling операции есть только серверный трекер); страница честно предупреждает об отключении при переключении радио. Но терминальный результат пользователь в UI не увидит в принципе |

Frontend↔backend по маршрутам соответствуют (bootstrap/session/status/
networks/connect). Расхождение одно и принципиальное: все ответы адаптера —
mock-данные.

## 3. Helper и NetworkManager

| Вопрос | Статус | Факт |
|---|---|---|
| Взаимодействие сервис↔helper | PASS (по коду, mock-контур) | API → UnixSocket adapter → HelperClient (epoch через get-identity) → Unix socket helper с SO_PEERCRED allowlist → `HelperService` → SQLite ledger → mock adapter |
| Получение credentials helper'ом | PASS (по коду, mock-контур) | Пароль едет в JSON helper-протокола v2; ledger считает HMAC-fingerprint, пароль не хранит. До NM никуда не передаётся |
| Реальный NM/D-Bus адаптер | **FAIL — отсутствует** | Ни одного D-Bus/nmcli вызова в production нет (grep: только spike). Helper жёстко разрешает мутации только для `MockNetworkManagerAdapter` (`helper-service.js:35-41`): с любым реальным адаптером вернёт `radio_mutations_disabled` |
| IN_MEMORY (0x2) / TO_DISK (0x1) | FAIL (не используются) | В production флаги нигде не применяются — D-Bus кода нет. Соответствие spike-выводам неприменимо до реализации адаптера. VOLATILE/user-data отсутствуют (это соответствует spike, но по той же причине отсутствия кода) |
| Проверка успеха / IPv4 | FAIL (mock) | «Успех» определяется mock-сценариями; чтения `ActiveConnection.State`/`Ip4Config.AddressData` из NM в коде нет. Mock-сценарий `ipv4-missing` даже возвращает connected без адреса |
| Сохранение успешного профиля | FAIL (mock) | Постоянный профиль в NM не создаётся; «сохранение» — запись в SQLite ledger |
| Неправильный пароль | FAIL (mock) | Только mock-сценарий `wrong-password`; реального failed-пути NM нет |
| Восстановление Setup AP после ошибки | FAIL | Не реализовано (см. §1) |
| Соответствие ARCHITECTURE_SIMPLIFICATION_PROPOSAL | FAIL | Упрощение **не реализовано**: SQLite ledger (8 модулей), better-sqlite3, deviceEpoch/HMAC/tombstones, operation tracker + completion handler, workflow state machine — всё на месте. Реализован старый Stage 2.2.3.2 mock-контур |

## 4. Текущее устройство (read-only, подтверждено на Pi)

| Проверка | Статус | Факт |
|---|---|---|
| Ethernet SSH | PASS | eth0 connected, 192.168.0.189/24; SSH-сессии принимаются именно на eth0 (сокет `192.168.0.189:22`) |
| wlan0 | PASS | connected к `localhost:8080`, 192.168.0.112/24 |
| NetworkManager | PASS | active, 1.52.1; профили: 3 исходных, Setup AP нет |
| Основной сервис и helper Miroli | **FAIL — не развёрнуты** | systemd units с miroli отсутствуют; процессов сервиса/helper нет (работает только MagicMirror/Electron); репозиторий на Pi не развёрнут |
| Порт/адрес веб-интерфейса | FAIL | Слушаются только 22 (SSH), 8080 (MagicMirror), 111 (rpcbind). 192.168.4.1, 127.0.0.1:80 и :4173 не отвечают (`curl` код 000) |
| Доступность страницы настройки | FAIL | Страницы нет: ни listener'а, ни AP |

## 5. Что требуется вручную до теста (блокеры)

1. **Реализовать настоящий NM-адаптер в helper** по утверждённой архитектуре
   (или отдельному решению): D-Bus `AddConnection2(IN_MEMORY=0x2)` temp →
   активация по path → activated+IPv4 именно по UUID → promotion в TO_DISK →
   удаление temp; при неудаче — delete temp + восстановление AP. Это
   инженерная задача, в рамках аудита не выполнялась.
2. **Provisioning Setup AP профиля** на Pi: отдельный профиль
   (wlan0, mode ap, WPA2-PSK, 192.168.4.1/24 shared, autoconnect=false,
   канал из 2,4 ГГц по согласованию) и решение о пароле/QR для владельца.
3. **Systemd units**: web/API (непривилегированный, только AP-адрес) и
   привилегированный helper (root, старт после NM, restart on-failure,
   socket с SO_PEERCRED) + деплой репозитория/зависимостей на Pi.
4. **Сознательно включить gates** (setupMode/listenerGate/radioGate) только
   в окно теста.
5. Доделать/принять решение по упрощению стека (SQLite ledger vs предложение):
   до ручного теста допустим и старый ledger, но именно с реальным адаптером.
6. Предтестовая репетиция с Ethernet-SSH наготове и физическим доступом;
   отдельная проверка, что телефон видит AP и открывает 192.168.4.1.

## 6. Риски потери доступа и невосстановления AP

- **Одно радио Pi 3:** переключение wlan0 в AP/домашнюю сеть рвёт телефонную
  сессию и любую Wi-Fi связь; при отсутствии рабочего восстановления AP
  пользователь останется без веб-интерфейса (спасёт только Ethernet/conсоль).
- **Восстановление AP сейчас не реализовано вообще** — первая же неудачная
  активация в ручном тесте оставит устройство без Setup AP до ручной
  активации профиля владельцем.
- **IN_MEMORY temp теряется при restart NM/перезагрузке** (подтверждено spike
  по семантике `/run`): helper обязан сам делать promotion до любых
  перезапусков; код этого пока не умеет, потому что адаптера нет.
- **Ошибочный provisioning** (имя/канал/адрес AP, права keyfile, netplan
  regeneration) может затереть/пересоздать существующие профили или увести
  wlan0 в недоступное состояние; Ethernet при этом — единственный спасательный канал.
- DHCP-адрес eth0 может измениться после перезагрузки — перед окном свериться.

## Итог

- Проверено по коду: web-контур и mock helper/service согласованы; реальная
  интеграция с NetworkManager, Setup AP как сущность, systemd и деплой отсутствуют.
- Подтверждено на устройстве: Ethernet SSH работает, NM и домашнее Wi-Fi
  подключение стабильны, AP-профиля и сервиса Miroli на Pi нет, страница недоступна.
- NOT TESTED (и недоступно для теста до устранения блокеров): полный ручной
  сценарий через смартфон.

**Вердикт: NOT READY.** Сначала реализовать реальный D-Bus helper и
provisioning/systemd (отдельные согласованные работы), затем повторный аудит
готовности и только после — ручное тестирование со смартфона.
