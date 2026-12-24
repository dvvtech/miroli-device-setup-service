# Этап 1A: read-only D-Bus spike для NetworkManager

Статус: **выполнен**, только чтение. Мутирующие методы (`AddConnection*`, `Update*`,
`Delete`, `ActivateConnection`, `DeactivateConnection`, `RequestScan`, `Enable`, `Disable`)
**не вызывались**. Production-код, тесты, зависимости и конфигурации не изменялись;
скрипт spike — единственный новый файл кода этапа.

## 1. Проверенное окружение

| Параметр | Значение (факт) |
|---|---|
| Устройство | Raspberry Pi 3 (`hostname=dvv`), aarch64 |
| ОС | Debian GNU/Linux 13 (trixie) |
| Node.js | v22.24.0 |
| NetworkManager | **1.52.1** (`/usr/sbin/NetworkManager --version`; свойство `Version="1.52.1"`, `VersionInfo=[78849, 1]`) |
| D-Bus | dbus-daemon 1.16.6 |
| Интерфейсы | `lo`, `eth0` 192.168.0.189/24 UP, `wlan0` 192.168.0.112/24 UP, `p2p-dev-wlan0` |
| Профили NM (baseline) | 3: `netplan-wlan0-<ssid>` (wireless), `netplan-eth0`, `lo` — до и после прогона без изменений |

Примечание: `NetworkManager` без полного пути от имени пользователя `dvv` не находится
(`command not found`, `/usr/sbin` не в PATH) — для этапа 2 helper будет root с явным путём/юнитом.

## 2. Подтверждение SSH через Ethernet

- Подключение по адресу `192.168.0.189` (eth0): принимающий сокет `192.168.0.189:22 ← <клиент>:<порт>`.
- `ip route get <клиент> → dev eth0 src 192.168.0.189`.
- Для сравнения: тот же SSH-клиент, обращаясь к адресу wlan0, даёт сокет через wlan0 (поэтому все
  проверки этапа выполнялись по адресу eth0).
- `eth0` оставался подключённым на протяжении всего этапа (`nmcli device status` до и после):
  `eth0:ethernet:connected:netplan-eth0`, `wlan0:wifi:connected:netplan-wlan0-<ssid>`.

Итог по пункту 3 задания: **PASS** (SSH через eth0 подтверждён до начала D-Bus-проверок).

## 3. Реальные object paths и интерфейсы

Получены не из документации, а из ответов NM (`GetDevices`, `ListConnections`, свойства
`ActiveConnections`, `Introspect` каждого объекта). Все пути — фактические на устройстве в момент прогона.

| Объект | Реальный path (шаблон) | Найденные интерфейсы (кроме служебных `Properties/Introspectable/Peer`) |
|---|---|---|
| NetworkManager | `/org/freedesktop/NetworkManager` | `org.freedesktop.NetworkManager` |
| Settings | `/org/freedesktop/NetworkManager/Settings` | `org.freedesktop.NetworkManager.Settings` |
| Профиль | `/org/freedesktop/NetworkManager/Settings/<n>` (найдено 1..3) | `org.freedesktop.NetworkManager.Settings.Connection` |
| Устройство | `/org/freedesktop/NetworkManager/Devices/<n>` (1=lo, 2=eth0, 3=wlan0, 4=p2p-dev-wlan0) | `org.freedesktop.NetworkManager.Device`, у wlan0 дополнительно `.Device.Wireless`, `.Device.Statistics` |
| Активное подключение | `/org/freedesktop/NetworkManager/ActiveConnection/<n>` (найдено 1,2,3) | `org.freedesktop.NetworkManager.Connection.Active` |
| IPv4-конфиг | `/org/freedesktop/NetworkManager/IP4Config/<n>` | `org.freedesktop.NetworkManager.IP4Config` |
| Точка доступа | `/org/freedesktop/NetworkManager/AccessPoint/<n>` | `org.freedesktop.NetworkManager.AccessPoint` |

Служебные интерфейсы на каждом объекте: `org.freedesktop.DBus.Properties`,
`org.freedesktop.DBus.Introspectable`, `org.freedesktop.DBus.Peer`.

## 4. Методы: точные сигнатуры (introspection, не вызовы)

`in`/`out` — аргументы из XML-интроспекции живого NM.

### 4.1. Читаемые в этапе 1A (вызывались)

| Интерфейс.метод | Object path | in | out | Вызывался |
|---|---|---|---|---|
| `…DBus.Introspectable.Introspect` | любой выше | — | `s` (XML) | да |
| `…DBus.Properties.Get` | любой | `(interface: s, property: s)` | `v` | да |
| `…DBus.Properties.GetAll` | любой | `(interface: s)` | `a{sv}` | да |
| `NetworkManager.GetDevices` | `/org/freedesktop/NetworkManager` | — | `ao` | да |
| `NetworkManager.GetAllDevices` | то же | — | `ao` | нет (сигнатура только) |
| `…Settings.ListConnections` | `…/Settings` | — | `ao` | да |
| `…Settings.Connection.GetSettings` | `…/Settings/<n>` | — | `a{sa{sv}}` | да (секреты вырезаны скриптом) |
| `…Device.Wireless.GetAccessPoints` | `…/Devices/3` (wlan0) | — | `ao` | да (кэш NM, не скан) |

### 4.2. Мутирующие (сигнатуры зафиксированы, **не вызывались**)

| Интерфейс.метод | Object path | in | out |
|---|---|---|---|
| `NetworkManager.ActivateConnection` | `/org/freedesktop/NetworkManager` | `(connection: o, device: o, specific_object: o)` | `(active_connection: o)` |
| `NetworkManager.DeactivateConnection` | то же | `(active_connection: o)` | — |
| `…Settings.AddConnection` | `…/Settings` | `(connection: a{sa{sv}})` | `(path: o)` |
| `…Settings.AddConnection2` | `…/Settings` | `(settings: a{sa{sv}}, flags: u, args: a{sv})` | `(path: o, result: a{sv})` |
| `…Settings.Connection.Update` | `…/Settings/<n>` | `(properties: a{sa{sv}})` | — |
| `…Settings.Connection.Update2` | `…/Settings/<n>` | `(settings: a{sa{sv}}, flags: u, args: a{sv})` | `(result: a{sv})` |
| `…Settings.Connection.Delete` | `…/Settings/<n>` | — | — |
| `…Device.Wireless.RequestScan` | `…/Devices/3` | `(options: a{sv})` | — |

Дополнительно по introspection: `…Settings.GetConnectionByUuid(uuid: s) → (connection: o)`;
`…Device.GetAppliedConnection(flags: u) → (connection: a{sa{sv}}, version_id: t)`;
`…Settings.Connection.GetSecrets(setting_name: s) → (secrets: a{sa{sv}})` — **сознательно не
вызывался** (возвращает секреты).

## 5. Свойства и сигналы (фактические, из introspection)

Ключевые для этапа 2 (тип — D-Bus сигнатура):

| Интерфейс | Свойство | Тип | Доступ |
|---|---|---|---|
| NetworkManager | `Version`, `PrimaryConnectionType`, `ConnectivityCheckUri` | `s` | read |
| NetworkManager | `VersionInfo`, `Capabilities` | `au` | read |
| NetworkManager | `Devices`, `AllDevices`, `ActiveConnections`, `Checkpoints` | `ao` | read |
| NetworkManager | `State`, `Metered`, `RadioFlags`, `Connectivity` | `u` | read |
| NetworkManager | `WirelessEnabled`, `WwanEnabled`, `WimaxEnabled`, `GlobalDnsConfiguration(a{sv})` | `b` / `a{sv}` | readwrite |
| Settings | `Connections` | `ao` | read |
| Settings | `Hostname` | `s` | read |
| Settings | `CanModify` | `b` | read |
| Settings.Connection | `Unsaved` | `b` | read |
| Settings.Connection | `Flags` | `u` | read |
| Settings.Connection | `Filename`, | `s` | read |
| Settings.Connection | `VersionId` | `t` (uint64) | read |
| Device | `Interface`, `IpInterface`, `Driver`, `HwAddress`, `Udi`, `Path` | `s` | read |
| Device | `DeviceType`, `State`, `Capabilities`, `Ip4Address`, `Mtu`, `Metered`, `Ip4Connectivity`, `Ip6Connectivity`, `InterfaceFlags` | `u` | read |
| Device | `StateReason` | `(uu)` struct | read |
| Device | `ActiveConnection`, `Ip4Config`, `Dhcp4Config`, `Ip6Config`, `Dhcp6Config` | `o` | read |
| Device | `AvailableConnections`, `Ports` | `ao` | read |
| Device | `LldpNeighbors` | `aa{sv}` | read |
| Device.Wireless | `AccessPoints` | `ao` | read |
| Device.Wireless | `ActiveAccessPoint` | `o` | read |
| Device.Wireless | `HwAddress`, `PermHwAddress` | `s` | read |
| Device.Wireless | `Mode`, `Bitrate`, `WirelessCapabilities` | `u` | read |
| Device.Wireless | `LastScan` | `x` (int64) | read |
| Connection.Active | `Connection`, `SpecificObject`, `Ip4Config`, `Dhcp4Config`, `Ip6Config`, `Dhcp6Config`, `Controller`, `Master` | `o` | read |
| Connection.Active | `Id`, `Uuid`, `Type` | `s` | read |
| Connection.Active | `Devices` | `ao` | read (**свойства `Device` нет** — см. расхождение §11) |
| Connection.Active | `State`, `StateFlags` | `u` | read |
| Connection.Active | `Default`, `Default6`, `Vpn` | `b` | read |
| IP4Config | `AddressData`, `RouteData`, `NameserverData` | `aa{sv}` | read |
| IP4Config | `Addresses`, `Routes`, `Nameservers`, `WinsServers` | `aau`/`au` | read |
| IP4Config | `Gateway` | `s` | read |
| AccessPoint | `Ssid` | `ay` (байты) | read |
| AccessPoint | `HwAddress` | `s` (BSSID) | read |
| AccessPoint | `Frequency`, `MaxBitrate`, `Bandwidth`, `Mode`, `Flags`, `WpaFlags`, `RsnFlags` | `u` | read |
| AccessPoint | `Strength` | `y` (байт 0..100) | read |
| AccessPoint | `LastSeen` | `i` | read |

Сигналы (факт): `Properties.PropertiesChanged(s, a{sv}, as)` — на всех объектах;
`NetworkManager.StateChanged(u)`, `DeviceAdded(o)`, `DeviceRemoved(o)`, `CheckPermissions()`;
`Settings.NewConnection(o)`, `ConnectionRemoved(o)`;
`Settings.Connection.Updated()`, `Removed()`;
`Device.StateChanged(u,u,u)`;
`Device.Wireless.AccessPointAdded(o)`, `AccessPointRemoved(o)`;
`Connection.Active.StateChanged(u,u)`.
Для этапа 2 критичны `PropertiesChanged` (подписка на изменения свойств) и
`Connection.Active.StateChanged` / `Device.Wireless.AccessPointAdded|Removed`.

## 6. Примеры read-only ответов (обезличено, типы сохранены)

- `NetworkManager.Version` → `String "1.52.1"`; `VersionInfo` → `Array<UInt32> [78849, 1]`;
  `State` → `UInt32 70`; `WirelessEnabled` → `Boolean 1` (в python3-dbus типы приходят
  обёрнутыми: `String/UInt32/Boolean/Array/Dictionary` — в Node-адаптере это будут
  `Variant.value` с JS-типами по таблице §9).
- `GetDevices` → 4 object path `Devices/1..4`; `Device.Interface/DeviceType/State`:
  `lo/32/100`, `eth0/1/100`, `wlan0/2/100`, `p2p-dev-wlan0/30/30`
  (`DeviceType=2` — Wi-Fi; `State=100` — connected).
- Профиль `Settings/1`: `GetSettings` → `a{sa{sv}}` с секциями
  `connection{id, uuid, type:"802-11-wireless", timestamp, permissions}`, `802-11-wireless{ssid: ay,
  mode:"infrastructure", seen-bssids:[<bssid>]}` (строка/bssid в отчёте обезличены),
  `802-11-wireless-security{key-mgmt:"wpa-psk"}` (PSK в профиле не было/отредактирован скриптом),
  `ipv4/ipv6/proxy`. SSID в `a{sa{sv}}` приходит как `ay` (массив байт), не как строка.
- Активное подключение wlan0: `Connection.Active{Connection: …/Settings/1, Uuid: <uuid>,
  State: 2 (activated), Ip4Config: …/IP4Config/3}`; `IP4Config.AddressData` →
  `[{address:"192.168.0.x", prefix:24}]`, `Gateway:"192.168.0.1"`, `RouteData`/`NameserverData`
  — `aa{sv}` с метрикой 600 у wlan0 и 100 у eth0 (eth0 — primary). Это подтверждение критерия
  `Activated=2 + непустой AddressData` из плана.
- `GetAccessPoints(wlan0)` вернул **12** уже известных AP (кэш NM, без `RequestScan`):
  свойства AP: `Ssid: ay` (байты), `Frequency: u` (2412/2457 МГц), `HwAddress: s` (BSSID),
  `Strength: y` (54..100), `Mode/Flags/WpaFlags/RsnFlags: u`, `LastSeen: i`.
  Безопасность сети выводится из `WpaFlags/RsnFlags` (как это делает nmcli), прямого поля
  security у AP нет.

## 7. Способ чтения (для этапа 2, подтверждён)

1. `GetProxyObject("org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager")` →
   интерфейс `NetworkManager`: `GetDevices()`, свойство `ActiveConnections`.
2. Устройство wlan0: перебор `GetDevices`, `Device.Interface == "wlan0"`, `DeviceType == 2`.
3. Профили: `Settings.ListConnections()` → по каждому `Settings.Connection.GetSettings()` (`a{sa{sv}}`,
   секреты клиенту этапа 2 не нужны и не запрашиваются — `GetSecrets` не вызывать).
4. Активное: `Connection.Active.{Connection,Uuid,State,Ip4Config}`; IPv4 — `IP4Config.AddressData`.
5. AP: `Device.Wireless.GetAccessPoints()` (кэш) / свойство `AccessPoints`; свежий скан — только 1B.

Чтение выполнялось от пользователя `dvv` без root — read-only вызовы доступны непривилегированно,
что согласуется с архитектурой (мутации позже — только root-helper).

## 8. Сканирование Wi-Fi (только API, без вызова)

- Результат скана NM хранит в объектах `AccessPoint` устройства: список — метод
  `Device.Wireless.GetAccessPoints() → ao` и свойство `AccessPoints (ao)`;
  полная публичная история — `GetAllAccessPoints() → ao` (сигнатура получена, не вызывалась).
- Свойства AP: `Ssid (ay)`, `HwAddress (s, BSSID)`, `Frequency (u, МГц)`, `Strength (y, 0..100)`,
  `Mode/Flags/WpaFlags/RsnFlags (u)`, `MaxBitrate/Bandwidth (u)`, `LastSeen (i)`.
- Инициирование скана: `Device.Wireless.RequestScan(options: a{sv}) → ()` — **в 1A не вызывался**;
  реальная проверка (включая скан, пока wlan0 в AP-режиме) — этап 1B. Сигналы появления
  точек: `Device.Wireless.AccessPointAdded(o)` / `AccessPointRemoved(o)`.

## 9. Выбор Node.js D-Bus библиотеки

Проверено локально на рабочей машине (Node, временный каталог вне репозитория, зависимости проекта
не трогались — установка на Pi запрещена заданием): модули загружаются, `dbus-next` корректно
конструирует `Variant("a{sa{sv}}", …)`; живое подключение к шине на рабочей машине не тестировалось
(на Windows системной шины нет) — **live-проверка выбранной библиотеки на ARM64 в 1A не выполнялась**
и является первой проверкой этапа 2.

| Критерий | `dbus-next` 0.10.2 (рекомендуемая) | `@httptoolkit/dbus-native` 0.1.5 | `dbus-native` 0.16.3 (upstream sidorares) |
|---|---|---|---|
| Репозиторий | github.com/dbusjs/node-dbus-next | github.com/httptoolkit/dbus-native | github.com/sidorares/dbus-native |
| Чистый JS / native addon | да, pure JS | да, pure JS (форк dbus-native) | да, pure JS |
| Node 22 / ARM64 | транспилируется широкому кругу Node; BigInt для `t/x` есть (Node ≥10.8) | должен работать (чистый JS), зрелость ниже | должен работать, API старше |
| Introspection | да, `getProxyObject` сам интроспектит и строит интерфейсы | частично (низкий уровень) | частично (низкий уровень) |
| Variant / `a{sa{sv}}` | `Variant` класс, вложенные словари поддержаны; проверено локально | Variant есть, работа ручнее | Variant есть, работа ручнее |
| Сигналы / PropertiesChanged | события интерфейса, `PropertiesChanged` удобен | вручную через `createClient` | вручную |
| Подписка на свойства | properties-интерфейс + события | вручную | вручную |
| Object path | `getProxyObject(name, path)`, `getInterface(name)` | вручную по путям | вручную по путям |
| Сопровождение | выпуск 0.10.2 (registry modified 2022-04-28); репозиторий живой по коммитам, но релизы редкие — **риск застоя** | registry modified 2026-03-24 (свежие правки форка под frida) | upstream исторический |
| Unit-тесты с fake-транспортом | интерфейс прокси отделим от шины (можно подменять объект интерфейса) | сложнее отделить | сложнее отделить |

За: introspection-driven клиент даёт минимум ручного разбора XML и сигнатур ровно под наши
`a{sa{sv}}`, свойства приходят `Variant`-ами, сигналы — событиями; pure JS — нет нативного билда
под ARM64 в production.
Против: возраст последнего релиза; нет живой ARM64-проверки в 1A (запрещено установкой на Pi).

**Рекомендация: `dbus-next@0.10.2`** для этапа 2, с обязательным первым шагом этапа 2 —
read-only smoke на Pi (установка в проект — только на этапе 2): `systemBus()`,
`getProxyObject` для NM/Settings/wlan0, `GetDevices`, `ListConnections`, чтение
`Connection.Active.State` и `IP4Config.AddressData`. Если smoke выявит несовместимость с
Node 22/ARM64 или `a{sa{sv}}`, fallback-кандидат — `@httptoolkit/dbus-native` (решение фиксируется
по результату smoke, архитектурные документы при этом не меняются).

## 10. Команды и вызовы, реально выполненные на Raspberry Pi

SSH (`dvv@192.168.0.189`, eth0): `hostname`, `uname -m`, `grep PRETTY_NAME /etc/os-release`,
`node --version`, `/usr/sbin/NetworkManager --version`, `dbus-daemon --version`,
`ip -br addr`, `ss -tnp state established`, `ip route`, `ip route get <peer>`,
`nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device status` (до и после — состояние одинаково).

D-Bus (скрипт `read_only_dbus.py`, allowlist §4.1): `Introspect` на NM/Settings/профиле/устройстве/AP(IP4/Active),
`Properties.Get` (Version, VersionInfo, WirelessEnabled, NetworkingEnabled, State,
ActiveConnections, AllDevices и свойства устройств/активных подключений),
`Properties.GetAll` (Device, IP4Config, AccessPoint), `Settings.ListConnections`,
`Settings.Connection.GetSettings` (×3, с редакцией секретов), `NetworkManager.GetDevices`,
`Device.Wireless.GetAccessPoints` (×1, кэш). **Ничего из §4.2 не вызывалось.**
Временные файлы скрипта/вывода в `/tmp` на устройстве удалены после копирования результата.

## 11. Расхождения с документацией и NOT TESTED

- Расхождение (незначительное): у `Connection.Active` свойства **`Device` нет** — есть
  `Devices (ao)`. Скрипт 1A один раз запросил `Device` и получил `InvalidArgs: No such property`;
  документация/план должны опираться на `Devices`. Архитектурные документы не менялись (запрещено заданием).
- Предыдущие spike-скрипты (`nm_spike.py`) `GetSecrets` не вызывали;
  выводы `REPORT.md` о сигнатурах чтений §4.1 подтверждены повторно.

| Пункт | Статус |
|---|---|
| Introspection NM/Settings/профилей/устройств/Active/IP4, реальные path | **PASS** |
| Сигнатуры будущих мутирующих методов (без вызовов) | **PASS** |
| Чтение списка профилей и `GetSettings` (без секретов) | **PASS** |
| Список устройств, `wlan0` однозначно находится | **PASS** |
| Активные подключения, `State=2`, IPv4 `AddressData` | **PASS** |
| AP-объекты и API кэша точек (без `RequestScan`) | **PASS** |
| `RequestScan` и скан в AP-режиме | **NOT TESTED** → 1B |
| Активация по path, promotion, AP recovery, restart NM/helper | **NOT TESTED** → 1B |
| Node-библиотека: загрузка или `Variant a{sa{sv}}` локально | **PASS** (рабочая машина) |
| Node-библиотека: живое подключение на Raspberry Pi/ARM64 | **NOT TESTED** → первый smoke этапа 2 (`dbus-next`) |
| Node-библиотека: сигналы/PropertiesChanged вживую | **NOT TESTED** → этап 2 |

## 12. Итог этапа 1A

**PASS с одним отложенным smoke-тестом.** Реальные интерфейсы, пути, сигнатуры чтений и будущих
мутаций, способ чтения профилей/активных подключений/IPv4/AP получены на целевом Pi строго
read-only вызовом; устройство и его подключения не изменились (baseline из 3 профилей и состояния
`connected` подтверждены до и после). Этап 2 разблокирован: рекомендован `dbus-next@0.10.2` с
обязательным живым read-only smoke на Pi первым шагом этапа. Все радиооперации остаются гейтом 1B.
