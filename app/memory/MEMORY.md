# Память приложения

Индекс фактов, решений и скилов, которые агенты выносят из циклов. Запись ведёт
аналитик на этапе LEARN: один файл — одна тема, одна строка в индексе.

## Факты

- [Оценка M: циклы 1–4, бюджет 4,5–5,5M dev + ~2,6M ревью](facts/001-size-m-calibration.md) — 5 кодовых `M`: 2,71–5,54M, решают шаги и правки; продолжение серии — факт 013.
- [Проверка — крупнейшая статья расхода: 32–75% стоимости цикла](facts/002-verification-dominates-cost.md) — цикл 5: ревью-стек 27,05M (49%), полный раунд 11,22M; пакет дешевле на задачу только при одном раунде.
- [Git в сессии агента падает из-за GIT_CONFIG_COUNT без GIT_CONFIG_KEY_0](facts/003-git-config-env.md) — первый bash — `env | grep '^GIT_'`, затем `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`.
- [Read-only ревьюер не видит рабочую копию](facts/004-reviewer-read-only.md) — bash-только шаги 9,7% (было 28,1%), но первые шаги всё ещё на `ls`/`git`; начинать с `read`/`glob`.
- [Неблокирующие замечания ревью теряются при APPROVE (пять раз)](facts/005-review-remarks-lost-on-approve.md) — 3+6+9+10 пунктов; цикл 5 дал 7 блокеров (ISSUES) и 10 неблокирующих после фикса; нужен чек-лист 011.
- [journal не хранит токены при DSH: расход считай по DSH-сессиям](facts/006-orchestrator-usage-not-in-journal.md) — три записи, `usage.tokens` структурно 0; методика в скиле.
- [pg-mem не знает `btrim`/`char_length` и ложно падает на повторном `create table`](facts/007-pg-mem-limits.md) — helper с `registerFunction` и `noAstCoverageCheck`.
- [diffstat не видит новые файлы: перед ревью нужен `git add -N`](facts/008-diffstat-untracked-files.md) — цикл 5: `git add -N` только в T-006 дал ревью 26% вставок и второй раунд 11,22M.
- [product.md — только vision: ограничения и метрики живут в spec 002](facts/009-product-md-is-vision-only.md) — не искать там TTL/язык/лимиты и не возвращать удалённые разделы.
- [Цикл из бэклога — одна задача или пачка: ревью и ретро платятся на цикл](facts/010-cycle-one-task-and-learn-overhead.md) — цикл 4: ≥21,99M; цикл 5: пачка 6 задач 23,28M dev + 27,05M ревью, бюджет ревью — по диффу и раундам.
- [Бэклог неблокирующих замечаний ревью циклов 3–5: 22 пункта](facts/011-review-remarks-backlog.md) — ни один не попал в specs; чек-лист для ANALYZE/T-010/T-011/T-015 и отдельной чистки UI.
- [Ревью-раунд после ISSUES стоит 27M — вдвое дороже всего кода инкремента](facts/012-review-round-cost.md) — ревью 6,22M + фикс 9,61M + повторное 11,22M; фикс+повтор = 3,35x первого, полный дифф — 11,22M.
- [M не предсказывает цену: модуль ~2,1–2,9M, интеграция ~4,9–6,7M, S ~1,9M](facts/013-size-m-two-clusters.md) — 10 замеров `M`, разброс 3,25x; прогноз шагов занижен на 7–57%, шаг стоит 58–113k.
- [Прерывание EXECUTE оплачивается дважды: 3,57M выброшено, задача начата заново](facts/014-interrupted-execute-double-cost.md) — T-006: 8,47M вместо 4,90M + 1,32M ANALYZE; вынужденное дробление T-009 было верным (12,31M).
- [Bash вместо read/edit: 42–57 bash-вызовов, 2–33 read и 5,6–6,7M на задачу](facts/015-bash-reads-and-patches.md) — T-009/T-019 читали `cat`, патчили `python3`; 9 «правок» скрывали 16+ мест; гейты 11–18 прогонов.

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

## Скилы

- [git-sandbox](../skills/git-sandbox/SKILL.md) — первый bash `env | grep '^GIT_'`, git только через `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0`, read-only без git.
- [intake](../skills/intake/SKILL.md) — уточнение заявки до оформления в задачу; актуальный контекст: диктовка voice/text, ASR/LLM, pending и retention уже есть, следующий — T-010.
- [spec-acceptance-check](../skills/spec-acceptance-check/SKILL.md) — проверка markdown-артефактов specs по критериям приёмки без запуска приложения.
- [cycle-cost-audit](../skills/cycle-cost-audit/SKILL.md) — расход цикла по DSH-сессиям: bash-правки, прерывания, бюджет по классу задачи и раундам ревью.
- [pg-mem-testing](../skills/pg-mem-testing/SKILL.md) — тесты миграций и репозиториев на pg-mem без сети и живого Postgres.
- [review-followup](../skills/review-followup/SKILL.md) — сохранить замечания APPROVE/ISSUES; ISSUES→фикс→повторное ревью; чек-лист в `facts/011`.
- [review-scope](../skills/review-scope/SKILL.md) — scope ревью: `git add -N` после каждой задачи, untracked-файлы, служебные правки `specs/`.
- [review-rounds](../skills/review-rounds/SKILL.md) — один полный дифф и один фикс: self-review по 011, бюджет ревью по диффу/раундам, не платить второй полный раунд.
- [code-gates](../skills/code-gates/SKILL.md) — точечные тесты, один финальный lint/test/build, группировка правок, без лишних переустановок и 18 прогонов.
- [edit-batching](../skills/edit-batching/SKILL.md) — 2–4 write/edit на файл вместо 30+; не читать `cat` и не патчить `python3` по одному файлу.
