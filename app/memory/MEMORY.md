# Память приложения

Индекс фактов, решений и скилов, которые агенты выносят из циклов. Запись ведёт
аналитик на этапе LEARN: один файл — одна тема, одна строка в индексе.

## Факты

- [Оценка M систематически занижена: 2,7–5,5M на разработку и ~2,6M на ревью](facts/001-size-m-calibration.md) — 5 кодовых задач с меткой M; T-005 5,54M/67 шагов/35 edit — это L; бюджет 4,5–5,5M dev + 2,6M review, решают шаги и правки.
- [Проверка — крупнейшая статья расхода: 32–75% стоимости цикла](facts/002-verification-dominates-cost.md) — ревью T-005 2,60M; пакет из 4 задач не дешевле на задачу (2,71M против 2,60M).
- [Git в сессии агента падает из-за GIT_CONFIG_COUNT без GIT_CONFIG_KEY_0](facts/003-git-config-env.md) — повторилось в цикле 4; первый bash — `env | grep '^GIT_'`, затем `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`.
- [Read-only ревьюер не видит рабочую копию](facts/004-reviewer-read-only.md) — bash-только шаги 9,7% (было 28,1%), но первые шаги всё ещё на `ls`/`git`; начинать с `read`/`glob`.
- [Неблокирующие замечания ревью теряются при APPROVE (трижды)](facts/005-review-remarks-lost-on-approve.md) — 3+6+9 пунктов, 13 актуальных; LEARN не может писать inbox, следующий ANALYZE пропускается — нужен факт-чеклист.
- [journal не хранит токены при DSH: расход считай по DSH-сессиям](facts/006-orchestrator-usage-not-in-journal.md) — три записи, `usage.tokens` структурно 0; методика в скиле.
- [pg-mem не знает `btrim`/`char_length` и ложно падает на повторном `create table`](facts/007-pg-mem-limits.md) — helper с `registerFunction` и `noAstCoverageCheck`.
- [diffstat не видит новые файлы: перед ревью нужен `git add -N`](facts/008-diffstat-untracked-files.md) — повторилось в цикле 4 (`chapter-router.test.ts`); иначе scope не доказан, ревью идёт чтением.
- [product.md — только vision: ограничения и метрики живут в spec 002](facts/009-product-md-is-vision-only.md) — не искать там TTL/язык/лимиты и не возвращать удалённые разделы.
- [Один цикл = одна задача из бэклога: ревью и ретро платятся на каждую](facts/010-cycle-one-task-and-learn-overhead.md) — T-005: 8,14M dev+ревью, ретро 13,85M, цикл ≥21,99M; остаток T-006…T-017 (9 M + 3 S) ≈100–250M, реалистично ~180M.
- [Бэклог неблокирующих замечаний ревью циклов 3–4: 13 пунктов](facts/011-review-remarks-backlog.md) — ни один не попал в specs; чек-лист для ANALYZE/T-010/T-011 и отдельной чистки UI.

## Решения

- [ADR-001: Telegram — единственный канал MVP](decisions/001-telegram-only-channel.md) — экспорт Markdown/DOCX, редактор вне бота.
- [ADR-002: стек выбирает спека 002 после vision](decisions/002-stack-after-vision.md) — в первом инкременте кода и зависимостей нет.
- [ADR-003: ревью в read-only опирается на diffstat, scope доказывают гейты](decisions/003-review-under-read-only.md) — git в ревью не запускать.
- [ADR-004: стек MVP — Node 22 + TypeScript + grammY + Postgres без ORM](decisions/004-stack-node-grammy-postgres.md) — SQL-миграции, `pg-mem`, адаптеры провайдеров.
- [ADR-005: порты и адаптеры — домен не знает Telegram и Postgres](decisions/005-ports-and-adapters.md) — `IncomingEvent`, `MessagingPort`, callback `book:switch`/`ch:*`, grammY только в адаптере.
- [ADR-006: владелец — первый аргумент репозитория, активный выбор — в БД](decisions/006-owner-first-and-active-state.md) — изоляция в контракте, settings вместо памяти процесса.
- [ADR-007: главы — плотный порядок, активная глава в `book_settings`](decisions/007-chapter-order-and-active-state.md) — `position` 0..N-1, принадлежность книге проверяется, callbacks `ch:sel|up|dn`.

## Скилы

- [git-sandbox](../skills/git-sandbox/SKILL.md) — первый bash `env | grep '^GIT_'`, git только через `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0`, read-only без git.
- [intake](../skills/intake/SKILL.md) — уточнение заявки до оформления в задачу; актуальный контекст: книги и главы уже есть, бэклог T-006…T-017.
- [spec-acceptance-check](../skills/spec-acceptance-check/SKILL.md) — проверка markdown-артефактов specs по критериям приёмки без запуска приложения.
- [cycle-cost-audit](../skills/cycle-cost-audit/SKILL.md) — расход цикла по DSH-сессиям, включая ретро и режим «одна задача на цикл».
- [pg-mem-testing](../skills/pg-mem-testing/SKILL.md) — тесты миграций и репозиториев на pg-mem без сети и живого Postgres.
- [review-followup](../skills/review-followup/SKILL.md) — сохранить замечания APPROVE в inbox/бэклог; в LEARN — чек-лист в `facts/011`.
- [review-scope](../skills/review-scope/SKILL.md) — подготовка scope ревью: `git add -N`, untracked-файлы, служебные правки `tasks.md`.
- [code-gates](../skills/code-gates/SKILL.md) — точечные тесты, один финальный lint/test/build, группировка правок, без лишних переустановок.
- [edit-batching](../skills/edit-batching/SKILL.md) — 2–4 write/edit на файл вместо 30+ мелких edit; T-005: 35 edit → 5,54M.
