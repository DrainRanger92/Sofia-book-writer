# ADR-062: дизайн-система TMA — токены, контраст и `prefers-reduced-motion` как контракт

- **Дата:** цикл 16 (T-006, спека 008-ui-fixes-and-polish, 18.12.2026)
- **Статус:** принято; развивает ADR-020 (веб-UI TMA) и ADR-030/ADR-031
  (детерминированные гейты), опирается на ADR-047 (приёмка UI — владельцем)
  и ADR-058 (ручной чек-лист владельца заморожен)
- **Связано:** `app/web/src/styles/tokens.css`,
  `app/web/src/styles/global.css`,
  `app/web/src/styles/tokens.test.ts`,
  `specs/008-ui-fixes-and-polish/plan.md` §7.1,
  `specs/008-ui-fixes-and-polish/tasks.md` (T-006)

## Контекст

TMA выглядел «сделанным в пейнте»: базовая палитра из веб-каркаса была
нейтральной, типографика и фокус почти не настраивались, а токены
использовались экранами и компонентами напрямую (`--bg`, `--surface`,
`--text`, `--accent`, `--radius`, `--space-*`, `--tap-min`). Перед волнами
визуального рефакторинга (T-007 компоненты, T-008–T-009 экраны, T-010
анимации) нужно было обновить фундамент, не сломав существующие CSS-контракты
и тесты. Направление из `plan.md` §7.1 — тёплый «литературный дневник»:
мягкий бумажный фон с градиентом, выразительные поверхности, глубокий
терракотовый акцент в светлой теме и тёплый янтарный в тёмной. Внешние
шрифты, картинки и зависимости не допускаются; доступность (контраст, фокус,
`prefers-reduced-motion`) должна быть закреплена тестом, а не только
критерием.

## Решение

1. **Единый источник цветов, типографики и движения — `tokens.css`.**
   Палитры `:root` (light) и `:root[data-theme="dark"]` обновлены под тёплое
   направление: `--bg` с `--bg-gradient`, `--surface`/`--surface-elevated`/
   `--surface-muted`, `--text`/`--muted`, `--border`/`--border-strong`,
   `--accent`/`--accent-text`/`--accent-soft`, `--danger`/`--danger-soft`,
   `--success`/`--success-soft`, шкала теней `--shadow-sm/md/lg` (а
   `--shadow` указывает на `--shadow-md`). Добавлены `--radius-lg`,
   `--radius-pill`, `--font-size-xs`, `--font-weight-regular/medium/semibold/
   bold`, `--line-height-tight`, `--focus-ring`/`--focus-ring-offset`/
   `--focus-ring-shadow`, `--transition-fast`/`--transition-base`,
   `--ease-standard`. Все обязательные токены (`--bg`, `--surface`,
   `--surface-muted`, `--text`, `--muted`, `--border`, `--accent`,
   `--accent-text`, `--danger`, `--success`, `--shadow`, `--radius`,
   `--radius-sm`, `--space-1…6`, `--font-family`, `--font-size-sm/md/lg/xl`,
   `--line-height`, `--tap-min: 44px`, `--content-min/max`, `--safe-*`,
   `color-scheme`) сохранены; внешние шрифты и ресурсы не подключены.
2. **`global.css` задаёт базу и движение через токены.** Базовая типографика
   `h1…h3`/`small`, фон-градиент, ссылки с переходом, `::placeholder` и
   `::selection`, `:focus-visible` из `--focus-ring` (плюс
   `--focus-ring-offset` и `--focus-ring-shadow`), `hr` на `--border-strong`
   и глобальный блок `@media (prefers-reduced-motion: reduce)`, который
   отключает анимации, переходы и `scroll-behavior`. Цвета/длительности в
   новых правилах берутся из токенов; анимации — CSS-only, без JS-таймеров.
3. **`tokens.test.ts` — контракт дизайн-системы.** Существующие проверки
   (палитра light/dark, safe-area, 44×44 px, mobile-first, `@media (min-width:
   380px)`, контракты длинных текстов `chapter-view__text`,
   `edit-preview__fragment-text`, `drafts__full-text`) не ослаблены. Добавлены:
   разбор переменных `:root` и `:root[data-theme="dark"]`, расчёт
   WCAG-контраста (текст/фон и текст/поверхность ≥ 4,5:1;
   `--accent-text` на `--accent` и `--danger` на поверхности ≥ 3:1),
   проверка использования токенов и отсутствия магических hex-цветов/
   длительностей/внешних ресурсов в `global.css`, проверка наличия
   `prefers-reduced-motion`. Реальный рендер и визуальная приёмка остаются за
   владельцем вручную (ADR-047/ADR-058).

## Последствия

- T-007 (компоненты) и T-008–T-009 (экраны) обязаны применять новые токены
  (`--surface-elevated`, `--shadow-sm/lg`, `--radius-lg`/`--radius-pill`,
  `--danger-soft`/`--success-soft`, `--font-weight-*`,
  `--transition-*`) и не вводить собственные hex-цвета/длительности; часть
  токенов остаётся неиспользованной до этих задач — это ожидаемо, не дефект.
- Любое визуальное изменение проходит `tokens.test.ts`: контраст обеих тем,
  сохранность обязательных токенов и CSS-контрактов длинных текстов,
  `prefers-reduced-motion`. Тест статический (парсит CSS), поэтому
  `1px` в `hr` прошёл критерий «без магических значений» — при следующей
  правке CSS либо расширить проверку на длины/отступы, либо вынести значение
  в токен/явное исключение.
- `global.css` и `tokens.css` пишутся целиком (`write`) для объёмов до ~300
  строк: 3 `write` вместо десятков `edit` уложились в 15 шагов и 1,21M
  (факт `121`).
- Внешние шрифты/иконки/зависимости в TMA не добавляются; эффекты — только
  CSS/React, без JS-таймеров, с отключением в `prefers-reduced-motion`.
