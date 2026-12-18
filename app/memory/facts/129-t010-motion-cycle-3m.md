# Цикл 20 T-010 (008: переходы, микро-анимации и состояния загрузки/нажатия с `prefers-reduced-motion`): 3,21M до LEARN — dev 2,83M / 23 шага, ревью 0,38M / 17 шагов, `APPROVE` + 2 неблокирующих

**Замер.** 18.12.2026 02:52–03:02 UTC (09:52–10:02 +0700), база `646884a`, две
сессии в `~/.dsh/sessions/--home-friend-sofia-book-writer--/` (в
`.aidevteam/dsh-home` сессий нет): методика — скил `cycle-cost-audit`, токены —
`totalTokens` (`input + output + cacheRead`), ретро-сессия в сумму не входит.
ANALYZE/PLAN не запускались (T-010 поднята из бэклога в текущий инкремент),
фикс-раунда не было: `APPROVE` с первого раунда.

| Этап | Сессия | Задача/размер | Токены | Шаги | Инструм. | Минуты | Токенов/шаг |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| EXECUTE T-010 (переходы, keyframes, reduced-motion, тесты) | `f38d1668…` | `S` | 2,83M | 23 | 53 | 7,8 | 123k |
| REVIEW (`APPROVE` + 2 неблокирующих) | `3c85b9c9…` | T-010 | 0,38M | 17 | 28 | 2,4 | 22k |
| **Итого до LEARN** | — | 1 задача | **3,21M** | **40** | **81** | **10,2** | **80k** |

Подготовка — 0, разработка — **2,83M (88,2%)**, ревью — **0,38M (11,8%)**.

**Разработка — 2,83M / 23 шага / 53 инструмента / 123k на шаг / 7,8 мин.**
Инструменты: 22 `read`, 3 `glob`, 6 `grep`, **7 `bash`** (3 `git`-команды и
4 команды гейтов), **15 `edit`** (`components.css` 11, `tokens.test.ts` 2,
`tokens.css` 1, `global.css` 1), 0 `write`, 0 python-правок. `MEMORY.md` не
читался целиком; прочитаны `AGENTS.md`, 3 скила (`ui-kit`, `tma-screen`,
`test-gates`), `tasks.md`, 4 файла стилей/тестов, 7 компонентов,
`components.test.tsx`, `ui-gates.test.tsx`, `hygiene.test.ts`. Дифф —
**4 отслеживаемых файла `app/web/src/styles/`** (новых нет) / **+252/−23**:
продукт **114 вставок (45%)** (`components.css` +111/−23, `tokens.css` +2 —
`--motion-enter-y: 4px`, `--motion-press-scale: 0.98`, `global.css` +1 —
`transform: none !important` в общем reduced-motion блоке), тесты **138 (55%)**
(`tokens.test.ts`: `describe` + 3 `it`). `git add -N` не требовался; правка
`specs/008/…/tasks.md` (4 строки) — перенос `## Бэклог`, действие оркестратора.

**Гейты.** 4 команды, все зелёные с первого прогона, падений VERIFY 0: целевой
`npx vitest run --project web` по `tokens.test.ts` и `components.test.tsx`,
`npm run lint`, полный `SOFIA_TEST_BUILD=1 npm test` — **1 253 passed /
14 skipped** (было 1 250 в T-009, +3 `it`), `npm run build` — зелёный. Красного
полного прогона не было: `components.test.tsx` перегруппировку правил не ловил,
статический контракт `tokens.test.ts` дополнен, а не ослаблен.

**Ревью — 0,38M (11,8%) / 17 шагов / 28 инструментов / 22k на шаг / 2,4 мин.**
**Только `bash` (28 вызовов)**: 0 `read`/`grep`/`glob`-инструментов, 0
`web_fetch`, 0 проб среды; `git diff 646884a` доступен, `sed`/`grep` по
`components.css`, `global.css`, `tokens.test.ts`, `tasks.md`, два
`git show`. `npm run lint` зелёный, `SOFIA_TEST_BUILD=1 npm test` — `EACCES`
read-only (0 прогонов); 2 команды гейтов. Вердикт — `APPROVE`; **2
неблокирующих** (дублирование reduced-motion блока с универсальным правилом
`global.css`; `.loading__label { opacity: 1; }` в reduced-motion — no-op),
процессный пункт про read-only замечанием не считается. Цена на вставку ≈1,5k
(0,38M / 252).

**Что сделано.** `tokens.css` — токены движения рядом с `--transition-fast`/
`--transition-base`; `global.css` — общий `transform: none !important` в
`@media (prefers-reduced-motion: reduce)`; `components.css` — `@keyframes
enter-up` (opacity 0→1 + `translateY(var(--motion-enter-y))`, 200 ms,
`animation-fill-mode: both`), `@keyframes details-reveal` для `details[open]`,
появление `.screen`, карточек, форм и списков, `:active`-масштаб кнопок,
`header__back`, вкладок и `summary`, переходы вкладок (`transform`), полей
(`color`), тостов, сохранён shimmer скелетона и спиннер кнопки; блок
reduced-motion отключает анимации, shimmer и масштаб, оставляя статичные
полосы скелетона и подпись загрузки. `tokens.test.ts` проверяет keyframes,
длительность ≤250 ms, селекторы появления/`:active`/переходов/`details`, запрет
`animation-delay` и содержание reduced-motion правила. Разметка, компоненты,
логика и сервер не тронуты; новых зависимостей и JS-таймеров нет.

**Что стоит знать.** Первый цикл визуальной волны спеки 008 без чтения
`MEMORY.md` целиком и без python-правок: 22 `read` + 15 `edit` и 23 шага.
Разработчик применил `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_VALUE_0 git …`
(факт `003`) и сэкономил на пробах среды. Ревью впервые целиком `bash` при
`git diff` и 0 `read`-инструментов: для CSS-диффа 4 файлов это самый дешёвый
раунд серии (0,38M, 22k на шаг) — чтение `git diff` + `sed` дешевле, чем
22 `read`/`grep` по файлам. Оставшиеся пункты — косметика reduced-motion блока,
не новые темы функциональности: долг про дубли/лишние правила CSS остаётся
общим (факты `124`, `126`).

**Связанные:** факты `013`, `017`, `122`, `124`, `126`, `128`–`130`;
ADR-062, ADR-066; скилы `cycle-cost-audit`, `ui-kit`, `readonly-review`,
`retro-lean`.
