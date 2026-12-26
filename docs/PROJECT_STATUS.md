# Статус проекта

Исторический снимок кода на `2ce8b11` («Stage 2C-R5»). Документация перехода в Codex — `bdab72b` и новее.
Этот документ — статусная сводка;
канонические детали этапов живут в связанных документах (ссылки в тексте), а не дублируются здесь.

## Реализованные этапы

| Этап | Что сделано | Ключевые коммиты |
|---|---|---|
| Stage 1 / 1.1 (исследование) | Платформа Pi/NM/brcmfmac изучены; подтверждён AP-режим, модель профилей, запрет трогать Netplan-профиль устройства | см. `README.md` |
| Stage 2.1–2.2 (mock-каркас) | HTTP API+UI, токены/сессии, state machine, wire-протокол v2, Unix socket transport, mock helper | ранняя история |
| Stage 2.2.2 | Linux SO_PEERCRED через native N-API binding в основном сервере | `native/peer_credentials.cc` |
| Stage 3/4 (production-контур) | D-Bus адаптер NM в Helper от root, TryConnector+AP recovery, startup/NM-restart reconciliation (D9/D10), production systemd units, provisioning, deployment-документация 4G–4Q, повторяемое обновление `scripts/deploy-update.sh` | `89ff903…b36b093`, `4016bef` |
| Stage 1 SMC (ядро) | Setup Mode Controller (policy/state/confirmations), mock adapter | `e4c1956…e4864ad` |
| Stage 2A | Production-примитивы SMC-порта в `NetworkManagerDbusAdapter` (getFacts/activate/deactivate/begin/wait, NM generation-safety, STA restoration) | `3aa1d33…060e570` |
| Stage 2B | Интеграция SMC в Helper за default-off gate `MIROLI_SETUP_CONTROLLER_GATE`; отдельный root-only control IPC (0600, uid0/gid0); read-only `get-setup-mode-status` на legacy IPC; NM-restart re-reconciliation | `f96fd76` |
| Stage 2B-R1/R2 | Разделение read/operation timeout в `UnixSocketServer`; настоящие native SO_PEERCRED тесты (async probe, positive control, acl-изолированный UID-тест), root CI job | `f847219`, `7e7b8e6` |
| Stage 2C | Web: HelperClient `get-setup-mode-status`, динамический listener (bind только по SMC+anchored фактам), единый connect-путь через `SMC.connectWifi` при обоих gates, HTTP 202 сохранён | `39f839a` |
| Stage 2C-R1 | Двухфазный acceptance с generation; Web привязан к generation попытки; `apVerified` (anchored UUID) в production getStatus | `9196423` |
| Stage 2C-R2 | Отменяемая до `beginConnect` граница acceptance (токен), честный `connect_outcome_unknown` при зависшем begin | `ab1245c` |
| Stage 2C-R3 | Unknown-acceptance: baseline поколения до POST, запрет усыновления старого outcome | `628beea` |
| Stage 2C-R4 | Строгое снятие uncertainty только по SMC-evidence; без baseline — fail-closed до рестарта Web | `b4ec28c` |
| Stage 2C-R5 | Fail-closed классификация SMC evidence в adoption (absent vs unavailable vs idle vs busy) | `2ce8b11` |

Stage 2C принят по результатам архитектурного ревью владельца (2026-12-25, постановка задачи перехода в Codex).

Владелец принял onboarding-аудит и подтвердил завершение перехода на независимые
роли Codex Architect и Developer. В том же сообщении владелец согласовал
Stage 2D-1 — проектирование D16 и правки документации A1–A3.

## Stage 2D-1 и Stage 2D-1-R1 — завершены и приняты владельцем

Developer подготовил [проект маркера D16](architecture/first-setup-marker.md)
и матрицу будущих проверок. Architect закрыл A1–A3 при первом ревью и F1–F3
при [повторном ревью R1](tasks/CURRENT_TASK.md). Уточнены миграция профилей
Netplan и NetworkManager, восстановление после прерванной подготовки каталога
и условия открытия HTTP listener. R2 не требуется.

При ревью R1 полный `npm test` на Windows дал 571 успешный тест, 0 ошибок и
43 пропуска. Linux mock integration в Docker прошёл 39/39, `git diff --check`
прошёл без ошибок. Проверялся существующий код. Тесты маркера пока описаны в матрице.

На момент приёмки R1 все шесть групп решений §1–6 проекта оставались открытыми.
Реализация D16 (Stage 2D-2) не назначена. Код и production не изменялись,
миграция устройства не проводилась.

## Согласование D16 после R1

Владелец утвердил [вариант C](architecture/DECISIONS.md) для §1 — однократную
миграцию по отдельному разрешению с проверкой подключения и сохранённой
конфигурации. В §2 утверждён вариант C с привязкой доказательств к одному
`connectGeneration` и проверкой актуальности NetworkManager. Результаты
подключения и записи маркера независимы. В §3 принят вариант B с ограниченными
повторами без перезаписи и без автоматической миграции после рестарта.
В §4 принят вариант C — атомарная публикация без замены и полная проверка
долговечности при восстановлении. До реализации остаются классификация ошибок,
проверка механизма вызова `renameat2(RENAME_NOREPLACE)` и уточнение очистки
остатков. В §5 принят вариант B — канонический JSON v1, строгая проверка
владельца и прав, шесть результатов чтения. Матрица будущих проверок дополнена.
В §6 принят вариант C. В первой реализации нет сброса. Удаление маркера
не доказывает новизну. D14 должен исключить повторное использование заводского
подтверждения. При сохранении профиля до потери питания и уцелевшем подтверждении
автовход запрещён даже без маркера. Заводские процедуры вынесены в отдельные этапы.

## Независимое внешнее ревью D16 после согласования

По сообщению владельца независимое внешнее ревью `D16-review.patch`
(`2293f35..eedc656`) завершено с вердиктом **APPROVED WITH FINDINGS**.
Владелец принял все шесть групп решений. Блокирующих замечаний нет.

## Техническая подготовка D16 на базе 3963dd6

Владелец принял архитектурный этап, подтвердил успешный CI для `3963dd6`
и разрешил локальное исследование. [Отчёт и план](architecture/d16-technical-preparation.md)
подготовлены для независимого ревью. **F1 внешнего ревью — MEDIUM, исследовано,
ожидает оценки.** Применённые настройки NM могут отличаться от сохранённых
при совпадении UUID и D-Bus path. Дополнена [матрица](architecture/first-setup-marker.md).
Старое F1 этапа R1 по миграции остаётся закрытым.

Отдельно воспроизведено расхождение числового типа сигнала dbus-next и
строкового фильтра наблюдения за владельцем NM. На приватной D-Bus зафиксированы
два появления владельца и ноль вызовов обработчика. Исправление не выполнялось.
Проверены примитивы хранения в Linux Docker x64 и ARM64 под эмуляцией,
включая публикацию без замены. На Pi эти результаты не переносить без проверки.
Классификация ошибок, варианты и критерии приёмки остаются предложениями.
Реализация D16, миграция, deployment и реальные радиооперации не выполнялись.

Итоговые прогоны базового кода — Windows npm test 571 pass / 0 fail / 43 skipped,
Linux Docker x64 integration-helper 39/39. Первичные ошибки среды и их устранение
описаны в §4 отчёта. Это регрессии существующего кода, не тесты реализации D16.

## Этап 0 §8 — исправление наблюдения за владельцем NM

По сообщению владельца техническая подготовка принята после независимого ревью
APPROVED WITH FINDINGS. D16 отложен, §7 не утверждён. Отдельно подготовлено
к ревью исправление Helper на базе `ed9e1ba`. Проверяется источник числового
сигнала, при смене или потере владельца сразу сбрасываются устаревшие данные.
Добавлена регрессия с настоящей dbus-next на частной D-Bus без NetworkManager.
Дальнейший приоритет владельца — управление зеркалом из личного кабинета в реальном времени.

## Исторические результаты проверок для `2ce8b11` (Stage 2C-R5)

| Прогон | Результат |
|---|---|
| `npm test` (Windows) | **571 pass / 0 fail / 43 skipped** (всего 614) |
| Linux Docker `node:22` (root): `test/integration-helper` | **39/39** (native additive + legacy socket + e2e) |
| Linux Docker: web/smc suites (`setup-controller-web`, `api-server`, acceptance, dynamic-listener) | **52/52** |
| GitHub Actions `linux-integration.yml` job `linux` (run для `2ce8b11`) | **SUCCESS** (run `51842872594`, подтверждено владельцем) |
| GitHub Actions job `control-ipc-root` (native тесты от root, run для `2ce8b11`) | **SUCCESS** (run `51842872594`, подтверждено владельцем) |

## Состояние deployment

Подтверждено владельцем (Stage 2C-R1, 2026-12-25):

- **Production deployment Stage 4O/4P/4Q выполнен успешно.** Юниты
  `miroli-helper.service` и `miroli-setup-web.service` установлены и `enabled`.
- **Reboot-проверка PASS:** Helper запускается, reconciliation с NetworkManager работает,
  домашняя Wi-Fi подключается, Setup AP автоматически не включается.
- Web с закрытыми gates ожидаемо завершается с кодом 78 без listener (штатное поведение).
- После Closeout выполнялись успешные production-обновления по
  `docs/deployment/production-update.md`.
- ⚠️ Точный актуальный SHA, развёрнутый на Pi, в документы не вписывается и из HEAD
  репозитория не выводится — брать только из подтверждённых отчётов обновления.
  Значения env/gates на устройстве здесь также не утверждаются.
- **Stage 2B/2C и исправления R1–R5 на Pi НЕ развёрнуты.** Развёрнутый контур — пре-2B
  архитектура Stage 4 (legacy gates, exit 78). Деплой новой архитектуры — отдельный будущий
  этап владельца (см. `docs/ROADMAP.md` §4); этапы 2B/2C выполнялись только локально.
- В репозиторных unit-файлах capability-гейты не заданы (default-off везде).

## Известные остаточные риски (не блокеры приёмки Stage 2C)

- `MIROLI_SETUP_AP_UUID` env-override в коде сохранён (D2: в deployment не задавать).
- Acceptance-deadline 2 с при медленном NM может честно отказать до begin; begun-but-unknown
  требует ожидания статуса вместо повтора (повтор при этом блокируется busy).
- При `baseline=null` Web остаётся fail-closed `connect_busy` до рестарта (см. DECISIONS).
- `apVerified` добавляет чтение профиля в каждый `getStatus` (bounded, локальный D-Bus).
