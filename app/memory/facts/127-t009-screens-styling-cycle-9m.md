# Цикл 19 T-009 (008: вёрстка и стиль «Черновиков», «Правки», «Предпросмотра», «Экспорта» и стартового экрана): 9,50M до LEARN — dev 7,50M / 38 шагов, ревью 1,99M / 27 шагов, APPROVE с 0 замечаний по коду

**Замер.** 18.12.2026 02:22–02:41 UTC (09:22–09:41 +0700), база `80595ee`, две
сессии в `~/.dsh/sessions/--home-friend-sofia-book-writer--/` (в
`.aidevteam/dsh-home` сессий нет): методика — скил `cycle-cost-audit`, токены —
`totalTokens` (`input + output + cacheRead`), ретро-сессия в сумму не входит.
ANALYZE/PLAN не запускались (T-009 поднята из бэклога в текущий инкремент),
фикс-раунда не было: `APPROVE` с первого раунда.

| Этап | Сессия | Задача/размер | Токены | Шаги | Инструм. | Минуты | Токенов/шаг |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| EXECUTE T-009 (стили 5 экранов + стартовый, тесты) | `524c98b3…` | `M` | 7,50M | 38 | 85 | 13,2 | 197k |
| REVIEW (`APPROVE`, 0 замечаний по коду) | `a15ae677…` | T-009 | 1,99M | 27 | 50 | 5,4 | 74k |
| **Итого до LEARN** | — | 1 задача | **9,50M** | **65** | **135** | **18,6** | **146k** |

Подготовка — 0, разработка — **7,50M (79,0%)**, ревью — **1,99M (21,0%)**.

**Разработка — 7,50M / 38 шагов / 85 инструментов / 197k на шаг / 13,2 мин.**
Инструменты: 20 `read` (в том числе `MEMORY.md` целиком — 209 КБ), 37 `bash`,
**27 `edit` + 1 `write`**, 0 `grep`/`glob`-инструментов, 0 python-правок.
Правки по файлам: `ui-gates.test.tsx` 7, `components.css` 4,
`EditScreen.test.tsx` 3, по 2 — `DraftsScreen.tsx`, `OpenFromBotScreen.tsx`
(`write` + `edit`), `ExportScreen.test.tsx`, `routes.test.tsx`, `tokens.test.ts`,
по 1 — `DraftsScreen.test.tsx`, `EditPreviewScreen.tsx`,
`EditPreviewScreen.test.tsx`, `ExportScreen.tsx`. Дифф — **12 отслеживаемых
файлов `app/web/`** (новых нет) / **+941/−54**: продукт **347 вставок (37%)**
(`components.css` +290/−35, `DraftsScreen.tsx` +46/−7, `EditPreviewScreen.tsx`
+2/−2, `ExportScreen.tsx` +1/−1, `OpenFromBotScreen.tsx` +8/−4), тесты **594
(63%)** (`tokens.test.ts` +256, `DraftsScreen.test.tsx` +92, `EditScreen.test.tsx`
+74, `routes.test.tsx` +53, `ExportScreen.test.tsx` +56, `EditPreviewScreen.test.tsx`
+50, `ui-gates.test.tsx` +13). `git add -N` не требовался; правка
`specs/008/…/tasks.md` (6 строк) — перенос `## Бэклог`, действие оркестратора.

**Гейты.** 4 команды, все зелёные с первого прогона, падений VERIFY 0: целевой
`npx vitest run --project web` по 8 файлам, `npm run lint`, полный
`SOFIA_TEST_BUILD=1 npm test` — 96 файлов passed | 5 skipped, **1 250 passed /
14 skipped** (было 1 239 в T-008), `npm run build` — зелёный. Красного полного
прогона не было: `components.test.tsx` и `tokens.test.ts` не сломались.

**Ревью — 1,99M (21,0%) / 27 шагов / 50 инструментов / 74k на шаг / 5,4 мин.**
44 `bash` (`git diff 80595ee` целиком, `sed`/`grep` по экранам, `components.css`,
тестам и скилам, `node`-пересчёт WCAG-контраста, 3 попытки гейтов, 1 проба
среды `touch /tmp` + `touch .vite-temp`), 5 `read` (`tasks.md`, `ui-gates.test.tsx`,
фрагмент `components.css`, `routes.test.tsx`, `tokens.test.ts`), 1 `job_output`,
0 `grep`/`glob`-инструментов, 0 `web_fetch`. Гейты не запустились: `npm test` и
`npm run build` — `EACCES` read-only, `npx vitest --configLoader runner` — 0
тестов; `npm run lint` зелёный. Вердикт — `APPROVE`; **замечаний по коду 0**,
единственный пункт — процессное ограничение read-only (не считается
замечанием, как в цикле 17). Цена на вставку ≈2,1k (1,99M / 941).

**Что сделано.** `components.css`: карточки черновиков с тонами статусов
(`unconfirmed`/`busy`/`ready`/`failed`/`draft`) и этапами, вкладки/панели и
таймер «Правки», карточка отправки, блоки «до/после» с разными акцентами,
группы формы и радио вариантов экспорта, квитанция `sent`/`empty-book`,
карточка стартового экрана. Разметка — только аддитивно: тона статусов в
`DraftsScreen.tsx`, модификаторы «до/после» в `EditPreviewScreen.tsx`, класс
`export__result--sent` в `ExportScreen.tsx`, `OpenFromBotScreen.tsx` переписан
на карточку `.open-from-bot`. Сохранены CSS-контракты длинных текстов
(`.edit-preview__fragment-text`, `.drafts__full-text`), `.chapter-view__text` не
тронут, `[hidden]`-правила, safe-area, mobile-first, `details`/`summary`, роли,
`aria-*`, видимый фокус и зоны ≥44×44 px.

**Что стоит знать.** Разработчик восстанавливал визуальный язык по прошлому
коммиту (`git show HEAD` для `tokens.test.ts` и экранов T-008) и прочитал
`MEMORY.md` целиком (209 КБ), отчего ёмкость шага выросла до 197k (T-008 —
167k); адресное чтение индекса по-прежнему дешевле. Ревью с доступным
`git diff` и 0 замечаний стоило 1,99M — на 0,53M дороже цикла 18 из-за трёх
попыток гейтов в read-only (0 успешных прогонов) и большего объёма диффа
(+941 против +632); цена шага 74k против 58k. Ревьюер подтвердил, что новые
тесты не ослабляют существующие проверки и что `ui-gates.test.tsx` только
дополнен обязательными названиями `it`.

**Связанные:** факты `013`, `017`, `118`–`128`; ADR-060…ADR-065; скилы
`cycle-cost-audit`, `ui-kit`, `tma-screen`, `readonly-review`, `retro-lean`.
