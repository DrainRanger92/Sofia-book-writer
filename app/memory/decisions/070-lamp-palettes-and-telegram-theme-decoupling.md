# ADR-070: палитры «Yasnaya Polyana & Lamp» под `data-lamp` и отвязка темы от Telegram

- **Дата:** цикл 24 (T-006, спека 009-tma-prototype-redesign, 18.12.2026)
- **Статус:** принято; уточняет ADR-062 (дизайн-токены light/dark) и
  ADR-066 (движение и `prefers-reduced-motion`), опирается на ADR-069
  (серверные возможности прототипа 009)
- **Связано:** `app/web/src/styles/tokens.css`, `app/web/src/styles/global.css`,
  `app/web/src/styles/tokens.test.ts`, `app/web/src/telegram/context.tsx`,
  `app/web/src/telegram/context.test.tsx`, `app/web/src/test/hygiene.ts`,
  `specs/009-tma-prototype-redesign/tasks.md` (T-006; впереди T-007…T-018),
  факты `121`–`124`, `129`–`130`, `138`–`139`

## Контекст

Прототип `2026-12-18-stitch-ui-prototype` («Yasnaya Polyana & Lamp») задаёт
собственную визуальную систему: две палитры (Evening Lamp по умолчанию и
Daylight), литературную типографику Lora/Manrope, лёгкие тени, радиусы и
токены движения. Прежняя визуальная волна спеки 008 (ADR-062…ADR-066) строила
темы light/dark от Telegram `colorScheme`/`themeParams` и писала `data-theme`
на `<html>`. В цикле 24 выполнена T-006 — слой токенов и стилей прототипа:
`tokens.css`, `global.css`, отвязка `TelegramProvider` от темы и обновление
`tokens.test.ts`/`context.test.tsx`/`hygiene.ts` (6 файлов `app/web/`,
+676/−168). Тест вырос на +441 строку (1 359 строк) и стал основным
контрактом визуального слоя; разработка стоила 4,10M / 30 шагов, ревью —
1,65M / 22 шага (`APPROVE` без замечаний, 0 успешных прогонов тестов в
read-only, `npm run lint` зелёный). UI-волна T-007…T-018 ещё впереди;
экраны и компоненты в T-006 не менялись.

## Решение

1. **Две палитры живут в `tokens.css` под атрибутом `data-lamp`, а не под
   `data-theme`.** `:root` и `:root[data-lamp="evening"]` задают Evening Lamp
   (`--bg: #1E1915`, поверхности `#25201B`/`#362E26`, освещённая бумага
   `#30281E`/`#3E3326`, чернила `#FBF4EA`/`#C8B9A6`, акценты
   `#F2D27A`/`#EED078`, `--lamp-glow`, `--lamp-border`, статусы
   `#6EC48C`/`#F28B82`/`#E7B75F`, `color-scheme: dark`);
   `:root[data-lamp="daylight"]` — Daylight (`#F7F3EB`, `#FFFDF9`,
   `#EFE9DD`, `#221E1A`, `#6B6258`, `#DFD6C7`, `#8C3B2B`, `#F4E4DE`,
   `#4A6150`, `#B8863B`, статусы, `color-scheme: light`). Селекторы
   `[data-theme]` удалены. Обязательные токены (`--bg`, `--surface`,
   `--text`, `--muted`, `--border`, `--accent`, `--accent-text`, `--danger`,
   `--success`, `--shadow`, `--radius*`, `--space-1…6`, `--font-family`,
   `--font-size-*`, `--line-height`, `--tap-min: 44px`, `--content-min/max`,
   `--safe-*`) сохранены; добавлены токены дизайн-системы (`--font-display`
   Lora и `--font-body` Manrope системными стеками без `@font-face`/`@import`
   и внешних URL, шкала размеров/весов/межстрочных, `--radius`,
   `--radius-lg`, `--radius-xl`, `--radius-pill`, `--space-xl`,
   `--surface-elevated`/`--paper-lit`, `--text-dim`, `--lamp-glow`,
   `--lamp-border`, `--shadow-sm/md/lg`, `--motion-state: 150ms`,
   `--motion-surface: 220ms`, `--motion-page-out: 220ms`,
   `--motion-page-in: 280ms`, `--motion-book-rise: 320ms`,
   `--motion-wave: 720ms`, `--ease-state`, `--ease-surface`, алиасы
   `--transition-fast/base`, `--ease-standard`).
2. **Источник режима — атрибут `data-lamp` на `<html>` и будущий локальный
   провайдер, а не Telegram.** `TelegramProvider` больше не пишет
   `data-theme` и не применяет `colorScheme`/`themeParams`/`meta[name=
   "theme-color"]` к документу; поле `colorScheme` адаптера сохранено только
   для совместимости. По умолчанию палитра Evening Lamp; `meta[name=
   "theme-color"]` по умолчанию `#1E1915`, `hygiene` сбрасывает `data-lamp`,
   `data-theme` и `theme-color`. Ручной режим (`LampProvider`, `sessionStorage`
   с fallback в памяти, явное переключение, без бэкенда) реализуется в T-007 и
   не меняет эту схему; выбор пользователя не отправляется на сервер.
3. **Движение — CSS-токены и глобальный `prefers-reduced-motion`.** В
   `global.css` — бумажный фон из `--bg`/`--bg-gradient`, заголовки
   `--font-display`, текст `--font-body`, видимый `:focus-visible` из
   `--focus-ring` с отступом, `::selection`; глобальный блок
   `@media (prefers-reduced-motion: reduce)` отключает/минимизирует
   `animation`, `transition` и `transform` (включая волну, подъём карточки,
   page-turn и shimmer) при сохраняющемся текстовом индикаторе загрузки.
   Новых зависимостей, JS-таймеров, внешних шрифтов и иконок нет.
4. **Контракт визуального слоя — `tokens.test.ts`.** Тест проверяет обе
   палитры под `data-lamp`, контраст ключевых пар обеих мод (текст/фон и
   текст/поверхность ≥ 4.5:1, `--accent-text` на `--accent` и `--danger` на
   поверхности ≥ 3:1, приглушённый текст ≥ 4.5:1), отсутствие внешних
   шрифтов, наличие `prefers-reduced-motion`; сохранены проверки safe-area,
   44×44 px, mobile-first, `@media (min-width: 380px)`, `.chapter-view__text`,
   `.edit-preview__fragment-text`, `.drafts__full-text`,
   `.dictation__panel[hidden]`. `context.test.tsx` подтверждает, что Telegram
   `colorScheme`/`themeParams` не управляют режимом и `theme-color`, а
   `adapter.test.ts` проходит без изменений (поле `colorScheme` сохранено).

## Последствия

- Визуальная волна спеки 009 (T-007…T-018) получает готовый фундамент:
  компоненты и экраны оформляются в терминах токенов и `data-lamp`, не
  привязываются к Telegram-теме и не дублируют палитры; следующая задача
  T-007 добавляет `LampProvider`/`sessionStorage` и переключатель, T-008 —
  библиотеку компонентов и шторок, T-018 — документацию и итоговый ADR.
- Палитра по умолчанию — Evening Lamp; Daylight включается только явным
  `data-lamp="daylight"`. `color-scheme` задаётся токенами, а не системным
  `prefers-color-scheme`; внешние шрифты/иконки запрещены, Lora/Manrope идут
  системными фолбэками.
- Ревью CSS/контрактного диффа без `src/` дороже прежнего класса: 6 файлов и
  тест 1 359 строк — 1,65M / 22 шага, `APPROVE` без замечаний в read-only
  (успешных прогонов тестов не было, `lint` зелёный); разработка — 4,10M / 30
  шагов, 2 полных `npm test` (1 346 passed / 14 skipped). Бюджет класса
  «токены/две палитры прототипа» — 3,5–4,5M dev + 1,3–1,8M ревью = цикл
  5–6,5M (факты `138`–`139`).
- Ручной чек-лист владельца, сервер, обработчики и защищённые пути не
  менялись; тесты экранов/компонентов и прежние проверки не ослаблены.
