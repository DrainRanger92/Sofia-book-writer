# Память приложения

Индекс фактов, решений и скилов, которые агенты выносят из циклов. Запись ведёт
аналитик на этапе LEARN: один файл — одна тема, одна строка в индексе.

## Факты

- [Оценка M: циклы 1–4, бюджет 4,5–5,5M dev + ~2,6M ревью](facts/001-size-m-calibration.md) — 5 кодовых `M`: 2,71–5,54M, решают шаги и правки; продолжение серии — факт 013.
- [Проверка — крупнейшая статья расхода: 32–75% стоимости цикла](facts/002-verification-dominates-cost.md) — цикл 5: ревью-стек 27,05M (49%), полный раунд 11,22M; пакет дешевле на задачу только при одном раунде.
- [Git в сессии агента падает из-за GIT_CONFIG_COUNT без GIT_CONFIG_KEY_0](facts/003-git-config-env.md) — первый bash — `env | grep '^GIT_'`, затем `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`.
- [Read-only ревьюер не видит рабочую копию](facts/004-reviewer-read-only.md) — bash-только шаги 9,7% (было 28,1%), но первые шаги всё ещё на `ls`/`git`; начинать с `read`/`glob`.
- [Неблокирующие замечания ревью теряются при APPROVE (девять раз)](facts/005-review-remarks-lost-on-approve.md) — 3+6+9+10+9+7+11+10+4 = 69; цикл 10 — 4 пункта (`FORMAT_MARKERS`, порядок формата, глава без bookId, отмена на `exp:cl`), severity — факт 019; бэклог — факт 011.
- [journal не хранит токены при DSH: расход считай по DSH-сессиям](facts/006-orchestrator-usage-not-in-journal.md) — три записи, `usage.tokens` структурно 0; методика в скиле.
- [pg-mem не знает `btrim`/`char_length` и ложно падает на повторном `create table`](facts/007-pg-mem-limits.md) — helper с `registerFunction` и `noAstCoverageCheck`; транзакции — скил `pg-mem-testing`.
- [diffstat не видит новые файлы: перед ревью нужен `git add -N`](facts/008-diffstat-untracked-files.md) — циклы 3, 4, 5 и 7: T-011 показал 15 файлов / 594 вставки из 19 / 1 223 (49%), 4 untracked-файла читались напрямую.
- [product.md — только vision: ограничения и метрики живут в spec 002](facts/009-product-md-is-vision-only.md) — не искать там TTL/язык/лимиты и не возвращать удалённые разделы.
- [Цикл из бэклога — одна задача или пачка: ревью и ретро платятся на цикл](facts/010-cycle-one-task-and-learn-overhead.md) — цикл 4: ≥21,99M; цикл 5: пачка 6 задач 23,28M dev + 27,05M ревью; цикл 7 без ретро — 15,27M; цикл 8 (S-срез T-012) — 7,26M; цикл 10 (S-интеграция T-014) — 12,05M без ретро и ≥19M с ретро.
- [Бэклог неблокирующих замечаний ревью циклов 3–10: 53 темы (69 замечаний)](facts/011-review-remarks-backlog.md) — 49 открытых; T-014 закрыла 4 давних пункта (проводка, runtime-guard, комментарий `isExportFormat`, единый `ExportScope`); цикл 10 — 4 новых темы (`FORMAT_MARKERS`, порядок формата, глава без bookId, отмена на `exp:cl`) + 1 повтор; адресат — отдельная `S` до T-015 или T-015.
- [Ревью-раунд после ISSUES стоит 27M — вдвое дороже всего кода инкремента](facts/012-review-round-cost.md) — ревью 6,22M + фикс 9,61M + повторное 11,22M; фикс+повтор = 3,35x первого, полный дифф — 11,22M.
- [M не предсказывает цену: модуль ~2,1–2,9M, интеграция ~4,9–6,7M, S 1,9M только модуль](facts/013-size-m-two-clusters.md) — 10 замеров `M`, разброс 3,25x; прогноз шагов занижен на 7–57%, шаг стоит 58–113k; продолжение серии — факты 016 (M), 020 (S) и 021 (T-013).
- [Прерывание EXECUTE оплачивается дважды: 3,57M выброшено, задача начата заново](facts/014-interrupted-execute-double-cost.md) — T-006: 8,47M вместо 4,90M + 1,32M ANALYZE; вынужденное дробление T-009 было верным (12,31M).
- [Bash вместо read/edit: 42–57 bash-вызовов, 2–33 read и 5,6–6,7M на задачу](facts/015-bash-reads-and-patches.md) — T-009/T-019 читали `cat`, патчили `python3`; 9 «правок» скрывали 16+ мест; гейты 11–18 прогонов.
- [T-010/T-011: 9,37–12,51M за M — прогноз снова занижен, верхняя граница интеграции 12,5M](facts/016-t010-size-m-9m.md) — T-011: 18 app-файлов / +1 223, 92 шага, 58 правок, 12,51M (+14–39% к 9–11M); серия из 12 замеров 2,06–12,51M (6,07x); оценку >9M дробить.
- [Ревью-раунд: пол 1,9–3,1M по шагам, а «1,3k на вставку» — только на большом диффе](facts/017-review-cost-per-diff-line.md) — T-012: 2,45M / 48 шагов / 766 вставок; T-013: 1,92M / 40 шагов / 1 103 вставки, 48k/шаг; T-014: 3,08M / 42 шага / 24 файла / 1 232 вставки (верх поднят: файлы важнее строк); бюджет `max(1,9M, 1,3k × вставки)`, 20+ файлов → 3,1M.
- [LEARN стоит 13–16M и не входит в journal: ретро на однозадачном цикле дороже задачи](facts/018-learn-cost-per-cycle.md) — 2,1→15,9→13,1M, 107–129 шагов, 56–72 bash, `grep`/`glob` 0; цикл 6: 12,37M + ретро ≈ 25–28M; ретро 6 по `retro-lean` — 4,25M, цикл 8 — 5,38M/62 шага, цикл 9 — 6,79M/64 шага, цикл 10 — ≥7,0M/72 шага (отметки в `011`); скил `retro-lean`.
- [APPROVE пометил неблокирующей гонку, которая теряет правку](facts/019-approve-marks-race-nonblocking.md) — 7 замечаний; `appendText` без блокировки перезаписывает подтверждённую правку, CAS-промах → `INTERNAL_ERROR`; severity: потеря данных/гонки/изоляция → `ISSUES`, не `APPROVE`.
- [S-срез стоит 4,81M: оценка 1,9–2,5M занижена вдвое](facts/020-size-s-subsystem-slice.md) — T-012: 4,81M / 46 шагов / 8 файлов / +766, 105k/шаг, 6 гейтов; T-018 модуль — 1,86M; S-цикл с ревью 7,26M; T-013 (M-срез) — 4,08M: класс 4–5M не зависит от S/M; T-014 (S-интеграция) — 8,97M (факт 022), прогноз 4,9–6,7M занижен.
- [T-013: M-срез 4,08M, цикл 5,99M без ретро — оценка 2,5–4M впритык; 15 файлов, 0 edit + 6 python-правок](facts/021-t013-size-m-slice-4m.md) — второй срез дешевле первого на 15% при диффе +44%, ревью 1,92M/40 шагов; однозадачный цикл с ретро 12,8M.
- [T-014: S-интеграция 8,97M, ревью 3,08M, цикл 12,05M без ретро (≥19M с ретро)](facts/022-t014-size-s-integration-9m.md) — 23 файла / 65 edit / 126 инструментов / 130k на шаг; 24 файла и 1 232 вставки (тесты — половина), S-модуль 1,86M и S-срез 4,81M больше не ориентир: меню и проводка стоят 8–10M; ревью выше пола 1,9M на 62%.

## Решения

- [ADR-001: Telegram — единственный канал MVP](decisions/001-telegram-only-channel.md) — экспорт Markdown/DOCX, редактор вне бота.
- [ADR-002: стек выбирает спека 002 после vision](decisions/002-stack-after-vision.md) — в первом инкременте кода и зависимостей нет.
- [ADR-003: ревью в read-only опирается на diffstat, scope доказывают гейты](decisions/003-review-under-read-only.md) — git в ревью не запускать.
- [ADR-004: стек MVP — Node 22 + TypeScript + grammY + Postgres без ORM](decisions/004-stack-node-grammy-postgres.md) — SQL-миграции, `pg-mem`, адаптеры провайдеров.
- [ADR-005: порты и адаптеры — домен не знает Telegram и Postgres](decisions/005-ports-and-adapters.md) — `IncomingEvent`, `MessagingPort`, callback `book:switch`/`ch:*`, grammY только в адаптере.
- [ADR-006: владелец — первый аргумент репозитория, активный выбор — в БД](decisions/006-owner-first-and-active-state.md) — изоляция в контракте, settings вместо памяти процесса.
- [ADR-007: главы — плотный порядок, активная глава в `book_settings`](decisions/007-chapter-order-and-active-state.md) — `position` 0..N-1, принадлежность книге проверяется, callbacks `ch:sel|up|dn`.
- [ADR-008: диктовка — TTL-гейт до ASR, один pending на автора, компенсация вместо транзакций](decisions/008-dictation-ttl-and-pending.md) — `AudioService.getForTranscription`, `consume`/`release`, `deleteExpired`, retention отдельно.
- [ADR-009: ASR/LLM — один повтор по остатку p95, таймаут без повтора, Groq только при ключе](decisions/009-asr-llm-retry-budget.md) — общий HTTP-слой, ключи в заголовках, `EditPlan` и `baseHash` считает приложение.
- [ADR-010: правки голосом — план LLM, применяет сервис, `base_hash` против устаревшего плана](decisions/010-voice-edits-plan-and-confirm.md) — `edits` proposed→applied/rejected, режим `/edit` 5 минут в памяти, применение нетранзакционное (T-011).
- [ADR-011: правка и отмена — одна транзакция, блокировка главы и CAS](decisions/011-transactional-edits-and-cas.md) — `TransactionRunner`, `select … for update`, условный статус, `replaceTextIfCurrent`; `appendText` вне транзакции, `pg-mem` не проверяет локи.
- [ADR-012: экспорт — сервис по владельцу, рендерер и файл за портами, проводка в T-014](decisions/012-export-service-and-deferred-wiring.md) — `ExportService`, `ExportStoragePort`, удаление в `finally`, MIME по расширению; T-012 принята на уровне сервиса, DOCX — T-013.
- [ADR-013: DOCX — реестр рендереров, OOXML проверяется ZIP-ридером без LibreOffice](decisions/013-docx-renderer-registry.md) — формат из реестра, общие правила в `common.ts`, структурные тесты + ручной пилот; guard формата — T-014.
- [ADR-014: меню экспорта — цель и формат в коротком callback, владелец на каждом шаге](decisions/014-export-menu-callback-flow.md) — `exp:b|wb|cl|c|f|x`, 49 байт, сервис перечитывает цель по `ownerId`, `isExportFormat` → `ValidationError`, `EXPORT_DIR` подключён; финальный шаг главы не несёт bookId.

## Скилы

- [git-sandbox](../skills/git-sandbox/SKILL.md) — первый bash `env | grep '^GIT_'`, git только через `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0`, read-only без git.
- [intake](../skills/intake/SKILL.md) — уточнение заявки до оформления в задачу; актуальный контекст: экспорт Markdown и DOCX с меню `/export` готов, остались T-015…T-017, `S`-интеграция 8–10M, ревью 1,9–3,1M, 53 темы (49 открытых).
- [callback-menu](../skills/callback-menu/SKILL.md) — пошаговое inline-меню на коротких callback-метках: владелец на каждом шаге, отмена на каждом шаге, ≤64 байта, тесты полного пути; книг/главы/правка/экспорт.
- [retro-lean](../skills/retro-lean/SKILL.md) — LEARN 5,4–8M (закрытие пунктов бэклога — до 8M): индекс вместо всех фактов, 2–3 факта + 1 ADR за проход, без `cat`/`python`, обязательные `MEMORY.md` и intake-контекст.
- [spec-acceptance-check](../skills/spec-acceptance-check/SKILL.md) — проверка markdown-артефактов specs по критериям приёмки без запуска приложения.
- [cycle-cost-audit](../skills/cycle-cost-audit/SKILL.md) — расход цикла по DSH-сессиям: бюджет интеграции 4,9–12,5M, срез 4–5M (S и M), `S`-интеграция 8–10M (T-014 8,97M), ревью `max(1,9M, 1,3k × вставки)` (1,9–3,1M), LEARN 5,4–8M; считает bash-правки, прерывания и промахи прогноза.
- [pg-mem-testing](../skills/pg-mem-testing/SKILL.md) — тесты миграций и репозиториев на pg-mem без сети; транзакции/локи — только opt-in live Postgres (`TEST_DATABASE_URL`).
- [review-followup](../skills/review-followup/SKILL.md) — сохранить замечания APPROVE/ISSUES; ISSUES→фикс→повторное ревью; чек-лист в `facts/011`.
- [review-scope](../skills/review-scope/SKILL.md) — scope ревью: `git add -N` после каждой задачи, сверка untracked с diffstat; цикл 7 — 49% вставок вне diff.
- [review-rounds](../skills/review-rounds/SKILL.md) — один полный дифф и один фикс: self-review по 011, бюджет ревью по диффу/раундам, не платить второй полный раунд.
- [code-gates](../skills/code-gates/SKILL.md) — точечные тесты, один финальный lint/test/build, группировка правок, без лишних переустановок и 18 прогонов.
- [edit-batching](../skills/edit-batching/SKILL.md) — 2–4 write/edit на файл вместо 30+; не читать `cat` и не патчить `python3` по одному файлу.
- [wiring-check](../skills/wiring-check/SKILL.md) — перед сдачей и на ревью: сервис/настройка подключены к рабочему пути, доки не обещают лишнего; циклы 5 и 8.
