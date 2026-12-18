# План — Перенос TMA на визуальный стиль и структуру прототипа «Yasnaya Polyana & Lamp» (спека 009)

## 1. Цель и границы

Перевести мини-приложение на визуальный язык и структуру прототипа
`specs/inbox/evidence/2026-12-18-stitch-ui-prototype/`: основной экран «Глава»,
единое «Оглавление» (книги + главы), выдвижное меню-переплёт с подсказкой-
«корешком», нижние шторки «Правка главы» и «Просмотр черновика», экраны
«Диктовка», «Черновики» и «Экспорт» в палитре и типографике дизайн-системы
«Yasnaya Polyana & Lamp» (ручные режимы Daylight и Evening Lamp, по умолчанию
включён Evening Lamp, переключатель «Лампа» в шапке).

Входит:

- дизайн-токены и стили обеих мод, типографика Lora/Manrope (только стеки
  шрифтов с системными фолбэками, без внешних загрузок), радиусы, отступы,
  «книжные» тонкие границы, движение 150/220 ms и `prefers-reduced-motion`;
- ручной режим лампы: `sessionStorage` с fallback в памяти, сброс на новом
  старте TMA, `colorScheme` Telegram больше не задаёт моду, на бэкенд не
  сохраняется;
- переиспользуемые компоненты (шапка, меню-переплёт, нижние шторки, вкладки,
  бейджи, поиск, волна, инлайн-подтверждение, скелетон, иконки) и их
  CSS-контракты без бизнес-логики в UI;
- новая навигация и маршруты: основной экран «Глава», «Оглавление»,
  «Черновики», «Диктовка», «Экспорт», шторки «Правка главы» и «Просмотр
  черновика»; сохранение прежних возможностей и редиректы старых путей;
- серверное название черновика (`title` в `dictation_texts`, аддитивная
  миграция `006`, нормализация `trim` 0…200, очистка в `null`, UI-фолбэк
  «Без названия»), `PATCH /api/dictation/texts/:textId` и серверный поиск
  `GET /api/dictation/texts?q=…`;
- переименование книги на сервере (`PATCH /api/books/:bookId`) — функция есть
  на макете «Оглавления», текущий API её не поддерживал;
- область правки абзаца: `paragraphIndex` в текстовой инструкции и заголовок
  `X-Edit-Paragraph-Index` для голосовой, ограничение промпта и валидация
  плана (`shorten_paragraph`/`replace_text` только внутри выбранного абзаца),
  понятные русские ошибки `400`/`422`, сохранение CAS/`409` и идемпотентности;
- перенос потока «Диктовка»: стоп записи сразу сохраняет запись в черновики и
  ведёт на `/drafts`, промежуточной расшифровки и четырёх действий на экране
  «Диктовка» нет; вкладка «Текст» по-прежнему пишет в активную главу;
- обновление всех существующих тестов, e2e, `ui-gates`, `tokens`, гигиены
  логов, документации, ADR и `docs-гейта`; ручной чек-лист владельца с
  чекбоксами в `app/README.md` не меняется.

Не входит: изменение бизнес-логики диктовки/ASR/форматирования/черновиков/
экспорта сверх перечисленного; выбор шаблонов на первом входе и редактор
кастомизации; сохранение режима лампы на бэкенде; возврат голосового fallback
бота; новые провайдеры, лимиты 600 с/20 МБ, TTL 24 ч, форматы экспорта;
изменение защищённых путей (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`,
файл `aidevteam`); отдельные задачи-приёмки с evidence (UI и живой стенд
принимает только владелец вручную).

Все задачи спеки имеют тип `app`; внешние зависимости и шрифты не добавляются.

## 2. Зафиксированные технические решения

- **Режимы — атрибут `data-lamp` на `<html>`.** `:root` содержит значения
  Evening Lamp (режим по умолчанию, в том числе до выполнения JS),
  `:root[data-lamp="daylight"]` — значения Daylight. Старые селекторы
  `[data-theme]`, `color-scheme`-ветки и запись `data-theme` из
  `TelegramProvider` удаляются; `TelegramProvider` больше не применяет
  `colorScheme`/`themeParams` к теме документа. Адаптер Telegram сохраняет
  поле `colorScheme` для совместимости, но UI его не использует.
- **Лампа — локальная для сессии.** Ключ `sessionStorage` —
  `sofia.lamp.mode` (`"evening" | "daylight"`). При старте читается сохранённое
  валидное значение, иначе `evening`; запись идёт только при ручном
  переключении. Любое обращение к `sessionStorage` обёрнуто в `try/catch`;
  при недоступности хранилища режим живёт в памяти компонента с тем же
  поведением (сброс при новом монтировании/старте TMA). Сетевых запросов и
  полей API режим не порождает. `applyLampMode` также обновляет
  `meta[name="theme-color"]` (`#1E1915` / `#F7F3EB`).
- **Архитектура тем — задел под будущие шаблоны.** Токены и палитры вынесены
  в `styles/tokens.css`, режим даёт чистый слой `theme/lamp.ts`
  (`LampMode`, `LAMP_STORAGE_KEY`, `readStoredLampMode`/`writeStoredLampMode`,
  `resolveLampMode`, `applyLampMode`) и `LampProvider`/`useLampMode`;
  компоненты и экраны читают только CSS-переменные и `useLampMode`, поэтому
  добавление новых шаблонов/режимов не потребует правок экранов.
- **Типографика без внешних шрифтов.** `--font-display: "Lora", "PT Serif",
  Georgia, "Times New Roman", serif` (заголовки, название книги/главы, бренд,
  таймер, литературный текст) и `--font-body: "Manrope", system-ui,
  -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
  (основной текст, подписи, поля, кнопки). `--font-family` остаётся алиасом
  `--font-body`. Никаких `@font-face` с URL, CDN и внешних иконочных шрифтов:
  иконки — инлайновые SVG в компоненте `Icon` (`aria-hidden="true"`,
  `focusable="false"`).
- **Единый источник правды — сервер.** UI вызывает API и показывает ответы:
  валидация названий (книги, главы, черновика), поиск и область правки живут
  на сервере. Поля ввода не обрезают ввод `maxLength` (иначе текст терялся бы
  молча): ошибка `400`/`422` показывается по-русски, введённое сохраняется.
- **Тонкие обработчики и контракты в `src/api/contracts.ts`.** Новые маршруты
  (`PATCH /api/dictation/texts/:textId`, `GET /api/dictation/texts?q=…`,
  `PATCH /api/books/:bookId`) добавляются в существующие модули-обработчики
  (`handlers/dictation-texts.ts`, `handlers/books.ts`) поверх методов сервисов;
  владелец — только из проверенного `initData`; чужие/несуществующие/
  невалидные id дают одинаковый `404 not_found` без названий, текста и id;
  `PATCH` и `GET` не входят в `IDEMPOTENT_ROUTES`.
- **Поиск — SQL на `lower(...) like`.** `listActive`/`searchActive` в
  репозитории фильтруют только строки владельца с `deleted_at is null and
  confirmed_at is null`; условие
  `(lower(coalesce(title, '')) like $2 or lower(raw_text) like $2)` с шаблоном
  `%<q.toLowerCase()>%` и прежним порядком `created_at desc, id desc`.
  `pg-mem` не поддерживает `strpos` и `ESCAPE`, поэтому символы `%`/`_` не
  экранируются — поведение одинаково в Postgres и `pg-mem`, а поиск ограничен
  активными записями владельца и не раскрывает чужие данные и статусы.
- **Название черновика.** Nullable-колонка `title` (миграция
  `006_dictation_texts_title.sql`: `alter table dictation_texts add column if
  not exists title text`), в домене `normalizeDictationTitle(value)`:
  `null`/пустое после `trim` → `null`, длина > 200 code points →
  `DictationTitleTooLongError`; строка сохраняется после `trim` (0…200).
  DTO списка и деталей получают `title: string | null`; UI показывает
  «Без названия» только как фолбэк при `null`/пустом.
- **Область правки — индекс абзаца 0-based по `splitParagraphs`.** Абзацы главы
  нумеруются так же, как в домене (`\n\s*\n`, trim, без пустых). Текстовая
  инструкция передаёт `paragraphIndex` в теле JSON; голосовая — заголовком
  `X-Edit-Paragraph-Index` (валидируется до чтения аудио, как
  `X-Audio-Duration-Sec`). Без параметра правка свободна по всей главе.
  Схема `edits` не меняется: область проверяется при построении плана и
  повторно в `EditService`; применение по-прежнему идёт через существующий
  CAS/`baseHash` (`409 edit_stale`) и `Idempotency-Key`.
- **Поток диктовки.** Экран «Диктовка» вызывает существующие маршруты:
  `POST /api/dictation/audio` (ASR, запись создаётся как `unconfirmed`) →
  `POST /api/dictation/texts/:textId/draft` → `POST
  /api/dictation/texts/:textId/format` (оба с `Idempotency-Key` и повтором того
  же ключа) → переход на `/drafts`. Бизнес-логика и гарантии 007 остаются на
  сервере: запись в главу — только явное подтверждение в «Черновиках»,
  удалённая цель оставляет черновик, ошибки сохраняют текст и дают повтор.
  Вкладка «Текст» работает как раньше: `POST /api/dictation/text` в активную
  главу (или `pending` по серверным правилам).
- **Все существующие возможности переносятся, а не упрощаются:** удаление и
  переименование книг/глав, перемещение глав выше/ниже, создание через форму с
  названием 1…200, выбор активной книги/главы, undo последней правки, выбор
  целевой книги/главы для любого черновика (включая удалённую цель), все
  прежние API и коды ошибок.

## 3. Визуальная система, темы и движение

### 3.1 Токены (`web/src/styles/tokens.css`, `global.css`)

- **Daylight** (`[data-lamp="daylight"]`): `--bg: #F7F3EB`, `--surface:
  #FFFDF9`, `--surface-muted: #EFE9DD` (поля/панели), `--text: #221E1A`,
  `--muted: #6B6258`, `--border: #DFD6C7`, `--accent: #8C3B2B`,
  `--accent-text: #FFFDF9`, `--accent-soft: #F4E4DE`, `--secondary: #4A6150`,
  `--tertiary: #B8863B`, `--success: #2E6B45`, `--warning: #B87D14`,
  `--danger: #B33A3A`, мягкие варианты статусов, `color-scheme: light`.
- **Evening Lamp** (`:root` по умолчанию и `[data-lamp="evening"]`): `--bg:
  #1E1915`, `--surface: #25201B` (неактивные карточки), `--surface-muted:
  #3E3326`, освещённая бумага/активная карточка `--surface-elevated: #30281E`
  (и `--paper-lit`), `--text: #FBF4EA`, `--muted: #C8B9A6`, `--text-dim:
  #A69B8E`, `--border: #362E26`, `--lamp-border: rgba(235, 200, 108, 0.38)`,
  `--lamp-glow: rgba(248, 218, 130, 0.20)`, `--accent: #F2D27A`/`#EED078`,
  `--accent-text: #221A0B`, `--accent-soft: rgba(235, 200, 108, 0.14)`,
  `--success: #6EC48C`, `--danger: #F28B82`, `--warning: #E7B75F` и мягкие
  варианты, `color-scheme: dark`.
- Активные элементы (активная карточка книги/главы, выбранная вкладка, поле в
  фокусе, запись) выделяются тёплым ореолом `--lamp-glow`/границей
  `--lamp-border` (evening) или терракотовой границей `--accent` (daylight),
  неактивные — приглушённым текстом/поверхностью; тяжёлые тени заменяются
  тонкими «книжными» границами, `--shadow-sm/md/lg` остаются лёгкими и
  используются точечно.
- Сохраняются обязательные токены: `--bg`, `--surface`, `--surface-muted`,
  `--text`, `--muted`, `--border`, `--accent`, `--accent-text`, `--danger`,
  `--success`, `--shadow`, `--radius`, `--radius-sm`, `--space-1…6`,
  `--font-family`, `--font-size-sm/md/lg/xl`, `--line-height`, `--tap-min:
  44px`, `--content-min: 320px`, `--content-max: 430px`, `--safe-*`,
  `color-scheme`.
- Добавляются токены дизайн-системы: `--font-display`, `--font-body`,
  `--font-size-xs/md/…`, `--font-size-display-lg(-mobile)`, `--font-size-
  headline-lg/md`, `--font-size-title-lg/md`, `--font-size-body-lg/md`,
  `--font-size-label-lg/md/sm`, `--font-weight-regular/medium/semibold/bold`,
  `--line-height-tight/-body/-display`; `--radius-sm: 8px`, `--radius: 14px`
  (поля/вторичные кнопки), `--radius-lg: 20px`, `--radius-xl: 24px`,
  `--radius-pill: 9999px`; `--space-1…6` (4/8/12/16/24/32, ритм 4/8 px) и
  `--space-xl: 20px`; `--lamp-glow`, `--lamp-border`, `--paper-lit`,
  `--text-dim`; `--motion-state: 150ms`, `--motion-surface: 220ms`,
  `--motion-page-out: 220ms`, `--motion-page-in: 280ms`, `--motion-book-rise:
  320ms`, `--motion-wave: 720ms`, `--ease-state: ease-out`, `--ease-surface:
  cubic-bezier(0.2, 0, 0, 1)`; сохраняются алиасы `--transition-fast: var(--
  motion-state)`, `--transition-base: var(--motion-surface)`,
  `--ease-standard: var(--ease-surface)`, `--motion-press-scale`.
- `global.css`: бумажный/настольный фон (`--bg` + `--bg-gradient`), базовые
  цвета и шрифты, заголовки `--font-display`, видимый `:focus-visible` из
  `--focus-ring` (`2px` + `--focus-ring-offset`), аккуратный `::selection`,
  глобальный блок `@media (prefers-reduced-motion: reduce)` (отключает
  transition/animation/transform, включая волну, подъём карточки, page-turn и
  shimmer, оставляя текстовые подписи загрузки).
- Шрифты и изображения не загружаются извне; `index.html` не получает внешних
  `<link rel="stylesheet">`/`@import`.

### 3.2 Компоненты (`web/src/components/*`)

Все компоненты — презентационные, без запросов и бизнес-логики; состояние и
запросы живут в экранах/хуках. Классы и разметка существующих компонентов по
возможности сохраняются, чтобы не ломать селекторы тестов.

- `Button` (варианты `primary|secondary|danger|ghost`, `fullWidth`,
  `loading` → `disabled` + `aria-busy`, зона ≥44×44 px, hover/active/disabled,
  плавный отклик 150 ms).
- `Field` (label/hint/error, `aria-describedby`, `aria-invalid`, зона ≥44 px,
  фокусная граница; без усечения значения).
- `Card`, `Screen`, `Header` (совместимый экранный заголовок с возвратом и
  Telegram BackButton) — новые поверхности/границы/типографика, safe-area,
  перенос длинных заголовков.
- `States`: `Loading` — скелетон (`aria-hidden="true"`) + текстовая подпись и
  `role="status"`/`aria-live`; `ErrorState` — `role="alert"` и «Повторить»;
  `EmptyState` — карточка с заголовком/описанием/действием.
- `Toast` — плавное появление, `role="alert"` для ошибок и `role="status"` для
  информации, кнопка закрытия ≥44×44 px.
- **Новые переиспользуемые примитивы:**
  - `Icon` — инлайновые SVG (menu, lamp, mic, edit, export, close, back, search,
    delete, check, book, drafts, toc), декоративные `aria-hidden="true"`.
  - `BottomSheet` — нижняя шторка/диалог: backdrop (закрытие по клику),
    `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, кнопка закрытия
    `aria-label="Закрыть"`, Escape, блокировка прокрутки фона, начальный фокус
    и возврат фокуса, `max-height` ~90vh с прокруткой содержимого, safe-area,
    появление ~220 ms.
  - `Tabs`/`SegmentedTabs` — вкладки с `role="tablist"/"tab"/"tabpanel"`,
    `aria-selected`/`aria-controls`/`aria-labelledby`; панели остаются в DOM с
    `hidden`, CSS `.tabs__panel[hidden], .dictation__panel[hidden],
    .edit__panel[hidden] { display: none; }` (контракт скрытия неактивной
    формы сохраняется).
  - `Badge`/`StatusBadge` — пилюли 9999 px, тона `neutral|active|success|
    warning|danger|busy`, `tabular-nums` для счётчиков.
  - `SearchField` — поле поиска с label/скрытой подписью, кнопкой очистки
    ≥44×44 px, без фильтрации на клиенте.
  - `Waveform` — декоративная волна записи (`aria-hidden="true"`, анимация
    `wavePulse` 720 ms, статична при reduced motion).
  - `InlineConfirm` — инлайн-подтверждение «Удалить?» с кнопками «Да»/«Отмена»
    (`role="group"`, блокировка на время запроса) для книг/глав/черновиков.
  - `TmaHeader` + `LampToggle` — глобальная шапка: кнопка меню (`aria-expanded`,
    `aria-label="Открыть меню блокнота"`), название активной книги (или бренд
    «София», если книги нет), переключатель «Лампа» (`aria-pressed` = режим
    `evening`, `aria-label` «Переключить свет лампы»).
  - `BindingDrawer` — выдвижное меню-переплёт (`role="dialog"`,
    `aria-modal="true"`, `aria-label="Навигация по блокноту"`): закрытие по
    выбору раздела, фону, кнопке закрытия, Escape; фокус-ловушка, возврат
    фокуса на кнопку меню, скрытие вкладки фона от скринридеров; разделы
    «Глава» (активная глава), «Черновики» (счётчик), «Оглавление», «Экспорт»;
    активный раздел подсвечен; подсказка-«корешок» слева (`aria-label="Раскрыть
    переплёт"`, зона ≥44×44 px).
- `web/src/theme/lamp.ts` и `theme/context.tsx`: `LampProvider` и
  `useLampMode()` (`mode`, `setMode(mode)`, `toggle()`); контекст по умолчанию
  — `evening` с no-op (компонентные тесты без провайдера не падают); в `App`
  провайдер оборачивает приложение; `applyLampMode` пишет `data-lamp` и
  `theme-color`; при размонтировании/новом монтировании в тестах `hygiene`
  сбрасывает атрибут и `sessionStorage`.

## 4. Маршруты, оболочка и навигация

Новая таблица маршрутов (`web/src/paths.ts`, `web/src/routes.tsx`):

| Маршрут | Что показывает | Примечание |
| --- | --- | --- |
| `/` (`PATHS.home`) | `ChapterScreen` — основной экран «Глава» для активной главы | Нет активной главы/книги — пустое состояние со ссылкой на «Оглавление» |
| `/toc` (`PATHS.toc`) | `TocScreen` — единое «Оглавление» | Книги, главы, действия, создание |
| `/books`, `/books/:bookId/chapters` | редирект на `/toc` | Старые пути и ссылки продолжают работать |
| `/chapters/:chapterId` | `ChapterScreen` по явному id | Невалидный UUID → `/` |
| `/chapters/:chapterId/dictate` | редирект на `/dictation` | Старый глубокий путь сохранён |
| `/chapters/:chapterId/edit` (`?paragraph=N`) | `ChapterScreen` + шторка «Правка главы» (шаг инструкции; при `?paragraph=N` — с областью абзаца) | Ноль-основанный `N`, невалидный → без области |
| `/edits/:editId` | `ChapterScreen` + шторка «Правка главы» (шаг предпросмотра из `GET /api/edits/:editId`) | Перезагрузка сохраняет предпросмотр; 404 — «Не найдено.» |
| `/dictation` (`PATHS.dictation`) | `DictationScreen` | Активная глава из сессии; голос работает и без неё (цель `null`) |
| `/drafts` (`PATHS.drafts`) | `DraftsScreen` + шторка `DraftSheet` | Шторка — состояние экрана (открытие карточкой) |
| `/export` (`PATHS.export`) | `ExportScreen` | Сохраняет query `bookId`/`chapterId` |
| `*` | редирект на `/` | `FALLBACK_PATH = "/"` |

- `AppLayout` (элемент корневого маршрута с `<Outlet/>`) содержит `TmaHeader`,
  `BindingDrawer` с кнопкой-«корешком», `LampToggle` и контент экрана; шапка
  видна на всех экранах TMA (кроме «Откройте из бота»).
- Название активной книги в шапке и активная глава берутся из `GET /api/session`:
  `web/src/api/session.ts` расширяется типом `SessionInfo` (`activeBook:
  {id,title}|null`, `activeChapter: {id,title,position}|null`, `botUsername`)
  и методом `info()`; прежний `botUsername()` сохраняется. Ключ
  `queryKeys.session`; мутации книг/глав (создание, переименование, удаление,
  выбор активной, перемещение) инвалидируют `session`, `books` и нужные
  `structure`.
- Счётчик черновиков в меню — длина списка `GET /api/dictation/texts` (общий
  кэш с экраном «Черновики», инвалидация существующими мутациями).
- Telegram BackButton: шторки и меню закрываются по BackButton; на экранах с
  `Header backTo` поведение возврата сохраняется; на корневом экране кнопка
  возврата скрыта; пути и обработчики не бросают `onBackButton` после
  размонтирования.
- Активная книга/глава: переход к главе из «Оглавления» активирует книгу
  (`POST /api/books/:bookId/activate`, если книга не активна), затем главу
  (`POST /api/chapters/:chapterId/activate`) и ведёт на `/`; выбор книги —
  `POST /api/books/:bookId/activate` и обновление `session`/`structure`.
  Действия, требующие активной главы (диктовка текстом, правка, undo),
  сохраняют прежнюю семантику.
- **Поэтапный ввод маршрутов.** Оболочка (`T-009`) сначала оборачивает
  существующие экраны и сохраняет их пути; `/` становится основным экраном
  «Глава» в `T-010`, шторка правки заменяет `/chapters/:id/edit` и
  `/edits/:id` в `T-011`, `/toc` и редиректы `/books`… появляются в `T-012`,
  `/dictation` с редиректом старого пути — в `T-014`. После каждой задачи
  приложение остаётся работающим, а итоговая таблица маршрутов достигается к
  `T-015`.

## 5. Схема данных и HTTP-контракты названия/поиска и переименования книги

### 5.1 Миграция `006_dictation_texts_title.sql`

```sql
alter table dictation_texts add column if not exists title text;
```

Аддитивно и идемпотентно, существующие строки получают `null`; `migrations.test.ts`
дополняется версией `006_dictation_texts_title` и колонкой `title` в
`dictation_texts`.

### 5.2 Домен, репозиторий и сервис черновиков

- `domain/dictation-texts.ts`: `DICTATION_TITLE_MAX_LENGTH = 200`,
  `DICTATION_TITLE_TOO_LONG_MESSAGE = "Название черновика не длиннее 200
  символов."`, `class DictationTitleTooLongError`, `normalizeDictationTitle
  (value: string | null): string | null` (trim; пусто/`null` → `null`; длина
  code points > 200 → исключение); `normalizeSearchQuery(raw)` (trim,
  `undefined` → `""`). В `DictationText` добавляется `title: string | null`.
- `ports/repositories.ts` `DictationTextRepository`: `renameTitle(ownerId,
  textId, title, updatedAt): Promise<DictationText | null>` (только активная
  своя запись: `deleted_at is null and confirmed_at is null`; иначе `null`) и
  `searchActive(ownerId, query): Promise<DictationText[]>`.
- `db/repositories/dictation-texts.ts`: колонка `title` в `*_COLUMNS`,
  вставка без `title` (default `null`), `renameTitle` — условный `update ...
  returning`, `searchActive` — SQL из §2 с `lower(...) like` и прежним
  порядком; `listActive` остаётся для пустого запроса.
- `services/dictation-texts.ts`: `rename(ownerId, textId, rawTitle)` →
  нормализация → `renameTitle`; `null` → `null` (чужая/неактивная/удалённая);
  `searchActive(ownerId, rawQuery)` → пустой запрос вызывает `listActive`,
  иначе `searchActive`; статусы и тексты не меняются.

### 5.3 HTTP

| Метод и путь | Запрос | Успех | Ошибки/правила |
| --- | --- | --- | --- |
| `GET /api/dictation/texts?q=…` | query `q` (необязателен; trim; после trim пусто → весь список; > 200 символов → `400 validation_error` с русским текстом «Строка поиска не длиннее 200 символов.») | `200 { items }` — активные записи владельца; у элементов есть `title` | поиск без учёта регистра по `title` и `raw_text`; статусы/состав не меняются; чужие записи не видны; `503` |
| `PATCH /api/dictation/texts/:textId` | `{ title: string \| null }` (невалидный тип/отсутствие поля → `400 validation_error` с русским текстом; > 200 после trim → `400 title_too_long` с `DICTATION_TITLE_TOO_LONG_MESSAGE`) | `200 { text }` — детали с новым `title` (`null` для пустой строки/пробелов/`null`) | идемпотентно, без `Idempotency-Key`; владелец из `initData`; чужая/несуществующая/удалённая/подтверждённая/невалидный id → одинаковый `404 not_found` без названий/текста/id; `503` |
| `PATCH /api/books/:bookId` | `{ title }` (та же валидация книги 1…200, что у создания: `normalizeTitle(..., "book")`) | `200 { book }` (`ApiBook` с фактическим `isActive`) | идемпотентно, без `Idempotency-Key`; чужая/несуществующая/невалидный id → `404 not_found`; `400` с русским текстом существующего `ValidationError`; `503`; каскады и главы не меняются |

- В `contracts.ts`: `title: z.string().nullable()` в
  `dictationTextListItemSchema` и `dictationTextDetailSchema`; схема запроса
  названия, схема query поиска, сообщения (`DICTATION_TITLE_TOO_LONG_MESSAGE`,
  `DICTATION_SEARCH_TOO_LONG_MESSAGE`), `bookRenameRequestSchema` (или
  переиспользование `createBookRequestSchema`), ответ `bookResponseSchema`-/
  `{ book }` — по существующему стилю; DTO-мапперы `toApiDictationTextListItem`
  и `toApiDictationTextDetail` отдают `title`.
- `handlers/dictation-texts.ts`: разбор query через `zod` (без доверия к
  строке), `PATCH`-маршрут, маппинг `DictationTitleTooLongError` → `400`,
  `ValidationError` → `400` общим `describeHttpError`; `handlers/books.ts`:
  `PATCH /api/books/:bookId` поверх `BookService.renameBook`; `BookRepository`
  и `BookService` получают `updateTitle`/`renameBook` (строка обновляется с
  `updated_at` только для своей книги).
- Логи: только статусы/длины, без названий, текстов, `ownerId`, `initData`;
  `api-isolation-matrix.test.ts`, `api-idempotency.test.ts`,
  `http-hygiene.test.ts`, 405-тесты обновляются под `Allow` с новыми методами.

## 6. Область правки абзаца

### 6.1 Контракт запроса

- `POST /api/edits/text`: тело `{ instruction, paragraphIndex? }`
  (`paragraphIndex` — целое ≥ 0; неверный тип/значение → `400 validation_error`
  с `EDIT_PARAGRAPH_INDEX_MESSAGE = "Номер абзаца для правки — целое число от
  0."`). Без поля — свободная правка по всей главе.
- `POST /api/edits/audio`: прежнее сырое аудио; необязательный заголовок
  `X-Edit-Paragraph-Index: <целое ≥ 0>` (проверяется до чтения тела/интейка;
  невалидный → `400 validation_error` с тем же русским текстом). Без
  заголовка — свободная правка.
- `GET /api/edits/:editId`, `POST .../apply`, `POST .../reject`,
  `POST /api/edits/undo` не меняются; `Idempotency-Key` для
  `POST /api/edits/text|audio` сохраняется; ответ предпросмотра — прежний
  `{ editId, chapterTitle, summary, fragment }`.

### 6.2 Домен, промпт и адаптеры

- `PlanEditInput` (`ports/llm.ts`) получает `paragraphIndex?: number`;
  `planEditUserPrompt` добавляет при заданной области блок ограничения:
  правка только абзаца `[N]`, разрешены только `shorten_paragraph` для
  `paragraphIndex=N` (текст — один абзац) и `replace_text`, первое вхождение
  `find` которого целиком внутри абзаца `[N]`; запрещены `move_block`,
  `delete_last`, другие `paragraphIndex` и замены вне абзаца `[N]`. Системный
  `PLAN_EDIT_SYSTEM_PROMPT` и формат промпта форматирования не меняются.
- `domain/edit-plan.ts`: новая чистая функция `validateEditParagraphScope(
  chapterText, operations, paragraphIndex)` (или эквивалент в `buildEditPlan`),
  которая последовательно моделирует операции на массиве `splitParagraphs`:
  - индекс вне `0…paragraphs.length-1` → `EditPlanApplicationError
    ("paragraph-out-of-range")`;
  - `move_block`, `delete_last` → `"scope-violation"`;
  - `shorten_paragraph` с другим `paragraphIndex`, с заменой не из одного
    непустого абзаца → `"scope-violation"`;
  - `replace_text`: первое вхождение `find` в текущем тексте должно целиком
    лежать внутри выбранного абзаца; замена не должна менять число абзацев
    (иначе `"scope-violation"`); отсутствие вхождения — прежняя
    `"not-found"`/`"inapplicable-plan"` без изменения главы;
  - затем план применяется прежним `applyEditOperations`; выбранный абзац
    отображается существующим `computeEditPreview`.
  `EditPlanApplicationFailure` и `PlanningFailureReason` получают
  `"scope-violation"`.
- Адаптеры (`adapters/llm.ts`, `adapters/gemini/llm.ts`,
  `adapters/opencode/llm.ts`): передают `paragraphIndex` в
  `planEditUserPrompt` и `buildEditPlan`; `scope-violation` превращается в
  `PlanningError("scope-violation")`; `inapplicable-plan` для остальных причин
  сохраняется; в логах — только индекс абзаца/длины/статусы.

### 6.3 Сервис и HTTP-ошибки

- `EditService` (`services/edits.ts`) принимает `paragraphIndex?` в
  `handleTextInstruction`/`handleAudioInstruction/transcribeInstruction`:
  - до вызова LLM проверяет индекс по `splitParagraphs(chapter.text)`; при
    отсутствии абзаца/пустой главе возвращает новый исход
    `{ kind: "scope-invalid" }` → `400 invalid_paragraph` с
    `EDIT_PARAGRAPH_NOT_FOUND_MESSAGE = "Такого абзаца в главе нет. Обновите
    главу и выберите абзац заново."` (LLM не вызывается, правка не создаётся);
  - после схемы повторно валидирует область (защита от фейкового/подменённого
    порта); `scope-violation` → `{ kind: "planning-failed", reason:
    "scope-violation" }` → `422 scope_violation` с
    `EDIT_SCOPE_VIOLATION_MESSAGE = "Правка абзаца не может изменить другие
    абзацы или структуру главы. Глава не изменена."`; правка не создаётся,
    глава не меняется, `Idempotency-Key` освобождается как при прочих ошибках;
  - без `paragraphIndex` поведение бит-в-бит прежнее.
- Применение/отмена по-прежнему одной транзакцией с блокировкой главы и
  `baseHash`: при изменении главы после предпросмотра — `409 edit_stale` с
  повтором; `edit_already_decided`, `no_active_chapter`,
  `edit_not_active_chapter`, `chapter_busy` не меняются.
- `web/src/api/edits.ts`: `proposeText(instruction, idempotencyKey, options?:
  { paragraphIndex?: number })` включает `paragraphIndex` в тело, если задан;
  `web/src/api/upload.ts`: `UploadRequestOptions.paragraphIndex?: number` →
  заголовок `X-Edit-Paragraph-Index` (при отсутствии не отправляется);
  `EDIT_PARAGRAPH_INDEX_HEADER` экспортируется рядом с `EditsApi`.

## 7. Экраны и перенос возможностей

### 7.1 «Глава» (основной экран)

- Данные: активная глава из `GET /api/session`, текст —
  `GET /api/chapters/:chapterId` (или явный `chapterId` маршрута). Состояния:
  загрузка (скелетон), ошибка с «Повторить», `404` «Не найдено.», пустая глава
  («Глава пока пустая»), нет активной главы (пустое состояние со ссылкой на
  «Оглавление»).
- Разметка по прототипу: строка метаданных «Позиция N · X слов» и переход
  «Все главы →» на `/toc`; карточка главы с названием (`--font-display`),
  литературным текстом и подсказкой «Нажмите на абзац, чтобы поправить
  текст». Абзацы — из `splitParagraphs` (та же семантика, что на сервере);
  каждый абзац доступен с клавиатуры (`role="button"`, `tabIndex=0`,
  `Enter`/`Space`, видимый фокус) и открывает шторку «Правка главы» с
  `paragraphIndex` (переход на `/chapters/:id/edit?paragraph=N`). Контейнер
  текста сохраняет класс `.chapter-view__text` и `white-space: pre-wrap` без
  обрезки/ограничения высоты.
- Шапка экрана/действия: «Правка главы» (свободная правка по всей главе,
  `/chapters/:id/edit`), «Отменить последнюю правку» (прежняя семантика undo:
  только если текст не менялся после правки; сообщения и обновление кэшей
  сохраняются), нижняя панель действий «Диктовать» (`/dictation`), «Правка»
  (свободная шторка), «Экспорт» (`/export?bookId=…&chapterId=…`).
- Кэши: применение/отмена правки обновляют `queryKeys.chapter` и
  `queryKeys.structure` (как в 008), черновики/структура не теряются.

### 7.2 Шторка «Правка главы» (`EditSheet`)

- Открывается как `BottomSheet` поверх «Главы» с маршрутов `/chapters/:id/edit`
  (`?paragraph=N` — область абзаца) и `/edits/:editId` (шаг предпросмотра);
  `EditScreen`/`EditPreviewScreen` как отдельные страницы заменяются шторкой,
  их тестовые сценарии переносятся на `EditSheet` и маршруты.
- Шаг 1: вкладки `SegmentedTabs` «Голосом»/«Текстом» (обе панели в DOM с
  `hidden`, состояние не теряется), при области — плашка «Правка абзаца N» и
  пояснение, что изменения коснутся только его; голос — запись/стоп/отмена с
  таймером, волной, лимитами 10 мин/подсказками и прежними русскими ошибками;
  текст — поле инструкции (`EDIT_INSTRUCTION_MAX_LENGTH`) и кнопка «Составить
  план»; отправка с `Idempotency-Key` и `paragraphIndex`, если область задана.
- Шаг 2 (предпросмотр): `summary`, мета «Абзац N · глава «…»», блоки «ДО» и
  «ПОСЛЕ» (`.edit-preview__fragment-text` с `white-space: pre-wrap`,
  `max-height`, `overflow-y: auto` — без обрезки), кнопки «Назад» и
  «Применить». «Применить» — `POST /api/edits/:editId/apply`, закрытие шторки,
  обновление кэшей главы/структуры, уведомление; ошибки `409 edit_stale`/
  `edit_already_decided`/`edit_not_active_chapter`/`no_active_chapter` и
  сетевые — русские сообщения с возможностью повторить/построить заново, глава
  не меняется. «Назад» — отказ `POST /api/edits/:editId/reject` (текст главы не
  меняется) и возврат к шагу инструкции (с сохранением области); ошибка отказа
  показывается без потери состояния.
- Загрузка предпросмотра после перезагрузки `/edits/:editId` с прежними
  состояниями «Загружаю предпросмотр…», 404 «Не найдено.», ошибкой и повтором.
  `Idempotency-Key` на попытку голоса/текста сохраняется, повтор после ошибки
  не создаёт вторую правку.

### 7.3 Единое «Оглавление» (`TocScreen`)

- `/toc` показывает карточки книг (бейдж «Активная», название, объём/число
  глав, «Выбрать» для неактивной, действия «Переименовать»/«Удалить»),
  список глав активной книги и раскрываемые главы остальных книг; у каждой
  главы — открытие (активация книги/главы → `/`), «Переименовать» (поле с
  текущим названием), «Выше»/«Ниже» (первая/последняя недоступны), «Удалить»;
  кнопки «Добавить главу» у книги и «Новая книга» внизу.
- Создание книги/главы и переименование — формы в `BottomSheet`/инлайн с
  полем названия: введённое не теряется при `400`/сети, ошибки сервера
  показываются по-русски, кнопки блокируются на время запроса; валидация
  1…200 и однострочность главы — серверная (без дублирования в UI).
- Удаление книги/главы — `InlineConfirm` («Удалить?»/«Да»/«Отмена») с
  прежними правилами 008: одновременно одно подтверждение, блокировка на
  время запроса, `404` → «Не найдено.» с обновлением, `503`/сеть оставляют
  элемент с повтором, после `204` — удаление/инвалидация `structure`,
  `chapter`, `books`, `session` и `dictation-texts`, пустые состояния.
- Длинные названия и группы действий переносятся (`overflow-wrap`,
  `flex-wrap`) без горизонтальной прокрутки на 320–430 px; зоны ≥44×44 px.
- Старые `/books` и `/books/:bookId/chapters` редиректят на `/toc`;
  `BooksScreen`/`ChaptersScreen` заменяются (их сценарии и тесты переносятся в
  `TocScreen` и `TocScreen.test.tsx`).

### 7.4 «Черновики» и шторка «Просмотр черновика»

- `DraftsScreen`: счётчик, поле поиска (`SearchField`, запрос на сервер
  `GET /api/dictation/texts?q=…` с коротким debounce и отменой устаревших
  ответов; пустой/пробельный запрос возвращает весь список; введённый текст
  не теряется; ошибки поиска — русские с повтором; список не блокируется
  полной перезагрузкой). Карточки: статус (`StatusBadge` — «Не подтверждено»,
  «Черновик», «В очереди на форматирование», «Форматируется…», «Готово:
  выберите вариант», «Ошибка форматирования»), название (фолбэк «Без
  названия»), целевая глава/«Цель не выбрана», время, превью и действия
  «Записать»/«Открыть»; пустое состояние и пустое состояние поиска «Ничего не
  найдено» с подсказкой очистить поиск. Опрос статусов без перезагрузки
  сохраняется; статусы обновляют карточку и открытую шторку.
- `DraftSheet` (`BottomSheet`, открывается «Открыть» или «Записать»):
  - шапка: бейдж состояния и статус форматирования, целевая книга/глава,
    метаданные времени; редактируемое название (кнопка «Изменить название» →
    поле + «Сохранить»): `PATCH /api/dictation/texts/:textId` с `{ title }`;
    пустая строка/`null` очищают название (UI показывает «Без названия»),
    ошибка `400` (в т.ч. >200) показывается, введённый текст остаётся в поле;
    ошибка сети — повтор без потери текста;
  - выбор целевой книги и главы для любого черновика (в том числе при
    удалённой/отсутствующей цели): списки книг и глав из существующих API,
    явная выбранная глава передаётся в `confirm` как `chapterId`; выбор не
    пишется в запись до подтверждения;
  - переключатель «Исходный»/«Отформатированный» (`SegmentedTabs`,
    `hasFormatted`/`formatStatus`; недоступный вариант поясняется), полный
    текст с прокруткой (`.drafts__full-text`, без обрезки); при
    `failed`/`idle` — действие «Отформатировать»/«Повторить форматирование»
    (`POST .../format`, `202`, опрос обновит статус);
  - «Удалить» (`InlineConfirm`, `DELETE .../texts/:textId`, обновление кэшей),
    «Записать в главу» — единственное явное подтверждение записи
    (`POST .../confirm` с выбранными `variant` и `chapterId`, если цель
    выбрана): успех `appended` обновляет главу/структуру и убирает запись из
    списка, `draft_saved` (удалённая цель) оставляет черновик с русским
    сообщением, `409 format_not_ready`/`chapter_busy`/`503`/сеть показывают
    русскую ошибку и позволяют повторить; `Idempotency-Key` на действие.
- Карточка «Записать» вызывает то же подтверждение с целью карточки и
  вариантом `formatted` (если готов) иначе `raw`; при отсутствии/удалении цели
  открывает шторку с выбором главы; ошибки показываются на экране/в шторке.
- `DictationTextsApi`: `list({ q? })`, `rename(textId, title)`; ключи кэша
  списка учитывают `q` (`["dictation-texts", q]`), инвалидация — по префиксу
  `["dictation-texts"]`.

### 7.5 «Диктовка» (`DictationScreen`)

- Данные: активная глава/книга из сессии (название главы в шапке экрана или
  «Глава не выбрана»); вкладки `SegmentedTabs` «Голос»/«Текст» — видна только
  активная панель (`.dictation__panel[hidden] { display: none; }`), состояние
  обеих панелей сохраняется.
- «Голос»: карточка записи с волной (`Waveform`), таймером (`--font-display`,
  `tabular-nums`), кнопкой «Начать запись»/«Остановить и сохранить», подсказкой
  «До 10 минут · сначала попадёт в черновик», предупреждением о лимите и
  ошибками недоступного микрофона/записи по-русски. По стопу: загрузка аудио
  `POST /api/dictation/audio` → `POST .../texts/:id/draft` → `POST
  .../texts/:id/format` (ключи идемпотентности), затем переход на `/drafts` и
  инвалидация списка черновиков. Промежуточной расшифровки и четырёх действий
  на экране нет. Если ASR/сеть/сохранение не удались — запись/состояние
  сохраняются, показывается русская ошибка и «Повторить» (повтор с тем же
  ключом не создаёт дубль); если форматирование не поставилось — текст уже
  черновик, переход на `/drafts`, ошибка видна/повторяема в шторке.
- «Текст»: текстовое поле и отправка как сейчас (`POST /api/dictation/text`) в
  активную главу с прежними `pending`-состояниями, ошибками, повтором и
  отображением результата; после успешной записи в главу — прежнее поведение
  экрана (показ итога/переход), без превращения в черновик.
- Сохраняются проверки микрофона, `MediaRecorder`/фейковый рекордер, лимиты,
  блокировки во время записи/отправки, отсутствие `innerHTML`.

### 7.6 «Экспорт»

- Существующий контракт и сценарии (`ExportScreen`, `exportApi`, query
  `bookId`/`chapterId`, выбор области/главы, Markdown/DOCX, предпросмотр имени
  файла, «Отправить файл в чат», идемпотентность, загрузка/ошибка/успех)
  переносятся в новый визуальный язык и каркас: карточки-сегменты выбора,
  подписи `--font-body`, читаемые состояния, зоны ≥44 px, мобильная вёрстка
  320–430 px.

## 8. Тесты и гейты

- **Название/поиск:** `dictation-texts-service.test.ts` (нормализация 0…200,
  очистка, ошибка >200, идемпотентность, чужая/удалённая/подтверждённая →
  `null`, поиск по названию/тексту без регистра, пустой запрос, статусы не
  меняются), `migrations.test.ts`/`schema-isolation.test.ts` (`title`),
  `api-dictation-texts.test.ts` (список с `title`, `PATCH` 200/400/404/503,
  идемпотентность, `Allow` 405), `api-isolation-matrix.test.ts` (два автора),
  `api-idempotency.test.ts`, `http-hygiene.test.ts` (нет утечек в логах).
- **Переименование книги:** `books.test.ts`, `api-books.test.ts`,
  `api-isolation-matrix.test.ts`, `api-idempotency.test.ts`,
  `http-hygiene.test.ts` (валидация 1…200, `404` для чужих/невалидных,
  идемпотентность, `Allow`).
- **Область правки:** `edit-plan.test.ts` (все разрешённые и запрещённые
  операции/границы абзаца, неизменность свободного режима),
  `opencode-llm.test.ts`/`llm-adapter.test.ts` (промпт с ограничением абзаца,
  `paragraphIndex` в `PlanEditInput`, отказы без текста промпта/ответа/ключа),
  `api-edits.test.ts` (текст с `paragraphIndex`/без, голос с заголовком,
  `400 invalid_paragraph`, `422 scope_violation`, план не сохранён, глава не
  изменена, `409 edit_stale`/CAS и повтор, `Idempotency-Key` освобождён),
  `api-isolation-matrix.test.ts`, `api-idempotency.test.ts`,
  `http-hygiene.test.ts`.
- **Токены/темы/компоненты:** `tokens.test.ts` (обе палитры под `data-lamp`,
  контраст ключевых пар обеих мод, обязательные токены и новые, отсутствие
  внешних шрифтов/`@font-face` с URL, `.dictation__panel[hidden]`,
  `.chapter-view__text`, `.edit-preview__fragment-text`, `.drafts__full-text`,
  safe-area, 44×44 px, mobile-first, `@media (min-width: 380px)`,
  `prefers-reduced-motion`), `components.test.tsx`, `theme/*test*`,
  `telegram/context.test.tsx` (Telegram `colorScheme` не задаёт моду),
  `api/upload.test.ts` (заголовок `X-Edit-Paragraph-Index`).
- **Экраны:** `ChapterScreen.test.tsx`, `TocScreen.test.tsx` (заменяет
  сценарии `BooksScreen`/`ChaptersScreen`), `DraftsScreen.test.tsx` (поиск,
  название, шторка), `DictationScreen.test.tsx`/`DictationScreen.text.test.tsx`,
  `EditSheet`-тесты (заменяют/охватывают `EditScreen`/`EditPreviewScreen`),
  `ExportScreen.test.tsx`, `routes.test.tsx`, `App.test.tsx`,
  `components.test.tsx`; все прежние проверки поведения и русских текстов
  сохраняются без ослабления.
- **E2E и гейты:** in-process e2e (`web/src/test/e2e-*.test.tsx`,
  `app/test/e2e.test.ts`, `e2e-edit-wrapper.test.ts`) обновляются под новую
  структуру и покрывают: новую навигацию/меню/лампу, «Главу» с абзацами,
  шторку правки (свободная/абзац/ошибки/`409`/применение/назад), «Оглавление»
  (создание/переименование/удаление/перемещение/активация, переименование
  книги), «Черновики» (поиск, название, выбор цели, удалённая цель,
  подтверждение, удаление), поток «Диктовка → Черновики», экспорт, изоляцию
  двух авторов, отсутствие утечек `initData`/`ownerId`/рукописи/секретов;
  `ui-gates.test.tsx` обновляет список экранов и обязательных состояний под
  новые модули; `hygiene` сбрасывает `data-lamp`/`sessionStorage`.
- Каждая задача оставляет `SOFIA_TEST_BUILD=1 npm test`, `npm run lint` и
  `npm run build` в `app/` зелёными без сети, токенов и `.env`; SQL-тесты — на
  `pg-mem`; домен не импортирует HTTP/React/Telegram; `innerHTML`/
  `dangerouslySetInnerHTML` отсутствуют.

## 9. Разбиение на задачи и порядок

| Задача | Тип | Размер | Зависит | Содержание |
| --- | --- | --- | --- | --- |
| T-001 | app | M | — | миграция `006` + `title` в домене/репозитории/сервисе черновиков, `renameTitle`/`searchActive`, тесты `pg-mem` |
| T-002 | app | M | T-001 | HTTP `PATCH /api/dictation/texts/:textId`, `GET .../texts?q=`, DTO `title`, контракты, тесты API/изоляции/логов, фикстуры web |
| T-003 | app | S | — | `PATCH /api/books/:bookId` поверх `BookRepository`/`BookService`, контракт, тесты |
| T-004 | app | M | — | область правки в домене/промпте/порте/адаптерах + юнит-тесты (HTTP не меняется) |
| T-005 | app | M | T-004 | `paragraphIndex`/`X-Edit-Paragraph-Index` в сервисе/HTTP/веб-клиенте, ошибки `400`/`422`, тесты |
| T-006 | app | M | — | токены и стили Daylight/Evening Lamp, типографика, движение, `prefers-reduced-motion`, отвязка `data-theme` Telegram |
| T-007 | app | S | T-006 | `LampProvider`/`useLampMode`, `sessionStorage` с fallback в памяти, по умолчанию `evening`, тесты |
| T-008 | app | M | T-006 | переиспользуемые компоненты: `BottomSheet`, `SegmentedTabs`, `Badge`, `SearchField`, `Waveform`, `InlineConfirm`, `Icon`, рестайл `Button`/`Field`/`Card`/`States`/`Toast` |
| T-009 | app | M | T-007, T-008 | `AppLayout`, `TmaHeader`, `LampToggle`, `BindingDrawer`, «корешок», `session.info`, счётчик черновиков, BackButton; старые маршруты и экраны сохранены |
| T-010 | app | M | T-009 | основной экран «Глава»: активная глава, абзацы, действия, undo, состояния, тесты |
| T-011 | app | M | T-005, T-008, T-010 | шторка «Правка главы» (шаги, голос/текст, «ДО»/«ПОСЛЕ», «Назад»/«Применить», область абзаца, reload-маршруты) |
| T-012 | app | M | T-003, T-008, T-009 | единое «Оглавление»: все действия книг/глав, формы, инлайн-удаление, редиректы старых путей |
| T-013 | app | M | T-002, T-008, T-009 | «Черновики» + шторка «Просмотр черновика»: поиск, название, статусы, цель, варианты, удаление, подтверждение |
| T-014 | app | M | T-009, T-013 | «Диктовка» в новом стиле и поток «стоп → черновики → /drafts», вкладка «Текст» как раньше |
| T-015 | app | S | T-009 | экран «Экспорт» в новом стиле и каркасе, тесты |
| T-016 | app | S | T-010, T-011, T-012, T-013, T-014, T-015 | финальная полировка движения/доступности/мобильных контрактов и CSS-проверок |
| T-017 | app | M | T-016 | сквозные e2e, матрица изоляции, `ui-gates`, гигиена логов и регрессии |
| T-018 | app | M | T-017 | документация (`README`, `AGENTS`), ADR, индекс памяти и `docs-гейт`; ручной чек-лист не меняется |

Порядок в `specs/009-tma-prototype-redesign/tasks.md`: **Текущий инкремент** —
T-001…T-005 (аддитивные серверные возможности и контракты: название/поиск
черновиков, переименование книги, область правки абзаца; существующий UI и все
прежние сценарии продолжают работать без изменений, новые поля/маршруты пока
никем не вызываются). **Бэклог** — T-006…T-018 в порядке выполнения: сначала
визуальный слой и режим лампы, затем компоненты и каркас, затем экраны и
шторки (каждый шаг оставляет приложение работающим), затем полировка, e2e и
документация.

## 10. Риски и ограничения

- **Совместимость со старыми маршрутами и тестами.** Меняются названия
  экранов и модулей; все прежние сценарии должны быть перенесены, а не
  удалены. `ui-gates`, `routes.test.tsx`, e2e и `docs.test.ts` обновляются
  вместе с соответствующими задачами; промежуточные задачи не ломают сборку.
- **Сессия в шапке и на основном экране.** `GET /api/session` становится
  обязательным запросом оболочки; фейки и фикстуры всех экранных тестов
  получают ответ сессии (общий helper), ошибка сессии не должна ломать
  навигацию и показывает понятное состояние/фолбэк заголовка.
- **Переключение темы.** До T-007 приложение выглядит в Evening Lamp без
  переключателя; после — переключение немедленно меняет палитру и
  `theme-color`, не перерисовывая и не сбрасывая состояние экранов. В
  `hygiene`/`teardown` обязательно сбрасывать `data-lamp` и
  `sessionStorage`, иначе тесты влияют друг на друга.
- **Ручной ввод не теряется.** Ошибки сервера (`400`, `404`, `409`, `422`,
  `503`, сеть) показываются русским текстом; поля не очищаются, шторки не
  закрываются, введённые названия/инструкции/текст сохраняются; кнопки
  блокируются на время запроса, повтор не создаёт дублей.
- **Поиск на `pg-mem`.** `strpos`/`ESCAPE` недоступны, поэтому используется
  `lower(...) like` без экранирования `%`/`_`; поиск ограничен активными
  записями владельца, не меняет статусы и не раскрывает чужие данные. Тесты
  покрывают кириллицу в обоих регистрах, название и текст, черновики и
  неподтверждённые, пустой запрос и изоляцию.
- **Строгость области правки.** Валидация не должна принимать план, меняющий
  другие абзацы/структуру; свободный режим (без `paragraphIndex`) остаётся
  прежним; `Idempotency-Key`, CAS/`409`, изоляция и логи без текста/промптов/
  ключей сохраняются.
- **Безопасность и бандл.** Без новых зависимостей, внешних шрифтов, иконок
  и сетевых загрузок; без `innerHTML`/`dangerouslySetInnerHTML`; `initData`/
  `ownerId`/рукопись/названия не попадают в DOM, логи и секреты; токены и
  стили не тянут серверный код в бандл.

## 11. Ручная приёмка владельцем

UI и живой стенд (реальный Telegram, микрофон, телефон/туннель) принимает
только владелец (человек) вручную по `spec.md` и `app/README.md`: визуальный
стиль и обе моды лампы на всех экранах, меню-переплёт и «Оглавление», шторки
«Правка главы»/«Просмотр черновика», поток «Диктовка → Черновики», поиск и
переименование черновиков, правка выбранного абзаца и свободная правка,
экспорт, мобильная вёрстка 320–430 px и доступность. Отдельные задачи-приёмки с
evidence в `tasks.md` не создаются; критерии приёмки задач записываются
обычным списком без чекбоксов.
