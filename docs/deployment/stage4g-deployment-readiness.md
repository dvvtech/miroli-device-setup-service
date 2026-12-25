# Stage 4G: Deployment Readiness Plan — первый deployment на Raspberry Pi 3 Model B

> **ВНИМАНИЕ: этот документ отражает состояние до Stage 4K, и его выводы о systemd
> больше не актуальны.** Снимок в отчёте — HEAD `908bace` (этап Stage 4G/4G-R1).
> Stage 4K (`b7bdc54c90e1c85f546c415f4cf834adc836b6c9`), Stage 4K-R1
> (`c7c748a1842044c00eee026e913e9b62fbec3d6f`) и Stage 4K-R2
> (`b1f330a1f1782a433a63a3bd99ad9b7f30f23084`) уже реализовали автозапуск и
> автоматическое восстановление, поэтому описанные ниже утверждения вида
> «`Restart=no`», «секции `[Install]` нет», «`systemctl enable` невозможен/не
> выполняется», «Helper не ждёт NetworkManager» и производные от них шаги плана
> (в частности шаги 6 и 10, этапы G/H раздела 7 и блокер B8) **не соответствуют
> текущим unit-файлам и не должны использоваться как инструкция по развёртыванию
> без отдельной актуализации плана**.
>
> Актуальное поведение по состоянию на Stage 4K-R2: в обоих юнитах —
> `[Install] WantedBy=multi-user.target`, `Restart=on-failure`,
> `RestartSec=5s`, `StartLimitIntervalSec=60s`, `StartLimitBurst=5`; Helper
> дополнительно имеет `After=`/`Wants=NetworkManager.service` при сохранении
> `Requires=dbus.service`; Web при закрытых gates завершается с кодом 78
> (`listener_gate_closed`), который удерживает от restart-loop
> `RestartPreventExitStatus=78`.
>
> Актуальные решения и состояние реализации после Stage 4K — раздел
> «Дополнение Stage 4K» в [stage4h-owner-decisions.md](stage4h-owner-decisions.md),
> а также [systemd/README.md](../../systemd/README.md),
> [systemd/miroli-helper.service](../../systemd/miroli-helper.service) и
> [systemd/miroli-setup-web.service](../../systemd/miroli-setup-web.service).
> Текст ниже сохранён без изменений как историческая запись состояния и хода
> принятия решений до Stage 4K.

Статус: подготовительный план. В рамках Stage 4G ничего не развёрнуто, на Raspberry Pi
не подключались, код, systemd units, env- и NM-конфигурация не менялись.
Все команды ниже — только описание будущих действий, не выполненные команды.

Проверенный снимок репозитория: ветка `main`, HEAD `908bace`
(рабочее дерево перед Stage 4G чистое). Linux CI Stage 4F/4F-R1, согласно заданию, закрыт;
в этом отчёте он не перепроверялся на устройстве.

**Stage 4G-R1 (добавлено после детального ревью): блокер B9 подтверждён по коду и минимально
исправлен** — см. раздел 0.1. Исправление только в логике проверки владельца anchor
(`helper/network/setup-ap.js`) + регрессионный unit-тест; `Group=miroli-helper` в юните не тронут.
На Raspberry Pi по-прежнему ничего не менялось и не выполнялось.

---

## 0. Вывод

**Безусловная готовность к первому запуску: НЕТ — до решений владельца D1–D10 (раздел 8).**

Сам по себе deployment выполним: архитектура «root-helper + непривилегированный Web +
Unix socket/SO_PEERCRED + D-Bus к NetworkManager» согласована между кодом и units.
Но есть два фактических противоречия между заданием на первый запуск и кодом, и ряд
решений, которые нельзя принимать молча:

| # | Блокер / риск | Суть | Минимальное решение |
|---|---|---|---|
| B1 | Шаг «HTTP bind и UI» первого запуска не может пройти PASS | При рекомендуемых gates-off Web завершает старт с `listener_gate_closed`, а bind на `192.168.4.1:80` невозможен, пока Setup AP не активирована (адреса нет на интерфейсе) | D1: первый запуск = fail-closed проверка Web (процесс честно падает), UI-проверка переносится в этап ручной активации AP |
| B2 | `MIROLI_SETUP_AP_UUID` обходит anchor | Любое непустое значение env полностью заменяет чтение anchor-файла, без валидации формата/прав | D2: для первого запуска переменная **обязана отсутствовать**; проверка — раздел 4.1 |
| B3 | Неиспользуемая native-зависимость `better-sqlite3` всё ещё в `package.json`/`package-lock.json` | Production-entrypoints ledger не импортируют, но `npm ci` всё равно будет собирать/скачивать этот native-модуль на Pi 3 — лишнее время и точка отказа | D3: либо отдельный кодовый этап удаления зависимости, либо осознанно принять сборку на устройстве сейчас |
| B4 | Противоречие прав на `/etc/miroli` | Provisioning кода требует каталог `root:root 0700` и отказывается его чинить; `systemd/README.md` описывает env-файлы `0640 root:miroli-helper`. В каталоге `0700` групповое чтение физически невозможно | D4: функционально верен вариант `0700 root:root` + env `0600 root:root` (systemd читает EnvironmentFile от root до exec) |
| B5 | Helper не ждёт NetworkManager при старте | Unit зависит только от `dbus.service`; если NM ещё не поднялся, reconciliation падает fail-closed, сокет всё равно открывается, а `startupBlocked` снимается только явным повторным вызовом внутри процесса — wire-операции для этого нет, лечится только ручным перезапуском helper | D9: строгий пред-старт чек «NM активен» + процедура ручного рестарта; `After=NetworkManager.service` — будущий отдельный этап |
| B6 | Канал AP, страна, PSK не определены | Provisioning требует канал 1/6/11 от оператора; сгенерированный PSK нигде не печатается и его владелец должен получить безопасно. Про regulatory страны см. уточнение в D6: снимок Stage 1 (global DE, `phy#0=99`) сам по себе не доказывает эффективный домен на момент deployment | D6, D7 |
| B7 | Сборка native addon на устройстве | `peer_credentials.node` собирается node-gyp под конкретную связку Linux/arm64/Node 22; Windows-артефакт этапа разработки не переносится. На Pi нужны python3/make/g++ и доступ node-gyp к заголовкам Node (сеть или кэш) | D5 |
| B8 | Нет автозапуска и нет Restart — осознанно | После reboot сервисы не поднимутся; после падения — останутся мёртвыми до ручного старта. Это заданное поведение Stage 1/4, но владелец должен подтвердить, что на первом запуске это приемлемо | D10 |

### 0.1 B9 (Stage 4G-R1): несовпадение GID helper и provisioning anchor — ПОДТВЕРЖДЁН И ИСПРАВЛЕН

Проверка по фактическому коду:

- `systemd/miroli-helper.service`: `User=root` + `Group=miroli-helper`. По семантике systemd
  (`systemd.exec`, `Group=`) основной GID процесса выставляется в GID указанной группы
  независимо от uid; `User=root` сам по себе GID 0 не даёт (он был бы primary-группой root
  только при отсутствии `Group=`). Итог: helper-процесс имеет `uid=0`, `gid=<miroli-helper> ≠ 0`.
- Provisioning пишет anchor как `root:root 0600` (`writeApUuidAnchor(... {uid=0, gid=0})` по умолчанию).
- Старая формула в `readApUuidAnchor()` вычисляла ожидаемые uid и gid **независимо**:
  `expectedGid = getgid()===0 ? 0 : getgid()`. Для systemd-helper это давало
  `expectedGid = <miroli-helper>`, а `stat.gid` корректного anchor равен `0` → ложный отказ
  `anchor_permissions`. Локальная симуляция этой пары значений на рабочей станции подтверждает:
  старая формула — mismatch, исправленная — match. Следствие на устройстве было бы: startup
  reconciliation падает fail-closed (`setup_ap_unavailable`/`anchor_permissions` →
  `startupBlocked`, сокет открывается, но connect заблокирован навсегда до рестарта), при полном
  соответствии anchor provisioning'у.

Минимальное исправление (внесено в Stage 4G-R1, только `helper/network/setup-ap.js`):

- Добавлена `expectedApUuidAnchorOwner({uid, gid})`: reader с `uid===0` ожидает ровно `0:0`;
  непривилегированный reader (dev/CI) по-прежнему ожидает ровно свой uid/gid. `readApUuidAnchor`
  теперь использует её вместо двух независимых тернаров.
- `Group=miroli-helper` в юните **не изменён**: тот же GID нужен владельцу `/run/miroli`
  и сокета (`0660`, проверка каталога сокета по `getgid()` helper-процесса) и primary-группе Web.
- Регрессионный тест в `test/unit/setup-ap.test.js`: `(0,0)→0:0`, `(0,<group>)→0:0`,
  `(1000,1000)→1000:1000`, `(1000,0)→1000:0`. Существующие POSIX-тесты anchor (valid file,
  foreign group, mode) не ослаблены; на Windows они по-прежнему skip, на Linux CI — как раньше.
- Остаточная проверка, которую нельзя закрыть без Linux/root: позитивный сценарий
  «настоящий root-процесс с чужим primary GID читает настоящий `root:root 0600` файл» в CI от
  непривилегированного пользователя невоспроизводим (файлу с владельцем 0 нужен root для chown).
  Поэтому в шагах 7–8 плана PASS по-прежнему требует журнал reconciliation и `stat` anchor на самом
  устройстве — это теперь проверка исправления B9 в реальной среде, а не только логики.

Ниже — факты, таблицы и точная последовательность. Ничего из неоднозначностей
самостоятельно не «исправлено»: там, где код и документация расходятся, зафиксировано
расхождение и предложен минимальный вариант (раздел 8).

---

## 1. Текущие факты из репозитория

### 1.1 Компоненты и entrypoints

| Компонент | Процесс / запуск | Файл |
|---|---|---|
| Privileged helper | `User=root`, `Group=miroli-helper`, `/usr/bin/node helper/service/helper-entry.js` | `helper/service/helper-entry.js` |
| Web/API (production) | `User=miroli-web`, `/usr/bin/node src/server/production-main.js` | `src/server/production-main.js` |
| Unix socket production-сервер helper | native addon `accept4` + `getsockopt(SO_PEERCRED)` до чтения фрейма | `helper/service/unix-socket-server.js`, `native/peer_credentials.cc` |
| NetworkManager доступ | только helper, системная D-Bus шина (`dbus-next.systemBus()`), имя `org.freedesktop.NetworkManager` | `helper/network/nm-dbus-client.js` |
| Web → helper | Unix socket, адаптер `unix-socket` всегда в production-main; Web никогда не говорит с NM напрямую и никогда не использует mock | `src/server/production-main.js:74`, `src/network/create-network-manager-adapter.js` |
| Provisioning Setup AP | одноразовый root-скрипт оператора, не runtime-helper и не systemd unit | `scripts/provision-setup-ap.js`, `helper/provisioning/setup-ap-provisioning.js` |
| Startup reconciliation | внутри helper-entry: `await adapter.reconcileStartupOnce()` **до** `listen()` сокета | `helper-entry.js:47-53` |

Ключевые инварианты кода, влияющие на deployment:

- Helper открывает сокет даже при провале reconciliation (`reconcileStartupOnce` не бросает);
  провал латчится как `startupBlocked` → `try-connect` отвечает `connect_busy`.
  Признак PASS старта — строка журнала, а не сам факт сокета (см. шаг 7–8).
- Reconciliation при первом старте может **удалить verified temp-профили**
  (`miroli-setup-<uuid>`) и пытается промоутить активированный temp; при выключенном
  `MIROLI_ENABLE_TRY_CONNECT` промоутер отсутствует → такой temp даёт провал reconciliation.
  Поэтому перед первым стартом обязательна инвентаризация профилей NM (шаг 1/5).
- Если reconciliation проходит «normal» (рабочий домашний STA), AP не трогается:
  без setup-триггера отсутствие сети никогда не активирует AP (`reconcileStartup`, `setup-ap.js`).
- Web production-main fail-closed: при закрытых gates `startListener()` бросает
  `ListenerGateError(listener_gate_closed)`, процесс логирует
  `miroli-setup-web not started: ...` и завершается с кодом 1. Это не авария, а штатный результат (B1).
- D-Bus клиент кэширует прокси; `watchNmRestarts` существует, но production-entry не использует:
  рестарт NM на жизни helper может оставить протухшие прокси — лечение ручным рестартом helper (B5).
- Операции helper по проводу: `get-identity`, `get-status`, `scan-wifi`, `ensure-setup-profile`,
  `try-connect`. Для D-Bus адаптера `ensure-setup-profile`/`begin-connect`/`rollback`-семантика
  закрыта (`radio_mutations_disabled`), `try-connect` доступен только при
  `MIROLI_ENABLE_TRY_CONNECT=1`. **Операции «активировать Setup AP» по проводу нет вообще** —
  ручная активация на следующем этапе делается оператором через `nmcli` (раздел 7).

### 1.2 Расхождения документации и кода (не исправлять в Stage 4G)

- `README.md` в части статуса всё ещё описывает более ранний этап («реальные операции
  запрещены; helper не подключён к NetworkManager»). Фактическое поведение — по коду и units выше.
- `systemd/*.service` содержат комментарии «Stage 1», хотя поведение соответствует текущему заданию.
- `systemd/README.md` описывает `/etc/miroli/*.env` как `0640 root:miroli-helper` —
  противоречит жёсткому требованию кода `0700 root:root` к каталогу anchor (B4, D4).
- `README.md` упоминает `MIROLI_ALLOW_MOCK_ROLLBACK=1`; в текущем production-коде эта переменная
  не читается (поиск по репозиторию — только README). В env-файлы первого запуска не включать.

---

## 2. Prerequisites (проверено по коду, не по состоянию Pi)

> Состояние конкретного Raspberry Pi в Stage 4G не проверялось и не предполагается.
> Этап 1 будущего deployment обязан заново подтвердить каждый пункт командами шага 1.

### 2.1 Системные пользователи и группы

| Объект | Зачем | Код/юнит требует |
|---|---|---|
| Группа `miroli-helper` (system) | primary group пользователя `miroli-web`; `Group=` у root-helper; владелец `/run/miroli` и сокета; GID из allowlist | Обязательна до установки units |
| Пользователь `miroli-web` (system, без логина) | процесс Web; его UID — единственный в `MIROLI_HELPER_ALLOWED_UIDS`, его primary GID (= egid) — единственный в `MIROLI_HELPER_ALLOWED_GIDS` | primary group именно `miroli-helper`, не своя группа; shell — nologin; домашний каталог не нужен (код ничего в home не пишет) |
| Пользователь helper | **не создаётся**: helper работает от `root` с `Group=miroli-helper` | — |
| Числовые UID/GID | вписываются числами в `helper.env` | Читаются с устройства (`id -u miroli-web`, `id -g miroli-web`), не выдумываются на рабочей станции |

SO_PEERCRED проверяет именно эффективные uid/gid пира; supplementary-группы в allowlist-проверке
не участвуют — важна primary-группа Web.

### 2.2 Каталоги и права

| Путь | Владелец : группа | Режим | Кто создаёт / проверяет | Почему именно так |
|---|---|---|---|---|
| `/opt/miroli/device-setup-service` (дерево приложения) | `root:root` | каталоги `0755`, файлы `0644`; `build/Release/*.node` — `0755` | Операция установки (шаг 3); Web-юнит имеет `ProtectSystem=strict` + `ReadOnlyPaths=/opt/...` | Web читает код и статику из дерева (относительно `import.meta.url`), helper-root грузит addon. Планировщик/пользователь `miroli-web` писать сюда не должен и не сможет под unit |
| `/etc/miroli` | `root:root` | ровно **`0700`**, не symlink | Создание оператором до provisioning, либо сам provisioning при отсутствии | Жёсткое требование provisioning: существующий каталог иного владельца/режима — отказ без авторемонта (`assertAnchorDirectory`). Если каталог уже есть с другим режимом — СТОП, не `chmod` вслепую (D4) |
| `/etc/miroli/helper.env` | `root:root` | **`0600`** (рекомендация вместо README `0640`) | Оператор, шаг 4 | Читается systemd (root) как EnvironmentFile. Секретов по дизайну нет, но файл влияет на allowlist/gates — доступ только root |
| `/etc/miroli/web.env` | `root:root` | **`0600`** | Оператор, шаг 4 | Аналогично; в каталоге `0700` групповое чтение всё равно невозможно (B4/D4) |
| `/etc/miroli/setup-ap-uuid` | `root:root` | ровно **`0600`**, обычный файл (не symlink), размер ≤ 37 байт, содержимое `<uuid>\n` | Только provisioning-скрипт (шаг 5) | Reader helper открывает с `O_NOFOLLOW` и проверяет ожидаемого владельца по `expectedApUuidAnchorOwner()`: для root-helper ровно `0:0` независимо от его primary GID `miroli-helper` (B9, раздел 0.1), для непривилегированного reader — его собственный uid/gid; также проверяются режим и каноничность UUID |
| `/run/miroli/` | `root:miroli-helper` | ровно **`0750`**, реальный каталог, `realpath` без symlink | systemd `RuntimeDirectory=miroli` + `RuntimeDirectoryMode=0750` в helper-юните | Код сокета требует: владелец uid `0` или текущий uid, gid = egid helper, режим ровно `0750`. Каталог удаляется по остановке юнита (по умолчанию) |
| `/run/miroli/helper.sock` | `root:miroli-helper` | ровно **`0660`**, socket | Создаёт native listener helper | Код проверяет тип/uid/gid после bind и ставит `0660`; Web (egid `miroli-helper`) может connect |
| `/etc/NetworkManager/system-connections/*.nmconnection` | `root:root` | `0600` (пишет сам NM) | NetworkManager по D-Bus `AddConnection2` с `TO_DISK` | Вручную не создавать и не править в этом deployment |

Отдельных state-каталогов, журналов приложения на диске и writable-путей Web не требуется:
сессии/токены — в памяти, диагностика — stdout/stderr в journal. SQLite/ledger в deployment
не добавляются (но см. B3 про остаточную зависимость в `package.json`).

### 2.3 Runtime и native dependencies

- Node.js: **`>=22 <23`** (`engines` в `package.json`), плюс `scripts/build-native.js` жёстко
  требует major 22. Units зовут абсолютный `/usr/bin/node` — установка Node в другое место
  (nvm и т.п.) юниты не увидят. Предусловие шага 1: `command -v node` = `/usr/bin/node`, версия `v22.x`.
  Stage 1 документации фиксировал на Pi системный `v22.24.0` — перепроверить, не предполагать.
- Native addon `peer_credentials.node`: собирается из `native/peer_credentials.cc` (C++17,
  `-Wall -Wextra -Werror`) через node-gyp; путь загрузки —
  `<app>/build/Release/peer_credentials.node` относительно `helper/service/`, независимо от cwd.
- Строительный тулчейн на Pi: `python3`, `make`, `g++` (и заголовки Node для node-gyp —
  скачивание с nodejs.org либо кэш; на offline-устройстве это отдельное решение, D5).
  `npm ci` ставить **без** `--omit=dev`: иначе не будет `node-gyp` (devDependency) и
  `scripts/build-native.js` упадёт. Root-пакет имеет lifecycle `install` → `node scripts/build-native.js`,
  поэтому `npm ci` уже соберёт addon; явный повторный `npm run build:native` — шаг проверки.
- Runtime-зависимости production-путей: `dbus-next` (чистый JS, системная шина) и native addon выше.
  `better-sqlite3` (B3) production-entrypoints не импортируют (`helper/ledger/*` никем из двух
  entrypoints не подключается), но `npm ci` его установит/соберёт — это факт текущего lockfile,
  а не требование первого запуска.

### 2.4 Расположение файлов приложения

- Код: `/opt/miroli/device-setup-service` (совпадает с `WorkingDirectory`/`ReadOnlyPaths` обоих юнитов и с `systemd/README.md`).
- Копировать надо репозиторий на зафиксированном коммите; `node_modules` и `build/` с рабочей
  станции (Windows) в deployment **не переносятся** — native-артефакты пересобираются на Pi (шаг 3).

### 2.5 Обязательные EnvironmentFile

Оба юнита объявляют `EnvironmentFile=/etc/miroli/{helper,web}.env` без префикса `-`:
отсутствующий файл = юнит не стартует вообще. Содержание — раздел 3, создание — шаг 4,
до первого `systemctl start`.

### 2.6 Зависимости systemd units и порядок запуска

| Юнит | Зависимости | Порядок при ручном старте |
|---|---|---|
| `miroli-helper.service` | `After=network.target dbus.service`, `Requires=dbus.service`. **Нет** `After/Wants=NetworkManager.service` и нет `network-online.target` | Первый. До старта оператор обязан убедиться, что NM активен (B5) |
| `miroli-setup-web.service` | `After=miroli-helper.service`, `Wants=miroli-helper.service` (не `Requires` — Web не упадёт каскадом, если helper мёртв, но запросы получат `helper_unavailable`) | Второй, после подтверждённого активного helper и проверенного сокета |

Автоматической активации по сокету (socket activation) нет и не требуется.

### 2.7 NetworkManager и D-Bus

- Helper ходит в системную шину (`dbus-next.systemBus()`), имя сервиса
  `org.freedesktop.NetworkManager`; отдельные Polkit-правила репозиторий не поставляет —
  helper работает от root, provisioning — от root, отдельная авторизация не настраивается.
- Из Stage 1 (перепроверить в шаге 1, не предполагать): на Pi NM `1.52.1`, активен;
  `wlan0` (driver `brcmfmac`) в managed-режиме подключён к домашней сети через Netplan-профиль
  `netplan-*`. Сервис не должен использовать имя/UUID этого профиля и не должен писать
  свои профили в Netplan YAML.
- До первого старта helper обязательна инвентаризация: существующие `miroli-setup-ap`,
  `miroli-setup-*` (temp), `miroli-permanent-*` профили и активное соединение на `wlan0`.
  Неожиданные temp/permanent — причина остановиться до запуска: reconciliation их удалит/
  промоутит или упадёт fail-closed.

### 2.8 Unix socket и SO_PEERCRED — требования

1. Только Linux: сервер бросает ошибку на не-Linux платформе.
2. Каталог сокета: абсолютный путь, реальный каталог (не symlink, `realpath` совпадает с путём),
   владелец uid `0` или uid helper-процесса, gid = egid helper, режим ровно `0750`.
3. Allowlist обязателен: `allowedUids`/`allowedGids` непустые, ≤64 числовых id каждый
   (0..4294967295, дедупликация). В native-стороне массивы тоже на 64.
4. Native listener: `accept4(SOCK_CLOEXEC|SOCK_NONBLOCK)`, затем `getsockopt(SO_PEERCRED)`:
   `pid > 0`, `uid/gid != (uid_t)-1`, uid ∈ allowlist **и** gid ∈ allowlist — иначе fd закрывается
   **до** передачи в JS и до чтения фрейма. Фолбэка на непроверенное соединение нет:
   без addon сервер не стартует.
5. Созданный сокет: тип socket, uid/gid процесса helper, режим ровно `0660` (код проверяет и ставит).
6. Stale socket после SIGKILL: при следующем старте удаляется только если это socket текущего uid
   в проверенном каталоге и probe подтверждает отсутствие слушателя; чужой/не-socket путь — отказ.
   При `Restart=no` это работает только при ручном следующем старте.

---

## 3. Полная таблица переменных окружения

Обозначения: «absent» — строки нет в env-файле вообще (предпочтительно именно отсутствие,
а не пустое значение: пустая строка для булевых/UUID-чтений трактуется как off/undefined,
но аудит наличия строки должен быть однозначным FAIL).

### 3.1 Helper (`/etc/miroli/helper.env`, процесс helper-entry)

| Переменная | По умолчанию в коде | Допустимые значения | Влияние на безопасность | Рекомендация первого запуска |
|---|---|---|---|---|
| `MIROLI_HELPER_SOCKET` | нет (обязательна, иначе throw) | абсолютный путь | Чужой путь = helper слушает не там / Web стучится не туда | Не задавать в env: юнит выставляет `Environment=/run/miroli/helper.sock` |
| `MIROLI_NM_ADAPTER` | `mock` (!) | `mock` \| `dbus-next` | `mock` молча превращает helper в фейк: реальные NM-факты не читаются, reconciliation не выполняется | Не задавать в env: юнит выставляет `dbus-next`. На шаге 7 проверить эффективное значение |
| `MIROLI_HELPER_ALLOWED_UIDS` | нет (обязателен) | comma-separated числа, ≤64, каждое целое 0..4294967295 | Расширение списка = расширение круга процессов, допущенных к privileged helper по SO_PEERCRED | Ровно один UID: uid пользователя `miroli-web` (с устройства) |
| `MIROLI_HELPER_ALLOWED_GIDS` | нет (обязателен) | аналогично | Аналогично; проверяется egid пира | Ровно один GID: primary gid `miroli-web` (= gid группы `miroli-helper`) |
| `MIROLI_ENABLE_TRY_CONNECT` | off (всё, кроме ровно `"1"`) | только `"1"` включает | `"1"` открывает по проводу реальную попытку подключения к Wi-Fi через TryConnector | **Abs=strict: absent.** Любое присутствие — FAIL аудита шага 4 |
| `MIROLI_SETUP_AP_UUID` | `undefined` → читается anchor-файл | любая строка (без валидации в entry!) | **Непустое значение полностью обходит anchor**: не проверяются ни существование, ни владелец, ни режим файла | **Absent обязателен** (раздел 4.1). Проверка grep + `systemctl show` |
| `MIROLI_SETUP_AP_ANCHOR_PATH` | `/etc/miroli/setup-ap-uuid` | путь к файлу | Иное значение = якорь доверяется другому файлу с теми же проверками reader'а | Absent (используется умолчание) либо ровно значение по умолчанию |
| `MIROLI_MOCK_SCENARIO` | `success` | сценарии mock-адаптера | Имеет смысл только в mock-режиме; в проде игнорируется веткой кода | Absent |
| `MIROLI_MOCK_DELAY_MS`, `MIROLI_MOCK_CONNECT_DELAY_MS` | `0` | числа | Только mock | Absent |

### 3.2 Web (`/etc/miroli/web.env`, процесс production-main)

| Переменная | По умолчанию в коде | Допустимые значения | Влияние на безопасность | Рекомендация первого запуска |
|---|---|---|---|---|
| `MIROLI_HELPER_SOCKET` | нет (обязательна) | абсолютный путь | Неверный путь = Web не достучался до helper (`helper_unavailable`) | Не задавать в env: юнит выставляет тот же `/run/miroli/helper.sock` |
| `MIROLI_HTTP_HOST` | `192.168.4.1` | код запрещает только `0.0.0.0`, `::`, `[::]`, `localhost`, `127.*`, пробелы; **любой другой конкретный IP код пропустит** | Иной IP = bind не на AP-адрес, потенциально на адрес домашней LAN | Явно `192.168.4.1` (аудируемо); любое иное значение — FAIL |
| `MIROLI_HTTP_PORT` | `80` | целое 1..65535 | Порт <1024 требует capability — юнит даёт только `CAP_NET_BIND_SERVICE` | Явно `80` |
| `MIROLI_LISTENER_GATE` | off | только `"1"` включает | Без него + `SETUP_MODE` listener не биндится (fail-closed) | **Absent** в первом запуске (см. B1/D1) |
| `MIROLI_SETUP_MODE` | off | только `"1"` включает | Включает setup-состояние и отдачу UI/API; без listener-gate всё равно не биндится | **Absent** |
| `MIROLI_RADIO_GATE` | off | только `"1"` включает | При off `POST /api/v1/wifi/connect` отвечает `423 radio_mutations_disabled` даже при открытых listener/setup | **Absent** — радио-гейты на первом запуске не включаются |

### 3.3 Provisioning (одноразово, не в env-файлах runtime)

| Переменная | По умолчанию | Допустимые значения | Влияние | Рекомендация |
|---|---|---|---|---|
| `MIROLI_SETUP_AP_CHANNEL` | нет (обязательна) | ровно `1`, `6` или `11` (`provisionSetupAp`); внимание: сам скрипт в своей проверке смотрит только `isInteger`, поэтому `2` пройдёт первую проверку и упадёт уже внутри с ошибкой — оператор обязан давать сразу 1/6/11 | Канал будущей AP; решение оператора/страны (D6) | Одна из трёх, выбранная владельцем до шага 5 |
| `MIROLI_SETUP_AP_ANCHOR_PATH` | `/etc/miroli/setup-ap-uuid` | путь | Куда писать anchor | Absent |
| `MIROLI_SETUP_AP_INTERFACE` | `wlan0` | имя интерфейса | Профиль привязывается к интерфейсу | Absent после проверки, что Wi-Fi устройство действительно `wlan0` |

Provisioning запускает только root; не-root — выход с кодом 2.

### 3.4 Переменные, которых в production env-файлах быть не должно

- `MIROLI_NETWORK_ADAPTER` — читается только dev-входом `src/server/main.js`; production-main его игнорирует. Присутствие создаёт ложное ощущение конфигурации.
- `MIROLI_MOCK_PORT`, mock-переменные Web — только mock-main/dev.
- `MIROLI_ALLOW_MOCK_ROLLBACK` — в текущем production-коде не читается (устаревший README).
- Любые дубли `MIROLI_HELPER_SOCKET`/`MIROLI_NM_ADAPTER` в env-файлах: не полагаться на порядок
  `Environment=` vs `EnvironmentFile=` в юните — в env не задавать, проверять эффективное значение юнита.

---

## 4. Особый разбор: `MIROLI_SETUP_AP_UUID`

### 4.1 Механизм обхода (факт кода)

1. `helper-entry.js:27` — `expectedApUuid: process.env.MIROLI_SETUP_AP_UUID || undefined`.
2. `network-manager-dbus-adapter.js:149-154` — если `expectedApUuid` задан, он возвращается
   **сразу**, anchor-файл не читается вообще. Иначе вызывается `readApUuidAnchor()`.
3. `setup-ap.js` (`readApUuidAnchor` + `expectedApUuidAnchorOwner`, Stage 4G-R1) — anchor-путь строг:
   `O_NOFOLLOW`, regular file, ожидаемый владелец по правилу B9 (root-helper: ровно `0:0`
   независимо от primary GID; непривилегированный reader: собственный uid/gid), режим ровно `0600`, размер ≤37,
   содержимое — каноничный UUID. Всё это к env-значению не применяется: даже мусорная строка
   просто не совпадёт ни с одним профилем (fail-closed по факту), а валидный чужой UUID —
   молча станет «доверенной» AP, потому что `isSetupApProfile` сверяет только
   `id=miroli-setup-ap` + mode `ap` + этот UUID.
4. Env-файл при этом защищён слабее anchor (и в дизайне README — групповое чтение), а главное —
   наличие переменной не видно ни в provisioning, ни при сравнении с anchor.

**Требуемое значение для deployment: переменная отсутствует в `helper.env` и в окружении юнита.**
Anchor `/etc/miroli/setup-ap-uuid` (`root:root 0600`) — единственный источник ожидаемого UUID.

Проверка (будущие команды, шаг 4 и шаг 12):

```sh
grep -n 'MIROLI_SETUP_AP_UUID' /etc/miroli/helper.env   # PASS: нет строк (exit 1)
systemctl show miroli-helper.service -p Environment    # PASS: нет MIROLI_SETUP_AP_UUID
cat /etc/miroli/setup-ap-uuid                          # сверить с nmcli UUID профиля (шаг 5)
```

Остаточный риск при соблюдении absent-правила: кодовую способность env-override это не удаляет —
любой, кто получит право править `helper.env` (root), сможет её вернуть. Удаление override —
только отдельным кодовым этапом (D2), в Stage 4G код не меняется.

Прочее, что якорь не покрывает и что фиксируем честно: SSID генерится с суффиксом 2 случайных
байта (4 hex, 16 бит энтропии) — для единственного тестового Pi приемлемо, для серии — нет (D6/D11).

---

## 5. Systemd units: обязательные настройки и последствия

Файлы не изменяются в Stage 4G; ниже — что оператор обязан понимать и проверять.

### 5.1 `miroli-helper.service`

- `User=root`, `Group=miroli-helper`, `Type=simple`, `WorkingDirectory=/opt/miroli/device-setup-service`.
- `EnvironmentFile=/etc/miroli/helper.env`, затем `Environment=MIROLI_HELPER_SOCKET=...` и
  `MIROLI_NM_ADAPTER=dbus-next`; `MIROLI_ENABLE_TRY_CONNECT` сознательно не выставлен в юните.
- `RuntimeDirectory=miroli`, `RuntimeDirectoryMode=0750`, `UMask=0007` — каталог и сокет
  получают группу `miroli-helper` с групповым доступом, что и требует проверка сокета.
- `TimeoutStopSec=10`, обработчики SIGTERM/SIGINT в коде закрывают сервер и удаляют сокет.
- Hardening-секций нет (для root-процесса с D-Bus это осознанный текущий дизайн; не требование шага).

### 5.2 `miroli-setup-web.service`

- `User=miroli-web`, `Group=miroli-helper` (primary group — см. 2.1), тот же WorkingDirectory.
- Единственная привилегия — `AmbientCapabilities=CAP_NET_BIND_SERVICE` +
  `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` (bind порта 80 без root); `NoNewPrivileges=true`.
- `PrivateTmp=true`, `ProtectSystem=strict`, `ReadOnlyPaths=/opt/miroli/device-setup-service`:
  дерево приложения только для чтения; writable-пространства процессу не нужны.
- Host/port/gates — только из `web.env`; умолчания кода: `192.168.4.1:80`, все гейты выключены.

### 5.3 Общее

| Аспект | Поведение | Следствие для первого запуска |
|---|---|---|
| Порядок запуска | Helper строго раньше Web (Web `After/Wants` helper); helper раньше сокета делает reconciliation | Запуск всегда: NM активен → helper → проверка журнала+сокета → SO_PEERCRED-пробы → Web |
| Падение helper | `Restart=no`: остаётся мёртв до ручного старта; Web при этом жив (если был запущен), запросы — `helper_unavailable` | Оператор вручную: `systemctl stop` (если завис в failed), исправить причину, `systemctl start miroli-helper`, заново пройти шаги 7–9 |
| Падение Web | `Restart=no`: listener закрыт, сессия/токены в памяти потеряны (новая выдача bootstrap при следующем старте) | Ручной старт Web; состояние не восстанавливается и не должно |
| `Restart=no` при краше helper посреди попытки (этот этап попытки нет) | In-memory состояние попытки теряется; следующий старт решает reconciliation по фактам NM | На первом запуске попыток нет — риск только на следующих этапах |
| Отсутствие `[Install]` в обоих юнитах | `systemctl enable` выполнить невозможно/не должен; `daemon-reload` безопасен; автозапуска нет | После reboot сервисы не стартуют; запуск только вручную. PASS шага 6: юниты не в `*.target.wants` и не enabled |
| `TimeoutStopSec=10` | systemd после 10 с SIGKILL'ит процесс | SIGKILL оставляет stale socket — следующий старт чистит только собственный socket по probe (2.8.6) |

---

## 6. Последовательность первого запуска (будущие команды; сейчас не выполнялись)

Общие правила: все команды выполняет оператор на Pi с локального доступа или независимого
канала (Ethernet/консоль), **не** только по SSH через домашний Wi-Fi, который будущие этапы
будут переключать. Секреты (PSK AP) в командах этого плана не печатаются и не логируются.

### Шаг 1. Проверка ОС и зависимостей (read-only)

- Предусловия: физический доступ к Pi или независимый от wlan0 канал; sudo/root shell.
- Команды (описание):

```sh
cat /etc/os-release; uname -m; hostname
/usr/bin/node -v; command -v node; npm -v
python3 --version; g++ --version; make --version
systemctl is-active NetworkManager dbus.service; nmcli general status
nmcli device status; iw dev wlan0 info; iw reg get
nmcli -t -f NAME,UUID,TYPE connection show        # инвентаризация профилей
nmcli -t -f GENERAL.STATE,GENERAL.CONNECTION device show wlan0
ls -ld /etc/miroli /opt/miroli 2>&1; id miroli-web 2>&1; getent group miroli-helper
ss -tlnp | grep ':80 '; ip -br addr               # порт свободен; 192.168.4.1 отсутствует
```

- Ожидаемо: 64-битная ОС (Stage 1: Debian 13 arm64 — подтвердить, не предполагать),
  `node` ровно `/usr/bin/node` версии `22.x`, NM и dbus активны, `wlan0` — Wi-Fi managed
  с активным домашним соединением, нет профилей `miroli-setup-ap`/`miroli-setup-*`/
  `miroli-permanent-*` (или есть ровно уже provisioned пара — см. шаг 5), порт 80 свободен.
- PASS: всё перечисленное; независимый доступ подтверждён.
- FAIL: Node не 22.x или не в `/usr/bin/node`; NM неактивен; неожиданные miroli-профили;
  порт 80 занят; единственный доступ — SSH по wlan0. Действие: СТОП, deployment не начинать.
- Откат: не требуется (read-only).

### Шаг 2. Создание пользователей, групп и каталогов

- Предусловия: шаг 1 PASS.
- Команды (описание будущего выполнения; идемпотентные проверки перед созданием):

```sh
getent group miroli-helper || groupadd --system miroli-helper
id miroli-web || useradd --system --gid miroli-helper --no-create-home \
  --home-dir /nonexistent --shell /usr/sbin/nologin miroli-web
id -u miroli-web; id -g miroli-web; getent group miroli-helper
install -d -m 0755 /opt/miroli
# /etc/miroli: если существует с владельцем/режимом не root:root 0700 — СТОП (D4), не чинить вслепую
install -d -o root -g root -m 0700 /etc/miroli
stat -c '%U:%G %a %n' /etc/miroli
```

- Ожидаемо: `miroli-web` primary group = `miroli-helper`; `/etc/miroli` = `root:root 0700`.
- PASS: `id miroli-web` показывает группу `miroli-helper` как primary.
- FAIL: у пользователя своя primary-группа (тогда SO_PEERCRED по GID не пройдёт) — пересоздать
  правильно до установки приложения.
- Откат: `userdel miroli-web`, `groupdel miroli-helper` (только пока ничего не provisioned),
  `rmdir /etc/miroli` если пуст и был создан этим шагом.

### Шаг 3. Установка приложения и зависимостей

- Предусловия: способ доставки зафиксирован владельцем (D5) — клон по коммиту или transfer
  tarball репозитория; доступность сети/кэша для node-gyp; решение по B3 принято или зафиксировано.
- Команды (описание):

```sh
install -d -m 0755 /opt/miroli/device-setup-service
# <transfer git clone/rsync проверяемого коммита в /opt/miroli/device-setup-service>
cd /opt/miroli/device-setup-service
/usr/bin/node -v
npm ci
npm run build:native
/usr/bin/node --check helper/service/helper-entry.js
/usr/bin/node --check src/server/production-main.js
/usr/bin/node -e "require('./build/Release/peer_credentials.node'); console.log('addon ok')"
chown -R root:root /opt/miroli/device-setup-service
find . -type d -not -path './.git*' -exec chmod 0755 {} +
find build node_modules -name '*.node' -exec chmod 0755 {} +
```

- Ожидаемо: addon собран под текущие arch/Node/glibc, `--check` чист, дерево принадлежит root,
  Web писать в него не может и не должен.
- PASS: `addon ok` на этом же Node; комит в дереве равен зафиксированному (D5).
- FAIL: node-gyp не скачал заголовки (offline) — СТОП, решать D5, а не копировать `.node` с Windows;
  `npm ci` упал на `better-sqlite3` — проявление B3, фиксировать и решать владельцу, не обходить флагом молча.
- Откат: удалить дерево `/opt/miroli/device-setup-service` целиком (приложение ещё не запускалось,
  профилей NM не создано). `node_modules`/`build` с рабочей станции сюда не переносить никогда.

### Шаг 4. Создание EnvironmentFile

- Предусловия: UID/GID из шага 2; юнит-значения сокета/адаптера не дублируются в env.
- Команды (описание; `<WEB_UID>`/`<WEB_GID>` — числа с устройства):

```sh
cat > /etc/miroli/helper.env <<EOF
MIROLI_HELPER_ALLOWED_UIDS=<WEB_UID>
MIROLI_HELPER_ALLOWED_GIDS=<WEB_GID>
EOF
cat > /etc/miroli/web.env <<EOF
MIROLI_HTTP_HOST=192.168.4.1
MIROLI_HTTP_PORT=80
EOF
chown root:root /etc/miroli/helper.env /etc/miroli/web.env
chmod 0600 /etc/miroli/helper.env /etc/miroli/web.env
# Аудит запрещённых переменных (все grep обязаны вернуть пусто):
grep -nE 'MIROLI_SETUP_AP_UUID|MIROLI_ENABLE_TRY_CONNECT|MIROLI_LISTENER_GATE|MIROLI_SETUP_MODE|MIROLI_RADIO_GATE|MIROLI_NM_ADAPTER|MIROLI_NETWORK_ADAPTER|MIROLI_MOCK' \
  /etc/miroli/helper.env /etc/miroli/web.env
stat -c '%U:%G %a %n' /etc/miroli/helper.env /etc/miroli/web.env /etc/miroli
```

- Ожидаемо: два файла `root:root 0600`; радио-гейты, UUID-override и mock-переменные отсутствуют
  (не «выключены значением», а отсутствуют); `MIROLI_SETUP_AP_ANCHOR_PATH` тоже отсутствует.
- PASS: grep пуст; содержимое в точности двух файлов выше.
- FAIL: любая запрещённая переменная, лишний UID/GID в allowlist, режим не `0600` — исправить до шага 5.
- Откат: удалить оба env-файла (сервисы ещё не стартовали).

### Шаг 5. Provisioning Setup AP и anchor

- Предусловия: шаги 1–4 PASS; helper и Web не запущены; владелец выбрал канал (D6);
  в NM нет пары «профиль без anchor» или «anchor без профиля» (иначе provisioning упадёт
  fail-closed — это корректно, чинить вручную по решению владельца, кодом не «лечить»).
- Команды (описание, только этот будущий запуск):

```sh
cd /opt/miroli/device-setup-service
MIROLI_SETUP_AP_CHANNEL=<1|6|11> /usr/bin/node scripts/provision-setup-ap.js
# stdout JSON: outcome=created|already-provisioned, uuid, path, ssid, anchorPath (PSK не печатается)
stat -c '%U:%G %a %s %n' /etc/miroli/setup-ap-uuid
nmcli -t -f NAME,UUID connection show id miroli-setup-ap
nmcli connection show id miroli-setup-ap | grep -E 'autoconnect|interface-name|mode|channel|ipv4.method|ipv4.addresses'
iw dev wlan0 info; nmcli device status   # AP НЕ активирована, wlan0 по-прежнему managed/домашняя сеть
```

- Ожидаемо: создан TO_DISK профиль `miroli-setup-ap` (`autoconnect=no`, mode `ap`, band `bg`,
  канал выбранный, `ipv4.method=shared`, `192.168.4.1/24`, `ipv6=ignore`, интерфейс `wlan0`),
  anchor `root:root 0600` со значением UUID профиля; повторный запуск — `already-provisioned`
  без изменений. SSID генератора provisioning — ровно `Miroli-Setup-` + 4 uppercase hex
  (`randomBytes(2)`; валидатор readback допускает 4–8 символов для чужих provisioned-профилей,
  но генератор всегда даёт 4), PSK существует только внутри профиля NM.
- PASS: UUID в anchor == UUID в `nmcli`; профиль неактивен; радио не переключилось.
- FAIL: provisioning упал после создания профиля (компенсация в коде удаляет только свой
  verified-профиль и свой anchor; если `profileMayRemain=true` — СТОП и ручная инвентаризация,
  не повторять запуск вслепую); либо появился orphan с любой стороны.
- Откат (пара целиком, до любых активаций): остановить сервисы (ещё не запущены),
  удалить профиль по сверенному UUID (`nmcli connection delete uuid <from-anchor>`),
  удалить anchor только если его содержимое равно тому же UUID. Половинчатый откат
  (только одна сторона пары) запрещён — provisioning после этого fail-closed, что и задумано.
- PSK при provisioning **не извлекать** в этом шаге (ни в журнал, ни в отчёты); способ его
  безопасной фиксации владельцем — отдельное решение D7 перед этапом смартфона.

### Шаг 6. Установка systemd units

- Предусловия: приложение и env на месте; код/units не редактируются на устройстве.
- Команды (описание):

```sh
install -o root -g root -m 0644 systemd/miroli-helper.service /etc/systemd/system/miroli-helper.service
install -o root -g root -m 0644 systemd/miroli-setup-web.service /etc/systemd/system/miroli-setup-web.service
systemctl daemon-reload
systemctl is-enabled miroli-helper.service miroli-setup-web.service   # PASS: НЕ enabled
ls -l /etc/systemd/system/multi-user.target.wants/ | grep miroli     # PASS: пусто
systemd-analyze verify /etc/systemd/system/miroli-helper.service /etc/systemd/system/miroli-setup-web.service
systemctl show miroli-helper.service -p User,Group,Environment,EnvironmentFiles
systemctl show miroli-setup-web.service -p User,Group,Environment,EnvironmentFiles
```

- `enable` **не** выполняется ни на этом, ни последующих шагах.
- Ожидаемо: юниты видны systemd, не включены, `Environment` helper содержит
  `MIROLI_NM_ADAPTER=dbus-next` и сокет, UUID-override отсутствует.
- PASS: как выше; никаких warnings о несуществующих путях кода/env.
- FAIL: unit enabled (кто-то выполнил enable), пути не совпадают с шагом 3/4.
- Откат: `rm /etc/systemd/system/miroli-*.service && systemctl daemon-reload`.

### Шаг 7. Запуск helper и startup reconciliation

- Предусловия: `systemctl is-active NetworkManager dbus.service` — оба `active` прямо перед стартом
  (B5: helper не ждёт NM сам); anchor-профиль пара из шага 5 на месте; temp-профилей нет.
- Команды (описание):

```sh
systemctl start miroli-helper.service
systemctl is-active miroli-helper.service
journalctl -u miroli-helper.service --no-pager -n 50
```

- Ожидаемо PASS-журнал: `startup reconciliation complete` с `action=normal`
  (рабочее домашнее соединение, свой permanent не активен — на первом запуске это ожидаемо)
  либо `action=idle`, если на момент старта нет рабочего соединения. Домашняя сеть при этом не тронута.
- **FAIL-признаки**: `startup reconciliation failed closed`, `action=reconciliation-failed`,
  `action=ap-active`/`ap-restored`/`promoted` на первом запуске (неожиданное состояние).
  Сокет при этом всё равно может открыться — это не PASS.
- Действие при FAIL: `systemctl stop miroli-helper.service`, разобраться в причине по журналу
  (коды `setup_ap_unavailable`/anchor, `wifi_device_not_found`, `setup_ap_ambiguous` и т.п.),
  исправить причину на устройстве, затем **повторный ручной старт** — только так сбрасывается
  `startupBlocked` в текущей реализации (wire-повтора нет). Давать `try-connect` такому helper
  нельзя в любом случае (он и так отвечает `connect_busy`).
- Откат шага: `systemctl stop miroli-helper.service`; проверить, что домашнее соединение на месте
  (`nmcli device status`), а stale-подобных остатков не должно требоваться: штатная остановка
  удаляет сокет кодом, каталог `/run/miroli` убирает systemd.

### Шаг 8. Проверка Unix socket

- Предусловия: шаг 7 PASS, helper `active`.
- Команды (описание):

```sh
ss -xlp | grep helper.sock
stat -c '%U:%G %a %F %n' /run/miroli /run/miroli/helper.sock
journalctl -u miroli-helper.service --no-pager -n 20 | grep -i reconciliation
```

- Ожидаемо: сокет слушается процессом helper; `/run/miroli` = `root:miroli-helper 0750`,
  сокет = `root:miroli-helper socket 0660`; журнал последнего старта содержит
  «reconciliation complete» и не содержит «failed closed».
- PASS: все четыре условия одновременно.
- FAIL: сокет есть, но reconciliation failed (см. шаг 7); чужие владелец/режим; слушатель не helper.
- Откат: остановка helper (шаг 7).

### Шаг 9. Проверка SO_PEERCRED (позитивная и негативная пробы, только get-status)

- Предусловия: шаги 7–8 PASS. Используется существующий клиентский код приложения;
  запрос только `get-status` — сеть не сканируется, радио не меняется.
  Пробы запускаются не от текущего пользователя, а сменой uid (future-команды):

```sh
# Позитивная: ровно тот peer, который допущен allowlist'ом
runuser -u miroli-web -- /usr/bin/node --input-type=module -e \
"import {pathToFileURL} from 'node:url';
 const {UnixSocketClient}=await import(pathToFileURL('/opt/miroli/device-setup-service/src/helper-client/unix-socket-client.js'));
 const {HelperClient}=await import(pathToFileURL('/opt/miroli/device-setup-service/src/helper-client/helper-client.js'));
 const s=await new HelperClient(new UnixSocketClient({path:'/run/miroli/helper.sock'})).getStatus();
 console.log(JSON.stringify(s));"

# Негативная: тот же запрос от root обязан быть отклонён native-проверкой (uid 0 не в allowlist)
sudo /usr/bin/node --input-type=module -e "<тот же код>"
```

- Ожидаемо PASS-позитив: JSON статуса (`available:true`, `wifiState` соответствует шагу 1,
  `connecting:false`, `connectGeneration:0`, `connectOutcome:null` на свежем helper).
- Ожидаемо PASS-негатив: `helper_unavailable`/закрытие без ответа — root отвергнут так же,
  как любой недопущенный peer; это **не** неисправность, а проектное поведение.
  (Проба от `nobody` менее показательна: каталог `0750` может отказать раньше SO_PEERCRED.)
- FAIL: позитивная проба не отвечает; негативная получает статус; статус противоречит шагу 1.
- Откат: проба read-only; при FAIL — остановка helper и расследование до запуска Web.

### Шаг 10. Запуск Web — в профиле первого запуска это fail-closed проверка

- Предусловия: решение D1 принято; helper из шагов 7–9 жив; gates в `web.env` отсутствуют.
- Команды (описание):

```sh
systemctl start miroli-setup-web.service
systemctl is-active miroli-setup-web.service   # ожидается failed/inactive, не active
journalctl -u miroli-setup-web.service --no-pager -n 20
ss -tlnp | grep ':80 '                          # ожидается пусто
systemctl is-active miroli-helper.service     # helper не пострадал: active
```

- Ожидаемо: журнал `miroli-setup-web not started: listener_gate_closed`, процесс завершился
  с кодом 1, `Restart=no` оставляет юнит в failed; слушателя на `:80` нет; helper активен.
- PASS (именно для профиля «gates off»): ровно такое завершение + отсутствие bind.
- FAIL: Web остался `active` и слушает порт — значит, где-то реально включены
  `LISTENER_GATE`+`SETUP_MODE` или код не тот: немедленно
  `systemctl stop miroli-setup-web.service`, аудит env и юнита. Другой код ошибки/падения
  вместо `listener_gate_closed` — тоже FAIL (разбираться до продолжения).
- Откат шага: `systemctl stop miroli-setup-web.service` (если вдруг активен),
  `systemctl reset-failed miroli-setup-web.service` только для чистоты состояния юнита.

### Шаг 11. HTTP bind и UI — БЛОКИРОВАНО в профиле первого запуска

- Предусловие, обязательное для этого шага: Setup AP активирована и на интерфейсе есть
  `192.168.4.1` (см. раздел 7, этап A) **и** в `web.env` осознанно выставлены
  `MIROLI_LISTENER_GATE=1` + `MIROLI_SETUP_MODE=1` (радио-гейт при этом может оставаться off).
- В первом запуске это предусловие заведомо не выполнено (B1): адрес `192.168.4.1` отсутствует,
  gates выключены. Поэтому шаг 11 в первом запуске фиксируется как **BLOCKED**, а не PASS/FAIL
  оборудования: временный alias `192.168.4.1` на wlan0/loopback в этом плане не предлагается —
  это сетевая мутация и отдельное решение владельца, если он захочет UI-проверку до AP.
- Критерии будущего PASS (этап A раздела 7): `ss -tlnp` показывает bind только `192.168.4.1:80`
  процессом Web; с клиента AP `GET http://192.168.4.1/` отдаёт UI, `/api/v1/status` после
  bootstrap-сессии работает, connect без радио-гейта — `423`.

### Шаг 12. Отдельная проверка готовности к активации Setup AP (без активации)

- Предусловия: шаги 1–10 в профиле первого запуска пройдены; helper активен, reconciliation PASS.
- Команды/проверки (описание, все read-only):

```sh
nmcli connection show id miroli-setup-ap | grep -E 'autoconnect|mode|channel|interface-name|ipv4'
cat /etc/miroli/setup-ap-uuid; nmcli -t -f UUID connection show id miroli-setup-ap
grep -nE 'MIROLI_SETUP_AP_UUID|MIROLI_ENABLE_TRY_CONNECT|MIROLI_RADIO_GATE' /etc/miroli/*.env  # пусто
iw dev wlan0 info; nmcli device status; ip -br addr
journalctl -u miroli-helper.service --no-pager -n 20 | grep -E 'reconciliation|failed'
```

- Чек-лист владельца (подтверждается словами, не кодом): независимый доступ на момент будущей
  активации (Ethernet/локальная консоль, не только SSH по Wi-Fi); рядом телефон для подключения;
  выбран канал (D6) и способ получения PSK (D7); понятно, что активация AP разорвёт текущее
  домашнее соединение на единственном `wlan0`; MagicMirror на устройстве в этот момент не требует сети.
- PASS: пара anchor/профиль сверена, AP неактивна, helper здоров, чек-лист подтверждён.
  **Выход шага — только готовность; команда активации в первом запуске не выполняется.**
- FAIL: любое расхождение пары, активная AP до этапа A, reconciliation failed.
- Откат: не требуется; при FAIL по env/профилю — откат по шагам 4–6.

### Глобальный безопасный откат первого запуска

1. `systemctl stop miroli-setup-web.service` (если активен/failed — остановить нельзя активный процесс, который уже мёртв; состояние failed допустимо).
2. `systemctl stop miroli-helper.service`.
3. Проверить read-only: домашнее соединение wlan0 на месте, `:80` свободен, helper-сокета нет.
4. При полном отказе от deployment дополнительно: удалить юниты (шаг 6 откат), env-файлы (шаг 4 откат),
   пару профиль+anchor целиком (шаг 5 откат), приложение (шаг 3 откат), пользователей (шаг 2 откат).
   Порядок обратный шагам; половинчатых удалений пары и env без юнитов не оставлять.

---

## 7. Отдельные этапы после первого запуска (не объединять с ним)

| Этап | Что делается | Обязательные предусловия | Явно не делается |
|---|---|---|---|
| A. Ручная активация Setup AP | Оператор root выполняет `nmcli connection up id miroli-setup-ap` (wire-операции активации AP в helper/Web нет — см. 1.1). Затем `web.env`: `LISTENER_GATE=1`, `SETUP_MODE=1`, радио-гейт пока off; рестарт Web после helper | Шаг 12 подписан; PSK получен владельцем по D7; независимый доступ; канал утверждён (D6); подтверждено ожидание потери домашней сети на время AP; телефон владельца рядом | Не включать `MIROLI_RADIO_GATE` и `MIROLI_ENABLE_TRY_CONNECT` |
| B. Подключение смартфона | Телефон подключается к SSID AP по PSK/QR (QR печатается владельцем вне репозитория), остаётся в сети «без интернета» | Этап A: AP активна, Web слушает только `192.168.4.1:80`, DHCP shared выдаёт адрес | Не использовать PSK из журналов/репозитория |
| C. Отображение сетей | Открыть `http://192.168.4.1/`, bootstrap-сессия, список сетей. Учитывать: scan берёт кэшированный AP-список NM (`GetAccessPoints`), свежего `RequestScan` нет — список может быть не мгновенно свежим в AP-режиме | Этап B; сессия по bootstrap-токену; helper отвечает `get-status`/`scan-wifi` | Не считать пустой/устаревший кэш автоматически провалом helper — сначала фиксировать факт |
| D. Реальная попытка подключения к домашней Wi-Fi | Отдельно и последовательно: helper `MIROLI_ENABLE_TRY_CONNECT=1` + Web `MIROLI_RADIO_GATE=1`, рестарт обоих (helper раньше), затем один `POST /api/v1/wifi/connect` с домашним паролем. Ожидаемый терминальный исход наблюдаем через статус (connected/recovery_failed fail-closed latch) | Этапы A–C пройдены; владелец понимает, что страница и AP при успехе исчезнут; temp/permanent-профили после попытки проверяются в NM; неверный пароль — отдельный тест восстановления (этап E), а не импровизация | Не ставить оба гейта «на всякий случай» до этапа D; не повторять connect при `recovery_failed` без разбора |
| E. Проверка восстановления AP | После намеренно неверного пароля/недоступной сети: temp удалён (verified), AP снова Activated+IPv4, UI снова доступен, повторная попытка не заблокирована ложно. При `recovery_failed` — НЕ retry вслепую, разбор по журналам NM/helper | Этап D в тестовом сценарии; время на ожидание bounded recovery; независимый доступ | Не удалять вручную чужие/неверифицированные профили «для чистоты» |
| F. Включение radio gates как постоянная конфигурация | Зафиксировать в env согласованную пару гейтов, пройти этапы D–E, затем решить по Restart/autostart (этап G) | Успешные D и E; журнал без recovery_failed | Не включать гейты до первого успешного ручного сценария |
| G. Restart и автозапуск | Отдельный одобренный этап правки units: `[Install]`, политика Restart, зависимость от NM (`After=NetworkManager.service`), порядок относительно MagicMirror. В Stage 4G units не трогаем | Успешные A–F; понимание, что с автозапуском helper reconciliation выполняется на каждом boot до сокета, а Web с gates-off будет падать в failed на каждом старте (для автозапуска gatesoff-профиль бессмысленен) | Не делать `enable` текущих юнитов — у них нет `[Install]` |
| H. Reboot-тест | После G: перезагрузка, проверка выборов профиля NM (netplan-профиль vs miroli-permanent), AP не автоподнимается сама, helper reconciliation в журнале, Web — по принятой политике G | Этап G; независимый доступ после reboot; ожидание, что Setup AP сама не появится без setup-триггера | Не тестировать reboot «вслепую» через единственный Wi-Fi-SSH |

---

## 8. Решения владельца проекта (подтвердить до первого запуска)

| ID | Решение | Рекомендация плана (минимальная) |
|---|---|---|
| D1 | **Профиль шага 10–11**: gates-off fail-closed (B1) или UI-проверка ценой временной активации AP/alias адреса | Gates-off: шаг 10 PASS = `listener_gate_closed`, шаг 11 BLOCKED до этапа A. Не добавлять alias-адреса |
| D2 | **Судьба override `MIROLI_SETUP_AP_UUID`** | Сейчас: переменная отсутствует, anchor — единственный источник (раздел 4). Удаление override из кода — отдельный будущий этап, не Stage 4G |
| D3 | **`better-sqlite3` в зависимостях** (B3) | Отдельный кодовый этап удаления до сборки на Pi, либо письменно принять сборку/скачивание лишнего native-модуля на устройстве |
| D4 | **Права `/etc/miroli`** (B4) | Каталог `root:root 0700`, env `0600 root:root`; `systemd/README.md` считать устаревшим в этой части и поправить отдельным документационным этапом |
| D5 | **Доставка и сборка на Pi**: коммит, метод передачи репозитория, сеть/кэш для node-gyp, наличие python3/make/g++, apt при необходимости | Фиксированный коммит, сборка на самом Pi, запрет переноса Windows `node_modules/build` |
| D6 | **Канал и страна**: код допускает только 1/6/11. Снимок Stage 1 показывал global regulatory domain `DE` при `phy#0 = 99` (world/unset на уровне phy): это разные уровни regulatory-конфигурации, и один снимок не доказывает, какой домен реально применяется к `wlan0` в момент deployment и какие каналы фактически разрешены | Владелец называет один канал до шага 5 с учётом фактического места эксплуатации; в шаге 1 заново проверяются `iw reg get` (global и phy) и доступность канала у phy, ничего не «чинится» наугад; если уровни расходятся — это стоп-фактор до выбора канала, а не мелочь |
| D7 | **Получение и хранение PSK Setup AP**: provisioning PSK не печатает; владелец должен root-чтением секрета профиля NM один раз получить его и напечатать QR/наклейку вне репозитория и журналов | Способ и место хранения фиксируются до этапа B; в репозиторий, journal и этот отчёт PSK не попадает никогда |
| D8 | **Независимый доступ на время радио-этапов**: Ethernet/локальная консоль и присутствие оператора | Подтвердить до шагов 7, A, D. SSH только по wlan0 — недостаточное предусловие |
| D9 | **Порядок старта helper при неготовом NM** (B5) | Ручной пред-старт чек `NetworkManager active` + процедура «stop → исправить → start» при failed-closed; `After=NetworkManager.service`/re-reconcile — будущий кодовый этап |
| D10 | **Эксплуатация без автозапуска/Restart и сосуществование с MagicMirror** | До этапа G сервисы только ручные; владелец подтверждает, что reboot посреди настройки не требуется автоматически, а AP сама не поднимется после reboot |

Дополнительно зафиксировать как принятый для одного тестового Pi риск: энтропия SSID-суффикса —
4 hex символа (раздел 4.1). Для серийного устройства — отдельное решение вне Stage 4G.

---

## 9. Остаточные риски (даже при всех PASS выше)

- Рестарт NM при живом helper: кэшированные D-Bus прокси могут протухнуть; симптом —
  `network_manager_unavailable` при живом NM. Лечение сейчас только перезапуском helper.
- Нет wire-операции пере-reconciliation: любой startup-failed helper без рестарта останется
  с заблокированным connect навсегда (для read-only первого запуска не критично, для этапа D — учесть).
- Сканирование в AP-режиме берёт кэш NM; актуальность списка сетей на телефоне может отставать —
  этап C обязан фиксировать этот факт отдельно от «helper сломан».
- Канал/страна на физическом Pi могут отличаться от Stage 1 снимка; шаг 1 обязателен каждый раз перед радио-этапами.
- Любая правка env на устройстве после шага 4 должна повторять аудит шага 4 (grep запрещённых переменных)
  — иначе B2 и случайное включение гейтов возвращаются молча.

---

## Приложение. Карта доказательств в репозитории

| Утверждение отчёта | Файлы |
|---|---|
| Entry order reconciliation → socket, env helper | `helper/service/helper-entry.js` |
| UUID env приоритетнее anchor; anchor reader строгий | `helper-entry.js:27-28`, `helper/network/network-manager-dbus-adapter.js:149-154`, `helper/network/setup-ap.js:96-130` |
| Каталог anchor `0700 root:root`, файл `0600`, без авторемонта | `helper/provisioning/setup-ap-provisioning.js:186-268` |
| Профиль AP: autoconnect false, shared 192.168.4.1/24, канал 1/6/11, PSK не печатается | `helper/provisioning/setup-ap-provisioning.js:44-97`, `scripts/provision-setup-ap.js` |
| SO_PEERCRED native до фрейма, allowlist ≤64 | `native/peer_credentials.cc:82-134`, `helper/service/unix-socket-server.js:45-109` |
| Сокет `0660`, каталог `0750`, stale-политика | `helper/service/unix-socket-server.js:76-128` |
| Gates Web по умолчанию off, host по умолчанию AP-адрес, запрет wildcard/loopback | `src/server/production-main.js:15-47` |
| Listener требует listener+setup; connect без radio-gate — 423 | `src/server/listener-binding.js`, `src/server/api-server.js:330-334,411-430` |
| Юниты: пользователи, RuntimeDirectory, capabilities, Restart=no, без `[Install]` | `systemd/miroli-helper.service`, `systemd/miroli-setup-web.service`, `systemd/README.md` |
| Node 22 only, node-gyp, `better-sqlite3` в lockfile | `package.json`, `scripts/build-native.js`, `binding.gyp` |
| NM через системную шину, кэш прокси, `watchNmRestarts` не используется продом | `helper/network/nm-dbus-client.js` |
| Устаревание README по статусу и `MIROLI_ALLOW_MOCK_ROLLBACK` | `README.md` vs текущий код entrypoints |
