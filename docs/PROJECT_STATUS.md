# Статус проекта

Снимок на HEAD `2ce8b11` («Stage 2C-R5», 2026-12-25). Этот документ — статусная сводка;
канонические детали этапов живут в связанных документах (ссылки в тексте), а не дублируются здесь.

## Реализованные этапы

| Этап | Что сделано | Ключевые коммиты |
|---|---|---|
| Stage 1 / 1.1 (исследование) | Платформа Pi/NM/brcmfmac изучены; подтверждён AP-режим, модель профилей, запрет трогать Netplan-профиль устройства | см. `README.md` |
| Stage 2.1–2.2 (mock-каркас) | HTTP API+UI, токены/сессии, state machine, wire-протокол v2, Unix socket transport, mock helper | ранняя история (134 коммита всего) |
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

## Результаты тестов (последние полные прогоны на HEAD)

| Прогон | Результат |
|---|---|
| `npm test` (Windows, HEAD `2ce8b11`) | **571 pass / 0 fail / 43 skipped** (всего 614) |
| Linux Docker `node:22` (root): `test/integration-helper` | **39/39** (native additive + legacy socket + e2e) |
| Linux Docker: web/smc suites (`setup-controller-web`, `api-server`, acceptance, dynamic-listener) | **52/52** |
| GitHub Actions `linux-integration.yml` job `linux` | ⚠️ Существование job подтверждено в репозитории; факт зелёного прогона на GitHub **ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ ВЛАДЕЛЬЦЕМ** (push в рамках этих этапов не выполнялись) |
| GitHub Actions job `control-ipc-root` (native тесты от root) | ⚠️ **ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ ВЛАДЕЛЬЦЕМ** (конфигурация готова, прогон на GH не подтверждён) |

## Состояние deployment

- Production-артефакты в репозитории готовы: systemd units, provisioning, план Stage 4O,
  механизм обновления (`docs/deployment/production-update.md`, локально покрыт mock-тестами).
- ⚠️ **Фактическое состояние на Raspberry Pi ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ ВЛАДЕЛЬЦЕМ.**
  В репозитории нет записи о выполненном Closeout Stage 4O; документы описывают план и
  механизм, а первый боевой прогон обновления по production-update.md — отдельный
  разрешённый этап владельца. Этапы 2B/2C (включая R1–R5) выполнялись только локально:
  SSH, deployment, изменения env/systemd на устройстве и реальные радиооперации не выполнялись.
- Capability-гейты в репозиторных unit-файлах не заданы (default-off везде); включение
  `MIROLI_SETUP_CONTROLLER_GATE` в `/etc/miroli/*.env` на устройстве — отдельное решение владельца.

## Известные остаточные риски (не блокеры приёмки Stage 2C)

- `MIROLI_SETUP_AP_UUID` env-override в коде сохранён (D2: в deployment не задавать).
- Acceptance-deadline 2 с при медленном NM может честно отказать до begin; begun-but-unknown
  требует ожидания статуса вместо повтора (повтор при этом блокируется busy).
- При `baseline=null` Web остаётся fail-closed `connect_busy` до рестарта (см. DECISIONS).
- `apVerified` добавляет чтение профиля в каждый `getStatus` (bounded, локальный D-Bus).
