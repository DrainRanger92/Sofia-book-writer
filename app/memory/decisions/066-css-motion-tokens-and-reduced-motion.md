# ADR-066: движение в TMA — токены движения и `prefers-reduced-motion` как CSS-контракт поверх готовых классов

- **Дата:** цикл 20 (T-010, спека 008-ui-fixes-and-polish, 18.12.2026)
- **Статус:** принято; развивает ADR-062 (дизайн-токены и `prefers-reduced-motion`
  как контракт), ADR-063 (базовые компоненты и CSS-контракт), ADR-064/ADR-065
  (вёрстка всех экранов TMA), опирается на ADR-047/ADR-058 (приёмка UI — у
  владельца, ручной чек-лист заморожен)
- **Связано:** `app/web/src/styles/tokens.css`,
  `app/web/src/styles/global.css`,
  `app/web/src/styles/components.css`,
  `app/web/src/styles/tokens.test.ts`,
  `app/web/src/components/Button.tsx`, `app/web/src/components/Header.tsx`,
  `app/web/src/components/Field.tsx`, `app/web/src/components/Toast.tsx`,
  `app/web/src/components/States.tsx`,
  `specs/008-ui-fixes-and-polish/plan.md` §7.5,
  `specs/008-ui-fixes-and-polish/tasks.md` (T-010)

## Контекст

После T-006…T-009 (ADR-062…ADR-065) все семь экранов TMA и стартовый экран
получили единый визуальный язык, но интерфейс оставался статичным: нет
появления экранов/карточек/списков, отклика на нажатие, плавных переходов
вкладок/полей/тостов и раскрытия `details`. Нужны лёгкие CSS-эффекты «оживления»
(≤250 ms, без новых зависимостей и JS-таймеров), которые не ломают компонентные
и e2e-тесты, не задерживают ввод и полностью отключаются или минимизируются при
`prefers-reduced-motion: reduce`, сохраняя понятный индикатор загрузки. Критерий
T-010 требует проверять наличие и содержание reduced-motion правила в
`tokens.test.ts`.

## Решение

1. **Движение — только CSS-токены и `@keyframes`.** В `tokens.css` добавлены
   `--motion-enter-y: 4px` и `--motion-press-scale: 0.98` рядом с
   `--transition-fast`/`--transition-base` (200 ms) и `--ease-standard`;
   длительности новых эффектов берут `var(--transition-base)` (≤250 ms), задержек
   `animation-delay` нет. В `components.css` — `@keyframes enter-up`
   (`opacity: 0` → `1` + `translateY(var(--motion-enter-y))` → `0`) и
   `@keyframes details-reveal`; появление применяется к `.screen`, карточкам,
   формам и спискам, `details[open]` раскрывается мягко; `:active`-масштаб
   получают `.button`, `.header__back`, вкладки и `.drafts__summary`; переходы
   состояний вкладок (`transform`), полей (`color`) и тостов добавлены к
   существующим правилам. Shimmer скелетона и спиннер кнопки сохранены.
2. **`prefers-reduced-motion: reduce` — два уровня, оба в контракте.** В
   `global.css` универсальное правило `animation/transition/transform: none
   !important` (для `*`, `*::before`, `*::after`) гасит любое движение; в
   `components.css` собственный `@media (prefers-reduced-motion: reduce)` снимает
   `enter-up`, `details-reveal`, shimmer и `:active`-масштаб, переводит полосы
   скелетона на статичный `--surface-muted` и оставляет подпись загрузки
   `.loading__label`, поэтому индикатор остаётся понятным. Разметка и
   компоненты не меняются.
3. **Контракт проверяется статически в `tokens.test.ts`.** Новый `describe`
   («переходы, микро-анимации и reduced-motion», 3 `it`, +138 строк) проверяет
   keyframes и длительность ≤250 ms, селекторы появления/`:active`/переходов/
   раскрытия `details`, отсутствие `animation-delay` и содержание блока
   reduced-motion в обоих файлах (включая shimmer и видимую подпись загрузки).
   `components.test.tsx`, `ui-gates.test.tsx`, `hygiene.test.ts` и e2e остаются
   зелёными: jsdom не применяет анимации, а тесты не зависят от таймеров и не
   скрывают контент; полный `SOFIA_TEST_BUILD=1 npm test` — 1 253 passed /
   14 skipped, `lint` и `build` зелёные с первого прогона.
4. **Границы задачи — `app/web/src/styles/*`.** Компоненты, экраны, сервер,
   логика запросов/кэшей, зависимости и защищённые пути не трогаются; новых
   файлов нет, `git diff` доступен ревьюеру; `tasks.md` менял только
   оркестратор (`aidevteam move`).

## Последствия

- Любой новый CSS-эффект в TMA добавляется через токены движения и
  `@keyframes` в `components.css` с проверкой в `tokens.test.ts`; JS-анимации,
  таймеры и внешние библиотеки в этот слой не вводятся.
- Универсальный `transform: none !important` в reduced-motion означает, что
  `transform` в TMA — только декоративный (анимации/спиннер/масштаб); использовать
  его для позиционирования (центрирование оверлеев через `translate(-50%, -50%)`)
  нельзя — при reduced-motion такие элементы потеряют раскладку. Альтернатива
  для новых центрируемых блоков — flex/grid или `inset` с фиксированными
  размерами.
- В reduced-motion блоке `components.css` часть правил дублирует универсальный
  `global.css` (`transition`/`transform: none`), а `.loading__label { opacity: 1 }`
  фактически no-op: это осознанная цена двойного контракта (статический тест
  проверяет именно блок `components.css`). При следующей правке стилей правило
  можно почистить, не ломая `tokens.test.ts`.
- Цена класса зафиксирована фактами `129`–`130`: dev 2,83M / 23 шага /
  4 файла / +252/−23 (продукт 114, тесты 138) + ревью 0,38M / 17 шагов / 28
  `bash` / 0 `read` = **3,21M без LEARN**, `APPROVE` + 2 неблокирующих; вилка
  2–4M dev + 0,35–0,5M ревью = цикл 3–3,5M; ревью CSS-диффа 4 файлов дешевле
  0,5M, потому что `git diff` + `sed`/`grep` в `bash` обходятся без `read` и
  гейтов (`lint` зелёный, `npm test` — `EACCES`).
- Спека 008 после T-010: визуальная волна завершена полностью (токены →
  компоненты → экраны → движение); открыты T-011 (сквозные e2e и регрессии) и
  T-012 (документация, ADR, индекс и docs-гейт), которые оцениваются отдельными
  классами, а не ярлыком `M`.
