# Приложение Sofia-book-writer

Стек зафиксирован в `specs/002-mvp/plan.md` (§2–§3). Сейчас в приложении есть
каркас с health-сервером, Postgres-схема и книги, а также Telegram-бот с
командами книг и глав (T-001…T-005). Диктовка, аудио, отложенная расшифровка,
правки с подтверждением и отмена последней правки уже в коде (T-006…T-011,
T-018, T-019); экспорт книги и главы в Markdown (T-012) и DOCX (T-013) с
отправкой файла в чат подключён к боту меню `/export` (T-014); аудит изоляции по
владельцу выполнен (T-015), дальше метрики и финальная документация (T-016…T-017).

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
  index.ts            # запуск: .env, конфиг, миграции, health, retention, SIGINT/SIGTERM
  config.ts           # env → типизированный Config через zod, без вывода секретов
  env-file.ts         # чтение app/.env, если файл есть
  logging.ts          # структурные JSON-логи без секретов; describeError маскирует URL
  shutdown.ts         # закрытие HTTP-сервера, пула и long polling по сигналу
  http/health.ts      # GET /health → 200 {"status":"ok",...,"db":"ok|unknown"}
  db/pool.ts          # пул pg, TLS по DATABASE_SSL, closePool
  db/migrator.ts      # идемпотентный раннер SQL-миграций
  db/migrations/*.sql # схема: один файл = одна версия
  db/query.ts         # Queryable: общий контракт pg.Pool и pg-mem, мапперы строк
  db/transaction.ts   # createTransactionRunner: begin/commit/rollback на соединении
  db/repositories/    # Postgres-репозитории: authors, books, chapters, audio-files
                      # (+ retention), dictation (fragments, runs), edits,
                      # pending-dictations, index
  domain/types.ts     # Author, Book, Chapter, Edit, IncomingEvent, структура и пустые состояния
  domain/errors.ts    # NotFoundError, ValidationError, TranscriptionError, PlanningError без чужих данных
  domain/edit-plan.ts # схема EditPlan (zod), детерминированное применение операций, baseHash
  domain/dictation.ts # склейка фрагментов, статусы прогонов, pending и TTL
  domain/title.ts     # нормализация названий книг и глав (1…200 символов)
  domain/word-count.ts# объём главы в словах, итог по книге
  domain/audio.ts     # лимит 600 с, TTL, расширение файла, доступность аудио
  ports/repositories.ts # контракты репозиториев: ownerId первым аргументом
  ports/transaction.ts # SqlExecutor и TransactionRunner: одна транзакция операции
  ports/messaging.ts  # MessagingPort и клавиатуры; внешние ответы бота
  ports/audio.ts      # AudioStoragePort: сохранить/удалить исходное аудио
  ports/asr.ts        # AsrPort: аудио + MIME → текст расшифровки; ASR_LANGUAGE
  ports/llm.ts        # LlmPort: formatTranscript и planEdit → EditPlan; переэкспорт типов
  ports/export.ts     # ExportStoragePort: временный файл экспорта
  services/authors.ts # ensureAuthor по telegram_id, обновление профиля
  services/books.ts   # создание/список/переключение/удаление книг
  services/chapters.ts# главы, перестановка, активная глава, структура с объёмом
  services/audio.ts   # доступность аудио по TTL для ASR (T-007)
  services/retention.ts # часовая очистка аудио по TTL: cleanup и планировщик
  services/intake.ts  # вход голоса и текста: лимит, скачивание, запись, TTL
  services/dictation.ts # сквозной сценарий: ASR/LLM → конец активной главы, метрики
  services/edits.ts   # правки: режим /edit с TTL, план, подтверждение, отказ, /undo
  services/export.ts  # экспорт книги/главы в Markdown/DOCX: формат из callback
                      # проверяется isExportFormat, рендер, файл, sendDocument, очистка
  services/router.ts  # команды, текст, callbacks: IncomingEvent → MessagingPort
  startup.ts          # planStartup: bot (токен + DATABASE_URL) или health-only
  adapters/audio/
    store.ts          # AUDIO_DIR, имена UUID, файлы 0600, каталог 0700
  adapters/export/
    common.ts         # заголовки, нормализация текста, слаг и имя файла для форматов
    markdown.ts       # чистый рендерер Markdown: `# Книга`/`## Глава`, имя файла
    docx.ts           # чистый рендерер DOCX через `docx`: Heading1/2, абзацы, MIME/имя
    renderers.ts      # ExportRenderer, ExportFormat, реестр markdown/docx
    store.ts          # EXPORT_DIR, временный файл 0600, каталог 0700, удаление
  adapters/asr.ts     # ASR: Gemini + один повтор по бюджету p95 + fallback Groq
  adapters/asr-http.ts # ASR-исходы попытки поверх общих HTTP-хелперов
  adapters/http.ts    # общие для ASR/LLM: fetch с таймаутом, классификация 429/5xx, JSON
  adapters/llm.ts     # LLM: Gemini + валидация плана zod + один повтор по бюджету p95
  adapters/gemini/
    asr.ts            # Gemini Transcribe 1: inline-аудио, ru-RU, ключ в заголовке
    llm.ts            # Gemini 4 Hydrogen: generateContent, responseSchema, ключ в заголовке
    prompts.ts        # русские промпты форматирования/правки и схема ответа
  adapters/groq/
    asr.ts            # Groq whisper-large-v3-turbo: multipart, fallback ASR
  adapters/telegram/
    bot.ts            # Bot, long polling, dispatch update без бизнес-логики
    update.ts         # update grammY → IncomingEvent, без сети
    messaging.ts      # MessagingPort поверх Bot API (send/edit/callback/file)
    texts.ts          # все русские тексты интерфейса (включая шаги меню экспорта)
    keyboards.ts      # главное меню, книги/главы, экспорт, решение по правке
    callback-data.ts  # book:switch, ch:sel|up|dn, edit:confirm|cancel, menu:*, exp:*;
                      # строгий разбор, метки формата в Map, лимит 64 байта
scripts/
  migrate.ts          # npm run migrate
  copy-migrations.mjs # копирует SQL в dist при сборке
```

Аудит изоляции выполнен (T-015), тесты — в `test/` (`*.test.ts`). Дальше по
плану (T-016…T-017): сквозной сценарий на моках с отчётом p95, финальная
документация и пилот.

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
- Экспорт: `/export` (или кнопка «📤 Экспорт») — пошаговое меню кнопками:
  книга владельца → «вся книга» или «глава» → Markdown или DOCX. Активная книга
  и глава не нужны: цель задаётся в меню, файл с актуальным содержимым уходит в
  чат. На каждом шаге книга/глава читаются с `ownerId`; «❌ Отмена» есть на
  каждом шаге и завершает сценарий без файла и без изменения данных. Чужой или
  неизвестный id даёт «Книга не найдена.»/«Глава не найдена.» без названий.
- Правка активной главы: `/edit` без аргумента (или кнопка «✏️ Правка голосом»)
  переводит следующее голосовое в режим инструкции, `/edit <текст>` обрабатывает
  текстовую инструкцию сразу, обычное голосовое остаётся диктовкой. Ожидание
  режима живёт в памяти процесса 5 минут и сбрасывается после обработки.
  Бот показывает `summary`, предпросмотр затронутого абзаца/порядка и кнопки
  «✅ Подтвердить»/«❌ Отмена»; текст главы меняется только после подтверждения.
  `/undo` отменяет последнюю применённую правку активной главы: восстанавливает
  `before_text`, ставит `undone` и `undone_at`; повторный `/undo` отвечает
  «нечего отменять», а если после правки была диктовка или другая правка —
  «глава изменилась» и текст остаётся новым.
- Голосовое ≤ 600 с скачивается через `MessagingPort.downloadFile`, сохраняется
  в `AUDIO_DIR` (по умолчанию `./data/audio`) с правами 0600 и регистрируется в
  `audio_files` с `expires_at = получение + AUDIO_TTL_HOURS` (24 ч). Голосовое
  601 с и больше, файл больше лимита Bot API (20 МБ), отсутствующий `file_id` и
  ошибка/пустой ответ скачивания дают русское сообщение без файла и записи.
  Дальше голос и обычный текст ведёт `services/dictation.ts`: ASR →
  LLM-форматирование (голос) или LLM-нормализация (текст), результат
  дописывается в конец активной главы активной книги владельца. Если активной
  книги или главы нет, отформатированный текст сохраняется в `pending_dictations`
  до выбора (`PENDING_TTL_MINUTES`), бот показывает книги или главы для выбора;
  текст применяется к выбранной главе один раз. Текст, совпавший с названием
  книги, по-прежнему переключает активную книгу.
- `APP_PORT` приоритетнее `PORT`; при отсутствии обоих используется 3000. Хост —
  `127.0.0.1`.
- По `SIGTERM`/`SIGINT` сервер закрывается, таймер очистки аудио снимается,
  приложение завершается с кодом 0 (не дольше 5 секунд). Логи — JSON в
  stdout/stderr.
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
- Callback-данные недоверенные: формат `book:switch:<uuid>`, `ch:sel|up|dn:<uuid>`,
  `edit:confirm|cancel:<uuid>`, `exp:b|wb|cl|c:<uuid>`, `exp:f:b|c:<uuid>:md|docx`
  и `menu:*`, `exp:x` разбирается и валидируется в `callback-data.ts`, лимит
  Telegram — 64 байта. Владелец всегда берётся из update
  (`IncomingEvent.author`), объект проверяется запросом с `ownerId`, а глава —
  ещё и принадлежностью активной книге; чужой/устаревший и несуществующий UUID
  дают одинаковое «Книга не найдена.» / «Глава не найдена.» без названий и id.
  Метка формата ищется в `Map`, поэтому ключи прототипа (`constructor`,
  `__proto__`, `toString`) не считаются форматом и дают «устаревшая кнопка».
  В логи не попадают токен, текст сообщения и содержимое callback.
- Правки (T-010): `edits` связывает главу и автора, хранит `instruction`,
  `plan` (jsonb), `before_text`, `base_hash` и статус. План создаёт
  `LlmPort.planEdit`, а `previewText`/`baseHash` пересчитывает сервис правок:
  доверять можно только операциям, прошедшим `zod`-схему. Подтверждение
  проверяет статус `proposed`, активную главу и SHA-256 текста: при
  несовпадении `base_hash` план не применяется, автор просит повторить правку.
  Отказ переводит правку в `rejected` и текст не меняет; применение
  переписывает `chapters.text` и ставит `applied` с `after_text`/`applied_at`.
  `EditRepository` ищет правку только через `books.owner_id`, поэтому чужой
  `edit_id` неотличим от несуществующего; callback `edit:confirm|cancel:<uuid>`
  не содержит владельца. Предпросмотр режется по операциям и укладывается в
  4096 символов Telegram; в логи идут только статусы, число операций и объёмы.
- Отмена правки (T-011): `/undo` находит последнюю применённую правку активной
  главы (более ранняя, перекрытая отменой, не выбирается) и восстанавливает
  `before_text`; статус становится `undone`, ставится `undone_at`. Отмена
  выполняется только если `chapters.text` всё ещё равен `after_text`: диктовка
  или другая правка после неё дают «глава изменилась», и новый текст остаётся.
  Повторный `/undo` отвечает «нечего отменять», повторное подтверждение уже
  применённой правки — «правка уже применена» и текст не меняет.
- Применение и отмена правки идут одной транзакцией (`db/transaction.ts`,
  `TransactionRunner`): активная глава блокируется `select ... for update`
  (`ChapterRepository.lockActiveChapter`), статус правки занимается условным
  update (`proposed → applied`, `applied → undone`), а текст меняется
  compare-and-set (`replaceTextIfCurrent`) — при ошибке БД или конфликте версии
  транзакция откатывается и текст остаётся прежним. `pg-mem` не умеет откат и
  блокировки по-настоящему, поэтому базовые сценарии проверяются на нём, а
  поведение транзакций на живом Postgres — opt-in тестом
  `test/edit-transaction-live.test.ts` (`TEST_DATABASE_URL`).
- Экспорт (T-012, T-013): `ExportService` читает книгу/главу только по
  `ownerId` и принимает формат `markdown` (по умолчанию) или `docx`; формат
  выбирается через `ExportRenderer` из `adapters/export/renderers.ts`, поэтому
  сервис не ветвится по формату. Markdown собирает чистый рендерер
  `adapters/export/markdown.ts` — `# Книга`, `## Глава`, текст в порядке
  `position` (для одной главы — `# Глава` и текст); DOCX — `adapters/export/docx.ts`
  поверх пакета `docx`: заголовок книги/главы — Heading 1, главы книги —
  Heading 2, абзацы разделяются пустой строкой, одиночный перевод строки
  остаётся мягким переносом. Общие правила заголовков, текста, слага и имени
  файла — `adapters/export/common.ts`: заголовки книги и глав схлопываются в
  одну строку, чтобы перевод строки в названии не создал поддельный заголовок.
  Имя файла — транслит-слаг названия и дата UTC (`moya-kniga-2026-02-14.md` или
  `.docx`), MIME — `text/markdown` либо
  `application/vnd.openxmlformats-officedocument.wordprocessingml.document`;
  отправка идёт через `MessagingPort.sendDocument`. Временный файл пишется в
  `EXPORT_DIR` (`./data/exports`, файл 0600, каталог 0700) и удаляется в
  `finally` после отправки и при её ошибке, поэтому мусора в каталоге не
  остаётся. Пустая книга (нет глав) даёт понятное сообщение без файла;
  чужая/неизвестная книга или глава — `NotFoundError` до создания файла и без
  раскрытия данных. В логах только тип экспорта, формат, число глав и объём, без
  названий и текста рукописи. Тесты — `test/export.test.ts` и
  `test/export-docx.test.ts` на `pg-mem`, фейковом `MessagingPort` и временном
  каталоге, без сети и токенов: DOCX распаковывается помощником
  `test/helpers/zip.ts` (ZIP на `node:zlib`), проверяются
  `[Content_Types].xml`, `_rels/.rels`, `word/document.xml`, well-formed XML,
  заголовки/текст, имя и MIME, очистка и изоляция. LibreOffice в автоматических
  гейтах не нужен: ручная проверка открытия Writer без предупреждения о
  повреждении описана в `app/README.md` и входит в пилотный чек-лист. Зависимость
  `docx` зафиксирована в `package-lock.json`.
- Меню экспорта (T-014): `/export` и кнопка «📤 Экспорт» показывают только книги
  владельца; шаги идут кнопками `exp:b` → `exp:wb`/`exp:cl` → `exp:c` →
  `exp:f`, и каждый шаг читает объект с `ownerId` (`chapters.getStructure` с
  явным `bookId` или `chapters.getChapter`), поэтому чужой/устаревший id даёт
  то же «не найдено» до раскрытия названий. Формат в callback — короткая метка
  `md`/`docx`; `ExportService` проверяет её через `isExportFormat` и на
  неизвестное значение бросает `ValidationError`, а не индексирует реестр
  рендереров. Активная книга и глава не требуются: цель задаётся в меню.
  «❌ Отмена» (`exp:x`) есть на каждом шаге и завершает сценарий без файла и без
  изменения данных. `exporter` и `createFileExportStorage(config.exportDir)`
  подключены в composition root (`src/index.ts`). Тесты —
  `test/export-router.test.ts` с настоящим `ExportService` поверх `pg-mem`,
  фейковым `MessagingPort` и временным каталогом: полный путь для книги и главы
  в обоих форматах, отмена на трёх шагах, подделанные callback двух авторов и
  пустая книга; сеть, токены и живой Postgres не нужны.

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
  ASR-адаптер проверяется фейковым `fetch` (`test/asr-adapter.test.ts`): сеть,
  ключи и `.env` для гейтов не нужны.
  Health-сервер в тестах поднимается на loopback и закрывается после проверки;
  тесты с `TEST_DATABASE_URL` — opt-in.
- Тесты лежат в `test/` (`*.test.ts`) рядом с кодом; каждый тест закрывает свои
  серверы, пулы и временные каталоги. Сценарии бота проверяются фейковым
  `MessagingPort` (`test/helpers/messaging.ts`) на `pg-mem` — без сети и токена.
- Изоляция по владельцу: методы репозиториев книг, глав и аудио принимают
  `ownerId` первым аргументом, включая чтение по UUID; метода «получить по
  одному id» в контракте нет. Чужой или несуществующий объект даёт `null`/
  `false`, сервис переводит это в одинаковый ответ, не раскрывая чужие
  данные. Контракт проверяется тестом `test/repository-ports.test.ts`.
- Аудит изоляции (T-015): `test/owner-isolation.test.ts` создаёт двух авторов с
  книгами, главами, текстом, применённой и предложенной правками, аудио,
  фрагментом, отложенной расшифровкой и метрикой и прогоняет чужие id через все
  команды, callbacks (включая оба шага формата экспорта), меню, правку и
  `/undo`, а также через публичные методы репозиториев и сервисов. После каждого
  шага сверяется снимок всех строк владельца: ответ — «не найдено» без названий,
  текста и id, данные не изменились, чужих файлов нет, временный `EXPORT_DIR`
  пуст. `test/schema-isolation.test.ts` на настоящей миграции проверяет
  `books.owner_id NOT NULL`, внешние ключи и каскады/`set null`, а также что
  каскад одного автора не трогает данные другого. Оба теста идут на `pg-mem`,
  без сети, токенов и живого Postgres.
- Активные книга/глава хранятся в `author_settings.active_book_id` /
  `book_settings.active_chapter_id`, а не в памяти процесса: выбор переживает
  перезапуск, а `on delete set null` сбрасывает его при удалении.
- Пустые состояния (нет книг, нет активной книги, нет глав) — явный результат
  сервиса (`null`, `[]`, `activeBookId: null`, `{ kind: "no-active-book" }`),
  а не исключение. `NotFoundError` — только для чужого/неизвестного id.
- Объём главы — `domain/word-count.ts`: слово = разделённый пробелами токен с
  буквой или цифрой; структура книги считает слова по `chapters.text`.
- Вход диктовки: лимиты (600 с и 20 МБ Bot API) проверяются до скачивания;
  файл и запись `audio_files` появляются вместе — при сбое записи на диск,
  `chmod` или регистрации сохранённый файл удаляется. Существующий `AUDIO_DIR`
  приводится к 0700, а не только создаваемый. В логи приёма идут только
  длительность, размер, статус и путь, без содержимого аудио/текста; аудио
  автору не отправляется.
- Аудио доступно для ASR только до `expires_at`: `services/dictation.ts`
  перед вызовом ASR проверяет файл через `services/audio.ts`
  (`getForTranscription`), поэтому истёкшая или помеченная `deleted_at` запись
  не используется даже до физического удаления; такой вход даёт
  `audio-unavailable` без вызова ASR/LLM.
- Retention (`services/retention.ts`): `cleanup()` выбирает записи с
  `expires_at <= now` и `deleted_at is null`, удаляет файл через
  `AudioStoragePort.remove`, затем ставит `deleted_at`; отсутствующий файл при
  повторе — не ошибка, поэтому повторный запуск безопасен. Сбой удаления одного
  файла логируется и не прерывает остальные, запись остаётся неотмеченной для
  следующего часа. Планировщик запускает проход сразу при старте и раз в час
  (`RETENTION_INTERVAL_MS`) при наличии базы, таймер снимается в `shutdown` по
  `SIGINT`/`SIGTERM`. В логах — только статус и число удалённых файлов (плюс
  статус/причина сбоя без содержимого аудио); системный доступ к `audio_files`
  вынесен в `RetentionRepository` без `ownerId`.
- ASR: `AsrPort.transcribe` принимает аудио, MIME и длительность и возвращает
  текст расшифровки и модель. Адаптер Gemini (`gemini-transcribe-1`, inline-аудио
  base64, `language_codes: ['ru-RU']`, режим `verbatim`) передаёт ключ только
  заголовком `x-goog-api-key` и делает один повтор на 429/5xx с jitter, только
  если после паузы и полного таймаута ещё остаётся бюджет p95 (60 с). 4xx
  авторизации/валидации, сетевые ошибки и таймаут не повторяются: таймаут сразу
  уходит в fallback Groq `whisper-large-v3-turbo`, который вызывается только при
  `GROQ_API_KEY`; без ключа fallback отключён, автор получает понятное сообщение.
  Если оба провайдера недоступны — `TranscriptionError`, глава не меняется, а
  аудио остаётся доступным до `expires_at`. В логах — провайдер, модель, статус,
  длительность и размер, но не аудио, не текст и не ключ.
- Диктовка (`services/dictation.ts`): голос проходит `AsrPort.transcribe` и
  `LlmPort.formatTranscript`, текст — только форматирование; результат
  дописывается в конец активной главы через пустую строку (`domain/dictation.ts`),
  создаётся `fragments` с `source: "voice"|"text"`, моделью ASR и `audio_file_id`
  (у текста — `null`). После сохранения бот отвечает названием главы и числом
  добавленных слов; объём в структуре считается по `chapters.text`.
- `dictation_runs` фиксирует `asr_ms`, `llm_ms`, `total_ms` и статус (`ok`,
  `asr-error`, `llm-error`, `no-active-chapter`, `empty-result`). Ошибка ASR/LLM
  даёт русское сообщение, не меняет главу и фрагменты; аудио остаётся до TTL.
  В логах только статус, размеры, объём и время — без текста рукописи,
  расшифровки и аудио.
- Отложенная расшифровка (T-019): если активной книги или главы нет,
  отформатированный текст пишется в `pending_dictations` с
  `expires_at = now + PENDING_TTL_MINUTES`; бот показывает книги (когда активной
  нет) или главы активной книги. Вторая диктовка до выбора дописывается к
  ожидающей записи через пустую строку и продлевает TTL, поэтому двух
  неприменённых записей у автора не появляется. Выбор книги/главы применяет
  текст один раз: `consume` атомарно ставит `consumed_at` только при
  `consumed_at is null` и `expires_at > now`, затем текст дописывается в главу и
  создаётся фрагмент; повторный выбор ничего не дублирует. Если запись в главу
  не удалась, `release` снимает только что поставленную отметку и текст снова
  ждёт выбора (компенсация вместо транзакции; сбой журнала фрагментов после
  успешной записи pending не возвращает, иначе текст задвоился бы). Просроченный
  текст не применяется, бот один раз сообщает об истечении, а `deleteExpired`
  закрывает запись, поэтому уведомление не повторяется. Выбор ограничен
  `owner_id`/`author_id`: чужой callback или id даёт одинаковое «не найдено» без
  названий и id.
- На автора — одна обрабатываемая диктовка: блокировка в памяти процесса
  (MVP — один процесс) отвечает второму сообщению «дождитесь окончания» и не
  создаёт фрагментов, поэтому текст не перемешивается. Активная глава всегда
  определяется по `authorId` из update: чужая или неактивная книга текст не
  принимает.
- LLM: `LlmPort.formatTranscript(rawText)` возвращает русский текст с пунктуацией
  и абзацами (смысл сохранён, слова-заполнители убраны, факты не добавлены), а
  `LlmPort.planEdit({instruction, chapterText})` — `EditPlan` с `summary`,
  `operations`, `previewText` и `baseHash`. Модель `gemini-4-hydrogen`
  (`GEMINI_LLM_MODEL`), запрос `POST /v1beta/models/{model}:generateContent` с
  ключом только в заголовке `x-goog-api-key`; для плана — `responseMimeType:
  application/json` и `responseSchema`. Ответ модели валидируется `zod`
  (`domain/edit-plan.ts`): `summary` и операции `shorten_paragraph`,
  `move_block`, `delete_last`, `replace_text`; `previewText` (результат
  применения операций по порядку) и `baseHash` (SHA-256 исходной главы) считает
  приложение, а не модель. Невалидный JSON, неверная схема, пустой ответ и
  неприменимый к тексту план дают `PlanningError` — правка не создаётся, глава
  не меняется. Один повтор на 429/5xx с jitter и только если остаётся бюджет p95
  (60 с); 4xx, сетевые ошибки и таймаут 12 с (`LLM_TIMEOUT_MS`) не повторяются.
  В логах — модель, операция, статус, размеры и время, но не ключ, не текст
  главы, не инструкция и не расшифровка. Тесты — `test/llm-adapter.test.ts` и
  `test/edit-plan.test.ts` на фейковом `fetch`, без сети и токенов.
- Статусы задач в `specs/*/tasks.md` меняет только оркестратор.
- Коммиты делает оркестратор, не агенты.
