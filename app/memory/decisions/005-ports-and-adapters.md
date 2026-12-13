# ADR-005: Порты и адаптеры — домен не знает Telegram и Postgres

- Статус: принято
- Дата: 2026-12-11
- Источник: `specs/002-mvp/plan.md` §3, задачи T-003/T-004, `app/AGENTS.md`
- **Обновление (T-017, цикл 25):** `adapters/telegram/callback-data.ts` и
  `keyboards.ts` удалены, callback-меню в боте больше нет (ADR-029); порт
  `MessagingPort` расширен `InlineButton.webAppUrl` и `setMenuButton`, бот —
  только вход в TMA и голосовой fallback. Инварианты ниже (владелец из update,
  недоверенный payload, валидация в сервисе) остаются для всех входов.

## Контекст

Внешних границ у приложения много: Telegram, Gemini ASR, Gemini LLM, Groq,
Postgres, файловое хранилище, будущий веб-кабинет. Тесты обязаны идти без сети,
токенов и живого Postgres, а сценарии не должны зависеть от типов grammY или
`pg`. Иначе каждая новая команда тянет за собой SDK, моки становятся
хрупкими, а провайдера нельзя заменить без правок бизнес-логики.

## Решение

- Telegram-адаптер только нормализует update в `IncomingEvent` (автор, текст,
  голос, callback) и вызывает роутер; ответы идут через `MessagingPort`.
- `services/router` и доменные сервисы не импортируют grammY, `pg` и `fetch`;
  они работают через порты `repositories`, `MessagingPort`, `AsrPort`,
  `LlmPort`, `Clock`.
- grammY живёт только в `src/adapters/telegram/` (`bot.ts`, `update.ts`,
  `messaging.ts`, `texts.ts`, `keyboards.ts`, `callback-data.ts`); русские
  тексты — в одном модуле, без литералов по коду.
- Callback-данные недоверенные: формат `book:switch:<uuid>`, `ch:sel|up|dn:<uuid>`
  и `menu:*` разбирается и валидируется в `callback-data.ts` с лимитом Telegram
  64 байта; неизвестный/подделанный payload считается устаревшей кнопкой, а
  владелец всегда берётся из update, а не из payload.
- Ошибки адаптеров переводятся в типизированные ошибки домена
  (`NotFoundError`, `ValidationError`, будущие `TranscriptionError`/
  `PlanningError`); внешние ответы не попадают в логи без маскирования.

## Последствия

- Сценарии тестируются на фейковом `MessagingPort` и `pg-mem` — без токена и
  сети; это уже доказано тестами T-004.
- Провайдера ASR/LLM можно заменить адаптером, не меняя сценарии диктовки и
  правок.
- Появляется маппинг «update → IncomingEvent» и обратный «ответ → Bot API»:
  больше кода, но граница проверяема типами.
- Нельзя использовать middleware grammY в бизнес-логике; всё, что нужно
  сценарию, должно быть в `IncomingEvent`.
- Будущий веб-кабинет обязан повторить контракт `IncomingEvent`/`MessagingPort`
  или добавить второй адаптер, а не звать сервисы напрямую из HTTP-слоя.
