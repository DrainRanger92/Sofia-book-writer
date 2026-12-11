# Память приложения

Индекс фактов, решений и скилов, которые агенты выносят из циклов. Запись ведёт
аналитик на этапе LEARN: один файл — одна тема, одна строка в индексе.

## Факты

- [Оценка M не предсказывает расход: 0,3–5,0M токенов на задачу](facts/001-size-m-calibration.md) — калибровка по 5 задачам, полный день 41,5M; у S/M/L нет бюджета, считать шаги/файлы.
- [Проверка — крупнейшая статья расхода: 33–75% стоимости цикла](facts/002-verification-dominates-cost.md) — ревью 4 задач 10,8M; каждый прогон гейтов ~60–120k.
- [Git в сессии агента падает из-за GIT_CONFIG_COUNT без GIT_CONFIG_KEY_0](facts/003-git-config-env.md) — повторяется; снимать `GIT_CONFIG_*` первым же вызовом.
- [Read-only ревьюер не видит рабочую копию](facts/004-reviewer-read-only.md) — `read`/`glob`/`grep` работают; bash-пробы среды всё ещё 28% ревью.
- [Неблокирующие замечания ревью теряются при APPROVE](facts/005-review-remarks-lost-on-approve.md) — уже дважды (3+6 пунктов); переносить в `specs/inbox/`.
- [journal не хранит токены при DSH: расход считай по DSH-сессиям](facts/006-orchestrator-usage-not-in-journal.md) — `usage.tokens` структурно 0; методика в скиле.
- [pg-mem не знает `btrim`/`char_length` и ложно падает на повторном `create table`](facts/007-pg-mem-limits.md) — helper с `registerFunction` и `noAstCoverageCheck`.
- [diffstat не видит новые файлы: перед ревью нужен `git add -N`](facts/008-diffstat-untracked-files.md) — иначе scope не доказан, ревью идёт чтением.
- [product.md — только vision: ограничения и метрики живут в spec 002](facts/009-product-md-is-vision-only.md) — не искать там TTL/язык/лимиты и не возвращать удалённые разделы.

## Решения

- [ADR-001: Telegram — единственный канал MVP](decisions/001-telegram-only-channel.md) — экспорт Markdown/DOCX, редактор вне бота.
- [ADR-002: стек выбирает спека 002 после vision](decisions/002-stack-after-vision.md) — в первом инкременте кода и зависимостей нет.
- [ADR-003: ревью в read-only опирается на diffstat, scope доказывают гейты](decisions/003-review-under-read-only.md) — git в ревью не запускать.
- [ADR-004: стек MVP — Node 22 + TypeScript + grammY + Postgres без ORM](decisions/004-stack-node-grammy-postgres.md) — SQL-миграции, `pg-mem`, адаптеры провайдеров.
- [ADR-005: порты и адаптеры — домен не знает Telegram и Postgres](decisions/005-ports-and-adapters.md) — `IncomingEvent`, `MessagingPort`, grammY только в адаптере.
- [ADR-006: владелец — первый аргумент репозитория, активный выбор — в БД](decisions/006-owner-first-and-active-state.md) — изоляция в контракте, settings вместо памяти процесса.

## Скилы

- [git-sandbox](../skills/git-sandbox/SKILL.md) — как проверять рабочую копию и запускать git в агентской сессии.
- [intake](../skills/intake/SKILL.md) — уточнение заявки до оформления в задачу; актуальный контекст проекта.
- [spec-acceptance-check](../skills/spec-acceptance-check/SKILL.md) — проверка markdown-артефактов specs по критериям приёмки без запуска приложения.
- [cycle-cost-audit](../skills/cycle-cost-audit/SKILL.md) — расход цикла по DSH-сессиям и сравнение с размерами задач.
- [pg-mem-testing](../skills/pg-mem-testing/SKILL.md) — тесты миграций и репозиториев на pg-mem без сети и живого Postgres.
- [review-followup](../skills/review-followup/SKILL.md) — как сохранить неблокирующие замечания ревью в specs/inbox или бэклог.
- [code-gates](../skills/code-gates/SKILL.md) — точечные тесты, один финальный lint/test/build, без лишних переустановок.
