# Приложение Sofia-book-writer

Стек зафиксирован в `specs/002-mvp/plan.md` (§2–§3). Сейчас в приложении есть
каркас с health-сервером, Postgres-схема и книги, а также Telegram-бот с
командами книг и глав (T-001…T-005). Диктовка, правки и экспорт добавляют
следующие задачи (T-006…T-017).

## Стек

| Слой | Выбор |
| --- | --- |
| Runtime | Node.js 22 LTS, ESM (`"type": "module"`, `engines.node >= 22`) |
| Язык | TypeScript 5.x, `strict: true`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` |
| Telegram | `grammY` 1.x, long polling (T-004); адаптер — `src/adapters/telegram/` |
| Хранилище | Postgres 16+, `pg` (node-postgres), SQL-миграции в `src/db/migrations` |
| Валидация | `zod` — env и JSON-планы правок |
| Тесты | Vitest (`vitest run`), без сети, токенов, `.env` и живого Postgres |
| Dev | `tsx` — запуск TS без сборки; `npm run build` → `dist/` |
| Линт | `tsc --noEmit`; отдельного eslint в MVP нет |

Зависимости фиксируются в `package-lock.json` (`npm ci` в чистой среде).
Нативные модули не используются.

## Структура `src/`

```
src/
  index.ts            # запуск: .env, конфиг, миграции, health, SIGINT/SIGTERM
  config.ts           # env → типизированный Config через zod, без вывода секретов
  env-file.ts         # чтение app/.env, если файл есть
  logging.ts          # структурные JSON-логи без секретов; describeError маскирует URL
  shutdown.ts         # закрытие HTTP-сервера, пула и long polling по сигналу
  http/health.ts      # GET /health → 200 {"status":"ok",...,"db":"ok|unknown"}
  db/pool.ts          # пул pg, TLS по DATABASE_SSL, closePool
  db/migrator.ts      # идемпотентный раннер SQL-миграций
  db/migrations/*.sql # схема: один файл = одна версия
  db/query.ts         # Queryable: общий контракт pg.Pool и pg-mem, мапперы строк
  db/repositories/    # Postgres-репозитории: authors, books, chapters, index
  domain/types.ts     # Author, Book, Chapter, IncomingEvent, структура и пустые состояния
  domain/errors.ts    # NotFoundError, ValidationError без чужих данных в тексте
  domain/title.ts     # нормализация названий книг и глав (1…200 символов)
  domain/word-count.ts# объём главы в словах, итог по книге
  ports/repositories.ts # контракты репозиториев: ownerId первым аргументом
  ports/messaging.ts  # MessagingPort и клавиатуры; внешние ответы бота
  services/authors.ts # ensureAuthor по telegram_id, обновление профиля
  services/books.ts   # создание/список/переключение/удаление книг
  services/chapters.ts# главы, перестановка, активная глава, структура с объёмом
  services/router.ts  # команды, текст, callbacks: IncomingEvent → MessagingPort
  startup.ts          # planStartup: bot (токен + DATABASE_URL) или health-only
  adapters/telegram/
    bot.ts            # Bot, long polling, dispatch update без бизнес-логики
    update.ts         # update grammY → IncomingEvent, без сети
    messaging.ts      # MessagingPort поверх Bot API (send/edit/callback/file)
    texts.ts          # все русские тексты интерфейса
    keyboards.ts      # главное меню, кнопки книг и глав (выбор, выше/ниже)
    callback-data.ts  # book:switch:<uuid>, ch:sel|up|dn:<uuid>, menu:*; лимит 64 байта
scripts/
  migrate.ts          # npm run migrate
  copy-migrations.mjs # копирует SQL в dist при сборке
```

Дальше по плану (T-006…T-017): `adapters/` (gemini, groq, audio, export),
`services/` (dictation, edits, export, retention), `scripts/latency-report.ts`.
Тесты — в `test/` (`*.test.ts`).

## Команды

```sh
npm ci            # установка по package-lock.json
npm run dev       # tsx src/index.ts; health на APP_PORT → PORT → 3000
npm run build     # tsc -p tsconfig.build.json + копия SQL в dist/
npm start         # node dist/index.js (после build)
npm test          # vitest run: без сети, токенов и .env
npm run lint      # tsc --noEmit
npm run migrate   # применить миграции (нужен DATABASE_URL)
```

- `npm run dev` без `TELEGRAM_BOT_TOKEN` и `DATABASE_URL` работает в режиме
  health-only: `GET /health` отвечает 200 с JSON `status: "ok"`; это smoke-гейт.
- Long polling запускается, только когда заданы и `TELEGRAM_BOT_TOKEN`, и
  `DATABASE_URL` (миграции применяются до старта health-сервера). При одном
  токене или одной базе приложение остаётся health-only и пишет предупреждение.
- Бот: `/start` (автор + главное меню), `/help`, `/book_new Название`,
  `/books`, `/book_switch Название|номер`; список и переключение также доступны
  inline-кнопками, а название книги можно отправить текстом. Главы активной
  книги: `/chapter_new Название`, `/chapters`, `/structure`,
  `/chapter_switch Название|номер`, `/chapter_rename Новое название`,
  `/chapter_up`, `/chapter_down`; выбор главы и перестановка «выше/ниже» —
  кнопками. Без активной книги или главы команды отвечают подсказкой, а не
  ошибкой.
- `APP_PORT` приоритетнее `PORT`; при отсутствии обоих используется 3000. Хост —
  `127.0.0.1`.
- По `SIGTERM`/`SIGINT` сервер закрывается, приложение завершается с кодом 0
  (не дольше 5 секунд). Логи — JSON в stdout/stderr.
- `.env` читается только если файл существует; в репозитории его нет. Шаблон —
  `.env.example` с именами и пустыми значениями.
- При `DATABASE_URL` приложение до старта health-сервера применяет миграции и
  держит пул `pg`; `/health` показывает `db: "ok"`. Без переменной — health-only
  и `db: "unknown"`. Пул закрывается по `SIGTERM`/`SIGINT` вместе с сервером.
- `npm run migrate` идемпотентен: каждая миграция идёт в транзакции, версия
  пишется в `schema_migrations`; без `DATABASE_URL` — код 1 и сообщение без
  значения переменной.
- `DATABASE_SSL=require` включает TLS для облачного Postgres (managed-провайдеры
  часто используют свой CA, поэтому `rejectUnauthorized: false`); по умолчанию
  (`disable`) локальный Postgres работает без TLS.
- SQL-миграции (`src/db/migrations/NNN_name.sql`) не содержат секретов и
  реальных данных; UUID генерирует приложение. `npm run build` копирует SQL в
  `dist/db/migrations`, чтобы `npm start` тоже применял миграции.
- `books.owner_id` — единственный источник владельца (`NOT NULL`, каскад от
  `authors`); главы/фрагменты/правки связаны через книгу и главу, аудио,
  отложенные расшифровки и метрики — через `author_id`.
- Callback-данные недоверенные: формат `book:switch:<uuid>`, `ch:sel|up|dn:<uuid>`
  (плюс `menu:*`) разбирается и валидируется в `callback-data.ts`, лимит
  Telegram — 64 байта. Владелец всегда берётся из update
  (`IncomingEvent.author`), объект проверяется запросом с `ownerId`, а глава —
  ещё и принадлежностью активной книге; чужой/устаревший и несуществующий UUID
  дают одинаковое «Книга не найдена.» / «Глава не найдена.» без названий и id.
  В логи не попадают токен, текст сообщения и содержимое callback.

## Правила

- Секреты и ключи — только через env / локальный `.env`; в код, тесты, фикстуры,
  логи и коммиты не попадают. `.env` в `.gitignore`; в репозитории только
  `.env.example` без значений.
- `src/config.ts` — единственная точка чтения env. Ошибки конфига называют
  переменную и правило, но не печатают значение (включая строку подключения).
- Внешние вызовы (Telegram, LLM/ASR, хранилище) держать за адаптерами и мокать
  в тестах: гейты цикла и `npm test` работают без сети и без токенов.
  Сценарии и доменные сервисы не импортируют grammY, `pg` и `fetch`: роутер
  получает `IncomingEvent` и отвечает через `MessagingPort`, grammY живёт только
  в `adapters/telegram/` и не содержит бизнес-логики.
- Тесты не ходят во внешнюю сеть и не требуют токенов, `.env` или живого
  Postgres: SQL проверяется на `pg-mem`, внешние порты заменяются фейками.
  Health-сервер в тестах поднимается на loopback и закрывается после проверки;
  тесты с `TEST_DATABASE_URL` — opt-in.
- Тесты лежат в `test/` (`*.test.ts`) рядом с кодом; каждый тест закрывает свои
  серверы, пулы и временные каталоги. Сценарии бота проверяются фейковым
  `MessagingPort` (`test/helpers/messaging.ts`) на `pg-mem` — без сети и токена.
- Изоляция по владельцу: методы репозиториев книг и глав принимают `ownerId`
  первым аргументом, включая чтение по UUID; метода «получить по одному id»
  в контракте нет. Чужой или несуществующий объект даёт `null`/`false`, сервис
  переводит это в `NotFoundError` с одинаковым текстом, не раскрывая чужие
  данные. Контракт проверяется тестом `test/repository-ports.test.ts`.
- Активные книга/глава хранятся в `author_settings.active_book_id` /
  `book_settings.active_chapter_id`, а не в памяти процесса: выбор переживает
  перезапуск, а `on delete set null` сбрасывает его при удалении.
- Пустые состояния (нет книг, нет активной книги, нет глав) — явный результат
  сервиса (`null`, `[]`, `activeBookId: null`, `{ kind: "no-active-book" }`),
  а не исключение. `NotFoundError` — только для чужого/неизвестного id.
- Объём главы — `domain/word-count.ts`: слово = разделённый пробелами токен с
  буквой или цифрой; структура книги считает слова по `chapters.text`.
- Статусы задач в `specs/*/tasks.md` меняет только оркестратор.
- Коммиты делает оркестратор, не агенты.
