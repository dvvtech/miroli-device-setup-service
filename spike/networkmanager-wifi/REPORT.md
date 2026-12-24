# REPORT: Spike NetworkManager Wi-Fi для Miroli

Статус: **частично выполнен на реальном устройстве**. Неактивирующие эксперименты
(этапы 1–2, куски этапов 4–5) проведены на целевом Raspberry Pi; радио-активации
(этапы 3–6) и перезапуски (этап 7) **не выполнялись** — причины в §5. Production-код,
существующие тесты и конфигурация устройства не изменены (git-статус чистый, на
устройстве после экспериментов ровно 3 исходных профиля, `/etc/NetworkManager/
system-connections/` пуст, `wlan0` подключён как прежде).

## 1. Окружение (факт, этап 1 — PASS)

| Параметр | Значение |
|---|---|
| Устройство | Raspberry Pi 3 (hostname `dvv`), доступ только по `wlan0` (eth0 DOWN/unavailable) |
| ОС | Debian GNU/Linux 13 (trixie) |
| Ядро | Linux 6.18.65+rpt-rpi-v8, aarch64 |
| Node.js | v22.24.0 |
| NetworkManager | 1.52.1 (`VersionInfo=[78849, 1]`), dbus-daemon 1.16.6 |
| Инструменты | `nmcli`, `gdbus`, `busctl`, python3-dbus 1.4.0, python3-gi 3.50.0 |
| Сервисы | `NetworkManager` active, `dbus` active |

D-Bus интерфейсы присутствуют и проверены introspection + реальными вызовами:
`org.freedesktop.NetworkManager` (Version, ActivateConnection, ActiveConnections…),
`.Settings` (ListConnections, AddConnection, AddConnection2), `.Settings.Connection`
(GetSettings, Delete, Update, **Update2**, свойства Unsaved/Flags/Filename),
`.Device`, `.Connection.Active` (State, **Uuid**, Connection, Ip4Config),
`.IP4Config` (AddressData).

Реальные object paths: устройства `…/Devices/1=lo, 2=eth0, 3=wlan0, 4=p2p-dev-wlan0`;
профили `…/Settings/1..3`; активные `…/ActiveConnection/2` (wlan0, state=2, IPv4
192.168.0.112/24), `…/ActiveConnection/1` (lo); `…/IP4Config/3` (wlan0).

Исходные профили (baseline, не изменялись): `netplan-wlan0-localhost:8080`
(b4ddc7d8-…, беспроводной, активен на wlan0, файл в `/run/…`), `netplan-eth0`
(75a1216a-…), `lo` (01f32257-…). **Setup AP профиля на устройстве нет**;
`/etc/NetworkManager/system-connections/` изначально пуст.

Политика доступа: обычный пользователь dvv по SSH получает на валидные мутации
Settings `org.freedesktop.NetworkManager.Settings.PermissionDenied: Insufficient
privileges` (хотя `Settings.CanModify=true`); от root всё работает. Будущий
helper обязан быть root — как и заложено в архитектуре.

## 2. Таблица экспериментов

| Эксперимент | Результат | Фактическое поведение | Вывод |
|---|---|---|---|
| VOLATILE | FAIL | Флага нет в NM 1.52.1: значения 4–7 → `InvalidArguments: Unknown flags`; `args={'volatile':True}` → `Unsupported argument 'volatile'`. Проверено созданием (без активации) | VOLATILE недоступен. Использовать IN_MEMORY + удаление helper'ом (см. ниже) |
| IN_MEMORY | PASS | `AddConnection2(flags=0x2)`: создан, `Unsaved=1, Flags=1`, keyfile материализуется в `/run/NetworkManager/system-connections/` (tmpfs, не `/etc`); Delete удаляет профиль и файл; baseline не тронут | Годный вариант временного профиля: PSK не на постоянном диске; переживает restart helper (NM жив), обязан удаляться helper'ом явно |
| TO_DISK | PASS | `AddConnection2(flags=0x1)`: `Unsaved=0, Flags=0`, файл в `/etc/NetworkManager/system-connections/*.nmconnection`; Delete удаляет файл | Работает как постоянный; как временный — только с обязательным Delete при неудаче |
| AddConnection | PASS | Обычный `AddConnection` ≡ TO_DISK (Unsaved=0, файл в `/etc`), Delete работает | Запасной/простой способ создания постоянного профиля |
| ActivateConnection по object path | NOT TESTED | Сигнатура и `ActiveConnection.Uuid` подтверждены introspection/чтением; активация не запускалась (см. §5) — скрипт готов (`connect-test`, `promotion`, `duplicates`) | Требует supervised-окна |
| Получение IPv4 | PASS (чтение) | На существующем активном wlan0 `IP4Config.AddressData=[{address: 192.168.0.112, prefix: 24}]` прочитан через D-Bus; критерий «activated+IPv4» в скриптах реализован | Чтение работает; как критерий успеха активации — NOT TESTED |
| Promotion | NOT TESTED | Активация/переактивация на живом радио не выполнялась. Компоненты создания TO_DISK-профиля проверены отдельно | Требует supervised-окна (`promotion --mode new-profile`) |
| Дубликаты SSID | NOT TESTED (активация) / PASS (создание) | Созданы два IN_MEMORY профиля с одним (фейковым) SSID — оба перечислены,_DELETE по тройной проверке работает. Автовыбор и активация конкретного профиля не проверялись | Требует supervised-окна (`duplicates`) |
| Connection.Update | PASS (неактивный) | `Update2(settings, flags=TO_DISK=0x1, {})` на неактивном IN_MEMORY-профиле: тот же object path/UUID, `Unsaved 1→0`, файл переехал `/run/… → /etc/…`, result={} | Механизм persist есть; непрерывность активного соединения при Update2 — NOT TESTED |
| Удаление временного профиля | PASS | `Settings.Connection.Delete` после тройной сверки (id-префикс+UUID-суффикс+тип, +SSID для живой попытки): профиль и файл (`/etc` и `/run`) исчезают, `ListConnections` подтверждает; чужие профили не затронуты ни разу | Подтверждено полностью |
| Восстановление Setup AP | NOT TESTED | На устройстве нет Setup AP профиля; активация не запускалась | Сначала provisioning AP-профиля, затем supervised-окно (`restore-ap`) |
| Перезапуск NetworkManager | NOT TESTED | Не выполнялся (требует отдельного подтверждения владельца по §10) | Скрипт `snapshot`/`check-restart` готов |
| Перезагрузка устройства | NOT TESTED | Не выполнялась (требует отдельного подтверждения владельца) | Скрипт `snapshot`/`check-restart` готов |

Дополнительно проверено (FAIL, важно для предложения): `connection.user-data`
с маркером Miroli — `InvalidProperty: connection.user-data: unknown property`
на NM 1.52.1 во всех вариантах создания. Маркер использовать нельзя.

## 3. Ключевые фактические детали

### 3.1. Флаги AddConnection2 (NM 1.52.1) — исправление к §3.0.1 предложения

Текст ошибок NM сам раскрывает значения: `Requires either to-disk (0x1) or
in-memory (0x2) flags`; `Cannot set to-disk (0x1) and in-memory (0x2) together`.
То есть **TO_DISK=0x1, IN_MEMORY=0x2**, VOLATILE-бита не существует.
Значения 0,3,4,5,6,7 отклоняются до polkit (валидация раньше авторизации) —
это дало бесплатно полную матрицу без единой мутации.

### 3.2. IN_MEMORY ≠ «только в памяти» буквально

NM пишет keyfile временного профиля в `/run/NetworkManager/system-connections/`
(tmpfs): PSK не попадает на постоянную SD-карту — для spike-целей это даже
лучше, чем «чистая память». Но файл существует, пока профиль жив; удаляется
Delete. Поведение при restart NM из `/run` не проверялось.

### 3.3. Права

От root (sudo) создание/Update2/Delete работают. Обычный SSH-пользователь —
`PermissionDenied`. Подтверждает: helper = root, web/API без прав к NM.

### 3.4. Команды и методы (как запускалось)

```bash
gdbus introspect --system --dest org.freedesktop.NetworkManager \
  --object-path /org/freedesktop/NetworkManager[/Settings|/Settings/1|/ActiveConnection/2|/IP4Config/3]
python3 nm_spike.py inventory                       # read-only
sudo env SPIKE_ALLOW_PROFILE_MUTATION=1 python3 nm_spike.py flags --flag IN_MEMORY|TO_DISK|ADDCONNECTION|VOLATILE
sudo python3 probe_flags.py / probe_flags2.py / probe_update2_duplicates.py
```

Скрипты: `spike/networkmanager-wifi/{nm_spike.py, probe_flags.py, probe_flags2.py,
probe_update2_duplicates.py, cleanup_orphan.py, run_flags_check.sh}`.
Профили создавались только с фейковой SSID `Miroli-Spike-NoSuchNetwork` и
фейковым PSK, **никогда не активировались**, удалялись после тройной сверки;
после каждого прогона проверялось `baseline_unchanged=true`. Один раз баг
скрипта оставил orphan spike-профиль (ADDCONNECTION-ветка) — найден по
snapshot и удалён той же тройной сверкой (`cleanup_orphan.py`); исправлен в
скрипте (`UnboundLocalError` на `result`), повторный прогон чистый.

## 4. Подтверждено / требует пересмотра в предложении

Подтверждено на целевом NM:
- AddConnection2/AddConnection, Delete, тройная сверка принадлежности
  (id `miroli-setup-<uuid>` + `connection.uuid` + `802-11-wireless`) — работает без `user-data`.
- IN_MEMORY-временный профиль реален и не пишет в `/etc` (только tmpfs `/run`).
- TO_DISK и обычный AddConnection создают постоянный root-only keyfile в `/etc`.
- `Connection.Update2` с TO_DISK переводит неактивный профиль в персистентный с тем же UUID/path.
- `ActiveConnection.Uuid`/`Connection` позволяют однозначно определять, какой профиль активен (по introspection и чтению живого соединения).
- `IP4Config.AddressData` читается через D-Bus.
- Нужен root (polkit) — согласуется с архитектурой helper.

Требует пересмотра/правки предложения:
- §3.0.1: убрать VOLATILE как доступный вариант NM 1.52.1 и исправить биты флагов (TO_DISK=0x1, IN_MEMORY=0x2). Временный профиль = IN_MEMORY, helper обязан сам его удалять; самоуничтожения при деактивации нет.
- §3/§3.0.1: убрать `connection.user-data` маркер (unknown property на 1.52.1). Тройная сверка без него самодостаточна для spike-целей; если маркер критичен — нужен другой канал, но предложение и так не строит на нём security boundary.
- §3.1/§3.2: на устройстве **нет профиля Setup AP** — его provisioning является предусловием production-реализации восстановления AP.
- Остаётся открытым выбор D-Bus клиента для Node production helper (spike использовал python3-dbus; готового Node D-Bus в проекте нет). Это отдельное решение реализации, на вердикт не влияет.

## 5. Что НЕ проверено и почему

- **Активации (этапы 3–6)**: единственное удалённое соединение идёт по `wlan0`
  (eth0 DOWN), физический доступ и тестовая AP с отдельными credentials в этом
  задании не предоставлены. Радиопереключение оборвало бы SSH и могло оставить
  устройство без сети. Скрипты готовы и гейтятся env-переменными (§10 задания).
- **Перезапуск NM и перезагрузка (этап 7)**: по заданию требуют отдельного
  подтверждения владельца; не выполнялись и не имитируются. Ожидаемо по
  семантике файлов: IN_MEMORY (`/run`) исчезнет, TO_DISK (`/etc`) переживёт —
  но это вывод, а не проверка, помечено NOT TESTED.
- **Неверный пароль / недоступная AP / нет DHCP / timeout**: подмножество
  радио-этапа; скрипты покрывают wrong-password и timeout, остальные — через
  ту же активацию тестовой сети в supervised-окне.

## 6. Рекомендации для production (предварительно, до радио-окна)

1. Временный профиль: `AddConnection2(IN_MEMORY=0x2)`, `autoconnect=false`,
   id `miroli-setup-<uuid попытки>`; удаление — только после тройной сверки.
   При restart helper неактивированный temp находится тройной сверкой и удаляется.
2. Promotion: основной путь — новый постоянный TO_DISK (`AddConnection` или
   `AddConnection2(0x1)`) → активация по явному object path → activated+IPv4
   именно по `ActiveConnection.Uuid` постоянного → Delete(temp). `Update2` —
   кандидат-не-альтернатива до проверки непрерывности на активном соединении.
3. Неудача: Delete(temp) → активация AP-профиля по UUID → activated+`AddressData`;
   ограниченные повторы, далее журнал systemd и стоп (как в предложении).
4. Helper — root, D-Bus напрямую (не shell/nmcli). Профиль AP создать при provisioning.

## 7. Итоговый вывод

**Условно да.** Ядро жизненного цикла профилей (создание IN_MEMORY/TO_DISK,
идентификация тройной сверкой, удаление, Update2-персистентность, чтение
состояния/IPv4, root/polkit картина) подтверждено на реальном NM 1.52.1
целевого Pi — собственная SQLite/журнал операций для этого не нужны, состояние
читается из NM. Однако две опоры предложения не подтвердились как написано
(VOLATILE и `connection.user-data` отсутствуют в 1.52.1 — заменяются IN_MEMORY
и тройной сверкой), а центральные радио-поведения (активация по path,
promotion на живом соединении, дубликаты, восстановление AP, перезапуски)
остаются NOT TESTED. Реализацию production начинать после supervised
радио-окна с тестовой сетью и физическим доступом; архитектурное ревью —
по этому отчёту.
