# План — Sofia-book-writer, MVP Telegram-бота «София» (спека 002)

## 1. Цель и границы

Собрать работающий локально Telegram-бот по `specs/product.md` и
`specs/002-mvp/spec.md`: автор создаёт книгу и главы, надиктовывает голосовые
сообщения до 10 минут, получает расшифровку с пунктуацией и абзацами в активной
главе, правит текст голосом с подтверждением и отменой, экспортирует книгу или
главу в Markdown/DOCX. Данные изолированы по владельцу с первого дня.

Входит: код `app/`, схема Postgres, адаптеры Telegram/Gemini/Groq, тесты на
моках, документация запуска. Не входит: деплой в облако, CI/CD, веб-кабинет,
PDF/EPUB, allowlist, роли, совместное редактирование, платная инфраструктура.

Приложение должно оставаться рабочим после каждого инкремента: `npm test` и
`npm run lint` проходят, `npm run dev` поднимает `/health`, миграции применимы,
сценарии предыдущих инкрементов не ломаются.

## 2. Стек и инструменты

| Слой | Выбор | Обоснование |
| --- | --- | --- |
| Runtime | Node.js 22 LTS, ESM | зафиксировано в спеке; один язык с будущим Next.js-кабинетом |
| Язык | TypeScript 5.x, `strict: true` | типы общих контрактов бота, сервисов и будущего API |
| Telegram | `grammY`, long polling | лёгкий, тестируемый, без вебхука и публичного URL |
| Хранилище | Postgres 16+, `pg` (node-postgres) | зафиксировано в спеке; SQL-миграции без ORM |
| Миграции | собственный раннер + SQL-файлы | один файл на версию, идемпотентно, без лишних зависимостей |
| ASR | Gemini Transcribe 1 (`gemini-transcribe-1`) | free tier, русский язык, аудио до 8 ч; fallback Groq Whisper |
| LLM | Gemini 4 Hydrogen (`gemini-4-hydrogen`) | free tier, structured outputs, 1M контекст |
| Экспорт | Markdown вручную, DOCX через `docx` | контроль OOXML и кириллицы; без LibreOffice в рантайме |
| Валидация | `zod` | конфиг и JSON-планы правок проверяются на границе |
| Тесты | Vitest + `pg-mem`, фейковые порты | гейты работают без сети, токенов и живого Postgres |
| Линт | `tsc --noEmit` | типы — обязательный гейт; отдельный eslint не нужен для MVP |
| Dev | `tsx watch src/index.ts` | быстрый старт без сборки; `npm run build` → `dist/` |

Зависимости фиксируются в `app/package-lock.json`. Нативные модули не
используются, чтобы `npm ci` и гейты работали в контейнере.

## 3. Архитектура и структура проекта

Поток обработки:

```
Telegram update
  → adapters/telegram (grammY): нормализация в IncomingEvent
  → services/router: команда, текст, голос, callback
  → domain services: books, chapters, dictation, edits, export
  → ports: repositories, AsrPort, LlmPort, MessagingPort, Clock
  → adapters: Postgres, Gemini, Groq, filesystem, grammY
```

Правила слоёв:

- Сценарии и доменные сервисы не импортируют grammY, `pg` и `fetch`. Они
  работают через порты, поэтому тестируются без сети и токенов.
- Telegram-адаптер отвечает только за преобразование update → `IncomingEvent`
  и вызов `MessagingPort`; тексты интерфейса — в одном модуле.
- ASR/LLM-адаптеры принимают инъекцию `fetch`, конфиг и логгер; ключи читаются
  только из env.
- Репозитории принимают `ownerId` первым аргументом и не имеют методов
  «получить по id без владельца». Это делает изоляцию проверяемой на уровне API.
- Ошибки внешних сервисов переводятся в типизированные ошибки домена
  (`TranscriptionError`, `PlanningError`, `NotFoundError`), UI показывает
  понятный русский текст.

Структура `app/`:

```
app/
  package.json, package-lock.json, tsconfig.json, vitest.config.ts
  .env.example
  README.md
  src/
    index.ts                 # запуск: env, health, бот, retention, shutdown
    config.ts                # env → типизированный конфиг (zod)
    logging.ts               # структурные логи без секретов и текстов
    http/health.ts           # GET /health для smoke-гейта
    domain/types.ts          # Author, Book, Chapter, EditPlan, IncomingEvent
    db/                      # pool, migrator, migrations/*.sql, repositories
    ports/                   # messaging, asr, llm, clock, repositories
    adapters/
      telegram/              # bot.ts, keyboards.ts, texts.ts
      gemini/{asr.ts,llm.ts,prompts.ts}
      groq/asr.ts
      audio/store.ts
      export/{markdown.ts,docx.ts}
    services/                # router, books, chapters, dictation, edits, export, retention
  scripts/                   # migrate.ts, latency-report.ts
  test/                      # unit, integration (pg-mem), e2e
  data/                      # audio/, exports/ — в .gitignore
```

Запуск `src/index.ts`:

1. Читает `app/.env`, если файл есть, затем env; валидирует конфиг.
2. Поднимает HTTP-сервер на `APP_PORT` (fallback `PORT`, затем 3000), хост
   `127.0.0.1`; `GET /health` всегда отвечает 200, пока процесс жив, и
   показывает `bot: polling|disabled`, `db: ok|unknown` без секретов.
3. Если заданы `TELEGRAM_BOT_TOKEN` и `DATABASE_URL` — запускает миграции при
   старте и long polling; иначе работает в режиме «health only» с предупреждением.
4. Запускает часовую очистку аудио старше 24 часов.
5. По SIGINT/SIGTERM останавливает polling, закрывает пул и сервер.

Такая схема нужна, чтобы smoke-гейт `npm run dev` + `GET /health` проходил без
токенов и базы, а полный бот запускался той же командой при наличии `.env`.

## 4. Схема Postgres и изоляция по владельцу

Идентификаторы — UUID, генерируются приложением (`crypto.randomUUID`), чтобы
схема не зависела от расширений Postgres. Время — `timestamptz`, в приложении —
UTC. Миграция `001_init.sql` создаёт:

| Таблица | Поля и ограничения |
| --- | --- |
| `authors` | `id uuid pk`, `telegram_id bigint unique not null`, `username text`, `first_name text`, `created_at`, `updated_at` |
| `books` | `id uuid pk`, `owner_id uuid not null → authors on delete cascade`, `title text not null` (1…200 символов после trim), `created_at`, `updated_at`; индекс `(owner_id)` |
| `chapters` | `id uuid pk`, `book_id uuid not null → books on delete cascade`, `title text not null`, `position int not null`, `text text not null default ''`, `created_at`, `updated_at`; индекс `(book_id, position)` |
| `author_settings` | `author_id uuid pk → authors on delete cascade`, `active_book_id uuid null → books on delete set null` |
| `book_settings` | `book_id uuid pk → books on delete cascade`, `active_chapter_id uuid null → chapters on delete set null` |
| `fragments` | `id uuid pk`, `chapter_id uuid not null → chapters on delete cascade`, `source text not null check in ('voice','text')`, `text text not null`, `asr_model text`, `audio_file_id uuid null`, `created_at`; индекс `(chapter_id)` |
| `audio_files` | `id uuid pk`, `author_id uuid not null → authors on delete cascade`, `telegram_file_id text`, `path text not null`, `mime_type text`, `duration_sec int not null check (0…600)`, `size_bytes bigint`, `created_at`, `expires_at timestamptz not null`, `deleted_at timestamptz null`; индекс `(expires_at)` |
| `edits` | `id uuid pk`, `chapter_id uuid not null → chapters on delete cascade`, `author_id uuid not null → authors on delete cascade`, `instruction text not null`, `plan jsonb not null`, `status text not null check in ('proposed','applied','rejected','undone')`, `before_text text not null`, `after_text text null`, `base_hash text not null`, `created_at`, `applied_at`, `undone_at`; индекс `(chapter_id, created_at desc)` |
| `pending_dictations` | `id uuid pk`, `author_id uuid not null → authors on delete cascade`, `text text not null`, `created_at`, `expires_at timestamptz not null`, `consumed_at timestamptz null`; индекс `(author_id, consumed_at)` |
| `dictation_runs` | `id uuid pk`, `author_id uuid not null → authors on delete cascade`, `audio_file_id uuid null`, `asr_ms int`, `llm_ms int`, `total_ms int`, `status text not null`, `created_at`; индекс `(created_at)` |
| `schema_migrations` | `version text pk`, `applied_at timestamptz not null default now()` |

Решения по модели:

- **Активная книга и глава** хранятся в `author_settings`/`book_settings`, а не
  флагами `is_active`: так cardinality «ровно одна активная» обеспечивается
  первичным ключом, а удаление книги/главы автоматически сбрасывает выбор.
- **Канонический текст главы** — `chapters.text`. `fragments` — append-only
  журнал источников (голос/текст) для истории; правки не переписывают журнал.
  Экспорт и структура читают `chapters.text`.
- **Правка** хранит снимки `before_text`/`after_text` и `base_hash` (SHA-256
  исходного текста). Это даёт отмену последней правки и защиту от применения
  устаревшего плана после изменения главы. Отмена выполняется, только если
  текущий текст главы совпадает с `after_text` правки: если после неё была
  диктовка или другая правка, бот сообщает об изменении и не перезаписывает
  новый текст.
- **Владение**: `books.owner_id` — единственный источник владельца. Главы,
  фрагменты и правки связаны с книгой через `chapters.book_id`; аудио,
  отложенные расшифровки и метрики — через `author_id`. Любой запрос домена
  начинается с `books.owner_id = $owner`, включая чтение по id.
- **Миграции** применяются по одной в транзакции, версия пишется в
  `schema_migrations`; повторный запуск ничего не делает. При старте бот
  применяет миграции, если `DATABASE_URL` задан; `npm run migrate` делает то же
  вручную. `DATABASE_SSL=require` включает TLS для облачного Postgres.
- Живой Postgres в гейтах не нужен: SQL проверяется на `pg-mem`, а тесты с
  `TEST_DATABASE_URL` (транзакции, блокировки) помечаются как opt-in и
  пропускаются без переменной.

## 5. Порты и адаптеры

### 5.1 Telegram

`MessagingPort`:

```ts
sendMessage(chatId, text, keyboard?) → { messageId }
editMessage(chatId, messageId, text, keyboard?)
answerCallback(callbackId, text?)
sendDocument(chatId, { filename, mimeType, data })
downloadFile(fileId) → { data: Buffer, mimeType? }
```

`IncomingEvent` — нормализованный DTO: `text`, `voice` (fileId, durationSec,
mimeType, fileSize), `callback` (data, messageId), author (`telegramId`,
username, firstName), chatId. `services/router.ts` разбирает команды и
callbacks и вызывает доменные сервисы. `adapters/telegram/bot.ts` только
преобразует update grammY в DTO и выполняет ответы через `MessagingPort`.

Callback-данные: короткие строки `book:switch:<uuid>`, `chapter:select:<uuid>`,
`edit:confirm:<uuid>`, `export:format:<scope>:<id>:<md|docx>`. Telegram
ограничивает `callback_data` 64 байтами — формат проверяется тестом на длину,
поэтому используются короткие префиксы и UUID без лишних полей. Payload не
считается доверенным: владелец всегда берётся из update, а объект проверяется
запросом с `ownerId`. Текст сообщения ограничен 4096 символами: длинные ответы
режутся по абзацам, а предпросмотр правки показывает только затронутый
фрагмент.

### 5.2 ASR

`AsrPort.transcribe({ data, mimeType, durationSec, language: 'ru-RU' })`.

- Основной адаптер — Gemini `gemini-transcribe-1`, REST API, аудио inline
  base64 (10 минут Opus ≈ 1,5–3 МБ, предел inline — 100 МБ). Язык задаётся
  `language_codes: ['ru-RU']`, режим `verbatim`, чтобы пунктуацию и абзацы
  делал отдельный LLM-шаг и правки оставались управляемыми. Контракт:
  `POST /v1beta/interactions` с `model`, `input` (audio) и
  `generation_config.transcription_config`; если API вернёт несовместимую
  схему, адаптер переходит на `models/{model}:generateContent` с
  `inlineData`/`transcriptionConfig`, не меняя `AsrPort`.
- Один повтор на 429/5xx с jitter и только если остаётся бюджет p95; 4xx
  авторизации не повторяются. Таймаут не повторяется, а сразу передаёт
  управление fallback, иначе бюджет p95 превышается.
- Fallback — Groq `whisper-large-v3-turbo` (multilingual, OGG, файл до 25 МБ),
  если задан `GROQ_API_KEY`. Если оба провайдера недоступны — типизированная
  ошибка и понятное сообщение автору; глава не меняется.
- Таймаут ASR по умолчанию 40 с — часть бюджета p95 (см. §7).
- В логах только модель, статус, длительность и размер; аудио и текст — нет.

### 5.3 LLM

`LlmPort.formatTranscript(rawText) → string` и
`LlmPort.planEdit({ instruction, chapterText }) → EditPlan`.

- Модель `gemini-4-hydrogen`, `responseMimeType: application/json` и схема для
  плана правок; для форматирования — обычный текст. Запрос —
  `POST /v1beta/models/{model}:generateContent` с `contents` и
  `generationConfig`; ключ в заголовке `x-goog-api-key`.
- `EditPlan` (валидируется `zod`):
  `{ summary, operations[], previewText, baseHash }`, где операция —
  `shorten_paragraph` (индекс абзаца и новый текст), `move_block`
  (from/to), `delete_last`, `replace_text` (find/replace). План содержит
  только то, что можно проверить и применить детерминированно.
- Один повтор на 429/5xx и только если остаётся бюджет p95; таймаут 12 с и не
  повторяется, чтобы не выходить за бюджет 60 с. Невалидный JSON или схема —
  `PlanningError`, правка не создаётся.
- Промпты на русском, с требованием сохранять авторский смысл и не добавлять
  фактов; `baseHash` считает приложение, а не модель.
- Режим правки выбирается явно: `/edit` без аргумента (или кнопка «Правка
  голосом») помечает следующее голосовое как инструкцию, `/edit <текст>`
  обрабатывает текстовую инструкцию сразу; обычное голосовое остаётся
  диктовкой. Ожидание режима хранится в памяти процесса с TTL 5 минут и
  сбрасывается после обработки — MVP запускается одним процессом.
- Модели и таймауты переопределяются env (`GEMINI_ASR_MODEL`,
  `GEMINI_LLM_MODEL`, `ASR_TIMEOUT_MS`, `LLM_TIMEOUT_MS`).

### 5.4 Аудио и TTL

- Голосовое принимается, только если `duration <= 600` секунд; проверка до
  скачивания. Файл сохраняется в `data/audio/<uuid>.<ext>` с правами 0600,
  метаданные — в `audio_files`, `expires_at = now + 24h`.
- Часовая задача `retention.cleanup()` удаляет файлы с истёкшим `expires_at`,
  помечает `deleted_at` и не трогает незавершённые расшифровки текущего часа
  (файл нужен только до ответа ASR). Файл с истёкшим `expires_at` не передаётся
  в ASR даже до удаления, поэтому аудио не используется дольше 24 часов.
- Исходное аудио не отдаётся пользователю и не попадает в экспорт. Временные
  файлы экспорта удаляются в `finally` после отправки.

### 5.5 Экспорт

- `ExportService` собирает книгу/главу только по `ownerId`; Markdown-рендерер —
  чистая функция (`# Книга`, `## Глава`, текст в порядке `position`), DOCX —
  `docx` с заголовками и абзацами, имя файла — транслит/слаг + дата.
- Markdown: UTF-8, без HTML, заголовки экранируются от переводов строк.
- DOCX: MIME
  `application/vnd.openxmlformats-officedocument.wordprocessingml.document`;
  проверка OOXML в тесте — zip содержит `[Content_Types].xml`, `_rels/.rels`,
  `word/document.xml`, XML well-formed; ручная проверка открытия в LibreOffice
  Writer входит в пилотный чек-лист (не в автоматический гейт).

## 6. Конфигурация и секреты

Секреты не попадают в код, тесты, фикстуры, логи и коммиты. В репозитории —
только `app/.env.example` с именами и пустыми значениями; `app/.env` в
`.gitignore`. Корневой `.env` относится к оркестратору/DSH и ботом не читается.

| Переменная | Обяз. | Значение по умолчанию / назначение |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | для бота | токен BotFather; без него — health-only |
| `GEMINI_API_KEY` | для функций | один ключ для ASR и LLM |
| `DATABASE_URL` | для данных | строка Postgres; без неё — health-only |
| `GROQ_API_KEY` | нет | fallback ASR; без него fallback отключён |
| `APP_PORT` | нет | порт health; приоритетнее `PORT` (его задаёт smoke-гейт) |
| `PORT` | нет | 3000, если `APP_PORT` не задан |
| `GEMINI_ASR_MODEL` | нет | `gemini-transcribe-1` |
| `GEMINI_LLM_MODEL` | нет | `gemini-4-hydrogen` |
| `ASR_TIMEOUT_MS` | нет | 40000 |
| `LLM_TIMEOUT_MS` | нет | 12000 |
| `AUDIO_DIR` | нет | `./data/audio` |
| `EXPORT_DIR` | нет | `./data/exports` |
| `AUDIO_TTL_HOURS` | нет | 24 |
| `PENDING_TTL_MINUTES` | нет | 60 |
| `DATABASE_SSL` | нет | `disable`; `require` для облачного Postgres |
| `TEST_DATABASE_URL` | нет | только opt-in тесты с живым Postgres; без неё они пропускаются |
| `LOG_LEVEL` | нет | `info` |
| `NODE_ENV` | нет | `development` |

Конфиг валидируется на старте; неверные числа/URL дают понятную ошибку без
вывода значений секретов. Логи маскируют токены и не печатают текст рукописи.

## 7. Лимиты провайдеров и цель p95 ≤ 60 с

Проверено по документации на 2026-12-11; значения могут меняться, поэтому
модели и таймауты вынесены в env, а адаптеры изолируют провайдера.

| Сервис | Free tier | Что это значит для MVP |
| --- | --- | --- |
| [Gemini Transcribe 1](https://aistudio.google.com/docs/models/gemini-transcribe-1) | 30 RPM, 100 000 TPM, 300 RPD; аудио до 8 ч на запрос; русский `ru-RU` | 10 минут аудио ≈ 15 000 аудиотокенов (25 токенов/с) — в TPM; одна расшифровка = один запрос; лимит ≈ 300 диктовок в день |
| [Gemini 4 Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen) | бесплатно; контекст 1M; structured outputs; точные RPM/RPD — в AI Studio для аккаунта | один LLM-вызов на диктовку и один на план правки; 429 → повтор/сообщение, без потери текста главы |
| [Groq Whisper](https://console.groq.com/docs/speech-to-text) | `whisper-large-v3-turbo`, multilingual, файл до 25 МБ, ~216x real-time | fallback ASR: 10 минут аудио обрабатываются за секунды; точные RPM/RPD — в консоли Groq |
| [Telegram Bot API](https://core.telegram.org/bots/api) | скачивание файлов ботом до 20 МБ, отправка документов до 50 МБ | 10 минут voice OGG/Opus ≈ 1,5–3 МБ — с запасом; DOCX книги в MVP < 50 МБ |

Вывод: free tier достаточно для пилота и локального теста. Ограничение
`300 RPD` у Transcribe 1 — дневной потолок; при его исчерпании fallback на
Groq или сообщение автору. Если пилот систематически упирается в лимиты,
платный tier или смена провайдера оформляются отдельным решением/ADR и не
входят в текущие задачи.

Бюджет p95 (от получения update до ответа с расшифровкой):

| Шаг | Бюджет | Механизм |
| --- | --- | --- |
| Скачивание voice из Telegram | ≤ 2 с | файл ≤ 3 МБ, таймаут 10 с |
| ASR Gemini | ≤ 40 с | `ASR_TIMEOUT_MS=40000`, fallback Groq |
| LLM форматирование | ≤ 12 с | `LLM_TIMEOUT_MS=12000` |
| Запись в Postgres + ответ | ≤ 3 с | один `INSERT`/`UPDATE` и sendMessage |
| Итого | ≤ 57 с | запас 3 с до цели 60 с |

Каждая диктовка пишет `asr_ms`, `llm_ms`, `total_ms` в `dictation_runs`;
`npm run latency` считает p50/p95 по этим записям (или по фикстуре в тесте).
Пилот: 10 реальных диктовок длительностью 1–10 минут, `p95 ≤ 60 с`. Если цель
не достигается — основной ASR переключается на Groq (быстрее) или уменьшается
LLM-модель; решение фиксируется ADR в `app/memory/decisions/`, а не молчаливой
подгонкой спеки.

## 8. Тестируемость и гейты

- `npm test` — Vitest, без сети, токенов, `.env` и живого Postgres. Все
  внешние порты заменяются фейками; SQL-миграции и репозитории проверяются на
  `pg-mem`; тесты с `TEST_DATABASE_URL` пропускаются, если переменной нет.
- `npm run lint` — `tsc --noEmit` по `src`, `scripts`, `test`.
- `npm run dev` — health-сервер на `APP_PORT`; smoke-гейт ждёт `GET /health`
  → 200. Бот не требуется без токена, поэтому гейт не зависит от секретов.
- `npm run migrate` — применяет миграции при `DATABASE_URL`; без неё завершается
  кодом 1 и понятным сообщением.
- `npm run latency` — отчёт p50/p95, не требует сети.
- Тесты не оставляют открытых серверов, пулов и временных файлов; каждый тест
  с temp-dir чистит его в `afterEach`. Логи в тестах — `silent`.
- Запрещено: реальные ключи/токены в коде, фикстурах и логах; сетевые вызовы в
  unit-тестах; зависимость гейтов от `.env`.

Матрица тестов:

| Уровень | Что проверяет |
| --- | --- |
| unit | конфиг, рендеринг Markdown/DOCX-структура, парсинг callback, `EditPlan`-валидация, word count |
| integration (`pg-mem`) | миграции, репозитории, активные книга/глава, изоляция по owner, применение/откат правки |
| adapter contract | тела запросов Gemini/Groq, retry/fallback, таймауты, маскирование логов |
| e2e (in-process) | US-1…US-6 на фейковых Telegram/ASR/LLM и `pg-mem`; два автора, экспорт, правки |

## 9. Этапы и инкременты

| Инкремент | Задачи | Результат после выполнения |
| --- | --- | --- |
| 1. Фундамент и книги | T-001…T-004 | `npm test`/`lint` зелёные, `/health` 200, миграции, сервисы книг/глав, бот с `/start`, `/help`, созданием/списком/переключением книг |
| 2. Главы и диктовка (текущий) | T-005…T-009, T-018, T-019 | главы и структура с объёмом, приём voice/text ≤10 мин, TTL аудио и часовая очистка, ASR+LLM, расшифровка в активной главе, отложенная расшифровка при отсутствии главы |
| 3. Правки голосом | T-010…T-011 | план правки, подтверждение/отмена, применение и отмена последней правки |
| 4. Экспорт | T-012…T-014 | Markdown и DOCX всей книги/главы, файл в чат, меню выбора |
| 5. Изоляция, e2e и документация | T-015…T-017 | аудит owner-изоляции, сквозной сценарий на моках, отчёт p95, README и финальный `app/AGENTS.md` |

Порядок задач в `tasks.md` линейный: каждая следующая опирается на предыдущую
(вынесенные из крупных задач T-018 и T-019 стоят в конце инкремента и зависят
от T-006 и T-009), поэтому оркестратор берёт их из бэклога по одной и не
перескакивает через незавершённые зависимости.

## 10. Риски и открытые вопросы

| Риск | Смягчение |
| --- | --- |
| Free tier и модели меняются | модели/таймауты в env; адаптеры; лимиты перепроверяются в пилоте; fallback Groq |
| Схема Gemini Transcribe 1 (`interactions`/`generateContent`) отличается от документации | контрактный тест адаптера + live smoke при пилоте; правится только адаптер, сценарии не меняются |
| p95 10-минутной диктовки не укладывается в 60 с | таймауты бюджета, fallback Groq, отчёт p95, ADR при переключении |
| DOCX не открывается в LibreOffice | структурный тест OOXML + ручная проверка в пилоте до сдачи MVP |
| Облачный Postgres требует TLS | `DATABASE_SSL=require`; локальный — `disable` |
| Открытый бот без allowlist могут использовать для спама/исчерпания free tier | одна активная диктовка на автора, лимит 300 RPD задокументирован; жёсткие квоты — следующая итерация, allowlist в MVP не вводится |
| Приватность: аудио и текст уходят в Gemini/Groq | аудио удаляется через 24 ч; текст хранится только в Postgres; в логи не пишутся; README фиксирует передачу провайдерам |
| Русская пунктуация LLM недостаточна | промпт с сохранением смысла, предпросмотр правок, подтверждение автором |

Открытые вопросы, не блокирующие MVP: нужен ли дневной лимит диктовок на
автора после пилота; нужен ли экспорт EPUB/PDF; когда выносить сценарии в
веб-кабинет. Решения по ним — в следующих спеках.

## 11. Definition of Done и трассировка на spec

- [ ] `app/package.json` с scripts `dev/build/start/test/lint/migrate/latency`;
      `npm ci`, `npm test`, `npm run lint`, `npm run dev` + `/health` работают
      без сети и токенов.
- [ ] Миграции создают схему с `books.owner_id` и каскадами; `npm run migrate`
      идемпотентен.
- [ ] US-1…US-6 покрыты сценариями и тестами; e2e на моках проходит.
- [ ] Аудио ≤24 ч, лимит 10 минут, TTL-очистка; секреты только в env.
- [ ] Markdown и DOCX экспортируются, DOCX валиден по OOXML и проверен в
      LibreOffice в пилоте.
- [ ] `app/README.md` и `app/AGENTS.md` описывают запуск, стек и команды.
- [ ] Защищённые пути (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`,
      `aidevteam`) не изменены; статусы задач меняет только оркестратор.

| Требование spec.md | Задачи |
| --- | --- |
| US-1 книги и активная книга | T-003, T-004 |
| US-2 главы и структура | T-003, T-005 |
| US-3 диктовка и расшифровка | T-006, T-007, T-008, T-009, T-018, T-019 |
| US-4 правка голосом с подтверждением | T-010, T-011 |
| US-5 экспорт Markdown/DOCX | T-012, T-013, T-014 |
| US-6 мультипользовательность и изоляция | T-002, T-003, T-004, T-015 |
| p95 ≤ 60 с, лимиты free tier | T-009, T-016 |
| Секреты и `.env.example` | T-001, T-017 |
| Запуск локально, тесты на моках | T-001, T-006, T-016, T-017 |
