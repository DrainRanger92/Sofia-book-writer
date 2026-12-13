# Закрытие ревью №2 цикла 26 по T-018 и подтверждение приёмки (T-031)

- **Дата проверки:** 2026-12-13, 22:25–22:40 UTC. Все цифры, цитаты и логи ниже —
  из прогонов этого интервала и файлов репозитория; ничего не додумано.
- **Задача:** `specs/003-tma/tasks.md` → T-031 «Закрыть непроверенный фикс №2
  цикла 26 по T-018 и подтвердить приёмку».
- **Проверяемая задача:** T-018 («Компонентные тесты, тема и гейты сборки TMA»),
  `статус: done` при `0/7` отмеченных критериях (факт `081`, `tasks.md:695-713`).
  Статус T-018 не менялся — его ведёт оркестратор.
- **HEAD:** `e9e9336` («docs(inbox): заявки пользователя»). Рабочее дерево на
  старте сессии уже содержало две оркестраторские правки — ` M
  specs/003-tma/tasks.md` (добавлен блок T-031 из intake `D-001`) и ` D
  specs/inbox/D-001-zamecania-revu-cikla-26.md` (черновик удалён после intake);
  разработчик этих правок не делал и не откатывал (§10).
- **Источник пяти замечаний:** финальное сообщение ревью №2 (сессия
  `session-f6d76497-7873-4019-b1ae-f3f5a3d8d38c`, канонический путь
  `.aidevteam/dsh-home/sessions/--workspace--/session-f6d76497-…/
  session.v4.jsonl.zstd`, 4,58M / 60 шагов / `VERDICT: ISSUES`, 5 замечаний).
  Ревью №1 — `session-da870a07-…` (2,62M, `ISSUES`), фикс №2 —
  `session-261735e1-…` (7,30M); факты `054`–`056`, ADR-030, intake-черновик
  `D-001` (в HEAD). Третьего ревью не было (`max_review_iterations`), `APPROVE`
  не получен — поэтому ниже независимая проверка каждого пункта на HEAD.
- **Среда:** Node v24.22.3, npm, Linux, каталог `app/`; `pg-mem`, loopback и
  фейковые ASR/LLM/Telegram; токены в окружении сняты (`env -u …`), внешняя сеть
  перехвачена preload-скриптом (§9), `.env` тестами не читается (§9).
- **Итог:** 5/5 замечаний: **3 закрыто** фиксом №2 и подтверждено независимыми
  мутациями (`docs.test.ts`, скан бандла, self-тесты гигиены), **1 не относится**
  к диффу реализации (перенос `tasks.md` — правка оркестратора), **1 принятый
  компромисс** ADR-030 п.1 (`ui-gates` привязан к подстрокам названий `it`).
  Расхождений, требующих правок кода или тестов, не найдено: дифф задачи —
  evidence и чекбоксы. Все 7 критериев T-018 отмечены `[x]` по прямому
  доказательству (оговорка по критерию 2 — §8). Свои 8 критериев T-031 отмечены
  `[x]` (§9). Гейты на финальном дереве: `npm test` — 901 passed / 5 skipped
  (906), `Duration 78.91s`, `EXIT=0`; `npm run lint` — `EXIT=0`; `npm run build` —
  `EXIT=0`.

## 1. Пять замечаний ревью №2 и вердикт

Цитаты — дословно из финального `assistant/message` сессии `f6d76497-…`.
Нумерация сохранена как у ревьюера.

| № | Замечание (ревью №2) | Вердикт | Доказательство |
| --- | --- | --- | --- |
| 1 | «**Границы.** В diff есть `specs/003-tma/tasks.md` (4 строки) — вне `app/`. Статусы и содержимое задач меняет только оркестратор, поэтому такую правку нужно либо подтвердить как оркестраторскую, либо откатить; агенту приложения она принадлежать не может. Защищённые пути (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`) не задеты, остальные файлы — в `app/`.» | **не относится** — правка оркестратора (`aidevteam move` / intake), не diff реализации | §2: `git status`/`git diff`, `T-018` в `## Бэклог`, факт `056` п.4 |
| 2 | «**`test/docs.test.ts`: потеряно покрытие документации T-017.** При переписывании под скрипты/пути удалены проверки, не привязанные к формулировкам: long polling/webhook/health-only, TTL 24 ч и лимит 600 с, лимиты 64 КиБ/20 МБ/90/180 с, `no-store`/SPA-fallback, `timingSafeEqual`, Troubleshooting, пилотный чек-лист (в т.ч. ≥20 чекбоксов), DOCX/LibreOffice, `restoredWords`, `edit-transaction-live.test.ts`, наличие `npm ci`/`npm run build`/`npm start` в README. Теперь README может потерять эти разделы, и гейт этого не заметит; критерий 417 требовал обновить тест, а не ослабить его.» | **закрыто** фиксом №2; покрытие восстановлено (15 групп), мутации README краснят тест | §3: `test/docs.test.ts:189-499`, 33 `it`, мутации M1–M3 |
| 3 | «**Скан собранного бандла не входит в штатный прогон.** Критерий 415 («сборка сканируется…») закрыт только opt-in `npm run test:build` (`app/package.json:18`), а `npm test`/`npm run build` его не запускают; гейты оркестратора вызывают лишь `npm test` и `npm run lint` (`/opt/aidevteam-pkg/src/aidevteam/gates.py:72-74`). В обычном CI-прогоне секреты/SDK/`initData` в бандле не проверяются — стоит включить `test:build` в обязательный прогон или в `npm run build`.» | **закрыто** фиксом №2: `npm test` = `SOFIA_TEST_BUILD=1 vitest run`, реальный `vite build` + скан входят в штатный прогон | §4: `package.json:17-18`, `vitest.config.ts:113-125`, `web-build.test.ts:237-309`, мутации M4–M6 |
| 4 | «**Самогигиена не проверяет ветку XHR.** `app/web/src/test/hygiene.test.ts` покрывает таймеры, `console.error`, фейковые часы, `MediaRecorder` и `QueryClient`, но не проверяет обнаружение незакрытого `XMLHttpRequest` и восстановление подменённого `fetch`, хотя критерий 416 явно называет XHR. Сейчас эта часть гейта (`hygiene.ts:287-323`) не доказана тестом и может сломаться незаметно.» | **закрыто** фиксом №2: self-тесты XHR и `fetch` добавлены, мутация снимает проверку и краснит тест | §5: `hygiene.test.ts:90-108`, `hygiene.ts:318-354`, мутации M7–M9 |
| 5 | «**Мелкое:** `web/src/test/ui-gates.test.tsx:131-165` остаётся привязанным к точным подстрокам названий `it` (переименование теста ломает CI) и не отличит реальный тест от пустого `it("…", () => {})`; это осознанный компромисс после ревью, но проверкой поведения не является.» | **принятый компромисс** ADR-030 п.1 (привязка к названиям — маркер сценария); вторая половина замечания (пустой `it`) **закрыта**: гейт требует `expect(` в теле и запрещает `skip/todo/only` | §6: `ui-gates.test.tsx:172-203`, экранные тесты 8 файлов / 115 `it` |

## 2. Замечание 1. Границы: `specs/003-tma/tasks.md` в diff

**Формулировка** — §1, строка 1 (цитата дословная).

**Проверка.**

1. На старте сессии (до любых правок разработчика) `git status --porcelain`:

```
 M specs/003-tma/tasks.md
 D specs/inbox/D-001-zamecania-revu-cikla-26.md
```

`git diff --stat -- specs` на этом же состоянии:

```
 specs/003-tma/tasks.md                       | 33 +++++++++++++
 specs/inbox/D-001-zamecania-revu-cikla-26.md | 69 ----------------------------
 2 files changed, 33 insertions(+), 69 deletions(-)
```

33 вставки — блок T-031, перенесённый оркестратором из intake-черновика `D-001`
(`aidevteam move`/intake, цикл 36); 69 удалений — удаление самого черновика.
Ни та, ни другая правка не создана разработчиком: обе видны в первом
`git status` сессии, до начала работы.

2. Перенос T-018, который фикс №2 цикла 26 откатил (`git checkout --
   specs/003-tma/tasks.md`), на HEAD применён и не откачен: T-018 стоит в
   разделе `## Бэклог` (`tasks.md:693-713`), а не в текущих задачах. История
   показывает, что коммит цикла 26 (`ce3c93e`) менял в `tasks.md` только
   статус задачи (`pending → done`), повторный перенос выполнял оркестратор
   (факт `056` п.4). Разработчик перенос не откатывал и себе не приписывает.

3. Дифф задачи T-031 (§10): `specs/inbox/evidence/2026-12-13-cycle26-review2-
   closure.md` (этот файл) и чекбоксы в `specs/003-tma/tasks.md`. В `app/`
   изменений нет: `git diff --stat -- app` пуст, `git status --porcelain` не
   показывает ни одного файла `app/`. Правок `app/test/` и `app/web/src/test/`
   не потребовалось — расхождений не найдено.

**Вердикт:** замечание снято как **не относящееся** к диффу реализации
(оркестраторская правка `tasks.md`); фикс не откатывает перенос и не
приписывает его себе, в диффе задачи только evidence и отметки чекбоксов.

## 3. Замечание 2. Покрытие `docs.test.ts` после фикса №1

**Формулировка** — §1, строка 2 (цитата дословная).

**Состояние на HEAD.** `app/test/docs.test.ts` — 616 строк, **33 `it`** в 10
`describe` (`grep -cE '^\s+it\(' → 33`; `grep -c 'describe(' → 10`),
sha256 `ef8d5bb51a02f876eb03f411240511636e323b48ab91957dd65f1d8b57d4b9c8`.
Тест проверяет контракт, а не прозу README:

- каждый `npm run <script>` из документов существует в `package.json` —
  `docs.test.ts:76-81`, `130-138`; сами скрипты и их состав — `:106-128`;
- упомянутые пути существуют — `:83-104`, `:157-163`;
- env-ключи берутся из `CONFIG_ENV_KEYS` (`src/config.ts`) — импорт `:30`,
  проверка `:166-177`;
- маршруты, `zod`-схемы, коды ошибок API — `:388-521`;
- файлы ADR и индекс памяти — `:582-606`; секреты/рукописи — `:608-616`.

**15 групп проверок T-017, удалённых фиксом №1 (факт `056`), восстановлены:**

| # | Группа | Проверка на HEAD | `file:line` |
| --- | --- | --- | --- |
| 1 | long polling | `expect(README).toMatch(/long polling/u)` | `test/docs.test.ts:207` |
| 2 | webhook | `expect(README).toMatch(/webhook/u)` | `test/docs.test.ts:208` |
| 3 | health-only | `expect(README).toMatch(/health-only/u)` | `test/docs.test.ts:209` |
| 4 | TTL аудио 24 ч | `/24 ч\|24 часа/` + `AUDIO_TTL_HOURS`/`PENDING_TTL_MINUTES` | `test/docs.test.ts:212-224` |
| 5 | лимит 600 с | `/600 с\|600 секунд/`, `/10 минут/` | `test/docs.test.ts:223-224` |
| 6 | лимиты 64 КиБ / 20 МБ / 90 с / 180 с | числа `65536`, `20000000` + `/64 КиБ/`, `/20 МБ/`, `/90 с/`, `/180 с/` | `test/docs.test.ts:225-230` |
| 7 | `no-store` / SPA-fallback / `immutable` | три маркера в разделе статики | `test/docs.test.ts:412-414` |
| 8 | CSP / nosniff / referrer / permissions | `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` | `test/docs.test.ts:415-418` |
| 9 | `timingSafeEqual` | маркер в проверке `initData`/Origin | `test/docs.test.ts:395-408` |
| 10 | Troubleshooting | `/Troubleshooting/` + темы `DATABASE_URL`/`GEMINI_API_KEY`/`npm ci` | `test/docs.test.ts:524-530` |
| 11 | пилотный чек-лист US-1…US-7 + чекбоксы | заголовок `US-1…US-7`, все семь историй, `- [ ]` ≥ 40 | `test/docs.test.ts:334-343` |
| 12 | DOCX в LibreOffice Writer | `/DOCX/`, `/LibreOffice Writer/`, `/Heading 1/` | `test/docs.test.ts:269-282` |
| 13 | `restoredWords` | маркер контракта правок | `test/docs.test.ts:467-502` (стр. 489) |
| 14 | opt-in `edit-transaction-live.test.ts` | маркер в `AGENTS.md` | `test/docs.test.ts:499` |
| 15 | команды `npm ci` / `npm run build` / `npm start` | список команд запуска | `test/docs.test.ts:188-204` |

Проверяются также `TMA_JSON_MAX_BYTES`/`TMA_AUDIO_MAX_BYTES`/`EXPORT_DIR`
(`:212-232`), long polling vs webhook и режим health-only (`:206-210`),
идемпотентность (`:425-431`), лимиты p95 (`:234-249`) — то есть числа и ключи
сверяются с `config.ts` и `domain/`, а не с формулировками README.

Оставшиеся в тесте строковые литералы — контрактные идентификаторы, а не проза
README: тексты интерфейса есть в коде (`grep -rl` подтверждает
`web/src/screens/DictationScreen.tsx`, `web/src/screens/EditScreen.tsx`,
`web/src/screens/ExportScreen.tsx`, `src/http/api/errors.ts`), коды ошибок и
имена схем — из `src/api/contracts.ts`.

**Базовый прогон на HEAD:**

```
$ npx vitest run test/docs.test.ts
 ✓ |node| test/docs.test.ts (33 tests) 18ms
 Test Files  1 passed (1)
      Tests  33 passed (33)
   Duration  227ms
EXIT=0
```

**Мутации README** (каждая — отдельный прогон, README возвращён
`git checkout -- README.md`, sha256 до и после совпал:
`24901b767cc65158b36ad020834c1f5b038e478a0a0af8a5efe5e7396b6cb54c`).

| M | Мутация | Команда | Результат |
| --- | --- | --- | --- |
| M1 | убрать troubleshooting (`## Troubleshooting` → `## Типовые сбои`) | `npx vitest run test/docs.test.ts` | `Tests 1 failed \| 32 passed (33)`; падение `test/docs.test.ts:526` (`.toMatch(/Troubleshooting/u)`) |
| M2 | оставить 5 чекбоксов (остальные `- [ ]` → `- [x]`) | то же | `Tests 1 failed \| 32 passed (33)`; `AssertionError: expected 5 to be greater than or equal to 40`, `test/docs.test.ts:341` |
| M3 | заменить `no-store` → `no-cache` | то же | `Tests 1 failed \| 32 passed (33)`; падение `test/docs.test.ts:421` (маркер `no-store` в тесте статики) |

В M2 в README оставалось ровно 5 чекбоксов (`checkboxes left: 5`), тест упал
на пороге ≥ 40; в M3 все 2 вхождения `no-store` заменены, упал ровно тест
«документирует статику, кэш и заголовки безопасности». Каждый прогон — 1
падение из 33, то есть проверки точечные, а не «зазеленел весь файл».

**Вердикт:** замечание **закрыто**: 15 групп восстановлены, тест проверяет
контракт, мутации README краснят гейт в ожидаемых тестах.

## 4. Замечание 3. Скан бандла в штатном `npm test`

**Формулировка** — §1, строка 3 (цитата дословная).

**Реальный `package.json`:**

- `package.json:17` → `"test": "SOFIA_TEST_BUILD=1 vitest run"` — скан бандла
  входит в штатный прогон (оркестраторские гейты вызывают только `npm test` и
  `npm run lint`);
- `package.json:18` → `"test:build": "SOFIA_TEST_BUILD=1 vitest run
  test/web-build.test.ts"` — сокращённый прогон **того же** файла;
- `vitest.config.ts:113-125` — отдельный проект `build` с
  `include: ["test/web-build.test.ts"]`, `maxWorkers: 1`, `groupOrder` после
  `node`/`web`; файл исключён из проекта `node` (`vitest.config.ts:91-92`).

**Что делает гейт** (`app/test/web-build.test.ts`):

- `:237` — `RUN_BUNDLE_GATE = process.env["SOFIA_TEST_BUILD"] === "1"`;
  `:239` — `describe.skipIf(!RUN_BUNDLE_GATE)("собранный клиентский бандл")`;
- `:242-254` — `beforeAll` запускает **настоящий** `vite build` через
  `execFileSync(process.execPath, [VITE_BIN, "build", WEB_ROOT, "--outDir" …])`
  во временный каталог (`mkdtempSync`), `timeout: 120_000`;
- `:262-268` — читаются `index.html` и `assets/*` собранного клиента;
- `:281-294` — скан бандла: имена и характерные значения секретных переменных,
  Telegram SDK, `initData` (характерные поля и непустая константа);
- `:296-309` — единственное чтение `Telegram?.WebApp` в минифицированном JS,
  заголовок `X-Telegram-Init-Data` и мост `__SOFIA_NATIVE__`;
- `:189-199` — самопроверка шаблонов: каждый шаблон из
  `test/helpers/secrets.ts:31-38` обязан поймать характерный образец значения
  (`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `DATABASE_URL`),
  поэтому скан не вакуумный и без живых env-значений (`:34-38`, `:41-51`).

**Прогоны:**

```
$ npm test
 ✓ |build| test/web-build.test.ts (14 tests) 1014ms
 Test Files  82 passed | 3 skipped (85)
      Tests  901 passed | 5 skipped (906)
   Duration  78.91s
EXIT=0
```

14 тестов проекта `build` в штатном прогоне — это 11 всегда включённых + 3
теста сборки; `skipped` в них нет, то есть реальный `vite build` и скан
бандла исполнялись.

```
$ npm run test:build
 ✓ |build| test/web-build.test.ts (14 tests) 1385ms
 Test Files  1 passed (1)
      Tests  14 passed (14)
   Duration  1.60s
EXIT=0
```

Для контроля — прямой `vitest` без флага (как было до фикса №2):

```
$ npx vitest run test/web-build.test.ts
 ✓ |build| test/web-build.test.ts (14 tests | 3 skipped) 10ms
      Tests  11 passed | 3 skipped (14)
EXIT=0
```

**Мутации:**

| M | Мутация | Команда | Результат |
| --- | --- | --- | --- |
| M4 | убрать `SOFIA_TEST_BUILD=1` из `package.json` → `"test": "vitest run"` | `npx vitest run test/docs.test.ts test/web-build.test.ts` | `Tests 2 failed \| 42 passed \| 3 skipped (47)`: `web-build.test.ts:128` и `docs.test.ts:123` — `expected 'vitest run' to contain 'SOFIA_TEST_BUILD=1'`, то есть флаг обязателен |
| M5 | ослабить шаблон `GEMINI_API_KEY` (`/AIza…/` → заведомо не совпадающий) | `SOFIA_TEST_BUILD=1 npx vitest run test/web-build.test.ts` | `Tests 1 failed \| 13 passed (14)`; падение самопроверки `web-build.test.ts:189-199`: `AssertionError: GEMINI_API_KEY: expected false to be true` |
| M6 | подложить в `web/src/main.tsx` фиктивное значение формата `<10 цифр>:<35 символов>` (side effect, чтобы строка попала в бандл) | `SOFIA_TEST_BUILD=1 npx vitest run test/web-build.test.ts` | `Tests 2 failed \| 12 passed (14)`: скан исходников (`web-build.test.ts:177-187`) **и** скан собранного клиента (`:281-294`) с путём реального ассета `/tmp/sofia-web-dist-…/assets/index-*.js` |

M4–M6 откачены: `package.json`, `test/helpers/secrets.ts`, `web/src/main.tsx`
возвращены (sha256 `package.json` =
`08da6ac4c5725d15127c983e67e373a211eb956a0f317305d02ff3e9b96d60ad`,
`test/helpers/secrets.ts` =
`fa5e16d1ff3453fc734e77731d4a5a30549ea55d172344f18fc6736f5e26a014`,
`web/src/main.tsx` = HEAD, `git status` чист). M6 доказывает главное: скан
читает **собранный** клиент, а не только исходники.

**Вердикт:** замечание **закрыто**: `npm test` запускает `SOFIA_TEST_BUILD=1
vitest run`, внутри — настоящий `vite build` и скан бандла с самопроверкой
шаблонов; `test:build` — сокращённый прогон того же файла; удаление флага или
шаблона краснит гейт.

## 5. Замечание 4. Ветка XHR и `fetch` в самогигиене

**Формулировка** — §1, строка 4 (цитата дословная).

**Состояние на HEAD.** `app/web/src/test/hygiene.test.ts` — 12 `it`, 164
строки, sha256 `cb7fcab44be60dc55d8bab8277e38e80d3f8cd1da231040740553fba173f95aa`;
гигиена — `app/web/src/test/hygiene.ts` (427 строк, sha256
`21e48e1a1f3119357a85c09d45d4f46ab65f7382d2b17927d7d9d4cf9e167601`),
подключается из `web/src/test/setup.ts:17-38`.

| Ветка | Тест (`hygiene.test.ts`) | Поведение | Реализация (`hygiene.ts`) |
| --- | --- | --- | --- |
| оставленный `setTimeout` | `:28-34` | `rejects.toThrow(/setTimeout/)`, счётчик 0 | `:77-91`, `:256-274` |
| оставленный `setInterval` | `:36-40` | `rejects.toThrow(/setInterval/)` | `:93-106`, `:266-273` |
| `console.error` | `:42-50` | `rejects.toThrow(/console\.error/)` | `:220-228`, `:401-403` |
| объект в `console.error` (диагностика) | `:52-60` | в сообщении есть `reason` | `:144-161` |
| фейковые таймеры после `vi.useRealTimers()` | `:62-68` | `rejects.toThrow(/фейковых/)` | `:203-215`, `:380-391` |
| подменённый `MediaRecorder` | `:82-88` | `rejects.toThrow(/MediaRecorder/)`, глобал возвращён | `:342-350` |
| **незакрытый `XMLHttpRequest`** | `:90-99` | `rejects.toThrow(/XMLHttpRequest/)`, `openRequests=0` | `:163-178`, `:318-331` |
| **подменённый `fetch`** | `:101-108` | `rejects.toThrow(/fetch/)`, оригинал возвращён | `:352-353` |
| `QueryClient` с кэшем | `:110-122` | кэш пуст после сброса, счётчики 0 (очистка, не throw) | `:374`, `api/query.ts:60-65` |
| исходная ошибка теста не маскируется | `:124-154` | stderr-отчёт, остатки сняты | `:289-305`, `:405-412` |

`QueryClient` — единственная ветка, где гейт **чистит**, а не бросает: для него
доказательство — пустой кэш после `resetTestHygiene()` (M8 ниже), а не throw;
формулировка «падает на QueryClient» относится к мутации, которая ломает
очистку.

**Базовый прогон:**

```
$ npx vitest run web/src/test/hygiene.test.ts
 ✓ |web| web/src/test/hygiene.test.ts (12 tests) 60ms
      Tests  12 passed (12)
   Duration  944ms
EXIT=0
```

**Мутации** (каждая — удаление одной проверки из `hygiene.ts`, затем возврат):

| M | Мутация | Результат |
| --- | --- | --- |
| M7 | удалить вызов `abortOpenRequests(failures)` (`hygiene.ts:395`) | `Tests 3 failed \| 9 passed (12)`, первым падает `падает на незакрытом XMLHttpRequest и обрывает его`; также ломаются проверки счётчиков — незакрытый XHR остаётся видимым |
| M8 | удалить вызов `resetAppQueryClients()` (`hygiene.ts:374`) | `Tests 1 failed \| 11 passed (12)` — `очищает QueryClient, созданный приложением` (кэш не пуст) |
| M9 | удалить `restoreGlobal("fetch", …)` + возврат `globalThis.fetch` (`hygiene.ts:352-353`) | `Tests 1 failed \| 11 passed (12)` — `возвращает подменённый fetch и падает на нём`, `AssertionError: promise resolved "undefined" instead of rejecting` |

После откатов sha256 `hygiene.ts` снова
`21e48e1a1f3119357a85c09d45d4f46ab65f7382d2b17927d7d9d4cf9e167601`, а
`hygiene.test.ts` — `cb7fcab4…`; `git status` не показывает изменений в `app/`.

**Вердикт:** замечание **закрыто**: self-тесты падают на незакрытом
`XMLHttpRequest`, на подменённом `fetch`, на таймерах, `MediaRecorder` и
`console.error`, а очистка `QueryClient` защищена мутацией; удаление проверки
XHR краснит тест.

## 6. Замечание 5. `ui-gates` и названия `it` — принятый компромисс

**Формулировка** — §1, строка 5 (цитата дословная).

**Что проверяет `ui-gates.test.tsx` (260 строк, sha256
`c1bcadf46d79853fc295a68b7b579cebd4a1d3e15e88250521b3ed02569d08b4`):**

- `:55-130` — таблица шести экранов (`SCREENS`): модуль компонента и файлы
  компонентных тестов; у «Правки» два модуля (`EditScreen`,
  `EditPreviewScreen`);
- `:158-170` — каждый экран объявлен (`export function …`) и покрыт тестом
  (≥ 3 `it` в файлах экрана);
- `:172-184` — **маркер сценария**: в названиях `it` обязаны встречаться
  подстроки состояний loading/empty/error/pending и русский текст. Это
  привязка к названиям, а не доказательство поведения;
- `:186-203` — названные `it` не пустые: в теле каждого `it` есть `expect(`,
  запрещены `it.skip`/`it.todo`/`it.only`/`describe.skip`/`describe.only`.
  Поэтому вторая половина замечания («не отличит реальный тест от пустого
  `it("…", () => {})`») **закрыта**: пустой `it` не проходит гейт;
- `:206-259` — `initData` не попадает в DOM, атрибуты и консоль на 7
  маршрутах.

**Доказательство поведения — экранные тесты** (гейт их не подменяет):
8 файлов, 115 `it`: `BooksScreen.test.tsx` 16, `ChaptersScreen.test.tsx` 14,
`ChapterScreen.test.tsx` 15, `DictationScreen.test.tsx` 20,
`DictationScreen.text.test.tsx` 10, `EditScreen.test.tsx` 16,
`EditPreviewScreen.test.tsx` 11, `ExportScreen.test.tsx` 13. Все проходят в
штатном прогоне (§9): `Tests 901 passed`; например, состояния из `SCREENS`
есть в названиях: `BooksScreen.test.tsx:184,220,318,475`,
`ChaptersScreen.test.tsx:285,333,379,412,792`,
`ChapterScreen.test.tsx:36,262,277,351,390`,
`DictationScreen.test.tsx:325,536`, `EditScreen.test.tsx:100,278,428`,
`EditPreviewScreen.test.tsx:299,312`, `ExportScreen.test.tsx:361,602,643,690`.

**Разделение в терминах ADR-030:** «маркер сценария» (подстрока названия `it`,
`:172-184`) ≠ «доказательство поведения» (рендер состояния и проверки в
экранных тестах, 115 `it`). Гейт не даёт потерять сценарий при переписывании
файла; поведение доказывается самими тестами. Привязка к названиям остаётся
**принятым долгом** ADR-030 п.1 и в T-031 не переделывалась.

**CSS-only 44×44 px / safe-area** — тоже долг ADR-030 (последствия):
`styles/tokens.test.ts:29-34` проверяет `--tap-min: 44px` и
`--safe-*: env(safe-area-inset-*)` в `tokens.css:45-52`; `:44-49` — что
`.screen` использует `var(--safe-*)` (`components.css:12-15`); `:51-55` —
`min-height: var(--tap-min)` у `.button`, `.field__control`, `.header__back`;
`:36-40` — `--content-min: 320px`/`--content-max: 430px` и `max-width`
(`components.css:8`). Рантайма (computed layout, реальный вьюпорт 320–430 px,
физический размер кнопки) нет — это зафиксировано как долг, а не как
доказанное поведение.

**Вердикт:** замечание — **принятый компромисс** (ADR-030 п.1, маркер
сценария), не переделывался; часть про пустой `it` закрыта требованием
`expect(` в теле; CSS-only 44×44/safe-area — отдельный долг ADR-030.

## 7. Все 7 критериев T-018: доказательство и отметка

`[x]` ставился только там, где доказательство прямое (файл/тест/команда).
T-018 до этой задачи — `0/7` (факт `081`); после проверки — `7/7`.

| № | Критерий T-018 | Прямое доказательство | Вердикт |
| --- | --- | --- | --- |
| 1 | Vitest-проект `web` (jsdom + Testing Library) в `npm test`; шесть экранов, состояния loading/empty/error/pending, русские тексты | `vitest.config.ts:100-111` (project `web`, `environment: "jsdom"`, `setupFiles`, include); `package.json:17`; `ui-gates.test.tsx:55-130` (шесть экранов), `:172-184` (состояния), `:186-203` (тело с `expect`, без skip); 8 экранных файлов / 115 `it`; прогон: `✓ \|web\| …` 27 файлов, `environment` 13.23s, `Tests 901 passed` | `[x]` |
| 2 | light/dark тема из `themeParams`, safe-area, 44×44 px, mobile-first 320–430 px | тема и safe-area — рантайм: `telegram/context.test.tsx:52-82` (`data-theme`, `meta[theme-color]`), `:84-109` (safe-area из адаптера), `telegram/adapter.test.ts:149-190` (палитра из `bg_color` по яркости, `colorScheme` важнее); **44×44 px, safe-area в вёрстке и 320–430 px — на уровне CSS-деклараций**: `styles/tokens.test.ts:29-40,44-55`, `styles/tokens.css:45-52`, `styles/components.css:8,12-15,28,36-37,69-70`. Рантайм-измерения computed-стилей/вьюпорта нет — долг ADR-030 | `[x]` (CSS-уровень, см. §6) |
| 3 | Запрет `innerHTML`/`dangerouslySetInnerHTML`; Telegram SDK только в `web/src/telegram/`; `initData` не в DOM, логах и бандле | `web-build.test.ts:150-156` (единственный читатель `window.Telegram.WebApp` — `telegram/adapter.ts`), `:158-166` (нет SDK), `:168-175` (нет `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`), `:281-294` (бандл: нет `initData`), `:296-309` (`X-Telegram-Init-Data`, одно чтение `WebApp`); `ui-gates.test.tsx:206-259` (DOM/атрибуты/консоль, 7 маршрутов); `web/src/test/e2e-main.test.tsx:324-342` (логи сервера/сервисов не содержат `initData`, имя, username, `telegram_id`, текст) | `[x]` |
| 4 | `npm run build` собирает backend и UI; `npm run lint` — оба tsconfig; `npm test` без сети, токенов и `.env` | `package.json:13-20` (`build` = `build:backend` + `build:web`, `lint` = `tsc --noEmit` + `tsc -p web/tsconfig.json`, `test` с `SOFIA_TEST_BUILD=1`); прогоны: build `EXIT=0` (tsc + copy-migrations + `vite build`, 125 modules), lint `EXIT=0`, `npm test` `EXIT=0` под `env -u TELEGRAM_BOT_TOKEN -u GEMINI_API_KEY -u GROQ_API_KEY -u DATABASE_URL` и с перехватом внешней сети (§9); `.env` читает только composition root `src/index.ts` → `src/env-file.ts:11-20`, тесты его не импортируют (`grep` пуст) | `[x]` |
| 5 | Сборка сканируется на имена секретных env и значения `TELEGRAM_BOT_TOKEN`/`GEMINI_API_KEY`/`GROQ_API_KEY`/`DATABASE_URL`; совпадений нет | `web-build.test.ts:34-51` (ленивое чтение env, имена + шаблоны значений), `:177-187` (исходники), `:281-294` (бандл), `:189-199` (самопроверка шаблонов); `test/helpers/secrets.ts:18-23,31-38`; мутации M5 (ослабленный шаблон → red) и M6 (подложенный фиктивный токен → red и в исходниках, и в собранном клиенте) | `[x]` |
| 6 | Тесты не оставляют таймеров, XHR/`MediaRecorder` и `QueryClient`; `console.error` не считается успехом | `web/src/test/setup.ts:17-38` (repo-wide `afterEach`/`afterAll`); `web/src/test/hygiene.ts:163-178` (XHR), `:318-331` (обрыв и сообщение), `:333-354` (возврат XHR/`MediaRecorder`/`fetch`), `:380-403` (таймеры, консоль); `hygiene.test.ts:28-163` (12 self-тестов, §5); полный прогон зелёный — значит ни один UI-тест не оставил остатков | `[x]` |
| 7 | `docs.test.ts` обновлён под `build:web`/`dev:web` и пути `web/`, не привязан к точным фразам README | `docs.test.ts:106-128` (скрипты `build:web`/`dev:web`), `:140-155` (`web/`, `web/src/telegram/adapter.ts`, `web/dist`, `TMA_STATIC_DIR`), `:157-163` (пути существуют), `:130-138` (каждый `npm run` из доков есть в `package.json`); контракт вместо прозы: env-ключи `:166-177`, маршруты/схемы `:388-521`, 15 групп T-017 `:188-499`; мутации M1–M3 (§3) | `[x]` |

Чекбоксы T-018 в `specs/003-tma/tasks.md` отмечены `[x]` по этой таблице;
статус задачи (`done`) не менялся.

## 8. Критерии T-031 (свои) — по факту

| № | Критерий T-031 | Доказательство | Отметка |
| --- | --- | --- | --- |
| 1 | Замечание №2 проверено на HEAD: 15 групп, контракт, 3 мутации README | §3: `test/docs.test.ts` 616 строк / 33 `it`, таблица 15 групп с `file:line`, прогон 33 passed, M1–M3 | `[x]` |
| 2 | Замечание №3 проверено на реальном `package.json`; удаление флага/шаблона краснит гейт | §4: `package.json:17-18`, `vitest.config.ts:113-125`, `web-build.test.ts:237-309`, 14 tests в `npm test`, M4–M6 | `[x]` |
| 3 | Замечание №4 проверено самопроверкой; мутация XHR краснит тест | §5: `hygiene.test.ts` 12 tests, XHR `:90-99`, `fetch` `:101-108`, M7–M9 | `[x]` |
| 4 | Замечание №1 — правка оркестратора, не diff реализации; в diff задачи только тесты/evidence/чекбоксы | §2: `git status`/`git diff`, T-018 в `## Бэклог`, `git diff --stat -- app` пуст | `[x]` |
| 5 | Компромисс №5 зафиксирован как долг ADR-030 п.1; CSS-only 44×44/safe-area — тоже долг | §6: `ui-gates.test.tsx:172-203` (маркер), 115 `it` поведения, `tokens.test.ts` (CSS-only) | `[x]` |
| 6 | 7 критериев T-018 сопоставлены; `[x]` только по прямому доказательству; критерий 2 поясняет CSS-уровень; свои критерии отмечены | §7 (таблица 7/7), §8 (эта таблица), чекбоксы в `tasks.md` | `[x]` |
| 7 | Evidence содержит таблицу пяти замечаний, `file:line`, мутации и полные логи; добавлен `git add -N`; без секретов | этот файл (§1, §3–§5, Приложения A–D); `git status` показывает `A` приложения (§10) | `[x]` |
| 8 | `npm test`/`lint`/`build` зелёные на финальном дереве; изменения ограничены | §9 (логи), §10 (diffstat, `app/` без изменений) | `[x]` |

## 9. Гейты на финальном дереве

**Окружение:** Node v24.22.3, `app/`; токены сняты:
`env -u TELEGRAM_BOT_TOKEN -u GEMINI_API_KEY -u GROQ_API_KEY -u DATABASE_URL -u
TEST_DATABASE_URL`. Внешняя сеть перехвачена preload-скриптом
`--require /tmp/no-external-net.cjs` (Приложение D): `net.Socket.prototype.
connect` и `dns.lookup` бросают на внешний хост, разрешены loopback и unix-
сокеты. В этой среде внешняя сеть доступна (`fetch("https://registry.npmjs.org
/-/ping")` → `net-ok 200`), поэтому зелёный прогон **под перехватом** —
динамическое доказательство, что тесты не ходят наружу.

`npm test` (полный лог — Приложение A):

```
 Test Files  82 passed | 3 skipped (85)
      Tests  901 passed | 5 skipped (906)
   Duration  78.91s (transform 1.77s, setup 4.58s, import 7.56s, tests 88.95s, environment 13.23s)
EXIT=0
real 1m19.301s
```

Пропуски (не доказательство, а opt-in): `test/deploy-tools.test.ts` — 1 тест
(`SOFIA_DEPLOY_TOOLS=1`), `api-requests-live.test.ts` 1,
`edit-transaction-live.test.ts` 2, `migrate-live.test.ts` 1 — live-тесты без
`TEST_DATABASE_URL`. К T-018/T-031 они не относятся: скан бандла
(`|build| test/web-build.test.ts (14 tests)`) исполнялся, skips в нём — 0.
В логе нет `Test timed out`, «Гигиена теста не выполнена» и `console.error`
(`grep -cE "Test timed out|Гигиена теста не выполнена|console\.error"` → `0`).

`npm run lint` (Приложение B): `tsc --noEmit && tsc -p web/tsconfig.json`,
`EXIT=0`, `real 0m4.646s`.

`npm run build` (Приложение C): `build:backend` (`tsc -p tsconfig.build.json` +
`copy-migrations`) и `build:web` (`vite build web`, 125 модулей,
`built in 850ms`), `EXIT=0`, `real 0m2.792s`.

**`.env`:** файл `app/.env` в рабочем каталоге существует (0600), но его
читает только composition root: `src/index.ts:18` импортирует
`loadDotEnvFile` из `src/env-file.ts:11-20`; ни один тест не импортирует
`src/index.ts` (`grep -rn 'src/index' test web/src` пуст), поэтому прогон от
`.env` не зависит. Значения `.env` в evidence и логи не попадают.

## 10. Границы, sha256 и отсутствие секретов

**Состав изменений T-031** (`git add -N` для evidence, чтобы он был виден в
diffstat):

- `specs/inbox/evidence/2026-12-13-cycle26-review2-closure.md` — этот файл
  (новый, `git add -N`);
- `specs/003-tma/tasks.md` — отметки чекбоксов T-018 (7) и T-031 (8);
  оркестраторский блок T-031 и удаление `D-001` были в рабочем дереве до
  начала работы и разработчиком не создавались/не откатывались (§2);
- `app/` — без изменений: `git diff --stat -- app` пуст, продуктовый код,
  тесты, миграции не тронуты; `app/test/` и `app/web/src/test/` править не
  потребовалось (все проверки на HEAD уже соответствуют замечаниям).

```
$ git status --porcelain
 M specs/003-tma/tasks.md
 D specs/inbox/D-001-zamecania-revu-cikla-26.md
 A specs/inbox/evidence/2026-12-13-cycle26-review2-closure.md

$ git diff --stat
 specs/003-tma/tasks.md                             |  47 +-
 specs/inbox/D-001-zamecania-revu-cikla-26.md       |  69 --
 .../evidence/2026-12-13-cycle26-review2-closure.md | 714 +++++++++++++++++++++
 3 files changed, 754 insertions(+), 76 deletions(-)

$ git diff --stat -- app
(пусто)
```

`A` в `git status` — это `git add -N`: файл в индексе как intent-to-add и не
остаётся untracked. Удаление `D-001` и блок T-031 в `tasks.md` — оркестраторские
правки, существовавшие до начала сессии (§2); отметки чекбоксов — единственная
правка разработчика в `tasks.md` (7 у T-018 и 8 у T-031).

**sha256 файлов, на которых получены зелёные гейты** (не менялись; после
мутаций восстановлены и сверены):

| Файл | sha256 |
| --- | --- |
| `app/README.md` | `24901b767cc65158b36ad020834c1f5b038e478a0a0af8a5efe5e7396b6cb54c` |
| `app/package.json` | `08da6ac4c5725d15127c983e67e373a211eb956a0f317305d02ff3e9b96d60ad` |
| `app/test/docs.test.ts` | `ef8d5bb51a02f876eb03f411240511636e323b48ab91957dd65f1d8b57d4b9c8` |
| `app/test/web-build.test.ts` | `fc408cdfa94b715c211f12c074d937112d6dd4fef6bbf5ffc7d4223042e8e461` |
| `app/test/helpers/secrets.ts` | `fa5e16d1ff3453fc734e77731d4a5a30549ea55d172344f18fc6736f5e26a014` |
| `app/web/src/test/hygiene.ts` | `21e48e1a1f3119357a85c09d45d4f46ab65f7382d2b17927d7d9d4cf9e167601` |
| `app/web/src/test/hygiene.test.ts` | `cb7fcab44be60dc55d8bab8277e38e80d3f8cd1da231040740553fba173f95aa` |
| `app/web/src/test/ui-gates.test.tsx` | `c1bcadf46d79853fc295a68b7b579cebd4a1d3e15e88250521b3ed02569d08b4` |
| `app/web/src/styles/tokens.test.ts` | не менялся (HEAD) |
| `app/web/src/test/e2e-main.test.tsx` | не менялся (HEAD) |

**Защищённые пути** (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`)
не тронуты; коммитов не делал; статусы задач не менял (`T-018` — `done`,
`T-031` — `pending`, как было). `specs/*/spec.md`, `plan.md` не тронуты.

**Секреты:** в evidence нет токенов, ключей, `initData`, строк подключения,
текстов рукописей и персональных данных — только имена переменных, имена
шаблонов и фиктивные образцы формата без значений. Проверка (значение — только
символы после `=`/`@`, имена и регэкспы не считаются секретом):

```
$ grep -nE 'TELEGRAM_BOT_TOKEN=[A-Za-z0-9]|GEMINI_API_KEY=[A-Za-z0-9]|GROQ_API_KEY=[A-Za-z0-9]|postgres(ql)?://[^][ :]+:[^][ :]+@|auth_date=[0-9]|query_id=[A-Za-z0-9]|-----BEGIN [A-Z ]*PRIVATE KEY' specs/inbox/evidence/2026-12-13-cycle26-review2-closure.md
EXIT:1   # совпадений нет
```

## Приложение A. Полный лог `SOFIA_TEST_BUILD=1 npm test` (финальный прогон)

```
> sofia-book-writer@0.49.0 test
> SOFIA_TEST_BUILD=1 vitest run


 RUN  v4.1.12 /workspace/app

 ✓ |node| test/test-timeouts-hygiene.test.ts (1 test) 3579ms
     ✓ сохраняет исходную причину и не добавляет вторичную ошибку гигиены  3579ms
 ✓ |node| test/owner-isolation.test.ts (17 tests) 1208ms
 ✓ |node| test/api-isolation-matrix.test.ts (12 tests) 978ms
 ✓ |node| test/api-chapters.test.ts (27 tests) 736ms
 ✓ |node| test/api-dictation.test.ts (17 tests) 648ms
 ✓ |node| test/edit-undo.test.ts (12 tests) 630ms
 ✓ |node| test/deploy-tools.test.ts (14 tests | 1 skipped) 666ms
     ✓ SIGTERM без ответа добивается SIGKILL, процесс не остаётся висеть  413ms
 ✓ |node| test/api-edits.test.ts (17 tests) 593ms
 ✓ |node| test/latency.test.ts (8 tests) 619ms
 ✓ |node| test/migrate-command.test.ts (3 tests) 588ms
 ✓ |node| test/shutdown.test.ts (6 tests) 621ms
     ✓ npm run dev-процесс закрывается по SIGTERM с кодом 0  339ms
 ✓ |node| test/api-edit-decisions.test.ts (12 tests) 537ms
 ✓ |node| test/api-export.test.ts (15 tests) 517ms
 ✓ |node| test/api-security.test.ts (4 tests) 478ms
 ✓ |node| test/api-books.test.ts (21 tests) 495ms
 ✓ |node| test/edits.test.ts (12 tests) 395ms
 ✓ |node| test/api-chapter-text.test.ts (10 tests) 330ms
 ✓ |node| test/chapters.test.ts (14 tests) 304ms
 ✓ |node| test/pending-dictation.test.ts (10 tests) 268ms
 ✓ |node| test/dictation.test.ts (9 tests) 240ms
 ✓ |node| test/api-idempotency.test.ts (12 tests) 222ms
 ✓ |node| test/audio-intake.test.ts (13 tests) 221ms
 ✓ |node| test/export-docx.test.ts (12 tests) 180ms
 ✓ |node| test/e2e.test.ts (1 test) 188ms
 ✓ |node| test/router.test.ts (14 tests) 193ms
 ✓ |node| test/http-server.test.ts (20 tests) 218ms
 ✓ |node| test/api-session.test.ts (11 tests) 171ms
 ✓ |node| test/export.test.ts (14 tests) 167ms
 ✓ |node| test/api-requests.test.ts (9 tests) 149ms
 ✓ |node| test/api-body.test.ts (13 tests) 151ms
 ✓ |node| test/books.test.ts (8 tests) 124ms
 ✓ |node| test/http-hygiene.test.ts (5 tests) 136ms
 ✓ |node| test/migrations.test.ts (15 tests) 121ms
 ✓ |node| test/retention.test.ts (8 tests) 121ms
 ✓ |node| test/schema-isolation.test.ts (7 tests) 117ms
 ✓ |node| test/authors.test.ts (6 tests) 78ms
 ✓ |node| test/readiness.test.ts (4 tests) 59ms
 ✓ |node| test/telegram-adapter.test.ts (12 tests) 58ms
 ✓ |node| test/asr-adapter.test.ts (32 tests) 48ms
 ✓ |node| test/llm-adapter.test.ts (23 tests) 35ms
 ✓ |node| test/health.test.ts (7 tests) 26ms
 ✓ |node| test/docs.test.ts (33 tests) 15ms
 ✓ |node| test/deploy-config.test.ts (35 tests) 16ms
 ✓ |node| test/telegram-messaging.test.ts (9 tests) 13ms
 ✓ |node| test/config.test.ts (20 tests) 9ms
 ✓ |node| test/edit-plan.test.ts (22 tests) 6ms
 ✓ |node| test/init-data.test.ts (14 tests) 4ms
 ✓ |node| test/edit-preview.test.ts (10 tests) 4ms
 ✓ |node| test/repository-ports.test.ts (6 tests) 3ms
 ✓ |node| test/db-pool.test.ts (5 tests) 3ms
 ✓ |node| test/word-count.test.ts (5 tests) 2ms
 ✓ |node| test/validation-text-parity.test.ts (4 tests) 2ms
 ✓ |node| test/startup.test.ts (3 tests) 2ms
 ↓ |node| test/api-requests-live.test.ts (1 test | 1 skipped)
 ↓ |node| test/edit-transaction-live.test.ts (2 tests | 2 skipped)
 ↓ |node| test/migrate-live.test.ts (1 test | 1 skipped)
 ✓ |node| test/test-timeouts.test.ts (7 tests) 60646ms
     ✓ основные лимиты 60 с и 30 с обрывают зависший тест, а не пропускают его  60642ms
 ✓ |web| web/src/screens/ExportScreen.test.tsx (13 tests) 802ms
 ✓ |web| web/src/test/e2e-main.test.tsx (2 tests) 1287ms
     ✓ создаёт книгу и главы, диктует голосом и текстом, правит, отменяет и экспортирует  1097ms
 ✓ |web| web/src/screens/EditScreen.test.tsx (16 tests) 862ms
 ✓ |web| web/src/screens/ChaptersScreen.test.tsx (14 tests) 733ms
 ✓ |web| web/src/screens/DictationScreen.test.tsx (20 tests) 813ms
 ✓ |web| web/src/screens/DictationScreen.text.test.tsx (10 tests) 862ms
 ✓ |web| web/src/screens/BooksScreen.test.tsx (16 tests) 707ms
 ✓ |web| web/src/test/e2e-edits.test.tsx (2 tests) 599ms
     ✓ голосовая правка показывает summary и фрагмент, «Применить» меняет текст, /undo возвращает before_text  380ms
 ✓ |web| web/src/test/e2e-isolation.test.tsx (1 test) 591ms
     ✓ не видит и не меняет книги, главы, правки, pending и экспорт первого; поддельные id дают «Не найдено.»  590ms
 ✓ |web| web/src/test/e2e-dictation.test.tsx (2 tests) 502ms
     ✓ голосовое в боте без активной главы сохраняется в pending и применяется в TMA один раз  331ms
 ✓ |web| web/src/screens/ChapterScreen.test.tsx (15 tests) 488ms
 ✓ |web| web/src/test/e2e-bot.test.tsx (1 test) 469ms
     ✓ новый /start и голосовой fallback не дублируют TMA, а старый callback не меняет данные  468ms
 ✓ |web| web/src/screens/EditPreviewScreen.test.tsx (11 tests) 356ms
 ✓ |web| web/src/routes.test.tsx (10 tests) 292ms
 ✓ |web| web/src/components/components.test.tsx (7 tests) 168ms
 ✓ |web| web/src/test/ui-gates.test.tsx (4 tests) 99ms
 ✓ |web| web/src/App.test.tsx (2 tests) 124ms
 ✓ |web| web/src/lib/edit-chapter.test.ts (5 tests) 19ms
 ✓ |web| web/src/test/hygiene.test.ts (12 tests) 51ms
 ✓ |web| web/src/api/client.test.ts (11 tests) 28ms
 ✓ |web| web/src/telegram/context.test.tsx (4 tests) 31ms
 ✓ |web| web/src/telegram/adapter.test.ts (10 tests) 22ms
 ✓ |web| web/src/lib/validation.test.ts (12 tests) 24ms
 ✓ |web| web/src/api/upload.test.ts (7 tests) 21ms
 ✓ |web| web/src/media/recorder.test.ts (10 tests) 25ms
 ✓ |web| web/src/lib/words.test.ts (2 tests) 7ms
 ✓ |web| web/src/styles/tokens.test.ts (9 tests) 20ms
 ✓ |build| test/web-build.test.ts (14 tests) 1014ms

 Test Files  82 passed | 3 skipped (85)
      Tests  901 passed | 5 skipped (906)
   Start at  22:38:05
   Duration  78.91s (transform 1.77s, setup 4.58s, import 7.56s, tests 88.95s, environment 13.23s)


real	1m19.301s
user	0m56.946s
sys	0m8.242s
EXIT:0
```

## Приложение B. `npm run lint`

```
> sofia-book-writer@0.49.0 lint
> tsc --noEmit && tsc -p web/tsconfig.json


real	0m4.646s
user	0m8.897s
sys	0m0.856s
EXIT:0
```

## Приложение C. `npm run build`

```
> sofia-book-writer@0.49.0 build
> npm run build:backend && npm run build:web

> sofia-book-writer@0.49.0 build:backend
> tsc -p tsconfig.build.json && node scripts/copy-migrations.mjs

> sofia-book-writer@0.49.0 build:web
> vite build web

vite v7.3.8 building client environment for production...
transforming...
✓ 125 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                   0.83 kB │ gzip:   0.53 kB
dist/assets/index-Cgv7JWmW.css   15.05 kB │ gzip:   2.70 kB
dist/assets/index-BwoQEFjW.js   427.02 kB │ gzip: 131.26 kB
✓ built in 850ms

real	0m2.792s
user	0m5.167s
sys	0m0.471s
EXIT:0
```

## Приложение D. Перехват внешней сети (динамическое доказательство «без сети»)

`/tmp/no-external-net.cjs` (вне репозитория, только для прогона):

```js
const net = require("node:net");
const dns = require("node:dns");
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"]);
const originalConnect = net.Socket.prototype.connect;
function allowHost(host) {
  return host === undefined || host === null || LOOPBACK.has(String(host));
}
net.Socket.prototype.connect = function connect(...args) {
  const first = args[0];
  let host;
  if (typeof first === "object" && first !== null) {
    if (first.path !== undefined) return originalConnect.apply(this, args);
    host = first.host;
  } else if (typeof first === "number") {
    host = typeof args[1] === "string" ? args[1] : undefined;
  }
  if (!allowHost(host)) {
    throw new Error(`[no-external-net] blocked TCP connect to ${String(host)}`);
  }
  return originalConnect.apply(this, args);
};
const originalLookup = dns.lookup;
dns.lookup = function lookup(hostname, ...rest) {
  if (!allowHost(hostname)) {
    const callback = rest[rest.length - 1];
    const error = new Error(`[no-external-net] blocked DNS lookup ${String(hostname)}`);
    if (typeof callback === "function") {
      process.nextTick(() => callback(error));
      return undefined;
    }
    throw error;
  }
  return originalLookup.call(this, hostname, ...rest);
};
```

Контроль доступности внешней сети в этой среде (перехват не подключён):

```
$ timeout 6 node -e 'fetch("https://registry.npmjs.org/-/ping").then(r=>console.log("net-ok",r.status)).catch(e=>console.log("net-fail",e.cause?.code||e.name,e.message))'
net-ok 200
EXIT=0
```

Полный прогон с перехватом (Приложение A и §9) остался зелёным: 901 passed /
5 skipped (906), `EXIT=0` — значит ни один тест не обращался к внешнему
адресу. Ограничение метода: перехват на уровне `net.Socket.prototype.connect`
и `dns.lookup`; тесты, использующие `dgram` или уже открытый внешний сокет, он
не поймал бы — таких тестов в наборе нет (e2e ходит только на loopback,
адаптеры ASR/LLM/Telegram — фейки).
