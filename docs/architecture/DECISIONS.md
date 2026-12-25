# Архитектурные решения (DECISIONS)

Канонический реестр принятых решений. Источники: D1–D10 —
`docs/deployment/stage4h-owner-decisions.md` (APPROVED владельцем, дополнение Stage 4K);
D11–D17 — `docs/architecture/setup-mode-controller.md` §14 (записаны как согласованные
в Stage 2A). Инварианты реализации Stage 2B/2C ниже — не новые решения владельца, а
зафиксированные при ревью R1–R5 способы выполнения D11–D17; источник каждого указан.

⚠️ Ничего из этого документа не разрешает deployment: он выполняется только по
`docs/deployment/stage4o-deployment-execution-plan.md` после отдельного разрешения.

## D1–D10 (deployment и эксплуатация)

| ID | Решение (кратко) | Источник |
|---|---|---|
| D1 | Первый запуск — fail-closed проверка с закрытыми gates (exit 78 = PASS проверки, не работающий сервис); UI — после ручной активации AP и включения gates | stage4h |
| D2 | UUID Setup AP — только anchor `/etc/miroli/setup-ap-uuid`; `MIROLI_SETUP_AP_UUID` в deployment не задаётся (env-override в коде пока остаётся — принятый остаточный риск) | stage4h |
| D3 | SQLite/operation ledger удалены; runtime БД не использует, состояние — в памяти процессов и профилях NM | stage4h (+Stage 4K) |
| D4 | `/etc/miroli` root:root 0700, env root:root 0600; Web привилегированные файлы напрямую не читает | stage4h |
| D5 | Native `peer_credentials.node` собирается на Raspberry Pi (Node headers, компилятор, Python, make) | stage4h |
| D6 | Каналы AP — только 1/6/11; перед provisioning проверяется regulatory domain конкретного PHY; региональные настройки автоматически не менять | stage4h |
| D7 | PSK Setup AP — уникальный случайный, только в root-only профиле NM (0600), показывается владельцу один раз локально; не в логах/репозитории | stage4h |
| D8 | Независимый канал доступа (Ethernet/консоль) для первого deployment не обязателен; принят расчёт на автоматическое восстановление AP (риск владельца) | stage4h |
| D9 | Эксплуатация не требует ручных запусков Helper: bounded ожидание готовности NM, ограниченные повторы reconciliation, при ошибке fail-closed с диагностикой | stage4h (пересмотрено) |
| D10 | Helper и Web автозапускаются при загрузке и восстанавливаются после сбоев; Setup AP сама после reboot не активируется (автозапуск сервисов ≠ активация AP) | stage4h |

## D11–D17 (Setup Mode Controller)

| ID | Решение (кратко) | Источник |
|---|---|---|
| D11 | Web работает постоянно при разрешённой capability; HTTP listener — только при подтверждённом Setup Mode; в `NORMAL` listener нет; при закрытой capability — прежний exit 78 | setup-mode-controller §14 |
| D12 | Отдельный привилегированный control Unix IPC внутри Helper управляет входом/выходом из Setup Mode; Web никогда не входит/не выходит из режима | setup-mode-controller §14 |
| D13 | Статические env-gates задают capability; SMC владеет runtime-состоянием; env динамически не меняются; новая capability — default-off | setup-mode-controller §14 |
| D14 | Автоматическая первичная настройка — только для подтверждённо нового устройства; потеря Wi-Fi никогда не является причиной автоактивации AP | setup-mode-controller §14 |
| D15 | Первая настройка без таймера; повторная — таймаут 15 минут неактивности (polling не продлевает, на время connectingSuspended, перезапуск при подтверждённом AP recovery, по истечении безопасный exit с попыткой восстановить прежний Wi-Fi) | setup-mode-controller §14 |
| D16 | Runtime-состояние SMC — в памяти; durable-маркер «первая настройка завершена» — на диске; после рестарта reconciliation по фактам NM | setup-mode-controller §14 |
| D17 | Helper — единственный источник истины по Setup Mode; Web управляет сессией и listener от подтверждённого состояния Helper | setup-mode-controller §14 |

Замечание о исторической ссылке «(D6/D11)»: в
`docs/deployment/stage4g-deployment-readiness.md` (строка про 16 бит энтропии суффикса
SSID) встречается отсылка «(D6/D11)». Это **не** текущий D11 из таблицы выше (listener,
Stage 2A §14 — его формулировка этим разъяснением не изменяется). По контексту того же
документа (§8, «Дополнительно зафиксировать как принятый для одного тестового Pi риск:
энтропия SSID-суффикса — 4 hex символа») ссылка означает: принятый риск для единственного
устройства и отдельное будущее решение для серии — оно отражено в `docs/ROADMAP.md` §5
(серийные параметры). В реестре D1–D10 этапа 4G позиции D11 не существовало; ссылка
историческая и впредь не используется.

## Инварианты реализации Stage 2B/2C (приняты ревью R1–R5, не новые D-решения)

- **Capability default-off, fail-closed.** `MIROLI_SETUP_CONTROLLER_GATE=1` — единственное
  ON-значение в обоих процессах; при OFF поведение до Stage 2B сохранено полностью.
  Capability не открывает `MIROLI_ENABLE_TRY_CONNECT` и наоборот.
- **Control IPC**: отдельный сокет 0600, только SO_PEERCRED uid0+gid0 до разбора фрейма,
  пустой payload (пароль передать нечем), команды только status/enter/exit через SMC.
- **Read vs operation timeout разделены**: read — ожидание полного фрейма (не продлевается
  chunk'ами), operation — ожидание результата handle; истечение operation не отменяет
  физическую операцию и не освобождает slot.
- **Listener**: bind только при SMC `SETUP_ACTIVE`/`CONNECTING` + свежих фактах
  (`wlan0`, `apActive`, `apVerified`, `wifiState=ap`, `192.168.4.1`, `reconciled=true`),
  раунд за раундом; одно состояние SMC само по себе listener не открывает.
- **Двухфазный connect**: `accepted:true` только с доказанным `beginConnect` и его
  generation; до begin намерение отменяемо (токен, атомарная проверка в тике вызова),
  после begin операция доводится до settle при любом disconnect/deadline; неопределённый
  результат честно маркируется `connect_outcome_unknown`.
- **Generation-корреляция в Web**: outcome применяется только для принятого generation;
  при unknown-acceptance действует baseline-гард (R3–R5): старый terminal не усыновляется,
  adoption — только по доказуемо новому generation при idle/reconciled SMC; legacy-адаптер
  без SMC API не блокируется ложно.
- **Anchored AP**: `apVerified` в production `getStatus` = активная связь есть доверенный
  AP-профиль anchored UUID (Activated+IPv4); same-name чужой профиль не верифицируется.
- Web передаёт параметры подключения Wi-Fi, включая пароль, в запросе `try-connect`
  к Helper по legacy IPC. У команд control IPC payload всегда пустой. В ответах
  обоих каналов, статусах и логах секреты запрещены. Статусы для Web ограничены
  разрешённым перечнем полей.

Источники деталей: `docs/architecture/stage2c-web-integration.md`,
`docs/architecture/setup-mode-controller.md` §15+, git-история Stage 2B/2C (R1–R5).
