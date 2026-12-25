# Проект Miroli Device Setup Service — контекст

## Назначение

Локальный (offline) сервис первоначальной настройки Wi-Fi для зеркала Miroli на
Raspberry Pi: владелец подключает телефон к временной защищённой точке доступа
Setup AP зеркала, открывает локальную страницу (`http://192.168.4.1`), выбирает
домашнюю сеть и передаёт её пароль напрямую устройству. Облачный backend для
первоначальной настройки не требуется; пароль домашней сети не покидает устройство
(его хранит NetworkManager в root-only профиле). Источник замысла и UX —
`README.md` (исторические разделы Stage 1–2) и эта документация.

Сервис **не** настраивает модули MagicMirror, не привязывает зеркало к аккаунту и не
даёт удалённого управления через интернет.

## Платформа и технологии

| Элемент | Значение | Источник |
|---|---|---|
| Аппаратная платформа | Raspberry Pi 3 Model B Rev 1.2, Debian 13 (Trixie) ARM64, ядро 6.18.65+rpt-rpi-v8 | Подтверждено владельцем; `README.md` «Результаты Stage 1» |
| Wi-Fi | `wlan0`, драйвер `brcmfmac`; один радиоканал (managed+AP одновременно на разных каналах не гарантируется); поддержка AP подтверждена `iw list` | `README.md` Stage 1/1.1 |
| NetworkManager | 1.52.1, профили system-wide; домашний профиль устройства создаётся не сервисом (Netplan — источник текущего профиля) | `README.md` Stage 1.1 |
| Node.js | 22.x (engines `>=22 <23`), встроенные модули; на Pi — системный v22.24.0 | `package.json`, `README.md` |
| Native binding | `native/peer_credentials.cc` (`accept4` + `SO_PEERCRED`, N-API), собирается на устройстве (`node-gyp`) | D5, `docs/deployment/` |
| MagicMirror | запускается через labwc autostart; Device Setup Service его не трогает | `README.md` Stage 1 |

⚠️ Схема GPIO и фактический выбранный канал/страна радиорегулирования —
**ТРЕБУЮТ ПОДТВЕРЖДЕНИЯ ВЛАДЕЛЬЦЕМ** (в репозитории зафиксировано лишь: глобальная
страна в `iw` — DE, для phy — world/unset; каналы 1/6/11 по D6; deployment Stage 4O
на устройстве выполнен, см. `docs/PROJECT_STATUS.md`).

## Компоненты и границы привилегий

```
Телефон владельца ──WPA2/WPA3── Setup AP (wlan0, 192.168.4.1) ── HTTP ── Web (miroli-web)
                                                              │
Web ── legacy Unix IPC (0660, SO_PEERCRED uid/gid allowlist) ─┤
                                                              ▼
                    Helper (root, группа miroli-helper)
                      ├─ NetworkManagerDbusAdapter (D-Bus, единственный радио-исполнитель)
                      ├─ Setup Mode Controller (SMC): authority состояния, single-flight
                      └─ control Unix IPC (0600, только uid0/gid0): enter/exit/status
NetworkManager ── профили (AP: autoconnect=false; домашний: отдельный managed)
```

- **Web** (`src/server/`, `src/setup/`, `web/`): пользовательская сессия (bootstrap-token
  → HttpOnly cookie), HTTP API (`/api/v1/bootstrap|session|status|wifi/networks|wifi/connect`),
  динамический HTTP listener (Stage 2C). Работает от `miroli-web`, напрямую в
  NetworkManager не ходит, режимами enter/exit не управляет.
- **Helper** (`helper/`): ровно один процесс от root. Legacy IPC обслуживает Web;
  отдельный privileged control IPC — только root-клиентов. Внутри — SMC как единственный
  authority радиосостояния и единственный путь мутаций (через адаптер NM).
- **SMC** (`helper/setup-mode/`): состояния `NORMAL/ENTERING_SETUP/SETUP_ACTIVE/
  CONNECTING/EXITING_SETUP/RECOVERY_FAILED`, подтверждение каждого перехода свежими
  фактами адаптера, recovery latch не сбрасывает сам. Детали —
  `docs/architecture/setup-mode-controller.md`.
- **Адаптер NM** (`helper/network/`): строгие факты (`getFacts` — anchored UUID AP,
  вычисленный `staConfirmed`), примитивы activate/deactivate AP, `TryConnector`,
  startup/NM-restart reconciliation, generation/outcome учёт.
- **Provisioning** (`helper/provisioning/`, `scripts/provision-setup-ap.js`): разовое
  создание AP-профиля и anchor `/etc/miroli/setup-ap-uuid` (root-only).
- **systemd** (`systemd/`): два юнита (Helper от root, Web от `miroli-web` +
  `CAP_NET_BIND_SERVICE` только); `RestartPreventExitStatus=78` у Web.

## IPC и протоколы

| Канал | Сокет | Кто допускается | Операции |
|---|---|---|---|
| Legacy Helper IPC | `/run/miroli/helper.sock` (0660) | SO_PEERCRED uid/gid из env-allowlist (Web) | `get-status`, `get-setup-mode-status` (read-only), `scan-wifi`, `try-connect` (под gates) |
| Privileged control IPC | `/run/miroli/helper-control.sock` (0600, только при capability ON) | только uid 0 **и** gid 0, проверка до разбора фрейма | `get-setup-mode-status`, `enter-setup-mode`, `exit-setup-mode`; payload всегда пустой |

Общие свойства: length-prefixed фреймы, лимиты размера/очереди/таймаутов (read vs
operation разделены с Stage 2B-R1), ответы без секретов (whitelist полей и кодов ошибок).

## Модель безопасности (кратко)

- Все gates default-off (`"1"` — единственное ON-значение); env читаются один раз на старте.
- Web слушает только `192.168.4.1:80` (никогда wildcard) и только при подтверждённом AP.
- Setup AP сам не активируется от старта/рестарта/потери сети; autoconnect у AP выключен.
- Anchored AP UUID — единственный источник доверия к AP (env-override существует в коде,
  в deployment задавать запрещено — D2).
- Пароли/PSK только в памяти и в root-only профилях NM; не логируются и не возвращаются API.
- HTTP — только внутри защищённой AP; CORS отключён, Host/Origin проверяются,
  rate limiting на bootstrap/session/scan/connect.

Полный перечень требований безопасности — в `docs/architecture/DECISIONS.md` и
`docs/architecture/stage2c-web-integration.md`.
