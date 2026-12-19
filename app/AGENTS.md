# Приложение Sofia-book-writer

Стек зафиксирован в `specs/002-mvp/plan.md` (§2–§3). В приложении есть
Postgres-схема, книги, главы и диктовка. Бот спеки 002 начинался с команд книг и
глав (T-001…T-005), но по T-017 спеки 003 и T-007 спеки 007 оставлен только вход
в TMA; голосовые обновления бот игнорирует (ADR-029, ADR-055). Книги, главы,
голосовая и текстовая диктовка, правки с подтверждением (T-006…T-011, T-018,
T-019) и экспорт Markdown/DOCX в чат (T-012, T-013, T-014) живут в экранах
мини-приложения. Аудит изоляции по владельцу выполнен (T-015);
сквозной сценарий MVP на моках и отчёт p50/p95 по метрикам диктовок — T-016. Разбор
наблюдаемой формы ответа Gemini (`steps[].content[].text`) и одна резервная форма
`generateContent` для ASR — T-020. Финальная документация запуска, переменных
окружения, пилотного чек-листа US-1…US-7 и ручной проверки DOCX — `README.md`
(T-017, чек-лист и TMA-разделы обновлены в T-022). Общий HTTP-сервер TMA (спека 003): `/health`, `/ready`, JSON API под
`/api`, проверка Telegram `initData` на каждом запросе, идемпотентная сессия
автора и статика с SPA-fallback — T-001. Идемпотентность создающих запросов
через `Idempotency-Key`, таблицу `api_requests`, повтор, `409 busy` и очистку
по TTL — T-002. API книг TMA: список владельца, создание с валидацией и
`zod`-контрактами, переключение активной книги — T-003. HTTP-контракт глав:
структура с объёмами, создание, переименование, перестановка выше/ниже и выбор
активной главы с непрерывным порядком `0…N-1` — T-004. Полный текст главы,
её книга и активная глава для экрана «Глава» — T-005. Каркас мини-приложения
`web/`: Vite + React + TypeScript + React Router + TanStack Query, дизайн-токены
и базовые компоненты, единственный адаптер Telegram, API-клиент с `initData`,
маршруты экранов и `dev:web` — T-006. Первый рабочий экран TMA «Книги»: список
владельца с активной книгой, создание с валидацией и `Idempotency-Key`,
переключение активной, загрузка/пустое состояние/ошибка с повтором, 401 без
запросов к данным и компонентный тест на фейковом API — T-007. Экран «Главы»:
структура книги с объёмами и итогом, активной главой, добавлением,
переименованием, перестановкой «выше/ниже», выбором и переходом в главу — T-008.
Экран «Глава»: название книги и главы, объём, полный текст с сохранёнными
переносами строк и без обрезки, состояния загрузки/пустого текста/ошибки с
повтором и возврат к главам книги — T-009. API диктовки TMA: приём загруженного
аудио тем же аудиослоем с лимитами 600 с/20 МБ и TTL 24 ч, голос и текст через
тот же ASR → LLM → активную главу, отложенный текст и его однократное
применение — T-010. API предпросмотра правки TMA: план для активной главы,
сохранение `proposed` и детерминированный фрагмент затронутого абзаца без
изменения текста главы — T-011. HTTP-решение по правке TMA: применение плана,
отказ и отмена последней правки одной транзакцией с блокировкой главы,
обновлённая глава в ответе и `409` на повтор, устаревший план и изменённую
главу — T-012. Экспорт TMA: `POST /api/export` собирает книгу или главу
владельца и отправляет Markdown/DOCX в его личный чат, не отдавая содержимое
мини-приложению, — T-013. Экран «Диктовка» TMA: запись голоса с таймером и
лимитом 10 минут, отмена, прогресс загрузки, «Расшифровываю…», текстовая
диктовка, результат в главе и отложенный текст с выбором главы — T-014.
Экран «Правка главы» с инструкцией голосом или текстом, предпросмотр `summary`
и фрагмента «до/после», решение и отмена последней правки на экране «Глава» —
T-015. Сквозной e2e TMA на моках Telegram WebApp и API (T-020; с 007 — семь
экранов и черновики): US-1…US-7, второй автор, бот и экспорт проходят в jsdom через настоящий
HTTP-сервер на `pg-mem` с фейковыми ASR/LLM/Telegram, микрофоном и загрузчиком.
Деплой одного сервера на Compose + Caddy и runbook — `deploy/` (T-021).
Документация TMA (T-022): `README.md` описывает запуск TMA локально через
HTTPS-туннель, сборку UI, переменные, лимиты и состояния, портируемость на
тонкую оболочку Android/iOS, пилотный чек-лист US-1…US-7 и откат; ADR-034…036 и
индекс — `memory/`.
Спека 007 (T-001…T-009): голос TMA проходит только ASR и сохраняется в бессрочной
`dictation_texts` (`unconfirmed`/`draft`, `format_status`
`idle/queued/running/ready/failed`), фоновая очередь `FormattingQueue`
форматирует в процессе, подтверждение `raw`/`formatted` идёт через CAS
`appendToChapter`, а удалённая/отсутствующая целевая глава даёт `draft_saved` и
черновик; `pending_dictations` и его TTL не изменились (только текстовая
диктовка). Экран «Черновики» (`/drafts`) показывает список, статусы, полный
текст и действия; бот голосовые игнорирует (ADR-052…ADR-057). Документация и
`test/docs.test.ts` обновлены в T-009.
Спека 008 (T-001…T-012): `PLAN_EDIT_SYSTEM_PROMPT` требует обязательное поле
`type` и плоскую форму операций, а `parseModelEditPlan` нормализует только
однозначную обёртку `{"<тип>": {…}}` до строгой схемы; `DELETE`-маршруты книги
и главы (`204` без тела, без `Idempotency-Key`, единый `404`, каскад и
перенумерация, черновики сохраняются) и удаление в TMA с инлайн-подтверждением
«Удалить?»/«Да»/«Отмена»; обновлённый визуальный слой (тёплые темы light/dark,
токены, компоненты, все семь экранов, CSS-эффекты и `prefers-reduced-motion`);
сквозные e2e удаления и обёртки плана — T-011, документация, ADR и docs-гейт —
T-012.
Спека 009 (T-001…T-019): перенос TMA на визуальную систему «Yasnaya Polyana &
Lamp» и структуру прототипа — основной экран «Глава» `/` с тапабельными
абзацами, единое «Оглавление» `/toc` (старые `/books`,
`/books/:bookId/chapters` редиректят), меню-переплёт с «корешком» и шапкой
(`TmaHeader`, `LampToggle`, `BindingDrawer`, `AppLayout`), нижние шторки
«Правка главы» (`EditSheet`) и «Просмотр черновика» (`DraftSheet`), «Диктовка»
`/dictation` (старый `/chapters/:id/dictate` редиректит) с потоком «стоп записи →
черновики → `/drafts`» и «Экспорт» `/export`. Режим лампы — ручной локальный
для сессии (`theme/lamp.ts`, `LampProvider`, `sessionStorage` с fallback в
памяти, по умолчанию `evening`, `data-lamp`, без бэкенда и Telegram
`colorScheme`). Серверные расширения: `title` и поиск черновиков (`PATCH
/api/dictation/texts/:textId`, `GET /api/dictation/texts?q=…`, миграция
`006_dictation_texts_title.sql`), переименование книги (`PATCH
/api/books/:bookId`) и область правки абзаца (`paragraphIndex`/
`X-Edit-Paragraph-Index`, `400 invalid_paragraph`, `422 scope_violation`).
Документация, ADR-082…ADR-084, индекс памяти и `test/docs.test.ts` обновлены в
T-018; T-019 устранил флейк проверки `-1` в тесте идемпотентности области;
ручной чек-лист владельца с чекбоксами не менялся, новых переменных окружения
нет.

## Правила и границы

- **UI:** React 19 + Vite + React Router + TanStack Query в `web/`; тот же
  `web/dist` раздаёт сервер из `TMA_STATIC_DIR`, отдельного UI-процесса в
  production нет.
- **Telegram — одна точка.** `web/src/telegram/adapter.ts` — единственный файл,
  который читает `window.Telegram.WebApp`; экраны, компоненты и API-клиент
  получают `initData`, тему, safe-area и back-кнопку только через
  `TelegramContext`. Мост `window.__SOFIA_NATIVE__` приоритетнее WebApp и
  используется будущей оболочкой Android/iOS; Telegram SDK-пакет не
  подключается.
- **API-контракты — один источник.** Запросы и ответы описаны `zod`-схемами в
  `src/api/contracts.ts`; HTTP-слой отдаёт DTO из `src/http/api/dto.ts` без
  `ownerId` и служебных полей, владелец — только из проверенного `initData`.
  UI берёт типы из `@contracts`, а не дублирует их.
- **Домен не знает HTTP и React.** `src/domain/`, `src/services/` и
  `src/ports/` не импортируют `http/`, `web/`, React, grammY и Telegram WebApp;
  HTTP-слой только аутентифицирует, валидирует и вызывает сервис, адаптеры
  (Telegram, Gemini/Groq, файлы) стоят на границе за портами. Бот и TMA
  используют одни и те же сервисы.
- **Тесты без сети.** `npm test` не ходит во внешнюю сеть, не читает `.env`, не
  требует токенов и живого Postgres: внешние вызовы — фейки за портами, SQL —
  `pg-mem`, UI — jsdom + Testing Library, сборка сканируется на секреты и
  Telegram SDK. Opt-in live-тесты включаются только `TEST_DATABASE_URL`.
- **Провайдеры по умолчанию.** ASR — Groq (`ASR_PROVIDER` пуст или `groq`), без
  резерва Gemini; LLM — opencode-go (`LLM_PROVIDER` пуст или `opencode-go`),
  модель `OPENCODE_GO_MODEL` (пусто = `deepseek-v4.1-flash`), необязательная
  `OPENCODE_GO_SESSION` (заголовок `x-opencode-session`). Gemini-адаптер остаётся
  в коде, но по умолчанию не создаётся и не вызывается; `GEMINI_API_KEY` для
  работы по умолчанию не нужен; `ASR_PROVIDER=gemini`/`LLM_PROVIDER=gemini` —
  только явный совместимый выбор. `OPENCODE_GO_API_KEY` — ключ подписки
  агентов: только локальный env (`app/.env` или `deploy/phone/.env`) с правами
  `0600`, не в репозитории, `deploy/.env.example`, логах и клиентском бандле.
- **Стенд на Linux-телефоне.** Входная точка — `deploy/phone/stand.sh`
  (`install`/`start`/`stop`/`restart`/`update`/`status`/`logs`/`health`/
  `tunnel`/`tunnel-stop`), runbook и ручной чек-лист — `deploy/phone/README.md`.
  Нативные Node.js 22+, Postgres 16+ (`initdb`/`pg_ctl`/`psql`) и `cloudflared`
  под пользователем телефона: без Docker, контейнеров и локального Whisper;
  прод-артефакты `deploy/Dockerfile`, `deploy/docker-compose.yml`,
  `deploy/Caddyfile` стендом не используются. Env стенда —
  `deploy/phone/.env` (`0600`, в `.gitignore`), шаблон — `deploy/phone/.env.example`
  только с пустыми значениями; секреты, `initData` и текст рукописей не
  печатаются в выводе и логах. `cloudflared` quick tunnel обновляет
  `TMA_PUBLIC_URL` и меню-кнопку (`setChatMenuButton`), URL меняется при каждом
  запуске — TMA открывается заново из бота, старые вкладки получают
  `403 forbidden_origin`. VPN для Groq (в России без VPN `403`) настраивается на
  телефоне вне кода и скриптов; VPS + WireGuard/Caddy — позже, на проде. Живой
  прогон на телефоне выполняет вручную владелец (человек), отдельной
  задачи-приёмки с evidence нет.
- **Удаление в TMA (спека 008).** Кнопка «Удалить» в карточке книги
  (`BooksScreen.tsx`) и строке главы (`ChaptersScreen.tsx`) открывает
  инлайн-подтверждение «Удалить?»/«Да»/«Отмена» внутри элемента (без модальных
  окон и ввода названия), одно открытое подтверждение на список; `BooksApi.remove`
  и `ChaptersApi.remove` вызывают `DELETE /api/books/:bookId` /
  `DELETE /api/chapters/:chapterId` без `Idempotency-Key`. Синхронный guard и
  `isPending` защищают от двойного удаления; после `204` кэши обновляются по
  карте (`structure`, `chapter`, `books`, `dictation-texts`), при удалении
  активной книги/главы сервер сбрасывает активную сущность, а последний
  элемент даёт пустое состояние; `404` — «Не найдено.» без повтора, `503`/сеть
  оставляют элемент и подтверждение для повтора. `innerHTML`/
  `dangerouslySetInnerHTML` не используются.
- **Визуальный слой и движение TMA (спека 008).** Тёплые темы light/dark,
  токены, шрифты, фокус, тени/радиусы и движение — только в
  `web/src/styles/tokens.css` и `global.css`; компоненты и все семь экранов
  оформлены в `components.css` в терминах токенов, разметка меняется
  аддитивно. Новые цвета/длительности не задаются магическими значениями,
  внешние шрифты и зависимости не подключаются, контраст обеих тем и CSS-классы
  проверяет `web/src/styles/tokens.test.ts`. Любые эффекты — CSS-only
  (`enter-up`, `details-reveal`, `loading-shimmer`, `toast-in`, `button-spin`,
  `:active`) с длительностью из `--transition-base` (≤250 ms), без
  JS-таймеров; `@media (prefers-reduced-motion: reduce)` в `global.css` и
  `components.css` отключает анимации, переходы и трансформации, сохраняя
  статичный индикатор и подпись загрузки. Визуальную приёмку выполняет
  владелец вручную (ADR-047/ADR-058).
- **Визуальная система и режим лампы (спека 009).** Палитры «Yasnaya Polyana &
  Lamp» живут в `web/src/styles/tokens.css` под атрибутом `data-lamp` на
  `<html>`: `:root`/`[data-lamp="evening"]` — Evening Lamp (по умолчанию),
  `[data-lamp="daylight"]` — Daylight; селекторы `[data-theme]` удалены.
  Типографика — Lora (`--font-display`) и Manrope (`--font-body`) системными
  стеками, без `@font-face`/`@import`, внешних шрифтов и иконочных шрифтов
  (иконки — инлайновые SVG в `Icon`). Режим лампы ручной и локальный для
  сессии: `web/src/theme/lamp.ts` (`LampMode = "evening" | "daylight"`,
  `DEFAULT_LAMP_MODE = "evening"`, `LAMP_STORAGE_KEY = "sofia.lamp.mode"`,
  `LAMP_ATTRIBUTE = "data-lamp"`, безопасные `readStoredLampMode`/
  `writeStoredLampMode` с `try/catch`, `resolveLampMode`, `applyLampMode` с
  `meta[name="theme-color"]`), `LampProvider`/`useLampMode` в `App`; запись в
  `sessionStorage` только при явном переключении, при недоступном хранилище
  режим живёт в памяти до нового монтирования, на бэкенд не сохраняется.
  Telegram `colorScheme`/`themeParams` не задают моду (`TelegramProvider` не
  пишет `data-theme`), поле адаптера сохранено для совместимости. Движение —
  CSS-only по токенам `--motion-state`/`--motion-surface`/`--motion-page-*`/
  `--motion-book-rise`/`--motion-wave` (`@keyframes enter-up`,
  `details-reveal`, `loading-shimmer`, `toast-in`, `button-spin`, `sheet-in`,
  `backdrop-in`, `drawer-in`, `pageTurnOut`, `pageTurnIn`, `bookRise`,
  `wavePulse`); `@media (prefers-reduced-motion: reduce)` в `global.css` и
  `components.css` отключает/минимизирует анимации, переходы и трансформации,
  сохраняя статичный индикатор и подпись загрузки. Контракты и каскад
  проверяет `web/src/styles/tokens.test.ts`; `hygiene` сбрасывает `data-lamp`,
  `sessionStorage` и `theme-color`. Визуальную приёмку выполняет владелец.
- **Серверная валидация, название и поиск черновиков (спека 009).** Название
  черновика — nullable `dictation_texts.title` (аддитивная миграция
  `006_dictation_texts_title.sql`, `add column if not exists title text`), в
  домене `DICTATION_TITLE_MAX_LENGTH = 200`, `normalizeDictationTitle`
  (`null`/пустая/пробельная строка → `null`, иначе `trim` 0…200 code points,
  длиннее — `DictationTitleTooLongError`); «Без названия» — только UI-фолбэк.
  `GET /api/dictation/texts?q=…` читает `q` через `zod` (пустой → весь список,
  >200 → русская `400`) и ищет только среди активных записей владельца
  `lower(coalesce(title,'')) like $2 or lower(raw_text) like $2` (без
  `strpos`/`ESCAPE`, совместимо с `pg-mem`); поиск не меняет статусы и не
  удаляет записи. `PATCH /api/dictation/texts/:textId` (`{ title: string |
  null }`) идемпотентен и без `Idempotency-Key` (`IDEMPOTENT_ROUTES` не
  менялся), `400 validation_error`/`400 title_too_long` с русским текстом,
  одинаковый `404 not_found` для чужих/несуществующих/удалённых/подтверждённых
  и невалидных id, `503 tma_unavailable`; DTO списка и деталей содержат
  `title`. `PATCH /api/books/:bookId` переименовывает книгу через
  `BookService.renameBook`/`BookRepository.updateTitle` с общей валидацией
  1…200, `200 { book }`, `400`/`404`/`503` и без изменения глав, активных
  сущностей и черновиков. UI (`TocScreen`, `DraftsScreen`, `DraftSheet`,
  `SearchField`) вызывает API, не дублирует серверную валидацию/поиск и
  сохраняет введённый текст при ошибке. В логах нет названий и текстов.
- **Область правки абзаца (спека 009).** Абзацы нумеруются с 0 по
  `splitParagraphs`. `POST /api/edits/text` принимает `{ instruction,
  paragraphIndex? }`, `POST /api/edits/audio` — заголовок
  `X-Edit-Paragraph-Index` (проверяется до чтения тела/интейка); невалидный
  индекс — `400 validation_error` с `EDIT_PARAGRAPH_INDEX_MESSAGE`. В
  `ports/llm.ts` `PlanEditInput.paragraphIndex?`; `planEditUserPrompt` при
  заданной области разрешает только `shorten_paragraph` и `replace_text`
  внутри абзаца `[N]`, запрещая `move_block`, `delete_last`, другие абзацы и
  замену вне/с изменением числа абзацев; `domain/edit-plan.ts`
  `validateEditParagraphScope`/`buildEditPlan` дают
  `EditPlanApplicationError("scope-violation")`. `EditService` проверяет индекс
  до LLM (нет абзаца/пустая глава → `400 invalid_paragraph` без правки и LLM)
  и повторно область после схемы (нарушение → `422 scope_violation`, план не
  сохранён, глава не изменена, ключ освобождён). Адаптеры передают индекс в
  промпт/`buildEditPlan`; в логах только индекс, длины и статусы. Без
  `paragraphIndex` поведение свободной правки прежнее; CAS/`409 edit_stale`,
  `edit_already_decided`, `no_active_chapter`, `chapter_busy` и
  `Idempotency-Key` сохраняются. Веб-клиенты (`api/edits.ts`, `api/upload.ts`)
  шлют область только при задании; UI передаёт `?paragraph=N` и показывает
  плашку «Правка абзаца N».
- **Структура TMA и поток «Диктовка → Черновики» (спека 009).** `AppLayout`
  оборачивает все экраны маршрута (кроме «Откройте из бота»): `TmaHeader`
  (меню, название активной книги из `GET /api/session`, `LampToggle`),
  кнопка-«корешок» (`aria-label="Раскрыть переплёт"`), `BindingDrawer`
  (`role="dialog"`, `aria-modal`, разделы «Глава», «Черновики» со счётчиком,
  «Оглавление», «Экспорт»; Escape/фон/кнопка/выбор раздела, фокус-ловушка,
  возврат фокуса) и `TmaLayoutContext` для единственного Telegram BackButton
  (сначала закрывает меню). Маршруты: `/` — активная «Глава» из сессии,
  `/toc` — «Оглавление», `/chapters/:chapterId` — глава по id,
  `/chapters/:chapterId/edit?paragraph=N` и `/edits/:editId` — шторка
  «Правка главы» (`EditSheet`), `/dictation`, `/drafts`, `/export`;
  `/books`, `/books/:bookId`, `/books/:bookId/chapters`, `/chapters` →
  `/toc`, `/chapters/:chapterId/dictate` → `/dictation`, fallback → `/toc`,
  невалидный UUID → `/` или ближайший родитель. `BooksScreen.tsx`/
  `ChaptersScreen.tsx` — тонкие реэкспорты `TocScreen` для совместимости;
  `EditScreen`/`EditPreviewScreen` не маршрутизируются. `/dictation` после
  нажатия «Остановить и сохранить» выполняет `POST /api/dictation/audio` →
  `POST /api/dictation/texts/:textId/draft` → `POST
  /api/dictation/texts/:textId/format` (`Idempotency-Key` на попытку) и ведёт
  на `/drafts`; промежуточной расшифровки и четырёх действий на экране нет,
  вкладка «Текст» по-прежнему пишет в активную главу/`pending_dictations`.
  Экран «Диктовка» всегда запрашивает `GET /api/session` (активная глава и
  шапка), в том числе при недоступных `MediaRecorder`/микрофоне: проблема
  объясняется по-русски без ссылки на бота, а вкладка «Текст» остаётся
  доступной.
  Гарантии спеки 007 (бессрочные `dictation_texts`, ASR+фоновая очередь,
  явное подтверждение через CAS, `draft_saved` при удалённой цели, `409
  format_not_ready`/`chapter_busy`, изоляция, бот игнорирует голосовые)
  сохранены; действия и статусы перенесены в карточки/шторку «Черновиков».
  Исторические описания экранов спек 003/007/008 ниже помечены отдельно и не
  описывают текущее поведение: актуальная структура — в этом правиле и в
  `README.md` (основной экран «Глава», «Оглавление», шторки, `DraftSheet`).
- **Документация — инструкция.** `README.md` позволяет пройти сценарии без
  чтения кода; `test/docs.test.ts` проверяет ключи env, скрипты `package.json`,
  пути, маршруты и разделы-контракты, а не точные формулировки. Секреты —
  только в env/`.env` (локально), в коде, тестах, фикстурах, доках и логах их
  нет. Живой пилот US-1…US-7 на Android/iOS — ручной чек-лист, а не гейт.

## Стек

| Слой | Выбор |
| --- | --- |
| Runtime | Node.js 22 LTS, ESM (`"type": "module"`, `engines.node >= 22`) |
| Язык | TypeScript 5.x, `strict: true`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` |
| Telegram | `grammY` 1.x, long polling (T-004); адаптер — `src/adapters/telegram/` |
| Хранилище | Postgres 16+, `pg` (node-postgres), SQL-миграции в `src/db/migrations` |
| Валидация | `zod` — env и JSON-планы правок |
| Тесты | Vitest: проекты `node` (`test/`) и `web` (`web/src/**/*.test.ts(x)`, jsdom + Testing Library), без сети, токенов, `.env` и живого Postgres |
| Dev | `tsx` — запуск TS без сборки; `npm run build` → `dist/` и `web/dist`; `npm run dev:web` — Vite с proxy `/api` |
| Линт | `tsc --noEmit` для сервера и `tsc -p web/tsconfig.json` для UI; отдельного eslint в MVP нет |
| UI | `web/`: React 19, Vite, React Router, TanStack Query, CSS-переменные без UI-кита |
| Telegram в UI | один адаптер `web/src/telegram/adapter.ts` + мост `window.__SOFIA_NATIVE__`; SDK-пакет не подключается |

Зависимости фиксируются в `package-lock.json` (`npm ci` в чистой среде).
Нативные модули не используются.

## Структура `src/`

```
src/
  index.ts            # composition root: .env, конфиг, миграции, HTTP-сервер, бот,
                      # DictationTextService, FormattingQueue, retention
  config.ts           # env → типизированный Config через zod, без вывода секретов
  env-file.ts         # чтение app/.env, если файл есть
  logging.ts          # структурные JSON-логи без секретов; describeError маскирует URL
  shutdown.ts         # закрытие HTTP-сервера, пула и long polling по сигналу
  http/server.ts      # общий сервер: /health, /ready, /api/*, статика, access-лог
  http/health.ts      # GET /health → 200 {"status":"ok",...,"db":"ok|unknown"}
  http/static.ts      # TMA_STATIC_DIR, SPA-fallback, кэш и заголовки безопасности;
                      # путь разрешается realpath — symlink за каталог даёт 404
  http/security.ts    # CSP, nosniff, no-referrer, Permissions-Policy
  http/respond.ts     # JSON/text ответы HTTP-слоя
  http/api/router.ts  # method+path → handler, Origin, initData, JSON-ошибки;
                      # неожиданный сбой — в лог (code/status/describeError)
  http/api/auth.ts    # HMAC-SHA256 initData (WebAppData → токен бота) и Origin
  http/api/body.ts    # JSON/raw-аудио: лимиты байт, таймауты чтения 90 с / 180 с;
                      # readAudioBody пишет .part-файл и удаляет его до ответа
                      # (413/408/abort/сбой)
  http/api/errors.ts  # ApiError, русский конверт ошибки, доменные → HTTP
  http/api/validation.ts # zod-схема → 400 validation_error с русским текстом
  http/api/idempotency.ts # Idempotency-Key: обязательность, replay, busy, 409
  http/api/audio-upload.ts # заголовки и тело аудио WebView (MIME, 1…600 с, лимит)
  http/api/handlers/session.ts # GET /api/session: публичные данные автора
  http/api/handlers/books.ts   # GET/POST /api/books, PATCH /api/books/:bookId
                      # (renameBook, 200 {book}, 400/404/503), POST .../activate и
                      # DELETE /api/books/:bookId (204, без Idempotency-Key) поверх BookService
  http/api/handlers/chapters.ts # структура, создание, переименование, move/activate,
                      # DELETE /api/chapters/:chapterId (204, перенумерация) и
                      # полный текст главы (T-005)
  http/api/handlers/dictation.ts # голос (только ASR → dictation_texts), текст
                      # диктовки, pending: состояние и однократное применение (T-010, 007)
  http/api/handlers/dictation-texts.ts # /api/dictation/texts: список с серверным
                      # поиском ?q=, детали с title, PATCH :textId (title 0…200,
                      # title_too_long, 404), format/draft/confirm/DELETE (007/T-004, 009/T-002)
  http/api/handlers/edits.ts # правки: предпросмотр с paragraphIndex/
                      # X-Edit-Paragraph-Index (400 invalid_paragraph, 422 scope_violation),
                      # apply/reject/undo с блокировкой главы и CAS (T-011, T-012, 009/T-005)
  http/api/handlers/export.ts # POST /api/export: ExportService → файл в чат автора (T-013)
  http/api/dto.ts     # Book/Chapter/DictationText → DTO контрактов (включая title),
                      # без ownerId, Date и служебных полей
  api/contracts.ts    # zod-схемы и типы запросов/ответов книг (renameBookRequestSchema/
                      # renameBookResponseSchema), глав, диктовки, текстов/черновиков
                      # (dictationTextsList/Detail/Format/Draft/Confirm…,
                      # dictationTextTitleRequestSchema, dictationTextsListQuerySchema,
                      # title и title_too_long, dictationAudioResponseSchema), правок
                      # (paragraphIndex, EDIT_PARAGRAPH_INDEX_HEADER/EDIT_PARAGRAPH_*)
                      # и экспорта, общие для API и UI
  db/pool.ts          # пул pg, TLS по DATABASE_SSL, closePool
  db/readiness.ts     # /ready: пул + schema_migrations
  db/migrator.ts      # идемпотентный раннер SQL-миграций
  db/migrations/*.sql # схема: один файл = одна версия (003 — api_requests,
                      # 004 — позиции глав, 005_dictation_texts.sql — тексты/черновики,
                      # 006_dictation_texts_title.sql — nullable title черновика)
  db/query.ts         # Queryable: общий контракт pg.Pool и pg-mem, мапперы строк
  db/transaction.ts   # createTransactionRunner: begin/commit/rollback на соединении
  db/repositories/    # Postgres-репозитории: authors, books (+ updateTitle),
                      # chapters, audio-files (+ retention), dictation (fragments,
                      # runs), edits, pending-dictations, dictation-texts (очередь,
                      # CAS, title, renameTitle/searchActive), api-requests, index
  domain/types.ts     # Author, Book, Chapter, Edit, IncomingEvent, структура и пустые состояния
  domain/errors.ts    # NotFoundError, ValidationError, ChapterBusyError, TranscriptionError,
                      # PlanningError, ExportDeliveryError без чужих данных
  domain/export.ts    # EXPORT_FORMATS/EXPORT_SCOPES, ExportResult/ExportSummary,
                      # summarizeExport и текст пустой книги — общий для API и UI
  domain/edit-plan.ts # строгая схема EditPlan (zod) и нормализация только
                      # однозначной обёртки {"<тип>":{…}} до safeParse (без
                      # type/вложенных типов, payload не мутируется), применение операций, baseHash,
                      # validateEditParagraphScope и scope-violation для области абзаца
  domain/edit-preview.ts # предпросмотр правки: детерминированный затронутый абзац
                      # (shorten_paragraph, move_block, delete_last, replace_text)
  domain/idempotency.ts# ключ UUID, TTL 24 ч, зависание 120 с, санитайзер ответа
  domain/dictation.ts # склейка фрагментов, статусы прогонов (включая recognized),
                      # pending, TTL, downloadMs
  domain/dictation-texts.ts # DictationText (title: string | null), state unconfirmed/draft,
                      # formatStatus idle/queued/running/ready/failed, переходы,
                      # DRAFT_SAVED_MESSAGE, нормализация title 0…200
                      # (DICTATION_TITLE_MAX_LENGTH, DictationTitleTooLongError)
                      # и поискового запроса, доменные ошибки
  domain/title.ts     # нормализация названий книг и глав (1…200 символов)
  domain/word-count.ts# объём главы в словах, итог по книге
  domain/audio.ts     # лимит 600 с, TTL, расширение файла, доступность аудио
  metrics/latency.ts  # p50/p95 по dictation_runs и фикстуре, цель 60 с, отчёт без данных автора
  ports/repositories.ts # контракты репозиториев: ownerId первым аргументом,
                        # api_requests (+ системная очистка по expires_at)
  ports/transaction.ts # SqlExecutor и TransactionRunner: одна транзакция операции
  ports/messaging.ts  # MessagingPort: сообщение, callback, файл, меню-кнопка;
                      # InlineButton — callback_data или web_app URL
  ports/audio.ts      # AudioStoragePort: сохранить/удалить исходное аудио
  ports/asr.ts        # AsrPort: аудио + MIME → текст расшифровки; ASR_LANGUAGE
  ports/llm.ts        # LlmPort: formatTranscript и planEdit → EditPlan; PlanEditInput
                      # с необязательным paragraphIndex; переэкспорт типов
  ports/export.ts     # ExportStoragePort: временный файл экспорта
  services/authors.ts # ensureAuthor по telegram_id, обновление профиля
  services/books.ts   # создание/список/переключение/удаление/переименование книг (renameBook)
  services/chapters.ts# главы, перестановка, активная глава, структура с объёмом,
                      # контекст экрана «Глава» (getChapterContext)
  services/audio.ts   # доступность аудио по TTL для ASR (T-007)
  services/retention.ts # часовая очистка аудио и api_requests по TTL: cleanup и
                      # планировщик; dictation_texts и pending_dictations не трогает
  services/intake.ts  # вход загрузки TMA и текста: лимиты, MIME, запись, TTL;
                      # голосового bot-only пути нет (007/T-007)
  services/dictation.ts # голос TMA — только ASR → dictation_texts; текстовая
                      # диктовка → LLM → активная глава/pending, метрики
  services/dictation-texts.ts # список/поиск (searchActive)/переименование (rename,
                      # title 0…200, null)/детали/черновик/format/confirm/remove,
                      # владелец первым аргументом, подтверждение через CAS
  services/formatting-queue.ts # фоновая очередь в процессе: queued → running,
                      # LLM formatTranscript → ready/failed, аренда и рестарт
  services/edits.ts   # правки: инструкция (в TMA) с проверкой области абзаца
                      # (400 invalid_paragraph до LLM, 422 scope_violation после схемы),
                      # TTL режима, план, подтверждение, отказ, undo — общий для HTTP API
  services/export.ts  # экспорт книги/главы в Markdown/DOCX: формат проверяется
                      # isExportFormat, рендер, файл, sendDocument, очистка
  services/idempotency.ts # резервирование ключа, повтор, busy, освобождение
  services/session.ts # TMA-сессия: ensureAuthor + активные книга/глава, публичные данные
  services/router.ts  # тонкий bot-router: /start и /help, подсказки на старые
                      # callback/текст; голосовые — немедленный no-op (ADR-055)
  startup.ts          # planStartup: bot (токен + DATABASE_URL) или health-only
  adapters/audio/
    store.ts          # AUDIO_DIR, имена UUID, файлы 0600, каталог 0700
  adapters/export/
    common.ts         # заголовки, нормализация текста, слаг и имя файла для форматов
    markdown.ts       # чистый рендерер Markdown: `# Книга`/`## Глава`, имя файла
    docx.ts           # чистый рендерер DOCX через `docx`: Heading1/2, абзацы, MIME/имя
    renderers.ts      # ExportRenderer, реестр markdown/docx; формат из domain/export.ts
    store.ts          # EXPORT_DIR, временный файл 0600, каталог 0700, удаление
  adapters/asr.ts     # ASR: Gemini + один повтор по бюджету p95 + fallback Groq
  adapters/asr-http.ts # ASR-исходы попытки поверх общих HTTP-хелперов
  adapters/http.ts    # общие для ASR/LLM: fetch с таймаутом, классификация 429/5xx, JSON
  adapters/llm.ts     # LLM: выбор провайдера (opencode-go по умолчанию, Gemini явно),
                      # валидация плана zod, paragraphIndex, один повтор по бюджету p95
  adapters/llm-prompts.ts # русские провайдер-нейтральные промпты: PLAN_EDIT_SYSTEM_PROMPT
                      # требует плоскую операцию с обязательным type и запрещает обёртку;
                      # planEditUserPrompt добавляет ограничение области абзаца;
                      # FORMAT_TRANSCRIPT_SYSTEM_PROMPT и EDIT_PLAN_RESPONSE_SCHEMA
  adapters/opencode/
    llm.ts            # opencode-go OpenAI-совместимый chat/completions: formatTranscript/
                      # planEdit, paragraphIndex/scope-violation, без утечек текста/ключа
  adapters/gemini/
    asr.ts            # Gemini Transcribe 1: inline-аудио, ru-RU, формы steps/generateContent, ключ в заголовке
    llm.ts            # Gemini 4 Hydrogen: generateContent, responseSchema, ключ в заголовке
    prompts.ts        # русские промпты форматирования/правки и схема ответа
  adapters/groq/
    asr.ts            # Groq whisper-large-v3-turbo: multipart, fallback ASR
  adapters/telegram/
    bot.ts            # Bot, long polling, dispatch update без бизнес-логики
    update.ts         # update grammY → IncomingEvent, без сети
    messaging.ts      # MessagingPort поверх Bot API: send/callback/file,
                      # web_app-кнопки и меню-кнопка TMA; sendDocument — multipart
    texts.ts          # короткие русские тексты входа в TMA (без голосового fallback)
scripts/
  migrate.ts          # npm run migrate
  latency.ts          # npm run latency: p50/p95 по dictation_runs или фикстуре
  copy-migrations.mjs # копирует SQL в dist при сборке
```

Аудит изоляции выполнен (T-015), сквозной e2e на моках и отчёт p95 — T-016;
тесты — в `test/` (`*.test.ts`). Запуск, переменные окружения, лимиты, экспорт,
HTTPS-туннель, портируемость и пилотный чек-лист US-1…US-7 — `README.md`
(T-017, T-022); полноту документации проверяет `test/docs.test.ts`.

## Структура `web/`

```
web/
  index.html            # lang="ru", viewport-fit=cover, без Telegram SDK
  vite.config.ts        # root web, outDir dist, alias @contracts, proxy /api
  tsconfig.json         # strict + jsx react-jsx + DOM; проверяется `npm run lint`
  src/
    main.tsx            # createRoot + стили tokens/global/components
    App.tsx             # адаптер и API-клиент, QueryClient, LampProvider, RouterProvider,
                        # без initData/401 → «Откройте из бота» без запросов
    paths.ts            # PATHS экранов без React (home `/`, toc, dictation, drafts,
                        # export, chapter, edit/editParagraph, editPreview),
                        # LEGACY_PATHS (/books*), FALLBACK_PATH `/toc`, exportFromChapter
    routes.tsx          # реэкспорт PATHS, guard id, редиректы /books* и
                        # /chapters/:id/dictate, AppLayout и шторки через ChapterScreen
    telegram/adapter.ts # единственное чтение window.Telegram.WebApp; мост __SOFIA_NATIVE__
    telegram/context.tsx# TelegramProvider/useTelegram; тему/data-theme не пишет
    theme/lamp.ts       # чистое ядро режима лампы: LampMode evening/daylight,
                        # DEFAULT_LAMP_MODE, LAMP_STORAGE_KEY sofia.lamp.mode,
                        # data-lamp, sessionStorage с try/catch/fallback, theme-color
    theme/context.tsx   # LampProvider/useLampMode: состояние, явная запись,
                        # память при недоступном хранилище, без сети
    api/client.ts       # X-Telegram-Init-Data, таймаут, ApiError, onUnauthorized, RequestOptions
    api/context.tsx     # ApiClientProvider/useApiClient/useBooksApi/useChaptersApi,
                        # useDictationApi/useDictationTextsApi/useSessionApi/
                        # useEditsApi/useExportApi
    api/books.ts        # GET/POST /api/books, activate, rename (PATCH /api/books/:bookId),
                        # bookPath и remove → DELETE /api/books/:bookId без Idempotency-Key
    api/chapters.ts     # структура, текст главы, создание, переименование, move/activate,
                        # remove → DELETE /api/chapters/:chapterId без Idempotency-Key
    api/upload.ts       # XHR аудио: заголовки, onprogress, timeout, abort;
                        # необязательный X-Edit-Paragraph-Index для правки абзаца
    api/dictation.ts    # голос ASR, текстовая диктовка, pending, пути текстов
    api/dictation-texts.ts # GET/POST /api/dictation/texts*: список с ?q=, детали,
                        # PATCH переименования (title), format/draft/confirm
                        # (Idempotency-Key), DELETE; ключи ["dictation-texts", q] и кэш
    api/edits.ts        # инструкция текстом с paragraphIndex, предпросмотр,
                        # apply/reject/undo правки и обязательный Idempotency-Key инструкции
    api/export.ts       # POST /api/export: цель и формат, обязательный
                        # Idempotency-Key, квитанция sent/empty-book (T-016)
    api/session.ts      # GET /api/session: SessionInfo (activeBook/activeChapter,
                        # botUsername), info(); «Диктовка» ссылку на бота не использует
    api/query.ts        # ключи и настройки TanStack Query (session, structure,
                        # chapter, bottles/dictation-texts), повтор по кнопке
    components/         # Screen, Header, Button, Field, Card, EmptyState, ErrorState,
                        # Loading, Toast, Icon, BottomSheet.tsx (портал/фокус),
                        # Tabs/SegmentedTabs, Badge/StatusBadge, SearchField,
                        # Waveform, InlineConfirm, TmaHeader.tsx, LampToggle,
                        # BindingDrawer.tsx, AppLayout, EditSheet.tsx,
                        # TmaLayoutContext; все презентационные, без API и innerHTML
    screens/            # chapter (`/` и /chapters/:id, абзацы, шторка правки и
                        # предпросмотр), toc (TocScreen `/toc`), dictation (`/dictation`),
                        # drafts (DraftsScreen `/drafts` + DraftSheet), export (`/export`),
                        # open-from-bot; BooksScreen/ChaptersScreen — тонкие реэкспорты
                        # TocScreen для совместимости (старые EditScreen/EditPreviewScreen
                        # не маршрутизируются)
    styles/             # tokens.css (Evening Lamp по умолчанию и Daylight под
                        # data-lamp, Lora/Manrope, --lamp-glow/--lamp-border, тени,
                        # радиусы, --focus-ring, --motion-* и --transition-*, safe-area, 44px),
                        # global.css (типографика, фон, :focus-visible, prefers-reduced-motion),
                        # components.css (компоненты, шторки/меню/шапка, все экраны,
                        # keyframes enter-up/details-reveal/loading-shimmer/toast-in/
                        # button-spin/sheet-in/backdrop-in/drawer-in/pageTurn*/
                        # bookRise/wavePulse, reduced-motion; .chapter-view__text — pre-wrap
                        # без обрезки; .edit-preview__fragment-text и .drafts__full-text —
                        # прокрутка без обрезки; [hidden]-панели вкладок)
    styles/tokens.test.ts # контракт токенов: обе палитры data-lamp, контраст WCAG,
                        # safe-area, 44px, prefers-reduced-motion, каскад/классы
    lib/books-cache.ts  # активная книга в ["books"] после activate на экранах
                        # диктовки, правки и главы
    lib/paragraphs.ts   # разбиение текста на абзацы по серверным правилам splitParagraphs
    lib/validation.ts   # названия книги и главы 1…200 символов, инструкция правки
                        # 1…2000 символов, русские тексты как у API
                        # (паритет — test/validation-text-parity.test.ts)
    lib/errors.ts       # describeError/isNotFound: русский текст ошибки и 404 без повтора
    lib/words.ts        # объём в словах (1 слово, 2 слова, 5 слов), как на сервере
    lib/uuid.ts         # проверка id из URL и Idempotency-Key (UUID v4)
    lib/edit-chapter.ts # подсказка «правка → глава» в sessionStorage: reject
                        # не возвращает chapterId, а возврат должен вести в главу;
                        # не больше 20 записей на вкладку
    media/recorder.ts   # MediaRecorder-порт: MIME по поддержке, 32 кбит/с, моно,
                        # лимит 600 с и предупреждение на 570 с
    test/setup.ts       # jsdom, jest-dom, cleanup
    test/fakes.ts       # фейковые Response, Deferred, TelegramContext и управляемая
                        # back-кнопка для компонентных тестов
    test/dictation-fakes.ts  # фейковые сервер диктовки, MediaRecorder и AudioUploader
    test/dictation-render.tsx # рендер экрана диктовки без сети и микрофона
    test/edit-fakes.ts   # фейковый сервер правок (предпросмотр, apply/reject/undo)
                         # и загрузчик голосовой инструкции
    test/edit-render.tsx # рендер экранов правки и предпросмотра без сети
    test/hygiene.ts      # обёртки таймеров/XHR/MediaRecorder, сброс QueryClient,
                         # фейковые часы до useRealTimers и провал на console.error
                         # (+ stderr и возврат оригинала) (T-018)
    test/ui-gates.test.tsx    # семь экранов/шторок («Глава», «Оглавление»,
                              # «Черновики», «Просмотр черновика», «Диктовка»,
                              # «Правка главы» с предпросмотром, «Экспорт»), их it-тесты
                              # состояний и initData не в DOM/консоли (T-018, 009/T-017)
    test/hygiene.test.ts # проверка самой гигиены тестов (T-018)
    test/session.ts      # общий ответ GET /api/session для фикстур экранов
    test/drafts-fakes.ts, test/drafts-render.tsx # фейковый сервер черновиков и рендер экрана/шторки
    test/e2e-harness.tsx # in-process e2e: живой HTTP-сервер на pg-mem, loopback
                         # fetch с Origin, фейковые ASR/LLM/Telegram, запись и
                         # загрузчик, MemoryRouter на боевых маршрутах (T-020)
    test/e2e-helpers.ts  # шаги сценариев через настоящий API: книги, главы,
                         # текст, правки, проверка 404 и текста главы (T-020),
                         # общие маркеры логов без рукописи/секретов
    test/e2e-main.test.tsx      # initData, книга/главы, диктовка, правка,
                                # undo, экспорт Markdown/DOCX, пустая книга (T-020)
    test/e2e-dictation.test.tsx # повтор ключа, pending после выбора главы, поток
                                # audio → draft → format → /drafts (009)
    test/e2e-edits.test.tsx     # голосовая и текстовая правка, область абзаца
                                # (400 invalid_paragraph/422 scope_violation), stale,
                                # повтор, «Отменить» и /undo (T-020, 009)
    test/e2e-isolation.test.tsx # второй автор, поддельные id → «Не найдено.» (T-020)
    test/e2e-bot.test.tsx       # /start, голос бота — no-op, старый callback
                                # не дублируют и не меняют данные TMA (T-020, 007)
    test/e2e-drafts.test.tsx    # ASR → черновики, форматирование с задержкой,
                                # подтверждение raw/formatted, кэш (007/T-008)
    test/e2e-drafts-edge.test.tsx # удалённая цель → черновик, 409 chapter_busy,
                                # повтор Idempotency-Key (007/T-008)
    test/e2e-drafts-ui.test.tsx # поиск ?q=, название, выбор цели, варианты,
                                # подтверждение и удаление в DraftSheet (009)
    test/e2e-navigation.test.tsx # шапка, лампа evening/daylight, меню-переплёт,
                                # счётчик черновиков, BackButton, редиректы (009)
    test/e2e-toc.test.tsx      # «Оглавление»: создание/переименование/удаление
                               # книги и глав, перемещение, активация (009)
    test/e2e-deletion.test.tsx # удаление книги/главы в TMA: подтверждение, 204,
                               # кэши, активные сущности, 404/503/сеть, черновики (008/T-011)
    screens/DraftsScreen.test.tsx # «Черновики»: статусы, опрос, поиск, действия
    screens/DraftSheet.test.tsx   # шторка черновика: название, цель, варианты, confirm, удаление
    screens/TocScreen.test.tsx    # «Оглавление»: книги, главы, формы, удаление, редиректы
    screens/EditSheet.test.tsx    # шторка правки: шаги, голос/текст, область абзаца, 409
    screens/ChapterScreen.test.tsx, components/components.test.tsx,
    components/BindingDrawer.test.tsx, TmaHeader.test.tsx, LampToggle.test.tsx,
    components/AppLayout.test.tsx, theme/lamp.test.ts, theme/context.test.tsx
```

Экраны и компоненты получают Telegram-данные только через `TelegramContext`,
не импортируют Telegram SDK и не используют `innerHTML`/
`dangerouslySetInnerHTML`; тексты интерфейса на русском. `web/dist/` собирается
`vite build`, указан в `app/.gitignore`, раздаётся сервером из `TMA_STATIC_DIR`
(по умолчанию `./web/dist`). Тесты UI — `web/src/**/*.test.ts(x)` (проект `web`
в `vitest.config.ts`), исходники и границы адаптера — `test/web-build.test.ts`
(имена и характерные значения секретов, отсутствие Telegram SDK и `initData`),
а настоящий `vite build` со сканом бандла входит в `npm test`
(`SOFIA_TEST_BUILD=1`); `npm run test:build` запускает только этот гейт.

UI-гейты (T-018, 009/T-017). `npm test` запускает проекты `node` и `web`;
компонентные тесты покрывают семь экранов/шторок («Глава», «Оглавление»,
«Черновики», «Просмотр черновика», «Диктовка», «Правка главы» с
предпросмотром, «Экспорт») и состояния loading/empty/error/pending с русскими
текстами. `web/src/test/ui-gates.test.tsx` проверяет семь экранов/шторок, их
компонентные тесты, названия `it` для состояний (тело теста с `expect`, без
`it.skip`/`it.todo`/`describe.skip`) и то, что `initData` не попадает в DOM и
консоль на маршрутах, при открытом меню-переплёте и в шторках. Запрет
`innerHTML`/`dangerouslySetInnerHTML`, Telegram SDK только в
`web/src/telegram/` и единственный читатель `window.Telegram.WebApp`
(`telegram/adapter.ts`) — один источник истины `test/web-build.test.ts`, без
дубля в UI-гейте.
Режим лампы (`data-lamp`, `sessionStorage` `sofia.lamp.mode` с fallback в
памяти, по умолчанию `evening`, независимость от Telegram `colorScheme`),
safe-area, 44×44 px и mobile-first 320–430 px проверяются
`web/src/theme/lamp.test.ts`, `web/src/theme/context.test.tsx`,
`web/src/telegram/context.test.tsx`, `web/src/telegram/adapter.test.ts` и
`web/src/styles/tokens.test.ts`: проверяются обе палитры Daylight/Evening Lamp,
контраст WCAG, обязательные токены, живой селектор и каскад
`bookRise`/`pageTurn*`, `prefers-reduced-motion` и фактические `data-lamp`/
`meta[name="theme-color"]` после рендера провайдера; `test/hygiene.ts`
сбрасывает `data-lamp`, `sessionStorage` и `theme-color`. Гигиена
(`test/setup.ts`, `test/hygiene.ts`): после каждого теста снимаются таймеры
(фейковые — до пользовательского `vi.useRealTimers()`), обрываются XHR,
возвращаются подменённые `XMLHttpRequest`/`MediaRecorder`/`fetch`, очищаются
`QueryClient`-кэши, а `console.error` — провал теста, дубль в `stderr` и
возврат оригинала после файла; саму гигиену проверяет
`test/hygiene.test.ts`.
Сквозной e2e TMA (T-020). `web/src/test/e2e-*.test.tsx` запускают настоящий
HTTP API (`startAppServer`) на `pg-mem`, боевые сервисы и миграции, а экраны —
`web/src/routes.tsx` в `MemoryRouter` (диктовка и правка получают те же
компоненты с инъекцией портов записи). `fetch` заменён адаптером на
`node:http` по loopback: он ставит `Origin`, которого ждёт сервер, и
`Connection: close`, поэтому после теста не остаётся keep-alive сокетов;
`AudioUploader` отправляет фейковую запись в тот же `/api/dictation/audio`, а
`MediaRecorder` — фейковый порт. `createTestApp({ migrationsDir })` передаёт
каталог SQL явно: в jsdom у `import.meta.url` нет схемы `file:`. Внешние ASR,
LLM, Telegram и таймеры фейковые; фикстура закрывает React-дерево, сервер, пул
и временные каталоги, а гигиена `test/setup.ts` проверяет QueryClient и
таймеры. Логи сервера и сервисов в e2e проверяются на отсутствие текста
рукописи, имени, username, `telegram_id` и `initData`.
`npm run build` собирает backend и UI, `npm run lint` — оба tsconfig,
`npm run build:web`/`npm run dev:web` работают только с `web/`.
`test/docs.test.ts` проверяет скрипты, пути, env-ключи, контрактные
идентификаторы и разделы-контракты T-017 (команды запуска, long polling и
health-only, TTL/лимиты, `no-store`/SPA-fallback, troubleshooting, чекбоксы
пилота, DOCX в LibreOffice Writer), контракт T-009 спеки 007 (новые маршруты
`/api/dictation/texts*`, экран `/drafts`, статусы, ADR-029/ADR-057, отсутствие
обещаний обработки голосовых ботом), контракт T-012 спеки 008:
`DELETE /api/books/:bookId` и `DELETE /api/chapters/:chapterId`, удаление в TMA
с инлайн-подтверждением, `PLAN_EDIT_SYSTEM_PROMPT`/`parseModelEditPlan` и
правило обёртки/`type`, обновлённый визуальный стиль и
`prefers-reduced-motion`, ADR-059/ADR-067 и ссылки в `MEMORY.md`, а также
контракт T-018 спеки 009: маршруты `/`, `/toc`, `/dictation`, `/drafts`,
`/export`, шторки и редиректы; `PATCH /api/books/:bookId`; `PATCH
/api/dictation/texts/:textId` и `GET /api/dictation/texts?q=…` с `title` и
миграцией `006_dictation_texts_title.sql`; область правки абзаца
(`paragraphIndex`/`X-Edit-Paragraph-Index`, `400 invalid_paragraph`, `422
scope_violation`); режим лампы (`Daylight`/`Evening Lamp`, `evening`,
`data-lamp`, `sessionStorage`, fallback в памяти, `prefers-reduced-motion`) и
поток «Диктовка → Черновики»; новые ADR-082…ADR-084 и ссылки индекса памяти;
неизменность ручного чек-листа владельца и отсутствие секретов/рукописей;
новых переменных окружения нет; `test/web-build.test.ts` — секреты, SDK и
`initData` в исходниках и в сборке (`npm test` собирает `vite build`).

### Исторические описания экранов (спеки 003/007/008)

Текст ниже сохранён как описание экранов на момент спек 003/007/008 и не
описывает текущее поведение: актуальные маршруты, шторки и поток «Диктовка →
Черновики» заданы правилом «Структура TMA и поток „Диктовка → Черновики“
(спека 009)» выше и в `README.md`.

Экран «Книги» (T-007, спека 003 — историческое описание) берёт `ApiClient` из `ApiClientProvider`, поэтому
компонентные тесты и будущая оболочка подменяют клиент целиком: `fetchImpl`
фейковый, сеть не используется. `<App telegram client>` без `initData`
показывает «Откройте из бота» и не делает запросов к данным; `401` с сервера
переводит на тот же экран и не повторяется (в `api/query.ts` повтор — только
явной кнопкой «Повторить»). Создание книги идёт под одним `Idempotency-Key` на
попытку: ключ сбрасывается при изменении названия и после успеха, поэтому
двойное нажатие и повтор после обрыва не создают вторую книгу. Проверки —
`web/src/screens/BooksScreen.test.tsx` (список, создание, валидация,
блокировка и двойное нажатие, переключение с повторным открытием, пустое
состояние, длинный список, ошибки сети/API с повтором, 401 и отсутствие
`initData`), без сети и токенов.

Экран «Главы» (T-008, спека 003 — историческое описание, `web/src/screens/ChaptersScreen.tsx`) читает
`GET /api/books/:bookId/chapters` по `bookId` из маршрута и показывает название
книги, главы в порядке `position` с объёмом в словах, итог по книге и активную
главу (`activeChapterId` книги из `book_settings`, выделена бейджем). Создание
главы проверяет название 1…200 символов и одну строку (`lib/validation.ts`),
блокирует кнопку на время запроса, идёт под одним `Idempotency-Key` на попытку и
берёт новую структуру из ответа `201`, где новая глава уже активна, — без
полной перезагрузки и без второго `GET`. Переименование (инлайн-форма в строке
главы), «выше»/«ниже» и выбор активной вызывают `PATCH /api/chapters/:id`,
`POST /api/chapters/:id/move|activate` и кладут `structure` из ответа в
`["structure", bookId]`; порядок и непрерывные позиции `0…N-1` приходят с
сервера, а на границах списка кнопки перестановки отключены. Каждая операция
структуры блокирует остальные, чтобы параллельные ответы не перетирали кэш;
ошибка мутации показывается русским текстом в `Toast` и не меняет список.
Пустая книга показывает «Добавьте первую главу» с фокусом в форму, отсутствие
`bookId` — «Книга не выбрана» со ссылкой на книги, а чужой/несуществующий
`bookId` — «Не найдено.» без названий и id и без кнопки повтора
(`lib/errors.ts`). Ссылка «Открыть» ведёт на `/chapters/:chapterId` (экран T-009),
а возврат шапки самого списка глав — на `/books`. Проверки — `web/src/screens/ChaptersScreen.test.tsx` на
фейковом сервере глав (`web/src/test/fakes.ts`): структура, итог и активная
глава, создание с валидацией/блокировкой/идемпотентностью, переименование,
«выше»/«ниже» с непрерывным порядком, выбор, пустая книга, «книга не выбрана»,
чужой id, ошибки сети/API с повтором и 401 — без сети и токенов.

Экран «Глава» (T-009, спека 003 — историческое описание; текущий экран — по правилу «Структура TMA» выше, `web/src/screens/ChapterScreen.tsx`) читает
`GET /api/chapters/:chapterId` по `chapterId` из маршрута через
`ChaptersApi.text` (`api/chapters.ts`, тип `ChapterTextResponse` из
`@contracts`) и показывает в шапке «Глава» и название книги, в теле — название
главы, позицию и объём в словах (`lib/words.ts`), затем полный текст. Текст
выводится одним блоком `.chapter-view__text` с `white-space: pre-wrap`
(`styles/components.css`): переводы строк и крайние пробелы сохраняются, высота
не ограничивается и данные не обрезаются — длинная глава прокручивается
страницей (это же проверяет `styles/tokens.test.ts`). Полей ручного
редактирования нет и экран только для чтения; действие «Диктовать» ведёт на
экран диктовки (T-014), «Правка голосом» — на экран инструкции, «Экспорт» —
на `/export` с предвыбором книги и главы (T-016), а «Отменить
последнюю правку» вызывает `POST /api/edits/undo` (T-015). Перед отменой
сначала делается активной книга главы, если она не активна, а затем глава из
URL: сервер ищет правку в активной главе активной книги, поэтому одной
активации главы мало. Пустой и
пробельный текст дают «Глава пока пустая», загрузка — «Загрузка главы…», сбой —
русский текст с кнопкой «Повторить», а чужой/несуществующий `chapterId` —
«Не найдено.» без названий, текста и id и без повтора (`lib/errors.ts`).
Возврат ведёт на `/books/:bookId/chapters` той книги, чья глава прочитана; пока
книга неизвестна (загрузка, ошибка, `404`) — на `/books`. Ссылка в шапке и
Telegram BackButton используют один `backTo` в `Header`, поэтому ведут в одно
место. Проверки — `web/src/screens/ChapterScreen.test.tsx` на фейковом сервере
главы: загрузка, полный текст и объём, 800 абзацев без обрезки, пустой текст,
«глава не выбрана», ошибка сети с повтором, чужой/несуществующий id и возврат
ссылкой и back-кнопкой (управляемый адаптер `fakeTelegramWithBack` из
`test/fakes.ts`) — без сети и токенов.

Экран «Диктовка» (T-014, спека 007 T-005 — историческое описание, `web/src/screens/DictationScreen.tsx`)
открывается по `/chapters/:chapterId/dictate` и после чтения главы
(`GET /api/chapters/:id`) делает её активной через
`POST /api/chapters/:chapterId/activate`; если книга главы не активна, сначала
вызывается `POST /api/books/:bookId/activate`. Запись — `MediaRecorder` за
портом `media/recorder.ts`: MIME по поддержке (`audio/webm;codecs=opus` →
`audio/webm` → `audio/mp4`), битрейт 32 кбит/с, `channelCount: 1`; таймер
`мм:сс`, предупреждение на 570 с, автостоп и отправка на 600 с. «Отменить» до
отправки очищает Blob и не вызывает API, «Отменить» во время загрузки вызывает
`abort()` XHR; повторная отправка во время обработки заблокирована. Пока идёт
запрос, показаны прогресс и «Расшифровываю…»; ответ `200
{ status: "recognized", text }` содержит только ASR-текст и не меняет главу.
Экран показывает полный текст (прокрутка без обрезки) и действия «Записать в
главу» (`confirm` `raw`), «Отформатировать» (фоновая очередь: `queued` →
`running` → `ready`/`failed`), «Сохранить в черновик», «Удалить/отклонить»;
после `ready` доступен выбор варианта `raw`/`formatted` и подтверждение.
`appended` кладёт обновлённую главу в `["chapter", id]` и объём в
`["structure", bookId]`, `draft_saved` показывает сообщение о черновике,
`409 format_not_ready`/`chapter_busy` — русские тексты без потери записи.
Ошибка форматирования показывает русское сообщение и действия повтора, записи
сырого текста, черновика и удаления; новая диктовка не блокируется предыдущими
не подтверждёнными текстами. Текстовая вкладка (`POST /api/dictation/text`) и
`pending_dictations` (`GET /api/dictation/pending`, `pending/apply` один раз)
сохраняют прежнее поведение. Недоступные `MediaRecorder` и микрофон
объясняются по-русски без ссылки на бота; ссылка «Черновики» ведёт на `/drafts`. Проверки —
`web/src/screens/DictationScreen.test.tsx`, `DictationScreen.text.test.tsx`,
`web/src/media/recorder.test.ts`, `web/src/test/e2e-drafts.test.tsx` и
`e2e-drafts-edge.test.tsx`; CSS — `styles/components.css`.

Экран «Черновики» (спека 007 T-006 — историческое описание, `web/src/screens/DraftsScreen.tsx`)
открывается по `/drafts`, читает `GET /api/dictation/texts` через
`web/src/api/dictation-texts.ts` и показывает единый список не подтверждённых
текстов и черновиков владельца: подписи статусов/этапов («Не подтверждено»,
«В очереди на форматирование», «Форматируется…», «Готово: выберите вариант»,
«Ошибка форматирования», «Черновик»), цель «Целевая глава: …» или признак
черновика, превью и полный текст в `<details>` через
`GET /api/dictation/texts/:textId` (прокрутка без обрезки). Действия:
«Отформатировать»/«Повторить форматирование», «Записать в главу» (в целевую
или выбранную книгу/главу), «Сохранить в черновик», «Удалить»; мутирующие POST
идут под `Idempotency-Key` на попытку (сброс при смене действия и после
успеха), кнопки элемента блокируются, ответ точечно обновляет только свою
запись. Пока есть `queued`/`running`, TanStack Query опрашивает список
(`refetchInterval` 1000 мс, `DRAFTS_POLL_INTERVAL_MS`) и останавливается без
активных задач. Состояния: загрузка, «Черновиков пока нет», ошибка с
«Повторить», чужая/несуществующая запись — «Не найдено.» без названий, текста
и id. Тесты — `web/src/screens/DraftsScreen.test.tsx` (16 `it`),
`web/src/test/ui-gates.test.tsx` (семь экранов), `web/src/routes.test.tsx`,
`web/src/styles/tokens.test.ts` и e2e `e2e-drafts*`.

Экран «Правка главы» (T-015, спека 003 — историческое описание, `web/src/screens/EditScreen.tsx`) открывается по
`/chapters/:chapterId/edit` и после чтения главы делает её активной: сначала
`POST /api/books/:bookId/activate`, если книга не активна, затем
`POST /api/chapters/:chapterId/activate` — план правки строится для активной
главы, поэтому ссылка из заголовка без активации отменила бы или изменила другую
главу. Инструкция принимается двумя вкладками: «Голосом» (`MediaRecorder` за
портом `media/recorder.ts` → `AudioUploader` на `POST /api/edits/audio` с
`Content-Type`, `X-Audio-Duration-Sec`, прогрессом и `abort`) и «Текстом»
(`Field` с пределом 2000 символов и `POST /api/edits/text`). Оба запроса идут
под одним `Idempotency-Key` на попытку: ключ сбрасывается при изменении
инструкции и после успеха, поэтому повтор после обрыва получает ту же правку, а
не вторую. Пока сервер отвечает, видно «Готовлю правку…», а после ответа экран
запоминает главу правки (`lib/edit-chapter.ts`) и открывает `/edits/:editId`.
Ошибка ASR/LLM (`502 asr_failed`/`planning_failed`), `409 busy` («Дождитесь
окончания обработки.») и сетевой сбой показываются русским текстом: запись или
введённый текст остаются на месте, «Повторить» отправляет их повторно с тем же
ключом. «Отменить запись» очищает Blob и не вызывает API; уход с экрана
останавливает запись, обрывает загрузку и текстовую инструкцию (поздний ответ
не открывает предпросмотр), а переключение вкладки сбрасывает ошибку и
«Повторить» прошлого способа. Проверки — `EditScreen.test.tsx` на
фейковом сервере правок (`test/edit-fakes.ts`), запись — `FakeMediaRecorder` из
`test/dictation-fakes.ts`.

Экран «Предпросмотр правки» (T-015, спека 003 — историческое описание, `web/src/screens/EditPreviewScreen.tsx`)
открывается по `/edits/:editId` и восстанавливает предпросмотр из
`GET /api/edits/:editId`: `summary`, название главы и затронутый фрагмент
«до/после». Сервер пересчитывает фрагмент по сохранённому плану (ADR-023),
поэтому перезагрузка страницы не теряет правку, а чужая/несуществующая правка
даёт «Не найдено.» без названий, текста и id и без «Повторить». «Применить»
вызывает `POST /api/edits/:editId/apply`, кладёт главу и объём в
`["chapter", id]`/`["structure", bookId]` и возвращает на `/chapters/:chapterId`
(глава приходит в ответе, поэтому второго `GET` нет); «Отменить» вызывает
`reject`, текст главы не меняется, и возврат ведёт в ту же главу по подсказке
из `sessionStorage` (правку, открытую по прямой ссылке, возвращает к `/books`).
Устаревший план и повторное решение (`409 edit_stale`/`edit_already_decided`)
показываются русским текстом, не теряют `summary` и фрагмент, не блокируют
возврат и предлагают «Построить правку заново». Фрагмент выводится двумя
блоками `.edit-preview__fragment-text` с `white-space: pre-wrap` и прокруткой
внутри блока (`max-height`/`overflow-y` в `styles/components.css`), поэтому
длинный абзац не обрезается, а полный текст главы доступен по возврату.
Проверки — `EditPreviewScreen.test.tsx`: загрузка, перезагрузка, длинный
фрагмент, «Применить» с обновлением главы, «Отменить» без изменения текста,
stale, повторное решение, отказ с ошибкой и чужой id; сеть не используется.

Экран «Экспорт» (T-016, спека 003 — историческое описание, `web/src/screens/ExportScreen.tsx`) открывается по
`/export` и собирает файл через `POST /api/export`, не скачивая его: сервер
отправляет Markdown/DOCX в личный чат автора (ADR-025), а TMA получает квитанцию
`{ kind: "sent", filename, format }` и показывает «Файл отправлен в чат бота» с
именем файла; ссылки на скачивание и предпросмотра содержимого нет. Книги
владельца читает `GET /api/books` (`BooksApi.list`), главы выбранной книги —
`GET /api/books/:bookId/chapters`; по умолчанию выбирается активная книга, а при
её отсутствии экран ждёт выбора и не запрашивает структуру. После выбора книги
видны её главы, итог и варианты «Вся книга»/«Глава»; при выборе «Глава»
подставляется первая глава. Формат Markdown или DOCX выбирается явно и без
умолчания (`EXPORT_FORMAT_REQUIRED_MESSAGE` в `api/export.ts`), поэтому пустой
формат не уходит на сервер. Ссылка из экрана «Глава» —
`exportFromChapter(bookId, chapterId)` (`paths.ts`) — передаёт
`/export?bookId=…&chapterId=…` и предвыбирает книгу, главу и вариант «глава»;
чужая или исчезнувшая цель не подставляется и объясняется «Не найдено.», а
возврат ведёт в главу из ссылки. Экран ничего не меняет: не вызывает
`/activate`, не пишет книгу/главу/структуру в кэш и не активирует выбор.
Кнопка блокируется на время запроса (синхронный `submittingRef` и
`mutation.isPending`), а `Idempotency-Key` живёт на выбранную цель и формат:
повтор после ошибки и повторное нажатие после успеха возвращают сохранённый
ответ и не отправляют второй файл; ключ сбрасывается при смене книги, главы,
варианта или формата. Успех показывает имя файла, пустая книга — сообщение
`empty-book` без файла, ошибка — русский текст с «Повторить» и сохранённым
выбором, а `404` — «Не найдено.» без повтора и без названий и id. Проверки —
`web/src/screens/ExportScreen.test.tsx` на фейковом сервере экспорта: активная
книга по умолчанию, выбор книги и главы, предвыбор из главы и чужой id, оба
формата, блокировка и повтор без второго файла, пустая книга, ошибка с повтором,
исчезнувшая цель, работа без активной книги и `401`; сеть не используется.

## Команды

```sh
npm ci                 # установка по package-lock.json (сервер и UI)
cp .env.example .env   # локальный .env из шаблона; значения заполняются локально
npm run dev            # tsx src/index.ts; HTTP-сервер на HOST:APP_PORT → PORT → 3000
npm run dev:web        # Vite UI на 127.0.0.1:5173 с proxy /api → 127.0.0.1:3000
npm run build          # build:backend (tsc + SQL в dist/) + build:web (vite build → web/dist)
npm run build:web      # только UI: vite build web
npm start              # node dist/index.js (после build)
npm test               # vitest run: проекты node и web + скан бандла, без сети и токенов
npm run test:build     # только гейт сборки: vite build во временный каталог + скан
npm run lint           # tsc --noEmit + tsc -p web/tsconfig.json
npm run migrate        # применить миграции (нужен DATABASE_URL)
npm run latency        # p50/p95 по dictation_runs или --fixture <json>, цель 60 с
```

- `npm run dev` без `TELEGRAM_BOT_TOKEN` и `DATABASE_URL` работает в режиме
  health-only: `GET /health` отвечает 200 с JSON `status: "ok"`, `/ready` — 503,
  `/api` — 503 `tma_unavailable`; это smoke-гейт. Статика и `/ready` поднимаются
  и без базы, чтобы проверить UI и деплой отдельно от long polling.
- Long polling запускается, только когда заданы и `TELEGRAM_BOT_TOKEN`, и
  `DATABASE_URL` (миграции применяются до старта HTTP-сервера). При одном
  токене или одной базе приложение остаётся health-only и пишет предупреждение.
- Бот (T-017 спеки 003, T-007 спеки 007) — только вход в TMA; голосовые
  обновления он игнорирует (ADR-029, ADR-055). `/start` показывает короткий
  русский текст и inline-кнопку `web_app` «Открыть TMA» с `TMA_PUBLIC_URL`; без
  переменной кнопка не показывается, а текст объясняет, что TMA не настроена.
  При старте long polling best-effort ставится меню-кнопка с той же ссылкой
  (`MessagingPort.setMenuButton`), ошибка Bot API логируется и не мешает
  polling. `/help` не показывает меню действий, неизвестная команда и обычный
  текст отвечают подсказкой открыть TMA.
- Команд и inline-кнопок для книг, глав, диктовки, правки, undo и экспорта в
  боте нет: книги, главы, голосовая и текстовая диктовка, правки и экспорт —
  экраны TMA (T-007…T-016). Любой старый callback (`book:switch`, `ch:*`,
  `edit:*`, `exp:*`, `menu:*`) получает ответ-подсказку, не заводит автора и не
  вызывает сервисы; старый текст, включая название книги, не переключает книгу
  и не диктует.
- Голосовое обновление — немедленный no-op в `services/router.ts` до `try`,
  `ensureAuthor`, `MessagingPort` и сервисов: нет скачивания файла (метод
  `downloadFile` удалён), автора, аудио, ASR/LLM, записи в `dictation_texts`,
  `pending_dictations` или главу и нет ответа (ни ошибки, ни подсказки).
- Голос TMA (`POST /api/dictation/audio`) — только ASR: лимиты 600 с/20 МБ и
  MIME, файл в `AUDIO_DIR` с TTL 24 ч (`AUDIO_TTL_HOURS`), запись в
  `dictation_texts` (`unconfirmed`/`idle`, активные книга/глава на момент
  диктовки), ответ `{ status: "recognized", text }`; LLM, глава, `fragments` и
  `pending_dictations` не меняются. Форматирование — фоновая `FormattingQueue`
  (`services/formatting-queue.ts`, один воркер в процессе, опрос 2 с, аренда
  5 мин, константы кода без env), подтверждение `raw`/`formatted` — через CAS
  `appendToChapter`, удалённая/отсутствующая целевая глава даёт `draft_saved`.
- `dictation_texts` живёт бессрочно (без TTL/`expires_at`), retention удаляет
  только аудио и `api_requests`; `pending_dictations` и его TTL 60 минут
  остались только для текстовой диктовки TMA. Детали — ADR-052…ADR-055 и
  ADR-057.
- `APP_PORT` приоритетнее `PORT`; при отсутствии обоих используется 3000. Хост —
  `HOST` (`127.0.0.1` по умолчанию; в контейнере `0.0.0.0`).
- По `SIGTERM`/`SIGINT` сервер закрывается, таймер очистки аудио снимается,
  приложение завершается с кодом 0 (не дольше 5 секунд). Логи — JSON в
  stdout/stderr.
- `.env` читается только если файл существует; в репозитории его нет. Шаблон —
  `.env.example` с именами и пустыми значениями.
- При `DATABASE_URL` приложение до старта HTTP-сервера применяет миграции и
  держит пул `pg`; `/health` показывает `db: "ok"`, `/ready` — 200. Без
  переменной — health-only, `db: "unknown"` и `/ready` 503. Пул закрывается по
  `SIGTERM`/`SIGINT` вместе с сервером.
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
- TMA/HTTP (T-001): `http/server.ts` — один `node:http`-сервер на
  `HOST:APP_PORT` для `/health`, `/ready`, JSON API `/api/*` и статики
  `TMA_STATIC_DIR`. `/health` сохранён по контракту MVP (200, без БД и
  секретов); `/ready` отвечает 200 только когда пул отвечает и в
  `schema_migrations` есть применённая версия (`db/readiness.ts`), иначе 503.
  `initData` проверяется на каждом запросе (`http/api/auth.ts`):
  `secret = HMAC_SHA256("WebAppData", TELEGRAM_BOT_TOKEN)`, подпись —
  `HMAC_SHA256(secret, data_check_string)` по всем полям кроме `hash` и
  `signature`, сравнение — `timingSafeEqual`; `auth_date` не старше
  `TMA_AUTH_MAX_AGE_SEC` и не больше чем на 60 с в будущем; `user.id` —
  единственный источник `telegram_id`, заголовок —
  `X-Telegram-Init-Data` (не URL). Невалидная, просроченная и подделанная
  строка, отсутствие `user`, токена или `TMA_PUBLIC_URL` дают 401/503 с русским
  сообщением и без деталей. Origin сверяется с origin `TMA_PUBLIC_URL`: чужой
  даёт 403, `POST`/`PATCH`/`DELETE` без Origin отклоняются, `GET` без Origin
  допускается. Без `TMA_PUBLIC_URL` все `/api` отвечают `503 tma_unavailable`.
  `GET /api/session` идемпотентно создаёт/находит автора через
  `AuthorService.ensureAuthor` и отдаёт только публичные данные: имя/username,
  активные книгу и главу, `botUsername`, `publicUrl` и лимиты; внутренний id
  автора и `telegram_id` наружу не идут. Неизвестный `/api/*` — JSON 404, а не
  HTML. Статика: SPA-fallback на `index.html`, хэшированные ассеты —
  `public, max-age=31536000, immutable`, `index.html` — `no-store`; путь
  разрешается `realpath`, поэтому `..` и symlink за пределы `TMA_STATIC_DIR`
  дают `404`; без сборки
  `/` отвечает 503, а `/health` и API работают. Заголовки безопасности (CSP,
  `nosniff`, `no-referrer`, `Permissions-Policy: microphone=(self)`) выставляет
  `http/security.ts` на все ответы. Тела читает `http/api/body.ts` потоковым
  счётчиком: JSON ≤ `TMA_JSON_MAX_BYTES` (64 КиБ), аудио ≤
  `TMA_AUDIO_MAX_BYTES` (20 МБ), таймауты 90 с (JSON) и 180 с (аудио)
  ограничивают только чтение тела, а не обработку после него; превышение —
  413, таймаут — 408. Access-лог содержит только метод, шаблон пути, статус и
  время; для неожиданного сбоя (500) роутер пишет `code`, `status` и
  `describeError`; `initData`, тело, имя автора, текст рукописи и ключи не
  логируются.
  `TMA_PUBLIC_URL` валидируется как origin без пути (в production только
  https, в development http — только localhost). Реализованы `/api/session`,
  книги (T-003), главы (T-004), текст главы (T-005), диктовка (T-010; 007 —
  голос только ASR и `/api/dictation/texts*`), предпросмотр правки (T-011) и
  решение по правке (T-012); механизм идемпотентности создающих запросов —
  T-002, экспорт — T-013. Аудио TMA читается `readAudioBody`: поток в `.part`-файл
  каталога `AUDIO_DIR/incoming`, лимит `TMA_AUDIO_MAX_BYTES`; файл удаляется до
  ответа при успехе, `413`, `408`, обрыве клиента и ошибке записи (дескриптор
  открыт заранее и закрыт раньше `unlink`, поэтому гонка «unlink раньше
  отложенного open» исключена), поэтому каталог пуст сразу после ответа.
  Тесты — `test/init-data.test.ts`, `test/api-session.test.ts`,
  `test/http-server.test.ts`, `test/api-body.test.ts`,
  `test/http-hygiene.test.ts` (лог 500 без данных запроса, 405 для
  `/health`/`/ready`/статики, traversal и symlink, `413`/`408` через роутер,
  ветка `aborted`) с фейковым `initData`
  (`test/helpers/init-data.ts`), `pg-mem` и сервером на loopback: сеть,
  реальные токены и `.env` не нужны.
- Книги в API (T-003): `GET /api/books`, `POST /api/books` и
  `POST /api/books/:bookId/activate` — тонкий HTTP-слой над `BookService`
  (`src/http/api/handlers/books.ts`), владелец берётся только из проверенной
  подписи (`context.author()`, один `ensureAuthor` на запрос), бизнес-логики в
  обработчиках нет. `GET` отдаёт `{ books, activeBookId }`, где каждая книга —
  `{ id, title, isActive, createdAt }` без `ownerId`; пустой список — валидное
  состояние. `POST` принимает `{ title }` 1…200 символов после `trim`, создаёт
  книгу и делает её активной (`201`); `POST .../activate` возвращает
  `{ book, activeBookId }`. Ошибка схемы — `400 validation_error` с русским
  сообщением из контракта, невалидный или чужой `bookId` — одинаковый `404
  not_found` без названий и id (не-UUID отклоняется до SQL, иначе был бы 500).
  Создание идёт под `Idempotency-Key`: повтор получает сохранённый ответ,
  параллельный дубль — `409 busy`, без ключа — `400`. Активную книгу пишет и
  читает `author_settings`, поэтому API, бот и диктовка видят один выбор после
  повторного запроса, нового пула и рестарта. Схемы запросов и ответов —
  `src/api/contracts.ts` (`zod` + выведенные типы, общие с UI), разбор тела —
  `http/api/validation.ts`. Тесты — `test/api-books.test.ts` на `pg-mem`,
  фейковом `initData` и loopback: список, создание, валидация, идемпотентность,
  переключение, матрица двух авторов, сохранение после нового пула, `/books`
  бота и диктовка в главу активной книги; сеть и Telegram не нужны.
  `DELETE /api/books/:bookId` (`204` без тела) — тонкий обработчик поверх
  `BookService.deleteBook`, владелец из проверенной подписи, UUID проверяется
  до SQL; `Idempotency-Key` не требуется (`IDEMPOTENT_ROUTES` не менялся),
  чужой/несуществующий/невалидный и повторно удалённый id дают одинаковый
  `404 not_found` без названий и id, без сервиса/базы — `503 tma_unavailable`.
  Каскад схемы удаляет главы и `book_settings`, сбрасывает активную книгу/главу
  автора (`on delete set null`), не трогает другие книги и сохраняет
  `dictation_texts` владельца (цель обнуляется).
- Главы в API (T-004): `GET /api/books/:bookId/chapters`,
  `POST /api/books/:bookId/chapters`, `PATCH /api/chapters/:chapterId`,
  `POST /api/chapters/:chapterId/move` и
  `POST /api/chapters/:chapterId/activate` — тонкий HTTP-слой над
  `ChapterService` (`src/http/api/handlers/chapters.ts`), владелец берётся
  только из проверенной подписи, доменные модели → DTO в `src/http/api/dto.ts`.
  `GET` отдаёт `{ book, activeChapterId, chapters, totalWords }`: главы в
  порядке `position`, у каждой `id`, `title`, `position`, `wordCount`; пустая
  книга — `chapters: []` и `totalWords: 0`, а не ошибка, и активная книга для
  чтения по явному `bookId` не требуется. `POST` создаёт главу в конце книги
  (`201`, `{ structure, chapter }`) и делает её активной; `PATCH` и `move`
  возвращают `{ structure }`, `activate` — `{ structure, activeChapterId }`;
  структура всегда с пересчитанным объёмом, поэтому UI обновляется без
  отдельного запроса. Название главы — одна строка 1…200 символов: пустое, с
  переводом строки и длиннее 200 символов дают `400 validation_error` с русским
  текстом до записи, порядок и активные настройки не меняются. `move` принимает
  `{ direction: "up"|"down" }`, нормализует позиции `0…N-1`, на границе списка
  — no-op. Активная глава пишется в `book_settings`, поэтому API, бот и
  диктовка видят один выбор после повторного запроса, нового пула и рестарта.
  Чужая, несуществующая и не-UUID книга/глава дают одинаковый `404 not_found`
  без названий, текста и id. Создание идёт под `Idempotency-Key`: повтор
  получает сохранённый ответ и второй главы не создаёт. Схемы запросов и
  ответов — `src/api/contracts.ts` (`chapterTitleRequestSchema`,
  `moveChapterRequestSchema`, `chapterStructureSchema` и ответы создания,
  переименования/перестановки и выбора). Тесты — `test/api-chapters.test.ts` на
  `pg-mem`, фейковом `initData` и loopback: пустая книга без активной книги,
  порядок и объёмы, создание и идемпотентность, валидация названия,
  переименование, перестановка с нормализацией, выбор в `book_settings`,
  сохранение после нового пула, матрица двух авторов и access-лог без названий;
  сеть, Telegram и токены не нужны.
  `DELETE /api/chapters/:chapterId` (`204` без тела) — тонкий обработчик поверх
  `ChapterService.deleteChapter`: владелец только из подписи, `Idempotency-Key`
  не требуется, чужой/несуществующий/невалидный id — одинаковый `404
  not_found`, без сервиса/базы — `503 tma_unavailable`. В той же транзакции
  оставшиеся главы перенумеровываются `0…N-1`, активная глава книги
  сбрасывается, `target_chapter_id`/`target_book_id` в `dictation_texts`
  обнуляются, а сами записи и черновики остаются активными.
- Текст главы в API (T-005): `GET /api/chapters/:chapterId` — тонкий
  обработчик `getChapterText` в `src/http/api/handlers/chapters.ts` поверх
  `ChapterService.getChapterContext` (`src/services/chapters.ts`), владелец —
  только из проверенной подписи. Ответ `{ book, chapter, activeChapterId }`:
  книга — тот же `apiBookSchema` (с `isActive` по `author_settings`), глава —
  `{ id, title, position, text, wordCount }`, `activeChapterId` — активная глава
  этой книги из `book_settings` (не обязательно активной книги автора). Текст
  отдаётся целиком: без обрезки, нормализации и лимита длины, с сохранёнными
  переводами строк и крайними пробелами; пустая глава — `text: ""` и
  `wordCount: 0`. `getChapterContext` не читает текст остальных глав, поэтому
  длинная рукопись не грузится целиком. Чужая, несуществующая и не-UUID глава
  дают одинаковый `404 not_found` с тем же телом и без названий, текста и id;
  в DTO нет `bookId`, `createdAt`/`updatedAt` главы, `ownerId`, аудио и правок.
  Схемы — `apiChapterTextSchema` и `chapterTextResponseSchema` в
  `src/api/contracts.ts` (типы `ApiChapterText`, `ChapterTextResponse`): сервер
  типизирует ими ответ, тесты разбирают фактическое тело, UI берёт типы.
  Тесты — `test/api-chapter-text.test.ts` на `pg-mem`, фейковом `initData` и
  loopback: длинный текст (800 абзацев) без обрезки, объём, пустой и
  пробельный текст, `activeChapterId` из `book_settings` и `null` после сброса,
  чтение неактивной книги, отсутствие служебных полей при существующей правке,
  одинаковый `404` (байт-в-байт) на чужую/отсутствующую/невалидную главу,
  матрица двух авторов и access-лог без названия, текста и id; сеть, Telegram и
  токены не нужны.
- Диктовка в API (T-010, спека 007 T-005): `POST /api/dictation/audio` (сырое
  аудио WebView `audio/webm|audio/mp4|audio/ogg`, `X-Audio-Duration-Sec`
  1…600, `Idempotency-Key`) проверяет лимиты/ MIME/20 МБ, сохраняет файл в
  `AUDIO_DIR` (`audio_files`, `telegram_file_id = null`, TTL
  `AUDIO_TTL_HOURS` 24 ч), выполняет **только ASR** и сохраняет текст через
  `DictationTextService.createFromAsr` в `dictation_texts`
  (`state=unconfirmed`, `formatStatus=idle`, целевые книга/глава на момент
  диктовки); ответ `200 { status: "recognized", text: DictationTextDetail }`
  (схема `dictationAudioResponseSchema`). LLM не вызывается, глава,
  `fragments`, `pending_dictations` и их TTL не меняются; `dictation_runs`
  получает статус `recognized` (`llm_ms = null`). Ошибки: аудио — `400`/`413`/
  `408` без файла/записи, ASR — `502 asr_failed`, пустой результат — `422
  empty_result` без пустой записи, одновременная активная диктовка — `409
  busy`; повтор с тем же `Idempotency-Key` — сохранённый ответ.
  `POST /api/dictation/text` не изменился: LLM-нормализация, ответ
  `{ status: "ok"|"pending", addedWords, chapter, pending, formatted, notice }`,
  без активной главы — `pending_dictations` (TTL `PENDING_TTL_MINUTES`),
  квота — `200 formatted:false`/`notice`, ошибка LLM — `502 llm_failed`.
  `GET /api/dictation/pending` отдаёт `{ kind, expiresAt }`,
  `POST /api/dictation/pending/apply` с `{ chapterId }` применяет текст один
  раз (`applied`/`expired`/`none`), чужая глава — `404 not_found`. Логи
  загрузки содержат только длительность, размер, MIME, `uploadMs`, статус и
  время — без аудио, пути, `initData`, ключа и текста. Схемы —
  `dictationTextRequestSchema`, `audioDurationHeaderSchema`,
  `dictationResponseSchema`, `pendingDictationStateSchema`,
  `pendingApplyRequestSchema`, `dictationAudioResponseSchema` и их типы в
  `src/api/contracts.ts`. Тесты — `test/api-dictation.test.ts`,
  `test/api-dictation-texts.test.ts`, `test/api-body.test.ts`,
  `test/audio-intake.test.ts`; сеть и токены не нужны.
- Не подтверждённые тексты и черновики в API (спека 007 T-004):
  `http/api/handlers/dictation-texts.ts` — тонкий слой над
  `DictationTextService` и `FormattingQueue`: `GET /api/dictation/texts`
  (`200 { items }`, превью 200 символов, `state`, `formatStatus`,
  `hasFormatted`, `target` или `null`), `GET /api/dictation/texts/:textId`
  (`200 { text }`, полный `rawText`/`formattedText`), `POST
  /api/dictation/texts/:textId/format` (`202`, фоновая задача `queued`; повтор
  для `queued`/`running` без второй задачи, после `failed`/`ready` снова
  ставит), `POST /api/dictation/texts/:textId/draft` (`200`, `state=draft`),
  `POST /api/dictation/texts/:textId/confirm` (`200 appended { textId,
  chapter, addedWords }` или `draft_saved { textId, text, message }` при
  отсутствующей/удалённой целевой главе; `409 format_not_ready` для
  неготового `formatted`, `409 chapter_busy` при конфликте CAS, текст остаётся
  активным; `404` на чужую/несуществующую запись или явную главу; повтор не
  добавляет текст дважды) и `DELETE /api/dictation/texts/:textId` (`204`,
  мягкое удаление с очисткой текста, повтор своего — `204`, чужой — `404`).
  Мутирующие POST `format`/`draft`/`confirm` внесены в `IDEMPOTENT_ROUTES`,
  владелец — только `context.author()`, DTO без `ownerId` (схемы
  `dictationTextsListResponseSchema`, `dictationTextDetailResponseSchema`,
  `dictationTextFormatResponseSchema`, `dictationTextDraftResponseSchema`,
  `dictationTextConfirmRequestSchema`, `dictationTextConfirmResponseSchema`,
  коды `validation_error`/`not_found`/`format_not_ready`/`chapter_busy`/
  `empty_result`/`tma_unavailable`); без сервиса/базы — `503 tma_unavailable`.
  Хранение — `dictation_texts` (миграция `005_dictation_texts.sql`, бессрочно
  без TTL, retention её не трогает, tombstone после confirm/delete);
  `DictationTextRepository` принимает `ownerId` первым аргументом, условные
  update не дают двум тикам/запросам взять одну задачу или подтвердить дважды;
  `FormattingQueue` — один воркер в процессе (опрос 2 с, аренда 5 мин,
  параллелизм 1, константы кода без env), старт возвращает `running` в
  `queued`, ошибка LLM → `failed` с сохранённым `raw_text`, поздний результат
  удалённой/подтверждённой записи отбрасывается; очередь стартует в
  `index.ts` после миграций и останавливается в `shutdown` до пула, health-only
  её не создаёт. Тесты — `test/api-dictation-texts.test.ts`,
  `test/dictation-texts.test.ts`, `test/dictation-texts-service.test.ts`,
  `test/formatting-queue.test.ts`, `test/formatting-queue-restart.test.ts`,
  матрица изоляции в `test/api-isolation-matrix.test.ts` и
  `test/owner-isolation.test.ts`; сеть и токены не нужны.
- Предпросмотр правки в API (T-011): `POST /api/edits/text` с `{ instruction }`
  и `POST /api/edits/audio` с сырым аудио (те же заголовки и лимиты, что у
  диктовки) строят план для активной главы тем же `EditService`, что и экраны TMA,
  сохраняют его как `proposed` и возвращают
  `{ editId, chapterTitle, summary, fragment }`, где `fragment` —
  `{ paragraphIndex, before, after }` затронутого абзаца. Полного текста главы
  в ответе нет, `chapters.text` до подтверждения не меняется, инструкция и
  рукопись не логируются. `domain/edit-preview.ts` считает фрагмент
  детерминированно по тексту и операциям плана (первый изменённый абзац:
  `shorten_paragraph`, `move_block`, `delete_last`, `replace_text`), а при
  отсутствии изменения отдаёт безопасный фрагмент первого абзаца без потери
  текста. `GET /api/edits/:editId` пересчитывает тот же предпросмотр по
  сохранённому плану, поэтому после перезагрузки страницы ответ совпадает с
  `POST`; чужая, несуществующая и не-UUID правка дают одинаковый `404
  not_found`. Без активной главы — `409 no_active_chapter` до ASR и без записи
  аудио, пустая инструкция или пустая расшифровка — `400 validation_error`,
  ошибка ASR/LLM — `502 asr_failed`/`planning_failed` без создания правки
  (ключ идемпотентности освобождается, повтор разрешён). Оба `POST` идут под
  `Idempotency-Key`: повтор получает ту же правку, параллельный дубль —
  `409 busy`. Схемы — `editInstructionRequestSchema`, `editPreviewFragmentSchema`
  (переэкспорт из домена) и `editPreviewResponseSchema` в
  `src/api/contracts.ts`; маршруты — `http/api/handlers/edits.ts`, общее чтение
  аудио WebView — `http/api/audio-upload.ts` (им же пользуется диктовка).
  Тесты — `test/api-edits.test.ts` (loopback, `pg-mem`, фейковые ASR/LLM, два
  автора, идемпотентность, `busy`, `502`, перезагрузка через новый сервис) и
  `test/edit-preview.test.ts` (все четыре операции и безопасный фрагмент);
  сеть и токены не нужны.
- Решение по правке в API (T-012): `POST /api/edits/:editId/apply`,
  `POST /api/edits/:editId/reject` и `POST /api/edits/undo` — тонкий HTTP-слой
  над теми же `EditService.confirm/reject/undo`, что и у бота; владелец — только
  из проверенной подписи. Применение возвращает `{ kind: "applied", chapter }`
  с обновлённой главой (полный текст и пересчитанный объём) из той же
  транзакции, отказ — `{ kind: "rejected" }` без текста, отмена —
  `{ kind: "undone", chapter, restoredWords }`. `EditService` теперь отдаёт
  `chapter` в итогах `applied`/`undone`, поэтому обработчику не нужно второе
  чтение главы. Ошибки: повтор и решение уже принятой правки — `409
  edit_already_decided`, устаревший `base_hash` или неприменимый план — `409
  edit_stale`, правка не от активной главы — `409 edit_not_active_chapter`, нет
  активной главы — `409 no_active_chapter`, чужая/несуществующая/не-UUID
  правка — `404 not_found`, отмена изменённой главы — `409 chapter_changed`,
  отменять нечего — `409 nothing_to_undo`, ошибка БД — `500 internal_error` без
  деталей. Текст рукописи есть только в ответе применения/отмены для главы
  владельца; отказ и ошибки его не содержат. `Idempotency-Key` не требуется:
  решение идемпотентно условным статусом и CAS (ADR-011). Схемы —
  `editApplyResponseSchema`, `editRejectResponseSchema`,
  `editUndoResponseSchema` в `src/api/contracts.ts`; маршруты —
  `http/api/handlers/edits.ts` (отмена идёт до шаблона `:editId`, чтобы
  access-лог показывал свой шаблон). Тесты — `test/api-edit-decisions.test.ts`
  (loopback, `pg-mem`, два автора, повтор, `base_hash`, неактивная глава, откат
  при ошибке БД, логи) и opt-in `test/edit-transaction-live.test.ts`
  (`TEST_DATABASE_URL`: настоящие блокировки, конкурентные apply/undo и откат);
  сеть и токены не нужны.
- Идемпотентность (T-002): `Idempotency-Key` (UUID) обязателен для `POST
  /api/books`, `/api/books/:bookId/chapters`, `/api/dictation/text|audio`,
  `/api/dictation/texts/:textId/format|draft|confirm`, `/api/edits/text|audio`
  и `/api/export`; без ключа или с невалидным UUID —
  `400 validation_error` до резервирования и до создания автора. Список —
  `IDEMPOTENT_ROUTES` в `http/api/idempotency.ts`. `api_requests` хранит
  `(author_id, request_id)` с `route`, `status`, `response` и
  `expires_at = now + 24 ч`; `status = 0` — резервирование, иначе сохранённый
  HTTP-статус. Первый запрос резервирует ключ, завершённый дубль получает
  сохранённый ответ без повторного side-effect, параллельный дубль — `409 busy`,
  тот же ключ на другом маршруте — `409 idempotency_conflict`. Ошибка
  обработчика (ASR/LLM/валидация) освобождает резервирование, поэтому повтор с
  тем же ключом разрешён. Резервирование старше 120 с перехватывается повторным
  запросом, истёкшее по TTL — тоже; `created_at` в `complete`/`release` не даёт
  старому процессу завершить чужой перехват. Ответ сохраняется только после
  `sanitizeIdempotentResponse`: `initData`, токены и аудио вырезаются, ключ и
  текст рукописи в логи не попадают. Тесты — `test/api-idempotency.test.ts`,
  `test/api-requests.test.ts`, очистка — в `test/retention.test.ts`; гонка
  резервирования — opt-in `test/api-requests-live.test.ts`
  (`TEST_DATABASE_URL`).
- Старые callback-кнопки после T-017 не исполняются: `book:switch`, `ch:*`,
  `edit:*`, `exp:*` и `menu:*` получают короткий ответ-подсказку и сообщение с
  кнопкой `web_app`; роутер даже не заводит автора и не вызывает сервисы.
  `keyboards.ts` и `callback-data.ts` удалены, поэтому формат payload больше не
  разбирается — любой старый текст callback-данных безопасен. Владелец для
  команд берётся из update (`IncomingEvent.author`), а старый текст (включая
  название книги) не меняет активную книгу и не диктует. Голосовое обновление
  после T-007 спеки 007 — немедленный no-op до `ensureAuthor`/`MessagingPort`/
  сервисов: нет скачивания, ASR/LLM, записи и ответа; в логи не попадают
  токен, текст сообщения и содержимое callback.
- Правки (T-010): `edits` связывает главу и автора, хранит `instruction`,
  `plan` (jsonb), `before_text`, `base_hash` и статус. План создаёт
  `LlmPort.planEdit`, а `previewText`/`baseHash` пересчитывает сервис правок:
  доверять можно только операциям, прошедшим `zod`-схему. Подтверждение
  проверяет статус `proposed`, активную главу и SHA-256 текста: при
  несовпадении `base_hash` план не применяется, автор просит повторить правку.
  Отказ переводит правку в `rejected` и текст не меняет; применение
  переписывает `chapters.text` и ставит `applied` с `after_text`/`applied_at`.
  `EditRepository` ищет правку только через `books.owner_id`, поэтому чужой
  `edit_id` неотличим от несуществующего. Предпросмотр для TMA (T-011) —
  детерминированный фрагмент затронутого абзаца (`domain/edit-preview.ts`), а не
  полный текст; в логи идут только статусы, число операций и объёмы.
- Правки в TMA (T-015): экраны `/chapters/:chapterId/edit` и `/edits/:editId`
  работают только через `EditsApi` (`web/src/api/edits.ts`) поверх
  `ApiClientProvider`, поэтому компонентные тесты не выходят в сеть. Инструкция
  голосом идёт тем же `AudioUploader`, что и диктовка, но на
  `POST /api/edits/audio`; `Idempotency-Key` один на попытку и сбрасывается при
  изменении инструкции. Решение принимает только `apply`/`reject`; `reject` не
  возвращает `chapterId`, поэтому экран правки кладёт его в `sessionStorage`
  (`lib/edit-chapter.ts`), чтобы возврат после перезагрузки вёл в ту же главу.
  Перед `/api/edits/undo` экран «Глава» делает активной книгу главы (если она
  не активна), а затем саму главу из URL: сервер ищет правку в активной главе
  активной книги, поэтому одной активации главы мало; ответ обновляет
  `["chapter", id]`/`["structure", bookId]` без второго `GET`.
- Отмена правки (T-011; HTTP — T-012): `POST /api/edits/undo` (в коде —
  `EditService.undo`) находит последнюю применённую правку активной главы (более
  ранняя, перекрытая отменой, не выбирается) и восстанавливает `before_text`;
  статус становится `undone`, ставится `undone_at`. Отмена выполняется только
  если `chapters.text` всё ещё равен `after_text`: диктовка или другая правка
  после неё дают `409 chapter_changed` («глава изменилась»), и новый текст
  остаётся. Повторная отмена отвечает `409 nothing_to_undo` («нечего
  отменять»), повторное применение уже применённой правки — `409
  edit_already_decided` («правка уже применена») и текст не меняет.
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
  отправка идёт через `MessagingPort.sendDocument`, а адаптер Telegram шлёт
  файл multipart-частью с этим `content-type`, поэтому MIME рендерера доходит
  до Bot API, а не подменяется `application/octet-stream`. Временный файл
  пишется в `EXPORT_DIR` (`./data/exports`, файл 0600, каталог 0700) и удаляется
  в `finally` после отправки и при её ошибке, поэтому мусора в каталоге не
  остаётся. Пустая книга (нет глав) возвращает `{ kind: "empty-book", message }`
  без файла и без самостоятельной отправки в чат: сообщение показывает бот
  (T-014) или TMA (T-013), иначе автор получил бы дубль; текст сообщения —
  `exportEmptyBookText` в `domain/export.ts`, общий для обоих каналов; чужая или
  неизвестная книга/глава — `NotFoundError` до создания файла и без раскрытия
  данных. Сбой доставки сервис оборачивает в `ExportDeliveryError`, поэтому
  HTTP-слой отвечает `502`, а не выдаёт внешнюю ошибку за внутреннюю.
  В логах только тип экспорта, формат, число глав и объём, без названий и текста
  рукописи. Тесты — `test/export.test.ts` и `test/export-docx.test.ts` на
  `pg-mem`, фейковом `MessagingPort` и временном каталоге, без сети и токенов:
  DOCX распаковывается помощником `test/helpers/zip.ts` (ZIP на `node:zlib`),
  проверяются `[Content_Types].xml`, `_rels/.rels`, `word/document.xml`,
  well-formed XML, заголовки/текст, имя и MIME, очистка и изоляция. LibreOffice
  в автоматических гейтах не нужен: ручная проверка открытия Writer без
  предупреждения о повреждении описана в `app/README.md` и входит в пилотный
  чек-лист. Зависимость `docx` зафиксирована в `package-lock.json`.
- Экспорт: цель, формат и владелец (T-012…T-014). `ExportService` принимает
  цель (`scope` + `targetId`) и формат; формат проверяется `isExportFormat`, и
  неизвестное значение даёт `ValidationError`, а не `undefined`-рендерер.
  Цель всегда перечитывается по `ownerId` (`chapters.getStructure` с явным
  `bookId` или `chapters.getChapter`), поэтому чужой и устаревший id дают то же
  «не найдено» до раскрытия названий. Активная книга и глава не требуются: цель
  задаёт вызывающая сторона. Пошагового меню в боте больше нет — T-017 удалил
  `keyboards.ts` и `callback-data.ts`: цель и формат выбираются на экране
  «Экспорт» TMA (T-016), запрос идёт в `POST /api/export` (T-013), отмена на
  экране завершает сценарий без файла и без изменения данных. `exporter` и
  `createFileExportStorage(config.exportDir)` подключены в composition root
  (`src/index.ts`), а `chatId` — личный чат автора. Тесты —
  `test/export.test.ts`, `test/export-docx.test.ts` и `test/api-export.test.ts`
  на `pg-mem`, фейковом `MessagingPort` и временном каталоге: книга и глава в
  обоих форматах, пустая книга и изоляция двух авторов; сеть, токены и живой
  Postgres не нужны.
- Экспорт в API (T-013): `POST /api/export` принимает
  `{ scope: "book"|"chapter", targetId, format: "markdown"|"docx" }`, требует
  `Idempotency-Key` и вызывает `ExportService` из composition root (отдельный
  экземпляр с `MessagingPort` без запуска long polling) с
  `chatId = author.telegramId`; владелец берётся только из проверенной подписи.
  Обработчик `http/api/handlers/export.ts`
  тонкий: разбор тела `exportRequestSchema` из `src/api/contracts.ts`, выбор
  `exportBook`/`exportChapter`, `summarizeExport` отбрасывает байты файла до
  HTTP-слоя и маппинг в `exportResponseSchema`. Успех —
  `{ kind: "sent", filename, format }`: имя и MIME берутся у рендерера MVP,
  файл уходит в личный чат, а байты, `mimeType` и путь TMA не получает и не
  скачивает. `MessagingPort.sendDocument` адаптера Telegram передаёт MIME
  multipart-частью, поэтому `.md` не уходит как `application/octet-stream`.
  Пустая книга — `{ kind: "empty-book", message }` без пустого файла и без
  отдельного сообщения в чат; текст живёт в `domain/export.ts`, а не в
  адаптере Telegram, и одинаков для бота и TMA. Чужая, несуществующая и
  не-UUID книга/глава — одинаковый `404 not_found` без названий и id; неверный
  формат/scope и отсутствие ключа — `400 validation_error`; сбой доставки —
  `502 export_failed` с русским сообщением и освобождённым ключом, причина —
  `warn` в логе; внутренний сбой (пул, диск, рендерер) — `500 internal_error` с
  причиной в логе (`describeError`), чтобы не выдавать его за проблему канала;
  без сервиса экспорта — `503 tma_unavailable`. Экспорт не читает и не пишет
  активные настройки, текст и `updated_at` рукописи. В composition root (`src/index.ts`)
  канал доставки — `createTelegramMessagingPort` (экземпляр `Api` без второго
  long polling) и `createFileExportStorage(config.exportDir)`. Схемы —
  `exportRequestSchema`, `exportSentResponseSchema`,
  `exportEmptyBookResponseSchema`, `exportResponseSchema`; значения форматов и
  целей — `EXPORT_FORMATS`/`EXPORT_SCOPES` в `domain/export.ts`, из них же
  собраны `zod`-схемы и реестр рендереров. Тесты —
  `test/api-export.test.ts` (loopback, `pg-mem`, фейковый `MessagingPort`,
  временный `EXPORT_DIR`): книга и глава в обоих форматах, `chatId` из
  `telegramId`, ответ без содержимого, пустая книга без сообщения в чат, 404 и
  два автора, повтор и `409 busy`, `502` и очистка временного файла,
  `500` с причиной в логе, `503` без сервиса, экспорт без активной книги и
  главы, неизменность активных настроек и `updated_at`; сеть и токены не нужны.

## Документация

- `README.md` — единственная инструкция запуска: требования (Node.js 22,
  Postgres 16), `npm ci`, `cp .env.example .env`, `npm run migrate`,
  `npm run dev`, `npm test`, `npm run lint`, long polling, переменные
  окружения, TTL аудио 24 ч, лимит 10 минут, форматы экспорта (Markdown/DOCX),
  очистка временных файлов, troubleshooting, живой пилот с 10 диктовками и
  замером p95, пилотный чек-лист US-1…US-7, ручная проверка DOCX в
  LibreOffice Writer. Для TMA — `/health` и `/ready`, проверка `initData` и
  Origin, `TMA_PUBLIC_URL`, `TMA_STATIC_DIR`, лимиты JSON/аудио, статика с
  SPA-fallback и заголовки безопасности, локальный запуск через
  cloudflared/ngrok и раздел портируемости `TelegramContext` /
  `window.__SOFIA_NATIVE__` (T-022). Спека 007 (T-009): новая голосовая
  диктовка TMA (ASR-текст, действия, выбор варианта, подтверждение, ошибка
  форматирования), экран «Черновики» `/drafts`, статусы/этапы, маршруты
  `/api/dictation/texts*`, идемпотентность, бессрочное хранение
  `dictation_texts`, неизменность `pending_dictations`, TTL аудио 24 ч и
  retention, бот без обработки голосовых; ручной чек-лист US-1…US-7 с
  чекбоксами сохранён без изменений. Спека 008 (T-012): README документирует
  `DELETE /api/books/:bookId` и `DELETE /api/chapters/:chapterId` (`204` без
  тела, без `Idempotency-Key`, `404` для чужих/несуществующих/невалидных id,
  `503` без сервиса/базы, каскад/перенумерация/сохранность черновиков),
  удаление книги и главы в TMA с инлайн-подтверждением
  «Удалить?»/«Да»/«Отмена» и поведение при удалении активной сущности, правило
  обёртки плана (`type` в промпте, нормализация однозначной обёртки, строгая
  схема) и обновлённый визуальный стиль, темы и `prefers-reduced-motion`;
  ручной чек-лист US-1…US-7 с чекбоксами сохранён без изменений.
- `deploy/README.md` — DNS, BotFather, HTTPS, Compose, проверка `/health` и
  `/ready`, логи, бэкап, обновление и откат TMA → бот.
- `deploy/phone/README.md` — стенд на Linux-телефоне без контейнеров: требования
  (Node.js 22+, Postgres 16+ нативно, `cloudflared`), локальный env `0600` и
  переменные (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `GROQ_API_KEY`,
  `OPENCODE_GO_API_KEY`, `OPENCODE_GO_MODEL`, `OPENCODE_GO_SESSION`,
  `ASR_PROVIDER`, `LLM_PROVIDER`, `DATABASE_URL`), провайдеры по умолчанию
  (Groq и opencode-go, Gemini не вызывается), операции `deploy/phone/stand.sh`,
  логи/pid/`/health`/`/ready`, quick tunnel cloudflared с `TMA_PUBLIC_URL` и
  меню-кнопкой, VPN для Groq на телефоне вне кода, troubleshooting и ручной
  чек-лист TMA. Шаблон env — `deploy/phone/.env.example`; `app/.env.example`
  остаётся полным шаблоном всех переменных `src/config.ts`. `test/docs.test.ts`
  проверяет ключи, пути, операции и файлы стенда, `test/config.test.ts` —
  полноту шаблонов.
- `specs/002-mvp/plan.md` — архитектура, стек (§2–§3), схема и изоляция (§4),
  конфигурация и секреты (§6), лимиты провайдеров и цель p95 (§7), гейты (§8).
  `specs/002-mvp/spec.md` — требования и критерии US-1…US-6.
  `specs/003-tma/plan.md` — авторизация и API TMA (§4), конфигурация (§9),
  деплой (§10) и гейты (§11); `specs/003-tma/spec.md` — US-1…US-7.
  `specs/007-dictation-drafts/plan.md` — `dictation_texts`, сервис текстов,
  очередь форматирования, HTTP-маршруты и UI (§3–§7), удаление голосового
  fallback (§8), конфигурация и retention (§9); `specs/007-dictation-drafts/spec.md`
  — FR-1…FR-7. Решения — ADR-052…ADR-057 в `memory/decisions/`.
  `specs/008-ui-fixes-and-polish/plan.md` — промпт/обёртка плана правки,
  удаление книг/глав и визуальное направление (§7), гейты; `spec.md` — сценарии
  спеки 008. Решения — ADR-059…ADR-067; индекс — `memory/MEMORY.md`.
  `specs/009-tma-prototype-redesign/plan.md` — визуальная система «Yasnaya
  Polyana & Lamp», режим лампы, компоненты, маршруты и шторки, название/поиск
  черновиков, переименование книги и область правки абзаца; `spec.md` —
  FR-1…FR-5. Решения — ADR-069…ADR-084; `README.md` и `test/docs.test.ts`
  описывают и проверяют новую структуру, режим лампы, маршруты `PATCH`,
  поле `title`/миграцию `006` и область правки абзаца.
- `.env.example` содержит все переменные, которые читает `src/config.ts`, с
  пустыми значениями; полноту шаблона проверяет ровно один тест —
  `test/config.test.ts`, а `test/docs.test.ts` проверяет, что каждая переменная
  названа в README, и отсутствие секретов в документах. Инструкция и шаблон не
  содержат реальных ключей, токенов, строк подключения и текстов рукописей.
- При изменении команд, env, лимитов или поведения бота обновляйте README и
  `test/docs.test.ts` в той же задаче: `npm test` должен падать, если
  документация разошлась с кодом.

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
  HTTP-сервер в тестах поднимается на loopback (`test/helpers/http.ts`) и
  закрывается после проверки; фейковый `initData` с тестовым токеном —
  `test/helpers/init-data.ts`; тесты с `TEST_DATABASE_URL` — opt-in.
- Тесты лежат в `test/` (`*.test.ts`) рядом с кодом; каждый тест закрывает свои
  серверы, пулы и временные каталоги. Сценарии бота проверяются фейковым
  `MessagingPort` (`test/helpers/messaging.ts`) на `pg-mem` — без сети и токена.
- Изоляция по владельцу: методы репозиториев книг, глав и аудио принимают
  `ownerId` первым аргументом, включая чтение по UUID; метода «получить по
  одному id» в контракте нет. Чужой или несуществующий объект даёт `null`/
  `false`, сервис переводит это в одинаковый ответ, не раскрывая чужие
  данные. Контракт проверяется тестом `test/repository-ports.test.ts`.
- В TMA владелец берётся только из проверенной подписи `initData`: `ownerId`,
  `userId`, `telegramId` в теле, query и URL игнорируются. HTTP-слой не
  логирует `initData`, тело, текст рукописи, ключи и строки подключения —
  только метод, шаблон пути, статус и время. Статика отдаётся только из
  `TMA_STATIC_DIR` (проверка выхода за каталог), `index.html` — `no-store`,
  хэшированные ассеты — `immutable`; CSP, `nosniff`, `no-referrer` и
  `Permissions-Policy: microphone=(self)` стоят на всех ответах.
- UI (T-006): единственный файл, читающий `window.Telegram.WebApp` и мост
  `window.__SOFIA_NATIVE__`, — `web/src/telegram/adapter.ts`; экраны, компоненты
  и API-клиент получают `initData`, тему, safe-area и back-кнопку только через
  `TelegramContext`. Telegram SDK не подключается, `innerHTML` и
  `dangerouslySetInnerHTML` запрещены, тексты интерфейса — на русском.
  `api/client.ts` шлёт `X-Telegram-Init-Data`, ставит таймаут, разбирает конверт
  в `ApiError { status, code, message }` и на 401 показывает «Откройте из бота»;
  пустой `initData` даёт тот же экран до первого запроса, а `401` не повторяется;
  экраны берут клиент из `ApiClientProvider`, поэтому компонентные тесты
  подменяют `fetchImpl` и не выходят в сеть;
  `api/upload.ts` — XHR с прогрессом и `abort`, область абзаца — заголовком
  `X-Edit-Paragraph-Index`. Неизвестный маршрут ведёт на `/toc`, невалидный или
  отсутствующий id — на родительский экран или `/`. В
  клиентский бандл не попадают `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`,
  `GROQ_API_KEY`, `OPENCODE_GO_API_KEY`, `OPENCODE_GO_SESSION`, `DATABASE_URL`
  и значения `initData` — это проверяет
  `test/web-build.test.ts` на `vite build`; `web/dist/` в `app/.gitignore` и не
  коммитится.
- Аудит изоляции (T-015): `test/owner-isolation.test.ts` создаёт двух авторов с
  книгами, главами, текстом, применённой и предложенной правками, аудио,
  фрагментом, отложенной расшифровкой и метрикой и прогоняет чужие id через все
  точки входа, которые есть в продукте: сервисы API (книги, главы, текст,
  диктовка, тексты/черновики, правка, отмена, экспорт), бот (старые команды,
  любой старый callback и голосовое как no-op) и публичные методы репозиториев
  и сервисов. Старые callback проверяются как безопасные: ответ-подсказка, автор
  не заводится, данные не меняются. После каждого шага сверяется снимок всех
  строк владельца: ответ — «не найдено» без названий, текста и id, данные не
  изменились, чужих файлов нет, временный `EXPORT_DIR` пуст. Матрица изоляции
  (`test/api-isolation-matrix.test.ts`, `test/api-dictation-texts.test.ts`)
  покрывает `GET/POST/DELETE /api/dictation/texts*` в обоих направлениях.
  `test/schema-isolation.test.ts` на настоящей миграции проверяет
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
- Вход диктовки: лимиты (600 с и 20 МБ) и MIME проверяются до записи;
  `IntakeService.handleAudioUpload` сохраняет файл и запись `audio_files` вместе —
  при сбое записи на диск, `chmod` или регистрации сохранённый файл удаляется.
  Существующий `AUDIO_DIR` приводится к 0700, а не только создаваемый. В логи
  приёма идут только длительность, размер, статус и `uploadMs`, без содержимого
  аудио/текста; аудио автору не отправляется. Bot-only `handleVoice` и
  `MessagingPort.downloadFile` удалены (ADR-055).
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
  вынесен в `RetentionRepository` без `ownerId`. Тот же проход удаляет истёкшие
  `api_requests` по одной записи: сбой одной строки логируется без `requestId` и
  не останавливает остальные, повторный запуск безопасен; `listExpired` вынесен
  в `ApiRequestRetentionRepository` без владельца, удаление идёт по
  `(authorId, requestId)`.
- ASR: `AsrPort.transcribe` принимает аудио, MIME и длительность и возвращает
  текст расшифровки и модель. Адаптер Gemini (`gemini-transcribe-1`, inline-аудио
  base64, `language_codes: ['ru-RU']`, режим `verbatim`) передаёт ключ только
  заголовком `x-goog-api-key`, разбирает наблюдаемые формы ответа (`output`,
  `output_text`, `steps[].content[].text` шага `model_output` с вложенным
  `content[].content[].text`, `candidates[].content.parts[]`) и делает один повтор
  на 429/5xx с jitter, только если после паузы и полного таймаута ещё остаётся
  бюджет p95 (60 с). Если `HTTP 200` от `/v1beta/interactions` не разобран ни
  одной известной формой, адаптер делает одну резервную попытку
  `POST /v1beta/models/{model}:generateContent` с `inlineData` (аудио и MIME) и
  `transcriptionConfig`, тем же ключом в заголовке, и возвращает её текст и
  модель; `AsrPort` и сценарии диктовки не меняются. Повтор 429/5xx считается на
  всю операцию Gemini, а не на каждую форму, поэтому резервная попытка входит в
  тот же бюджет p95 (при нехватке бюджета она пропускается) и не добавляет
  второго повтора. 4xx авторизации/валидации, сетевые ошибки и таймаут не
  повторяются (и резервную форму не запускают): таймаут сразу уходит в fallback
  Groq `whisper-large-v3-turbo`, который вызывается только при `GROQ_API_KEY`;
  без ключа fallback отключён, автор получает понятное сообщение. Если оба
  провайдера недоступны — `TranscriptionError`, глава не меняется, а аудио
  остаётся доступным до `expires_at`. В логах — провайдер, модель, форма ответа,
  статус, длительность и размер, но не аудио, не текст, не ключ и не тело ответа.
  Контракт проверяют `test/asr-adapter.test.ts` (фикстура `steps`, резервный
  `generateContent`, один повтор на операцию, таймаут и 4xx) на фейковом `fetch`.
- Диктовка (`services/dictation.ts`, спека 007 T-005): голос TMA проходит
  только `AsrPort.transcribe` и сохраняется через `DictationTextService` в
  `dictation_texts` (`unconfirmed`/`idle`, активные книга/глава на момент
  диктовки), без LLM и без записи в главу; ответ `recognized`, `dictation_runs`
  — статус `recognized` (`asr_ms`/`download_ms`, `llm_ms = null`). Текстовая
  диктовка проходит `LlmPort.formatTranscript` и дописывается в конец активной
  главы через пустую строку (`domain/dictation.ts`) или в `pending_dictations`;
  создаётся `fragments` с `source: "text"`, моделью и `audio_file_id = null`.
  Объём в структуре считается по `chapters.text`. Подтверждение голоса и
  черновика (`DictationTextService.confirm`) пишет `raw` или `formatted` через
  CAS `appendToChapter` (ADR-044), при удалённой/отсутствующей целевой главе
  возвращает `draft_saved` и переводит запись в `draft`; фоновая
  `FormattingQueue` (`services/formatting-queue.ts`) вызывает
  `LlmPort.formatTranscript(raw_text)` и сохраняет `formatted_text` +
  `ready`/`failed`, не меняя главу. Очередь стартует после миграций, слушает
  `wake()`, опрашивает раз в 2 с, арендует `running` на 5 мин, при старте
  возвращает зависшие `running` в `queued`, останавливается в `shutdown` до
  пула и не создаётся в health-only.
- `dictation_runs` фиксирует `download_ms`, `asr_ms`, `llm_ms`, `total_ms` и
  статус (`recognized`, `ok`, `unformatted`, `asr-error`, `llm-error`,
  `no-active-chapter`, `empty-result`). `recognized` — голос TMA (только ASR,
  `llm_ms = null`). `unformatted` — текстовая диктовка сохранена без
  форматирования из-за дневной квоты LLM (T-034): в главу или
  `pending_dictations` попала сырая расшифровка либо исходный текст. Голос TMA
  при квоте на фоновом форматировании не пишет в главу: запись получает
  `format_status = failed`, `raw_text` сохраняется. `LlmAdapter` различает квоту
  по `429` с маркером `generate_content_free_tier_requests` в теле или по
  повторному `429` после единственного разрешённого повтора и отдаёт
  `PlanningError` с причиной `quota-exhausted`; `RESOURCE_EXHAUSTED` сам по себе
  не считается признаком квоты. Сервис текстовой диктовки при
  `quota-exhausted` сохраняет сырой текст в активную главу (CAS-дописывание
  T-032) или в `pending_dictations`, а результат помечает `formatted: false` и
  причиной `quota-exhausted`.
  `download_ms` — время приёма/скачивания, отдельно от ASR/LLM (миграция
  `002_dictation_download_ms.sql`); у текста и ошибки до загрузки он `null`.
  Ошибка ASR даёт `502 asr_failed` без пустой записи, не меняет главу и
  фрагменты; уже сохранённые `dictation_texts` не теряются, аудио остаётся до
  TTL. Ошибка фонового форматирования сохраняет `raw_text` и статус `failed`.
  В логах только статус, размеры, объём и время — без текста рукописи,
  расшифровки, `raw_text`/`formatted_text` и аудио.
- Отложенная расшифровка (T-019, только текстовая диктовка): если активной
  книги или главы нет, отформатированный текст пишется в `pending_dictations`
  с `expires_at = now + PENDING_TTL_MINUTES` (60 мин). Вторая текстовая диктовка
  до выбора дописывается к ожидающей записи через пустую строку и продлевает
  TTL, поэтому двух неприменённых записей у автора не появляется. Выбор
  книги/главы в TMA применяет текст один раз: `consume` атомарно ставит
  `consumed_at` только при `consumed_at is null` и `expires_at > now`, затем
  текст дописывается в главу и создаётся фрагмент; повторный выбор ничего не
  дублирует. Если запись в главу не удалась, `release` снимает только что
  поставленную отметку и текст снова ждёт выбора (компенсация вместо
  транзакции). Просроченный текст не применяется, `deleteExpired` закрывает
  запись. Голос TMA и черновики в `pending_dictations` не попадают: они живут в
  `dictation_texts` бессрочно и подтверждаются на `/drafts` или «Диктовке»;
  `services/retention.ts` `pending_dictations` и `dictation_texts` не трогает.
  Выбор ограничен `owner_id`/`author_id`: чужая глава даёт одинаковое «не
  найдено» без названий и id.
- На автора — одна обрабатываемая активная диктовка: блокировка в памяти
  процесса (MVP — один процесс) отвечает второму одновременному ASR/текстовому
  запросу `409 busy` и не создаёт дублей, поэтому текст не перемешивается.
  Фоновая очередь форматирования (`FormattingQueue`) этой блокировки не
  использует и не мешает новой диктовке; актуальная книга/глава всегда
  определяется по `authorId`.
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
  Промпты вынесены в провайдер-нейтральный `adapters/llm-prompts.ts`:
  `PLAN_EDIT_SYSTEM_PROMPT` требует плоский объект операции с обязательным
  полем `type` (`shorten_paragraph`, `move_block`, `delete_last`,
  `replace_text`), показывает форму всех четырёх операций и запрещает обёртку
  `{"<тип>": {…}}`; `FORMAT_TRANSCRIPT_SYSTEM_PROMPT` и
  `EDIT_PLAN_RESPONSE_SCHEMA` не ослаблены. `parseModelEditPlan` в
  `domain/edit-plan.ts` до `modelEditPlanSchema.safeParse` нормализует только
  однозначную обёртку: обычный объект без собственного `type`, ровно один ключ
  известного типа, значение — обычный объект без ключей `type` и имён
  операций; результат — `{"type":"<тип>", ...поля}`, входной payload не
  мутируется. Неизвестные/неоднозначные обёртки, лишние поля и неверные типы
  по-прежнему дают `invalid-schema`/`PlanningError`; `editOperationSchema`,
  `modelEditPlanSchema`, `storedEditPlanSchema`, `parseStoredEditPlan`,
  `applyEditOperations`, `buildEditPlan` и повторная проверка в
  `services/edits.ts` не ослаблены (ADR-059, ADR-067).
- Метрики и p95 (T-016): `src/metrics/latency.ts` — чистый расчёт количества,
  p50/p95/max по скачиванию, ASR, LLM и общему времени (перцентиль — ближайший
  ранг, чтобы значение совпадало с реальной длительностью). Перцентили считаются
  только по прогонам `ok`, ошибки выводятся по статусам. `npm run latency` читает
  `dictation_runs` (`DATABASE_URL`, `--limit`, по умолчанию 500) или фикстуру
  (`--fixture test/fixtures/latency-runs.json`), печатает цель `p95 ≤ 60 с` и
  запас/превышение; при превышении завершается кодом 1 и подсказывает
  переключение ASR на Groq (ADR-009). В отчёте и логах нет текста рукописи,
  расшифровки, инструкции и данных автора — только статусы, количество и
  миллисекунды. `test/latency.test.ts` проверяет расчёт на фикстуре и запускает
  `npm run latency -- --fixture` в дочернем процессе без базы и сети.
- Сквозной e2e (T-016, спека 007 T-008): `test/e2e.test.ts` и
  `web/src/test/e2e-drafts*.test.tsx` на `pg-mem`, фейковых Telegram/ASR/LLM и
  временных каталогах проходят путь автора `/start` → TMA (книга → главы) →
  голос (ASR → `dictation_texts`, глава не меняется) → фоновая очередь с
  задержкой → подтверждение `raw`/`formatted` ровно один раз, удалённая
  целевая глава → черновик, `409 chapter_busy`, повтор `Idempotency-Key` →
  текстовая диктовка/`pending_dictations` → правка с подтверждением и отменой →
  экспорт Markdown/DOCX через те же сервисы и `ExportService`, что у HTTP API.
  Второй автор с собственной книгой не видит чужую книгу, главу, тексты,
  черновики, правки и экспорт: старые callback получают подсказку, голосовые
  бота — no-op без `MessagingPort`, прямые вызовы сервисов дают «не найдено»,
  данные первого не меняются. Тест проверяет метрики `dictation_runs`, отчёт
  p50/p95 и отсутствие маркеров рукописи, расшифровки и данных автора в логах;
  своих пул и временные каталоги закрывает. Живой пилот (10 диктовок 1–10 минут,
  `npm run latency`, действие при превышении) описан в `app/README.md`.
- Сквозной e2e спеки 008 (T-011): `web/src/test/e2e-deletion.test.tsx` проходит
  удаление книги и главы из UI через инлайн-подтверждение, `204`, обновление
  списка/структуры/кэшей, удаление активной книги/главы и пустые состояния,
  повторное удаление и чужой id → «Не найдено.», `503`/сетевую ошибку без
  потери данных, работу диктовки и «Черновиков» после удаления и отсутствие
  запросов к удалённому id; `test/e2e.test.ts` проверяет удаление через HTTP
  API (каскад, перенумерация, черновик, повтор/чужой id — `404`, чистые логи);
  `test/e2e-edit-wrapper.test.ts` — правку через opencode-адаптер с обёрткой
  `{"<тип>": {…}}` и смешанным списком без `502 planning_failed`, а также
  прежнюю ошибку на невалидной обёртке. Матрица изоляции
  (`test/api-isolation-matrix.test.ts`, `test/owner-isolation.test.ts`)
  покрывает `DELETE /api/books/:bookId` и `DELETE /api/chapters/:chapterId`
  (чужой/несуществующий/невалидный id → одинаковый `404`, данные второго
  автора не меняются); `test/api-books.test.ts` и `test/api-chapters.test.ts`
  добавили успешное/повторное удаление, `204`, `404`, `503`, каскад,
  перенумерацию и сохранность `dictation_texts`. Внешние ASR/LLM/Telegram,
  loopback-fetch и временные каталоги — фейковые, сеть и токены не нужны.
- Статусы задач в `specs/*/tasks.md` меняет только оркестратор.
- Коммиты делает оркестратор, не агенты.
