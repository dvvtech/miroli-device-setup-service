# Gate 1B — read-only preflight Raspberry Pi

Дата: 2026-12-24. Устройство: `dvv`, Raspberry Pi (aarch64), Debian GNU/Linux 13 (trixie).
Commit репозитория на момент проверки: `997ab9c51ae6928f8b10f4a27893e438c1438c89`.

Метод: отдельное SSH-подключение на Ethernet-адрес Pi + read-only команды
(`ip`, `ss`, `nmcli … show/status`, `systemctl is-active/show`,
`/usr/sbin/NetworkManager --version`, `busctl --system status`) и read-only
D-Bus через `python3 -` (скрипт из stdin, на Pi файлы не создавались):
`Properties.Get`, `Settings.ListConnections`,
`Settings.Connection.GetSettings` (извлекались только `connection.id/uuid/type`,
`connection.interface-name` и `802-11-wireless.mode`), `NetworkManager.GetDevices`.
`GetSecrets` не вызывался; секции безопасности и секреты не печатались.

Запрещённые операции **не выполнялись**: `nmcli connection up/down/modify/delete`,
D-Bus `AddConnection`/`AddConnection2`/`Update2`/`Delete` (и прочие мутирующие
методы), `RequestScan`, перезапуск NetworkManager, activation/deactivation,
создание/изменение/удаление профилей, запись файлов и смена прав на Pi,
реальные попытки подключения к Wi-Fi, включение Gate 1B.

## Итог по пунктам

| # | Пункт | Статус |
|---|---|---|
| 1 | SSH через Ethernet (`eth0`), независимо от Wi-Fi | **PASS — подтверждено** |
| 2 | NetworkManager: версия, служба, `wlan0`, D-Bus | **PASS** |
| 3 | Snapshot профилей и активных подключений | **PASS** (снято, см. §3) |
| 4 | Setup AP профиль `miroli-setup-ap` и anchor `/etc/miroli/setup-ap-uuid` | **FAIL — отсутствуют** |
| 5 | Соответствие активного Setup AP UUID из anchor | **FAIL — подтвердить невозможно: нет ни профиля, ни anchor** |
| 6 | Сохранён этот отчёт | **PASS** — `spike/networkmanager-wifi/GATE_1B_PREFLIGHT_REPORT.md` |

## 1. SSH через Ethernet — PASS

Подключение выполнялось отдельным SSH именно на адрес `eth0` Pi
(`192.168.0.189`), с рабочей машины (source `192.168.0.47`):

- Маршрут на рабочей машине к `192.168.0.189`: connected, source `192.168.0.47`;
  ping 3/3, TCP/22 открыт.
- Внутри SSH-сессии на Pi сокет принятой сессии:
  `192.168.0.189:22 ← 192.168.0.47:<ephemeral>` (ESTAB, local address именно eth0).
- `ip route get 192.168.0.47` на Pi →
  `192.168.0.47 dev eth0 src 192.168.0.189` — маршрут до клиента идёт через `eth0`.
- На Pi два default route: `via 192.168.0.1 dev eth0 … metric 100` (предпочтительный)
  и `dev wlan0 … metric 600`; адреса: `eth0 192.168.0.189/24`, `wlan0 192.168.0.112/24`.
- Host key `192.168.0.189`: `ssh-ed25519 SHA256:OzxP8y3RIUduMdo2YPykW8kb9XTT7mR38rm91F+ZtkA`
  — совпал с ранее зафиксированным ключом этого Pi (см. `ETHERNET_CHECK.md`).

Независимый SSH через Ethernet **подтверждён**; диагностика продолжена.

## 2. NetworkManager — PASS

| Проверка | Факт |
|---|---|
| Версия | `1.52.1` (`/usr/sbin/NetworkManager --version`; D-Bus `Version="1.52.1"`) |
| Служба | `active` / `running`, `UnitFileState=enabled`, MainPID=687 |
| Состояние NM (D-Bus) | `State=70`, `NetworkingEnabled=1`, `WirelessEnabled=1` |
| `wlan0` | DeviceType=2 (Wi-Fi), State=100 (connected), IPv4 `192.168.0.112/24`, активное подключение `netplan-wlan0-localhost:8080` (`Wireless` mode active — infrastructure) |
| Доступность D-Bus | служба `dbus` — `active`; `busctl --system status org.freedesktop.NetworkManager` ответил (PID=687, тот же демон); read-only `SystemBus` вызовы §«Метод» успешно выполнены. (`dbus-broker` — `inactive`, это не провайдер системной шины здесь, на доступность не влияет.) |

## 3. Snapshot NetworkManager — PASS

Все профили (`Settings.ListConnections` + `GetSettings`, только не-секретные поля):

| Object path | Имя (`connection.id`) | UUID | Тип |
|---|---|---|---|
| `/org/freedesktop/NetworkManager/Settings/1` | `netplan-wlan0-localhost:8080` | `b4ddc7d8-68f7-3bfa-a6ac-4ad154c01619` | `802-11-wireless` |
| `/org/freedesktop/NetworkManager/Settings/2` | `netplan-eth0` | `75a1216a-9d1a-30cd-8aca-ace5526ec021` | `802-3-ethernet` |
| `/org/freedesktop/NetworkManager/Settings/3` | `lo` | `341bc9a0-a2ba-4955-a6cd-e30eaf3ccabf` | `loopback` |

`interface-name`: у первых двух в `connection` отсутствует, у `lo` — `lo`.
`802-11-wireless.mode` у профиля wlan0 — `infrastructure`.

Активные подключения:

| ActiveConnection path | Id | UUID | Тип | Connection path | Устройство | State |
|---|---|---|---|---|---|---|
| `/org/freedesktop/NetworkManager/ActiveConnection/3` | `netplan-eth0` | `75a1216a-9d1a-30cd-8aca-ace5526ec021` | `802-3-ethernet` | `…/Settings/2` | `eth0` (`Devices/2`) | 2 (activated), Default |
| `/org/freedesktop/NetworkManager/ActiveConnection/2` | `netplan-wlan0-localhost:8080` | `b4ddc7d8-68f7-3bfa-a6ac-4ad154c01619` | `802-11-wireless` | `…/Settings/1` | `wlan0` (`Devices/3`) | 2 (activated) |
| `/org/freedesktop/NetworkManager/ActiveConnection/1` | `lo` | `341bc9a0-a2ba-4955-a6cd-e30eaf3ccabf` | `loopback` | `…/Settings/3` | `lo` (`Devices/1`) | 2 (activated) |

Устройства: `lo` (type 32, state 100), `eth0` (type 1, state 100),
`wlan0` (type 2, state 100), `p2p-dev-wlan0` (type 30, state 30, без активного подключения).

Повторный snapshot после диагностики идентичен начальному (те же 3 профиля,
UUID, device/connection status) — состояние не изменилось.

## 4. Setup AP и anchor — FAIL (отсутствуют)

| Проверка | Факт |
|---|---|
| Профиль `miroli-setup-ap` | **Отсутствует**: среди всех 3 профилей §3 такого `connection.id` нет; UUID и object path неприменимы |
| `/etc/miroli/setup-ap-uuid` | **Отсутствует**: каталога `/etc/miroli` нет (`ls: No such file or directory`) |
| Тип файла / владелец / группа / права | Неприменимо — файла нет |
| Содержимое anchor | Неприменимо — файла нет (проверять «только UUID» не на чем); пароли не выводились |

## 5. Соответствие Setup AP внешнему anchor — FAIL

Подтвердить соответствие **невозможно**: нет ни профиля `miroli-setup-ap`,
ни anchor с ожидаемым UUID. Текущий Setup AP как активное подключение также
отсутствует: на `wlan0` сейчас активен домашний инфраструктурный профиль
`netplan-wlan0-localhost:8080`, а не AP. Это отсутствие, а не расхождение двух
существующих значений.

## Вывод о переходе к Gate 1B

- read-only предусловия по каналу доступа и NetworkManager выполнены:
  независимый SSH через `eth0` подтверждён, NM/D-Bus/`wlan0` в рабочем состоянии,
  baseline профилей зафиксирован.
- **К исполнению Gate 1B (реальных радиопопыток) переходить нельзя**, пока
  отдельным согласованным provisioning-шагом не будут созданы профиль
  `miroli-setup-ap` и его внешний anchor `/etc/miroli/setup-ap-uuid`
  (root-only), и пункты 4–5 не станут PASS при повторном read-only preflight.
- К **отдельному согласованию** Gate 1B и provisioning-шага переходить можно:
  настоящий отчёт — его входной snapshot.

Мутаций NetworkManager на Raspberry Pi в этом этапе не выполнялось (см. «Метод»
и идентичность snapshot до/после); Gate 1B не включался; runtime-код и тесты
не изменялись; коммит не создавался.
