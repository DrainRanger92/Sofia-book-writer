# ADR-084: визуальная система «Yasnaya Polyana & Lamp», режимы лампы и новая структура TMA

- **Дата:** циклы 24–36 (T-006…T-018, спека 009-tma-prototype-redesign;
  18–19.12.2026)
- **Статус:** принято; обобщает ADR-070…ADR-081, уточняет ADR-062…ADR-066
  (визуальный слой спеки 008), опирается на ADR-073/074/076/077/078/080/081
  (оболочка, маршруты, шторки, e2e)
- **Связано:** `app/web/src/styles/tokens.css`,
  `app/web/src/styles/global.css`, `app/web/src/styles/components.css`,
  `app/web/src/theme/lamp.ts`, `app/web/src/theme/context.tsx`,
  `app/web/src/components/*`, `app/web/src/paths.ts`,
  `app/web/src/routes.tsx`, `app/web/src/screens/*`,
  `app/web/src/test/ui-gates.test.tsx`, `app/web/src/styles/tokens.test.ts`

## Контекст

Прототип `2026-12-18-stitch-ui-prototype` («Yasnaya Polyana & Lamp») задал
другую визуальную систему и структуру: основной экран — «Глава», единое
«Оглавление» вместо «Книг» и «Глав», меню-переплёт с подсказкой-«корешком»,
нижние шторки «Правка главы» и «Просмотр черновика», отдельные «Диктовка» и
«Экспорт», летние/вечерние палитры Daylight и Evening Lamp с ручным
переключателем «Лампа». Прежняя волна спеки 008 строила темы light/dark от
Telegram `colorScheme`/`themeParams`, писала `data-theme` и показывала
результат расшифровки с четырьмя действиями прямо на экране «Диктовка».
Заявка `D-001` разрешила перенести структуру и стиль, расширив сервер только
там, где на макете есть новая функция (название/поиск черновиков, правка
абзаца, переименование книги — ADR-082/ADR-083), при сохранении всех
возможностей и гарантий спек 001–008.

## Решение

1. **Режимы — атрибут `data-lamp` на `<html>`, а не Telegram-тема.**
   `styles/tokens.css` задаёт `:root`/`:root[data-lamp="evening"]` — Evening
   Lamp (`#1E1915` фон, `#25201B`/`#362E26` неактивные поверхности,
   `#30281E`/`#3E3326` освещённая бумага, `#FBF4EA`/`#C8B9A6` чернила,
   `--lamp-glow`, `--lamp-border`, акценты `#F2D27A`/`#EED078`, статусы,
   `color-scheme: dark`) и `:root[data-lamp="daylight"]` — Daylight
   (`#F7F3EB`, `#FFFDF9`, `#EFE9DD`, `#221E1A`, `#6B6258`, `#DFD6C7`,
   `#8C3B2B`, `#4A6150`, `#B8863B`, статусы, `color-scheme: light`).
   Селекторы `[data-theme]` удалены; `TelegramProvider` больше не пишет
   `data-theme` и не применяет `colorScheme`/`themeParams` к документу (поле
   `colorScheme` адаптера сохранено для совместимости). Типографика —
   Lora (`--font-display`) и Manrope (`--font-body`) системными стеками, без
   `@font-face`/`@import` и внешних иконок (инлайновые SVG в `Icon`).
   Сохранены обязательные токены (`--bg`, `--surface`, `--text`, `--accent`,
   `--tap-min: 44px`, safe-area и др.) и добавлены токены дизайн-системы
   (`--radius-lg`/`--radius-xl`/`--radius-pill`, `--space-xl`,
   `--surface-elevated`/`--paper-lit`, `--motion-state: 150ms`,
   `--motion-surface: 220ms`, `--motion-page-out: 220ms`,
   `--motion-page-in: 280ms`, `--motion-book-rise: 320ms`,
   `--motion-wave: 720ms`).
2. **Лампа — ручной локальный для сессии режим.** `web/src/theme/lamp.ts`
   экспортирует `LampMode = "evening" | "daylight"`,
   `DEFAULT_LAMP_MODE = "evening"`, `LAMP_STORAGE_KEY = "sofia.lamp.mode"`,
   `LAMP_ATTRIBUTE = "data-lamp"`, безопасные `readStoredLampMode`/
   `writeStoredLampMode` (любые исключения `sessionStorage` перехвачены),
   `resolveLampMode` и `applyLampMode` (`data-lamp` на `<html>` и
   `meta[name="theme-color"]` `#1E1915`/`#F7F3EB`); модуль не ходит в сеть.
   `LampProvider`/`useLampMode` в `App` хранят режим в состоянии, пишут в
   `sessionStorage` только при явном переключении, а при недоступном
   хранилище продолжают работать в памяти с тем же поведением (сброс при
   новом монтировании). Новый старт TMA — `evening`; выбор не сохраняется на
   бэкенде и не зависит от Telegram `colorScheme`. `LampToggle` в шапке
   показывает подпись «Лампа», `aria-pressed` и `aria-label="Переключить
   свет лампы"`, зона ≥44×44 px.
3. **Переиспользуемые компоненты и CSS-контракты.**
   `web/src/components/` содержит `Icon`, `BottomSheet` (портал,
   `role="dialog"`, `aria-modal`, `aria-labelledby`, backdrop/«Закрыть»/
   Escape, блокировка прокрутки, фокус-ловушка и возврат фокуса, ~220 ms),
   `Tabs`/`SegmentedTabs` (`role="tablist"/"tab"/"tabpanel"`, неактивные
   панели остаются в DOM с `hidden`, CSS `.tabs__panel[hidden],
   .edit__panel[hidden], .dictation__panel[hidden] { display: none; }`),
   `Badge`/`StatusBadge`, `SearchField`, `Waveform` (`aria-hidden`,
   `wavePulse`, статична при reduced motion), `InlineConfirm`
   («Удалить?»/«Да»/«Отмена»), `TmaHeader`, `LampToggle`, `BindingDrawer`,
   `AppLayout`, `EditSheet`; `Button`/`Field`/`Card`/`States`/`Toast`/`Header`/
   `Screen` переведены на токены. `components.css` задаёт контракты
   `.sheet*`, `.binding-drawer*`, `.app-layout__spine`, `.tma-header`,
   `.lamp-toggle`, `.tabs__panel`, `.edit-sheet__scope` и статусы; движение —
   CSS-only (`enter-up`, `details-reveal`, `loading-shimmer`, `toast-in`,
   `button-spin`, `sheet-in`, `backdrop-in`, `drawer-in`, `pageTurnOut`,
   `pageTurnIn`, `bookRise`, `wavePulse`), длительности из `--motion-*`;
   `@media (prefers-reduced-motion: reduce)` в `global.css` и
   `components.css` отключает/минимизирует анимации, переходы и
   трансформации, оставляя статичный индикатор и подпись загрузки. Контракт
   проверяет `web/src/styles/tokens.test.ts` (обе палитры, контраст WCAG,
   отсутствие внешних шрифтов, победитель каскада, reduced-motion,
   `.chapter-view__text`, `.edit-preview__fragment-text`,
   `.drafts__full-text`).
4. **Новая структура навигации и маршруты.** `AppLayout` оборачивает все
   экраны TMA (кроме «Откройте из бота»): `TmaHeader` (меню, название
   активной книги из `GET /api/session` с фолбэком «София», `LampToggle`),
   кнопка-«корешок» (`aria-label="Раскрыть переплёт"`) и `BindingDrawer`
   (`role="dialog"`, `aria-modal`, `aria-label="Навигация по блокноту"`) с
   разделами «Глава» (активная глава), «Черновики» (счётчик из
   `GET /api/dictation/texts`), «Оглавление», «Экспорт»; меню закрывается
   выбором раздела, backdrop, кнопкой и Escape, удерживает и возвращает
   фокус, скрывает фон от скринридеров, а Telegram BackButton сначала
   закрывает меню. Маршруты (`web/src/paths.ts`, `routes.tsx`): `/` —
   основной экран «Глава» для активной главы; `/toc` — единое «Оглавление»
   (`TocScreen`); `/chapters/:chapterId` — глава по явному id;
   `/chapters/:chapterId/edit?paragraph=N` и `/edits/:editId` — `ChapterScreen`
   с нижней шторкой «Правка главы» (`EditSheet`); `/dictation` —
   «Диктовка»; `/drafts` — «Черновики» + `DraftSheet`; `/export` — «Экспорт».
   Старые пути `/books`, `/books/:bookId/chapters`, `/chapters/:chapterId/dictate`
   редиректят на `/toc` и `/dictation`, `/books/:bookId` и `/chapters` — на
   `/toc`, неизвестный путь и невалидный id — на ближайший родительский
   экран/`/toc`. `BooksScreen.tsx`/`ChaptersScreen.tsx` оставлены тонкими
   реэкспортами `TocScreen` для совместимости ссылок и тестов; `EditScreen`/
   `EditPreviewScreen` заменены шторкой и не маршрутизируются.
5. **Поток «Диктовка → Черновики».** `/dictation` берёт активную главу из
   сессии (голос доступен и без неё — цель `null`), показывает вкладки
   «Голос»/«Текст» (`SegmentedTabs`, видна только активная панель), волну,
   таймер `--font-display`/`tabular-nums`, лимит 10 минут и подсказку «До 10
   минут · сначала попадёт в черновик». «Остановить и сохранить» выполняет
   `POST /api/dictation/audio` → `POST /api/dictation/texts/:textId/draft` →
   `POST /api/dictation/texts/:textId/format` (ключи идемпотентности на
   попытку) и переводит на `/drafts` с инвалидацией кэшей; промежуточной
   расшифровки и четырёх действий на экране нет. Ошибка ASR/загрузки/черновика
   сохраняет запись и даёт «Повторить» с тем же ключом; сбой постановки
   форматирования не теряет черновик — переход на `/drafts` и повтор в
   шторке. Вкладка «Текст» по-прежнему пишет `POST /api/dictation/text` в
   активную главу (или `pending_dictations` с TTL 60 минут) без превращения
   в черновик. Серверные гарантии спеки 007 (бессрочные `dictation_texts`,
   ASR+фоновая `FormattingQueue`, явное подтверждение через CAS, `draft_saved`
   при удалённой цели, `409 format_not_ready`/`chapter_busy`, `Idempotency-Key`,
   изоляция, бот игнорирует голосовые) сохранены; прежние тексты статусов и
   действия перенесены в карточку/шторку «Черновиков».
6. **«Оглавление», «Черновики», «Экспорт» и правка абзаца.** `/toc` объединяет
   книги и главы: карточки книг с бейджем «Активная», выбор активной,
   переименование (`PATCH /api/books/:bookId`), удаление с
   `InlineConfirm`; у глав — открытие с активацией книги → главы и переходом
   на `/`, переименование, «Выше»/«Ниже», удаление, «Добавить главу», «Новая
   книга» (формы в `BottomSheet`, серверная валидация 1…200, без дублирования
   в UI, кэши `books`/`structure`/`session`/`chapter`/`dictation-texts`).
   `/drafts` показывает счётчик, серверный поиск `SearchField` (`q` с
   debounce 250 мс), карточки с названием/«Без названия», статусом, целью,
   временем, превью и действиями; `DraftSheet` (`screens/`) даёт
   переименование (`PATCH`), выбор книги/главы для любого черновика (включая
   удалённую цель; явный `chapterId` в `confirm`), переключатель «Исходный»/
   «Отформатированный», полный текст `.drafts__full-text`, «Отформатировать»/
   «Повторить форматирование», «Удалить» с инлайн-подтверждением и «Записать
   в главу» как единственное явное подтверждение (`appended`/`draft_saved`).
   `/export` сохраняет контракт ADR-028 в новом стиле (карточки-сегменты на
   нативных radio, явный формат без умолчания, предпросмотр имени,
   `Idempotency-Key` на цель/формат, квитанция). На «Главе» абзацы доступны
   с клавиатуры и открывают `/chapters/:chapterId/edit?paragraph=N` с
   `paragraphIndex` (ADR-083), «Правка главы» из шапки остаётся свободной,
   undo сохраняет прежнюю семантику и активацию книги → главы.
7. **Гейты и документация.** `web/src/test/ui-gates.test.tsx` проверяет семь
   экранов/шторок («Глава», «Оглавление», «Черновики», «Просмотр черновика»,
   «Диктовка», «Правка главы» с предпросмотром, «Экспорт») и отсутствие
   `initData` в DOM/консоли по маршрутам, меню и шторкам; e2e-сюиты
   `e2e-navigation`, `e2e-toc`, `e2e-drafts-ui`, `e2e-edits`,
   `e2e-deletion`, `e2e-main` и матрица изоляции покрывают новую структуру,
   лампу, поиск/название, область правки, поток диктовки и редиректы.
   `README.md` и `AGENTS.md` описывают новую структуру, лампу, компоненты,
   CSS-контракты и маршруты `PATCH`; `test/docs.test.ts` проверяет
   идентификаторы и контекст, не ослабляя прежние проверки; ручной чек-лист
   владельца US-1…US-7 с чекбоксами остаётся замороженным (ADR-058), новые
   переменные окружения не вводятся.

## Последствия

- Пользователь получает визуальную систему прототипа и структуру TMA без
  потери функций спек 001–008; визуальную приёмку и живой стенд выполняет
  только владелец вручную (ADR-047), отдельные задачи-приёмки с evidence не
  создаются.
- Режим лампы локален для сессии: переживает перезагрузку страницы в той же
  вкладке, сбрасывается при новом открытии TMA и при недоступном
  `sessionStorage` живёт в памяти; на бэкенд и Telegram-тему он не завязан.
- Долги, зафиксированные ревью волны 009: `BindingDrawer`/`EditSheet`-
  фокус-ловушки и фильтр скрытых предков требуют аккуратности при новых
  вложенных панелях; предпросмотр имени файла в «Экспорте» пока не совпадает
  с серверным `<slug>-<YYYY-MM-DD>.<ext>` (задача T-020); часть тестов
  (`TocScreen.test.tsx`, `DraftSheet.test.tsx`, `EditSheet.test.tsx`) крупная
  и подлежит дроблению; `AGENTS.md` остаётся больше бюджета инструкций
  (факт `052`).
