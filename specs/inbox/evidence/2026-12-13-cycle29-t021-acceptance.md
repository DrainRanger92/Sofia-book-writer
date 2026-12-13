# Приёмка T-021: восемь критериев, доказательства и снятие 0/8

Задача: `specs/003-tma/tasks.md` → T-029. Приёмка деплоя одного сервера
(T-021: `app/deploy/` — Dockerfile, Compose, Caddyfile, `.env.example`, runbook),
ушедшего в `done` при 0/8 отмеченных критериев и без `APPROVE` (факт `064`).
Дата проверки: 2026-12-13. Изменения этой задачи — только этот evidence и
чекбоксы T-021 в `specs/003-tma/tasks.md`; продуктовый код, тесты, `app/deploy/`
и защищённые пути не менялись. Статус T-021 (`done`) не трогался — его ведёт
оркестратор.

Итог: **7 из 8 критериев T-021 отмечены `[x]`**, критерий №6 (статическая
проверка настоящими `docker compose config`/`caddy validate` и живое
развёртывание) оставлен `[ ]`: в среде агента нет Docker и Caddy, а живой
HTTPS/ACME и перезапуск контейнера подтверждаются на сервере — T-023 (её
приёмка — T-030).

## 1. Критерии T-021 → доказательство → вердикт

| № | Критерий (кратко) | Доказательство | Вердикт |
| --- | --- | --- | --- |
| 1 | `Dockerfile`: multi-stage, runtime без devDependencies, non-root, `HEALTHCHECK` на `/ready`, без `.env`/ключей/dev-`node_modules` | `app/deploy/Dockerfile:13,19,26,33,35,45-47,51,54-55`; тесты `test/deploy-config.test.ts:92-147` (включая мутации `USER root`, без `HEALTHCHECK`, `npm ci` вместо `--omit=dev`); `.dockerignore:8-13,15-33`; команда `npx vitest run --project node test/deploy-config.test.ts` → 35 passed | `[x]` |
| 2 | `docker-compose.yml`: `app`, `db` (`postgres:16-alpine`, volume, `pg_isready`), `caddy` (80/443, volumes), `restart: unless-stopped`, volume аудио/экспорта, `env_file`, healthcheck; в репозитории нет секретов | `app/deploy/docker-compose.yml:16-60,62-83,85-106,108-112`; тесты `test/deploy-config.test.ts:149-251` (мутации: без `pg_isready`, `/health` вместо `/ready`, `restart: "no"`), `340-356` (скан секретов по `deploy/`); `test/helpers/secrets.ts`; `npx vitest run --project node test/deploy-config.test.ts` → 35 passed | `[x]` (структура и отсутствие секретов в репозитории; сам запуск `docker compose config` — критерий №6) |
| 3 | `Caddyfile`: ACME TLS, HTTP→HTTPS, прокси на `app:3000`, тело 21 МБ, таймауты ≥240 с, HSTS и security headers | `app/deploy/Caddyfile:13-20,24-26,29-32,40-42,47-53,57-64`; тесты `test/deploy-config.test.ts:253-292` (мутации: `issuer internal`, `temporary`, без HSTS, `1MB`, `30s`), `474-479` (код 301 совпадает с `permanent`) | `[x]` (конфигурация; выдача сертификата ACME на публичном домене — T-023) |
| 4 | `.env.example`: только имена deploy-переменных, пустые значения; `DATABASE_SSL` необязательна; значений в репозитории нет | `app/deploy/.env.example:11,17-19,23-25,31,35,40`; тесты `test/deploy-config.test.ts:294-338` (мутации: непустой `TELEGRAM_BOT_TOKEN`, посторонняя переменная, пропавший `TMA_PUBLIC_URL`, `DATABASE_SSL=require` → ошибка, отсутствие строки `DATABASE_SSL` → допустимо); `340-356` | `[x]` |
| 5 | `README.md` (runbook): DNS, 80/443, BotFather `/setdomain`, `TMA_PUBLIC_URL`, запуск, миграции при старте, `/health`/`/ready`, логи, обновление, `pg_dump`, откат и откат на голосового бота | `app/deploy/README.md` §1:42-53, §2:55-66, §3:68-113, §4:115-183, §5:185-223, §6:225-240, §7:242-256, §8:258-274, §9:276-295, §10:297-343, §11:345-358; `test/helpers/deploy.ts:808` (`checkDeployReadme`, 35 обязательных якорей + негативные проверки); тесты `test/deploy-config.test.ts:409-472` | `[x]` |
| 6 | Конфигурация проверена статически (`docker compose config` без секретов, поля Caddyfile), runbook содержит проверки `/health`/`/ready`; живое развёртывание и HTTPS — в T-023 | Команды в runbook есть и проверены тестами (`README.md:123-137,190-196`; `test/deploy-config.test.ts:414-454,466-472`), но настоящие `docker compose config`/`caddy validate` в среде агента не запускались (`which docker podman docker-compose caddy` — пусто; `npm run test:deploy` → 4 skip с `spawnSync docker ENOENT` / `caddy нет в PATH`). Офлайн-гейт объявлен подмножеством и доказательством №6 не считается (`test/deploy-config.test.ts:11-17`, `test/helpers/deploy.ts:11-31`, `README.md:147-159`) | `[ ]` — открыт, живые проверки в T-023 |
| 7 | Секреты только в `deploy/.env` с правами 0600; тест/проверка подтверждают отсутствие реальных значений в репозитории | `app/.gitignore:10-12`; `.dockerignore:8-13`; `README.md:70-75,100-113`; тесты `test/deploy-config.test.ts:340-356` (скан артефактов), `358-366` (0600, если файл есть + `deploy/.env` в gitignore), `368-382` (мутация `0644` ловится), `384-406` (сканер ловит подложенные токен/строку подключения) | `[x]` (механизм и отсутствие значений в репозитории; права боевого файла на сервере — T-023) |
| 8 | Изменения ограничены `app/deploy/` и `app/`; защищённые пути не тронуты | `git show --name-only --format= 333818f`: все файлы реализации — `app/...`; `specs/003-tma/tasks.md` (44 строки) — перенос T-021 из бэклога и статус оркестратора, `specs/inbox/D-002-…` — черновик оркестратора (факт `064`); `git show --name-only --format= 333818f \| grep -E '^(orchestrator/\|dsh/\|docker/\|aidevteam\.toml\|aidevteam$)'` → «НЕТ» | `[x]` |

### 1.1 Что именно проверено по критерию №1

`build` (`Dockerfile:13-24`) собирает backend и UI (`npm run build`), `deps`
(`:26-33`) ставит только production-зависимости (`npm ci --omit=dev`), `runtime`
(`:35-56`) копирует `node_modules` из `deps`, `dist` и `web/dist` из `build`,
работает от `USER node` (`:51`), `HEALTHCHECK` смотрит на `/ready` (`:54-55`).
Контекст сборки — корень `app/` (`docker-compose.yml:18-19`), а `.dockerignore`
(`:8-13,15-33`) исключает `.env`, `deploy/`, `node_modules`, `dist`, `web/dist`,
`data`, тесты. Тест `test/deploy-config.test.ts:92-147` — мутационный: подмена
`USER node` → `USER root`, удаление `HEALTHCHECK` и `--omit=dev` → `npm ci`
краснят конкретные проверки. Живые проверки самого образа (`docker run
--entrypoint id`, отсутствие `/app/.env` и `/app/test`, dev-зависимости —
`README.md:215-223`) требуют Docker и остаются за T-023.

### 1.2 Что именно проверено по критерию №2

`app` (`docker-compose.yml:16-60`): `restart: unless-stopped:21`, `env_file:25-26`,
`environment:27-33` (без значений секретов), `expose:3000:34-35`,
`volumes: app-data:/data:36-39`, `healthcheck` на `/ready` (`:43-55`), ротация
логов (`:56-60`); `db` (`:62-83`): `postgres:16-alpine:63`, `env_file`-значения
из `${…}` (`:65-68`), `db-data` (`:69-70`), `pg_isready` (`:71-78`); `caddy`
(`:85-106`): 80/443 (`:88-91`), `Caddyfile` и ACME-volume (`:95-98`).
`checkCompose` (`test/helpers/deploy.ts:245`) проверяет обязательные поля;
`test/deploy-config.test.ts:149-251` дополнительно мутирует healthcheck,
`/ready` и `restart`.

Секретов в репозитории нет: `test/deploy-config.test.ts:340-356` сканирует все
файлы `deploy/` (кроме `deploy/.env`) и `.dockerignore` через `findSecrets`;
тест `:384-406` доказывает, что сканер ловит подложенные токен и строку
подключения, а не только пустые значения. **Ограничение:** буквальный
`docker compose config` в среде агента не запускался — это часть критерия №6,
которая остаётся открытой.

### 1.3 Что именно проверено по критерию №3

`Caddyfile:24-26` — явный `http://{$APP_DOMAIN}` с `redir … permanent` (301);
`:29-32` — `tls { issuer acme }` (Let's Encrypt); `:40-42` —
`request_body max_size 21MB`; `:13-20` — `read_body 240s`, `write 300s`;
`:47-53` — HSTS (`max-age=31536000; includeSubDomains`), `nosniff`,
`no-referrer`, `microphone=(self)` и `-Server`; `:57-64` — `reverse_proxy
app:3000` с `read_timeout 240s`/`write_timeout 300s`. Тест
`test/deploy-config.test.ts:253-292` краснеет при `issuer internal`,
`temporary`, удалении HSTS, `max_size 1MB` и `read_timeout 30s`. Код 301
сверен с runbook (`:474-479`, `README.md:195`). Выдача сертификата ACME и HSTS
на живом домене — T-023 (`README.md:17-18,203-205`).

### 1.4 Что именно проверено по критерию №4

`deploy/.env.example` содержит ровно имена из критерия:
`APP_DOMAIN:11`, `POSTGRES_DB/USER/PASSWORD:17-19`,
`TELEGRAM_BOT_TOKEN/GEMINI_API_KEY/GROQ_API_KEY:23-25`, `DATABASE_URL:31`,
`DATABASE_SSL:35` (необязательная, пустая), `TMA_PUBLIC_URL:40`; все строки
вида `NAME=` оканчиваются на `=` (тест `:299-304`). Мутации `:306-316`
(непустое значение, посторонняя переменная, пропавший `TMA_PUBLIC_URL`) и
`:318-337` (`DATABASE_SSL` пустая/отсутствует — допустимо, `require` — ошибка)
показывают, что гейт не вакуумный. Значение `require` живёт только в боевом
`deploy/.env` (`README.md:93-98`).

### 1.5 Что именно проверено по критерию №5

Runbook покрывает все пункты критерия: DNS и открытые порты (§1:42-53),
BotFather `/setdomain` и `TMA_PUBLIC_URL` (§2:55-66), подготовку окружения и
права секретов (§3:68-113), запуск `docker compose up -d --build` и миграции
при старте (§4:115-183), проверки `/health`/`/ready`/HTTPS/TMA (§5:185-223),
логи и ротацию (§6:225-240), обновление (§7:242-256), `pg_dump` (§8:258-274),
откат (§9:276-295), два независимых отката на голосового бота (§10:297-343),
troubleshooting (§11:345-358). `checkDeployReadme` (`test/helpers/deploy.ts:808`)
требует 35 якорей (разделы, команды, пути, идентификаторы) и содержит
негативные проверки: нельзя объявить критерий №6 доказанным офлайн-гейтом, нельзя
`rm .env`. Тесты `:409-472` проверяют и сами якоря, и их отсутствие/переформулировку.

## 2. 11 тем замечаний ревью цикла 29 (16 пунктов в двух раундах, факт `064`)

`D-002` цикла 29 создан пустым: «Не исправлены за лимит итераций — оформить
задачами.» (9 строк, без списка). Список восстановлен ANALYZE цикла 30 из
сессий ревью `88a4b60d`/`0c8d8700` и сведён в факте `064`; ниже — независимая
сверка каждой темы по коду и тестам. «Исправлена» = фикс цикла 29 или T-028.

| № | Тема (раунд) | Статус | Доказательство и проверка |
| --- | --- | --- | --- |
| 1 | `redir … permanent` даёт 301, а не 308 (runbook) (1) | исправлено | `Caddyfile:25` `permanent`; `README.md:195` `# 301 на https`; тест `test/deploy-config.test.ts:474-479` находит строку `curl -sI … http:` и требует `301 на https` — замена на 308 краснит тест (негативная проверка) |
| 2 | «`/health` отвечает 503» — неверно: 503 дают `/ready` и `/` (1) | исправлено | `README.md:350-351`; тест `test/deploy-config.test.ts:481-487`: `expect(DEPLOY_README).not.toMatch(/`\/health`\s+отвечает\s+`503`/)` — негативная проверка ловит возврат старой формулировки |
| 3 | Docker не перезапускает контейнер по `unhealthy` (1) | исправлено | `README.md:356` («только по exit», `restart: unless-stopped`); тот же тест `:481-487`, вторая негативная проверка `not.toMatch(/healthcheck[^\n]*возвращают контейнер/)` |
| 4 | `DATABASE_SSL` вне критерия №4: обязательна в гейте, не названа в критерии (1, 2) | **закрыто в T-028** как контракт | Критерий №4 T-021 (`tasks.md:485`) называет её необязательной; `deploy/.env.example:35` пустая; тесты `test/deploy-config.test.ts:318-337` (мутации: отсутствие строки — допустимо, `require` — ошибка); `README.md:93-98` |
| 5 | Критерий №6 подменён самописным парсером вместо `docker compose config` (1, 2) | **долг закрыт в T-028 в части доказательства**; критерий №6 T-021 остаётся открытым | Подмножество парсеров зафиксировано: `test/deploy-config.test.ts:11-17`, `test/helpers/deploy.ts:11-31`, `README.md:147-159`; добавлен opt-in `npm run test:deploy` (`test/deploy-tools.test.ts`), в этой среде — 4 skip с причиной (`spawnSync docker ENOENT`, `caddy нет в PATH`). Реальный прогон инструментов и живой HTTPS — T-023 |
| 6 | Дубль healthcheck `Dockerfile` ↔ `compose` (1) | **закрыто в T-028** как контракт | `Dockerfile:54-55`, `docker-compose.yml:43-55`; `checkHealthcheckParity` (`test/helpers/deploy.ts:432`); тест `test/deploy-config.test.ts:177-205` — три мутации (`process.exit(0)`, `/health` в образе, удалённый `healthcheck`) краснят паритет; `README.md:171-175` объясняет, почему команда в двух файлах |
| 7 | Вакуумная проверка прав 0600 (файла в репозитории нет) (1) | исправлено | `test/deploy-config.test.ts:368-382`: временный файл `0600` проходит, мутация `0644` ловится сообщением «вместо 600»; `:358-366` — `deploy/.env` в `.gitignore:10-12`, режим боевого файла проверяется, если он есть |
| 8 | Хрупкий тест: `caddy.ports` ровно три строки (1) | **закрыто в T-028** | `test/deploy-config.test.ts:207-239`: дополнительный `8080:8080` не ломает гейт, удаление необязательного `443/udp` не краснит, удаление `80:80` или `443:443` — краснит (`caddy.ports`); `docker-compose.yml:88-91` |
| 9 | Опасные команды «статической проверки»: затирание боевого `.env`, `caddy validate` без `-e APP_DOMAIN=` (2) | исправлено | `README.md:117-137` (блок в `mktemp -d`, `cp .env.example .env` только во временном каталоге, `-e APP_DOMAIN=`, без `rm .env`); тест `test/deploy-config.test.ts:498-526` — негативные проверки `not.toMatch(/rm \.env/)`, мутации `mktemp -d`, `-e APP_DOMAIN=`, предупреждения о боевом `deploy/.env` краснят гейт |
| 10 | §10 смешивал `stop caddy` и удаление `TMA_PUBLIC_URL` (2) | исправлено | `README.md:297-343`: §10.1 (только `docker compose stop caddy`, `TMA_PUBLIC_URL` остаётся) и §10.2 (только удаление `TMA_PUBLIC_URL`, Caddy работает) — два независимых варианта; тест `:466-472` требует `docker compose stop caddy`. Дополнительно негативная проверка: `awk '/^### 10\.1/,/^### 10\.2/' README.md \| grep -c 'docker compose stop caddy'` → 1, `awk '/^### 10\.2/,/^## 11\./' …` → 0 |
| 11 | Комментарий Caddy про multipart («20 МБ аудио») (2) | исправлено | `Caddyfile:36-39`: 21 МБ — сырое аудио `readAudioBody` без multipart, multipart только у бота `sendDocument` и через Caddy не идёт; согласовано с `README.md:353` (413: «сырое аудио TMA 20 МБ + запас»); `grep -n multipart deploy/Caddyfile deploy/README.md` → только `Caddyfile:37` |

Итог по темам: **11 тем / 16 пунктов**. 7 тем исправлены фиксами цикла 29:
№1, 2, 3, 7, 9 подтверждены мутационными/негативными проверками в
`test/deploy-config.test.ts`, №10 и №11 — чтением runbook и `Caddyfile` плюс
негативными командами ниже (отдельным тестом не закреплены). 3 темы закрыты в
T-028 (№4, 6, 8); тема №5 закрыта в T-028 в части «подмножество + opt-in» —
фактический прогон `docker compose config`/`caddy validate` и живой HTTPS
остаются за T-023, поэтому критерий №6 T-021 не отмечен.

Замечание к полноте: тема №10 держится на структуре runbook (тест требует
только наличие `stop caddy`), тема №11 — на комментарии `Caddyfile`; отдельного
гейта на разделение §10.1/§10.2 и на формулировку комментария нет. Обе темы
сверены чтением и негативными командами выше, но в тестах не закреплены — это
неблокирующее наблюдение, кандидат для будущей гигиены deploy-гейтов, а не
причина оставлять критерии T-021 открытыми (их критерии этих формулировок не
требуют).

## 3. Чекбоксы T-021: что изменено

`specs/003-tma/tasks.md`, блок T-021: было 0/8 `[x]`, стало 7/8.

- `[x]` №1 Dockerfile, №2 compose, №3 Caddyfile, №4 `.env.example`/
  `DATABASE_SSL`, №5 runbook, №7 секреты/0600, №8 границы — у каждого в
  evidence указан тест или команда (§1).
- `[ ]` №6 — единственный критерий, который требует настоящих
  `docker compose config`/`caddy validate` и живого развёртывания; в среде
  агента ни Docker, ни Caddy нет (§4). Это не «выполнено частично»: критерий
  открыт и закрывается в T-023 (приёмка T-023 — T-030).
- Статус `- статус: done` у T-021 не менялся: его выставляет оркестратор, а
  `done` при неполной приёмке — предмет отдельного решения оркестратора, не
  этой задачи. Строки кода/тестов T-021 не менялись.

## 4. Гейты (финальный прогон после правок evidence и чекбоксов)

Правки этой задачи — только markdown в `specs/`; код `app/` не менялся. Все
числа — из прогонов ниже, выполненных после последней правки в `app/`
(после них менялись только `specs/`).

```sh
$ cd app && SOFIA_TEST_BUILD=1 npm test
 Test Files  82 passed | 3 skipped (85)
      Tests  901 passed | 5 skipped (906)
   Start at  17:31:05
   Duration  80.77s (transform 1.72s, setup 4.75s, import 8.06s, tests 91.19s, environment 14.45s)
# exit 0

$ npm run lint
> tsc --noEmit && tsc -p web/tsconfig.json
# exit 0, без вывода

$ npm run build
> tsc -p tsconfig.build.json && node scripts/copy-migrations.mjs
> vite build web
✓ 125 modules transformed.
✓ built in 881ms
# exit 0

$ npx vitest run --project node test/deploy-config.test.ts
 Test Files  1 passed (1)
      Tests  35 passed (35)
   Duration  150ms                           # exit 0

$ npm run test:deploy
> SOFIA_DEPLOY_TOOLS=1 vitest run test/deploy-tools.test.ts
 Test Files  1 passed (1)
      Tests  13 passed | 4 skipped (17)
   Duration  780ms                           # exit 0
```

`npm test` не требует Docker, сети и секретов: `SOFIA_TEST_BUILD=1` входит в
скрипт `test` (`package.json:17`), opt-in deploy-гейт по умолчанию выключен
(`package.json:19`). 5 пропущенных тестов — 4 live-проверки Postgres
(`TEST_DATABASE_URL`) и 1 маркер opt-in deploy-гейта (как в T-028).

Причина skip в opt-in прогоне: `which docker podman docker-compose caddy` — ни
одной команды; тесты `docker compose config --quiet`, `caddy validate` и две
самопроверки пропущены с `docker недоступен: spawnSync docker ENOENT` и
`caddy нет в PATH`. Это ограничение среды, а не зелёная проверка: пути ошибки
инструментов доказаны отдельными тестами с подменённым probe
(`test/deploy-tools.test.ts`, «ошибка spawn …», «заведомо ошибочная команда
даёт красный тест со stderr»).

## 5. Живые проверки, которые остаются за T-023

Ни одна из них не объявлена выполненной в этом evidence:

1. `docker compose config --quiet` и `caddy validate` на машине с Docker/Caddy
   (`npm run test:deploy`) — критерий №6.
2. Публичный HTTPS: валидный сертификат Let's Encrypt (ACME) и редирект
   HTTP→HTTPS, HSTS на ответе (`deploy/README.md:203-205`).
3. `/health` и `/ready` отвечают 200 на публичном домене (`README.md:190-196`).
4. Перезапуск контейнера после падения процесса (`restart: unless-stopped`) и
   поведение `unhealthy` (`README.md:169-170,356`).
5. Права `0600` на боевом `deploy/.env` на сервере (`README.md:73,102`).

## 6. Границы, diffstat и секреты

Изменены только:

- `specs/inbox/evidence/2026-12-13-cycle29-t021-acceptance.md` (новый, 259 строк);
- чекбоксы T-021 в `specs/003-tma/tasks.md` (7 строк `[ ]` → `[x]`).

`app/`, `app/deploy/`, тесты, `web/`, миграции, `specs/*/spec.md`/`plan.md`,
статусы задач и защищённые пути (`orchestrator/`, `dsh/`, `docker/`,
`aidevteam.toml`, `aidevteam`) не тронуты. Файл добавлен в индекс через
`git add -N`, diffstat — ниже.

```sh
$ git status --porcelain
 M specs/003-tma/tasks.md
 A specs/inbox/evidence/2026-12-13-cycle29-t021-acceptance.md

$ git diff --stat HEAD
 specs/003-tma/tasks.md                             |  56 ++---
 .../evidence/2026-12-13-cycle29-t021-acceptance.md | 259 +++++++++++++++++++++
 2 files changed, 287 insertions(+), 28 deletions(-)
```

42 строки diff в `tasks.md` (21+/21−) — не работа разработчика: блок T-029
(21 строка) перенесён из бэклога в `current` оркестратором до начала задачи
(механизм — `aidevteam move 003-tma/T-029 current`); поэтому он выглядит как
удаление и добавление, а содержимое задачи и статус `pending` не менялись.
Остальные 14 строк (7+/7−) — чекбоксы T-021 этой задачи. Статус T-021 (`done`)
в diff отсутствует.

Проверка границ и секретов:

```sh
$ git status --porcelain | grep -E '^(.. )?(orchestrator/|dsh/|docker/|aidevteam\.toml|aidevteam$)'   # → НЕТ
$ grep -nEi '([0-9]{8,}:[A-Za-z0-9_-]{30,}|postgres://[^ <]*@|sk-[A-Za-z0-9]{10,})' \
    specs/inbox/evidence/2026-12-13-cycle29-t021-acceptance.md   # → НЕТ совпадений
$ grep -n 'init' specs/inbox/evidence/2026-12-13-cycle29-t021-acceptance.md
    # → только упоминания слова (команда и абзац ниже), без значения параметра
```

В evidence нет токенов, ключей, строк подключения, значений `initData`, имён
авторов и текстов рукописей: упоминаются только имена переменных, пути, имена
тестов и заведомо несуществующий домен `sofia.example.test`.

