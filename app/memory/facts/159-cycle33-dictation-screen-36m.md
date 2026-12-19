# Цикл 33 (009 T-014): «Диктовка» `/dictation` — dev 29,18M / 88 шагов / 331k на шаг, ревью 6,46M, цикл 35,64M без LEARN; `APPROVE` + 2 замечания

**Дата/сессии.** 19.12.2026, 07:36–08:07 +0700, база `d087a47` (после T-013),
две сессии в `~/.dsh/sessions/--home-friend-sofia-book-writer--/`: dev
`c8a2706e…` и ревью `bc75e762…`; ANALYZE/PLAN и фикс не запускались.

| Этап | Токены | Шаги | Инстр. | Что сделано |
| --- | ---: | ---: | ---: | --- |
| dev T-014 `c8a2706e…` (`M`) | **29,18M** | 88 | 142 | 21 файл (20 `app/web/` + `tasks.md`; **все отслеживаемые, 0 untracked**) / **+1 571/−1 675** в `app/web/` (+`tasks.md` 3/−3 → 21 файл, +1 574/−1 678): продукт 5 файлов **+651/−909** (`screens/DictationScreen.tsx` переписан +617/−851 → 1 258 строк; `paths.ts` +3; `routes.tsx` +3/−5; `ChapterScreen.tsx` 1/1; `styles/components.css` +27/−52), тесты 15 файлов **+920/−766** (`screens/DictationScreen.test.tsx` +552/−588 → 941 строка, 27 `it`; `DictationScreen.text.test.tsx` +46/−44 → 437, 13 `it`; `test/dictation-fakes.ts` +69/−12 → 753; `test/dictation-render.tsx` +54/−25 → 95; `e2e-dictation.test.tsx` +77/−46 → 335, 5 `it`; `styles/tokens.test.ts` +16/−4; `routes.test`, `ui-gates`, `e2e-bot/deletion/drafts/drafts-edge/main/harness`, `ChapterScreen.test.tsx`); 1 `write` (`DictationScreen.tsx` 41,3 КБ) + 4 `cat >` heredoc (рендер, два экранных теста, `e2e-dictation.test.tsx`) + **20 python-heredoc** = 25 правок при 1 видимом `write`; 114 `bash` (≈80 чтений `grep`/`sed`/`cat`/`wc`, 20 python-heredoc, 20 команд гейтов), 24 `read` (21 файл), 1 `glob`, 2 `job_output`; контекст 7k → **52k** (шаг 2: `AGENTS.md`, `MEMORY.md` и 4 скила) → 152k (шаг 10) → 332k (шаг 34) → 342k (шаг 35, `write` экрана) → 375k (шаг 45) → 420k (шаг 70) → **450 081** (шаг 88), 331k/шаг; фазы: разведка шаги 1–34 — **7,37M** (25,3% dev, 216k/шаг), `write` экрана шаг 35 — 0,34M, маршруты/CSS/тесты шаги 36–44 — 3,19M, тесты/правки/гейты шаги 45–84 — **16,48M** (56,5%, 411k/шаг), финальная проверка шаги 85–88 — 1,80M; 20 команд гейтов, **7 красных** (целевые `vitest` 4 раза из-за ошибок новых тестов и `apiError`, 2 e2e — `deleted`-сценарий и `f.llm.formatted`, `lint` — дубль импорта `queryKeys` в `e2e-deletion`), **2 зелёных полных `npm test`** (шаг 80 через `job_output` и финальный шаг 85: 1 477 passed / 14 skipped) + полный проект `web` (477 passed); 23,1 мин |
| ревью `bc75e762…` | **6,46M** | 49 | 92 | все 92 инструмента — `bash` (0 `read`/`grep`/`glob`, 0 правок, 0 `web_fetch`, 0 проб среды): 12 команд с `git diff`/`status`, 37 `grep`, 37 `sed`; `npm run lint` зелёный, **2 попытки `vitest` — `EACCES`** (`.vite-temp` и `/tmp`, 0 прогонов), 1 диагностический `tsc --noUnusedLocals` (4 `TS6133`); контекст 5k → 193k, 132k/шаг; **`APPROVE` + 2 неблокирующих** (мёртвый код `sendingVoice`/`succeedWithRecognized` + дрейф `BindingDrawer.activeSectionForPath`); 7,2 мин |

**Итог цикла без LEARN — 35,64M / 137 шагов / 234 инструмента / ≈30,3 мин.**
Dev — 81,9% (29,18M), проверка — 18,1% (ревью 6,46M, фикса нет). Ярлык `M`
(медиана 5,63M) занижает dev в **5,2x** (факт `160`). Ревью 6,46M — в вилке
6–6,5M для 15–20 файлов / 1 000–3 400 вставок UI с крупными тестами (факты
`017`, `044`), но в 2,4 раза дороже ревью T-013 (2,73M / 25 шагов): 20 файлов,
переписанный экран 1 258 строк и тест 1 140 изменённых строк читались 49
шагами только `bash`-ом.

**Почему 29,18M.** (1) 34 шага разведки до первого `write` стоили **7,37M**
(25,3% dev): чтение `AGENTS.md`/`MEMORY.md` (шаг 1–2, 52k), 4 скилов, 21 файла
через `read` и ~80 `grep`/`sed`-команд, `DraftSheet`/`ChapterScreen`/e2e-файлов;
(2) экран переписан целиком одним `write` (41,3 КБ), затем 4 `cat >`-файла
тестов/фейков и **20 python-heredoc** — каждая правка шла отдельным шагом с
полным контекстом 375–450k; (3) тесты выросли до 941 + 437 + 335 строк
(45 `it` в трёх файлах) и затронули 15 тестовых файлов; (4) 7 красных гейтов
из 20: 4 целевых прогона ловили собственные тестовые ошибки (`apiError`,
`cleanup`, ожидание заголовка «Черновики», асинхронный `findByRole`), 2 e2e —
старый ассерт `f.llm.formatted` и ожидание `Глава: …` после перехода на сессию
(в `e2e-deletion` пришлось инвалидировать `["session"]` и `structure` перед
переходом на `/dictation`), 1 `lint` — дубль импорта `queryKeys`; (5) поздняя
правка веток ошибок главы (шаг 84) потребовала второго полного `npm test`
(1,80M на шаги 85–88). Полный diffstat был полным: новых файлов нет, все 20
`app/web/` отслеживаются, `git add -N` не требовался.

**Что вошло в T-014 (по критериям).** Маршрут `/dictation` (`PATHS.dictation`)
с `DictationScreen`; старый `/chapters/:chapterId/dictate` — `<Navigate
to={PATHS.dictation} replace />`, ссылка «Диктовать» с «Главы» ведёт на
`/dictation`; активная глава/книга из `GET /api/session` («Глава не выбрана»),
без активаций из URL; голос доступен без активной главы (цель `null`).
Вкладки `SegmentedTabs` «Голос»/«Текст»: неактивная панель остаётся в DOM с
`hidden` и `.dictation__panel[hidden] { display: none; }` (правило закреплено
в `styles/tokens.test.ts`), введённый текст/запись/ошибки не теряются,
переключение вкладок блокируется во время записи. Голос: `Waveform`, таймер
`--font-display`/`tabular-nums`, лимиты 570/600 с, «Остановить и сохранить» →
`POST /api/dictation/audio` → `POST /api/dictation/texts/:id/draft` →
`POST /api/dictation/texts/:id/format` (свои `Idempotency-Key` и повторы с тем
же ключом) → инвалидация `["dictation-texts"]` и `["session"]` → переход на
`/drafts`; сбой `format` не теряет черновик и всё равно ведёт на `/drafts`;
промежуточной расшифровки и четырёх действий на экране нет; в главу текст
попадает только после подтверждения в «Черновиках». Текстовая вкладка
сохранила `POST /api/dictation/text`, `pending` и ошибки. Тесты обновлены:
`DictationScreen.test.tsx` 27 `it`, `DictationScreen.text.test.tsx` 13 `it`,
`e2e-dictation.test.tsx` 5 `it`, `ui-gates`/`routes`/`tokens`/e2e без
ослабления; `innerHTML` не используется.

**Замечания ревью.** `APPROVE` + 2 неблокирующих (2 темы, 1 новая):
(1) `tsc --noUnusedLocals` нашёл мёртвые `sendingVoice` (`DictationScreen.tsx:780`)
и `succeedWithRecognized` (`DictationScreen.test.tsx:142`), а также давние
`FALLBACK_PATH` (`routes.tsx:9`) и `activationLoading` (`ChapterScreen.tsx:766`);
`npm run lint` их не видит (`noUnusedLocals` не включён); (2)
`BindingDrawer.activeSectionForPath` всё ещё проверяет `startsWith("/dictate")`
и не знает `/dictation`, поэтому в меню на экране диктовки подсвечивается
«Оглавление» — файл вне разрешённых T-014 путей, отложено в T-016/T-017
(факт `161`, скил `route-migration`). README/`AGENTS.md` всё ещё описывают
старый путь `/chapters/:chapterId/dictate` — адресат T-018. Счётчик `011`
**307/65**.

**Класс.** «Переработка существующего экрана под прототип со сменой маршрута и
потока (вкладки + 3 шага API + редирект + 15 обновляемых тестовых файлов)» —
**28–32M dev / 80–90 шагов + 6–7M ревью / 45–50 шагов = цикл 34–38M**; ярлык
`M` (5,63M) и старая вилка «экран с новым browser API» 17–18M + 6–6,5M
занижают dev в 1,6–1,7x (факты `159`–`160`, ADR-078).
