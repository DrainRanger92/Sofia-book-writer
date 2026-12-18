# ADR-069: серверные возможности прототипа 009 — название и поиск черновиков, переименование книги и область правки абзаца

- **Дата:** цикл 23 (T-001…T-005, спека 009-tma-prototype-redesign,
  18.12.2026)
- **Статус:** принято; опирается на ADR-019 (контракты глав), ADR-021/ADR-052
  (бессрочные `dictation_texts`, очередь), ADR-023/ADR-059 (план правки и
  обёртка), ADR-060 (маршруты `DELETE`), ADR-038/ADR-047 (границы приёмки)
- **Связано:** `app/src/db/migrations/006_dictation_texts_title.sql`,
  `app/src/domain/dictation-texts.ts`, `app/src/domain/edit-plan.ts`,
  `app/src/domain/errors.ts`, `app/src/ports/repositories.ts`,
  `app/src/ports/llm.ts`, `app/src/db/repositories/books.ts`,
  `app/src/db/repositories/dictation-texts.ts`,
  `app/src/services/books.ts`, `app/src/services/dictation-texts.ts`,
  `app/src/services/edits.ts`, `app/src/api/contracts.ts`,
  `app/src/http/api/dto.ts`, `app/src/http/api/handlers/books.ts`,
  `app/src/http/api/handlers/dictation-texts.ts`,
  `app/src/http/api/handlers/edits.ts`, `app/src/adapters/llm-prompts.ts`,
  `app/src/adapters/llm.ts`, `app/src/adapters/gemini/llm.ts`,
  `app/src/adapters/opencode/llm.ts`, `app/web/src/api/edits.ts`,
  `app/web/src/api/upload.ts`, `specs/009-tma-prototype-redesign/tasks.md`
  (T-001…T-005)

## Контекст

Прототип `2026-12-18-stitch-ui-prototype` («Yasnaya Polyana & Lamp») требует
от TMA трёх возможностей, которых не было в спеке 008: у черновиков должны
быть название и серверный поиск, книгу нужно переименовывать из «Оглавления»,
а правка главы по выбранному абзацу должна ограничиваться этим абзацем и на
сервере, а не только в UI. Заявка `D-001` разрешила расширять бизнес-логику
там, где на макете есть функция, которой нет в бэкенде, сохраняя все
возможности спек 001–008 и изоляцию владельца. В первом инкременте спеки 009
сделаны T-001…T-005 (API, домен, миграция, веб-клиент), UI-экраны T-006…T-018
ещё впереди; интерфейс остаётся тонкой обёрткой над API.

## Решение

1. **Название черновика — nullable-колонка `dictation_texts.title` с
   нормализацией в домене.** Аддитивная идемпотентная миграция
   `006_dictation_texts_title.sql` добавляет `title text` (`add column if not
   exists`); существующие строки получают `null`, данные/индексы не меняются.
   В `domain/dictation-texts.ts` у `DictationText` есть `title: string | null`;
   `DICTATION_TITLE_MAX_LENGTH = 200`, `DICTATION_TITLE_TOO_LONG_MESSAGE`,
   `normalizeDictationTitle` (`null`/пустая/пробельная строка → `null`, иначе
   `trim` 0…200 code points, длиннее — `DictationTitleTooLongError`) и
   нормализация поискового запроса; домен не импортирует HTTP/React/Telegram.
   Пустое название — это `null` в БД, «Без названия» — только UI-фолбэк.
2. **Серверные переименование и поиск черновиков.**
   `DictationTextRepository.renameTitle(ownerId, textId, title, updatedAt)`
   меняет только активную запись владельца (`deleted_at is null and
   confirmed_at is null`, иначе `null`); `searchActive(ownerId, query)` ищет
   только активные записи владельца по `lower(coalesce(title,'')) like $2 or
   lower(raw_text) like $2` с `%<q.toLowerCase()>%` и прежним порядком
   `created_at desc, id desc` (совместимо с `pg-mem`, без `strpos`/`ESCAPE`);
   `DictationTextService.rename`/`searchActive` не меняют статусы, тексты,
   формат и не удаляют записи (пустой запрос возвращает `listActive`).
   HTTP: `title` в DTO списка и деталей; `PATCH /api/dictation/texts/:textId`
   (тело `{ title: string | null }`, без `Idempotency-Key`, невалидный id →
   `404` до SQL, чужая/удалённая/подтверждённая/несуществующая запись →
   одинаковый `404 not_found` без названий/текста/id, >200 → `400
   title_too_long` с русским сообщением без потери ввода, `503
   tma_unavailable` без сервиса); `GET /api/dictation/texts?q=…` читает `q`
   через схему (пустой/пробельный → весь активный список, длиннее 200 →
   русская `400`). `IDEMPOTENT_ROUTES` не менялся.
3. **Переименование книги — `PATCH /api/books/:bookId`.** В
   `BookRepository.updateTitle(ownerId, bookId, title)` обновляет `title` и
   `updated_at` только своей книги; `BookService.renameBook` использует общий
   `normalizeTitle(title, "book")` (1…200, прежние русские сообщения
   `ValidationError`) и `NotFoundError` для чужой/несуществующей книги. Схема
   запроса — та же валидация названия, что у создания; ответ `200 { book }` с
   фактическим `isActive`; владелец только из `context.author()`; невалидный
   UUID и чужая/несуществующая книга → одинаковый `404 not_found`; без
   сервиса/базы → `503 tma_unavailable`; `Idempotency-Key` не требуется;
   главы, активная книга/глава и `dictation_texts` не меняются, повтор
   идемпотентен.
4. **Область правки абзаца — часть доменного плана и промпта LLM.** В
   `ports/llm.ts` `PlanEditInput` получил необязательный `paragraphIndex?`;
   `planEditUserPrompt` при заданном индексе добавляет блок ограничения
   (разрешены только `shorten_paragraph` с `paragraphIndex = N` над одним
   непустым абзацем и `replace_text`, первое вхождение `find` которого целиком
   внутри абзаца `[N]`; запрещены `move_block`, `delete_last`, другие абзацы и
   замены вне абзаца; нумерация с 0, как в нумерованном тексте), не меняя
   `PLAN_EDIT_SYSTEM_PROMPT`, `FORMAT_TRANSCRIPT_SYSTEM_PROMPT` и текст главы.
   В `domain/edit-plan.ts` чистая `validateEditParagraphScope` вызывается
   `buildEditPlan` при заданном индексе и даёт
   `EditPlanApplicationError("scope-violation")`; `scope-violation` добавлен в
   `EditPlanApplicationFailure` и `PlanningFailureReason`. Адаптеры
   `adapters/llm.ts`, `adapters/gemini/llm.ts`, `adapters/opencode/llm.ts`
   передают индекс в промпт и `buildEditPlan`, превращают нарушение области в
   `PlanningError("scope-violation")`; без индекса свободная правка работает
   как раньше. В логах — только индекс, длины и статусы, без инструкции,
   текста главы, промпта, ответа модели и ключей.
5. **HTTP и сервис области правки.** В `api/contracts.ts` —
   необязательный `paragraphIndex` (целое ≥ 0, иначе русская
   `EDIT_PARAGRAPH_INDEX_MESSAGE`), константа и схема заголовка
   `X-Edit-Paragraph-Index`, русские `EDIT_PARAGRAPH_NOT_FOUND_MESSAGE` и
   `EDIT_SCOPE_VIOLATION_MESSAGE`. В `handlers/edits.ts` текстовый запрос
   читает `paragraphIndex` из тела, голосовой — из заголовка до чтения
   тела/интейка; невалидный индекс → `400 validation_error` без загрузки
   аудио и вызова LLM. `EditService` проверяет индекс по
   `splitParagraphs(chapter.text)` до вызова LLM (отсутствие абзаца/пустая
   глава → `scope-invalid` → `400 invalid_paragraph` без создания правки и
   вызова LLM), а после проверки схемы плана повторно валидирует область
   (защита от подменённого порта; нарушение → `planning-failed` с причиной
   `scope-violation` → `422 scope_violation`); глава не меняется, правка не
   сохраняется, `Idempotency-Key` освобождается как при прочих ошибках. Веб-
   клиент (`web/src/api/edits.ts`, `web/src/api/upload.ts`) шлёт область
   только при задании; старые вызовы без неё не меняются.

## Последствия

- UI-волна спеки 009 (T-006…T-018) получает готовый серверный контракт:
  название и поиск черновиков, переименование книги и ограничение правки
  абзацем без бизнес-логики в экранах; новые маршруты не идемпотентны
  (`PATCH`/`GET`), права владельца проверяются на каждом.
- Все существующие возможности спек 001–008 сохранены: статусы и содержимое
  `dictation_texts` не меняются переименованием/поиском, `DELETE` и
  подтверждение черновиков не затронуты, ручной чек-лист владельца не
  менялся.
- Долги, зафиксированные ревью (неблокирующие): (1) `validateEditParagraphScope`
  и `applyEditOperations` по-разному трактуют `$`-шаблоны в `replace` —
  вынести общую функцию замены (иначе проверка области и применение могут
  разойтись на редком ответе модели); (2) привести
  `DICTATION_TITLE_TOO_LONG_MESSAGE` к точке/формулировке `plan.md §5.2`;
  (3) вынести дублированные `scopeLogFields` и маппинг `scope-violation` из
  `adapters/llm.ts` и `adapters/opencode/llm.ts`; (4) невалидный id в `GET
  /api/dictation/texts/:textId` даёт `400`, а в `PATCH` — `404` (по критерию
  T-002 допустимо, но стоит унифицировать при следующей правке ресурса).
- Файлы `app/src/db/migrations/006_dictation_texts_title.sql` и
  `app/web/src/api/edits.test.ts` созданы untracked — оркестратору добавить их
  в коммит (`git add -N` разработчиком снова не сделан, повтор факта `008`).
- Вне рамок этого ADR остались запланированные, но не реализованные части
  прототипа: ламповый режим (`LampProvider`, `sessionStorage`, T-007),
  компоненты/шторки, единое «Оглавление» и экраны (T-006…T-018), а также
  будущие пользовательские шаблоны интерфейса (в `D-001` зафиксировано, что
  текущий шаблон один, лампа — его часть, выбор шаблонов — позже).
