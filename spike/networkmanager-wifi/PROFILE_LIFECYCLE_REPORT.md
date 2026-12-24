# Spike: жизненный цикл временного Wi-Fi профиля NetworkManager

Проверка управления профилями NM 1.52.1 на реальном Raspberry Pi 3 —
**без активации, без пароля, без попыток подключения к `realme C61`**.
Скрипт: `profile_lifecycle.py` (запуск от root по D-Bus, python3-dbus).
Профиль создавался с `802-11-wireless-security.key-mgmt=wpa-psk` **без PSK**
(проверено: `psk_present=false`, в security-секции только `key-mgmt`).

## Этапы

| Этап | Результат | Факт |
|---|---|---|
| 1. Предпроверки | PASS | SSH именно через Ethernet: сокет `192.168.0.189:22 ← 192.168.0.47`, `ip route get 192.168.0.47 → dev eth0 src 192.168.0.189`; eth0 = 192.168.0.189/24 connected; wlan0 подключён к `localhost:8080`; snapshot count=3; `/etc/NetworkManager/system-connections/` пуст; экспериментальных профилей нет |
| 2. Создание IN_MEMORY | PASS | `Settings.AddConnection2(settings, flags=0x2, {})` → path `/org/freedesktop/NetworkManager/Settings/5`, UUID `fb8f432b-c163-4597-93b7-65d62dea53a2`, `Unsaved=true`, conn Flags=1, Filename `/run/NetworkManager/system-connections/miroli-setup-fb8f432b-….nmconnection` (существует), в `/etc/…` файла нет |
| 3. Чтение и идентификация | PASS | Повторный `GetSettings`: SSID `realme C61`, type `802-11-wireless`, interface-name `wlan0`, mode `infrastructure`, UUID совпадает; `Settings.GetConnectionByUuid(uuid)` вернул тот же object path; профиль не активен |
| 4. Удаление (triple check) | PASS | Перед Delete: UUID = созданному, object path сохранённому, не активен. `Settings.Connection.Delete` → `gone=true` в ListConnections, runtime-keyfile удалён, в `/etc` файла не было. Baseline не тронут |
| 5. IN_MEMORY → TO_DISK (Update2) | PASS | Новый IN_MEMORY профиль UUID `2a817c52-b72e-4faf-b47f-f9ecf2ca6db8`, path `…/Settings/6` → `Connection.Update2(settings, flags=0x1, {})`: UUID и object path не изменились, `Unsaved=false`, Filename стал `/etc/NetworkManager/system-connections/miroli-setup-2a817c52-….nmconnection` (файл появился). После triple check Delete → профиль исчез, keyfile в `/etc` отсутствует |
| 6. Итоговое сравнение | PASS | Snapshot после: count=3, UUID-множество = исходному внутри сессии; wlan0 → `localhost:8080`; eth0 connected 192.168.0.189, SSH по Ethernet жив; в `/etc/…` пусто, в `/run/…` только 3 исходных файла; production в git не изменён (только файлы в `spike/networkmanager-wifi/`) |

## D-Bus вызовы

```
Settings.AddConnection2(a{sa{sv}} settings, u flags=0x2 IN_MEMORY, a{sv} {} )
  -> (o path, a{sv} result)
Settings.Connection.GetSettings()                 # повторное чтение
Settings.GetConnectionByUuid(uuid) -> тот же path # идентификация по UUID
Settings.Connection.Delete()                      # после triple check
Settings.AddConnection2(..., flags=0x2)           # этап 5, новый профиль
Settings.Connection.Update2(settings, u flags=0x1 TO_DISK, {})  # тот же UUID/path
Settings.Connection.Delete()
```

Settings-профиль (без секретов): `connection{id: miroli-setup-<uuid>,
uuid: <тот же>, type: 802-11-wireless, autoconnect: false,
interface-name: wlan0}`, `802-11-wireless{ssid: "realme C61" (ay),
mode: infrastructure}`, `802-11-wireless-security{key-mgmt: wpa-psk}`
(без `psk`), `ipv4/ipv6.method: auto`.

## Исходное и итоговое состояние

- Исходные профили во всех snapshot одинаковы: `netplan-wlan0-localhost:8080`
  (`b4ddc7d8-…`, Settings/1), `netplan-eth0` (`75a1216a-…`, Settings/2),
  `lo` (Settings/3). UUID `lo` между перезагрузками устройства меняется
  (автопрофиль NM в `/run`): в этой сессии `341bc9a0-…` — внутри прогона
  неизменен, к эксперименту отношения не имеет.
- Экспериментальные профили не остались; временных (`/run`) и постоянных
  (`/etc`) keyfile от них нет.
- wlan0 всё время оставался подключён к `localhost:8080`; Activate/Deactivate
  не вызывались (проверено дизайном скрипта: методы отсутствуют).

## Замечание о первом прогоне

Первый запуск упал на `TypeError` в форматировании лога скрипта spike
после создания профиля `e00a56de-…`; cleanup-ветка скрипта удалила его
только после triple check, baseline не пострадал. Баг исправлен
(`profile_lifecycle.py`), повторный полный прогон выше — чистый, exit=0.

## Вывод

Жизненный цикл временного профиля на NM 1.52.1 подтверждён без радио:
создание IN_MEMORY (Unsaved, runtime-keyfile в `/run`, нет в `/etc`),
однозначная идентификация по UUID+object path (`GetConnectionByUuid`),
удаление по triple check, перевод IN_MEMORY→TO_DISK через `Update2` с
сохранением UUID/path и появлением файла в `/etc`, удаление с чисткой
keyfile. Активация и подключение к `realme C61` в рамках этой задачи не
проверялись и не выполнялись.
