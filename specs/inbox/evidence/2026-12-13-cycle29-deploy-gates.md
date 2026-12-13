# Цикл 29 → T-028: гигиена deploy-гейтов T-021

Задача: `specs/003-tma/tasks.md` → T-028 (закрытие неблокирующих замечаний
ревью цикла 29 к деплою T-021, потерянных в пустом `D-002`, факт `064`).
Дата прогона: 2026-12-13. Изменения — `app/test/`, `app/deploy/`,
скрипт `app/package.json`; `src/`, миграции, статусы задач и защищённые пути не
тронуты. Продуктовое поведение не менялось.

## 1. 11 тем ревью: итог

| № | Тема (раунд) | Статус после T-028 | Доказательство |
| --- | --- | --- | --- |
| 1 | `redir … permanent` даёт 301, а не 308 (1) | исправлено ранее, только evidence | `test/deploy-config.test.ts` → «код редиректа в runbook совпадает с Caddy: permanent — это 301»; `deploy/Caddyfile:24-26`, `deploy/README.md` §5 |
| 2 | «`/health` отвечает 503» — неверно: 503 дают `/ready` и `/` (1) | исправлено ранее, только evidence | `test/deploy-config.test.ts` → «troubleshooting не обещает 503 от /health и перезапуск по unhealthy»; `deploy/README.md` §11 |
| 3 | Docker не перезапускает контейнер по `unhealthy` (1) | исправлено ранее, только evidence | тот же тест; `deploy/README.md` §11 (перезапуск только по exit, `restart: unless-stopped`) |
| 4 | `DATABASE_SSL` вне критерия №4: обязательна в гейте, не названа в критерии (1, 2) | **закрыто**: критерий №4 называет её необязательной, гейт трактует так же | `deploy/.env.example` (строка пустая), `test/deploy-config.test.ts` → «DATABASE_SSL необязательна: пустое значение и отсутствие строки допустимы», «непустое значение DATABASE_SSL — ошибка»; `deploy/README.md` §3 (значение `require` — только в боевом `deploy/.env`) |
| 5 | Критерий №6 подменён самописным парсером вместо `docker compose config` (1, 2) | **закрыто в части доказательства**: подмножество зафиксировано явно, добавлен opt-in гейт реальными инструментами; фактический прогон инструментов в среде агента не выполнен (нет Docker/Caddy) → критерий №6 не объявлен доказанным | `test/deploy-config.test.ts` (шапка), `test/helpers/deploy.ts` (шапка), `deploy/README.md` §4; `test/deploy-tools.test.ts` + `npm run test:deploy`; живой прогон — T-023 |
| 6 | Дубль healthcheck `Dockerfile` ↔ `compose` (1) | **закрыто как контракт**: паритет команд, мутации обеих копий краснят гейт | `test/helpers/deploy.ts` → `checkHealthcheckParity`; `test/deploy-config.test.ts` → «команда healthcheck в compose совпадает…», «мутация healthcheck в любом из двух файлов краснит паритет»; `deploy/README.md` §4 (compose перекрывает образ) |
| 7 | Вакуумная проверка прав `0600` (файла в репозитории нет) (1) | исправлено ранее, только evidence | `test/deploy-config.test.ts` → «проверка прав 0600 не вакуумна: 0600 проходит, 0644 ловится» (временный файл, мутация `0644`) |
| 8 | Хрупкий тест `caddy.ports` — ровно три строки (1) | **закрыто**: обязательные порты проверяются, дополнительный не ломает, удаление ловится, необязательный UDP не требуется | `test/deploy-config.test.ts` → «caddy.ports: обязательные порты проверяются, дополнительный не ломает гейт», «удаление необязательного UDP-порта HTTP/3 гейт не краснит», «мутация с удалением обязательного порта Caddy краснит гейт» |
| 9 | Опасные команды «статической проверки»: затирание боевого `.env`, `caddy validate` без `-e APP_DOMAIN=` (2) | исправлено ранее, только evidence | `test/deploy-config.test.ts` → «статическая проверка не трогает боевой deploy/.env и задаёт APP_DOMAIN для Caddy»; `deploy/README.md` §4 (`mktemp -d`, `-e APP_DOMAIN=`, без `rm .env`) |
| 10 | §10 смешивал `stop caddy` и удаление `TMA_PUBLIC_URL` (2) | исправлено ранее, только evidence | `deploy/README.md` §10.1 и §10.2 — два независимых варианта; тест «содержит команды … отката на голосового бота» |
| 11 | Комментарий Caddy про multipart («20 МБ аудио») (2) | исправлено ранее, только evidence | `deploy/Caddyfile:36-39`: 21 МБ — сырое аудио `readAudioBody` без multipart, multipart только у бота `sendDocument` и через Caddy не идёт |

Итог по темам: **3 закрыты в T-028** (№4, №6-контракт, №8), тема №5 закрыта в
части «подмножество + opt-in», фактический запуск инструментов остаётся за
машиной с Docker (T-023); остальные 7 исправлены фиксами цикла 29 и
подтверждены существующими проверками — T-028 добавляет только evidence.

## 2. Офлайн-парсеры — подмножество, критерий №6 не доказан

Зафиксировано в трёх местах (критерий №1 T-028):

- `app/test/deploy-config.test.ts`, шапка: «**Это офлайн-гейт, а не
  доказательство критерия №6 T-021**… такое подмножество не заменяет
  `docker compose config` и `caddy validate`… Критерий №6 закрывается
  совокупностью обоих прогонов, одним этим файлом — нет».
- `app/test/helpers/deploy.ts`, шапка: «**Это подмножество форматов, а не их
  реализация**… критерий №6 T-021 … офлайн-гейтом не доказан»; перечислены
  ограничения YAML (нет anchors/aliases, flow-mapping, блочных скаляров,
  inline-комментариев), Caddyfile (нет списка директив) и Dockerfile
  (инструкции не исполняются, `HEALTHCHECK` сравнивается как текст).
- `app/deploy/README.md` §4: «Его YAML-, Caddy- и Dockerfile-парсеры понимают
  только **подмножество** форматов… офлайн-гейт `docker compose config` и
  `caddy validate` **не заменяет**, и критерий №6 T-021 офлайн-гейтом не
  доказан».

Якоря runbook (`checkDeployReadme`) держатся за идентификаторы контракта, а не
за формулировки (замечание ревью №2 к T-028): путь к ограничениям парсеров
`test/helpers/deploy.ts`, opt-in тест `test/deploy-tools.test.ts`, скрипт
`npm run test:deploy`, `docker compose config`, `caddy validate`, номер
критерия `№6`, `HEALTHCHECK` и `healthcheck.test`. Утверждение «критерий №6
доказан/закрыт/выполнен» запрещено негативной проверкой; абзац про
ограничения можно переписать другими словами — тест
«переформулировка runbook не ломает гейт» это фиксирует.

## 3. Opt-in гейт реальными инструментами

Добавлено:

- `app/package.json`:
  `"test:deploy": "SOFIA_DEPLOY_TOOLS=1 vitest run test/deploy-tools.test.ts"`.
- `app/test/helpers/deploy-tools.ts`: детект Docker CLI, плагина Compose и
  демона **раздельно** (`docker compose config` работает без живого демона;
  демон нужен только для `docker run caddy:2-alpine`), запуск без шелла,
  очистка окружения от секретов, маскировка stdout/stderr, таймаут
  `SIGTERM` → `SIGKILL`, временный каталог с копиями артефактов и пустым
  `.env` (из `.env.example`).
- `app/test/deploy-tools.test.ts`: при `SOFIA_DEPLOY_TOOLS=1` во временном
  каталоге `<tmp>/app/deploy` выполняются `docker compose config --quiet` и
  `caddy validate --config … --adapter caddyfile` с `APP_DOMAIN=sofia.example.test`
  (`docker run … -e APP_DOMAIN=…` для образа `caddy:2-alpine`); ошибка
  инструмента — красный тест с отредактированным stderr, отсутствие
  инструмента — явный `skip` с причиной.

Лимиты (T-026, замечание ревью №4): `TOOL_TIMEOUT_MS = 60_000` — это
`testTimeout` проекта `node`; `TOOL_TEST_TIMEOUT_MS = 120_000` — 2×, чтобы
остановка инструмента и её отчёт попали в сообщение теста, а не были срезаны
таймаутом Vitest. Прежние 240 с на тест выходили за калибровку T-026 и
позволяли четырём тестам висеть до ~16 минут; тест «лимиты opt-in гейта
укладываются в калибровку T-026» закрепляет значения.

Команды и результаты в среде агента:

```sh
$ npm run test:deploy
> SOFIA_DEPLOY_TOOLS=1 vitest run test/deploy-tools.test.ts
Test Files  1 passed (1)
Tests       13 passed | 4 skipped (17)     # exit 0
Duration    826ms

$ SOFIA_DEPLOY_TOOLS=1 npx vitest run test/deploy-tools.test.ts --reporter=verbose
✓ docker compose config не требует демона: CLI и плагин хватает
✓ без CLI или плагина Compose skip называет настоящую причину
✓ Caddy из локального образа берётся только при живом демоне
✓ лимиты opt-in гейта укладываются в калибровку T-026
✓ зависший инструмент останавливается по таймауту с пометкой… (206ms)
✓ SIGTERM без ответа добивается SIGKILL… (414ms)
✓ ошибка spawn даёт status null и отчёт «не запустился»…
↓ docker compose config --quiet принимает копии артефактов с пустым .env
    — пропущен: docker недоступен: spawnSync docker ENOENT
↓ caddy validate принимает Caddyfile с -e APP_DOMAIN=sofia.example.test
    — пропущен: caddy нет в PATH; демон Docker недоступен: docker недоступен: spawnSync docker ENOENT
↓ самопроверка: подложенный невалидный Caddyfile краснит гейт
    — пропущен: caddy нет в PATH; демон Docker недоступен: docker недоступен: spawnSync docker ENOENT
↓ самопроверка: битый docker-compose.yml краснит гейт
    — пропущен: docker недоступен: spawnSync docker ENOENT
```

**Skip-причина:** в среде разработки нет `docker` и `caddy`
(`spawnSync docker ENOENT`, `spawnSync caddy ENOENT`), поэтому реальные
инструменты не запускались. Причина — отсутствие CLI, а не демона: детект
больше не требует `docker info` для `compose config`, и сценарий «CLI есть,
демон не запущен» покрыт тестом с подменённым probe (`compose.available ===
true`, `docker.available === false`).

Что гейт делает на машине с Docker (не выполнено здесь):

1. `docker compose config --quiet` на копиях `Dockerfile`,
   `docker-compose.yml`, `Caddyfile`, `.env.example` и пустом `.env`;
2. `caddy validate` на том же `Caddyfile` с `-e APP_DOMAIN=sofia.example.test`;
3. самопроверка: невалидный `Caddyfile` (незакрытый блок) → **числовой**
   `status > 0` (не `null`) и текст ошибки Caddy (`Caddyfile`) в
   stderr/stdout;
4. самопроверка: битый `docker-compose.yml` → **числовой** `status > 0` и
   текст ошибки YAML в stderr/stdout.

Самопроверка пути ошибки выполняется и без Docker: тест «заведомо ошибочная
команда даёт красный тест со stderr, а не skip» запускает `node -e
"process.stderr.write('tool failed: invalid Caddyfile'); process.exit(7)"`,
получает код 7 и требует, чтобы `assertToolSuccess` бросил с stderr. Отдельный
тест «ошибка spawn даёт status null и отчёт „не запустился“» доказывает, что
сбой запуска (`ENOENT`/`EACCES`) не маскируется под красный: `status === null`
и в отчёте нет «кодом». Поэтому `toBeGreaterThan(0)` в opt-in самопроверках не
может быть зелёным по чужой причине.

## 4. Мутации и самопроверки: гейт краснеет, а не проходит

| Мутация / сценарий | Ожидание | Где |
| --- | --- | --- |
| `compose` healthcheck: `process.exit(response.ok ? 0 : 1)` → `process.exit(0)` | `checkHealthcheckParity` → «не совпадает» | `test/deploy-config.test.ts` |
| `Dockerfile` healthcheck: `/ready` → `/health` | `checkHealthcheckParity` → «не совпадает» | там же |
| удалить `healthcheck` у `app` в compose | «нет healthcheck.test» | там же |
| добавить `caddy.ports: "8080:8080"` | проблем нет (дополнительный порт допустим) | там же |
| удалить `- "443:443/udp"` (HTTP/3 необязателен) | проблем нет | там же |
| удалить `- "80:80"` из `caddy.ports` | «caddy.ports» | там же |
| удалить `- "443:443"` из `caddy.ports` | «caddy.ports» | там же |
| `DATABASE_SSL=` → `DATABASE_SSL=require` в `.env.example` | «DATABASE_SSL должна быть пустой» | там же |
| удалить строку `DATABASE_SSL=` | проблем нет (необязательная) | там же |
| `0644` на временном `.env` | «права 644 вместо 600» | там же (тема 7) |
| убрать `npm run test:deploy` / `test/helpers/deploy.ts` / `test/deploy-tools.test.ts` / `docker compose config` / `HEALTHCHECK` / `healthcheck.test` из runbook | конкретная проблема `checkDeployReadme` | там же |
| переформулировать абзац про подмножество | проблем нет (якоря — идентификаторы) | там же |
| добавить «Критерий №6 T-021 доказан офлайн-гейтом» | «не должен объявляться доказанным» | там же |
| CLI Docker есть, демон не запущен | `compose.available === true` — реальная проверка не уходит в skip | `test/deploy-tools.test.ts` (фейковый probe) |
| нет CLI или плагина Compose | skip с причиной про docker/compose | там же |
| Caddy нет в PATH, демона нет | caddy недоступен с причиной | там же |
| зависший инструмент (`timeoutMs: 200`) | `timedOut === true`, `status === null`, «превышен таймаут» | там же |
| SIGTERM игнорируется | `SIGKILL` через grace, процесс не остаётся | там же |
| ошибка spawn (`ENOENT`) | `status === null`, «не запустился», не «кодом» | там же |
| сбой копирования в `prepareDeployWorkspace` | временный каталог удалён | там же |
| незакрытый блок в `Caddyfile` (opt-in, нужен Caddy) | `caddy validate` → числовой код ≠ 0, `stderr` с `Caddyfile` | `test/deploy-tools.test.ts` |
| битый `docker-compose.yml` (opt-in, нужен Docker) | `docker compose config` → числовой код ≠ 0, `stderr` с YAML | там же |

## 5. Healthcheck: два файла — один контракт

`docker-compose.yml` (`healthcheck.test`) перекрывает `HEALTHCHECK` из
`Dockerfile`, поэтому команда записана в двух местах намеренно: без второй
копии compose использовал бы устаревшую команду образа. Объяснение — в
`deploy/README.md` §4 (пункт про healthcheck) и в комментариях
`deploy/docker-compose.yml` и `deploy/Dockerfile`. Паритет проверяет
`checkHealthcheckParity` (`test/helpers/deploy.ts`), мутации каждой копии
краснят гейт (таблица §4).

## 6. `DATABASE_SSL` и критерий №4 T-021

Критерий №4 T-021: «… и необязательная `DATABASE_SSL`) с пустыми значениями;
отсутствие необязательной `DATABASE_SSL` допустимо; значения в репозиторий не
попадают». Гейт:

- `deploy/.env.example` содержит `DATABASE_SSL=` (пусто) — проблем нет;
- строки нет — проблем нет (необязательная);
- `DATABASE_SSL=require` в шаблоне — ошибка «должна быть пустой» (значение
  живёт только в боевом `deploy/.env`);
- `deploy/README.md` §3 объясняет: `require` — managed Postgres, пусто —
  `disable` для встроенного `db`.

Текст критерия и гейт не противоречат друг другу; отдельной правки
`specs/003-tma/tasks.md` не потребовалось (критерий №4 уже называет
`DATABASE_SSL` необязательной).

## 7. Гейты

Финальный прогон — после последней правки; в ходе фикса замечаний полный
`npm test` запускался три раза, все прогоны зелёные (числа ниже — последний).

```sh
$ cd app && npm run lint
(tsc --noEmit && tsc -p web/tsconfig.json)   # exit 0, без вывода

$ npm test   # SOFIA_TEST_BUILD=1 vitest run
Test Files  82 passed | 3 skipped (85)
Tests       901 passed | 5 skipped (906)
Duration    80.25s                      # exit 0

$ npm run build
build:backend  tsc -p tsconfig.build.json && node scripts/copy-migrations.mjs
build:web      vite v7.3.8 … ✓ 125 modules transformed, built in 965ms   # exit 0

$ npm run test:deploy
Tests       13 passed | 4 skipped (17)  # exit 0 (Docker/Caddy отсутствуют)

$ npx vitest run --project node test/deploy-config.test.ts
Tests       35 passed (35)              # exit 0
$ npx vitest run --project node test/deploy-tools.test.ts
Tests       13 passed | 1 skipped (14)  # exit 0 (без SOFIA_DEPLOY_TOOLS)
```

`npm test` не требует Docker, сети и секретов: opt-in блок выключен по
умолчанию, `SOFIA_DEPLOY_TOOLS` не выставлен в скрипте `test`. 5 пропущенных
тестов — 4 live-проверки Postgres (`TEST_DATABASE_URL`) и 1 маркер opt-in
deploy-гейта. В opt-in прогоне пропущены ровно 4 теста реальных инструментов
(их причины — в §3); два самопроверочных таймаута занимают ~0,6 с, а не
минуты: лимиты прежних 240 с на тест больше нет.

## 8. Границы и секреты

- Изменены только `app/test/deploy-config.test.ts`,
  `app/test/helpers/deploy.ts`, новые `app/test/deploy-tools.test.ts` и
  `app/test/helpers/deploy-tools.ts`, `app/deploy/README.md`,
  скрипт `app/package.json` (+ этот evidence). `app/src/`, миграции, `web/`,
  `orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml` не тронуты.
- 44 строки `specs/003-tma/tasks.md` в diff — перенос T-028 из бэклога в
  `current` командой оркестратора `aidevteam move 003-tma/T-028 current`
  (секция `## Бэклог` сдвинулась целиком). Это не правка разработчика:
  содержимое задачи и статусы (`T-028` — `pending`) не менялись; в evidence
  они не выдаются за изменения T-028.
- Diffstat: 8 файлов, +1 322/−53 (`git diff --stat HEAD`, включая
  `git add -N` для новых файлов и evidence). Прежняя цифра «7 файлов,
  +944/−27» была неверной (факт на момент ревью — 8 файлов, +969/−49); после
  фикса замечаний объём вырос и пересчитан (замечание ревью №1).
- В evidence нет токенов, ключей, строк подключения, значений `initData`, имени
  автора и текста рукописей. Тесты собирают синтетические значения секретов в
  рантайме (склейка строк, не литералы) и используют домен
  `sofia.example.test`; в evidence эти значения не выписаны.
- Гейт маскирует значения секретных env-переменных в stdout/stderr
  (`redactSecrets`) и не передаёт их инструментам (`toolEnv` оставляет только
  PATH/HOME/настройки Docker); это проверяют тесты «маскирует значения секретов
  в отчёте инструмента» и «окружение инструментов не наследует секретные
  переменные процесса».

## 9. Замечания ревью к T-028 и что исправлено

| Замечание | Исправление | Доказательство |
| --- | --- | --- |
| Evidence противоречив: `5 passed / 6 passed / 7` для одного файла, «2 закрыты» при трёх темах, «7 файлов, +944/−27» | числа пересчитаны по фактическим прогонам: `13 passed / 4 skipped (17)` в opt-in и `13 passed / 1 skipped (14)` без него; «3 закрыты»; diffstat 8 файлов; 44 строки `tasks.md` атрибутированы оркестратору | §1, §3, §7, §8 |
| `detectDeployTools` требовал демон для `docker compose config` | CLI и плагин Compose проверяются отдельно от `docker info`; демон нужен только для `docker run caddy:2-alpine` | тесты «docker compose config не требует демона…», «без CLI или плагина Compose skip называет настоящую причину» |
| `arrayContaining([... "443:443/udp"])` требовал необязательный HTTP/3 | UDP убран из обязательных; удаление строки не краснит гейт | тест «удаление необязательного UDP-порта HTTP/3 гейт не краснит» |
| `it(..., 240_000)` вне калибровки T-026 | `TOOL_TIMEOUT_MS = 60 с`, `TOOL_TEST_TIMEOUT_MS = 120 с`; значения закреплены тестом | тест «лимиты opt-in гейта укладываются в калибровку T-026»; §3, §7 |
| `expect(run.status).not.toBe(0)` проходил при `status === null` | требуются числовой `status > 0` и ожидаемый текст ошибки Caddy/YAML | самопроверки в `test/deploy-tools.test.ts`; тест «ошибка spawn …» |
| `spawn{timeout}` слал только `SIGTERM`, без пометки таймаута | свой таймер: `SIGTERM` → `SIGKILL` через `KILL_GRACE_MS`, поле `timedOut`, «превышен таймаут» в отчёте | тесты «зависший инструмент…», «SIGTERM без ответа добивается SIGKILL» |
| `prepareDeployWorkspace` не убирал каталог при сбое копирования | `try/catch` с `rmSync` внутри; для теста параметры `sourceDir`/`tmpRoot` | тест «prepareDeployWorkspace убирает временный каталог, если копирование сорвалось» |
| Мутации привязаны к точным формулировкам README | `checkDeployReadme` проверяет команды/пути/идентификаторы и негативное утверждение про критерий №6; переформулировка не ломает гейт | тесты «не объявляет критерий №6 доказанным…», «переформулировка runbook не ломает гейт» |
| Критерий №7 T-028 не был подтверждён исполнением | `npm run lint`, `npm test` (`SOFIA_TEST_BUILD=1`), `npm run build` и `npm run test:deploy` выполнены, коды и числа — в §7 | §7 |

Секретов в коде, тестах и evidence нет; значения секретов собираются в
рантайме, `deploy/.env` не читается.
