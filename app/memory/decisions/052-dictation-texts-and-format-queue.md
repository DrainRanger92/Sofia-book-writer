# ADR-052: не подтверждённые тексты диктовки — бессрочное хранение в `dictation_texts`, фоновая очередь форматирования в процессе и подтверждение через CAS

**Статус:** принято (спека 007, инкремент 1 — T-001…T-004, 17.12.2026).

## Контекст

Сейчас голосовая диктовка TMA идёт одним запросом `POST /api/dictation/audio`:
ASR → LLM-форматирование → автоматическое дописывание в активную главу или
`pending_dictations` при квоте/ошибке (ADR-021, ADR-044, ADR-045). Автор не
видит распознанный текст до записи, при ошибке или квоте LLM текст теряется, а
форматирование держит запрос и блокирует следующую диктовку. Заявка D-001
требует: показывать ASR-текст, не терять его, хранить бессрочно, форматировать
в фоне, писать в главу только после явного подтверждения, а при удалённой
целевой главе сохранять текст в черновик. Инкремент T-001…T-004 добавляет
хранение, сервис, очередь и HTTP-маршруты, не меняя пока поведение старого
`POST /api/dictation/audio` (его переключит T-005). План и FR-1…FR-7 —
`specs/007-dictation-drafts/plan.md`.

## Решение

1. **Хранение — таблица `dictation_texts` (миграция `005_dictation_texts.sql`).**
   Аддитивная и идемпотентная (`create table/index if not exists`), без TTL:
   `raw_text`, `formatted_text`, `state` (`unconfirmed`/`draft`),
   `format_status` (`idle`/`queued`/`running`/`ready`/`failed`),
   `format_attempts`/`format_requested_at`/`format_started_at`/
   `format_finished_at`, `target_book_id`/`target_chapter_id` (активная книга и
   глава на момент диктовки, `on delete set null`), tombstone-поля подтверждения
   и удаления (`confirmed_at`, `confirmed_chapter_id`, `confirmed_variant`,
   `confirmed_added_words`, `deleted_at`). `owner_id` — `on delete cascade`,
   индексы `(owner_id, created_at desc)` и
   `(format_status, format_requested_at)` без партиальных условий (совместимость
   `pg-mem`). Retention-очистка `dictation_texts` не трогает; удаление — только
   мягкое, с очисткой текста. Правила переходов — в `domain/dictation-texts.ts`
   (подтверждённые/удалённые не возвращаются в активный список, готовый
   `formatted_text` не сбрасывается при переводе в черновик).
2. **Репозитории и порт.** `DictationTextRepository` (`ports/repositories.ts`)
   с `ownerId` первым аргументом: создание, список активных, чтение, перевод в
   `draft`, идемпотентная постановка форматирования, захват `queued → running`
   (`format_attempts + 1`, `format_started_at`), завершение `ready`/`failed`,
   возврат `running → queued` по аренде, захват/освобождение/фиксация
   подтверждения, мягкое удаление. Захваты — условными `update … where`, чтобы
   два параллельных тика/запроса не взяли одну задачу и не подтвердили текст
   дважды; чужой владелец не читается.
3. **Сервис `DictationTextService` (`services/dictation-texts.ts`).** Создание
   из ASR фиксирует активные книгу/главу автора на момент диктовки (пустой текст
   — доменная ошибка без записи); список/детали/черновик/удаление; `confirm`
   поддерживает `raw` и `formatted` (`formatted` — только при
   `format_status = ready`, иначе `format_not_ready`) и пишет в главу только
   через существующий CAS `ChapterService.appendToChapter` (ADR-044). Без
   явной главы используется целевая; если её нет/удалили — запись переводится
   в `draft`, глава не меняется, результат `draft_saved` с русским сообщением;
   явный чужой/несуществующий `chapterId` — `NotFoundError`. При
   `ChapterBusyError` захват освобождается, текст остаётся активным и
   повторяемым; успех и повтор фиксируют `confirmed_*`, очищают текст и не
   добавляют его в главу второй раз.
4. **Фоновая очередь `FormattingQueue` (`services/formatting-queue.ts`).** В
   процессе приложения, один воркер: `start()` / `stop()` / `wake()`, опрос
   `queued`, условный захват, вызов `LlmPort.formatTranscript(raw_text)`,
   сохранение `formatted_text` + `ready` либо `failed` с `format_finished_at`
   (любая ошибка LLM, включая квоту, сохраняет `raw_text` и не меняет главу).
   Зависшие `running` возвращаются в `queued` при старте/по истечении аренды
   (`FORMAT_QUEUE_LEASE_MS`); повторная постановка идемпотентна, после `failed`
   и для черновика — снова `queued`. Очередь не пишет в главу, не трогает
   `fragments`/`pending_dictations` и не блокирует следующую диктовку; поздний
   результат для удалённой или подтверждённой записи отбрасывается. Логи —
   только id/статус/длительность/причина, без текста, промптов, ключей и
   `initData`.
5. **HTTP-маршруты §6.2 `plan.md` (`http/api/handlers/dictation-texts.ts`).**
   `GET /api/dictation/texts` (превью 200 символов), `GET …/:textId` (полный
   текст), `POST …/:textId/format` (`202`), `POST …/:textId/draft` (`200`),
   `POST …/:textId/confirm` (`200 appended` или `draft_saved`,
   `409 format_not_ready`/`chapter_busy`, `404`), `DELETE …/:textId` (`204`).
   Мутирующие POST внесены в `IDEMPOTENT_ROUTES` (`Idempotency-Key`
   обязателен, повтор возвращает снимок ответа), владелец — только из
   `context.author()`, DTO без `ownerId` и служебных полей, чужой id и чужая
   явная глава — одинаковый `404 not_found`; без сервиса/базы — `503
   tma_unavailable`; невалидный UUID/вариант — `400 validation_error`.
6. **Проводка.** `ApiDependencies`/`ServerDeps`/`ApiDependencies` получили
   `dictationTexts` и `formattingQueue`; в `index.ts` очередь и сервис
   создаются только при наличии репозиториев и глав (в health-only — нет) и
   запускаются после миграций и HTTP-сервера; `ShutdownTarget` получил
   `formattingQueue.stop()`, `shutdown` останавливает очередь до закрытия пула.
   Старый `POST /api/dictation/audio` и его тесты не изменились.

## Последствия

- T-005 переключит `POST /api/dictation/audio` на семантику «только ASR» и
  экран «Диктовка» (выбор действия, статус форматирования, выбор варианта,
  подтверждение); T-006 добавит экран «Черновики»; T-007 удалит голосовой
  fallback бота; T-008/009 — e2e, документацию и обновление ADR-029. Этот ADR
  описывает инкремент 1 и может быть расширен T-009.
- `dictation_texts` — единственное место хранения не подтверждённых текстов и
  черновиков; TTL нет, `retention` их не удаляет, мягкое удаление сохраняет
  tombstone (`confirmed_*`/`deleted_at`).
- Очередь — не брокер и не поддерживает несколько экземпляров приложения: при
  перезапуске `running` возвращаются в `queued`, повторная обработка
  идемпотентна (риск зафиксирован в `plan.md` §12).
- Цена инкремента: dev 22,57M (4 `M`, 152 шага) + подготовка 5,13M + ревью
  3,63M / 35 шагов = **31,33M до LEARN**, без фикс-раунда, `APPROVE` + 2
  (факт `104`). Бюджеты классов и промах правил по строкам теста — факт `105`.
- Долги (замечания ревью, `011`: 238/41): двойной путь пробуждения очереди
  (`onFormatRequested` в сервисе и `formattingQueue.wake()` в обработчике);
  повторный `confirm` после удаления уже подтверждённой главы вернёт `404` при
  tombstone-записи.
