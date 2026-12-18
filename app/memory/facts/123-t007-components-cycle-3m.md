# Цикл 17 T-007 (008: базовые компоненты TMA и стили): 2,81M до LEARN — dev 2,33M / 21 шаг, ревью 0,48M / 12 шагов, APPROVE без замечаний

**Замер.** 18.12.2026 08:29:47–08:39:40 +0700 (01:29–01:40 UTC), база
`ab3832a`, две сессии в
`~/.dsh/sessions/--home-friend-sofia-book-writer--/` (в `.aidevteam/dsh-home`
сессий нет): методика — скил `cycle-cost-audit`, токены — `totalTokens`
(`input + output + cacheRead`), ретро-сессия в сумму не входит. ANALYZE/PLAN
не запускались (T-007 поднята из бэклога в текущий инкремент), фикс-раунда не
было: `APPROVE` с первого раунда и **0 замечаний**.

| Этап | Сессия | Задача/размер | Токены | Шаги | Инструм. | Минуты | Токенов/шаг |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| EXECUTE T-007 (компоненты, `components.css`, тесты) | `be1053b1…` | `M` | 2,33M | 21 | 47 | 8,0 | 111k |
| REVIEW (`APPROVE`, 0 замечаний) | `7b5d516f…` | T-007 | 0,48M | 12 | 20 | 1,9 | 40k |
| **Итого до LEARN** | — | 1 задача | **2,81M** | **33** | **67** | **9,9** | **85k** |

Подготовка — 0, разработка — **2,33M (82,9%)**, ревью — **0,48M (17,1%)**.

**Разработка — 2,33M / 21 шаг / 47 инструментов / 111k на шаг / 8,0 мин.**
Инструменты: 21 `read`, 3 `glob`, 5 `grep`, **11 `edit` + 1 `write`**, 6
`bash`, 0 python-правок. Правки по файлам: `Button.tsx` 1, `Field.tsx` 1,
`States.tsx` 2, `Toast.tsx` 1, `components.css` 3, `components.test.tsx`
1 `write` + 3 `edit`. Дифф — **6 отслеживаемых файлов `app/`** (новых нет) /
**+536/−89**: продуктовый код 298 вставок (56%: 4 tsx +15/−8 и
`components.css` +283/−77), тесты `components.test.tsx` +238/−4 (44%).
`Header.tsx`, `Card.tsx`, `Screen.tsx`, `global.css` не менялись. В начале
сессии разработчик прочитал `app/AGENTS.md` (урезан бюджетом 65536 Б),
`app/memory/MEMORY.md`, корневой `AGENTS.md` и скилы `tma-screen` и
`code-gates`; 21 `read` — цена знакомства с 7 файлами компонентов, CSS,
`tokens.css`, `global.css`, `tokens.test.ts`, `ui-gates.test.tsx`,
`tasks.md` и `plan.md`.

**Гейты.** 4 команды (6 гейтов), падений VERIFY 0: три целевых
`vitest --project web` — первый красный (suite `components.test.tsx` не
загрузился, 0 тестов), второй 1 failed | 31 passed (32), третий **36 passed**
(3 файла: `components.test.tsx` 16, `ui-gates.test.tsx` 4, `tokens.test.ts`
16); затем одной командой `npm run lint && SOFIA_TEST_BUILD=1 npm test &&
npm run build` — `lint`/`build` зелёные, 96 файлов passed | 5 skipped,
**1 229 passed / 14 skipped**, `vite build` зелёный. Один полный `npm test` —
протокол `test-determinism` для не-тестовой задачи.

**Ревью — 0,48M (17,1%) / 12 шагов / 20 инструментов / 40k на шаг / 1,9 мин.**
16 `bash` (`git diff ab3832a --stat`, `git diff` по компонентам и CSS, `cat`/
`sed`/`grep` по стилям и соседним компонентам, `npm run lint` зелёный,
`SOFIA_TEST_BUILD=1 npm test` — `EACCES` на `.vite-temp`, попытка обойти
`npx vitest run --configLoader runner` — 3 failed/no tests, 0 успешных
прогонов тестов), 2 `read` (untracked `components.test.tsx`, `tasks.md`), 0
`grep`/`glob`, 0 `web_fetch`, 0 проб среды. Вердикт — **`APPROVE` с нулём
замечаний** (второй такой раунд в спеке 008 после цикла 14), счётчик серии в
`011` — **268/50**: ревьюер подтвердил все пункты приёмки по диффу и чтению,
отметил перенос `## Бэклог` в `tasks.md` как действие оркестратора и снял
ограничение read-only как процессное. Цена на вставку ≈0,9k (0,48M / 536).

**Что сделано.** `Button` — класс `button--loading` и декоративный спиннер
`button__spinner` (`aria-hidden="true"`) при сохранённых `variant`,
`fullWidth`, `loading` (`disabled` + `aria-busy`). `Field` — класс
`field--invalid` при сохранённых `label`/`hint`/`error` и
`aria-describedby`/`aria-invalid`. `States` — `Loading` с декоративным
скелетоном (`aria-hidden="true"`) при сохранённых подписи, `role="status"` и
`aria-live="polite"`; `EmptyState` — класс `state--empty`; `ErrorState`
сохраняет `role="alert"` и кнопку «Повторить». `Toast` — `toast--info`/
`toast--error`, `toast__message` и кнопка закрытия `toast__close` ≥44×44 px с
подписью «Закрыть уведомление»; роли `alert`/`status` сохранены.
`components.css` — `.button` (все варианты, hover/active/disabled/loading,
фокус, переходы, `min-height: var(--tap-min)`), `.field__control`,
`.header__back`, `.header__title/subtitle` с переносом длинного текста,
`.card`, вкладки `.dictation__tabs`/`.edit__tabs`, `.state`, `.loading`
(shimmer-скелетон), `.toast`; mobile-first, safe-area, `@media (min-width:
380px)` и `prefers-reduced-motion` сохранены. `components.test.tsx` —
существующие проверки не ослаблены, добавлены состояния loading/error/
empty/toast (info/error/без сообщения), field с ошибкой и без, длинный
заголовок `Header`, варианты `Button` и CSS-контракты новых стилей (16
тестов в файле).

**Что сработало.** Границы задачи перечислены буквально (`components/*.tsx`,
`components.css`, тесты компонентов) — дифф 6 файлов, ни одного выхода за
периметр; готовые контракты (`tokens.test.ts`, `ui-gates.test.tsx`) как
страховка — разработчик сам прогнал целевой тест и один полный `npm test`;
ревьюеру доступны `git diff` и все ссылки в репозитории, поэтому 12 шагов и
0,48M при 0 замечаний; три точечных прогона перед полным поймали красный
suite и 1 failed до финального гейта.

**Что стоит знать.** Первый целевой прогон упал на загрузке suite (ошибка
импорта/компиляции нового теста), второй — 1 failed в CSS-контракте: два
красных прогона в dev — норма для нового CSS-контрактного теста, оба лечены
до финального гейта. Ревьюер снова не смог запустить тесты из-за `EACCES`
read-only (в том числе попыткой `--configLoader runner`), поэтому зелёный
полный прогон в ревью не подтверждён — расчёт на прогон разработчика. В
`components.test.tsx` добавлено 238 строк (44% диффа) — тест теперь главный
держатель CSS-контракта компонентов; при T-008 (экраны) правки стилей должны
проходить этот тест, а не ослаблять его.

**Связанные:** факты `013`, `017`, `109`, `121`–`122`; ADR-062, ADR-063;
скилы `cycle-cost-audit`, `ui-kit`, `retro-lean`, `review-followup`,
`code-gates`, `test-gates`.
