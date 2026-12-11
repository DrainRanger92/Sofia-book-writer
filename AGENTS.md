# Правила для всех агентов aidevteam

- Проект: **Sofia-book-writer** (София). Vision и текущее понимание продукта —
  `specs/product.md`; стек и структура приложения фиксируются после проработки
  vision, а не до неё.
- AI-native SDLC. Оркестратор — `orchestrator/` (Python-пакет aidevteam),
  бэкенд агентов — DSH (headless-профиль), роли — оверлеи `dsh/roles/`.
  Артефакты — `specs/` (Spec Kit: spec → plan → tasks), приложение — `app/`.
- Модель всех ролей — `opencode-go/deepseek-v4.1-flash` с дефолтным effort
  (`aidevteam.toml`); маршрут через подписку opencode-go описан в `dsh/roles/*.yml`.
- ЗАЩИЩЕНО (менять только в задачах типа `sdlc:`): `orchestrator/`, `dsh/`,
  `docker/`, `aidevteam.toml`, файл `aidevteam` в корне.
- Статусы задач в `specs/*/tasks.md` меняет только оркестратор. Не переводите
  задачи в done самостоятельно.
- Формат задач: `### T-NNN: название`, поля `- тип: app|sdlc`, `- статус: pending|done`,
  `- зависит: …`, `- размер: S|M|L`, секции `**Описание**` и
  `**Критерии приёмки**` (чекбоксы).
- Черновики: `specs/inbox/D-NNN-*.md` (frontmatter id/title/status,
  `## Описание`, `## Открытые вопросы` с `- [ ] …`).
- Память приложения: перед работой над `app/` читайте `app/AGENTS.md`,
  `app/memory/MEMORY.md` и применимые скилы `app/skills/*/SKILL.md`.
- Секреты (ключ API, токены) — только через env и `.env`; в код, фикстуры,
  спеки и коммиты они не попадают.
- Коммиты не делаете — коммитит оркестратор.
