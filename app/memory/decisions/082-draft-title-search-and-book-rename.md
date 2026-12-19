# ADR-082: название и поиск черновиков, переименование книги

- **Дата:** цикл 23 и 31–32 (T-001…T-003, T-012, T-013, спека
  009-tma-prototype-redesign; 18–19.12.2026)
- **Статус:** принято; детализирует ADR-069 (серверные возможности
  прототипа), опирается на ADR-052/ADR-057 (бессрочные `dictation_texts`),
  ADR-060 (маршруты `DELETE`), ADR-061/ADR-076 (удаление и «Оглавление»),
  ADR-068 (границы docs-гейта)
- **Связано:** `app/src/db/migrations/006_dictation_texts_title.sql`,
  `app/src/domain/dictation-texts.ts`,
  `app/src/db/repositories/dictation-texts.ts`,
  `app/src/db/repositories/books.ts`, `app/src/services/books.ts`,
  `app/src/services/dictation-texts.ts`, `app/src/api/contracts.ts`,
  `app/src/http/api/dto.ts`,
  `app/src/http/api/handlers/dictation-texts.ts`,
  `app/src/http/api/handlers/books.ts`, `app/web/src/api/dictation-texts.ts`,
  `app/web/src/api/books.ts`, `app/web/src/screens/DraftsScreen.tsx`,
  `app/web/src/screens/DraftSheet.tsx`, `app/web/src/screens/TocScreen.tsx`

## Контекст

Прототип «Yasnaya Polyana & Lamp» требует у черновиков название и поиск по
названию/тексту, а у книги — действие «Переименовать» в «Оглавлении». В спеке
008 этих возможностей не было: список черновиков показывал только превью и
статусы, а книгу можно было лишь создать, выбрать активной или удалить.
Заявка `D-001` разрешила расширять серверную логику там, где на макете есть
функция, которой нет в API, при сохранении всех гарантий спек 001–008 и
изоляции владельца. UI остаётся тонкой обёрткой: поиск, нормализация и
валидация выполняются сервером, а не клиентом.

## Решение

1. **Название черновика — nullable-колонка `dictation_texts.title`.**
   Аддитивная идемпотентная миграция `006_dictation_texts_title.sql`:
   `alter table dictation_texts add column if not exists title text`.
   Существующие строки получают `null`, данные и индексы не меняются. В
   `domain/dictation-texts.ts` у `DictationText` есть `title: string | null`,
   `DICTATION_TITLE_MAX_LENGTH = 200`, `DICTATION_TITLE_TOO_LONG_MESSAGE`,
   `DictationTitleTooLongError` и `normalizeDictationTitle(value)`:
   `null`/пустая/пробельная строка после `trim` → `null`, иначе строка
   длиной 0…200 code points; длиннее 200 — ошибка. Пустое название хранится
   как `null`; «Без названия» — только UI-фолбэк (`draftTitleLabel`).
2. **Поиск и переименование — на сервере.**
   `DictationTextRepository.renameTitle(ownerId, textId, title, updatedAt)`
   меняет только активную свою запись (`deleted_at is null and confirmed_at
   is null`, иначе `null`); `searchActive(ownerId, query)` ищет только
   активные записи владельца по
   `lower(coalesce(title,'')) like $2 or lower(raw_text) like $2` с
   `%<q.toLowerCase()>%` и прежним порядком `created_at desc, id desc`
   (совместимо с `pg-mem`, без `strpos`/`ESCAPE`). Сервис `rename` и
   `searchActive` не меняют статусы, тексты, формат и не удаляют записи;
   пустой после `trim` запрос возвращает весь активный список.
3. **HTTP-контракты черновиков.** `GET /api/dictation/texts?q=…` читает `q`
   через `zod`-схему (`trim`; пусто — весь список; длиннее 200 — русская
   ошибка «Строка поиска не длиннее 200 символов.», `400 validation_error`).
   `PATCH /api/dictation/texts/:textId` принимает `{ title: string | null }`,
   идемпотентен и не требует `Idempotency-Key` (`IDEMPOTENT_ROUTES` не
   менялся); успех — `200 { text }` с новым `title`; отсутствие/неверный тип
   поля и превышение 200 — `400 validation_error`/`400 title_too_long` с
   русским сообщением без потери текста; чужая, несуществующая, удалённая,
   подтверждённая запись и невалидный id дают одинаковый `404 not_found` без
   названий, текста и id; без сервиса/базы — `503 tma_unavailable`. DTO
   списка и деталей содержат `title` и не содержат `ownerId` и служебных
   полей; логи не содержат названий и текстов.
4. **Переименование книги — `PATCH /api/books/:bookId`.** В репозитории
   `updateTitle(ownerId, bookId, title)` обновляет `title` и `updated_at`
   только своей книги, сервис `renameBook` применяет общий
   `normalizeTitle(title, "book")` (1…200, существующие русские сообщения
   `ValidationError`) и отдаёт `NotFoundError` для чужой/несуществующей
   книги. Схема запроса использует ту же валидацию названия, что создание;
   ответ — `200 { book }` с фактическим `isActive`; владелец — только из
   `context.author()`; невалидный UUID и чужая/несуществующая книга дают
   одинаковый `404 not_found`; `Idempotency-Key` не требуется. Главы,
   активная книга/глава и `dictation_texts` не меняются, повтор
   идемпотентен.
5. **UI вызывает сервер и не дублирует логику.** `DraftsScreen` использует
   `SearchField`, отправляет `q` с коротким debounce (250 мс) и игнорирует
   устаревшие ответы; ключ кэша списка — `["dictation-texts", q]`,
   инвалидация идёт по префиксу `["dictation-texts"]`; пустой результат
   поиска — «Ничего не найдено» с подсказкой очистить поле. Карточка
   показывает `title` или «Без названия». `DraftSheet` (`screens/`, контейнер
   с API) переименовывает запись через `PATCH` и сохраняет введённый текст
   при ошибке; `TocScreen` переименовывает книгу в форме внутри
   `BottomSheet` и обновляет кэши `books`/`session`/заголовка шапки. Клиент
   `DictationTextsApi.list({ q? })`/`rename(textId, title)` и
   `BooksApi.rename` не фильтруют и не валидируют вместо сервера.

## Последствия

- Пользователь получает название и поиск в «Черновиках» и переименование
  книги в «Оглавлении» без упрощения прежних возможностей: подтверждение
  в главу по-прежнему только явное и через CAS `appendToChapter`, удалённая
  цель оставляет черновик (`draft_saved`), хранение бессрочно, фоновая очередь
  и `Idempotency-Key` сохранены.
- Поиск ограничен активными записями владельца и не раскрывает чужие данные,
  подтверждённые и удалённые записи; переименование не меняет статусы,
  содержимое и формат.
- Долги, зафиксированные ревью: невалидный id в `GET /api/dictation/texts/:id`
  даёт `400`, а в `PATCH` — `404` (унифицировать при следующей правке
  ресурса); `DICTATION_TITLE_TOO_LONG_MESSAGE` без точки; ключи кэша списка
  без учёта `q` внутри деталей шторки нужно проверять при изменениях
  инвалидации.
- Тесты: `dictation-texts.test.ts`, `dictation-texts-service.test.ts`,
  `migrations.test.ts`, `api-dictation-texts.test.ts`, `books.test.ts`,
  `api-books.test.ts`, `api-isolation-matrix.test.ts`,
  `api-idempotency.test.ts`, `http-hygiene.test.ts`,
  `DraftsScreen.test.tsx`, `DraftSheet.test.tsx`, `TocScreen.test.tsx`,
  `e2e-toc.test.tsx`, `e2e-drafts-ui.test.tsx`.
