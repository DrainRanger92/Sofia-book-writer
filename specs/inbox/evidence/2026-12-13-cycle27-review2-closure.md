# Закрытие замечаний ревью №2 цикла 27 по T-019 и T-026 (T-027)

- **Дата проверки:** 2026-12-13, 15:42–15:57 UTC. Все прогоны и цитаты ниже —
  из сохранённых логов этого интервала (Приложения A–D); ничего не додумано.
- **Задача:** `specs/003-tma/tasks.md` → T-027 «Закрыть замечания ревью №2
  цикла 27 по T-019 и T-026».
- **База сравнения:** `ce3c93e` («цикл 26 — T-018»), коммит цикла 27 —
  `154be64` («цикл 27 — T-026, T-019»); на момент проверки HEAD — `bc1d677`
  («цикл 32 — T-025»), рабочая копия отличалась только `app/test/` (правки
  T-027) и `specs/003-tma/tasks.md` (правка оркестратора — добавлен T-027,
  разработчик её не менял).
- **Источники замечаний.** Третьего ревью не было, `D-002` остался без списка,
  поэтому список восстановлен из финального сообщения ревью №2 (сессия
  `session-74720392-b988-4696-b4dc-3a4a242d5b0e`, 5,83M / 57 шагов / 93
  инструмента, `VERDICT: ISSUES`, 5 замечаний) и факта
  `app/memory/facts/058-estimate-test-infra-two-tasks-73m.md`. Правки фикса №2 —
  сессия `session-4c3e2cff-0dab-4df5-963b-335e850ccffd` (10,53M / 82/95).
- **Среда:** Node v24.22.3, npm 11.19.1, Linux, каталог `app/`; `pg-mem`,
  loopback и фейковые ASR/LLM/Telegram, без сети, токенов и `.env`.
- **Итог:** 5/5 замечаний закрыты и подтверждены независимой проверкой по коду и
  прогонам. Три замечания (границы T-026, лимит 20 МБ, основные лимиты
  таймаутов) были закрыты ещё фиксом №2 — ниже доказательство, кода не
  потребовалось. Два замечания (второй проход матрицы и устаревший `ALICE_TEXT`)
  требовали не только правки, но и защиты от «тихого отката»: в T-027 добавлены
  самопроверки, которые краснеют при удалении второго прохода и при подстановке
  исходной константы (разделы 2–3). Продуктовый код, миграции, `specs/` (кроме
  этого файла) и защищённые пути не изменены; `npm test` зелёный (880 passed /
  4 skipped), `npm run lint` зелёный.

## Состав изменений T-027

```
$ git diff --stat -- app/test
 app/test/api-isolation-matrix.test.ts | 31 +++++++++++++++++++++++++++++++
 app/test/api-security.test.ts         | 29 +++++++++++++++++++++++++++++
 2 files changed, 60 insertions(+)
```

- `app/test/api-isolation-matrix.test.ts` — учёт исполненных проходов матрицы
  (`EXECUTED_PASSES`, строки 45–51, 200–203) и проверка покрытия «оба
  направления + все маршруты» (строки 243–259).
- `app/test/api-security.test.ts` — самопроверка списка запрещённых маркеров
  логов (строки 483–511).
- Остальные файлы не менялись; `sha256` финальных файлов, на которых получены
  зелёные гейты:
  - `d47e5d1e986830692e29c2e8c1e576401bd1e87a006776a3d0efe496860728be`
    (`api-isolation-matrix.test.ts`);
  - `7dd5d3d0be2e6163ad6f5b3b7dc744cc6f49f6c53ec90475b2681b5af8e78f58`
    (`api-security.test.ts`).

## Замечание 1. Границы T-026: в диффе были `specs/` и `app/AGENTS.md`

**Формулировка ревью №2:** «В diff изменены `specs/003-tma/tasks.md` …,
`specs/inbox/D-001-…` (+6 строк), а также `app/AGENTS.md` (+10 строк). T-026
разрешает изменения только в `app/vitest.config.ts`, `app/test/`,
`app/web/src/**/*.test.ts(x)` и `app/web/src/test/`; `specs/` и `app/AGENTS.md`
в этот список не входят. Если это оркестраторские правки, их нужно отделить от
diff реализации».

**Проверка (полный вывод — Приложение E):**

```
$ git diff --stat ce3c93e 154be64 -- app/AGENTS.md
(пусто — файл в коммите цикла 27 не менялся)

$ git diff --name-only ce3c93e 154be64 -- app/src app/db app/scripts
(пусто — продуктового кода, миграций и скриптов в диффе нет)

$ git log --oneline 154be64..HEAD -- app/AGENTS.md
bc1d677 feat(app): цикл 32 — T-025
34451e4 feat(app): цикл 30 — T-022
df2fdd8 feat(app): цикл 28 — T-020

$ git diff --stat ce3c93e 154be64 -- specs/
 specs/003-tma/tasks.md                       | 58 +++++++++++++++-------
 specs/inbox/D-001-zamecania-revu-cikla-26.md |  6 +++
 specs/inbox/D-002-zamecania-revu-cikla-27.md |  9 +++++
```

**Доказательство.** В коммите цикла 27 `app/AGENTS.md` отсутствует в диффе:
фикс №2 откатил его к `ce3c93e`, и `git diff ce3c93e 154be64 -- app/AGENTS.md`
пуст. Изменения `app/AGENTS.md` на HEAD пришли из циклов 28, 30 и 32
(T-020/T-022/T-025) — это чужие задачи, а не diff T-026. Правки `specs/` в
коммите 154be64 — только перенос/статусы задач в `tasks.md` и черновики
`D-001`/`D-002`, то есть работа оркестратора; в рабочем дереве
`specs/003-tma/tasks.md` изменён оркестратором ещё до начала T-027
(`git status` до работы: только `M specs/003-tma/tasks.md`). Критерий #5 T-026
(«изменения ограничены …; продуктовый код, миграции, `specs/` и защищённые
пути не изменены») выполнен в границах диффа T-026.

**Статус: закрыто, изменений кода не потребовалось.**

## Замечание 2. Матрица изоляции ходила только от Alice

**Формулировка ревью №2:** «Авторы создаются как Alice и Bob, но все API-вызовы
идут с `telegramId: ALICE`… Bob используется только как владелец чужих
объектов. Нужен симметричный проход с `telegramId: BOB` и `markersOf(alice)`».

**Проверка по коду.** В `app/test/api-isolation-matrix.test.ts` два независимых
прохода: `expectForeignMatrix(current, ALICE, bob)` (строка 235) и
`expectForeignMatrix(current, BOB, alice)` (строка 240). Общий проход
(строки 192–231) для каждого из 13 маршрутов `matrixRoutes(foreign)`:

- подставляет три варианта id (чужой, случайный UUID, не-UUID) и требует
  одинаковый `404 not_found` без маркеров чужого автора
  (`markersOf(foreign)`, строки 197, 224);
- снимает `snapshot(app)` по 11 таблицам до и после каждого запроса и требует
  равенства (строки 212, 220);
- в конце сверяет снимок с исходным и проверяет, что ни файла экспорта, ни
  сообщения в чат отказ не создал (строки 227–230).

Чего не хватало до T-027: удаление второго прохода оставляло файл **зелёным**
(проверено: `Tests 10 passed`), то есть критерий «удаление второго прохода
делает тест красным» не выполнялся. В T-027 добавлен учёт фактически
исполненных направлений и маршрутов (`EXECUTED_PASSES`, строки 45–51, 200–203)
и проверка покрытия (строки 243–259): она требует ровно два направления
(`ALICE→BOB`, `BOB→ALICE`) и полный набор из 13 маршрутов в каждом.

**Мутация (Приложение D).** Второй проход удалён, файл прогнан:

```
 ❯ |node| test/api-isolation-matrix.test.ts (11 tests | 1 failed) 852ms
 FAIL  … > матрица: покрытие — оба направления и все маршруты исполнены (T-027)
AssertionError: expected [ '850001→850002' ] to deeply equal [ '850001→850002', '850002→850001' ]
…
 Test Files  1 failed (1)
      Tests  1 failed | 10 passed (11)
```

После возврата второго прохода — `Tests 12 passed (12)`. Файл восстановлен
побайтово (sha256 совпал с версией зелёного полного прогона).

**Статус: закрыто (добавлена самопроверка).**

## Замечание 3. В проверке логов использовался устаревший `ALICE_TEXT`

**Формулировка ревью №2:** «В `api-security.test.ts` в `forbidden` подставлен
исходный `ALICE_TEXT`, хотя `seedAuthor` применяет правку и меняет текст на
`alice.text`… Утечка актуального текста Алисы, результата фейкового ASR,
её `audioPath` или summary этим тестом не ловится».

**Проверка по коду.** `app/test/api-security.test.ts:470–482` собирает
`forbidden` из `...markersOf(alice)` и `...markersOf(bob)`; `markersOf`
(`app/test/helpers/api-isolation.ts:381–398`) включает актуальные
`seeded.text` (текст после применённой правки), заголовки книги и глав,
`pendingText`, `editSummary`, `audioPath` и все id. Дополнительно в списке:
`DICTATION_ASR_TEXT` — тот же текст, что возвращает фейковый ASR
(строка 474; константа используется фейком в
`app/test/helpers/api-isolation.ts:438`), фактический `preview.summary` из
ответа предпросмотра (строка 476, `previewBody.summary`), текст диктовки,
инструкция, `aliceInitData`/`bobInitData` и все `Idempotency-Key`
(`keys`, строки 352, 479). Отдельно проверяется, что в логах нет имён заголовков
`x-telegram-init-data` и `idempotency-key` (строки 512–513).

В T-027 добавлена самопроверка (строки 483–511), которая не даёт вернуть
исходную константу:

- `alice.text` после применённой правки не равен `ALICE_TEXT` (строка 488);
- `expectNoMarkers(«лог ${alice.text}», [ALICE_TEXT])` не бросает — то есть
  устаревшая константа утечку актуального текста **не ловит** (строки 489–491);
- каждый обязательный маркер (`alice.text`, `bob.text`, pending, `editSummary`,
  `audioPath`, `DICTATION_ASR_TEXT`, `preview.summary`, `dictationText`,
  `initData`, ключи) обязан присутствовать в `forbidden` (строки 492–509);
- `forbidden` не содержит `ALICE_TEXT` (строка 510).

**Мутация (Приложение D).** В `forbidden` подставлен `ALICE_TEXT` вместо
`...markersOf(alice)`:

```
 ❯ |node| test/api-security.test.ts (4 tests | 1 failed) 455ms
 FAIL  … > логи успешных и ошибочных запросов не содержат данных автора
AssertionError: Первый абзац АЛИСА-ТЕКСТ-СЕКРЕТ.

Изменённый абзац Алисы.: expected [ …(31) ] to include …
 Test Files  1 failed (1)
      Tests  1 failed | 3 passed (4)
```

После возврата `...markersOf(alice)` — `Tests 4 passed (4)`; sha256 файла
совпал с версией зелёного полного прогона.

**Статус: закрыто (добавлена самопроверка).**

## Замечание 4. Лимит аудио 20 МБ был подменён на 1 КиБ

**Формулировка ревью №2:** «`TMA_AUDIO_MAX_BYTES` уменьшен до 1024 байт;
сценарий «аудио > 20 МБ — 413» остаётся только в старом
`api-dictation.test.ts`».

**Проверка по коду.** В `app/test/api-security.test.ts:231–346` сохранён
быстрый прогон с лимитом 1 КиБ (`start({ audioMaxBytes: 1_024 })`, строка 238:
JSON > 64 КиБ, аудио 1 025 байт, длительность 601/0 с, MIME, отсутствие
заголовка), а затем поднимается **второй сервер с настоящей конфигурацией**
(`const wide = await start()`, строка 283):

- `expect(defaultLimit).toBe(20_000_000)` — реальное значение
  `tmaAudioMaxBytes` из `src/config.ts` (строка 285);
- тело ровно `20_000_001` байт (`defaultLimit + 1`, строка 290) даёт `413` с
  конвертом `payload_too_large` (строка 294, `PAYLOAD_TOO_LARGE_BODY`);
- после отказов: каталог `.part`-файлов пуст (`readdir(dirs.uploadDir)`,
  строка 333), in-memory аудиохранилище пусто у обоих серверов
  (строки 334, 336), `audio_files` и `dictation_runs` без прироста
  (строки 337–338), `api_requests` = 0 — все ключи освобождены (строка 339),
  текст главы и снимок 11 таблиц не изменились (строки 344–345).

**Прогон:** `test/api-security.test.ts` — 4 passed (полный лог, Приложение A,
строка 23); адресный прогон двух файлов — 16 passed (раздел «Гейты T-027»).

**Статус: закрыто, изменений не потребовалось.**

## Замечание 5. Зависание доказывалось фикстурой с лимитом 2 с, а не 60/30 с

**Формулировка ревью №2:** «`test-timeouts.test.ts` проверяет конечность
значений конфигурации, а реальный зависший тест запускается только во вложенной
фикстуре с `testTimeout: 2000`… именно основные лимиты «зависание не проходит»
напрямую не проверены».

**Проверка по коду.** `app/test/fixtures/main-timeout/vitest.config.ts` не
переписывает числа, а импортирует `TEST_TIMEOUT_MS`/`HOOK_TIMEOUT_MS` из
`app/vitest.config.ts` (строка 3, `PROJECT_LIMITS` — строки 18–27; проекты
`node`/`web` — строки 34–53). Зависшие тесты:
`node-hang.fixture.ts` и `web-hang.fixture.ts` (`await new Promise(() => {})`).
`app/test/test-timeouts.test.ts:154–161` сверяет `PROJECT_LIMITS` с проектами
основного конфига и с `TEST_TIMEOUT_MS` (60 000 / 30 000), строки 165–180
запускают оба зависания параллельно через `runNestedVitest` и требуют exit code
1, `Tests 1 failed` и строки `Test timed out in ${TEST_TIMEOUT_MS.node}ms.` /
`…web}ms.` (то есть 60000ms и 30000ms).

**Прямой прогон фикстур (Приложение C):**

```
$ npx vitest run --config test/fixtures/main-timeout/vitest.config.ts --project node
 ❯ |node| node-hang.fixture.ts (1 test | 1 failed) 60078ms
Error: Test timed out in 60000ms.
 Test Files  1 failed (1)
      Tests  1 failed (1)          → exit code 1

$ npx vitest run --config test/fixtures/main-timeout/vitest.config.ts --project web
 ❯ |web| web-hang.fixture.ts (1 test | 1 failed) 30047ms
Error: Test timed out in 30000ms.
 Test Files  1 failed (1)
      Tests  1 failed (1)          → exit code 1
```

В полном `npm test` контракт исполняется тестом
`test/test-timeouts.test.ts` — 7 passed за 60 610 мс (Приложение A, строки
65–66), без попадания `Test timed out` в лог основного прогона.

**Статус: закрыто, изменений не потребовалось.**

## Гейты T-027

- `SOFIA_TEST_BUILD=1 npm test` (проекты `node`, `web`, `build`, реальный
  `vite build`) на финальном дереве:
  `Test Files 81 passed | 3 skipped (84)`, `Tests 880 passed | 4 skipped (884)`,
  `Duration 80.05s`, `EXIT=0` (полный лог — Приложение A). Пропущенные 4 теста —
  opt-in live-тесты без `TEST_DATABASE_URL` (`api-requests-live`,
  `edit-transaction-live`, `migrate-live`). В логе нет `Test timed out`,
  «Гигиена теста не выполнена» и `console.error`
  (`grep -cE "Test timed out|Гигиена теста не выполнена|console\.error"` → 0).
- `npm run lint` — оба tsconfig, `EXIT=0` (Приложение B).
- Адресный прогон: `npx vitest run --project node test/api-isolation-matrix.test.ts test/api-security.test.ts`
  → `Tests 16 passed (16)` (12 + 4).

## Границы и защищённые пути

- `git status --porcelain` на момент сдачи: изменены
  `app/test/api-isolation-matrix.test.ts` (+31), `app/test/api-security.test.ts`
  (+29), `specs/003-tma/tasks.md` (правка оркестратора до начала работы) и
  добавлен этот evidence-файл (`git add -N`, чтобы он был виден в diffstat).
  Продуктовый код (`app/src/`, `app/db/`), миграции, `app/AGENTS.md`,
  `README.md`, `package.json` не менялись.
- Защищённые пути (`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`) не
  тронуты; коммитов не делал; статусы задач в `tasks.md` не менял.
- Секретов в изменениях и отчёте нет: используются только тестовые константы
  (`TEST_BOT_TOKEN` — тестовый токен), реальные ключи, `.env` и живой Telegram
  не задействованы.

## Приложение A. Полный лог `SOFIA_TEST_BUILD=1 npm test` (финальный прогон)

```
> sofia-book-writer@0.45.0 test
> SOFIA_TEST_BUILD=1 vitest run


 RUN  v4.1.12 /workspace/app

 ✓ |node| test/test-timeouts-hygiene.test.ts (1 test) 3240ms
     ✓ сохраняет исходную причину и не добавляет вторичную ошибку гигиены  3239ms
 ✓ |node| test/owner-isolation.test.ts (17 tests) 1270ms
 ✓ |node| test/api-isolation-matrix.test.ts (12 tests) 991ms
 ✓ |node| test/api-chapters.test.ts (27 tests) 780ms
 ✓ |node| test/api-dictation.test.ts (17 tests) 675ms
 ✓ |node| test/edit-undo.test.ts (12 tests) 626ms
 ✓ |node| test/migrate-command.test.ts (3 tests) 634ms
 ✓ |node| test/api-edits.test.ts (17 tests) 664ms
 ✓ |node| test/api-edit-decisions.test.ts (12 tests) 579ms
 ✓ |node| test/latency.test.ts (8 tests) 646ms
 ✓ |node| test/shutdown.test.ts (6 tests) 607ms
     ✓ npm run dev-процесс закрывается по SIGTERM с кодом 0  329ms
 ✓ |node| test/api-export.test.ts (15 tests) 522ms
 ✓ |node| test/api-books.test.ts (21 tests) 517ms
 ✓ |node| test/api-security.test.ts (4 tests) 542ms
 ✓ |node| test/edits.test.ts (12 tests) 417ms
 ✓ |node| test/api-chapter-text.test.ts (10 tests) 333ms
 ✓ |node| test/chapters.test.ts (14 tests) 297ms
 ✓ |node| test/pending-dictation.test.ts (10 tests) 301ms
 ✓ |node| test/dictation.test.ts (9 tests) 264ms
 ✓ |node| test/audio-intake.test.ts (13 tests) 212ms
 ✓ |node| test/api-idempotency.test.ts (12 tests) 237ms
 ✓ |node| test/export-docx.test.ts (12 tests) 197ms
 ✓ |node| test/e2e.test.ts (1 test) 197ms
 ✓ |node| test/http-server.test.ts (20 tests) 187ms
 ✓ |node| test/router.test.ts (14 tests) 183ms
 ✓ |node| test/export.test.ts (14 tests) 178ms
 ✓ |node| test/api-session.test.ts (11 tests) 182ms
 ✓ |node| test/api-requests.test.ts (9 tests) 159ms
 ✓ |node| test/api-body.test.ts (13 tests) 153ms
 ✓ |node| test/http-hygiene.test.ts (5 tests) 134ms
 ✓ |node| test/books.test.ts (8 tests) 136ms
 ✓ |node| test/migrations.test.ts (15 tests) 138ms
 ✓ |node| test/retention.test.ts (8 tests) 130ms
 ✓ |node| test/schema-isolation.test.ts (7 tests) 142ms
 ✓ |node| test/authors.test.ts (6 tests) 84ms
 ✓ |node| test/readiness.test.ts (4 tests) 61ms
 ✓ |node| test/telegram-adapter.test.ts (12 tests) 58ms
 ✓ |node| test/asr-adapter.test.ts (32 tests) 46ms
 ✓ |node| test/llm-adapter.test.ts (23 tests) 37ms
 ✓ |node| test/health.test.ts (7 tests) 26ms
 ✓ |node| test/docs.test.ts (33 tests) 16ms
 ✓ |node| test/telegram-messaging.test.ts (9 tests) 15ms
 ✓ |node| test/deploy-config.test.ts (27 tests) 12ms
 ✓ |node| test/config.test.ts (20 tests) 10ms
 ✓ |node| test/edit-plan.test.ts (22 tests) 6ms
 ✓ |node| test/edit-preview.test.ts (10 tests) 4ms
 ✓ |node| test/init-data.test.ts (14 tests) 5ms
 ✓ |node| test/repository-ports.test.ts (6 tests) 3ms
 ✓ |node| test/db-pool.test.ts (5 tests) 3ms
 ✓ |node| test/word-count.test.ts (5 tests) 2ms
 ✓ |node| test/validation-text-parity.test.ts (4 tests) 2ms
 ✓ |node| test/startup.test.ts (3 tests) 2ms
 ↓ |node| test/api-requests-live.test.ts (1 test | 1 skipped)
 ↓ |node| test/edit-transaction-live.test.ts (2 tests | 2 skipped)
 ↓ |node| test/migrate-live.test.ts (1 test | 1 skipped)
 ✓ |node| test/test-timeouts.test.ts (7 tests) 60610ms
     ✓ основные лимиты 60 с и 30 с обрывают зависший тест, а не пропускают его  60604ms
 ✓ |web| web/src/screens/EditScreen.test.tsx (16 tests) 893ms
 ✓ |web| web/src/test/e2e-main.test.tsx (2 tests) 1304ms
     ✓ создаёт книгу и главы, диктует голосом и текстом, правит, отменяет и экспортирует  1107ms
 ✓ |web| web/src/screens/ExportScreen.test.tsx (13 tests) 769ms
 ✓ |web| web/src/screens/DictationScreen.test.tsx (20 tests) 800ms
 ✓ |web| web/src/screens/DictationScreen.text.test.tsx (10 tests) 802ms
 ✓ |web| web/src/screens/ChaptersScreen.test.tsx (14 tests) 812ms
 ✓ |web| web/src/screens/BooksScreen.test.tsx (16 tests) 764ms
 ✓ |web| web/src/test/e2e-edits.test.tsx (2 tests) 658ms
     ✓ голосовая правка показывает summary и фрагмент, «Применить» меняет текст, /undo возвращает before_text  425ms
 ✓ |web| web/src/test/e2e-isolation.test.tsx (1 test) 594ms
     ✓ не видит и не меняет книги, главы, правки, pending и экспорт первого; поддельные id дают «Не найдено.»  593ms
 ✓ |web| web/src/test/e2e-dictation.test.tsx (2 tests) 536ms
     ✓ голосовое в боте без активной главы сохраняется в pending и применяется в TMA один раз  358ms
 ✓ |web| web/src/screens/ChapterScreen.test.tsx (15 tests) 500ms
 ✓ |web| web/src/test/e2e-bot.test.tsx (1 test) 485ms
     ✓ новый /start и голосовой fallback не дублируют TMA, а старый callback не меняет данные  484ms
 ✓ |web| web/src/screens/EditPreviewScreen.test.tsx (11 tests) 364ms
 ✓ |web| web/src/components/components.test.tsx (7 tests) 183ms
 ✓ |web| web/src/routes.test.tsx (10 tests) 304ms
 ✓ |web| web/src/App.test.tsx (2 tests) 134ms
 ✓ |web| web/src/test/ui-gates.test.tsx (4 tests) 95ms
 ✓ |web| web/src/telegram/context.test.tsx (4 tests) 29ms
 ✓ |web| web/src/test/hygiene.test.ts (12 tests) 56ms
 ✓ |web| web/src/api/client.test.ts (11 tests) 31ms
 ✓ |web| web/src/media/recorder.test.ts (10 tests) 20ms
 ✓ |web| web/src/telegram/adapter.test.ts (10 tests) 22ms
 ✓ |web| web/src/lib/validation.test.ts (12 tests) 25ms
 ✓ |web| web/src/lib/edit-chapter.test.ts (5 tests) 22ms
 ✓ |web| web/src/api/upload.test.ts (7 tests) 23ms
 ✓ |web| web/src/lib/words.test.ts (2 tests) 7ms
 ✓ |web| web/src/styles/tokens.test.ts (9 tests) 19ms
 ✓ |build| test/web-build.test.ts (14 tests) 1086ms

 Test Files  81 passed | 3 skipped (84)
      Tests  880 passed | 4 skipped (884)
   Start at  15:54:46
   Duration  80.05s (transform 1.71s, setup 4.63s, import 7.75s, tests 88.81s, environment 14.75s)

EXIT=0
```

## Приложение B. `npm run lint`

```
> sofia-book-writer@0.45.0 lint
> tsc --noEmit && tsc -p web/tsconfig.json

EXIT=0
```

## Приложение C. Вложенные зависшие тесты под основными лимитами

```
$ npx vitest run --config test/fixtures/main-timeout/vitest.config.ts --project node

 RUN  v4.1.12 /workspace/app/test/fixtures/main-timeout

 ❯ |node| node-hang.fixture.ts (1 test | 1 failed) 60078ms
   × зависший тест обрывается основным лимитом node 60077ms

⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯

 FAIL  |node| node-hang.fixture.ts > зависший тест обрывается основным лимитом node
Error: Test timed out in 60000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 ❯ node-hang.fixture.ts:13:1
     11| import { it } from "vitest";
     12|
     13| it("зависший тест обрывается основным лимитом node", async () => {
       | ^
     14|   await new Promise(() => {});
     15| });


 Test Files  1 failed (1)
      Tests  1 failed (1)
   Start at  15:48:35
   Duration  60.19s (transform 11ms, setup 0ms, import 16ms, tests 60.08s, environment 0ms)

NODE_EXIT=1
```

```
$ npx vitest run --config test/fixtures/main-timeout/vitest.config.ts --project web

 RUN  v4.1.12 /workspace/app/test/fixtures/main-timeout

 ❯ |web| web-hang.fixture.ts (1 test | 1 failed) 30047ms
   × зависший тест обрывается основным лимитом web 30046ms

⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯

 FAIL  |web| web-hang.fixture.ts > зависший тест обрывается основным лимитом web
Error: Test timed out in 30000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 ❯ web-hang.fixture.ts:14:1
     12| import { it } from "vitest";
     13|
     14| it("зависший тест обрывается основным лимитом web", async () => {
       | ^
     15|   await new Promise(() => {});
     16| });


 Test Files  1 failed (1)
      Tests  1 failed (1)
   Start at  15:49:45
   Duration  30.49s (transform 12ms, setup 0ms, import 19ms, tests 30.05s, environment 322ms)

WEB_EXIT=1
```

## Приложение D. Мутации, доказывающие самопроверки (замечания 2 и 3)

**D.1. Удалён второй проход матрицы** (11 тестов вместо 12):

```
 ❯ |node| test/api-isolation-matrix.test.ts (11 tests | 1 failed) 852ms
     ✓ матрица: все чужие и несуществующие объекты дают одинаковый 404 без данных (первый автор) 274ms
     × матрица: покрытие — оба направления и все маршруты исполнены (T-027) 47ms
…
 FAIL  |node| test/api-isolation-matrix.test.ts > HTTP API: матрица изоляции по владельцу (T-019) > матрица: покрытие — оба направления и все маршруты исполнены (T-027)
AssertionError: expected [ '850001→850002' ] to deeply equal [ '850001→850002', '850002→850001' ]

- Expected
+ Received

  [
    "850001→850002",
-   "850002→850001",
  ]
…
 Test Files  1 failed (1)
      Tests  1 failed | 10 passed (11)
```

Возврат второго прохода: `Tests 12 passed (12)`; sha256 совпал с финальным.

**D.2. В `forbidden` подставлен `ALICE_TEXT` вместо `...markersOf(alice)`:**

```
 ❯ |node| test/api-security.test.ts (4 tests | 1 failed) 455ms
     ✓ поддельная подпись и просроченный auth_date дают одинаковый 401 126ms
     ✓ чужой Origin даёт 403, а POST/PATCH/DELETE без Origin отклоняются 77ms
     ✓ лимиты: JSON, аудио, длительность и MIME отклоняются без файлов и записей 137ms
     × логи успешных и ошибочных запросов не содержат данных автора 114ms

⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯

 FAIL  |node| test/api-security.test.ts > HTTP API: безопасность (T-019) > логи успешных и ошибочных запросов не содержат данных автора
AssertionError: Первый абзац АЛИСА-ТЕКСТ-СЕКРЕТ.

Изменённый абзац Алисы.: expected [ …(31) ] to include 'Первый абзац АЛИСА-ТЕКСТ-СЕКРЕТ.\n\nИ…'
 ❯ test/api-security.test.ts:508:33
    506|       ...keys,
    507|     ]) {
    508|       expect(forbidden, marker).toContain(marker);
       |                                 ^
    509|     }
    510|     expect(forbidden).not.toContain(ALICE_TEXT);


 Test Files  1 failed (1)
      Tests  1 failed | 3 passed (4)
```

Возврат `...markersOf(alice)`: `Tests 4 passed (4)`; sha256 совпал с финальным.

## Приложение E. Границы T-026 и рабочего дерева

```
$ git status --porcelain
 M app/test/api-isolation-matrix.test.ts
 M app/test/api-security.test.ts
 M specs/003-tma/tasks.md
 A specs/inbox/evidence/2026-12-13-cycle27-review2-closure.md

$ git diff --stat
 app/test/api-isolation-matrix.test.ts              |  31 ++
 app/test/api-security.test.ts                      |  29 ++
 specs/003-tma/tasks.md                             |  44 +-
 .../evidence/2026-12-13-cycle27-review2-closure.md | 551 +++++++++++++++++++++
 4 files changed, 633 insertions(+), 22 deletions(-)

$ git diff --stat ce3c93e 154be64 -- app/AGENTS.md
(пусто)

$ git diff --name-only ce3c93e 154be64 -- app/src app/db app/scripts
(пусто)

$ git log --oneline 154be64..HEAD -- app/AGENTS.md
bc1d677 feat(app): цикл 32 — T-025
34451e4 feat(app): цикл 30 — T-022
df2fdd8 feat(app): цикл 28 — T-020

$ git diff --stat ce3c93e 154be64 -- specs/
 specs/003-tma/tasks.md                       | 58 +++++++++++++++++++++-------
 specs/inbox/D-001-zamecania-revu-cikla-26.md |  6 +++
 specs/inbox/D-002-zamecania-revu-cikla-27.md |  9 +++++
 3 files changed, 58 insertions(+), 15 deletions(-)
```

`specs/003-tma/tasks.md` в рабочем дереве — правка оркестратора (добавлен
T-027), она была там до начала работы; разработчик её не менял.
