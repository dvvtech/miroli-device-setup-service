# Stage 4O: Deployment Execution Plan Review — план развёртывания на Raspberry Pi 3 Model B

> **Статус документа:** read-only аудит репозитория + план будущего развёртывания.
> **Развёртывание этим документом НЕ разрешено.** Ни одна команда на Raspberry Pi
> в Stage 4O не выполнялась; подключений по SSH, изменений units/env/NetworkManager,
> запусков сервисов и радиоопераций не было. Команды ниже — описание будущих
> действий одобренного deployment-этапа.
>
> **Проверенный снимок:** ветка `main`, HEAD
> `ad8bc964df0a4b3aa71b95260049c63ebc48240b`, рабочее дерево чистое
> (`git status --porcelain` пуст, untracked нет). См. §1.
>
> **Канонический источник операционных блоков:** часть команд (аудит переменных
> §3.4, watcher-чек A-03/R1, provisioning, глобальный откат) уже зафиксирована в
> [stage4g-deployment-readiness.md](stage4g-deployment-readiness.md) (§3.4, шаги
> 2–12). Настоящий план **ссылается на эти блоки целиком и не дублирует их
> сокращёнными копиями** — расхождение копий было источником ошибок в Stage 4M/4N.
> Где план отклоняется от порядка Stage 4G (§6 шаг 6: `enable` до ручных стартов),
> отклонение названо явно; решение владельца по R-5 зафиксировано в Stage 4Q
> (шаг 12, расхождение R-5, §7).
>
> **Stage 4P-R1 (rollback safety):** настоящий документ, прежде всего §5,
> является **единственным действующим источником rollback для первого
> deployment**. Команды отката в Stage 4G (шаги 3/4/6 и «глобальный откат»)
> — исторические, безусловное удаление дерева/env/юнитов из них **не
> выполняется**; см. R-11/R-12 в §1.3. Шаги 4, 6, 7, 11 и §5 исправлены по
> HIGH-1/HIGH-2 аудита Stage 4P (`stage4p-final-deployment-audit.md`).
>
> **Stage 4Q (Final Deployment Authorization Preparation):** проверено, что
> текущий `main` равен зафиксированному deployment SHA
> `5468ddde0d5259fee6478a21428356780af5a160`. Решение R-5 зафиксировано
> (см. §1.3 и §7): `systemctl enable miroli-helper.service` и
> `systemctl enable miroli-setup-web.service` выполняются только после
> успешных проверок обоих сервисов; перезагрузка Raspberry Pi — отдельный
> шаг, требующий отдельного подтверждения. Добавлен раздел §7
> «Final Authorization Checklist». Настоящий документ по-прежнему **не
> является разрешением на deployment** (см. §7).

---

## 1. Проверка исходного состояния (Stage 4O, read-only)

### 1.1 Репозиторий

| Проверка | Факт |
|---|---|
| HEAD | `ad8bc964df0a4b3aa71b95260049c63ebc48240b` (`feat: enhance NetworkManager watcher registration with positive observability and logging`) |
| Ветка | `main`, `up to date with 'origin/main'` |
| Рабочее дерево | чистое; `git status --porcelain` пуст; untracked вне ignored — нет |
| Последние коммиты | `ad8bc96` (4N-R1) ← `ef03f1b` (env-аудит §3.4) ← `f9a7881` (Stage 4G актуализация) ← `8de00c0` (4K-F-R1) ← `19a096b` (4K-F) ← `00775be` ← `901c395` (4H актуализация) ← `4a83d56` ← `b1f330a` (4K-R2) ← `c7c748a` (4K-R1) ← `b7bdc54` (4K) |
| Устройство | не проверялось и не предполагалось (SSH запрещён заданием Stage 4O) |

### 1.2 Наличие и актуальность документации этапов

- [stage4g-deployment-readiness.md](stage4g-deployment-readiness.md) — есть, актуализирован
  Stage 4K-E (`b1f330a`-линия), Stage 4M/A-01/A-02/A-03/A-12 и Stage 4N-R1 (шапка,
  §1.1, §3.4, шаги 7/12 с watcher-маркером Stage 4N-R1). Исторические снимки
  (HEAD `908bace`, блокеры B1–B9) сохранены и помечены, не переписаны.
- [stage4h-owner-decisions.md](stage4h-owner-decisions.md) — есть; D1–D10 `APPROVED`;
  «Дополнение Stage 4K» + продолжение 4K-R1/R2/4K-F/4K-F-R1/4N-R1 в конце документа.
- Отдельного документа Stage 4K-F и отдельного документа Stage 4N-R1 **нет**: оба
  этапа зафиксированы секциями в Stage 4G/4H, `systemd/README.md`, кодом
  (`helper/network/network-manager-dbus-adapter.js`) и тестами
  (`test/unit/setup-ap.test.js` — 4K-F-R1-1..5, 4N-R1-1..6; `production-main.test.js`,
  `network-manager-dbus-adapter.test.js` — 4K-F). См. расхождение R-2.
- Соответствие deployment-процедуры units/helper/Web сверено по файлам
  `systemd/miroli-helper.service`, `systemd/miroli-setup-web.service`,
  `systemd/README.md`, `helper/service/helper-entry.js`,
  `src/server/production-main.js`, `helper/provisioning/setup-ap-provisioning.js`,
  `scripts/build-native.js`, `package.json` — расхождений поведения не найдено
  (таблица сверки — §1.4). Расхождения документальные перечислены в §1.3 и не
  исправлялись в Stage 4O (read-only).

### 1.3 Расхождения (не исправлялись автоматически)

| ID | Расхождение | Влияние на план |
|---|---|---|
| R-1 | Шапка Stage 4G: «Актуализация Stage 4N-R1 (HEAD после `b1f330a`)» не называет точный SHA HEAD `ad8bc96`; коммит `ad8bc96` в subject не содержит «4N-R1» (соответствие устанавливается по коду `network-manager-dbus-adapter.js:598-601`, тестам `4N-R1-*` и правкам Stage 4G/4H в том же коммите). | План фиксирует deployment-SHA только через placeholder `<EXPECTED_COMMIT_SHA>` (§6 preamble Stage 4G): владелец обязан записать полный 40-символьный SHA в запись deployment до начала; «HEAD после 4N-R1» сам по себе SHA не фиксирует. |
| R-2 | Нет отдельных файлов документации Stage 4K-F, 4K-F-R1, 4N-R1 — этапы описаны секциями в Stage 4G (§1.1, шаги 7/12), Stage 4H (дополнение) и `systemd/README.md`. | План ссылается на эти секции как на канонические; создание отдельных документов — вне Stage 4O. |
| R-3 | Stage 4H основной snapshot (HEAD `7e1b2c4`) содержит утверждения «D3/D9/D10 не реализованы», противоречащие дополнению Stage 4K в том же файле. Текст прямо предписывает читать snapshot вместе с дополнением. | План опирается только на дополнение Stage 4K/4K-R1/R2/4K-F/4K-F-R1/4N-R1 и фактические units. При коллизии приоритет — дополнение + код. |
| R-4 | `gate3-stage4-audit-report.md` (исторический аудит) в рекомендациях упоминает включение gates (`MIROLI_ENABLE_TRY_CONNECT=1` и др.) как подготовку deployment — устарело относительно D1/D8–D10 и Stage 4G §3.4. | В план не включено; gates на первом запуске запрещены (§4). Файл — исторический, править вне Stage 4O. |
| R-5 | Порядок `enable`: Stage 4G §6 шаг 6 выполняет `systemctl enable` **до** ручных стартов (шаги 7/10). Настоящий план (шаги 11–12) разносит установку юнитов и включение автозапуска и требует отдельного разрешения на `enable` после PASS шагов 14–16. | **Решение владельца зафиксировано (Stage 4Q):** `systemctl enable miroli-helper.service` и `systemctl enable miroli-setup-web.service` выполняются только после успешных проверок обоих сервисов; перезагрузка Raspberry Pi — отдельный шаг, требующий отдельного подтверждения. Сознательное отклонение ради fail-closed: reboot между установкой и ручными проверками не должен стартовать ещё не проверенные сервисы. До выполнения этих условий `enable` запрещён; ранний порядок Stage 4G (§6 шаг 6) не применяется. |
| R-6 | Stage 4G §1.2/исторический §0 местами говорит «`Restart=no`, `[Install]` нет» о снимке `908bace`; актуальные юниты (`ad8bc96`) имеют `[Install]`, `Restart=on-failure`, `StartLimit*`. Помечено в документе как история. | План использует только актуальные значения юнитов (§1.4). |
| R-7 | `README.md` частично описывает ранние этапы (статус helper/NM); Stage 4K-E добавил пометку об актуальности. | Для deployment не используется как источник; источники — Stage 4G/4H + units + код. |
| R-8 | **Исправлено по ревью Stage 4O (HIGH):** исходная редакция шага 3 только проверяла `miroli-web`/`miroli-helper`, но не создавала отсутствующие объекты, хотя шаг 9 и units их требуют. | Шаг 3 теперь создаёт только отсутствующие группу/пользователя с точными параметрами Stage 4G §6 шаг 2; существующие объекты проверяются и автоматически не изменяются. |
| R-9 | **Исправлено по ревью Stage 4O (HIGH):** наличие и состояние дерева `/opt/miroli/device-setup-service` до доставки не фиксировалось, а rollback §5.1 разрешал удалить дерево целиком — риск потери прежней установки. | Шаг 4 отдельно проверяет дерево (существование, владелец, `.git`, HEAD, чистота): существующее = STOP до решения владельца (PF-6). Rollback удаляет только дерево, созданное текущим deployment (флаг по снимку «до»). |
| R-10 | **Исправлено по ревью Stage 4O (MEDIUM):** перезапись существующих env-файлов не была запрещена, тип файла (symlink) не проверялся, резервная копия не предусматривалась. | Шаги 4/9: существующий env-файл или symlink = STOP (PF-5); создание разрешено только для отсутствующих файлов; замена — лишь с разрешения владельца и после безопасного сохранения оригинала. |
| R-11 | **Исправлено по аудиту Stage 4P-R1 (HIGH-1):** `install -d` на шагах 6–7 успешно завершается и на уже существующем каталоге, поэтому не доказывал создание дерева текущим deployment; ошибочный флаг вёл к удалению чужого дерева при откате. | Шаг 6: повторная проверка `-L`/`-e` непосредственно перед доставкой, создание только атомарным `mkdir` без `-p`, немедленные флаг в записи deployment и root-only маркер `/etc/miroli/.app-tree-created-by-deployment`; шаг 7 — только read-only проверка; rollback дерева — только при флаге **и** совпадающем маркере (см. шаг 6, §5.1). |
| R-12 | **Исправлено по аудиту Stage 4P-R1 (HIGH-2 + MEDIUM-12):** для юнитов не было флага предсуществования, шаг 11 перезаписывал их безусловно, а откаты Stage 4G/4O удаляли юниты и снимали `enable` безусловно. | Шаг 4: поснимок каждого юнита (тип/symlink/владелец/группа/режим/SHA-256/`is-enabled`); шаг 11: отсутствующие — только атомарно create-only (`mktemp` в том же каталоге + `ln -T` без `-f` — `-T` исключает трактовку symlink'а на каталог как каталога назначения, `EEXIST`=STOP, флаг только после post-checks тип/владелец/группа/режим/SHA-256; Stage 4P-R2/R3), замена существующих — только PF-7 после подтверждённой бэкап-копии; §5 — единственный источник rollback, пофлаговый, без `disable` предвключённого юнита. Безусловные откаты Stage 4G помечены историческими. |

### 1.4 Сверка процедуры с текущими units, helper и Web (факты на `ad8bc96`)

| Утверждение плана | Файл / факт |
|---|---|
| Helper: `User=root`, `Group=miroli-helper`, `/usr/bin/node …/helper-entry.js`, `EnvironmentFile=/etc/miroli/helper.env`, `Environment=MIROLI_HELPER_SOCKET=/run/miroli/helper.sock`, `MIROLI_NM_ADAPTER=dbus-next`, try-connect в юните не выставлен | `systemd/miroli-helper.service` |
| Helper ordering/restart: `After=network.target dbus.service NetworkManager.service`, `Wants=NetworkManager.service`, `Requires=dbus.service`, `Restart=on-failure`, `RestartSec=5s`, `StartLimitIntervalSec=60s`, `StartLimitBurst=5`, `[Install] WantedBy=multi-user.target`, `RuntimeDirectory=miroli` `0750` | тот же |
| Web: `User=miroli-web`, `Group=miroli-helper`, только `AmbientCapabilities=CAP_NET_BIND_SERVICE`, `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`, `ReadOnlyPaths=/opt/miroli/device-setup-service`, `RestartPreventExitStatus=78`, `[Install]` | `systemd/miroli-setup-web.service` |
| Web ordering: `After/Wants=miroli-helper.service` (не `Requires/BindsTo`) | тот же |
| Helper до сокета: bounded ожидание NM → `reconcileStartupOnce()` → `listen()`; провал латчится (`startupBlocked`/`connect_busy`), сокет всё равно открывается | `helper/service/helper-entry.js:44-62` |
| Watcher: `startNmRestartWatch()` до reconciliation (D10); при (пере)появлении NM — сброс D-Bus/прокси + forced re-reconciliation; сам AP не активирует | `helper-entry.js:44-52`, `network-manager-dbus-adapter.js` |
| Stage 4N-R1: строка `NetworkManager restart watcher registered` только после фактического завершения async-регистрации, актуальное поколение, незакрытый адаптер; отказ — `could not watch for NetworkManager restarts; will retry…` | `network-manager-dbus-adapter.js:579,598-607` |
| `MIROLI_SETUP_AP_UUID` env обходит anchor полностью (без валидации); `MIROLI_SETUP_AP_ANCHOR_PATH` — вторая точка того же риска | `helper-entry.js:26-29` + адаптер (Stage 4G §4.1) |
| Anchor-reader: `O_NOFOLLOW`, regular file, `root:root 0600` для root-helper независимо от primary GID (`expectedApUuidAnchorOwner`, Stage 4G-R1/B9), размер ≤37, каноничный UUID | `helper/network/setup-ap.js` |
| Provisioning: каталог `root:root 0700` без авторемонта существующего; профиль `autoconnect=false`, mode `ap`, `192.168.4.1/24`, каналы только 1/6/11 (`ALLOWED_AP_CHANNELS`), PSK только в профиле NM, скрипт PSK не печатает | `helper/provisioning/setup-ap-provisioning.js:40-97,181-268,313-315`; `scripts/provision-setup-ap.js` |
| Web fail-closed: дефолты `192.168.4.1:80`, все gates off; закрытые gates → `listener_gate_closed`, exit **78**; открытые gates без адреса `192.168.4.1` → deferred bind (1s→5s cap), без радио/NM-операций; прочие bind-ошибки не маскируются | `src/server/production-main.js:15-25,45-65,96-121,249-254` |
| Node только `>=22 <23`; `build-native.js` жёстко требует major 22 и Linux; `npm ci` без `--omit=dev` нужен `node-gyp` (lifecycle `install` → `build-native.js`) | `package.json`, `scripts/build-native.js:5-8` |
| `better-sqlite3`/`helper/ledger/*` отсутствуют (D3 закрыт Stage 4I `5b7e025`) | `package.json` (зависимости только `dbus-next`) |

### 1.5 Отражение решений D1–D10 в плане

| ID | Решение (Stage 4H, APPROVED) | Где отражено в плане |
|---|---|---|
| D1 | Первый запуск — fail-closed проверка Web (exit 78, не работающий сервис); UI — только после ручной активации Setup AP и включения gates отдельным этапом | Шаги 13, 15; UI/bind — только шаг 17 (этап A) |
| D2 | `MIROLI_SETUP_AP_UUID` отсутствует; единственный источник — anchor; env-override в коде сохраняется как остаточный риск | Шаги 9, 10, 13, 18; аудит Stage 4G §3.4 |
| D3 | `better-sqlite3` и ledger удалены Stage 4I; runtime БД не использует | Шаг 8 (появление в манифестах = расхождение с коммитом) |
| D4 | `/etc/miroli` `root:root 0700`; env `root:root 0600`; Web секреты напрямую не читает | Шаги 4, 5, 9, 10; §4 |
| D5 | Native addon собирается на Pi; Node headers/компилятор/Python/make обеспечены; Windows-артефакты не переносятся | Шаги 2, 6, 8 |
| D6 | Каналы 1/6/11; перед provisioning — эффективный regulatory domain по `iw reg get` (global+phy); региональные настройки автоматически не менять | Шаги 2, 10; расхождение уровней = STOP |
| D7 | Уникальный случайный PSK при provisioning; только в root-only профиле NM `0600`; показывается владельцу один раз локально; не в логах/репозитории | Шаг 10 (PSK не извлекать в план/журнал), шаг 17 этап A |
| D8 | Ethernet/локальная консоль не обязательны; радиооперации без независимого канала допускаются с расчётом на автовосстановление AP; принятый риск потери удалённого доступа зафиксирован | Шаги 1, 17–18; независимый канал предпочтителен, но не условие PASS шагов 1–16 |
| D9 | Ожидание готовности NM (ограниченно), ограниченные retry reconciliation, окончательная ошибка — fail-closed с диагностикой; без ручного обслуживания Helper в обычной эксплуатации | Шаги 2, 14, 16 (watcher + reconciliation из Stage 4J/4K/4K-F/4N-R1) |
| D10 | Автозапуск Helper/Web и восстановление после сбоев; автозапуск ≠ активация Setup AP (`autoconnect=false`); reboot-проверка — отдельный этап на устройстве | Шаги 11, 12, 18; активация AP автозапуском не вызывается |

---

## 2. Общие правила исполнения плана

- **Preamble до шага 1 (обязателен, Stage 4G §6/A-12):** владелец фиксирует в записи
  deployment полный 40-символьный hex `<EXPECTED_COMMIT_SHA>` утверждённого коммита.
  Без него deployment не начинается. Кандидат на момент ревью — `ad8bc96…`, но
  подстановка его как `<EXPECTED_COMMIT_SHA>` — решение владельца, а не плана.
- Placeholders, которые план не выдумывает: `<EXPECTED_COMMIT_SHA>`, `<operator>`,
  `<pi-address>`, `<WEB_UID>`, `<WEB_GID>`, `<1|6|11>`. Значения UUID, PSK, паролей
  Wi-Fi и сетевых параметров в плане отсутствуют по дизайну.
- Каждый шаг: при FAIL/STOP — **остановиться**, зафиксировать вывод, не «чинить»
  вслепую и не переходить к следующему шагу. Большинство шагов идемпотентны только
  в read-only части; мутирующие шаги помечены.
- Разрешение на deployment (шаги 1–16, 18) не покрывает шаг 17 (радио) и не
  покрывает `enable`/reboot-тест — для них отдельные разрешения (§7).
- Секреты: PSK и значения переменных в журнал/отчёты не выводятся; env-аудит
  (§3.4 Stage 4G) печатает только имена переменных.

---

## 3. Последовательность развёртывания (шаги 1–18)

Формат каждого шага: **Где** · предусловия · команды/ожидаемый результат ·
**PASS** · **FAIL** · **STOP** · повторяемость · уже произошедшие изменения.
Команды — будущие (не выполнялись); блоки Stage 4G приводятся по ссылке, чтобы не
множить расходящиеся копии.

### Шаг 1. Предварительные проверки Raspberry Pi и доступности Ethernet

- **Где:** Raspberry Pi (root shell; локально или по независимому каналу, если есть).
- **Предусловия:** запись deployment с `<EXPECTED_COMMIT_SHA>`; доступ к shell на Pi.
  По D8 Ethernet/консоль не обязательны, но при наличии — предпочтителен независимый
  от `wlan0` канал; его наличие/отсутствие фиксируется словами в записи deployment.
- **Команды:** `hostname; ip -br addr; ls -l /sys/class/net` (факт каналов связи —
  только наблюдение; никаких `ip link set`/NM-операций).
- **Ожидаемо:** Pi идентифицирован; список интерфейсов зафиксирован; способ доступа
  к shell известен и записан.
- **PASS:** доступ к shell есть; канал зафиксирован (независимый — если доступен).
- **FAIL:** нет доступа к shell; устройство не идентифицировано как целевое.
- **STOP:** нет рабочего shell-доступа → deployment не начинать.
- **Повтор:** безопасно многократно (read-only).
- **Уже изменено:** ничего.

### Шаг 2. Проверка ОС, архитектуры, Node.js и NetworkManager

- **Где:** Raspberry Pi.
- **Предусловия:** шаг 1 PASS.
- **Команды (Stage 4G §6 шаг 1):** `cat /etc/os-release; uname -m; hostname`,
  `/usr/bin/node -v; command -v node; npm -v`, `python3 --version; g++ --version; make --version`,
  `systemctl is-active NetworkManager dbus.service; nmcli general status`,
  `nmcli device status; iw dev wlan0 info; iw reg get`,
  `nmcli -t -f NAME,UUID,TYPE connection show`,
  `nmcli -t -f GENERAL.STATE,GENERAL.CONNECTION device show wlan0`,
  `ss -tlnp | grep ':80 '; ip -br addr`.
- **Ожидаемо:** 64-битная ОС (на Pi ожидается arm64 — подтвердить, не предполагать);
  `node` ровно `/usr/bin/node` версии `22.x`; NM и dbus активны; `wlan0` managed с
  активным домашним соединением; порт 80 свободен; `192.168.4.1` на интерфейсах отсутствует;
  профилей `miroli-setup-ap`/`miroli-setup-*`/`miroli-permanent-*` нет (или ровно
  provisioned-пара — тогда шаг 10 идёт веткой `already-provisioned`).
- **PASS:** всё перечисленное; уровни regulatory (`iw reg get` global и phy) не
  противоречат однозначно — при расхождении фиксируется как стоп-фактор выбора канала
  (D6), а не как повод «чинить» (см. STOP).
- **FAIL:** Node ≠ `/usr/bin/node` или ≠ 22.x; NM неактивен (для инвентаризации);
  неожиданные miroli-профили; порт 80 занят.
- **STOP:** любой FAIL выше; расхождение global/phy regulatory без понятного
  эффективного домена для `wlan0` → выбор канала (шаг 10) запрещён до решения владельца.
- **Повтор:** безопасно (read-only).
- **Уже изменено:** ничего.

### Шаг 3. Пользователи и группы: инвентаризация «до» и создание отсутствующих

- **Где:** Raspberry Pi (root для создания отсутствующих объектов).
- **Предусловия:** шаг 2 PASS.
- **Сначала — снимок «до» (Stage 4G/A-12), до любого создания:** `id miroli-web 2>&1;
  getent group miroli-helper; ls -ld /etc/miroli /opt/miroli 2>&1;
  ls -l /etc/NetworkManager/system-connections/ 2>&1 | head`. В запись deployment
  фиксируются флаги `USER_EXISTED_BEFORE` / `GROUP_EXISTED_BEFORE` (нужны для
  безопасного отката, §5): предсуществовавшие объекты не удаляются и не изменяются.
- **Создание отсутствующих (только отсутствующих, Stage 4G §6 шаг 2):**
  ```sh
  getent group miroli-helper || groupadd --system miroli-helper
  id miroli-web || useradd --system --gid miroli-helper --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin miroli-web
  id -u miroli-web; id -g miroli-web; getent group miroli-helper
  id -n -g miroli-web   # обязано вывести ровно: miroli-helper
  ```
  Существующие группа/пользователь этими командами не пересоздаются и автоматически
  не исправляются (`groupadd`/`useradd` выполняются только при отсутствии объекта).
- **Ожидаемо:** группа `miroli-helper` существует; пользователь `miroli-web` существует,
  primary group — именно `miroli-helper` (требование SO_PEERCRED-allowlist и юнитов);
  для созданного этим шагом пользователя — system, без home, shell nologin.
- **PASS:** снимок «до» записан; `id -n -g miroli-web` = `miroli-helper`; созданные
  этим шагом объекты отмечены флагами для отката.
- **FAIL:** невозможно прочитать факты (нет снимка «до» — откат будет небезопасен);
  существующий `miroli-web` с primary group ≠ `miroli-helper`; создание упало.
- **STOP:** FAIL выше → шаги 4+ не выполнять. Существующего пользователя с чужой
  primary group автоматически не пересоздавать и не «лечить» — только решение владельца (PF-5).
- **Повтор:** создание идемпотентно в предъявленном виде (`||` пропускает существующие
  объекты); повторная проверка существующих безопасна.
- **Уже изменено:** могут быть созданы только отсутствовавшие группа и/или пользователь;
  существовавшие объекты не изменены.

### Шаг 4. Проверка существующих каталогов и конфигурационных файлов

- **Где:** Raspberry Pi.
- **Предусловия:** шаг 3 PASS.
- **Команды:** `ls -la /etc/miroli/ 2>&1; stat -c '%U:%G %a %F %n' /etc/miroli /opt/miroli /etc/miroli/* 2>&1` + поснимок юнитов ниже (HIGH-2). Глобальный `ls` по маске `miroli-*` не
  используется: при отсутствии юнитов он даёт ложную ошибку, а тип/symlink/хэш по каждому файлу не фиксирует.
  Отдельно: существующие env-файлы (если есть) — только имена переменных, значения
  не печатать (Stage 4G §3.4 часть 1 применяется к существующим файлам как есть).
- **Дерево приложения до доставки (обязательно, HIGH/R-9):** отдельно проверяется
  именно `/opt/miroli/device-setup-service`, а не только родитель `/opt/miroli`:
  ```sh
  ls -ld /opt/miroli/device-setup-service 2>&1
  [ -L /opt/miroli/device-setup-service ] && echo "SYMLINK: app tree is a symlink"
  stat -c '%U:%G %a %F %n' /opt/miroli/device-setup-service 2>&1
  git -C /opt/miroli/device-setup-service rev-parse HEAD 2>&1
  git -C /opt/miroli/device-setup-service status --porcelain 2>&1
  ```
  Фиксируются: существование (отсутствует/присутствует), symlink или нет, владелец и
  режим, наличие `.git`, HEAD (если `.git` есть), чистота дерева. В запись deployment
  пишется флаг снимка «до»: `APP_TREE_EXISTED_BEFORE=true|false`. Если каталог
  отсутствует — это нормальное предусловие свежего deployment; создавать его здесь
  **нельзя** (создаётся шагом 6, чтобы момент создания был однозначен).
- **Env-файлы до создания (MEDIUM/R-10):** для каждого из `/etc/miroli/helper.env` и
  `/etc/miroli/web.env` отдельно фиксируются: отсутствует / существует, symlink или
  нет (включая dangling: проверка `-L` до `-e`), владелец/режим/тип (`stat`), и — при
  обычном файле — только имена переменных по Stage 4G §3.4 часть 1, значения не
  выводятся. Факт существования любого env-файла сам по себе останавливает шаг 9 (см. ниже).
- **Юниты до установки (обязательно, HIGH-2; каждый файл отдельно):** для
  `/etc/systemd/system/miroli-helper.service` и `/etc/systemd/system/miroli-setup-web.service`
  фиксируются тип (отсутствует / обычный файл / symlink / прочее), владелец, группа,
  режим, SHA-256 содержимого (только для обычного файла; для symlink — цель `readlink`,
  содержимое по ссылке не хэшируется и не считается содержимым юнита) и исходный
  `is-enabled`:
  ```sh
  for f in /etc/systemd/system/miroli-helper.service /etc/systemd/system/miroli-setup-web.service; do
    if [ -L "$f" ]; then
      echo "UNIT_SYMLINK $f -> $(readlink "$f")"
      stat -c '%U:%G %a %F %n' "$f" 2>&1
    elif [ -e "$f" ]; then
      stat -c '%U:%G %a %F %n' "$f"
      sha256sum "$f"
    else
      echo "UNIT_ABSENT $f"
    fi
  done
  systemctl is-enabled miroli-helper.service 2>&1; echo "is-enabled helper rc=$?"
  systemctl is-enabled miroli-setup-web.service 2>&1; echo "is-enabled web rc=$?"
  ```
  В запись deployment на **каждый** юнит отдельно пишутся:
  `UNIT_HELPER_EXISTED_BEFORE` / `UNIT_WEB_EXISTED_BEFORE` (`true|false`),
  `UNIT_*_TYPE` (`absent|regular|symlink|other`), при regular — владелец/группа/режим
  и `UNIT_*_SHA256_BEFORE`, при symlink — `UNIT_*_SYMLINK_TARGET_BEFORE`,
  а также `UNIT_HELPER_IS_ENABLED_BEFORE` / `UNIT_WEB_IS_ENABLED_BEFORE` — дословный
  вывод `is-enabled` (напр. `enabled`/`disabled`/`masked`/ошибка отсутствующего юнита)
  и код возврата. Снимок без этих полей шаг 4 не проходит: по нему нельзя безопасно
  откатить шаг 11.
- **Маркер дерева до создания (HIGH-1):** отдельно фиксируется отсутствие
  `/etc/miroli/.app-tree-created-by-deployment` (`-L` до `-e`, как для env). Существующий
  маркер до шага 6 = STOP: это след чужого/прерванного deployment, разбираться вручную
  (PF-6), новый маркер поверх не создавать.
- **Ожидаемо:** зафиксированы: есть/нет `/etc/miroli`, `/opt/miroli`, **дерева
  приложения**, env-файлов, юнитов, anchor; режимы/владельцы; профили NM из шага 2
  не противоречат; дерево приложения отсутствует (сценарий свежего deployment) и
  env-файлы отсутствуют — либо их существование явно зафиксировано для STOP ниже.
- **PASS:** полная инвентаризация записана, включая дерево приложения и env-файлы;
  неизвестное состояние не «починено» молча. PASS шага как инспекции не означает
  разрешения перезаписывать существующее дерево/env — на это шаг 9/6 требуют STOP+PF.
- **FAIL:** `/etc/miroli` — symlink или не `root:root 0700` при существовании;
  env-файлы с запрещёнными переменными (Stage 4G §3.4); **дерево приложения уже существует**
  (любой HEAD/состояние); **env-файл уже существует или является symlink**; **поснимок
  юнитов неполон** (нет типа/владельца/режима/SHA-256 для regular либо `is-enabled` по
  какому-либо юниту); **маркер дерева уже существует**.
- **STOP:** любое из FAIL — разбираться вручную по решению владельца; автоматически
  ничего не исправлять и не перезаписывать (шаг 5 guard это закрепит). Существующее
  дерево приложения или существующий маркер: доставка (шаг 6) запрещена, пока владелец
  не выберет сценарий обновления или сохранения (PF-6) — настоящий план покрывает только
  сценарий свежего deployment. Существующий env-файл/symlink: создание в шаге 9 запрещено
  до PF-5. **Существующий юнит любого типа (regular, symlink, прочее) сам по себе не
  FAIL инспекции**, но установка на шаге 11 для него запрещена до отдельного решения
  владельца (PF-7, см. шаг 11); снимок фиксируется как есть, ничего не «чинить».
- **Повтор:** безопасно до мутирующих шагов.
- **Уже изменено:** ничего.

### Шаг 5. Подготовка `/opt/miroli` и `/etc/miroli`

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаги 1–4 PASS; снимок «до» записан.
- **Команды:** guard-блок Stage 4G §6 шаг 2 целиком (проверка `-L` до `-e`, dangling
  symlink ловится STOP-веткой; завершение кодом 1 при STOP). Суть: отсутствующие
  каталоги создаются (`/opt/miroli` `0755`; `/etc/miroli` `root:root 0700` — D4);
  существующие принимаются только при точном соответствии, иначе STOP без авторемонта.
  Этот шаг создаёт только родителей `/opt/miroli` и `/etc/miroli`; вложенное дерево
  приложения `/opt/miroli/device-setup-service` здесь **не создаётся** (создание —
  шаг 6 после фиксации отсутствия на шаге 4, иначе флаг `APP_TREE_EXISTED_BEFORE`
  и откат были бы неоднозначны).
- **Ожидаемо:** `/opt/miroli` — обычный каталог `0755`; `/etc/miroli` — `root:root 0700`;
  выводов `STOP:` нет, guard завершён кодом 0.
- **PASS:** оба каталога соответствуют; код 0.
- **FAIL:** любой `STOP:` / код 1; существующий каталог иного владельца/режима.
- **STOP:** FAIL guard-блока → дальше не продолжать; «чинить» `chmod` вслепую запрещено.
- **Повтор:** guard идемпотентен при корректном состоянии; при STOP повторять только
  после ручного разбора владельцем.
- **Уже изменено:** могут быть созданы отсутствовавшие каталоги (только они).

### Шаг 6. Доставка исходного кода с рабочей станции

- **Где:** блок A — **рабочая станция**; блок B (создание каталога назначения) — Pi.
  Не смешивать в одном shell (Stage 4G §6 шаг 3, блок A/B).
- **Предусловия:** шаги 1–5 PASS; `<EXPECTED_COMMIT_SHA>` зафиксирован; способ
  доставки (rsync по SSH или git clone/checkout на Pi) выбран владельцем (D5) и
  записан; на рабочей станции HEAD равен `<EXPECTED_COMMIT_SHA>` и дерево чистое.
  **Обязательно:** по снимку шага 4 `APP_TREE_EXISTED_BEFORE=false` — дерева
  `/opt/miroli/device-setup-service` до deployment не было. Если оно существовало —
  STOP до решения владельца о сценарии обновления/сохранения (PF-6); доставка в
  существующую установку настоящим планом не выполняется и не «дописывается» поверх.
- **Создание каталога назначения (блок B0, Pi, root; выполняется ДО блока A и только
  в этом порядке).** `install -d` как доказательство создания **не используется**
  (Stage 4P/HIGH-1: он успешен и на существующем каталоге). Каталог создаётся только
  атомарным `mkdir` без `-p`: успех `mkdir` — единственное доказательство того, что
  каталог отсутствовал непосредственно перед созданием и создан именно этой командой:
  ```sh
  p=/opt/miroli/device-setup-service
  m=/etc/miroli/.app-tree-created-by-deployment
  # Родитель перепроверяется в том же shell непосредственно перед созданием:
  if [ -L /opt/miroli ] || [ ! -d /opt/miroli ]; then echo "STOP: /opt/miroli is a symlink or not a directory"; exit 1; fi
  if [ -L "$p" ] || [ -e "$p" ]; then echo "STOP: $p already exists (foreign tree, PF-6)"; exit 1; fi
  if [ -L "$m" ] || [ -e "$m" ]; then echo "STOP: stale marker $m exists (PF-6)"; exit 1; fi
  mkdir -m 0755 "$p" || { echo "STOP: mkdir $p failed (appeared concurrently or other error, PF-6)"; exit 1; }
  umask 077
  printf 'APP_TREE_CREATED_BY_DEPLOYMENT=true\nEXPECTED_COMMIT_SHA=%s\n' '<EXPECTED_COMMIT_SHA>' > "$m" \
    || { echo "STOP: created $p but cannot write marker $m; ambiguous state, manual PF-6 handling"; exit 1; }
  chown root:root "$m"; chmod 0600 "$m"
  stat -c '%U:%G %a %F %n' "$p" "$m"
  ```
  Сразу после успешного `mkdir` и записи маркера оператор записывает в запись
  deployment `APP_TREE_CREATED_BY_DEPLOYMENT=true` (дословно после маркера, до доставки).
  Каталог считается созданным текущим deployment **только** при всех трёх фактах:
  успешный `mkdir`, маркер (обычный файл `root:root 0600`, не symlink, содержимое с тем
  же `<EXPECTED_COMMIT_SHA>`), флаг в записи deployment. Если `mkdir` не выполнился или
  каталог появился между проверкой и `mkdir` (`EEXIST`) — STOP по PF-6, rsync/clone
  поверх появившегося каталога не выполняется.
- **Доставка (только после блока B0):** блок A Stage 4G §6 шаг 3 (rsync с исключением
  `node_modules/`, `build/`, `coverage/`, `*.log`, `.DS_Store`; `.git` не исключается)
  в **уже созданный пустой** каталог **или** git-вариант на Pi (clone в пустой
  существующий каталог + checkout `<EXPECTED_COMMIT_SHA>`, блок A пропускается).
  Rsync не должен создавать каталог назначения сам: он запускается только когда блок B0
  завершён кодом 0. `--rsync-path="sudo rsync"` — только если оператор по SSH не root и
  не владелец каталога; альтернатива — SSH под root; выбор фиксируется в записи deployment.
- **Ожидаемо:** каталог назначения создан блоком B0 этого deployment (флаг и маркер
  записаны), дерево репозитория на зафиксированном коммите в нём;
  `node_modules/`/`build/` с рабочей станции не перенесены.
- **PASS:** блок B0 кодом 0 (`mkdir` успешен, маркер `root:root 0600` обычной файл,
  флаг в записи deployment записан) и доставка завершена кодом 0 (подтверждается шагом 7).
- **FAIL:** HEAD рабочей станции ≠ `<EXPECTED_COMMIT_SHA>`; rsync прерван; `.git` отсутствует;
  каталог/маркер существовали до блока B0; `mkdir` упал; маркер не записан/не `0600`/
  оказался symlink.
- **STOP:** FAIL блока B0 или блока A → не продолжать; на Pi ничего не «дособирать» из
  других источников. Обнаружение существующего дерева или маркера на любом моменте до
  успешной доставки при доказанном создании — STOP (PF-6), не rsync поверх.
  Прерывание между успешным `mkdir` и записью маркера даёт **неоднозначный** пустой
  каталог без маркера: он не удаляется автоматически и не считается созданным этим
  deployment — при возобновлении это PF-6 (владелец вручную подтверждает, что пустой
  каталог именно от этого прерванного шага, и только тогда разрешает повторный
  блок B0-маркер либо удаление; до решения никакой доставки).
- **Повтор:** только при доказанном создании (флаг + маркер совпадают, каталог не
  symlink) повторная доставка тем же SHA в это дерево разрешена. Если каталог существует,
  а маркер отсутствует или не соответствует записи deployment (нет флага, иной SHA,
  иной тип/режим маркера) — дерево считается **чужим**: повторная доставка и rollback
  запрещены, STOP по PF-6, расхождение «флаг есть, маркера нет» разрешается в безопасную
  сторону (нет маркера ⇒ не создан этим deployment). При смене коммита — только повторной
  доставкой того же `<EXPECTED_COMMIT_SHA>` в доказанно созданное этим deployment дерево.
- **Уже изменено:** создан пустой каталог дерева и root-only маркер этим deployment;
  после доставки — дерево кода (ещё не собрано, сервисы не запускались).

### Шаг 7. Проверка SHA и чистоты рабочего дерева на устройстве

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаг 6 завершён.
- **Команды (только read-only; `install -d` из редакции Stage 4G здесь запрещён):**
  ```sh
  [ ! -L /opt/miroli/device-setup-service ] && [ -d /opt/miroli/device-setup-service ] \
    || { echo "STOP: app tree is a symlink or missing (PF-6)"; exit 1; }
  [ ! -L /etc/miroli/.app-tree-created-by-deployment ] \
    && [ -f /etc/miroli/.app-tree-created-by-deployment ] \
    || { echo "STOP: deployment marker missing or symlink (PF-6)"; exit 1; }
  stat -c '%U:%G %a %F %n' /opt/miroli/device-setup-service /etc/miroli/.app-tree-created-by-deployment
  test "$(git -C /opt/miroli/device-setup-service rev-parse HEAD)" = "<EXPECTED_COMMIT_SHA>" \
    || { echo "STOP: deployed commit does not match EXPECTED_COMMIT_SHA"; exit 1; }
  echo "OK: deployed commit matches EXPECTED_COMMIT_SHA"
  test -z "$(git -C /opt/miroli/device-setup-service status --porcelain)" \
    || { echo "STOP: deployed working tree is not clean"; exit 1; }
  echo "OK: deployed working tree is clean"
  ```
  Содержимое маркера должно совпадать с записью deployment (`APP_TREE_CREATED_BY_DEPLOYMENT=true`
  и тот же `<EXPECTED_COMMIT_SHA>`); сверка — чтением маркера оператором (секретов в нём нет),
  расхождение = STOP ниже.
- **Ожидаемо:** `OK: deployed commit matches EXPECTED_COMMIT_SHA`,
  `OK: deployed working tree is clean`; выводов `STOP:` нет; дерево — обычный каталог,
  маркер — обычный файл `root:root 0600`.
- **PASS:** точное равенство SHA, чистое дерево и подтверждённое доказанное создание
  (маркер совпадает с записью deployment).
- **FAIL:** SHA не совпал; дерево грязное; `.git` отсутствует (git-вариант доставки без
  репозитория невалиден для этой проверки); маркер отсутствует, symlink, иного типа/режима
  или расходится с записью deployment.
- **STOP:** FAIL → сборка (шаг 8) запрещена: собирать можно только зафиксированный коммит
  в доказанно созданном этим deployment дереве. Отсутствие маркера при совпадающем SHA =
  происхождение дерева недоказано ⇒ STOP по PF-6, «лечить» созданием маркера задним числом
  запрещено.
- **Повтор:** безопасно многократно (полностью read-only).
- **Уже изменено:** ничего (шаг 7 ничего не создаёт и не меняет).

### Шаг 8. Установка production dependencies и сборка native dependencies

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаг 7 PASS; тулчейн из шага 2 (`python3`, `make`, `g++`), доступ
  node-gyp к заголовкам Node (сеть или кэш) — иначе STOP по D5, Windows-артефакты не копировать.
- **Команды:** блок B Stage 4G §6 шаг 3: `/usr/bin/node -v`, `npm ci` (**без**
  `--omit=dev`: нужен `node-gyp`; lifecycle `install` уже соберёт addon),
  `npm run build:native`, `/usr/bin/node --check` обоих entrypoints, загрузка
  `peer_credentials.node`, `chown -R root:root`, `chmod 0755` каталогов и `*.node`.
- **Ожидаемо:** `addon ok` на этом же Node; `peer_credentials.node` собран под
  Linux/arm64/Node 22; дерево принадлежит root, Web писать в него не может и не должен.
- **PASS:** все проверки блока кодом 0; в манифестах нет `better-sqlite3` (его
  появление = расхождение с коммитом после Stage 4I/D3, а не допустимая сборка).
- **FAIL:** node-gyp не получил заголовки (offline) → STOP, решать D5;
  `npm ci` упал → STOP, разбирать журнал на зафиксированном коммите.
- **STOP:** любой FAIL сборки → provisioning/юниты/старты запрещены.
- **Повтор:** `npm ci` повторяется безопасно (переустанавливает `node_modules`);
  `build:native --force` — штатная пересборка.
- **Уже изменено:** `node_modules/`, `build/Release/peer_credentials.node`, права дерева.

### Шаг 9. Подготовка env-файлов с корректными владельцами и правами

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаги 2–5 PASS (UID/GID читаются с устройства: `id -u miroli-web`,
  `id -g miroli-web`; пользователь/группа созданы либо подтверждены шагом 3);
  приложение установлено (шаг 8); по снимку шага 4 оба env-файла отсутствовали —
  либо отдельно выполнен контур PF-5 ниже.
- **Guard перед любым созданием (обязателен, MEDIUM/R-10; для каждого файла отдельно,
  проверка `-L` до `-e`, включая dangling symlink):**
  ```sh
  for f in /etc/miroli/helper.env /etc/miroli/web.env; do
    if [ -L "$f" ]; then echo "STOP: $f is a symlink"; exit 1; fi
    if [ -e "$f" ]; then echo "STOP: $f already exists"; exit 1; fi
  done
  ```
  Guard выполняется целиком в одном shell; любая STOP-ветка завершает блок кодом 1.
- **Создание отсутствующих файлов:** Stage 4G §6 шаг 4 только для файлов, прошедших
  guard выше: `umask 077`, `helper.env` содержит ровно
  `MIROLI_HELPER_ALLOWED_UIDS=<WEB_UID>` и `MIROLI_HELPER_ALLOWED_GIDS=<WEB_GID>`;
  `web.env` — ровно `MIROLI_HTTP_HOST=192.168.4.1`, `MIROLI_HTTP_PORT=80`;
  `chown root:root`, `chmod 0600`; затем канонический аудит Stage 4G §3.4 **часть 1**
  целиком (строгие наборы имён; значения не выводятся). `cat >` применяется **только**
  к отсутствующему обычному пути, прошедшему guard; по symlink или существующему
  файлу `cat >` не выполняется никогда.
- **Существующий файл — только через PF-5:** даже если имена переменных в нём
  допустимы по §3.4, значения намеренно не выводятся и доверие к файлу не предполагается.
  Нужны отдельное разрешение владельца и **до любой перезаписи** безопасное сохранение
  исходного состояния: копия обычным файлом в `/etc/miroli` (каталог `0700 root:root`)
  под именем, которого ещё не существует (коллизия имени бэкапа — STOP, новое имя
  выбирает владелец), с владельцем `root:root` и режимом не шире `0600`; равенство
  оригинала и копии подтверждается `sha256sum` (в запись пишутся только хэши, не
  содержимое), типы/режимы обоих — `stat`. Только после этого владелец разрешает замену
  содержимым шага 4 Stage 4G; замена выполняется созданием нового файла и переименованием
  поверх, а не записью по symlink. Откат такой замены — ручное восстановление из бэкапа (§5.2).
- **Ожидаемо:** оба файла `root:root 0600`, обычные файлы (не symlink); gates,
  `MIROLI_SETUP_AP_UUID`, `MIROLI_SETUP_AP_ANCHOR_PATH`, mock/dev и provisioning-only
  переменные **отсутствуют** (не выключены значением, а отсутствуют).
- **PASS:** guard не сработал (оба отсутствовали) либо PF-5 выполнен полностью с
  сохранённым бэкапом; аудит §3.4 часть 1 код 0 (`OK: env-file variable audit passed`).
- **FAIL:** guard STOP (существующий файл/symlink без PF-5); аудит ненулевой/`FAIL:`;
  лишний UID/GID; режим ≠ `0600`; тип не обычный файл.
- **STOP:** FAIL → шаг 10 запрещён до исправления и повторного аудита кодом 0.
  Существующий env-файл при отсутствии PF-5 не перезаписывать, не удалять и не «исправлять» молча.
- **Повтор:** создание отсутствующих файлов идемпотентно по содержимому только до
  первого старта и только через guard (после создания guard штатно даст STOP
  «уже существует» — это не FAIL плана, повторное создание не требуется); любое
  изменение после старта требует полного повторного аудита (§4.4 Stage 4G) и, если
  файл уже создан этим deployment, явного решения владельца (файлы, созданные
  этим шагом, помечаются в записи для отката §5).
- **Уже изменено:** два env-файла в `/etc/miroli` (созданы этим deployment; при
  PF-5 — также сохранённая копия заменённого оригинала).

### Шаг 10. Проверка Setup AP anchor и его соответствия provisioning

- **Где:** Raspberry Pi (root). Мутирующий шаг (provisioning может создать профиль NM и anchor).
- **Предусловия:** шаги 1–9 PASS; helper и Web **не запущены**; владелец выбрал канал
  из `<1|6|11>` (D6) с учётом эффективного regulatory domain шага 2; пары
  «профиль без anchor» / «anchor без профиля» нет (иначе provisioning упадёт fail-closed —
  это корректно, вручную не «лечить»).
- **Команды:** Stage 4G §6 шаг 5: `MIROLI_SETUP_AP_CHANNEL=<1|6|11> /usr/bin/node
  scripts/provision-setup-ap.js`; проверка `stat -c '%U:%G %a %s %n' /etc/miroli/setup-ap-uuid`,
  `nmcli -t -f NAME,UUID connection show id miroli-setup-ap`, полей
  `autoconnect|interface-name|mode|channel|ipv4.method|ipv4.addresses`,
  `iw dev wlan0 info; nmcli device status` (AP не активирована).
- **Ожидаемо:** профиль `miroli-setup-ap` (`autoconnect=no`, mode `ap`, band `bg`,
  выбранный канал, `ipv4.method=shared`, `192.168.4.1/24`, `ipv6=ignore`, `wlan0`),
  anchor `root:root 0600`, UUID anchor == UUID профиля; повторный запуск —
  `already-provisioned` без изменений. stdout JSON: `outcome/uuid/path/ssid/anchorPath`
  (PSK не печатается; PSK в этом шаге **не извлекать** — D7, способ получения владельцем
  фиксируется перед этапом смартфона, шаг 17).
- **PASS:** пара сверена; AP неактивна; радио не переключилось.
- **FAIL:** provisioning упал после создания профиля (`profileMayRemain=true` в ответе
  кода) → STOP и ручная инвентаризация, не повторять запуск вслепую; orphan с любой стороны.
- **STOP:** FAIL provisioning → шаги 11+ запрещены до разбора пары вручную владельцем.
- **Повтор:** повторный provisioning идемпотентен (`already-provisioned`); после
  частичного падения — только после инвентаризации.
- **Уже изменено:** профиль NM `miroli-setup-ap` (TO_DISK) и/или anchor. Чужие профили не тронуты.

### Шаг 11. Установка systemd units

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаги 1–10 PASS; код и юниты на устройстве не редактируются;
  поснимок юнитов шага 4 полон (`UNIT_*_EXISTED_BEFORE/TYPE/SHA256_BEFORE/IS_ENABLED_BEFORE`
  по каждому юниту). Установка выполняется **пофайлово отдельно**, без `enable` и без `start`.
- **Отсутствующий юнит (`UNIT_*_EXISTED_BEFORE=false`): атомарная create-only установка.**
  Обычный `install` в конечный путь как единственная защита запрещён: он перезапишет
  файл, появившийся после снимка шага 4. По каждому такому юниту **непосредственно перед
  установкой** повторяются проверки `[ ! -L "$f" ]` и `[ ! -e "$f" ]`, затем конечное имя
  создаётся hard link'ом из подготовленного в той же файловой системе временного файла —
  `ln -T` без `-f` завершается ошибкой `EEXIST`, если назначение уже существует (обычный
  файл, каталог или dangling symlink), что закрывает TOCTOU между проверкой и созданием.
  `-T` (treat destination as a normal file, GNU coreutils) обязателен: без него `ln`
  трактует назначение, являющееся каталогом или symlink'ом на каталог, как каталог
  назначения и создал бы файл **внутри** него вместо ошибки; с `-T` symlink на каталог —
  обычное существующее назначение и `ln -T` завершается ошибкой, ничего внутри
  целевого каталога не создаётся:
  ```sh
  # f — /etc/systemd/system/miroli-helper.service или miroli-setup-web.service (по одному за запуск блока);
  # src — соответствующий файл в /opt/miroli/device-setup-service/systemd/ того же коммита
  if [ -L "$f" ]; then echo "STOP: $f is a symlink (appeared after snapshot)"; exit 1; fi
  if [ -e "$f" ]; then echo "STOP: $f appeared after snapshot; do not overwrite/remove/chown/chmod it"; exit 1; fi
  tmp=$(mktemp /etc/systemd/system/.miroli-unit.XXXXXX) || { echo "STOP: cannot create temp file in unit directory"; exit 1; }
  install -o root -g root -m 0644 "$src" "$tmp" \
    || { echo "STOP: cannot prepare temp unit file; remove only $tmp manually, dest untouched"; exit 1; }
  [ "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$(sha256sum "$src" | cut -d' ' -f1)" ] \
    || { echo "STOP: temp unit hash mismatch"; exit 1; }
  ln -T "$tmp" "$f" || { echo "STOP: $f appeared concurrently (EEXIST) or ln -T failed; dest untouched"; rm -f "$tmp"; exit 1; }
  rm -f "$tmp"
  ```
  Появившийся после снимка путь (файл или symlink) этим блоком не перезаписывается, не
  удаляется, его владелец/права не меняются — STOP, разбор владельцем. Временный файл
  создаёт `mktemp` в **том же каталоге** (та же файловая система, hard link возможен);
  остаток `.miroli-unit.*` от прерванного запуска — не юнит: удаляет только владелец и
  только после подтверждения отсутствия конечного файла, автоматика чужие остатки не чистит.
  Отдельный сценарий: после повторных проверок, но до `ln -T`, появляется symlink на
  каталог — `ln -T` завершается ошибкой, файл внутри целевого каталога **не создаётся**,
  временный файл удаляется веткой ошибки (`rm -f "$tmp"`), deployment останавливается
  (STOP шага 11); symlink и содержимое целевого каталога не изменяются.
  **Только после** успешного `ln -T` и снятия временного файла выполняются проверки
  конечного файла: `[ ! -L "$f" ]`, обычный файл, владелец `root:root`, режим `0644`,
  SHA-256 равен исходному файлу репозитория (`stat -c '%U:%G %a %F %n' "$f"; sha256sum "$f" "$src"`).
  Любое несовпадение или `EEXIST` — STOP, повторная установка поверх существующего запрещена.
  Только после успешной проверки по каждому юниту отдельно записывается
  `UNIT_HELPER_CREATED_BY_DEPLOYMENT=true` / `UNIT_WEB_CREATED_BY_DEPLOYMENT=true`.
- **Существующий юнит (`UNIT_*_EXISTED_BEFORE=true`): автоматически НЕ перезаписывается.**
  Требуется отдельное решение владельца (PF-7) на замену именно этого юнита. До PF-7 —
  STOP по этому файлу (второй юнит при его отсутствии может устанавливаться отдельно,
  но шаг 11 как целиком PASS не получает).
  При выданном PF-7 **до любой перезаписи** сохраняется исходный unit так, чтобы его
  можно было восстановить при rollback: копия обычным файлом в
  `/etc/miroli/unit-backups/<unit>.before-deployment` (каталог создать при отсутствии
  `root:root 0700`; имя не должно существовать — коллизия = STOP, новое имя выбирает
  владелец), владелец `root:root`, режим не шире `0600`, равенство оригинала и копии
  подтверждено `sha256sum` (в запись — только хэши), `stat` обоих файлов; исходное
  `is-enabled` уже зафиксировано шагом 4. Только после этого — повторная проверка
  назначения (`[ ! -L "$f" ]`, обычный файл, SHA-256 равен `UNIT_*_SHA256_BEFORE`;
  изменился с шага 4 ⇒ STOP, PF-7 не покрывает изменившийся файл) и замена
  `install -o root -g root -m 0644` из зафиксированного коммита; после замены хэш
  установленного совпадает с репозиторным, по юниту записывается
  `UNIT_*_REPLACED_BY_DEPLOYMENT=true` (не `CREATED`). Symlink или прочий тип:
  бэкап содержимым не делается, `install` поверх него не выполняется — STOP по PF-7,
  судьба symlink — только ручное решение владельца вне автоматики шага.
- **Команды (после guard'ов выше, по каждому разрешённому файлу отдельно):** отсутствующие —
  только атомарный блок выше (`mktemp` в `/etc/systemd/system/` → содержимое из
  `/opt/miroli/device-setup-service/systemd/` → `ln -T` без `-f` → снятие temp → post-checks →
  флаг); заменяемые по PF-7 regular-файлы — `install -o root -g root -m 0644` как прежде
  (атомарный create-only к ним неприменим: файл существует намеренно). Затем
  `systemctl daemon-reload`, `systemd-analyze verify` обоих **установленных** юнитов.
  `enable`/`start` на этом шаге не выполняются.
- **Ожидаемо:** юниты видны systemd; verify чист; сервисы не запущены; состояние
  автозапуска не изменено этим шагом: созданные юниты — `disabled`, заменённые —
  `is-enabled` равен снимку шага 4 (автозапуск на этом шаге не включается и не
  выключается — см. шаг 12 и расхождение R-5).
- **PASS:** verify код 0; по каждому юниту ровно одна ветка подтверждена записями:
  отсутствовал→атомарно создан (`ln -T` успешен)+post-checks (тип/`root:root`/`0644`/хэш)
  пройдены+только затем `CREATED_BY_DEPLOYMENT=true`, либо
  существовал→PF-7+бэкап с совпадающим SHA-256+заменён+`REPLACED_BY_DEPLOYMENT=true`,
  либо существовал без PF-7 — тогда шаг 11 не PASS (STOP выше), а не «пропустить молча»;
  `is-enabled` совпадает с ожидаемым по ветке.
- **FAIL:** verify с ошибками; пути не совпадают с шагами 6–9; хэш установленного ≠
  репозиторному; post-checks конечного файла не пройдены (тип/symlink/владелец/группа/
  режим/хэш); бэкап отсутствует/не совпадает при замене; `is-enabled` изменился
  относительно снимка без PF-3; `ln -T` завершился `EEXIST`.
- **STOP:** FAIL verify, `EEXIST`, post-check FAIL или STOP по любому файлу → шаг 12
  запрещён до разбора; появившийся файл/symlink не перезаписывать, не удалять, его
  владельца и права не менять; повторная установка поверх существующего запрещена;
  замена без PF-7 запрещена, установка поверх symlink запрещена всегда.
- **Повтор:** пофайлово. Прерывание после установки одного юнита: если флаг записан,
  сверяются хэш и post-checks записанного юнита (совпали ⇒ повторно не устанавливать,
  только `daemon-reload`+`verify`), второй юнит доводится по своей ветке снимка шага 4.
  Прерывание **после успешного `ln -T`, но до post-checks/записи флага**: файл существует,
  флага нет ⇒ создание недоказано; повторный запуск по отсутствующей ветке обязан
  остановиться на повторной проверке (`-e`) — STOP, ручное подтверждение владельца
  (хэш равен репозиторному и т.п.) и только после него запись флага вручную; rollback
  такой юнит как созданный не удаляет (флага нет ⇒ §5.2). Правки юнитов на устройстве
  запрещены в любом случае.
- **Уже изменено:** только файлы юнитов по подтверждённым веткам выше (по отдельному
  флагу на каждый); сервисы не запущены, автозапуск этим шагом не менялся.

### Шаг 12. Проверка конфигурации units без включения автозапуска

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаг 11 PASS.
- **Команды:** `systemctl show` обоих юнитов (поля Stage 4G §6 шаг 6: `User,Group,Environment,EnvironmentFiles,Restart,RestartSec,StartLimit*,RestartPreventExitStatus` для Web);
  канонические аудиты Stage 4G §3.4 **часть 1 и часть 2** целиком (env-файлы и
  эффективное окружение; ошибки чтения/`systemctl show` — FAIL/exit 1).
- **Ожидаемо:** effective-имена helper — только `MIROLI_HELPER_SOCKET`, `MIROLI_NM_ADAPTER`
  (`dbus-next`); web — только `MIROLI_HELPER_SOCKET`; политики `Restart=on-failure`/
  `RestartSec=5s`/`StartLimitIntervalSec=60s`/`StartLimitBurst=5`, Web —
  `RestartPreventExitStatus=78`; автозапуск **этим deployment не включён**: у созданных
  юнитов `is-enabled` = `disabled`, у заменённых (PF-7) равен `UNIT_*_IS_ENABLED_BEFORE`
  из снимка шага 4 (предсуществующее `enabled` здесь не FAIL, а зафиксированный факт,
  покрытый PF-7; отсутствие такого факта фиксируется как расхождение).
- **PASS:** оба аудита код 0; `show` соответствует юнитам из репозитория; `is-enabled`
  по каждому юниту соответствует ветке шага 11/снимку шага 4.
- **FAIL:** любой `FAIL:` аудита; неожиданные `Environment`; `is-enabled` не совпадает
  со снимком шага 4 / веткой шага 11 (в т.ч. юнит оказался `enabled` без предсуществования
  и без PF-3).
- **STOP:** FAIL → `enable` и старты запрещены. **`enable` — отдельное разрешение**
  (PF-3, §7): в этом плане оно выполняется не здесь, а только после успешных
  проверок обоих сервисов (PASS шагов 13–16) как часть шага 18; решение R-5
  зафиксировано в Stage 4Q (§1.3, §7).
- **Повтор:** безопасно (read-only, кроме уже сделанной установки шага 11).
- **Уже изменено:** ничего нового (только чтение состояния юнитов).

### Шаг 13. Проверка gates и ожидаемого начального состояния

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаги 9–12 PASS.
- **Команды:** повторный аудит Stage 4G §3.4 (части 1+2, код 0 обязателен);
  `grep -c` по именам gates в env-файлах не выполняется — только канонический блок
  (значения не выводятся); `systemctl is-active miroli-helper.service miroli-setup-web.service`
  (оба неактивны); `ss -tlnp | grep ':80 '` пуст; `nmcli device status` (домашнее
  соединение на месте, AP неактивна); `cat /etc/miroli/setup-ap-uuid` сверяется с
  UUID профиля (шаг 10) — чтение anchor оператором допустимо, в отчёт значение не копировать.
- **Ожидаемо:** gates отсутствуют (`MIROLI_LISTENER_GATE`, `MIROLI_SETUP_MODE`,
  `MIROLI_RADIO_GATE`, `MIROLI_ENABLE_TRY_CONNECT` — ни в env, ни в effective);
  сервисы остановлены; `:80` свободен.
- **PASS:** аудиты код 0; gates закрыты отсутствием; начальное состояние совпадает с D1.
- **FAIL:** любая gate-переменная присутствует; сервис сам поднялся (значит, где-то
  включён автозапуск); AP активна до шага 17.
- **STOP:** FAIL → шаги 14–15 запрещены; причина разбирается до повторного шага 13.
- **Повтор:** безопасно многократно.
- **Уже изменено:** ничего.

### Шаг 14. Контролируемый запуск Helper и проверка его readiness

- **Где:** Raspberry Pi (root). **Требует отдельного разрешения PF-1** (§7) — первый старт сервиса на устройстве.
- **Предусловия:** шаги 1–13 PASS; перед стартом повторно: `systemctl is-active NetworkManager dbus.service` оба `active` (диагностика шага 2; helper дополнительно сам ограниченно ждёт NM — D9/Stage 4J), инвентаризация профилей NM без temp-профилей.
- **Команды:** Stage 4G §6 шаг 7: `systemctl start miroli-helper.service`,
  `systemctl is-active`, журнал инвокации, watcher-блок A-03/R1 целиком (Stage 4G
  шаг 7: непустой `InvocationID`, журнал текущей инвокации получен и непуст,
  `startup reconciliation complete`, последнее событие регистрации —
  `NetworkManager restart watcher registered`).
- **Ожидаемо:** `action=normal` (домашняя сеть) или `action=idle` (нет рабочего
  соединения) при `startup reconciliation complete`; watcher-подтверждение последним
  событием (ранний `could not watch…` допустим только при последующей успешной
  регистрации, Stage 4K-F/-R1). Сокет открылся; AP не активирована.
- **PASS:** reconciliation complete + watcher-блок код 0 + helper `active`.
- **FAIL:** `startup reconciliation failed closed`, `action=reconciliation-failed`,
  неожиданные `ap-active/ap-restored/promoted` на первом запуске, последнее событие
  watcher — отказ или отсутствует. Сокет при fail-closed всё равно открывается — это не PASS.
- **STOP:** FAIL → `systemctl stop miroli-helper.service`, разбор по журналу
  (коды `setup_ap_unavailable`/anchor, `wifi_device_not_found`, `setup_ap_ambiguous` и т.п.),
  исправление причины, повторный старт с шага 13. Ручной перезапуск — запасное действие;
  при (пере)появлении NM helper сам делает forced re-reconciliation (D10).
- **Повтор:** штатный `stop`/`start` безопасен; wire-операции пере-reconciliation нет.
- **Уже изменено:** запущен root-helper; reconciliation прочитала факты NM (при
  verified temp-профилях могла их удалить/промоутить — поэтому temp-профили запрещены предусловием).

### Шаг 15. Контролируемый запуск Web и проверка ожидаемого поведения

- **Где:** Raspberry Pi (root). **Требует PF-1** (тот же старт-контур, что шаг 14; отдельное подтверждение перед первым стартом Web фиксируется в записи deployment).
- **Предусловия:** шаги 13–14 PASS; helper жив; gates в `web.env` отсутствуют (D1).
- **Команды:** Stage 4G §6 шаг 10: `systemctl start miroli-setup-web.service`,
  `systemctl is-active` (ожидается `failed`/`inactive`, не `active`),
  `journalctl -u miroli-setup-web.service -n 20`, `ss -tlnp | grep ':80 '` (пусто),
  `systemctl is-active miroli-helper.service` (по-прежнему `active`).
- **Ожидаемо:** журнал `miroli-setup-web not started: listener_gate_closed`, exit **78**,
  `RestartPreventExitStatus=78` не перезапускает в loop; слушателя на `:80` нет.
- **PASS:** ровно такое завершение с кодом 78 и отсутствием bind (профиль D1).
- **FAIL:** Web остался `active` и слушает — где-то реально включены
  `LISTENER_GATE`+`SETUP_MODE` или код не тот: немедленно
  `systemctl stop miroli-setup-web.service`, аудит env/юнита; другой код ошибки вместо 78 — тоже FAIL.
- **STOP:** FAIL → шаг 16 запрещён до разбора; gates не открывать «для проверки».
- **Повтор:** старт при закрытых gates идемпотентно завершается 78; `reset-failed` — только для чистоты состояния юнита.
- **Уже изменено:** Web-процесс завершён fail-closed; helper продолжает работать.

### Шаг 16. Проверка журналов, startup reconciliation и регистрации NM watcher

- **Где:** Raspberry Pi (root).
- **Предусловия:** шаги 14–15 PASS.
- **Команды:** watcher-блок Stage 4G §6 шаг 7/шаг 12 целиком для **текущей** инвокации
  helper (повторно, код 0 обязателен); `journalctl -u miroli-helper.service` —
  reconciliation/warning/registered события; Stage 4G §6 шаги 8–9: `ss -xlp`, `stat`
  каталога/сокета (`root:miroli-helper 0750` / `0660`), позитивная SO_PEERCRED-проба
  (`runuser -u miroli-web`, только `get-status`) и негативная проба от root
  (обязана быть отклонена: uid 0 не в allowlist).
- **Ожидаемо:** журнал инвокации: `startup reconciliation complete`; последнее watcher-
  событие — `NetworkManager restart watcher registered` (Stage 4N-R1; отсутствие
  событий или последний отказ — FAIL, отсутствие warning доказательством не является);
  сокет слушает helper; позитивная проба возвращает статус, согласующийся с шагом 2;
  негативная закрыта без ответа.
- **PASS:** watcher-блок код 0 И пробы как ожидалось И helper `active`.
- **FAIL:** любое условие выше; статус противоречит шагу 2; негативная проба получила статус.
- **STOP:** FAIL → остановка helper, расследование; шаг 17–18 запрещены.
- **Повтор:** проверки read-only, повторяемы; пробы `get-status` радио не трогают.
- **Уже изменено:** ничего нового.

### Шаг 17. Отдельный этап последующего разрешённого тестирования Wi-Fi

- **Где:** Raspberry Pi + телефон владельца (сеть Setup AP). **Каждая подфаза — отдельное разрешение PF-2** (§7); автоматически из PASS шагов 14–16 не следует.
- **Предусловия:** шаги 1–16 PASS; чек-лист Stage 4G §6 шаг 12 подписан (доступ к
  shell по D8 определён — независимый канал предпочтителен, не обязателен; риск D8
  осознаётся; канал D6 выбран; PSK получен владельцем по D7 локально вне репозитория/журнала;
  понятно, что активация AP разорвёт текущее соединение на единственном `wlan0`).
- **Фазы (Stage 4G §7, по порядку, не объединять):**
  A. Ручная активация Setup AP оператором (`nmcli connection up id miroli-setup-ap`;
  wire-операции активации в helper/Web нет), затем `web.env`: `LISTENER_GATE=1` +
  `SETUP_MODE=1` (радио-гейт off), рестарт Web после helper; Web при отсутствующем
  адресе сам ждёт bind повторами — радио/NM-операций при этом не выполняет.
  B. Подключение смартфона к SSID по PSK (QR — вне репозитория).
  C. UI/статус/скан (учитывать: scan в AP-режиме берёт кэш NM `GetAccessPoints`).
  D. Реальная попытка подключения: только после отдельной фиксации — helper
  `MIROLI_ENABLE_TRY_CONNECT=1` **и** Web `MIROLI_RADIO_GATE=1` (последовательно,
  helper раньше), один `POST /api/v1/wifi/connect`.
  E. Проверка восстановления AP после намеренной неудачи; при `recovery_failed` —
  не retry вслепую, разбор по журналам.
- **PASS/FAIL:** по критериям Stage 4G §7 для каждой фазы; терминальный исход фазы D
  наблюдаем (connected либо fail-closed latch).
- **STOP:** любая неожиданная активность AP/профилей; `recovery_failed`;
  temp/permanent-профили вне ожидаемых; потеря управления — действия по §4.5.
- **Повтор:** фазы C — повторяема; D — не повторять при `recovery_failed` без разбора; E — отдельный тест.
- **Уже изменено:** к фазе D уже изменены env (gates), активирована AP, созданы/удалены
  temp-профили попыткой — откат здесь только ручной по §5, не автоматический.
- **Запрещено в шаге 17:** включать оба радио-гейта до фазы D; удалять чужие/неверифицированные профили «для чистоты».

### Шаг 18. Проверка итогового состояния и критериев завершения

- **Где:** Raspberry Pi (root) + сверка с записью deployment на рабочей станции.
- **Предусловия:** шаги 1–16 PASS (шаг 17 — только если разрешён и выполнен).
- **Команды:** повторные read-only проверки: `systemctl is-active/is-enabled` обоих юнитов;
  watcher-блок текущего InvocationID (код 0); аудит Stage 4G §3.4 части 1+2;
  `stat` `/etc/miroli` (`root:root 0700`), env (`0600`), anchor (`0600`);
  `nmcli` инвентаризация (чужие профили не тронуты; пара AP сверена); журнал без
  `failed closed`; сверка SHA установленного дерева с `<EXPECTED_COMMIT_SHA>`.
- **Ожидаемо (завершение первого deployment без шага 17):** helper `active` после
  чистой reconciliation с подтверждённым watcher; Web — штатно `failed`/exit 78 при
  закрытых gates (D1); HTTP/UI — **не** проверены и не обещаны (B1). Автозапуск:
  `enable` выполняется **только здесь и только по отдельному разрешению PF-3**
  после PASS шагов 13–16; reboot-проверка D10 (этап H Stage 4G §7) — следующий
  отдельный этап, не часть первого deployment.
- **PASS:** все проверки код 0; расхождений с записью deployment нет.
- **FAIL:** любое расхождение → deployment считается незавершённым; состояние
  фиксируется как есть, дальнейшие действия — только по §5/решению владельца.
- **STOP:** FAIL шага 18 запрещает `enable` и шаг 17.
- **Повтор:** проверки read-only; `enable` после PASS идемпотентен.
- **Уже изменено:** при выполнении PF-3 — симлинки автозапуска; сервисы при ближайшей
  загрузке поднимутся сами, Setup AP при этом не активируется (`autoconnect=false`).

---

## 4. Безопасность и восстановление

### 4.1 Права и границы доступа (инварианты, проверяемые шагами 5, 9, 10, 13, 18)

- `/etc/miroli`: `root:root`, ровно `0700`, не symlink. Существующий каталог иного
  владельца/режима — STOP, код provisioning его не чинит (`assertAnchorDirectory`).
  Оператор останавливается и проверяет: кто создал каталог, что внутри, совпадает ли
  со снимком шага 4.
- Env-файлы `/etc/miroli/helper.env`, `/etc/miroli/web.env`: `root:root 0600`, обычные
  файлы (не symlink). systemd читает `EnvironmentFile` от root до exec — Web файлы
  напрямую не читает. Существующий env-файл никогда не перезаписывается автоматически:
  STOP на шагах 4/9, замена — только PF-5 после безопасного сохранения оригинала (§3 шаг 9).
- Anchor `/etc/miroli/setup-ap-uuid`: `root:root 0600`, regular file, без symlink.
- Web не получает прямого доступа к секретам и D-Bus NM: только Unix-сокет helper,
  только `CAP_NET_BIND_SERVICE`, `ProtectSystem=strict` + `ReadOnlyPaths` дерева кода.
  Любое расширение allowlist UID/GID (шаг 9 шлёт ровно один UID и один GID — `miroli-web`)
  — изменение границы доверия; останавливаться и пересогласовывать.
- Helper — отдельный root-процесс (`User=root`, `Group=miroli-helper`): единственный
  процесс с D-Bus NM. GID helper ≠ 0 не ломает anchor после Stage 4G-R1
  (`expectedApUuidAnchorOwner`: root-reader ждёт ровно `0:0`) — проверяется шагами
  10/14/16 на реальном устройстве.

### 4.2 Gates и автозапуск

- Gates остаются закрытыми **отсутствием** переменных до отдельных разрешений:
  helper `MIROLI_ENABLE_TRY_CONNECT`, web `MIROLI_LISTENER_GATE`/`MIROLI_SETUP_MODE`/
  `MIROLI_RADIO_GATE`. Присутствие строки при любом значении — FAIL аудита §3.4.
- Автозапуск Helper/Web (после PF-3/`enable`) не должен и не может активировать
  Setup AP: профиль создаётся с `autoconnect=false`, reconciliation активируется
  только setup-триггером, а не boot/(пере)появлением NM. Если после reboot/старта AP
  активна без шага 17 — это FAIL/STOP, а не «побочный эффект»: остановить сервисы,
  проверить `autoconnect`, журнал reconciliation, не активировать/деактивировать AP автоматически.
- Web с закрытыми gates завершается 78 без restart-loop (`RestartPreventExitStatus=78`);
  «Web не active» при gates-off — ожидаемый PASS шага 15, а не поломка, которую нужно
  чинить открытием gates.

### 4.3 Запреты на NetworkManager-профили

- Неизвестные/существующие профили NM (домашняя сеть, netplan-профили `netplan-*`,
  чужие `miroli-*`) не удаляются, не перезаписываются и не переименовываются ни на
  одном шаге. Provisioning создаёт только свой `miroli-setup-ap`; reconciliation при
  первом старте может удалить только **verified temp** `miroli-setup-<uuid>` и
  промоутить активированный temp — поэтому неожиданные temp до шага 14 = STOP (шаг 2).
- При частичном provisioning-fail (`profileMayRemain=true`) оператор останавливается,
  инвентаризирует пару вручную; компенсация кода удаляет только свой verified-профиль
  и свой anchor. Половинчатый ручной откат (только профиль или только anchor) запрещён (§5).

### 4.4 Опасные действия: как останавливаться

| Действие/признак | Немедленная остановка оператора |
|---|---|
| `STOP:` guard-блока (шаг 5), FAIL аудита env (§3.4), FAIL verify (шаг 11) | Не продолжать; зафиксировать вывод; состояние не «чинить» `chmod`/правкой на устройстве |
| Существующий `miroli-web` с чужой primary group; создание группы/пользователя упало (шаг 3) | Не пересоздавать и не исправлять автоматически; STOP до решения владельца (PF-5) |
| Дерево `/opt/miroli/device-setup-service` уже существует (шаг 4/6) | Доставку не выполнять; STOP до выбора владельцем сценария обновления/сохранения (PF-6); дерево не удалять по «общему» rollback |
| Существующий env-файл или symlink вместо него (шаги 4/9) | `cat >` не выполнять; STOP. Замена — только PF-5 после сохранения копии (`root:root`, режим ≤`0600`, сверка `sha256sum`), значения не печатать |
| Provisioning упал, orphan профиля/anchor (шаг 10) | Не повторять provisioning; инвентаризация NM + anchor; решение владельца о ручном разборе пары |
| Helper fail-closed / watcher не подтверждён (шаги 14/16) | `systemctl stop` helper; разбор журнала остановленного юнита; gates не открывать |
| Web `active` при gates-off (шаг 15) | Немедленно `systemctl stop` Web; аудит env/effective; поиск источника gates |
| AP активировалась сама / чужие профили изменились | Остановить helper; зафиксировать `nmcli` факты; не удалять/не активировать вручную до решения владельца |
| `recovery_failed` (шаг 17 фаза E) | Не повторять connect; разбор по журналам NM/helper; восстановление — только ручное осознанное |

### 4.5 Потеря доступа (D8)

Независимый канал по D8 необязателен, и принятый риск потери удалённого доступа при
неудачном восстановлении AP зафиксирован владельцем. Тем не менее при наличии
Ethernet/консоли план требует предпочтителен именно он для шагов 14, 17. При потере
управления: не выполнять вслепую радио-/NM-операций; восстановление управления —
физический доступ к устройству (принятие риска D8, не авария процедуры).

---

## 5. Rollback

Принципы: обратный порядок шагов; без выхода за пределы уже сделанных изменений;
**никакой автоматический rollback не удаляет/не меняет существующие Wi-Fi-профили NM
без отдельного подтверждения владельца**; половинчатых откатов связанных пар
(профиль+anchor, env+юниты) не оставлять.

**Настоящий §5 — единственный актуальный источник rollback первого deployment.**
Редакции отката в Stage 4G (§6 шаги 3/4/6, глобальный откат) исторические и
безусловные (удаление дерева/env/юнитов целиком, `disable` без снимка) —
**буквально не выполняются**; при любом расхождении действует только этот §5.
Rollback каждого объекта разрешается лишь при доказанном создании/замене именно
текущим deployment (флаги шагов 3/6/9/11 + маркер дерева + бэкапы юнитов/env там,
где они предусмотрены); недоказанное происхождение = чужой объект = не трогать (PF).

### 5.1 Можно безопасно отменить автоматически (оператор по процедуре)

- Шаги 1–2, 4 (read-only): отмены нет.
- Шаг 3: созданные этим deployment группа/пользователь — `userdel miroli-web` /
  `groupdel miroli-helper` **только** при флагах «отсутствовали до deployment» и
  «созданы шагом 3»; предсуществовавшие объекты не удалять и не изменять (A-12).
- Шаг 5: созданные этим deployment пустые каталоги — `rmdir` (только если пусты и
  созданы этим шагом; существовавшие до deployment не трогать).
- Шаг 6–8: дерево `/opt/miroli/device-setup-service` целиком — **только если одновременно**:
  `APP_TREE_EXISTED_BEFORE=false`, в записи deployment `APP_TREE_CREATED_BY_DEPLOYMENT=true`,
  маркер `/etc/miroli/.app-tree-created-by-deployment` существует как обычный файл
  `root:root 0600` (не symlink) и его содержимое совпадает с записью deployment
  (тот же `<EXPECTED_COMMIT_SHA>`), дерево — обычный каталог (не symlink). Тогда (и только
  после остановки сервисов, если они запускались) дерево удаляется целиком вместе с
  маркером этим deployment. Любое несовпадение — включая прерывание между `mkdir` шага 6
  и записью маркера — откат дерево **не удаляет**: неоднозначный остаток разбирает владелец
  по PF-6 вручную (см. §5.2). Существовавшее до deployment дерево rollback не удаляет никогда.
- Шаг 9: env-файлы, созданные этим deployment при отсутствовавших оригиналах
  (сервисы ещё не стартовали). Если замена делалась по PF-5 — восстанавливается из
  сохранённой копии вручную по решению владельца, а не удаляется (§5.2).
- Шаг 11 (пофайлово, только по флагам шага 11/снимка шага 4):
  - Юнит отсутствовал до deployment и установлен этим deployment
    (`UNIT_*_CREATED_BY_DEPLOYMENT=true`, записан только после post-checks шага 11):
    `systemctl disable` **только если** `enable`
    по PF-3 был выполнен этим deployment для этого юнита (флаг в записи изменился), затем
    удаление файла юнита + `daemon-reload`. Если атомарное создание (`ln -T`) успело
    выполниться, а post-checks/флаг — нет (флага нет), юнит считается недоказанно
    созданным: rollback его не удаляет, разбор — вручную по §5.2 (аналогично дереву без маркера).
  - Юнит заменён по PF-7 (`UNIT_*_REPLACED_BY_DEPLOYMENT=true`): файл **не удаляется**;
    из подтверждённого бэкапа шага 11 (`/etc/miroli/unit-backups/<unit>.before-deployment`,
    SHA-256 равен `UNIT_*_SHA256_BEFORE`) устанавливается исходное содержимое,
    `daemon-reload`, затем состояние автозапуска приводится ровно к снимку:
    если `UNIT_*_IS_ENABLED_BEFORE=enabled` — `systemctl enable` (восстановление
    предсуществовавшего состояния по PF-7, не новый автозапуск); если было иное
    (`disabled`/`masked`/…) — `disable`/`mask` не выдумываются, а фиксируется расхождение
    и состояние приводится владельцем вручную; `disable` предвключённого юнита ради
    «отката» запрещён всегда.
  - Юнит существовал и не заменялся (нет PF-7): rollback его не трогает — ни файла,
    ни `is-enabled`.
  Прерывание шага 11 после одного юнита откатывается только по флагу этого юнита;
  второй (нетронутый) юнит в rollback не участвует.
- Шаги 14–16 (до шага 17): `systemctl stop` Web (если активен), `systemctl stop` helper;
  штатная остановка удаляет сокет, `/run/miroli` убирает systemd. Затем при полном
  отказе — обратный порядок по шагам 11→10→9→8→5: сначала юниты (пофайлово по флагам выше),
  затем env, затем пара
  профиль+anchor целиком, затем приложение (только при всех условиях шага 6–8 выше буквально),
  затем пользователи (только созданные шагом 3 и только по снимку «до» — A-12:
  предсуществовавших не удалять).

### 5.2 Требуют ручного восстановления / решения владельца

- Пара Setup AP (профиль + anchor): удаляется **только целиком** и только по
  сверенному UUID (`nmcli connection delete uuid <from-anchor>` + anchor тем же UUID),
  до любых активаций. После активаций/попыток подключения — §5.3.
- Пользователь `miroli-web`/группа `miroli-helper`: `userdel`/`groupdel` — только если
  снимок «до» показывает отсутствие и созданы шагом 3 этого deployment; иначе не трогать.
- Дерево приложения, существовавшее до deployment, дерево без маркера/флага или
  дерево из прерванного блока B0 (между `mkdir` и маркером), и env-файлы, заменённые по PF-5:
  не удаляются общим откатом. Для env — ручное восстановление из сохранённой копии
  (шаг 9/PF-5) по решению владельца; для дерева — только сценарий PF-6 (владелец вручную
  подтверждает происхождение пустого каталога либо оставляет дерево как есть).
- Юнит, заменённый по PF-7, чей бэкап отсутствует, повреждён или не совпадает по SHA-256
  со снимком шага 4: автоматическим откатом не восстанавливается и не удаляется —
  ручной разбор владельца; текущее содержимое юнита фиксируется как есть.
- Юнит, атомарно созданный (`ln -T` успешен), но без post-checks и флага
  `UNIT_*_CREATED_BY_DEPLOYMENT` (прерывание шага 11): не доказанно создан этим
  deployment — rollback его не удаляет и не отключает до ручного подтверждения
  владельца (тип/владелец/режим/SHA-256 против репозитория) и ручной записи флага.
- Любое состояние после FAIL шага 10/14 («profileMayRemain», fail-closed латч,
  verified temp удалён reconciliation): разбирается по фактам NM вручную, автоматика не «откатывает».
- Env-правки после старта (шаг 17): возврат gates в absent + полный аудит §3.4 + рестарты — ручная процедура с фиксацией.

### 5.3 Нельзя откатывать автоматически

- Существующие Wi-Fi-профили NM, включая домашнюю сеть и netplan-профили: никогда без
  отдельного подтверждения; план их не создаёт и не удаляет.
- Существовавшее до deployment дерево приложения (включая неоднозначный пустой каталог
  без маркера), предсуществовавшие пользователь/группа/env-файлы (кроме восстановления env
  из бэкапа по PF-5) и предсуществовавшие юниты (кроме восстановления заменённого по PF-7
  из его подтверждённого бэкапа): общим откатом не удаляются, не перезаписываются и не
  отключаются (`disable` предвключённого юнита запрещён).
- Результат фазы D шага 17 (temp/permanent-профили попытки, активированная AP):
  автоматический откат может нарушить рабочее состояние; только ручной разбор по журналам NM/helper.
- Изменения, внесённые самим NetworkManager (например, выбор соединения после reboot):
  план не отменяет; фиксируются фактом шага 18.
- Автоматический rollback в виде скрипта/рестарта «как было»: запрещён — systemd сам
  перезапустит только сервисы по политике юнитов; профили и env автоматика не трогает.

### 5.4 Что сохранить до начала развёртывания

Минимум в записи deployment **до шага 1**: `<EXPECTED_COMMIT_SHA>`; снимок «до»
шагов 2–4 (инвентаризация NM-профилей с UUID/типами, флаги существования
пользователя/группы, каталоги и их режимы, **состояние дерева приложения**
(существование/`APP_TREE_EXISTED_BEFORE`, владелец, `.git`, HEAD, чистота, отсутствие
маркера `/etc/miroli/.app-tree-created-by-deployment` до шага 6),
**состояние env-файлов** (отсутствует/существует, тип — обычный файл или symlink,
владелец/режим; значения не копируются, при разрешённой PF-5 замене — только
`sha256sum` оригинала и копии бэкапа), **состояние каждого юнита**
(`UNIT_*_EXISTED_BEFORE/TYPE`, владелец/группа/режим, `UNIT_*_SHA256_BEFORE` для regular
или цель symlink, `UNIT_*_IS_ENABLED_BEFORE` дословно с кодом возврата), факт занятности `:80`); способ доступа к shell (D8);
выбранный канал `<1|6|11>` и эффективный regulatory domain (D6); факт отсутствия
temp/permanent-профилей. PSK в запись не копируется (D7 — хранится вне репозитория и
журналов); UUID anchor в отчёты не выводится сверх служебной сверки на устройстве.

---

## 6. Итог аудита Stage 4O

### 6.1 Проверенные файлы

- `docs/deployment/stage4g-deployment-readiness.md` (§0–§9, §3.4, шаги §6–§7 целиком),
  `docs/deployment/stage4h-owner-decisions.md` (D1–D10 + дополнение Stage 4K/4K-R1/R2/
  4K-F/4K-F-R1/4N-R1).
- `systemd/miroli-helper.service`, `systemd/miroli-setup-web.service`, `systemd/README.md`.
- `package.json`, `scripts/build-native.js`, `scripts/provision-setup-ap.js` (через Stage 4G §3.3 и код provisioning).
- `helper/service/helper-entry.js`, `helper/provisioning/setup-ap-provisioning.js`,
  `helper/network/network-manager-dbus-adapter.js` (маркеры watcher Stage 4N-R1),
  `helper/network/setup-ap.js` (anchor-reader/B9 — через Stage 4G §4.1 и поиск по коду).
- `src/server/production-main.js` (дефолты и gates), `test/unit/systemd-units.test.js`,
  `test/unit/setup-ap.test.js`, `test/unit/production-main.test.js`,
  `test/unit/network-manager-dbus-adapter.test.js` (наличие 4K-F/4K-F-R1/4N-R1 проверок).
- Git: `HEAD`, ветка, чистота дерева, история коммитов 4K/4K-R1/R2/4K-F/4K-F-R1/4N-R1 (`b7bdc54`, `c7c748a`, `b1f330a`, `19a096b`, `8de00c0`, `ad8bc96`) и сопутствующих `5b7e025` (D3), `ef03f1b`/`f9a7881` (Stage 4G/§3.4).

### 6.2 Неподтверждённые предположения

- Состояние конкретного Raspberry Pi (ОС, Node в `/usr/bin/node`, NM, `wlan0`,
  regulatory, профили, порты) — не проверялось (SSH запрещён) и не предполагается;
  каждый факт подтверждается шагами 1–4 на устройстве.
- Соответствие коммита `ad8bc96` ярлыку «Stage 4N-R1» установлено по содержанию кода,
  тестам и правкам документации в том же коммите, а не по subject коммита (R-1).
  `<EXPECTED_COMMIT_SHA>` для deployment владелец фиксирует отдельно.
- Эффективный regulatory domain и доступность канала на физическом PHY — только шаг 2/D6 на устройстве.
- Доступность сети/кэша для node-gyp и тулчейн на Pi — только шаги 2/8/D5; offline-сценарий планом не решён.
- Снимок Stage 1 (Debian 13 arm64, Node `v22.24.0`, NM `1.52.1`) — исторический, перепроверяется шагом 2.

### 6.3 Известные риски

- B1/D1: UI на первом запуске недоступен по дизайну (gates-off, exit 78); ошибка
  интерпретации как «Web сломан» ведёт к запрещённому включению gates.
- Env-override `MIROLI_SETUP_AP_UUID` в коде сохраняется (D2): любой с правом править
  `helper.env` может вернуть обход anchor; защита — только аудит §3.4 и права `0600`.
- Предсуществующие состояния на устройстве (дерево приложения, env-файлы, пользователь
  с чужой primary group): план свежего deployment на них не применяется автоматически —
  митигация шагами 3, 4, 6, 9 (STOP + PF-5/PF-6) и откатом только созданного этим
  deployment; пропуск этих проверок ведёт к перезаписи/удалению чужой конфигурации.
- Reconciliation первого старта удаляет verified temp-профили: неожиданный temp до
  шага 14 — риск потери чужого (на вид) профиля; митигация — инвентаризация шагов 2/14.
- Wire-операции пере-reconciliation и активации AP нет: восстановление после
  fail-closed — только (пере)появление NM (D10-автоматика) или ручной перезапуск helper.
- Исчерпание ограниченных retry/watcher-регистрации: fail-closed с диагностикой; deployment PASS запрещён (шаги 14/16).
- Сканирование в AP-режиме — кэш NM: устаревший список сетей на телефоне не равен поломке helper.
- Потеря удалённого доступа без независимого канала — принятый риск D8; при неудачном
  восстановлении AP может потребоваться физический доступ.
- Энтропия SSID-суффикса provisioning — 4 hex символа: приемлемо для одного тестового
  Pi решением владельца; для серийного применения нужно отдельное решение.

### 6.4 Действия, требующие отдельного разрешения

| ID | Действие | Когда |
|---|---|---|
| PF-1 | Первый контролируемый старт helper (шаг 14) и первый старт Web (шаг 15) на устройстве | После PASS шагов 1–13, запись в deployment |
| PF-2 | Любая радиооперация: ручная активация Setup AP и gates (фаза A), подключение смартфона (B), реальный `try-connect` с `MIROLI_ENABLE_TRY_CONNECT=1` + `MIROLI_RADIO_GATE=1` (D) | Шаг 17, каждая фаза по Stage 4G §7 |
| PF-3 | `systemctl enable miroli-helper.service` и `systemctl enable miroli-setup-web.service` (автозапуск) — только после успешных проверок обоих сервисов (PASS шагов 13–16, решение R-5, Stage 4Q); последующий reboot-тест (этап H) — отдельное разрешение | Шаг 18 после PASS; reboot — отдельный шаг, требующий отдельного подтверждения |
| PF-4 | Любое удаление/изменение существующих NM-профилей вне пары `miroli-setup-ap`+anchor, созданной шагом 10; откат пары после активаций | §5.2–5.3, только вручную |
| PF-5 | Исправление уже существующего некорректного `/etc/miroli`, замена существующего env-файла/symlink (только после безопасного сохранения оригинала по шагу 9), orphan-разбор provisioning, выбор канала при расхождении regulatory, существующий `miroli-web` с чужой primary group | Шаги 2–5, 9, 10 — STOP до решения владельца |
| PF-6 | Сценарий для уже существующего дерева `/opt/miroli/device-setup-service` (включая дерево без маркера и неоднозначный пустой каталог после прерывания между `mkdir` и маркером): обновление существующей установки либо её сохранение; настоящий план (свежий deployment) к такому дереву не применяется | Шаги 4, 6, 7, откат §5 — STOP до выбора владельцем |
| PF-7 | Замена предсуществующего systemd-юнита (regular или symlink): разрешение на конкретный файл после подтверждённого бэкапа содержимого и снимка `is-enabled` (шаг 11); для symlink — отдельное ручное решение о его судьбе, установка поверх symlink не разрешает ни PF-7 | Шаг 4 (снимок), шаг 11 — STOP до решения владельца по каждому юниту отдельно |

Разрешение на шаги 1–13 (установка без стартов) и PF-1/PF-2/PF-3 не взаимозаменяемы.

### 6.5 Итоговый статус

**READY FOR OWNER REVIEW** — план готов к ревью владельца. Документ не разрешает
deployment: решение R-5 зафиксировано (Stage 4Q, §7), но до выполнения всех
пунктов Final Authorization Checklist (§7), включая отдельное разрешение
владельца и фиксацию `<EXPECTED_COMMIT_SHA>`, шаги 1–18 не выполняются, на
Raspberry Pi ничего не устанавливается и не запускается.

*Stage 4P-R1:* HIGH-1/HIGH-2 аудита Stage 4P исправлены в шагах 4, 6, 7, 11 и §5
(R-11/R-12); §5 объявлен единственным действующим источником rollback. Проверка
сценариев — `stage4p-r1-rollback-safety-corrections.md`. Статус выше от этого не
меняется: требуется отдельное ревью владельца, выполнение плана не разрешено.

---

## 7. Final Authorization Checklist (Stage 4Q)

> **Наличие готового плана, успешный CI и PASS документации не являются
> разрешением на выполнение deployment.** Развёртывание начинается только
> после того, как каждый пункт ниже отмечен владельцем в записи deployment;
> неотмеченный пункт = deployment не начат.

- [ ] **Подтверждённый SHA:** `5468ddde0d5259fee6478a21428356780af5a160`
  зафиксирован как `<EXPECTED_COMMIT_SHA>`. SHA автоматически не
  подменяется: если HEAD `main` на момент deployment отличается — STOP и
  отдельное решение владельца.
- [ ] **Подтверждение R-5:** `systemctl enable miroli-helper.service` и
  `systemctl enable miroli-setup-web.service` выполняются только после
  успешных проверок обоих сервисов; перезагрузка Raspberry Pi — отдельный
  шаг, требующий отдельного подтверждения.
- [ ] **Проверка готовности локального checkout:** ветка `main`, HEAD равен
  подтверждённому SHA, рабочее дерево чистое (`git status --porcelain`
  пуст); расхождение — STOP, не «исправлять» подменой SHA.
- [ ] **Подтверждение доступности Raspberry Pi по Ethernet:** целевой Pi и
  способ доступа по Ethernet зафиксированы в записи deployment.
- [ ] **Отдельное разрешение на SSH и deployment** получено (не выводится из
  готовности плана).
- [ ] **Отдельное разрешение на запуск сервисов** (PF-1, шаги 14–15) получено.
- [ ] **Отдельное разрешение на `systemctl enable`** (PF-3, шаг 18) получено.
- [ ] **Отдельное разрешение на reboot** получено (reboot не покрывается
  разрешением на `enable`).
- [ ] **Отдельное разрешение на радиооперации** (PF-2, шаг 17), если они
  потребуются, получено.

Подготовлено в Stage 4Q; Raspberry Pi, SSH и deployment этим этапом не
затрагивались, commit/push не выполнялись.
