# ADR-063: базовые компоненты TMA — доступные состояния, скелетон и CSS-контракт без изменения экранов

- **Дата:** цикл 17 (T-007, спека 008-ui-fixes-and-polish, 18.12.2026)
- **Статус:** принято; развивает ADR-020 (веб-UI TMA) и ADR-062 (дизайн-система
  токенов), опирается на ADR-047/ADR-058 (приёмка UI и чек-лист — владельца)
- **Связано:** `app/web/src/components/Button.tsx`, `Field.tsx`,
  `States.tsx`, `Toast.tsx`, `app/web/src/styles/components.css`,
  `app/web/src/components/components.test.tsx`,
  `specs/008-ui-fixes-and-polish/plan.md` §7.1–§7.2,
  `specs/008-ui-fixes-and-polish/tasks.md` (T-007)

## Контекст

После T-006 (ADR-062) дизайн-токены и база обновлены, но базовые компоненты
оставались в старом виде: `Loading` показывал точку, `Toast` не имел кнопки
закрытия и вариантов, `Field` не помечал ошибку классом, `Button` не имел
состояния загрузки в разметке, а `components.css` не использовал новые
`--shadow-*`, `--radius-*`, `--transition-*`, `--focus-ring*`. Волны
рефакторинга идут снизу вверх: T-007 (базовые компоненты и их стили) →
T-008–T-009 (экраны) → T-010 (переходы и анимации). Ключевое ограничение —
поведение и доступность существующих компонентов и экранов не меняются:
`ui-gates.test.tsx` и компонентные тесты экранов должны проходить без правок.

## Решение

1. **Разметка компонентов — минимальные аддитивные классы и
   декоративные элементы.** `Button` получает `button--loading` и
   декоративный `button__spinner` (`aria-hidden="true"`) при сохранённых
   `variant`, `fullWidth`, `loading` (`disabled` + `aria-busy`). `Field` —
   класс `field--invalid` при сохранённых `label`/`hint`/`error` и
   `aria-describedby`/`aria-invalid`. `Loading` получает декоративные полосы
   скелетона (`aria-hidden="true"`), сохраняя текстовую подпись, `role="status"`
   и `aria-live="polite"`; `EmptyState` — `state--empty`; `ErrorState`
   сохраняет `role="alert"`, кнопку «Повторить» и русские тексты. `Toast` —
   `toast--info`/`toast--error`, `toast__message` и кнопку закрытия
   `toast__close` с зоной ≥44×44 px и подписью «Закрыть уведомление»; роли
   `alert`/`status` сохранены. `Header`, `Card`, `Screen` разметку не меняют.
2. **`components.css` — стили компонентов в терминах токенов.** Обновлены
   `.button` (варианты, hover/active/disabled/loading, видимый фокус,
   переходы, `min-height: var(--tap-min)`), `.field__control`, `.header__back`,
   `.header__title/subtitle` (перенос длинного текста), `.card`, вкладки
   `.dictation__tabs`/`.edit__tabs`, `.state`, `.loading` (shimmer-скелетон),
   `.toast` (плавное появление, close ≥44×44). Сохраняются mobile-first
   320–430 px, safe-area, `@media (min-width: 380px)` и
   `prefers-reduced-motion`; внешних ресурсов нет.
3. **`components.test.tsx` — контракт компонентов и CSS.** Существующие
   проверки не ослаблены; добавлены состояния loading/error/empty/toast
   (info/error/без сообщения), `Field` с ошибкой и без, длинный заголовок
   `Header`, варианты `Button` и CSS-контракты новых стилей (16 тестов в
   файле, +238 строк). Границы задачи — `components/*.tsx`,
   `components.css` и тесты компонентов; `tokens.test.ts` и
   `ui-gates.test.tsx` не меняются.

## Последствия

- Экраны T-008–T-009 получают готовый набор компонентов и классов; правки
  стилей экранов идут в `components.css`/`screens/*.css` и обязаны сохранять
  `components.test.tsx` и `tokens.test.ts` зелёными, не ослабляя проверки.
- Контракт компонентов статический (jsdom + чтение CSS): он ловит классы,
  роли, подписи и строки стилей, но не реальный рендер; визуальную приёмку
  делает владелец вручную (ADR-047/ADR-058).
- Часть токенов (`--shadow-*`, `--surface-elevated` и др.) уже используется
  компонентами; оставшиеся неиспользованными до T-008–T-010 — не дефект.
- Точечные правки компонентов (11 `edit`) + один `write` теста целиком дали
  6 файлов, +536/−89 и 2,33M dev / 21 шаг, ревью — 0,48M / 12 шагов и
  `APPROVE` без замечаний (факты `123`–`124`); бюджет класса «базовые
  компоненты + CSS» — 1,8–2,5M dev + 0,4–0,7M ревью.
- Ревьюер в read-only не запускает тесты (`EACCES`), поэтому зелёный полный
  `npm test` держится на прогоне разработчика (`1 229 passed / 14 skipped`).
