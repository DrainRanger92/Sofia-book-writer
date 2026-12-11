# Память приложения

Индекс фактов, решений и скилов, которые агенты выносят из циклов. Запись ведёт
аналитик на этапе LEARN: один файл — одна тема, одна строка в индексе.

## Факты

- [Оценка M не предсказывает расход: 311k токенов на 147 строк документа](facts/001-size-m-calibration.md) — калибровочная таблица размеров; у S/M/L нет числового бюджета.
- [Проверка съедает ~75% стоимости цикла](facts/002-verification-dominates-cost.md) — написание ~20%, самопроверка и среда — остальное.
- [Git в сессии агента падает из-за GIT_CONFIG_COUNT без GIT_CONFIG_KEY_0](facts/003-git-config-env.md) — обход: `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0`.
- [Read-only ревьюер не видит рабочую копию](facts/004-reviewer-read-only.md) — bash не читает `/workspace`, работают `read`/`glob` и diffstat.
- [Неблокирующие замечания ревью теряются при APPROVE](facts/005-review-remarks-lost-on-approve.md) — три замечания T-001 не попали в артефакты `specs/`.

## Решения

- [ADR-001: Telegram — единственный канал MVP](decisions/001-telegram-only-channel.md) — экспорт Markdown/DOCX, редактор вне бота.
- [ADR-002: стек выбирает спека 002 после vision](decisions/002-stack-after-vision.md) — в первом инкременте кода и зависимостей нет.
- [ADR-003: ревью в read-only опирается на diffstat, scope доказывают гейты](decisions/003-review-under-read-only.md) — git в ревью не запускать.

## Скилы

- [git-sandbox](../skills/git-sandbox/SKILL.md) — как проверять рабочую копию и запускать git в агентской сессии.
- [spec-acceptance-check](../skills/spec-acceptance-check/SKILL.md) — проверка markdown-артефактов specs по критериям приёмки без запуска приложения.
