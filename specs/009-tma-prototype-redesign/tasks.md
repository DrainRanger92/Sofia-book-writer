# Задачи — Перенос TMA на визуальный стиль и структуру прототипа «Yasnaya Polyana & Lamp» (спека 009)

<!--
Формат задачи (создаёт этап ANALYZE/PLAN, а не человек):

### T-NNN: название
- тип: app|sdlc
- статус: pending|done
- зависит: — | T-NNN, T-NNN
- размер: S|M|L

**Описание**
Одно-два предложения: что и зачем.

**Критерии приёмки**
- Проверяемый результат
-->

## Текущий инкремент

### T-001: Название черновика в схеме и серверном слое: миграция `title`, нормализация и поиск
- тип: app
- статус: done
- зависит: —
- размер: M

**Описание**
Добавить nullable-поле `title` в `dictation_texts` аддитивной миграцией
`006_dictation_texts_title.sql`, правила нормализации названия (0…200 после
`trim`, пустое → `null`) и серверные операции переименования и поиска в
домене, репозитории и сервисе. HTTP-слой и существующий UI пока не меняются:
старые запросы работают как раньше.

**Критерии приёмки**
- Добавлена миграция `app/src/db/migrations/006_dictation_texts_title.sql` с `alter table dictation_texts add column if not exists title text`; она аддитивна и идемпотентна, существующие строки получают `title = null`, данные и индексы не меняются; `migrations.test.ts` дополнен версией `006_dictation_texts_title` и колонкой `title` в списке колонок `dictation_texts`
- В `app/src/domain/dictation-texts.ts` у `DictationText` есть `title: string | null`, экспортированы `DICTATION_TITLE_MAX_LENGTH = 200`, `DICTATION_TITLE_TOO_LONG_MESSAGE` и `normalizeDictationTitle(value: string | null): string | null`: `null`/пустая/пробельная строка → `null`, иначе `trim`-строка 0…200 code points, длиннее 200 → `DictationTitleTooLongError`; нормализация запроса поиска (`trim`, `undefined` → пустая строка) тоже в домене, без импортов HTTP/React/Telegram
- В `DictationTextRepository` (`ports/repositories.ts`) и `db/repositories/dictation-texts.ts` добавлены `title` в выборку/маппинг, `renameTitle(ownerId, textId, title, updatedAt)` (меняет только активную свою запись: `deleted_at is null and confirmed_at is null`, иначе `null`, `updated_at` обновляется) и `searchActive(ownerId, query)` (только активные записи владельца, `lower(coalesce(title,'')) like $2 or lower(raw_text) like $2` с `%<q.toLowerCase()>%`, прежний порядок `created_at desc, id desc`, совместимо с `pg-mem` без `strpos`/`ESCAPE`); `create` не требует `title` (default `null`), `findById`/`listActive` возвращают поле
- В `services/dictation-texts.ts` у `DictationTextService` есть `rename(ownerId, textId, rawTitle)` (нормализация → `renameTitle`; `null` для чужой/неактивной/удалённой/подтверждённой или несуществующей записи) и `searchActive(ownerId, rawQuery)` (пустой после `trim` запрос возвращает `listActive`, иначе `searchActive`); оба метода не меняют статусы, тексты, формат и не удаляют записи
- Тесты `dictation-texts-service.test.ts`, `dictation-texts.test.ts` и репозиторные тесты на `pg-mem` покрывают: нормализацию (`null`, пусто, пробелы, 1…200, >200 → ошибка), идемпотентность переименования, `null` для чужой/подтверждённой/удалённой записи, поиск без учёта регистра по названию и тексту (кириллица в обоих регистрах), поиск среди `unconfirmed` и `draft`, пустой запрос, отсутствие чужих/подтверждённых/удалённых записей и сохранность статусов; существующие тесты обновлены под обязательное поле `title` в доменной модели без ослабления проверок
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены миграцией `006`, `domain/dictation-texts.ts`, `ports/repositories.ts`, `db/repositories/dictation-texts.ts`, `services/dictation-texts.ts` и тестами `app/test/`; HTTP-обработчики, контракты, UI и защищённые пути не тронуты

### T-002: HTTP названия и серверного поиска черновиков: `PATCH /api/dictation/texts/:textId` и `GET /api/dictation/texts?q=…`
- тип: app
- статус: done
- зависит: T-001
- размер: M

**Описание**
Открыть название и поиск черновиков по HTTP: `title` в DTO списка/деталей,
`PATCH /api/dictation/texts/:textId` для переименования (идемпотентно, без
`Idempotency-Key`) и параметр `q` у `GET /api/dictation/texts`. Владелец — из
`initData`, чужие/невалидные id дают одинаковый `404`; UI существующих
экранов продолжает работать, фикстуры типов обновляются.

**Критерии приёмки**
- В `app/src/api/contracts.ts` `title: z.string().nullable()` добавлен в `dictationTextListItemSchema` и `dictationTextDetailSchema`; добавлены схема запроса `{ title: string | null }` (отсутствие/неверный тип → русская ошибка `400`), схема query поиска (`q` необязателен, после `trim` пусто допустимо, длиннее 200 → русская ошибка «Строка поиска не длиннее 200 символов.») и русское сообщение `DICTATION_TITLE_TOO_LONG_MESSAGE`; DTO-мапперы в `http/api/dto.ts` отдают `title` в списке и деталях без служебных полей
- В `handlers/dictation-texts.ts` добавлен маршрут `PATCH /api/dictation/texts/:textId`: невалидный id → `404 not_found` до SQL; тело валидируется схемой; нормализация и лимит 200 через `DictationTextService.rename`; успех — `200 { text }` с новым `title`; `null`/пустая/пробельная строка сохраняются как `null`; превышение 200 → `400 title_too_long` с русским сообщением без потери текста; чужая/несуществующая/удалённая/подтверждённая запись → одинаковый `404 not_found` без названий, текста и id; `503 tma_unavailable` без сервиса
- `GET /api/dictation/texts` читает `q` из `context.url.searchParams` через схему (без доверия строке): пустой/пробельный `q` возвращает весь активный список, иначе серверный поиск `DictationTextService.searchActive`; статусы, состав и порядок не меняются, чужие данные не раскрываются; ответ — `200 { items }` с `title` у элементов
- `PATCH` и `GET` не требуют `Idempotency-Key`, `IDEMPOTENT_ROUTES` не меняется; существующие тесты `405 Allow` обновлены под поддержанный `PATCH`; в логах и ответах нет `ownerId`, `initData`, названий, текстов и промптов
- Обновлены и дополнены тесты: `api-dictation-texts.test.ts` (успешное переименование и идемпотентность, `null`/очистка, `400` на неверный тип и >200, `404` на чужие/несуществующие/удалённые/подтверждённые/невалидные id, поиск по названию и тексту в обоих регистрах, поиск среди `unconfirmed` и `draft`, пустой и длинный `q`, `503`), `api-isolation-matrix.test.ts` (два автора для списка, поиска и переименования), `api-idempotency.test.ts` и `http-hygiene.test.ts`; существующие проверки не ослаблены; фикстуры и типы web-тестов обновлены под `title: null` без ослабления проверок
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены `api/contracts.ts`, `http/api/dto.ts`, `http/api/handlers/dictation-texts.ts`, тестами сервера и фикстурами типов в `app/web/src/` (экраны и их поведение не меняются); защищённые пути не тронуты

### T-003: Переименование книги на сервере: `PATCH /api/books/:bookId`
- тип: app
- статус: done
- зависит: —
- размер: S

**Описание**
Добавить переименование книги, которого требует новое «Оглавление»
(на макете есть действие «Переименовать» у книги, текущий API его не
поддерживает): `PATCH /api/books/:bookId` поверх `BookRepository` и
`BookService`, с прежней серверной валидацией названия 1…200 и изоляцией
владельца.

**Критерии приёмки**
- В `BookRepository`/`db/repositories/books.ts` добавлен `updateTitle(ownerId, bookId, title)` (обновляет `title` и `updated_at` только своей книги, `null` для чужой/несуществующей); в `BookService` — `renameBook(ownerId, bookId, title)` с `normalizeTitle(title, "book")` (1…200, существующие русские сообщения `ValidationError`) и `NotFoundError` для чужой/несуществующей книги
- В `api/contracts.ts` добавлены схема запроса переименования книги (та же валидация названия книги, что у создания) и схема ответа `200 { book }` (`ApiBook` с фактическим `isActive`); в `handlers/books.ts` добавлен маршрут `PATCH /api/books/:bookId`: владелец только из `context.author()`, невалидный UUID и чужая/несуществующая книга дают одинаковый `404 not_found` без названий и id, успех — `200 { book }`, без сервиса/базы — `503 tma_unavailable`, `Idempotency-Key` не требуется, `IDEMPOTENT_ROUTES` не меняется; существующие 405-тесты обновлены (в `Allow` для `/api/books/:bookId` появляется `PATCH`)
- Главы, активная книга/глава, `dictation_texts` и данные других авторов при переименовании не меняются; повтор с тем же названием идемпотентен; в ответах и логах нет `ownerId`, `initData`, названий и внутренних ошибок
- Тесты `books.test.ts`, `api-books.test.ts`, `api-isolation-matrix.test.ts`, `api-idempotency.test.ts`, `http-hygiene.test.ts` покрывают успешное переименование, валидацию (пустое, пробельное, >200, переводы строк), `404` для чужих/несуществующих/невалидных id, `503`, изоляцию двух авторов и сохранность остальных данных; существующие проверки не ослаблены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены `ports/repositories.ts`, `db/repositories/books.ts`, `services/books.ts`, `api/contracts.ts`, `http/api/handlers/books.ts` и тестами `app/test/`; UI, главы и защищённые пути не тронуты

### T-004: Область правки абзаца: доменная валидация, промпт и порт LLM
- тип: app
- статус: done
- зависит: —
- размер: M

**Описание**
Заложить ограничение правки выбранным абзацем на уровне домена, промпта и
порта LLM: `paragraphIndex` в `PlanEditInput`, блок ограничения в
пользовательском промпте, чистая проверка плана на операции внутри абзаца и
причина отказа `scope-violation` в `PlanningError`. HTTP и сервис пока не
передают область — свободная правка работает как раньше.

**Критерии приёмки**
- В `app/src/ports/llm.ts` `PlanEditInput` получил необязательный `paragraphIndex?: number`; `planEditUserPrompt` при заданном индексе добавляет блок ограничения: правка только абзаца `[N]` (нумерация с 0, как в нумерованном тексте), разрешены только `shorten_paragraph` с `paragraphIndex = N` (один непустой абзац) и `replace_text`, первое вхождение `find` которого целиком внутри абзаца `[N]`, запрещены `move_block`, `delete_last`, другие `paragraphIndex` и замены вне абзаца; `PLAN_EDIT_SYSTEM_PROMPT`, `FORMAT_TRANSCRIPT_SYSTEM_PROMPT` и полный нумерованный текст главы не меняются
- В `app/src/domain/edit-plan.ts` добавлена чистая проверка области (например, `validateEditParagraphScope`), используемая `buildEditPlan` при заданном `paragraphIndex`: индекс вне `0…paragraphs.length-1`, `move_block`, `delete_last`, `shorten_paragraph` для другого абзаца или с заменой не из одного непустого абзаца, `replace_text` с первым вхождением вне выбранного абзаца или меняющий число абзацев → `EditPlanApplicationError("scope-violation")`; допустимые `shorten_paragraph`/`replace_text` внутри абзаца принимаются и дают тот же детерминированный `previewText`/`baseHash`; при отсутствии `paragraphIndex` `buildEditPlan`, `applyEditOperations` и `parseModelEditPlan` ведут себя как раньше, включая прежние причины `not-found`/`paragraph-out-of-range`/`empty-paragraph`/`empty-result`
- `EditPlanApplicationFailure` и `PlanningFailureReason` дополнены `"scope-violation"`; адаптеры `adapters/llm.ts`, `adapters/gemini/llm.ts`, `adapters/opencode/llm.ts` передают `paragraphIndex` в промпт и `buildEditPlan` и превращают `scope-violation` в `PlanningError("scope-violation")`, сохраняя прежние `PlanningError`/`inapplicable-plan` для остальных случаев; в логах — только индекс, длины и статусы, без инструкции, текста главы, промпта, ответа модели и ключей
- Тесты `edit-plan.test.ts` покрывают матрицу разрешённых и запрещённых операций/границ (сокращение выбранного абзаца, замена внутри него, отказы по другим абзацам, `move_block`, `delete_last`, многоабзацной замене, замене вне абзаца, несуществующему абзацу), неизменность свободного режима и прежних отказов; `opencode-llm.test.ts` и `llm-adapter.test.ts` проверяют наличие блока ограничения и `paragraphIndex` в запросе обоих адаптеров, валидный план в области и `PlanningError("scope-violation")` без утечек текста/промпта/ключа в лог; существующие тесты проходят без ослабления
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены `domain/edit-plan.ts`, `domain/errors.ts`, `ports/llm.ts`, `adapters/llm-prompts.ts`, `adapters/llm.ts`, `adapters/gemini/llm.ts`, `adapters/opencode/llm.ts` и тестами `app/test/`; HTTP-обработчики, сервис правок, контракты запросов, UI и защищённые пути не тронуты

### T-005: Область правки абзаца в API, сервисе и веб-клиенте: `paragraphIndex` и `X-Edit-Paragraph-Index`
- тип: app
- статус: done
- зависит: T-004
- размер: M

**Описание**
Пробросить область правки через HTTP и `EditService`: `paragraphIndex` в
`POST /api/edits/text` и заголовок `X-Edit-Paragraph-Index` в
`POST /api/edits/audio`, проверка индекса до LLM и повторная проверка плана,
русские ошибки `400 invalid_paragraph`/`422 scope_violation` без изменения
главы. Веб-клиент получает необязательный `paragraphIndex`; старые вызовы
без области работают как раньше.

**Критерии приёмки**
- В `api/contracts.ts` `editInstructionRequestSchema` принимает необязательный `paragraphIndex` (целое ≥ 0, иначе русская ошибка `EDIT_PARAGRAPH_INDEX_MESSAGE = "Номер абзаца для правки — целое число от 0."`); добавлены константа заголовка `X-Edit-Paragraph-Index`, русские сообщения `EDIT_PARAGRAPH_NOT_FOUND_MESSAGE` и `EDIT_SCOPE_VIOLATION_MESSAGE`; прежние поля, лимит инструкции и форма ответа предпросмотра не меняются
- В `handlers/edits.ts` текстовый запрос читает `paragraphIndex` из тела, голосовой — из заголовка до чтения тела/интейка; невалидный индекс → `400 validation_error` с русским текстом и без загрузки аудио/вызова LLM; `GET /api/edits/:editId`, `apply`, `reject`, `undo` не меняются
- `EditService` принимает `paragraphIndex?` в текстовой и голосовой инструкции: до вызова LLM проверяет индекс по `splitParagraphs(chapter.text)` и при отсутствии абзаца/пустой главе возвращает `scope-invalid` → `400 invalid_paragraph` без создания правки и без вызова LLM; после проверки схемы повторно валидирует область (защита от подменённого порта) и при нарушении возвращает `planning-failed` с причиной `scope-violation` → `422 scope_violation`; глава не меняется, правка не сохраняется, `Idempotency-Key` освобождается как при прочих ошибках; без `paragraphIndex` поведение прежнее (те же коды и `PlanningError`)
- Сохраняются `Idempotency-Key`, CAS/`409 edit_stale` с повтором, `edit_already_decided`, `no_active_chapter`, `edit_not_active_chapter`, `chapter_busy`, `404` для чужих правок; в логах и ответах нет текста главы, инструкции, промпта, ключей и `ownerId`
- `web/src/api/edits.ts`: `proposeText(instruction, idempotencyKey, options?: { paragraphIndex?: number })` добавляет `paragraphIndex` в тело только когда он задан; `web/src/api/upload.ts`: `UploadRequestOptions.paragraphIndex?: number` отправляет заголовок `X-Edit-Paragraph-Index` только когда индекс задан, не затрагивая `X-Telegram-Init-Data`, `Content-Type`, `X-Audio-Duration-Sec` и `Idempotency-Key`; тесты `api/edits.test.ts`/`api/upload.test.ts` обновлены
- Тесты `api-edits.test.ts`, `api-isolation-matrix.test.ts`, `api-idempotency.test.ts`, `http-hygiene.test.ts`, `e2e-edit-wrapper.test.ts` покрывают текстовую и голосовую правку с областью и без, `400` на невалидный индекс/несуществующий абзац, `422 scope_violation` (план не сохранён, глава не изменена), успешный план внутри абзаца с предпросмотром выбранного абзаца, `409 edit_stale` и повтор; существующие проверки не ослаблены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены `api/contracts.ts`, `http/api/errors.ts` (при необходимости), `http/api/handlers/edits.ts`, `services/edits.ts`, `web/src/api/edits.ts`, `web/src/api/upload.ts` и тестами `app/test/`, `app/web/src/api/`; UI экранов и защищённые пути не тронуты

### T-006: Дизайн-токены и стили «Yasnaya Polyana & Lamp»: режимы Daylight/Evening Lamp, типографика и движение
- тип: app
- статус: done
- зависит: —
- размер: M

**Описание**
Перевести `tokens.css` и `global.css` на дизайн-систему прототипа: две
палитры под `data-lamp` (Evening Lamp по умолчанию, Daylight по атрибуту),
типографика Lora/Manrope стеками без внешних шрифтов, радиусы/отступы/тонкие
границы, токены движения и глобальный `prefers-reduced-motion`; убрать
привязку темы к Telegram `colorScheme`/`data-theme`.

**Критерии приёмки**
- В `app/web/src/styles/tokens.css` `:root` (и `[data-lamp="evening"]`) задаёт палитру Evening Lamp по дизайн-системе (`#1E1915` фон, `#25201B`/`#362E26` неактивные карточки, `#30281E`/`#3E3326` освещённая бумага, `#FBF4EA`/`#C8B9A6` чернила, `--lamp-glow: rgba(248, 218, 130, 0.20)`, `--lamp-border: rgba(235, 200, 108, 0.38)`, `#F2D27A`/`#EED078` акценты лампы, статусы `#6EC48C`/`#F28B82`/`#E7B75F` и мягкие варианты, `color-scheme: dark`), а `:root[data-lamp="daylight"]` — Daylight (`#F7F3EB`, `#FFFDF9`, `#EFE9DD`, `#221E1A`, `#6B6258`, `#DFD6C7`, `#8C3B2B`, `#F4E4DE`, `#4A6150`, `#B8863B`, семантические статусы, `color-scheme: light`); селекторы `[data-theme]` удалены
- Сохранены обязательные токены `--bg`, `--surface`, `--surface-muted`, `--text`, `--muted`, `--border`, `--accent`, `--accent-text`, `--danger`, `--success`, `--shadow`, `--radius`, `--radius-sm`, `--space-1…6`, `--font-family`, `--font-size-sm/md/lg/xl`, `--line-height`, `--tap-min: 44px`, `--content-min: 320px`, `--content-max: 430px`, `--safe-*`, `color-scheme`; добавлены токены дизайн-системы (`--font-display` = Lora с системными фолбэками, `--font-body` = Manrope с фолбэками, размеры/веса/межстрочные display/headline/title/body/label, `--radius` 14px для полей/вторичных кнопок, `--radius-lg` 20px, `--radius-xl` 24px, `--radius-pill` 9999px, `--space-xl`, `--surface-elevated`/`--paper-lit`, `--text-dim`, `--lamp-glow`, `--lamp-border`, `--shadow-sm/md/lg` лёгкие, `--motion-state: 150ms`, `--motion-surface: 220ms`, `--motion-page-out: 220ms`, `--motion-page-in: 280ms`, `--motion-book-rise: 320ms`, `--motion-wave: 720ms`, `--ease-state`, `--ease-surface`, алиасы `--transition-fast/base`, `--ease-standard`); внешние шрифты/`@font-face` с URL/`@import` не добавляются
- В `app/web/src/styles/global.css` обновлены фон (`--bg`/`--bg-gradient`), базовые цвета и шрифты (заголовки `--font-display`, текст `--font-body`), видимый `:focus-visible` из `--focus-ring` с отступом, `::selection`, глобальный блок `@media (prefers-reduced-motion: reduce)`, отключающий/минимизирующий transition/animation/transform (включая волну, подъём карточки, page-turn и shimmer) при сохраняющемся текстовом индикаторе загрузки
- `TelegramProvider` (`web/src/telegram/context.tsx`) больше не пишет `data-theme` и не применяет `colorScheme`/`themeParams` к теме документа; поле `colorScheme` адаптера сохраняется для совместимости; `context.test.tsx` и `adapter.test.ts` обновлены без ослабления проверок (Telegram-тема не управляет режимом, палитра по умолчанию — Evening Lamp); `hygiene` сбрасывает `data-lamp` и `meta[name="theme-color"]`
- `tokens.test.ts` обновлён: проверяет обе палитры под `data-lamp`, контраст ключевых пар обеих мод (текст/фон и текст/поверхность ≥ 4.5:1, `--accent-text` на `--accent` и `--danger` на поверхности ≥ 3:1, приглушённый текст ≥ 4.5:1), отсутствие внешних шрифтов, наличие `prefers-reduced-motion`; сохранены проверки safe-area, 44×44 px, mobile-first, `@media (min-width: 380px)`, `.chapter-view__text`, `.edit-preview__fragment-text`, `.drafts__full-text`, `.dictation__panel[hidden]`; существующие проверки не ослаблены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/styles/tokens.css`, `web/src/styles/global.css`, `web/src/telegram/context.tsx`, `web/src/test/hygiene.ts` и тестами `web/src/styles/tokens.test.ts`, `web/src/telegram/context.test.tsx`; экраны, компоненты, сервер и защищённые пути не тронуты

### T-007: Режим лампы: `LampProvider`, `sessionStorage` с fallback в памяти и значение по умолчанию `evening`
- тип: app
- статус: done
- зависит: T-006
- размер: S

**Описание**
Реализовать локальный для сессии ручной режим лампы: чистый слой
`theme/lamp.ts` (чтение/запись `sessionStorage` с fallback в памяти, значение
по умолчанию `evening`, применение `data-lamp` и `theme-color`) и
`LampProvider`/`useLampMode` в `App`; на бэкенд и Telegram `colorScheme` режим
не завязан.

**Критерии приёмки**
- В `web/src/theme/lamp.ts` экспортированы `LampMode = "evening" | "daylight"`, `DEFAULT_LAMP_MODE = "evening"`, `LAMP_STORAGE_KEY = "sofia.lamp.mode"`, `LAMP_ATTRIBUTE = "data-lamp"`, безопасные `readStoredLampMode`/`writeStoredLampMode` (любые исключения `sessionStorage` перехватываются, возвращают `null`/`false`), `resolveLampMode` (валидное сохранённое значение иначе `evening`) и `applyLampMode(mode, doc?)` (выставляет `data-lamp` на `<html>` и `meta[name="theme-color"]` `#1E1915`/`#F7F3EB`); модуль не делает сетевых запросов и не импортирует API/экраны
- В `web/src/theme/context.tsx` `LampProvider` хранит режим в состоянии, инициализированном `resolveLampMode()`, предоставляет `useLampMode()` (`mode`, `setMode`, `toggle`), записывает выбор в `sessionStorage` только при явном переключении, при недоступном хранилище продолжает работать в памяти с тем же поведением (сброс при новом монтировании); контекст по умолчанию — `evening` с no-op, чтобы компоненты вне провайдера не падали; `App` оборачивает приложение провайдером
- Поведение: новый старт TMA без сохранённого значения — `evening` (`data-lamp="evening"`); переключение вручную даёт `daylight`, сохраняется в `sessionStorage` и переживает повторное монтирование/перезагрузку страницы; при недоступном `sessionStorage` (исключение в `getItem`/`setItem`) переключение работает до конца жизни компонента, затем снова `evening`; выбор не отправляется на сервер и не зависит от `colorScheme` Telegram
- Тесты `web/src/theme/lamp.test.ts`/`context.test.tsx` покрывают значения по умолчанию, переключение и `aria`-независимость (через тестовый переключатель), переживание перезагрузки, fallback при недоступном хранилище, отсутствие сетевых вызовов и независимость от Telegram `colorScheme`; `hygiene` очищает `sessionStorage`/атрибут; существующие тесты зелёные
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/theme/*`, `web/src/App.tsx`, `web/src/test/hygiene.ts` и тестами `web/src/theme/*`; экраны, компоненты, сервер и защищённые пути не тронуты

### T-019: Устранить флаки-проверку `-1` в тесте идемпотентности области правки
- тип: app
- статус: done
- зависит: —
- размер: S

**Описание**
Сбой VERIFY: `app/test/api-idempotency.test.ts` в тесте «область правки: ошибки
400/422 освобождают ключ, повтор и replay сохраняют ответ» проверяет
`serialized` (логи сервера + сохранённый ответ) на подстроку `"-1"` из списка
`forbidden`. Подстрока случайно встречается в UUID правки (`editId`), времени и
других полях, поэтому тест падает недетерминированно. Нужно сохранить смысл
проверки (невалидный `paragraphIndex: -1` не попадает в логи и сохранённый
ответ), но убрать ложные срабатывания от посторонних `-1`.

**Критерии приёмки**
- В `app/test/api-idempotency.test.ts` подстрока `"-1"` удалена из общего `forbidden`-списка по сериализованному JSON; вместо неё проверяется отсутствие именно отрицательного индекса абзаца как значения (например, `expect(serialized).not.toMatch(/"paragraphIndex"\s*:\s*-1\b/)`) и/или уникальный маркер невалидного запроса, не пересекающийся с UUID, датами, `durationMs` и другими случайными полями
- Прежняя цель проверки сохранена: запрос с `paragraphIndex: -1` получает `400 validation_error`, не резервирует ключ (`api_requests` = 0), а невалидный индекс не попадает в логи сервера и сохранённый ответ успешного повтора; остальные запрещённые маркеры (`instruction`, `chapterText`, `author.id`, `author.telegramId`, `ownerId`, `key`) проверяются как раньше без ослабления
- Тест детерминирован: многократный повтор теста (не менее 100 запусков или прогон с детерминированным UUID/`editId`, содержащим сегмент `-1`) не даёт ложных падений; при появлении в логах или сохранённом ответе `"paragraphIndex":-1` проверка по-прежнему падает
- `npx vitest run test/api-idempotency.test.ts` (не менее 10 последовательных повторов), `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`
- Изменения ограничены `app/test/api-idempotency.test.ts` (при необходимости общими тестовыми хелперами в `app/test/helpers/`); код приложения, другие спеки, ручной чек-лист владельца и защищённые пути не тронуты

### T-008: Переиспользуемые компоненты: нижняя шторка, вкладки, бейджи, поиск, волна, инлайн-подтверждение, иконки
- тип: app
- статус: done
- зависит: T-006
- размер: M

**Описание**
Собрать библиотеку переиспользуемых презентационных компонентов для новой
структуры TMA и обновить стили существующих примитивов под дизайн-систему:
`BottomSheet`, `SegmentedTabs`/`Tabs`, `Badge`/`StatusBadge`, `SearchField`,
`Waveform`, `InlineConfirm`, `Icon`, рестайл `Button`/`Field`/`Card`/
`States`/`Toast`/`Header`/`Screen`; без бизнес-логики, запросов и новых
зависимостей.

**Критерии приёмки**
- Новые компоненты в `web/src/components/` (и экспорт из `index.ts`): `Icon` (инлайновые SVG с `aria-hidden="true"`, `focusable="false"`, без внешних иконочных шрифтов); `BottomSheet` (`role="dialog"`, `aria-modal="true"`, `aria-labelledby`, backdrop/кнопка «Закрыть»/Escape, блокировка прокрутки, начальный фокус и возврат фокуса, прокрутка содержимого, safe-area, появление ~220 ms); `Tabs`/`SegmentedTabs` (`role="tablist"/"tab"/"tabpanel"`, `aria-selected`/`aria-controls`/`aria-labelledby`, неактивные панели остаются в DOM с `hidden` и CSS `[hidden] { display: none; }`); `Badge`/`StatusBadge` с тонами; `SearchField` с доступной подписью и кнопкой очистки ≥44×44 px; `Waveform` (`aria-hidden="true"`, CSS-анимация `wavePulse`, статична при reduced motion); `InlineConfirm` (`role="group"`, «Удалить?»/«Да»/«Отмена», блокировка на время запроса)
- Обновлены `styles/components.css` и существующие `Button`, `Field`, `Card`, `States`, `Toast`, `Header`, `Screen`: дизайн-токены вместо жёстких значений, зоны ≥44×44 px, видимый фокус, плавные состояния 150/220 ms, скелетон `Loading` (`aria-hidden` декоративный элемент + текстовая подпись + `role="status"`/`aria-live`), `ErrorState` (`role="alert"`, «Повторить»), `Toast` (`role="alert"`/`status`, кнопка закрытия ≥44×44 px), `Button` (`variant`, `fullWidth`, `loading` → `disabled`/`aria-busy`), `Field` (`aria-describedby`/`aria-invalid`); сохранены прежние классы и контракты (`.state`, `.loading`, `.toast`, `.card`, `.button`, `.field__control`, `.header__back`, `.edit__panel[hidden]`, `.dictation__panel[hidden]`), mobile-first 320–430 px, safe-area и `@media (min-width: 380px)`
- Все компоненты презентационные: не вызывают API, не содержат бизнес-логики валидации/поиска/правок, не используют `innerHTML`/`dangerouslySetInnerHTML`, не добавляют зависимостей и внешних URL
- `components.test.tsx` и при необходимости `styles/tokens.test.ts` дополнены проверками новых компонентов и состояний (открытие/закрытие шторки фоном/кнопкой/Escape и возврат фокуса, роли и `aria`-связи вкладок и скрытие неактивной панели, тона бейджей, очистка поиска, `aria-hidden` волны и иконок, «Да»/«Отмена» и блокировка `InlineConfirm`, скелетон/ошибка/тост); существующие проверки компонентов и экранов проходят без ослабления
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/components/*`, `web/src/styles/components.css`, при необходимости `web/src/styles/tokens.css` и тестами `web/src/components/`, `web/src/styles/`; экраны, сервер и защищённые пути не тронуты

### T-009: Каркас навигации TMA: шапка с лампой, меню-переплёт, «корешок», сессия и счётчик черновиков
- тип: app
- статус: done
- зависит: T-007, T-008
- размер: M

**Описание**
Добавить общую оболочку TMA: `AppLayout` с `TmaHeader` (меню, название
активной книги, переключатель «Лампа»), выдвижное меню-переплёт
`BindingDrawer` с подсказкой-«корешком» и счётчиком черновиков, расширить
веб-клиент сессии (`GET /api/session` → активные книга/глава) и подключить
оболочку ко всем существующим экранам без поломки их маршрутов и сценариев.

**Критерии приёмки**
- `web/src/api/session.ts` расширен типом `SessionInfo` (`activeBook: {id,title}|null`, `activeChapter: {id,title,position}|null`, `botUsername`) и методом `info()` с разбором ответа `GET /api/session` без `ownerId`/`initData`; прежний `botUsername()` сохранён; ключ `queryKeys.session` заведён, мутации книг/глав инвалидируют `session`, `books`, нужные `structure`; общий тестовый ответ сессии добавлен в `web/src/test/` и подключён в фикстурах экранных тестов
- `TmaHeader` и `LampToggle`: кнопка меню (`aria-expanded`, `aria-label="Открыть меню блокнота"`), название активной книги из сессии (фолбэк «София» при отсутствии книги/ошибке сессии), переключатель «Лампа» с видимой подписью, `aria-pressed` (истина в `evening`), `aria-label="Переключить свет лампы"`, зона ≥44×44 px; переключение меняет `data-lamp` и сохраняется через `useLampMode`; запросов к бэкенду при переключении нет
- `BindingDrawer` (`role="dialog"`, `aria-modal="true"`, `aria-label="Навигация по блокноту"`): разделы «Глава» (ссылка на активную главу или `/books`, если активной главы нет), «Черновики» со счётчиком из `GET /api/dictation/texts`, «Оглавление», «Экспорт»; активный раздел подсвечен; закрытие выбором раздела, кликом по фону, кнопкой закрытия и Escape; фокус-ловушка, возврат фокуса на кнопку меню, скрытие фонового контента от скринридеров; кнопка-«корешок» слева (`aria-label="Раскрыть переплёт"`, зона ≥44×44 px) открывает меню; закрытое меню не выводится в дерево доступности
- `AppLayout` оборачивает все существующие экраны TMA (кроме «Откройте из бота») через вложенный маршрут с `<Outlet/>`; существующие пути и экраны (`/books`, `/books/:bookId/chapters`, `/chapters/:chapterId`, `/chapters/:chapterId/dictate`, `/chapters/:chapterId/edit`, `/edits/:editId`, `/export`, `/drafts`) продолжают открываться и работать; Telegram BackButton корректно закрывает открытое меню и не вызывает обработчики после размонтирования
- Тесты `TmaHeader`/`LampToggle`/`BindingDrawer`/`AppLayout` и обновлённые `routes.test.tsx`, `App.test.tsx`, `telegram/context.test.tsx` проверяют разметку и доступность шапки/меню, открытие/закрытие всеми способами, фокус, счётчик, переключение лампы без сети, работу старых маршрутов и отсутствие утечек `initData`; существующие тесты экранов обновлены под сессионный запрос без ослабления проверок
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/App.tsx`, `web/src/routes.tsx`, `web/src/paths.ts`, `web/src/api/session.ts`, `web/src/api/query.ts`, `web/src/api/context.tsx`, `web/src/components/*`, `web/src/styles/*`, `web/src/test/*` и тестами `web/src/`; сервер и защищённые пути не тронуты

### T-010: Основной экран «Глава»: активная глава, тапабельные абзацы, действия и undo
- тип: app
- статус: done
- зависит: T-009
- размер: M

**Описание**
Сделать `/` основным экраном «Глава» для активной главы из сессии: метаданные
«Позиция · слов», карточка главы с литературным текстом по абзацам (доступный
тап/клавиатура открывает правку абзаца), подсказка, нижние действия
«Диктовать»/«Правка»/«Экспорт», «Правка главы» и «Отменить последнюю правку»
с прежней семантикой; сохранить загрузку, пустые состояния и ошибки.

**Критерии приёмки**
- Маршрут `/` (`PATHS.home`) рендерит `ChapterScreen` для активной главы из `GET /api/session`; `/chapters/:chapterId` по-прежнему открывает главу по явному id (невалидный UUID → `/`); при отсутствии активной книги/главы показывается пустое состояние с объяснением и ссылкой в «Оглавление»; загрузка — скелетон, ошибка — русский текст с «Повторить», `404` — «Не найдено.», пустая глава — «Глава пока пустая»
- Разметка по прототипу: строка «Позиция N · X слов» и ссылка «Все главы →», карточка с названием главы (`--font-display`), литературным текстом и подсказкой «Нажмите на абзац, чтобы поправить текст»; абзацы разбиваются помощником `web/src/lib/paragraphs.ts` по тем же правилам, что серверный `splitParagraphs` (проверено тестом), каждый абзац — `role="button"`, `tabIndex=0`, активация `Enter`/`Space`, видимый фокус, тап/активация ведёт на `/chapters/:chapterId/edit?paragraph=N` (0-основанный индекс); контейнер текста сохраняет класс `.chapter-view__text` с `white-space: pre-wrap` без `max-height`/обрезки
- Действия: «Правка главы» в шапке экрана и нижняя «Правка» открывают свободную правку по всей главе (`/chapters/:chapterId/edit`), «Диктовать» ведёт на существующий маршрут диктовки главы (до T-014 — прежний `/chapters/:id/dictate`), «Экспорт» — на `/export?bookId=…&chapterId=…`; «Отменить последнюю правку» сохраняет прежнюю семантику (только последняя применённая правка, если текст не менялся после неё), русские сообщения, обновление кэшей `chapter`/`structure` и состояния загрузки/ошибки
- `ChapterScreen.test.tsx` обновлён и дополнен: загрузка/пустой текст/ошибка с повтором/404/нет активной главы, заголовок, позиция и объём, рендер абзацев и переход с индексом по тапу/Enter/Space, подсказка, ссылки действий, undo (успех, `chapter_changed`, `nothing_to_undo`, ошибка сети) и обновление кэшей, отсутствие `innerHTML`; существующие обязательные названия `it` для `ui-gates` сохраняются (сам `ui-gates` обновляется в части «Глава» без ослабления); тесты используют общий ответ сессии
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/screens/ChapterScreen.tsx`, `web/src/lib/paragraphs.ts`, `web/src/styles/*`, при необходимости `web/src/paths.ts`/`routes.tsx` и тестами `web/src/`; сервер и защищённые пути не тронуты

### T-011: Шторка «Правка главы»: инструкция, предпросмотр «ДО»/«ПОСЛЕ», применение и область абзаца
- тип: app
- статус: done
- зависит: T-005, T-008, T-010
- размер: M

**Описание**
Перенести экраны «Правка» и «Предпросмотр правки» в нижнюю шторку «Правка
главы» по прототипу: вкладки «Голосом»/«Текстом», инструкция, «Составить
план», предпросмотр «ДО»/«ПОСЛЕ» с «Назад» и «Применить», состояния
загрузки/ошибок; при открытии с `paragraphIndex` шторка показывает, что
правка ограничена выбранным абзацем, и передаёт область в API.

**Критерии приёмки**
- `EditSheet` на базе `BottomSheet` открывается поверх «Главы» с маршрутов `/chapters/:id/edit` (без области — свободная правка по всей главе), `/chapters/:id/edit?paragraph=N` (область абзаца) и `/edits/:editId` (шаг предпросмотра по `GET /api/edits/:editId`); перезагрузка `/edits/:id` сохраняет предпросмотр, невалидный UUID ведёт на `/`, `404` показывает «Не найдено.», ошибки загрузки — русский текст с повтором; прежние `EditScreen`/`EditPreviewScreen` заменяются шторкой, их сценарии сохранены
- Шаг 1: `SegmentedTabs` «Голосом»/«Текстом» (видна только активная панель по контракту `[hidden] { display: none; }`, введённый текст/запись/ошибки не теряются при переключении); при заданной области — плашка «Правка абзаца N» и пояснение, что изменения коснутся только выбранного абзаца; голос — запись/остановка/отмена с таймером, волной, лимитами 10 мин, подсказками и прежними русскими ошибками микрофона/записи; текст — поле инструкции и кнопка «Составить план»; отправка идёт с `Idempotency-Key` и `paragraphIndex` (тело текста или заголовок `X-Edit-Paragraph-Index` голоса); без области `paragraphIndex`/заголовок не отправляются
- Ошибки шага 1 показываются по-русски внутри шторки без закрытия и потери введённого: `400 invalid_paragraph` (с обновлением главы), `422 scope_violation`, `400 validation_error`, `409 no_active_chapter`, `502 planning_failed`/`asr_failed`, `503`/сеть; повтор после ошибки использует тот же `Idempotency-Key` для той же попытки и не создаёт вторую правку; глава до подтверждения не меняется
- Шаг 2: `summary`, мета «Абзац N · глава «…»», блоки «ДО» и «ПОСЛЕ» с классом `.edit-preview__fragment-text` (`white-space: pre-wrap`, `max-height`, `overflow-y: auto` без обрезки), кнопки «Назад» и «Применить»; «Применить» вызывает `POST /api/edits/:editId/apply`, закрывает шторку, обновляет кэши главы/структуры и показывает уведомление; `409 edit_stale`/`edit_already_decided`/`edit_not_active_chapter`/`no_active_chapter`/`503`/сеть показывают русские сообщения и дают повторить/построить заново без изменения главы; «Назад» вызывает `POST /api/edits/:editId/reject` (глава не меняется) и возвращает к шагу инструкции с сохранением области, ошибка отказа показывается с повтором
- Тесты шторки (новый `EditSheet.test.tsx` или обновлённые `EditScreen.test.tsx`/`EditPreviewScreen.test.tsx`) покрывают оба шага, оба способа инструкции, свободную и абзацную правку, `400`/`422`/`409`/`502`/сеть, повтор с тем же ключом, «Назад»/«Применить», перезагрузку `/edits/:id` и 404, состояния загрузки/пустой инструкции/ошибки ASR/загрузки предпросмотра, обновление кэшей и отсутствие `innerHTML`; `ui-gates.test.tsx` обновлён в части экрана правки без ослабления; существующие сценарии правок сохранены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/components/EditSheet.tsx`, `web/src/screens/ChapterScreen.tsx`, `web/src/routes.tsx`, `web/src/paths.ts`, `web/src/styles/*` и тестами `web/src/`; домен, сервисы, обработчики (кроме уже сделанных в T-004/T-005) и защищённые пути не тронуты

### T-012: Единое «Оглавление»: книги и главы, все действия и формы
- тип: app
- статус: done
- зависит: T-003, T-008, T-009
- размер: M

**Описание**
Объединить экраны «Книги» и «Главы» в единое «Оглавление» по прототипу:
карточки книг с бейджем «Активная» и главами, выбор активной книги/главы,
добавление книги и главы через формы с названием, переименование и удаление
книг/глав, перемещение глав выше/ниже; сохранить все прежние валидации,
подтверждения и поведение кэшей.

**Критерии приёмки**
- Добавлен маршрут `/toc` (`PATHS.toc`) с `TocScreen`; старые `/books` и `/books/:bookId/chapters` (включая невалидные id) редиректят на `/toc`; пункт меню «Оглавление» и ссылки «Все главы →»/пустых состояний ведут на `/toc`; `BooksScreen`/`ChaptersScreen` заменены, их сценарии и тесты перенесены в `TocScreen.test.tsx` без ослабления
- Карточка книги показывает бейдж «Активная», название, число глав/объём, кнопку «Выбрать» для неактивной книги (активация книги, обновление `books`/`structure`/`session`/заголовка), действия «Переименовать» (форма в `BottomSheet` с текущим названием → `PATCH /api/books/:bookId`, ошибки сервера по-русски, введённое не теряется, кэши обновляются) и «Удалить» (инлайн-подтверждение по правилам 008: одновременно одно подтверждение, блокировка на время запроса, `404` → «Не найдено.» с обновлением, `503`/сеть оставляют элемент с повтором, после `204` инвалидация/удаление `structure`, `chapter`, `books`, `session`, `dictation-texts`)
- В карточке каждой книги доступны её главы (активная книга раскрыта, остальные раскрываются): открытие главы активирует книгу при необходимости, затем главу (`POST /api/books/:id/activate`, `POST /api/chapters/:id/activate`) и ведёт на `/`; переименование главы (`PATCH /api/chapters/:id`, поле с текущим названием, серверная валидация 1…200/однострочность, ошибки без потери ввода), перемещение «Выше»/«Ниже» (`POST /api/chapters/:id/move`; для первой/последней действие недоступно, структура и позиции `0…N-1` обновляются), удаление с инлайн-подтверждением и прежними правилами/кэшами (включая перенумерацию и сброс активной главы); кнопка «Добавить главу» у книги открывает форму с названием (`POST /api/books/:bookId/chapters`) и обновляет структуру/книги/сессию
- Кнопка «Новая книга» открывает форму с полем названия (`POST /api/books`): созданная книга становится активной, обновляются `books`/`session`/`structure`, пустое/пробельное/длинное (>200) название даёт русскую ошибку сервера, введённое сохраняется, кнопка блокируется на время запроса; дублирования серверной валидации в UI нет
- Длинные названия и группы действий переносятся (`overflow-wrap`, `min-width: 0`, `flex-wrap`), на ширинах 320–430 px нет горизонтальной прокрутки, зоны интерактивных элементов ≥44×44 px; состояния загрузки/пустых книг/пустых глав/ошибок с повтором сохранены; `innerHTML`/`dangerouslySetInnerHTML` не используются
- Тесты `TocScreen.test.tsx`, `routes.test.tsx`, `ui-gates.test.tsx` (в части «Оглавление») покрывают все действия, формы, ошибки (`400`/`404`/`409`/`503`/сеть), блокировки, кэши, редиректы старых путей и отсутствие утечек; существующие проверки поведения книг/глав не ослаблены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/screens/TocScreen.tsx` (и удалением/заменой `BooksScreen.tsx`/`ChaptersScreen.tsx`), `web/src/api/books.ts`, `web/src/components/*`, `web/src/styles/*`, `web/src/routes.tsx`, `web/src/paths.ts` и тестами `web/src/`; сервер (кроме T-003) и защищённые пути не тронуты

### T-013: «Черновики» и шторка «Просмотр черновика»: серверный поиск, название, статусы, цель и подтверждение
- тип: app
- статус: done
- зависит: T-002, T-008, T-009
- размер: M

**Описание**
Переработать «Черновики» под прототип: счётчик, серверный поиск по названию и
тексту, карточки с названием (фолбэк «Без названия»), статусами, целью,
временем, превью и действиями «Записать»/«Открыть»; полноценная нижняя шторка
«Просмотр черновика» с редактируемым названием, выбором целевой книги/главы
для любого черновика (включая удалённую цель), переключателем «Исходный»/
«Отформатированный», полным текстом, удалением и подтверждением записи в
главу.

**Критерии приёмки**
- `DraftsScreen`: счётчик, `SearchField` с запросом на сервер `GET /api/dictation/texts?q=…` (debounce ≤300 мс, отмена/игнорирование устаревших ответов, пустой/пробельный запрос возвращает весь список, клиентской фильтрации нет, ошибка поиска — русский текст с повтором, список не блокируется полной перезагрузкой); карточки показывают статус (`StatusBadge`), название или «Без названия» при `null`/пустом, цель или «Цель не выбрана», время, превью и кнопки «Записать»/«Открыть»; пустой список и пустой результат поиска («Ничего не найдено» с подсказкой очистить поиск); опрос статусов обновляет карточки и открытую шторку без перезагрузки; счётчик в меню обновляется
- `web/src/api/dictation-texts.ts`: `list({ q? })` кодирует `q` в query, `rename(textId, title)` вызывает `PATCH /api/dictation/texts/:textId` с `{ title }`; ключи списка учитывают `q` (`["dictation-texts", q]`), инвалидация идёт по префиксу `["dictation-texts"]`; типы ответов берутся из контрактов, `title: string | null`
- `DraftSheet` (`BottomSheet`) открывается «Открыть»/«Записать»: бейдж состояния и статус форматирования, целевая книга/глава, метаданные; редактируемое название (режим «Изменить название» → поле + «Сохранить»): пустая/пробельная строка или `null` очищают название (UI показывает «Без названия»), ошибка `400` (включая >200) показывается по-русски и введённый текст остаётся в поле, `404` — «Не найдено.» с обновлением, `503`/сеть дают повтор без потери текста; переименование идемпотентно
- В шторке доступен выбор целевой книги и главы для любого черновика, включая случай отсутствующей/удалённой цели (книги и главы — из существующих API, выбор передаётся в `confirm` как явный `chapterId` и не пишется в запись до подтверждения); переключатель «Исходный»/«Отформатированный» (`SegmentedTabs`, недоступный вариант поясняется по `hasFormatted`/`formatStatus`); полный текст в прокручиваемом блоке `.drafts__full-text` без обрезки; при `failed`/`idle` доступно «Отформатировать»/«Повторить форматирование» (`POST .../format`, `202`, опрос обновляет статус)
- «Удалить» использует инлайн-подтверждение «Удалить?»/«Да»/«Отмена» (`DELETE .../texts/:textId`, блокировка на время запроса, ошибки по-русски, обновление кэшей списка/деталей/счётчика); «Записать в главу» — единственное явное подтверждение записи (`POST .../confirm` с выбранными `variant` и `chapterId`, если цель выбрана, `Idempotency-Key` на действие): `appended` обновляет главу/структуру и убирает запись из списка, `draft_saved` (удалённая/отсутствующая цель) оставляет черновик с русским сообщением, `format_not_ready`/`chapter_busy`/`503`/сеть показывают русскую ошибку и позволяют повторить; двойное нажатие не создаёт дубль
- Кнопка «Записать» на карточке выполняет явное подтверждение с целью карточки и вариантом `formatted` (если готов) иначе `raw`; при отсутствии/удалении цели открывает шторку с выбором главы; ошибки показываются на экране/в шторке, данные и превью не теряются
- Тесты `DraftsScreen.test.tsx` и тесты шторки покрывают все прежние сценарии 007 (статусы и опрос, выбор цели, удалённая цель, варианты, удаление, подтверждение, `409`/`503`/сеть) и новые (серверный поиск и пустой результат, `title`/«Без названия», переименование и ошибки 400/404, `chapterId` в `confirm`, `draft_saved`, обновление кэшей/счётчика); `ui-gates.test.tsx` обновлён в части «Черновики» без ослабления; `web/src/api/dictation.test.ts`/новые тесты клиента подтверждают query `q` и `PATCH`; `innerHTML` не используется
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/screens/DraftsScreen.tsx`, `web/src/components/DraftSheet.tsx` (или аналогичным компонентом), `web/src/api/dictation-texts.ts`, `web/src/styles/*` и тестами `web/src/`; сервер (кроме T-002), диктовка и защищённые пути не тронуты

### T-014: Экран «Диктовка» в стиле прототипа и поток «стоп записи → Черновики»
- тип: app
- статус: done
- зависит: T-009, T-013
- размер: M

**Описание**
Перевести «Диктовку» на новый визуальный стиль и поток прототипа: вкладки
«Голос»/«Текст», таймер/волна/статус записи и лимиты; стоп записи сразу
отправляет запись в черновики (ASR → черновик → форматирование) и ведёт на
`/drafts`, без промежуточной расшифровки и четырёх действий на экране.
Вкладка «Текст» по-прежнему пишет в активную главу.

**Критерии приёмки**
- Добавлен маршрут `/dictation` (`PATHS.dictation`) с `DictationScreen`; старый `/chapters/:chapterId/dictate` редиректит на `/dictation`; переход «Диктовать» с «Главы» ведёт на `/dictation`; экран оформлен в новой визуальной системе, использует `SegmentedTabs` «Голос»/«Текст» (видна ровно активная панель по `[hidden]`, `.dictation__panel[hidden] { display: none; }`, введённый текст/запись/ошибки не теряются при переключении), `Waveform`, таймер (`--font-display`, `tabular-nums`), подсказку «До 10 минут · сначала попадёт в черновик», предупреждение о лимите и русские ошибки недоступного микрофона/записи; название активной главы из сессии (или «Глава не выбрана»); голос доступен и без активной главы (сервер сохраняет цель `null`)
- Поток голоса: «Начать запись» → таймер/волна/лимиты; по остановке (кнопка «Остановить и сохранить», она же стоп записи) выполняются `POST /api/dictation/audio` (ASR, `Idempotency-Key`) → `POST /api/dictation/texts/:textId/draft` → `POST /api/dictation/texts/:textId/format` (ключи идемпотентности) → переход на `/drafts` с инвалидацией кэша черновиков/сессии; на экране нет промежуточной расшифровки и четырёх действий; в главу ничего не пишется без явного подтверждения в «Черновиках»
- Ошибки и повторы: сбой ASR/сети/загрузки сохраняет состояние записи и даёт «Повторить» с тем же `Idempotency-Key` без дубля; сбой перевода в черновик показывает русскую ошибку с повтором, не теряя распознанный текст; сбой постановки форматирования не теряет черновик — переход на `/drafts` происходит, а ошибка/повтор форматирования доступны в шторке черновика; повторные нажатия во время отправки заблокированы; `401`/`404`/`409`/`502`/`503` показываются понятным русским текстом
- Вкладка «Текст» сохраняет прежнее поведение: поле ввода, отправка `POST /api/dictation/text` с `Idempotency-Key` в активную главу, прежние состояния результата/`pending`/ошибок с повтором, лимиты и тексты; черновик из текстовой вкладки не создаётся
- Тесты `DictationScreen.test.tsx` и `DictationScreen.text.test.tsx` (с фейковыми рекордером/загрузчиком) покрывают: загрузку/ошибки/недоступный микрофон, вкладки и видимость панелей, запись/таймер/лимит, порядок вызовов `audio → draft → format` и переход на `/drafts`, ошибки и повтор с тем же ключом, отсутствие четырёх действий/расшифровки, независимость голоса от активной главы, прежнее поведение текстовой вкладки и `pending`, отсутствие `innerHTML`; `ui-gates.test.tsx` обновлён в части «Диктовка» без ослабления; существующие проверки диктовки/черновиков сохраняются
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/screens/DictationScreen.tsx`, `web/src/screens/ChapterScreen.tsx` (ссылка «Диктовать» на `/dictation`), `web/src/routes.tsx`, `web/src/paths.ts`, `web/src/api/*` (только при необходимости вызовов существующих маршрутов), `web/src/styles/*`, `web/src/test/*` и тестами `web/src/`; серверная логика диктовки/черновиков/очереди и защищённые пути не тронуты

### T-015: Экран «Экспорт» в новом визуальном стиле и каркасе
- тип: app
- статус: done
- зависит: T-009
- размер: S

**Описание**
Перенести существующий экран «Экспорт» на новый визуальный язык и оболочку:
карточки/сегменты выбора области (вся книга / глава), выбор главы, формат
Markdown/DOCX, предпросмотр имени файла, «Отправить файл в чат» и все прежние
состояния и контракт.

**Критерии приёмки**
- `ExportScreen` обновлён под дизайн-систему и `AppLayout`: выбор области и формата в виде карточек/сегментов с явным активным состоянием, выбор главы, предпросмотр «Будет отправлен: …», кнопка «Отправить файл в чат», русские состояния загрузки/ошибки/успеха, зоны ≥44×44 px, шрифты `--font-display`/`--font-body`, мобильная вёрстка 320–430 px без горизонтальной прокрутки; поведение и контракт не меняются (предвыбор из query `bookId`/`chapterId`, активная книга по умолчанию, `Idempotency-Key`, форматы Markdown/DOCX, ошибки `400`/`404`/`409`/`502`/`503`/сеть)
- Ссылки на экспорт из «Главы» и меню-переплёта открывают `/export` с нужным предвыбором; Telegram BackButton и возврат работают как раньше
- `ExportScreen.test.tsx` обновлён и дополнен проверками оформления/сегментов/активного состояния без ослабления прежних проверок (активная книга по умолчанию, пустая книга, русская ошибка, блокировка кнопки на время запроса, оформление формы); `ui-gates.test.tsx` в части «Экспорт» зелёный; `innerHTML` не используется
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/screens/ExportScreen.tsx`, `web/src/styles/*`, `web/src/api/export.ts` (только при необходимости) и тестами `web/src/`; сервер экспорта и защищённые пути не тронуты

### T-016: Финальная полировка движения, доступности и мобильных CSS-контрактов
- тип: app
- статус: done
- зависит: T-010, T-011, T-012, T-013, T-014, T-015
- размер: S

**Описание**
Довести движение и доступность всех экранов до дизайн-системы: отклик
нажатия и смена состояний ~150 ms, появление поверхностей/шторок ~220 ms,
переходы страниц/листов, подъём активной карточки, волна записи; отключение
движения при `prefers-reduced-motion`; проверить фокус, контраст, зоны 44×44 px
и отсутствие горизонтальной прокрутки на 320–430 px по CSS-контрактам.

**Критерии приёмки**
- В `styles/global.css`/`components.css` добавлены CSS-переходы и ключевые кадры по дизайн-системе: отклик кнопок/полей/вкладок и смена состояний `--motion-state` (150 ms), появление поверхностей/шторок/меню `--motion-surface` (220 ms), переходы страниц/листов (`pageTurnOut` 220 ms / `pageTurnIn` 280 ms), подъём активной карточки (`bookRise` 320 ms), волна записи (`wavePulse` 720 ms); только CSS без новых зависимостей и JS-таймеров, эффекты не блокируют ввод, не задерживают действия и не скрывают контент от тестов
- Блок `@media (prefers-reduced-motion: reduce)` отключает/минимизирует все анимации, переходы и трансформации (включая волну, подъём карточки, page-turn, shimmer и `:active`) при сохраняющемся понятном текстовом/статичном индикаторе загрузки; наличие и содержание правила проверяется в `tokens.test.ts`
- Соблюдены доступность и мобильность во всех экранах и шторках: видимый фокус в обеих модах, контраст ключевых пар обеих палитр, интерактивные элементы и кнопки закрытия ≥44×44 px, отсутствие горизонтальной прокрутки и обрезанных подписей на 320–430 px (`overflow-wrap`, `min-width: 0`, `flex-wrap`), safe-area, длинные названия и действия переносятся, `prefers-reduced-motion` уважается, диалоги/шторки/меню удерживают и возвращают фокус, закрываются Escape/фоном/кнопкой, `innerHTML`/`dangerouslySetInnerHTML` отсутствуют, внешних шрифтов/иконок/URL и новых зависимостей нет
- `tokens.test.ts`, `components.test.tsx` и затронутые компонентные тесты дополнены проверками движения, reduced-motion, контраста, фокуса, 44×44 px и отсутствия горизонтальных переполнений по CSS-контрактам без ослабления существующих проверок; компонентные тесты всех экранов и `ui-gates.test.tsx` зелёные; бандл не содержит секретов/`initData` и не растёт неоправданно
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены `web/src/styles/*`, при необходимости визуальными классами/обёртками `web/src/components/*`, `web/src/screens/*` и тестами `web/src/`; сервер и защищённые пути не тронуты

### T-017: Сквозные e2e, матрица изоляции, `ui-gates` и гигиена логов
- тип: app
- статус: done
- зависит: T-016
- размер: M

**Описание**
Закрепить новую структуру и функции сквозными in-process e2e и гейтами:
обновить `ui-gates` под новые экраны, e2e навигации/меню/лампы, «Главы» и
области абзаца, «Оглавления» (включая переименование книги), «Черновиков»
(поиск, название, цель, подтверждение), потока «Диктовка → Черновики»,
экспорта, редиректов старых маршрутов, изоляции двух авторов и чистоты логов.

**Критерии приёмки**
- `web/src/test/ui-gates.test.tsx` обновлён под новый состав экранов (не менее семи проверяемых экранов/шторок: «Глава», «Оглавление», «Черновики», «Просмотр черновика», «Диктовка», «Правка главы»/предпросмотр, «Экспорт»), их модули и обязательные названия `it` (loading/empty/error/pending и русские тексты) сохранены/обновлены без ослабления; проверка отсутствия `initData` в DOM/консоли проходит по всем маршрутам и открытым шторкам/меню
- In-process e2e (`web/src/test/e2e-*.test.tsx`, `app/test/e2e.test.ts`, `app/test/e2e-edit-wrapper.test.ts`) обновлены и покрывают: шапку/меню-переплёт/корешок и переключение «Лампа» (по умолчанию `evening`, `daylight` в рамках сессии, без запросов на сервер); основной экран «Глава» и тап по абзацу; шторку правки (свободная и абзацная, `400 invalid_paragraph`, `422 scope_violation`, `409 edit_stale` с повтором, «Назад»/отказ, «Применить», перезагрузка `/edits/:id`); «Оглавление» (создание/переименование/удаление книги и главы, перемещение, активация, переименование книги `PATCH /api/books/:id`, пустые состояния); «Черновики» (серверный поиск `?q=`, `title`/«Без названия», переименование, выбор цели для любого черновика и при удалённой цели, «Исходный»/«Отформатированный», удаление, явное подтверждение записи и `draft_saved`); поток «стоп записи → черновики → /drafts»; экспорт Markdown/DOCX; редиректы старых путей (`/books`, `/books/:id/chapters`, `/chapters/:id/dictate`) и Telegram BackButton
- Матрица изоляции двух авторов (`app/test/api-isolation-matrix.test.ts`, `owner-isolation.test.ts`, `api-books.test.ts`, `api-chapters.test.ts`, `api-dictation-texts.test.ts`, `api-edits.test.ts`) покрывает новые маршруты и сценарии: переименование и поиск черновиков, переименование книги, область правки; чужие/несуществующие/невалидные id дают одинаковый `404` без названий/текста/id, данные второго автора не меняются, `ownerId` берётся только из `initData`; идемпотентность (`Idempotency-Key`) и `409` сохранены
- Логи сервера, сервисов и e2e не содержат текста рукописи/черновика, расшифровки, названий, инструкций, `username`, `telegram_id`, `initData`, `ownerId`, промптов и секретов; живых сети, токенов и `.env` нет; регрессии книг/глав/диктовки/черновиков/правок/экспорта/удаления зелёные, существующие проверки не ослаблены
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные; изменения ограничены тестами и фейками `app/test/` и `app/web/src/test/` (код приложения меняется только для исправления найденных дефектов T-001…T-016 без новых функций); защищённые пути не тронуты

## Бэклог

### T-018: Документация, ADR, индекс памяти и обновление docs-гейта
- тип: app
- статус: pending
- зависит: T-017
- размер: M

**Описание**
Обновить документацию и решения под новую структуру TMA, визуальную систему и
режимы лампы, название/поиск черновиков, переименование книги, область правки
абзаца и поток «Диктовка → Черновики»: `app/README.md`, `app/AGENTS.md`, ADR в
`app/memory/decisions/`, индекс `app/memory/MEMORY.md` и `app/test/docs.test.ts`;
ручной чек-лист владельца с чекбоксами не менять.

**Критерии приёмки**
- `app/README.md` документирует новую структуру TMA и маршруты (`/`, `/toc`, `/dictation`, `/drafts`, `/export`, `/chapters/:id`, шторки, редиректы старых путей), шапку/меню-переплёт/«корешок», ручной режим лампы (Daylight/Evening Lamp, по умолчанию `evening`, `sessionStorage` с fallback в памяти, без сохранения на бэкенде, Telegram `colorScheme` не задаёт моду), новые компоненты и CSS-контракты, `PATCH /api/dictation/texts/:textId` и `GET /api/dictation/texts?q=…` (поле `title`, миграция `006`, лимит 200, русские ошибки, `404`), `PATCH /api/books/:bookId`, область правки абзаца (`paragraphIndex`/`X-Edit-Paragraph-Index`, `400 invalid_paragraph`, `422 scope_violation`, сохранение CAS/`409` и идемпотентности), поток «стоп записи → черновики → `/drafts`» и сохранение гарантий 007; раздел troubleshooting обновлён; ручной чек-лист владельца US-1…US-7 с чекбоксами сохраняется без изменений
- `app/AGENTS.md` точечно обновлён: структура `src/` и `web/src/` отражает новые модули (`theme/lamp.ts`, компоненты шторок/меню/шапки, `TocScreen`/`EditSheet`/`DraftSheet`, `domain/edit-plan.ts` область, `domain/dictation-texts.ts` название/поиск, миграция `006`, маршруты `PATCH`), правила режима лампы, серверной валидации/поиска, области правки, тестов и секретов сохранены
- В `app/memory/decisions/` добавлены новые ADR (следующие свободные номера после ADR-068) о названии/поиске черновиков и переименовании книги, об области правки абзаца и о визуальной системе/режимах лампы/новой структуре TMA; `app/memory/MEMORY.md` дополнен ссылками на новые ADR и актуальным состоянием спеки без дублирования больших текстов
- `app/test/docs.test.ts` обновлён: проверяет наличие в документации новых маршрутов/контрактов/ошибок, поля `title` и миграции `006`, режима лампы/`data-lamp`/`sessionStorage`/`prefers-reduced-motion`, области правки абзаца, новых ADR и ссылок индекса памяти; прежние проверки (неизменность ручного чек-листа с чекбоксами, отсутствие секретов/рукописей, стек/команды/структура) сохранены без ослабления; новых переменных окружения нет
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; изменения ограничены `app/README.md`, `app/AGENTS.md`, `app/memory/decisions/*`, `app/memory/MEMORY.md` и `app/test/docs.test.ts`; код приложения, другие спеки, защищённые пути и ручной чек-лист с чекбоксами не изменены

### T-020: Выровнять предпросмотр имени файла в «Экспорте» с серверным правилом
- тип: app
- статус: pending
- зависит: T-017
- размер: S

**Описание**
Замечание ревью T-015 (в памяти — цикл 34, факт `164`): предпросмотр
«Будет отправлен: <название>.<расширение>» расходится с серверным именем файла
`<транслит-слаг>-<YYYY-MM-DD>.<расширение>`, которое приходит в квитанции
(ADR-012/ADR-013), а тесты сверяют строку экрана с самой собой. Замечания
ревью T-016 (черновик `D-001`) после фикса №2 новых задач не требуют; эта
задача закрывает оставшееся открытое замечание ревью волны 009: UI перестаёт
считать производное серверное значение по своим правилам, имя в предпросмотре
совпадает с фактическим именем файла в чате.

**Критерии приёмки**
- В `app/web/src/lib/export-filename.ts` добавлена чистая функция формирования имени файла из названия цели, даты UTC и расширения формата по тем же правилам, что и серверный `app/src/adapters/export/common.ts`: та же транслитерация, слаг с фолбэком `book` для книги и `chapter` для главы, `exportDate` в формате `YYYY-MM-DD` и расширение `md`/`docx`; модуль не импортирует серверный код, `zod`, React и сеть
- `ExportScreen` показывает в предпросмотре «Будет отправлен: …» имя, совпадающее с `result.filename` квитанции для той же цели, формата и даты UTC (кириллица транслитерируется, пустое/пробельное название даёт серверный фолбэк, присутствует дата UTC), и обновляет его при смене книги/главы/формата; прежняя локальная формула `<название>.<расширение>` не используется, остальные контракты экрана (предвыбор из query, `Idempotency-Key`, форматы, ошибки, возврат) не меняются
- Добавлен паритетный тест `app/test/export-filename-parity.test.ts` (или расширение существующего теста паритета), который сравнивает UI-правило с серверными `fileName()`/`exportFileName()` на одном наборе входов: кириллица, латиница, пробелы и пунктуация, пустое и длинное (>200) название, оба фолбэка, обе даты до и после полуночи UTC, форматы `markdown` и `docx`; при расхождении любого компонента правило тест падает (проверяется мутацией)
- Тесты `app/web/src/screens/ExportScreen.test.tsx`, `app/web/src/test/ui-gates.test.tsx` и `app/web/src/test/e2e-main.test.tsx` обновлены и проверяют паритет имени в предпросмотре и квитанции, а не сверку строки экрана с самой собой; прежние проверки состояний, форматов, ошибок и доступности не ослаблены, сеть и токены не используются
- `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и `npm run build` в `app/` зелёные без сети, токенов и `.env`; серверный формат имён (`<slug>-<YYYY-MM-DD>.<ext>`, ADR-012/ADR-013) не изменён; изменения ограничены новым модулем, `app/web/src/screens/ExportScreen.tsx`, тестами и при необходимости `app/web/src/lib/*`; защищённые пути не тронуты
