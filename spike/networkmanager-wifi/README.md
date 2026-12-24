# Spike: NetworkManager Wi-Fi (Miroli)

Экспериментальная проверка утверждённой архитектуры упрощённой настройки Wi-Fi
(`ARCHITECTURE_SIMPLIFICATION_PROPOSAL.md`, §3/§3.0.1/§3.1) на реальном
Raspberry Pi 3 (NM 1.52.1). Production-код не изменяется; все файлы — здесь.

Итоги фактических прогонов: [REPORT.md](REPORT.md).

## Файлы

| Файл | Что делает |
|---|---|
| `nm_spike.py` | Основной инструмент: `inventory`, `snapshot`, `check-restart`, `flags`, `connect-test`, `promotion`, `duplicates`, `restore-ap` |
| `probe_flags.py` | Матрица значений флагов `AddConnection2` 0..7 (исторический пробник; `user-data` в нём ещё пробуется и отклоняется NM) |
| `probe_flags2.py` | `IN_MEMORY(0x2)` / `TO_DISK(0x1)` / `args.volatile` / `AddConnection` без `user-data` |
| `probe_update2_duplicates.py` | `Update2` IN_MEMORY→TO_DISK на неактивном профиле + создание двух профилей с одним SSID (без активации) |
| `cleanup_orphan.py` | Удаление одного orphan spike-профиля по UUID после тройной сверки |
| `run_flags_check.sh` | Прогон `flags` по всем вариантам под root + snapshot/check-restart |

## Среда на устройстве

- Python 3 + `dbus` (python3-dbus 1.4.0) — используется скриптами.
  Внимание: `dbus.Dictionary(..., signature='a{sa{sv}}')` в dbus-python 1.4.0
  бросает `ValueError`; скрипты передают plain nested dict, маршаллинг по
  introspection-сигнатуре делает сам dbus-python.
- Мутации Settings требуют root (polkit): обычный пользователь по SSH получает
  `PermissionDenied: Insufficient privileges`. Это ожидаемо для будущего
  привилегированного helper.

## Безопасность (обязательно)

Pi 3 — одно Wi-Fi радио (`wlan0`). Любая активация рвёт текущее SSH-соединение.
Радиоэксперименты запускать только при физическом доступе к устройству,
с отдельной тестовой сетью и подтверждением владельца. Скрипт заставляет это
подтвердить env-переменными:

```bash
export SPIKE_ALLOW_PROFILE_MUTATION=1   # создание/удаление spike-профилей
export SPIKE_ALLOW_RADIO=1              # любая активация
export SPIKE_CONFIRM_PHYSICAL_ACCESS=1  # есть локальный доступ к Pi
export SPIKE_TEST_SSID='...'            # тестовая сеть (НЕ домашняя!)
export SPIKE_TEST_PSK='...'             # только через env, не в историю/логи
```

Пароли никогда не печатаются (`redact`). Удаление — только после тройной
сверки: `connection.id == miroli-setup-<uuid>`, суффикс равен `connection.uuid`,
тип `802-11-wireless`, а для живой попытки — ещё и ожидаемый SSID.

## Запуск на устройстве

Скопировать файлы во временный каталог устройства (не в production), затем:

```bash
# Этап 1 — read-only инвентаризация (можно без root):
python3 nm_spike.py inventory
python3 nm_spike.py snapshot --out snapshot.json

# Этап 2 — флаги AddConnection2 (создание БЕЗ активации, фейковая SSID):
SPIKE_ALLOW_PROFILE_MUTATION=1 python3 nm_spike.py flags --flag IN_MEMORY
SPIKE_ALLOW_PROFILE_MUTATION=1 python3 nm_spike.py flags --flag TO_DISK
SPIKE_ALLOW_PROFILE_MUTATION=1 python3 nm_spike.py flags --flag ADDCONNECTION
SPIKE_ALLOW_PROFILE_MUTATION=1 python3 nm_spike.py flags --flag VOLATILE   # воспроизводит "Unknown flags"

# Этапы 3–6 — радио (только supervised-окно, см. гейты выше):
SPIKE_ALLOW_PROFILE_MUTATION=1 SPIKE_ALLOW_RADIO=1 SPIKE_CONFIRM_PHYSICAL_ACCESS=1 \
  python3 nm_spike.py connect-test --flag IN_MEMORY --timeout 30
# вариант с неверным паролем: добавить --wrong-password
SPIKE_ALLOW_PROFILE_MUTATION=1 SPIKE_ALLOW_RADIO=1 SPIKE_CONFIRM_PHYSICAL_ACCESS=1 \
  python3 nm_spike.py promotion --mode new-profile --timeout 30
SPIKE_ALLOW_PROFILE_MUTATION=1 SPIKE_ALLOW_RADIO=1 SPIKE_CONFIRM_PHYSICAL_ACCESS=1 \
  python3 nm_spike.py promotion --mode update2 --timeout 30
SPIKE_ALLOW_PROFILE_MUTATION=1 SPIKE_ALLOW_RADIO=1 SPIKE_CONFIRM_PHYSICAL_ACCESS=1 \
  python3 nm_spike.py duplicates --timeout 30
SPIKE_ALLOW_PROFILE_MUTATION=1 SPIKE_ALLOW_RADIO=1 SPIKE_CONFIRM_PHYSICAL_ACCESS=1 \
  python3 nm_spike.py restore-ap --ap-uuid <UUID_AP_профиля> --temp-path <path> --timeout 30

# Этап 7 — после перезапуска NM / перезагрузки (отдельное подтверждение владельца!):
python3 nm_spike.py check-restart --snapshot snapshot.json
```

## Фактически выполнено / не выполнено

См. таблицу и детали в [REPORT.md](REPORT.md). Кратко: этапы 1–2 и
неактивирующие части `Update2`/дублей проверены на реальном устройстве;
активации, promotion на живом радио, восстановление AP, перезапуски NM и
перезагрузка не выполнялись (нет тестовой сети/физического доступа, по
`wlan0` идёт единственное SSH-соединение, eth0 недоступен).
