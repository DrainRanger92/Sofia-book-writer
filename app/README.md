# Приложение «София»

Telegram-бот и мини-приложение для диктовки книги голосом и текстом: книги и
главы, расшифровка на русском, правки голосом с подтверждением, экспорт книги
или главы в Markdown и DOCX. Бот открывает TMA кнопкой «Открыть TMA» и
игнорирует голосовые обновления; книги, главы, голосовая и текстовая диктовка,
правки и экспорт — экраны мини-приложения. Голос в TMA проходит только ASR:
распознанный текст сохраняется в `dictation_texts`, показывается автору,
форматируется в фоне и пишется в главу только после явного подтверждения;
не подтверждённые тексты и черновики собраны на экране «Черновики». Документация
позволяет пройти сценарии, не читая код.

- Стек и структура кода — [`AGENTS.md`](AGENTS.md).
- Архитектура MVP, схема Postgres и конфигурация — [`specs/002-mvp/plan.md`](../specs/002-mvp/plan.md) (§2–§3, §6, §7).
- TMA-канал, экраны и портируемость — [`specs/003-tma/spec.md`](../specs/003-tma/spec.md) и [`specs/003-tma/plan.md`](../specs/003-tma/plan.md).
- Подтверждение голосовой диктовки, фоновая форматировка и черновики — [`specs/007-dictation-drafts/spec.md`](../specs/007-dictation-drafts/spec.md) и [`specs/007-dictation-drafts/plan.md`](../specs/007-dictation-drafts/plan.md).
- Деплой на один сервер, HTTPS и откат — [`deploy/README.md`](deploy/README.md).
- Стенд на Linux-телефоне без контейнеров (нативные Node.js и Postgres, скрипты `deploy/phone/stand.sh`) — [`deploy/phone/README.md`](deploy/phone/README.md).

## Сценарии TMA (US-1…US-7)

| Сценарий | Что делает автор | Где это |
| --- | --- | --- |
| US-1. Вход в TMA из бота | открывает мини-приложение кнопкой из `/start` и видит только свои книги; бот голосовые не обрабатывает | бот → кнопка «Открыть TMA», `initData` API |
| US-2. Книги | создаёт книги, видит список, переключает активную | экран «Книги» TMA |
| US-3. Главы | добавляет, переименовывает и переставляет главы, видит объём | экран «Главы» TMA |
| US-4. Глава | читает полный текст, запускает диктовку, правку, экспорт и отмену правки | экран «Глава» TMA |
| US-5. Диктовка | записывает голос до 10 минут или вводит текст; голос показывает ASR-текст и пишется в главу только после подтверждения | экран «Диктовка» и «Черновики» TMA; фоновая очередь форматирования |
| US-6. Правка | говорит или пишет, что изменить, и подтверждает план | экран «Правка» и «Предпросмотр правки» TMA |
| US-7. Экспорт | выгружает всю книгу или главу в Markdown/DOCX | экран «Экспорт» TMA, файл приходит в чат бота |

Изоляция двух авторов и прямая ссылка без `initData` проверяются сквозными
пунктами того же чек-листа. Пошаговая ручная проверка каждого сценария на
Android и iOS — в разделе
[«Пилотный чек-лист US-1…US-7»](#пилотный-чек-лист-us-1us-7) ниже.

## Требования

- **Node.js 22 LTS или новее** (`engines.node >= 22`), npm 10+.
- **Postgres 16+** для полного бота. Без `DATABASE_URL` приложение запускается в
  режиме health-only: поднимает `GET /health`, но не принимает сообщения и не
  отдаёт данные TMA.
- Свободный локальный порт: `APP_PORT`, иначе `PORT`, иначе `3000`. Интерфейс
  прослушивания — `HOST` (`127.0.0.1` по умолчанию; в контейнере `0.0.0.0`,
  снаружи — только reverse proxy).
- Каталог собранного UI для TMA — `TMA_STATIC_DIR` (`./web/dist`). Если сборки
  нет, `/` отвечает `503`, а `/health` и API работают.
- Права на запись в каталоги `AUDIO_DIR` (`./data/audio`) и `EXPORT_DIR`
  (`./data/exports`) — приложение создаёт их с правами `0700`.
- **LibreOffice Writer 7.x** — только для ручной проверки DOCX. В `npm test`,
  `npm run lint` и `npm run build` он не нужен.
- **cloudflared или ngrok** (любой один) — только для локальной проверки TMA в
  Telegram: мини-приложению нужен публичный HTTPS-адрес. В зависимости проекта
  они не входят и в гейтах не нужны; установка — по документации инструмента.

## Быстрый старт

```sh
cd app
npm ci                        # установка ровно по package-lock.json
cp .env.example .env          # шаблон; заполнить локально, в git не попадает
npm run migrate               # идемпотентные SQL-миграции в DATABASE_URL
npm run dev                   # health на APP_PORT → PORT → 3000
npm test                      # без сети и токенов: юниты, UI и скан бандла
npm run test:build            # только гейт сборки: vite build + скан бандла
npm run lint                  # tsc --noEmit: сервер и web/tsconfig.json
npm run build                 # backend + vite build → web/dist
npm run dev:web               # Vite UI с proxy /api для разработки
```

| Команда | Что делает |
| --- | --- |
| `npm ci` | ставит зависимости из `package-lock.json`, включая UI; нативные модули не нужны |
| `cp .env.example .env` | создаёт локальный `.env` из шаблона; значения в репозиторий не коммитятся |
| `npm run migrate` | применяет недостающие `src/db/migrations/*.sql`; повторный запуск ничего не меняет, версии — в `schema_migrations` |
| `npm run dev` | запускает `tsx src/index.ts` без сборки: конфиг, миграции, HTTP-сервер (`/health`, `/ready`, `/api`, статика TMA из `web/dist`), очистка аудио и ключей идемпотентности по TTL, long polling при наличии токена и базы |
| `npm run dev:web` | поднимает dev-сервер Vite для `web/` и проксирует `/api` на `127.0.0.1:3000` (`VITE_API_ORIGIN` переопределяет адрес); нужен запущенный `npm run dev` |
| `npm test` | `vitest run`: проекты `node` (юниты, интеграция на `pg-mem`, in-process e2e) и `web` (jsdom + Testing Library), плюс скан собранного бандла (`SOFIA_TEST_BUILD=1`); сеть, токены, `.env` и живой Postgres не нужны |
| `npm run test:build` | только гейт сборки: `vite build` во временный каталог и скан бандла на секреты, Telegram SDK и `initData` (в `npm test` он входит по умолчанию) |
| `npm run lint` | `tsc --noEmit` по `src`, `scripts`, `test` и `tsc -p web/tsconfig.json` по UI |
| `npm run build` | `npm run build:backend` (`tsc -p tsconfig.build.json` + копия SQL) и `npm run build:web` (`vite build` → `web/dist`) |
| `npm run build:web` | только сборка UI в `web/dist`; каталог в `.gitignore` и сервером раздаётся как `TMA_STATIC_DIR` |
| `npm start` | `node dist/index.js` после `npm run build` |
| `npm run latency` | отчёт p50/p95 по `dictation_runs` или по `--fixture <json>`, цель 60 с |

Минимальная проверка после `npm run dev` (в другом терминале):

```sh
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/ready
```

Ответ `/health` — `200` с JSON `status: "ok"`, `uptimeSec`,
`bot: "enabled"|"disabled"` и `db: "ok"|"unknown"`. `db: "ok"` означает, что
миграции применились до старта HTTP-сервера; без `DATABASE_URL` будет
`db: "unknown"`. Секретов и строк подключения в ответе нет.

Ответ `/ready` — `200` с `status: "ready"`, когда пул подключений работает и
миграции применены; иначе `503` с `status: "not_ready"`. `/health` всегда
отвечает `200`, пока процесс жив, и в базу не ходит — его использует smoke-гейт,
а `/ready` — readiness-проверка деплоя.

### Локальный запуск TMA через HTTPS-туннель

Telegram открывает мини-приложение только по публичному `https://`: адрес
`127.0.0.1` телефон не видит. Для локальной проверки поднимите сервер и
пробросьте к нему HTTPS-туннель; production-развёртывание с Caddy — в
[`deploy/README.md`](deploy/README.md).

1. **Соберите UI и backend.**

   ```sh
   npm ci                  # зависимости сервера и UI по package-lock.json
   npm run build           # backend в dist/ + vite build → web/dist
   ```

   `npm run build` — это backend (`tsc -p tsconfig.build.json` + SQL-миграции в
   `dist/`) и UI (`vite build` → `web/dist`). Если менялся только UI, достаточно
   `npm run build:web`. Сервер раздаёт статику из `TMA_STATIC_DIR` (по умолчанию
   `./web/dist`); без сборки `/` отвечает `503`, а `/health` и `/api` работают.

2. **Заполните локальный `.env`.**

   ```sh
   cp .env.example .env
   ```

   Нужны `TELEGRAM_BOT_TOKEN`, `DATABASE_URL` и ключи провайдеров по умолчанию:
   `GROQ_API_KEY` для ASR (пустой `ASR_PROVIDER` = `groq`, Gemini не
   вызывается) и `OPENCODE_GO_API_KEY` для LLM (пустой `LLM_PROVIDER` =
   `opencode-go`, Gemini не вызывается). `GEMINI_API_KEY` нужен только для
   явного `LLM_PROVIDER=gemini` или `ASR_PROVIDER=gemini`. `OPENCODE_GO_API_KEY`
   — ключ подписки агентов: хранится только в локальном env стенда с правами
   `0600`, не в репозитории, логах и клиентском бандле. Значения вписываются
   только в `app/.env`, в репозиторий и документацию они не попадают.

3. **Запустите сервер.**

   ```sh
   npm run dev             # http://127.0.0.1:3000 (APP_PORT → PORT → 3000)
   ```

   Для туннеля оставьте `HOST=127.0.0.1`: наружу смотрит только туннель.

4. **Поднимите HTTPS-туннель на порт сервера** (один из инструментов).

   ```sh
   cloudflared tunnel --url http://127.0.0.1:3000
   # или
   ngrok http 3000
   ```

   Инструмент напечатает публичный адрес вида
   `https://<случайное-имя>.trycloudflare.com` (cloudflared) или
   `https://<случайное-имя>.ngrok-free.app` (ngrok). Адрес одноразовый и меняется
   при перезапуске туннеля.

5. **Пропишите адрес в `TMA_PUBLIC_URL` и перезапустите `npm run dev`.**

   ```sh
   # app/.env — только origin; путь, query и fragment не допускаются
   TMA_PUBLIC_URL=https://<случайное-имя>.trycloudflare.com
   ```

   `TMA_PUBLIC_URL` читается при старте: от него зависят кнопка/меню-кнопка
   «Открыть TMA», проверка `Origin` в API и `session.publicUrl`. В production
   допустим только `https`, в development `http` — только для
   `localhost`/`127.0.0.1`. После смены адреса туннеля обновите переменную и
   перезапустите сервер, иначе `POST`/`PATCH` получат `403 forbidden_origin`, а
   кнопка в боте будет вести на старый адрес.

6. **Откройте TMA из бота.** В Telegram отправьте боту `/start` и нажмите
   «Открыть TMA» (та же ссылка ставится меню-кнопкой). Мини-приложение откроется
   на телефоне с `initData` и покажет книги владельца. Для production-домена
   дополнительно закрепите его в BotFather (`/setdomain`); для одноразового
   туннеля достаточно значения `TMA_PUBLIC_URL`.

7. **Разработка UI в браузере** — отдельный режим:

   ```sh
   npm run dev:web         # Vite на 127.0.0.1:5173, proxy /api → 127.0.0.1:3000
   ```

   В браузере нет Telegram: `initData` пустой, приложение сразу показывает
   «Откройте из бота» и не запрашивает данные. Это нормально — здесь проверяют
   вёрстку и навигацию, а реальный вход, запись и экспорт — в Telegram на
   собранном `web/dist`. После правок UI пересоберите `npm run build:web`.

**Локальная диагностика без секретов.** Проверяйте только статусы и публичные
поля; `initData`, токены и ключи не копируйте в терминал, issue и переписку.

```sh
curl -sS https://<туннель>/health                       # 200: status, bot, db
curl -sS -o /dev/null -w '%{http_code}\n' https://<туннель>/ready
curl -sS -o /dev/null -w '%{http_code}\n' https://<туннель>/
curl -sS -o /dev/null -w '%{http_code}\n' https://<туннель>/api/session   # 401 без initData
```

- `200` на `/` — сборка UI найдена; `503` — нет `web/dist` (`npm run build:web`).
- `401` на `/api/session` без `X-Telegram-Init-Data` — ожидаемое поведение:
  данные не отдаются, автор не создаётся.
- `403` на `POST`/`PATCH`/`DELETE` без `Origin` или с чужим `Origin` — проверка
  origin работает; `409 busy` — уже идёт диктовка/правка этого автора.
- `TMA_PUBLIC_URL` в `.env` должен совпадать с origin страницы; расхождение даёт
  `403 forbidden_origin` или «Откройте из бота».
- Пока туннель запущен, локальный сервер доступен из интернета по его адресу:
  после проверки остановите туннель (`Ctrl+C`) и не оставляйте его на ночь.

| Переменная TMA | Назначение | По умолчанию |
| --- | --- | --- |
| `TMA_PUBLIC_URL` | публичный origin мини-приложения без пути; включает кнопку в боте, `Origin`-проверку и `publicUrl` сессии | не задана: `/api` → `503 tma_unavailable`, кнопки нет |
| `TMA_STATIC_DIR` | каталог собранного UI, который раздаёт сервер | `./web/dist` |
| `TMA_AUTH_MAX_AGE_SEC` | окно `auth_date` в `initData`, секунды (60…604800) | `86400` (24 ч) |
| `TMA_JSON_MAX_BYTES` | лимит JSON-тела запроса | `65536` (64 КиБ) |
| `TMA_AUDIO_MAX_BYTES` | лимит загружаемого аудио | `20000000` (20 МБ) |
| `TELEGRAM_BOT_USERNAME` | имя бота без `@` для `botUsername` в `GET /api/session` | не задана: поле `botUsername` пустое; UI ссылку на бота не показывает |

Полный список переменных — в разделе
[«Переменные окружения»](#переменные-окружения) и в `.env.example`.

### Стенд на Linux-телефоне (без контейнеров)

Подробный runbook — [`deploy/phone/README.md`](deploy/phone/README.md); здесь
короткая версия, достаточная для развёртывания и обновления.

- **Требования:** Linux с bash, **Node.js 22 LTS или новее** и `npm`,
  **Postgres 16+ нативно** (`initdb`, `pg_ctl`, `psql` в `PATH`),
  **`cloudflared`** для публикации TMA. Без Docker, Docker Compose, контейнеров
  и локального Whisper; root для работы скриптов не нужен. Прод-артефакты
  `deploy/Dockerfile`, `deploy/docker-compose.yml`, `deploy/Caddyfile` стендом не
  используются и не меняются. VPS + WireGuard/Caddy — позже, на проде.
- **Установка зависимостей** — штатным менеджером пакетов телефона (Node.js 22+,
  `postgresql` 16+, `cloudflared`); на Debian/Ubuntu утилиты Postgres лежат в
  `/usr/lib/postgresql/<версия>/bin`, добавьте каталог в `PATH` или сделайте
  симлинки. Затем `./stand.sh install` (проверка версий, `npm ci`,
  `npm run build`, локальный Postgres и БД/роль).
- **Env стенда:** `app/deploy/phone/.env` из шаблона `deploy/phone/.env.example`,
  права `0600`, в git не коммитится:

  ```sh
  cd app/deploy/phone
  cp .env.example .env
  chmod 600 .env
  $EDITOR .env   # только локально
  ```

  Заполните `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `GROQ_API_KEY`,
  `OPENCODE_GO_API_KEY`, `OPENCODE_GO_MODEL`, `OPENCODE_GO_SESSION`,
  `DATABASE_URL` (локальный кластер стенда, хост только `127.0.0.1`/`localhost`),
  при необходимости `APP_PORT`/`PORT`, `HOST`, `AUDIO_DIR`, `EXPORT_DIR`,
  `LOG_LEVEL`, `NODE_ENV`.
- **Провайдеры:** ASR по умолчанию — **Groq** (`ASR_PROVIDER` пуст или `groq`),
  без резерва Gemini; LLM по умолчанию — **opencode-go** (`LLM_PROVIDER` пуст
  или `opencode-go`, `OPENCODE_GO_MODEL` пусто = `deepseek-v4.1-flash`,
  `OPENCODE_GO_SESSION` — необязательный `x-opencode-session`).
  `GEMINI_API_KEY` для стенда не нужен: Gemini-адаптер остаётся в коде, но не
  используется и не вызывается; `ASR_PROVIDER=gemini`/`LLM_PROVIDER=gemini` —
  только явный совместимый выбор. `OPENCODE_GO_API_KEY` — ключ подписки агентов:
  только локальный env с правами `0600`, не в репозитории, `deploy/.env.example`,
  логах и клиентском бандле.
- **Операции** (из `app/deploy/phone`): `./stand.sh install` — зависимости и
  сборка; `start` — Postgres и приложение в фоне с ожиданием `/health` и `/ready`;
  `stop` — остановка приложения, туннеля и своего Postgres; `restart`; `update` —
  `npm ci`, сборка, перезапуск с миграциями и откатом при ошибке; `status` —
  процессы и здоровье; `logs [N]` — хвост лога без секретов; `health` — проверка
  `/health` и `/ready`; `tunnel` — quick tunnel cloudflared; `tunnel-stop` —
  только туннель.
- **Логи и здоровье:** `app/deploy/phone/state/logs/app.log`,
  `state/logs/cloudflared.log`, `state/logs/postgres.log` (плюс
  `postgres-init.log`); `./stand.sh status`/`health` и вручную
  `curl -fsS http://127.0.0.1:3000/health` (200, `status: "ok"`),
  `curl -fsS http://127.0.0.1:3000/ready` (200 только при готовой БД и
  миграциях). Команды диагностики не печатают секреты, `initData` и текст
  рукописей.
- **Quick tunnel cloudflared:** `./stand.sh tunnel` поднимает временный
  `https://…trycloudflare.com` на локальный порт, атомарно обновляет
  `TMA_PUBLIC_URL` в `deploy/phone/.env`, перезапускает приложение и вызывает
  Bot API `setChatMenuButton` с `web_app`-кнопкой. URL меняется при каждом
  запуске, поэтому после `tunnel` откройте TMA **заново из бота**; старые
  вкладки с прежним origin получат `403 forbidden_origin`. Остановка —
  `./stand.sh tunnel-stop` или `./stand.sh stop`.
- **VPN для Groq:** телефон в России требует VPN для Groq (без VPN Groq отвечает
  `403`); VPN настраивается на телефоне вне кода и не входит в `stand.sh` и
  приложение. Стенд не использует контейнеры, прокси не настраивает.

Ручной чек-лист TMA на стенде (подробнее — в
[`deploy/phone/README.md`](deploy/phone/README.md)):

- [ ] `./stand.sh install`, заполненный `.env` с правами `0600`, `./stand.sh
      start` и `health` → `/health` и `/ready` 200, VPN для Groq включён.
- [ ] `./stand.sh tunnel` обновил `TMA_PUBLIC_URL` и меню-кнопку; TMA открыта
      заново из бота.
- [ ] Вход из бота: TMA открывается с `initData`; прямая ссылка без `initData`
      даёт «Откройте из бота» (`401`).
- [ ] Книги и главы: создание, переименование, перестановка, выбор активной,
      объём и сохранение выбора.
- [ ] Голосовая диктовка: запись до 10 минут → Groq ASR → opencode-go →
      текст в активной главе.
- [ ] Текстовая диктовка: форматирование и дописывание в активную главу,
      повтор не дублирует текст.
- [ ] Голосовая правка (`planEdit`): инструкция голосом → предпросмотр
      `summary`/«до/после».
- [ ] Текстовая правка (`planEdit`): инструкция текстом → предпросмотр.
- [ ] Предпросмотр: «Применить» (apply), «Отменить» (reject) и «Отменить
      последнюю правку» (undo) на экране главы.
- [ ] Экспорт Markdown и DOCX в чат бота: файл приходит в чат, в TMA квитанция
      «Файл отправлен в чат бота».
- [ ] В логах `./stand.sh logs` у диктовки и правки провайдеры `groq` и
      `opencode-go`, вызовов Gemini (`provider: "gemini"`) нет; секретов,
      `initData` и текста рукописей в логах нет.

### Postgres и `DATABASE_URL`

1. Запустите локальный Postgres 16 и создайте пустую базу для бота (например,
   `createdb sofia` — имя любое).
2. Впишите строку подключения в `DATABASE_URL` **в локальном `app/.env`**.
   Значение не хранится в репозитории, этой документации и логам не выводится.
3. `npm run migrate` (или просто `npm run dev`: миграции применяются на старте).
4. Для облачного/managed Postgres задайте `DATABASE_SSL=require`. Локальному
   Postgres по умолчанию (`DATABASE_SSL=disable`) TLS не нужен.

Владелец данных — `books.owner_id`; все главы, правки, аудио, отложенные
расшифровки и метрики привязаны к автору каскадом. Схема не содержит секретов и
реальных данных, UUID генерирует приложение.

### Локальный `.env`

- Читается только файл `app/.env`, и только если он существует; переменные
  окружения приоритетнее файла. Корневой `.env` относится к оркестратору и
  ботом не читается.
- Пустое значение = переменная не задана, применяется значение по умолчанию.
- `.env` в `.gitignore`; в репозитории есть только `.env.example` с именами и
  пустыми значениями. Полноту шаблона проверяет один тест —
  `test/config.test.ts` (все переменные `src/config.ts` ровно один раз, значения
  пустые); `test/docs.test.ts` проверяет, что каждая переменная названа в этом
  README, и что в документах нет секретов.

## Переменные окружения

Единственная точка чтения env — `src/config.ts`; ошибка конфига называет
переменную и правило, но никогда не печатает значение (включая строку
подключения). Все переменные, которые читает код, перечислены и в
`.env.example`, и здесь.

| Переменная | Обязательна | По умолчанию / назначение |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | для бота | токен из BotFather; без него — health-only |
| `ASR_PROVIDER` | нет | выбор ASR: пусто или `groq` — только Groq (Gemini не вызывается); явное `gemini` — прежний Gemini-адаптер для совместимости |
| `LLM_PROVIDER` | нет | выбор LLM: пусто или `opencode-go` — opencode-go (Gemini не вызывается); явное `gemini` — прежний Gemini-адаптер с повторами и квотой T-034/T-035 |
| `GEMINI_API_KEY` | только для явного `LLM_PROVIDER=gemini` или `ASR_PROVIDER=gemini` | ключ Gemini для явного совместимого режима; для работы по умолчанию (`groq` + `opencode-go`) не требуется; передаётся только заголовком |
| `DATABASE_URL` | для данных | строка подключения Postgres; без неё — health-only |
| `GROQ_API_KEY` | для голоса | ключ ASR Groq (`whisper-large-v3-turbo`) — основной провайдер по умолчанию; без ключа голосовая диктовка получает `502 asr_failed`, Gemini не вызывается |
| `OPENCODE_GO_API_KEY` | для LLM по умолчанию | ключ подписки opencode-go (`Authorization: Bearer …`) — основной LLM-провайдер; хранится только в локальном env стенда с правами `0600`, не в репозитории, логах и бандле; без ключа запрос не отправляется, диктовка получает `502 llm_failed`, правка — `502 planning_failed` |
| `APP_PORT` | нет | порт HTTP-сервера; приоритетнее `PORT` |
| `PORT` | нет | используется, если `APP_PORT` не задан; иначе `3000` |
| `HOST` | нет | `127.0.0.1`; интерфейс прослушивания HTTP-сервера (в контейнере — `0.0.0.0`) |
| `TELEGRAM_BOT_USERNAME` | нет | имя бота без `@` для `botUsername` в `GET /api/session`; экран «Диктовка» ссылку на бота не использует |
| `TMA_PUBLIC_URL` | для TMA | публичный origin мини-приложения без пути, например `https://sofia.example.com`; без него `/api` отвечает `503 tma_unavailable`, а кнопка TMA не показывается. В production только `https`, в development `http` разрешён для `localhost`/`127.0.0.1` |
| `TMA_STATIC_DIR` | нет | `./web/dist` — каталог собранного UI; SPA-fallback на `index.html` |
| `TMA_AUTH_MAX_AGE_SEC` | нет | `86400` (24 ч) — допустимое окно `auth_date` в `initData`, от `60` до `604800` |
| `TMA_JSON_MAX_BYTES` | нет | `65536` (64 КиБ) — лимит JSON-тела запроса |
| `TMA_AUDIO_MAX_BYTES` | нет | `20000000` (20 МБ) — лимит загружаемого аудио, считается потоком |
| `GEMINI_ASR_MODEL` | нет | `gemini-transcribe-1` |
| `GEMINI_LLM_MODEL` | нет | `gemini-4-hydrogen` |
| `OPENCODE_GO_MODEL` | нет | `deepseek-v4.1-flash` — модель opencode-go |
| `OPENCODE_GO_SESSION` | нет | необязательный идентификатор сессии: при непустом значении уходит заголовком `x-opencode-session`, при пустом заголовок не отправляется |
| `ASR_TIMEOUT_MS` | нет | `40000` — таймаут одной попытки ASR |
| `LLM_TIMEOUT_MS` | нет | `12000` — таймаут одного вызова LLM |
| `AUDIO_DIR` | нет | `./data/audio` — исходное аудио |
| `EXPORT_DIR` | нет | `./data/exports` — временные файлы экспорта |
| `AUDIO_TTL_HOURS` | нет | `24` — сколько часов хранится исходное аудио |
| `PENDING_TTL_MINUTES` | нет | `60` — сколько минут ждёт расшифровка без активной главы |
| `DATABASE_SSL` | нет | `disable`; `require` включает TLS для облачного Postgres |
| `TEST_DATABASE_URL` | нет | только для opt-in тестов на живом Postgres; без неё они пропускаются |
| `LOG_LEVEL` | нет | `info`; допустимы `error`, `warn`, `info`, `debug` |
| `NODE_ENV` | нет | `development`; допустимы `development`, `test`, `production` |

## Лимиты, TTL, бюджеты и состояния

| Параметр | Значение | Где задаётся / проверяется |
| --- | --- | --- |
| Длительность записи и аудио | **600 с (10 минут)**, предупреждение на 570 с | `MediaRecorder` останавливается сам; сервер проверяет `X-Audio-Duration-Sec` 1…600 |
| Размер загружаемого аудио | **20 МБ** (`20000000` байт) | `TMA_AUDIO_MAX_BYTES`, потоковый счётчик |
| JSON-тело запроса | 64 КиБ (`65536` байт) | `TMA_JSON_MAX_BYTES` |
| Таймауты чтения тела | JSON 90 с, аудио 180 с | `http/api/body.ts` |
| TTL исходного аудио | **24 часа** | `AUDIO_TTL_HOURS`, часовая очистка (`services/retention.ts`); `dictation_texts` очистка не трогает |
| Хранение не подтверждённых текстов и черновиков | **бессрочно**, без TTL и `expires_at`, до подтверждения или удаления | таблица `dictation_texts`, миграция `005_dictation_texts.sql` |
| Фоновая очередь форматирования | опрос 2 с, аренда 5 мин, параллелизм 1 (в процессе приложения) | `services/formatting-queue.ts`; константы кода, новых переменных окружения нет |
| TTL отложенной расшифровки (только текстовая диктовка) | 60 минут | `pending_dictations`, `PENDING_TTL_MINUTES`; голос TMA туда не пишет |
| TTL идемпотентности | 24 часа, зависание перехватывается через 120 с | `api_requests`, `domain/idempotency.ts` |
| Окно `auth_date` в `initData` | 24 часа (60…604800 с) | `TMA_AUTH_MAX_AGE_SEC` |
| Бюджет p95 диктовки | **p95 ≤ 60 с** от остановки записи до текста | `npm run latency`, `metrics/latency.ts` |

**Состояния интерфейса** (тексты на русском, экраны TMA):

- «Расшифровываю…» — аудио загружено, сервер выполняет только ASR; рядом виден
  прогресс загрузки, повторная отправка заблокирована. Глава и её объём не
  меняются: распознанный текст сохраняется в `dictation_texts` как не
  подтверждённый.
- Статусы записи в «Диктовке» и «Черновиках»: «Не подтверждено»
  (`state=unconfirmed`, `formatStatus=idle`), «В очереди на форматирование»
  (`queued`), «Форматируется…» (`running`), «Готово: выберите вариант»
  (`ready`), «Ошибка форматирования» (`failed`), «Черновик» (`state=draft`;
  этап форматирования показывается рядом).
- Действия с распознанным текстом: «Записать в главу» (подтверждение варианта
  `raw` или выбранного `formatted`), «Отформатировать»/«Повторить
  форматирование» (фоновая задача), «Сохранить в черновик»,
  «Удалить/отклонить». Текст виден целиком, с прокруткой и без обрезки.
- «Дневная квота форматирования исчерпана — текст сохранён без форматирования.» —
  относится к текстовой диктовке (`POST /api/dictation/text`): ответ `200` с
  `formatted: false` и `notice`, текст уже добавлен в главу или сохранён в
  `pending_dictations` без форматирования. Экран показывает предупреждение,
  обновлённую главу и объём (или pending с выбором главы и применением), не
  считает это ошибкой и не блокирует повтор. Голосовая диктовка при квоте LLM
  в главу не пишется: запись получает «Ошибка форматирования», а сырой текст
  остаётся в `dictation_texts`.
- «Готовлю правку…» — инструкция отправлена, строится план правки.
- «Файл отправлен в чат бота» — экспорт доставлен; скачивания внутри TMA нет.
- «Дождитесь окончания обработки.» — `409 busy`: у автора уже идёт активный
  ASR/текстовая диктовка или правка.
- «Глава меняется слишком часто. Попробуйте ещё раз.» — `409 chapter_busy`:
  текст главы менялся непрерывно (подтверждение/отмена правки или соседняя
  диктовка), и фрагмент не удалось дописать за несколько попыток. Глава не
  тронута, а текст не потерян: запись `dictation_texts` остаётся не
  подтверждённой (или черновиком) и повторяется позже.
- «Целевая глава не выбрана или удалена. Текст сохранён как черновик.» —
  подтверждение без явной главы не нашло целевую главу записи: ответ
  `draft_saved`, глава не меняется, запись получает `state=draft`.
- «Откройте из бота» — нет `initData` или сервер ответил `401`; данные не
  запрашиваются.

**Бот не обрабатывает голосовые.** Голосовое обновление — немедленный no-op:
нет ответа, скачивания файла, автора, аудио, ASR/LLM, записи в главу или
`pending_dictations`. Голосовая диктовка существует только в TMA; если WebView
не поддерживает запись или доступ к микрофону запрещён, экран «Диктовка»
объясняет проблему по-русски без ссылки на чат бота и без запроса
`GET /api/session`. Активная книга и глава хранятся в БД и общие для всех
маршрутов API и экранов TMA.

## Telegram Mini App: сервер, авторизация и статика

Один процесс `node:http` обслуживает `/health`, `/ready`, JSON API `/api/*` и
собранный UI из `TMA_STATIC_DIR`. Исходная спецификация — `specs/003-tma/`.

- Авторизация — заголовок `X-Telegram-Init-Data` с исходной строкой `initData`.
  Сервер на каждом запросе проверяет HMAC-SHA256 (`WebAppData` → токен бота),
  сравнивает `hash` через `timingSafeEqual`, ограничивает `auth_date` окном
  `TMA_AUTH_MAX_AGE_SEC` (по умолчанию 24 ч) и не принимает дату из будущего.
  `user.id` — единственный источник владельца: `ownerId`, `userId` и
  `telegramId` в теле, query и URL игнорируются. Без валидной подписи данные
  недоступны: `401` с сообщением «Откройте мини-приложение из бота.».
- `GET /api/session` идемпотентно создаёт или находит автора по проверенному
  `telegram_id` и возвращает только публичные данные: имя/username, активные
  книгу и главу, `botUsername`, `publicUrl` и лимиты. Повторный запрос не
  создаёт второго автора.
- Удаление книги и главы: `DELETE /api/books/:bookId` и
  `DELETE /api/chapters/:chapterId` — тонкие обработчики поверх
  `BookService.deleteBook`/`ChapterService.deleteChapter`. Владелец берётся
  только из проверенного `initData`, id проверяется как UUID до SQL; успех —
  `204` без тела. `Idempotency-Key` не требуется (`IDEMPOTENT_ROUTES` не
  менялся): повтор, чужой, несуществующий и невалидный id дают одинаковый
  `404 not_found` («Не найдено.») без названий и id; без сервиса или базы —
  `503 tma_unavailable`. Удаление книги каскадно удаляет её главы и настройки
  книги, сбрасывает активную книгу/главу автора (`on delete set null`) и не
  затрагивает другие книги владельца. Удаление главы в той же транзакции
  перенумеровывает оставшиеся главы в `0…N-1`, сбрасывает активную главу
  книги и обнуляет `target_chapter_id`/`target_book_id` в `dictation_texts`;
  сами записи и черновики владельца остаются активными. Ответы и логи не
  содержат `ownerId`, названий, текста и внутренних ошибок.
- Книги: `GET /api/books` возвращает книги только владельца —
  `{ books, activeBookId }`, у каждой книги `id`, `title`, `isActive` и
  `createdAt`; пустой список — валидное состояние, а не ошибка. `POST /api/books`
  принимает `{ title }` (1…200 символов после `trim`), создаёт книгу и сразу
  делает её активной; ошибка валидации — `400 validation_error` с русским
  текстом, введённое название при этом не теряется на клиенте. Создание требует
  `Idempotency-Key`: повтор возвращает ту же книгу, параллельный дубль не
  создаёт вторую. `POST /api/books/:bookId/activate` переключает активную книгу
  владельца и возвращает `{ book, activeBookId }`; чужой и несуществующий id
  дают одинаковый `404 not_found` без названий и id. Активная книга хранится в
  `author_settings`, поэтому выбор переживает перезапуск и общий для всех
  маршрутов API и экранов TMA. Схемы запросов и ответов книг —
  `src/api/contracts.ts` (`zod` и выведенные типы): сервер валидирует вход и
  собирает ответы по ним, UI берёт оттуда только типы.
- Главы: `GET /api/books/:bookId/chapters` возвращает
  `{ book, activeChapterId, chapters, totalWords }` — главы в порядке
  `position`, у каждой `id`, `title`, `position` и `wordCount`. Пустая книга —
  `chapters: []` и `totalWords: 0`, а не ошибка; активная книга для чтения по
  явному `bookId` не нужна. `POST /api/books/:bookId/chapters` принимает
  `{ title }` (одна строка 1…200 символов), добавляет главу в конец книги и
  делает её активной; запрос требует `Idempotency-Key`, повтор второй главы не
  создаёт. `PATCH /api/chapters/:chapterId` переименовывает главу,
  `POST /api/chapters/:chapterId/move` с `{ direction: "up"|"down" }` меняет
  порядок и нормализует позиции `0…N-1` (на границе списка — без изменений), а
  `POST /api/chapters/:chapterId/activate` сохраняет активную главу в
  `book_settings`. Все операции отвечают актуальной структурой с пересчитанным
  объёмом. Название с переводом строки, пустое и длиннее 200 символов
  отклоняется `400 validation_error` с русским текстом и ничего не меняет;
  чужая или несуществующая книга/глава даёт одинаковый `404 not_found` без
  названий, текста и id. Активная глава хранится в `book_settings`, поэтому
  выбор переживает новый пул и рестарт.
- Текст главы: `GET /api/chapters/:chapterId` возвращает книгу, главу с полным
  `text` (без обрезки и нормализации), `position`, `wordCount` и
  `activeChapterId` этой книги. Пустой текст — `text: ""` и `wordCount: 0`, а не
  отсутствие поля; длинная глава отдаётся целиком, переводы строк и крайние
  пробелы сохраняются. Активная книга для чтения не нужна: `book.isActive`
  показывает, выбрана ли она, и в неактивной книге глава тоже читается. Чужая,
  несуществующая и невалидная глава дают одинаковый `404 not_found` с тем же
  телом и без названий, текста и id; в ответе нет аудио, правок и служебных
  полей БД (`bookId`, `createdAt`, `updatedAt` главы). Схема ответа —
  `chapterTextResponseSchema` в `src/api/contracts.ts`, она общая для сервера и
  UI.
- Голосовая диктовка TMA: `POST /api/dictation/audio` принимает сырое аудио
  MediaRecorder (`Content-Type: audio/webm|audio/mp4|audio/ogg`, параметры
  `codecs` отбрасываются) и обязательный заголовок `X-Audio-Duration-Sec`
  (целые секунды 1…600), требует `Idempotency-Key`. Сервер проверяет лимиты
  (600 с, 20 МБ `TMA_AUDIO_MAX_BYTES`), сохраняет исходное аудио в `AUDIO_DIR`
  с TTL 24 ч (`AUDIO_TTL_HOURS`) и `telegram_file_id = null`, затем выполняет
  **только ASR** и сохраняет распознанный сырой текст в `dictation_texts` как
  `unconfirmed`/`idle`, фиксируя активные книгу и главу на момент диктовки.
  LLM не вызывается; глава, её объём, `fragments` и `pending_dictations` не
  меняются. Успех — `200 { status: "recognized", text }` (схема
  `dictationAudioResponseSchema`, `text` — `DictationTextDetail` с `rawText`,
  `formattedText: null`, `state`, `formatStatus`, `target`); пустой результат
  ASR — `422 empty_result` без пустой записи, ошибка ASR — `502 asr_failed`,
  ошибки входа аудио — `400 validation_error`/`413`/`408`, повтор с тем же
  `Idempotency-Key` не создаёт второй текст. Исходное аудио и путь к файлу
  клиенту не возвращаются; блокировка «одна активная диктовка на автора»
  относится к ASR/текстовой диктовке и не блокирует фоновое форматирование и
  новую диктовку после сохранения текста.
- Текстовая диктовка TMA: `POST /api/dictation/text` принимает `{ text }`,
  требует `Idempotency-Key`, проходит прежнюю LLM-нормализацию и возвращает
  `{ status: "ok"|"pending", addedWords, chapter, pending, formatted, notice }`:
  при успехе текст дописывается в активную главу активной книги, без активной
  главы уходит в `pending_dictations` (`chapter: null`, TTL
  `PENDING_TTL_MINUTES` 60 минут). Исчерпанная дневная квота LLM — `200` с
  `formatted: false` и русским `notice`: текст сохраняется в главу или
  `pending_dictations` без форматирования. Остальные ошибки LLM/ASR дают `502
  llm_failed`/`asr_failed` без изменения главы (в правке — `502
  planning_failed`). `pending_dictations` и его TTL не изменились: новые
  голосовые тексты в него не попадают.
- Не подтверждённые тексты и черновики (`dictation_texts`, миграция
  `005_dictation_texts.sql`): таблица хранит `raw_text` и `formatted_text`,
  `state` (`unconfirmed`/`draft`), `format_status`
  (`idle`/`queued`/`running`/`ready`/`failed`), целевую книгу/главу
  (`target_book_id`/`target_chapter_id` с `on delete set null`), метки
  попыток форматирования и tombstone-поля подтверждения/удаления. Срок
  хранения — **бессрочно**, `expires_at`/TTL у таблицы нет; часовая очистка
  (`services/retention.ts`) удаляет только истёкшее аудио и `api_requests` и
  `dictation_texts` не трогает. Удаление и подтверждение мягкие: текст
  очищается, строка остаётся tombstone для идемпотентного повтора. Маршруты:
  - `GET /api/dictation/texts` — `200 { items }`: активные записи владельца
    (не подтверждённые и не удалённые), новые первыми; элемент содержит `id`,
    `state`, `formatStatus`, `preview` (первые 200 символов `raw_text`),
    `hasFormatted`, `target` `{ bookId, bookTitle, chapterId, chapterTitle }`
    или `null`, `createdAt`, `updatedAt`.
  - `GET /api/dictation/texts/:textId` — `200 { text }`: полные `rawText`,
    `formattedText`, статусы и цель; чужая, несуществующая, подтверждённая и
    удалённая запись дают одинаковый `404 not_found` без названий, текста и id.
  - `POST /api/dictation/texts/:textId/format` — `Idempotency-Key` обязателен;
    `202 { text }`: запись ставится в `queued` для фоновой очереди, повтор для
    `queued`/`running` возвращает текущее состояние без второй задачи, после
    `failed`/`ready` снова ставит задачу; сырой текст и глава не меняются.
  - `POST /api/dictation/texts/:textId/draft` — `Idempotency-Key`; `200 { text }`
    с `state=draft`, глава не меняется. Черновик — автоматический статус при
    подтверждении с удалённой/отсутствующей целевой главой.
  - `POST /api/dictation/texts/:textId/confirm` — `Idempotency-Key`; тело
    `{ variant: "raw"|"formatted", chapterId?: uuid }`. Успех — `200
    { kind: "appended", textId, chapter, addedWords }`; целевая глава не
    выбрана/удалена — `200 { kind: "draft_saved", textId, text, message }` с
    русским сообщением, глава не меняется; `formatted` без готового непустого
    текста — `409 format_not_ready`; конфликт CAS при дописывании —
    `409 chapter_busy` (текст остаётся активным и повторяемым); чужая или
    несуществующая явная глава — `404 not_found`. Запись идёт только через
    существующий CAS `ChapterService.appendToChapter` (ADR-044) и только по
    явному подтверждению; повтор подтверждения (в том числе с другим ключом)
    возвращает сохранённый результат и не добавляет текст второй раз.
  - `DELETE /api/dictation/texts/:textId` — `204` без тела: мягкое удаление
    своей записи и очистка текста; повторное удаление своей записи — `204`,
    чужая/несуществующая — `404 not_found`.
  Схемы `dictationTextsListResponseSchema`,
  `dictationTextDetailResponseSchema`, `dictationTextFormatResponseSchema`,
  `dictationTextDraftResponseSchema`, `dictationTextConfirmRequestSchema` и
  `dictationTextConfirmResponseSchema` (плюс `dictationTextErrorCodeSchema` с
  `validation_error`, `not_found`, `format_not_ready`, `chapter_busy`,
  `empty_result`, `tma_unavailable`) общие для сервера и UI; DTO без
  `ownerId` и служебных полей, владелец — только из `initData`. Ошибки — в
  общем конверте: `400 validation_error`, `404 not_found`, `409
  format_not_ready`/`chapter_busy`/`busy`, `422 empty_result`, `502
  asr_failed`, `503 tma_unavailable`. Мутирующие POST `format`/`draft`/
  `confirm` входят в `IDEMPOTENT_ROUTES` и без `Idempotency-Key` отклоняются
  `400 validation_error`. В логи идут только id, статусы, размеры и причины
  ошибок, без `raw_text`, `formatted_text`, `initData` и ключей.
- Фоновая очередь форматирования (`services/formatting-queue.ts`): живёт в
  процессе приложения без внешних брокеров, параллелизм 1, опрос
  `FORMAT_QUEUE_POLL_MS` 2 с и аренда `FORMAT_QUEUE_LEASE_MS` 5 минут —
  константы кода, новых переменных окружения нет. Воркер условно захватывает
  `queued → running` (`format_attempts + 1`), вызывает
  `LlmPort.formatTranscript(raw_text)` и сохраняет `formatted_text` +
  `ready` либо `failed` (ошибка LLM, включая `quota-exhausted`, сохраняет
  `raw_text`, главу не меняет и не пишет её автоматически). При старте и по
  истечении аренды зависшие `running` возвращаются в `queued`, поэтому
  перезапуск приложения не теряет задачи; удалённая или уже подтверждённая
  запись поздним результатом не перезаписывается и не возвращается в список.
  Очередь не использует блокировку диктовки и не трогает `fragments`/
  `pending_dictations`; останавливается в `shutdown` до закрытия пула.
- Отложенная диктовка (только текстовая): `GET /api/dictation/pending`
  возвращает `{ kind: "none"|"active"|"expired", expiresAt }`, а
  `POST /api/dictation/pending/apply` с `{ chapterId }` применяет текст к главе
  владельца ровно один раз (`{ kind: "applied", chapter, addedWords }`), при
  истечении `PENDING_TTL_MINUTES` — `{ kind: "expired" }` без изменения главы,
  повторное нажатие — `{ kind: "none" }`. Чужая глава даёт `404 not_found` без
  названий и id.
- Предпросмотр правки: `POST /api/edits/text` с `{ instruction }` и
  `POST /api/edits/audio` с сырым аудио (те же заголовки и лимиты, что у
  диктовки) строят план для активной главы, сохраняют его как `proposed` и
  возвращают `{ editId, chapterTitle, summary, fragment }`, где `fragment` —
  `{ paragraphIndex, before, after }` затронутого абзаца. Полный текст главы в
  ответе не отдаётся, `chapters.text` до подтверждения не меняется, инструкция
  и рукопись в логи не попадают. `GET /api/edits/:editId` возвращает тот же
  предпросмотр после перезагрузки страницы: фрагмент заново считается по
  сохранённому плану. Чужая, несуществующая и невалидная правка дают одинаковый
  `404 not_found`; без активной главы — `409 no_active_chapter` (до ASR и без
  записи аудио), пустая инструкция или пустая расшифровка — `400
  validation_error`, ошибка ASR/LLM — `502 asr_failed`/`planning_failed` без
  создания правки. Оба `POST` требуют `Idempotency-Key`: повтор получает ту же
  правку, параллельный дубль — `409 busy`. Схемы запроса и ответа —
  `editInstructionRequestSchema` и `editPreviewResponseSchema` в
  `src/api/contracts.ts`, общие с UI.
- План правки от LLM: `PLAN_EDIT_SYSTEM_PROMPT` в
  `src/adapters/llm-prompts.ts` требует плоский объект операции с обязательным
  полем `type` (`shorten_paragraph`, `move_block`, `delete_last`,
  `replace_text`) и запрещает обёртку `{"<тип>": {…}}`; примеры показывают
  форму всех четырёх операций и итоговый ответ
  `{ "summary": string, "operations": [ { "type": "…", … } ] }`. При этом
  `parseModelEditPlan` в `domain/edit-plan.ts` до строгой схемы
  `modelEditPlanSchema` (`zod`) терпимо нормализует только однозначную обёртку
  `{"<тип>": {…}}` без собственного `type`: один ключ известного типа,
  значение — обычный объект без вложенных `type` и имён операций; входной
  payload не мутируется и поля верхнего уровня не меняются. Обёртки с
  неизвестным типом, несколькими ключами, не-объектным значением или вложенным
  `type` по-прежнему дают `invalid-schema` (`502 planning_failed`), а схема,
  сохранённые планы и применение правки не ослаблены.
- Решение по правке: `POST /api/edits/:editId/apply` применяет сохранённый план
  и возвращает `{ kind: "applied", chapter }` — обновлённую главу с полным
  текстом и объёмом; `POST /api/edits/:editId/reject` переводит правку в
  `rejected` (`{ kind: "rejected" }`) и текст не меняет;
  `POST /api/edits/undo` восстанавливает `before_text` последней применённой
  правки активной главы и возвращает `{ kind: "undone", chapter, restoredWords }`.
  Применение и отмена идут одной транзакцией с блокировкой главы и сравнением
  `base_hash`/`after_text`, поэтому двойное нажатие, устаревший план и диктовка
  после правки не теряют текст. Повторное решение и устаревший план дают `409
  edit_already_decided`/`edit_stale`, правка не от активной главы — `409
  edit_not_active_chapter`, чужая правка — `404 not_found`, отсутствие активной
  главы — `409 no_active_chapter`; отмена при изменённой главе — `409
  chapter_changed`, отменять нечего — `409 nothing_to_undo`. `Idempotency-Key`
  этим маршрутам не нужен (решение идемпотентно условным статусом и CAS). Текст
  рукописи есть только в ответе применения/отмены для главы владельца; ошибки и
  отказ его не содержат. Схемы — `editApplyResponseSchema`,
  `editRejectResponseSchema` и `editUndoResponseSchema` в
  `src/api/contracts.ts`.
- Экспорт: `POST /api/export` принимает
  `{ scope: "book"|"chapter", targetId, format: "markdown"|"docx" }` и требует
  `Idempotency-Key`. Владелец берётся только из подписи, а файл уходит в личный
  чат автора (`chatId = telegramId`): TMA не получает содержимое и не скачивает
  его. Успех — `{ kind: "sent", filename, format }`; имя и MIME — из рендерера
  MVP (`.md`/`text/markdown` или `.docx`/OOXML), и адаптер Telegram передаёт MIME
  multipart-частью, поэтому файл не уходит как `application/octet-stream`.
  Пустая книга возвращает `{ kind: "empty-book", message }` без пустого файла и
  без отдельного сообщения в чат: текст показывает мини-приложение. Экспорт не
  требует активной книги или главы и не меняет активные настройки, текст и
  `updated_at` рукописи. Чужая, несуществующая и не-UUID цель даёт одинаковый
  `404 not_found` без названий и id; неверный формат — `400 validation_error`;
  сбой доставки — `502 export_failed` с русским сообщением; внутренняя ошибка
  (пул, диск, рендерер) — `500 internal_error` с причиной в логе, а без сервиса
  экспорта — `503 tma_unavailable`. Схемы запроса и ответа —
  `exportRequestSchema` и `exportResponseSchema` в `src/api/contracts.ts`;
  значения форматов и целей — `EXPORT_FORMATS`/`EXPORT_SCOPES` в
  `src/domain/export.ts`.
- Origin: `POST`/`PATCH`/`DELETE` принимаются только с `Origin`, равным origin
  `TMA_PUBLIC_URL`; чужой или отсутствующий Origin даёт `403`. `GET` без Origin
  допускается. Если `TMA_PUBLIC_URL` не задан, `/api` отвечает
  `503 tma_unavailable`.
- `/api/*` всегда отвечает JSON: неизвестный путь — JSON `404`, а не HTML.
- Идемпотентность: создающие и мутирующие `POST` (книга, глава, диктовка
  текстом и аудио, `format`/`draft`/`confirm` текстов и черновиков, предложение
  правки, экспорт) требуют заголовок `Idempotency-Key` с UUID. Без ключа или с
  невалидным UUID — `400 validation_error` до любых изменений.
  Сервер хранит результат 24 ч в `api_requests`: повтор возвращает сохранённый
  ответ, параллельный дубль получает `409 busy`, тот же ключ на другом
  маршруте — `409`, а ошибка провайдера освобождает ключ для повторной
  отправки. Зависшее резервирование старше 120 с перехватывается, часовая
  очистка удаляет истёкшие записи. Ключ и текст рукописи в логи не попадают, в
  сохраняемом ответе нет `initData`, токенов и аудио.
- Лимиты: JSON-тело — `TMA_JSON_MAX_BYTES` (64 КиБ), аудио —
  `TMA_AUDIO_MAX_BYTES` (20 МБ) потоковым счётчиком; таймауты 90 с (JSON) и
  180 с (аудио) ограничивают только чтение тела, а не обработку после него.
  Аудио TMA пишется в `.part`-файл каталога временных
  загрузок (`AUDIO_DIR/incoming`): он удаляется до ответа на успехе, `413`,
  `408`, обрыве клиента и ошибке записи, поэтому недописанных файлов не
  остаётся.
- Статика: `GET /` и не-API пути раздают `TMA_STATIC_DIR`, неизвестный путь без
  расширения — `index.html` (SPA-fallback). Хэшированные ассеты кэшируются
  `public, max-age=31536000, immutable`, `index.html` — `no-store`. Путь
  разрешается через `realpath`, поэтому `..` и symlink, ведущий за пределы
  каталога сборки, дают `404` и не отдают файл снаружи. Если сборки
  нет, `/` отвечает `503`, а `/health` и API работают. Заголовки:
  `Content-Security-Policy`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy: microphone=(self)`.
- Access-лог содержит только метод, шаблон пути, статус и время. Неожиданный
  сбой обработчика (`500`) дополнительно оставляет запись с `code`, `status` и
  `describeError` (имя и сообщение ошибки); `initData`, тело, имя автора, текст
  рукописи, ключи и строки подключения не логируются.

## UI мини-приложения: сборка и разработка

UI живёт в `web/` (React 19 + TypeScript + Vite + React Router + TanStack
Query) и собирается в `web/dist`, который раздаёт тот же HTTP-сервер из
`TMA_STATIC_DIR` (по умолчанию `./web/dist`). Отдельного процесса для UI в
production нет.

```sh
npm run build                 # backend + web/dist
npm run dev                   # сервер раздаёт собранный web/dist и API
npm run dev:web               # Vite + proxy /api для браузерной разработки
npm run build:web             # только UI, если backend не менялся
```

- `npm run dev` без аргументов раздаёт последнюю сборку `web/dist`; после
  изменения UI её нужно пересобрать (`npm run build:web`). Если сборки нет,
  `/` отвечает `503`, а `/health` и API продолжают работать.
- `npm run dev:web` поднимает Vite на `127.0.0.1:5173` и проксирует `/api` на
  сервер приложения (`VITE_API_ORIGIN`, по умолчанию `http://127.0.0.1:3000`).
  В браузере нет Telegram: адаптер возвращает пустой `initData`, приложение
  сразу показывает экран «Откройте из бота» и не запрашивает данные — это
  ожидаемое поведение, реальная TMA проверяется в Telegram.
- Единственный файл, читающий `window.Telegram.WebApp`, —
  `web/src/telegram/adapter.ts`. Экраны, компоненты и API-клиент получают
  `initData`, тему, safe-area и back-кнопку через `TelegramContext`; Telegram
  SDK-пакет не подключается. Мост `window.__SOFIA_NATIVE__` (та же форма данных)
  приоритетнее WebApp и предназначен для будущей оболочки WebView.
- API-клиент (`web/src/api/client.ts`) отправляет заголовок
  `X-Telegram-Init-Data`, ставит таймаут, разбирает конверт ошибки в
  `ApiError { status, code, message }` и на `401` переключает приложение на
  экран «Откройте из бота»; пустой `initData` даёт тот же экран до первого
  запроса. Экраны берут клиент из `ApiClientProvider`, поэтому компонентные
  тесты подменяют `fetchImpl` и не ходят в сеть. Загрузка аудио
  (`web/src/api/upload.ts`) идёт XHR с прогрессом, таймаутом и `abort()`,
  потому что `fetch` не показывает прогресс отправки.
- Экран «Книги» (`web/src/screens/BooksScreen.tsx`, T-007) загружает
  `GET /api/books` и показывает только книги владельца с признаком «Активная».
  Создание проверяет название 1…200 символов (`web/src/lib/validation.ts`,
  русская ошибка без потери ввода), блокирует кнопку на время запроса и идёт
  под одним `Idempotency-Key` на попытку, поэтому двойное нажатие не создаёт
  вторую книгу. Переключение активной книги обновляет список, а выбор хранится
  на сервере и виден после повторного открытия TMA. «Главы» ведут на
  `/books/<id>/chapters` выбранной книги. Пустой список показывает «У вас пока
  нет книг» и кнопку «Создать книгу»; длинный список не обрезается и
  прокручивается страницей. Загрузка, ошибки сети и API имеют повтор, `401`
  показывает «Откройте из бота» и не повторяется. Тесты —
  `web/src/screens/BooksScreen.test.tsx` на фейковом API без сети.
- Экран «Главы» (`web/src/screens/ChaptersScreen.tsx`, T-008) открывается по
  `/books/:bookId/chapters` и работает только с книгой владельца:
  `GET /api/books/:bookId/chapters` отдаёт структуру из проверенного `initData`.
  Показаны название книги, главы в порядке `position` с объёмом в словах, итог
  по книге и активная глава. Добавление проверяет название 1…200 символов
  (`web/src/lib/validation.ts`), блокирует кнопку на время запроса, идёт под
  одним `Idempotency-Key` на попытку и показывает новую главу активной сразу из
  ответа `201` — без полной перезагрузки. Переименование, «выше»/«ниже» и выбор
  активной обновляют структуру тем же ответом сервера, поэтому порядок остаётся
  непрерывным `0…N-1`; на границах списка перестановка недоступна, а ошибка
  действия показывает русский текст и не меняет список. Пустая книга
  показывает «Добавьте первую главу», экран без выбранной книги предлагает
  выбрать или создать книгу, а чужой/несуществующий `bookId` даёт «Не найдено.»
  без названий и id. «Открыть» ведёт на `/chapters/<id>`, а возврат в шапке
  самого списка глав — на `/books`. Тесты — `web/src/screens/ChaptersScreen.test.tsx`
  на фейковом сервере глав без сети и токенов.
- Удаление книги и главы в TMA (`web/src/screens/BooksScreen.tsx`,
  `ChaptersScreen.tsx`, `web/src/api/books.ts`/`chapters.ts`): кнопка
  «Удалить» с доступной подписью и зоной ≥44×44 px открывает внутри карточки
  или строки инлайн-подтверждение «Удалить?» с кнопками «Да» и «Отмена» — без
  модальных окон и ввода названия; одновременно открыто подтверждение только
  одного элемента. «Отмена» скрывает подтверждение и ничего не вызывает.
  «Да» отправляет `BooksApi.remove`/`ChaptersApi.remove`
  (`DELETE /api/books/:bookId` или `DELETE /api/chapters/:chapterId`, без
  `Idempotency-Key`), кнопки блокируются на время запроса (синхронный guard и
  `isPending`), повторное удаление невозможно. После `204` экран перечитывает
  данные с сервера: удаление книги убирает кэш структуры и инвалидирует список
  книг и черновики, удаление главы убирает кэш главы, инвалидирует структуру
  книги, список книг и черновики; позиции `0…N-1`, объёмы, активные
  книга/глава и цели черновиков приходят из обновлённых данных. При удалении
  активной книги/главы сервер сбрасывает активную сущность: список/структура
  показывают оставшиеся элементы без бейджа «Активная» с кнопкой выбора, а
  после удаления последней книги или главы — пустое состояние («У вас пока нет
  книг» / «Добавьте первую главу»); диктовка и «Черновики» продолжают
  работать. `404` (чужой или уже удалённый id) показывается как «Не найдено.»
  с обновлением списка/структуры без повтора, а `503`/сетевая ошибка оставляют
  элемент на месте и позволяют повторить удаление. Тесты —
  `web/src/screens/BooksScreen.test.tsx`,
  `web/src/screens/ChaptersScreen.test.tsx`,
  `web/src/test/e2e-deletion.test.tsx`.
- Экран «Глава» (`web/src/screens/ChapterScreen.tsx`, T-009, действия — T-015)
  открывается по `/chapters/:chapterId` и читает `GET /api/chapters/:chapterId`:
  показывает название книги, название главы, позицию, объём в словах и полный
  текст. Текст выводится блоком с `white-space: pre-wrap` и без ограничения
  высоты, поэтому переводы строк сохраняются, данные не обрезаются, а длинная
  глава прокручивается страницей. Полей ручного редактирования нет — экран
  только для чтения; действия ведут на свои экраны: «Диктовать» — диктовка
  (T-014), «Правка голосом» — инструкция правки (T-015), а «Отменить последнюю
  правку» вызывает `POST /api/edits/undo`. Перед отменой делается активной книга
  главы (если она не активна), а затем глава из URL: сервер ищет правку в
  активной главе активной книги, поэтому одной активации главы мало. Ответ
  обновляет текст
  и объём без перезагрузки, а `chapter_changed`, `nothing_to_undo` и
  `no_active_chapter` показываются понятным русским текстом и не теряют уже
  прочитанный текст. Пустой или пробельный текст даёт «Глава пока пустая»,
  загрузка — «Загрузка главы…», ошибка сети или API — русский текст с кнопкой
  «Повторить», а чужой/несуществующий `chapterId` — «Не найдено.» без названий,
  текста и id и без повтора. Возврат ведёт к главам книги (пока книга
  неизвестна — к списку книг), причём ссылка в шапке и Telegram BackButton
  используют один адрес и ведут в одно место. Тесты —
  `web/src/screens/ChapterScreen.test.tsx` на фейковом сервере главы без сети.
- Экран «Правка главы» (`web/src/screens/EditScreen.tsx`, T-015) открывается по
  `/chapters/:chapterId/edit` и делает главу из URL активной: сначала книгу,
  если она не активна, затем саму главу, потому что план правки строится для
  активной главы. Инструкция принимается голосом (`MediaRecorder` за портом →
  `AudioUploader` на `POST /api/edits/audio` с прогрессом и `abort`) или текстом
  (`POST /api/edits/text`, предел 2000 символов). Оба запроса идут под одним
  `Idempotency-Key` на попытку, поэтому повтор после обрыва получает ту же
  правку, а не вторую. Пока сервер отвечает, видно «Готовлю правку…», после
  ответа открывается `/edits/:editId`. Ошибка ASR/LLM, `409 busy` и сетевой
  сбой показываются русским текстом и позволяют повторить отправку: запись или
  введённая инструкция не теряются. «Отменить запись» не вызывает API. Тесты —
  `web/src/screens/EditScreen.test.tsx` на фейковом сервере правок без сети.
- Экран «Предпросмотр правки» (`web/src/screens/EditPreviewScreen.tsx`, T-015)
  открывается по `/edits/:editId` и восстанавливает предпросмотр из
  `GET /api/edits/:editId`, поэтому перезагрузка страницы не теряет правку:
  показаны `summary`, название главы и затронутый фрагмент «до/после».
  «Применить» вызывает `POST /api/edits/:editId/apply`, кладёт обновлённую главу
  в кэш и возвращает на `/chapters/:chapterId`; «Отменить» вызывает `reject` и
  текст главы не меняет. Устаревший план и повторное решение показываются
  русским текстом, не теряют фрагмент и не блокируют возврат; рядом есть
  «Построить правку заново». Длинный фрагмент прокручивается внутри своего
  блока, но данные не обрезаются — полный текст главы доступен по возврату.
  Чужая/несуществующая правка даёт «Не найдено.» без названий, текста и id и без
  повтора. Тесты — `web/src/screens/EditPreviewScreen.test.tsx` на фейковом
  сервере правок без сети.
- Экран «Диктовка» (`web/src/screens/DictationScreen.tsx`, T-014, спека 007
  T-005) открывается по `/chapters/:chapterId/dictate` и сразу делает главу из
  URL активной (`POST /api/chapters/:chapterId/activate`); если книга главы не
  активна, сначала активируется она (`POST /api/books/:bookId/activate`) —
  целевая книга и глава записи фиксируются на момент диктовки. Запись идёт
  через `MediaRecorder` с MIME по поддержке
  (`audio/webm;codecs=opus` → `audio/webm` → `audio/mp4`), битрейтом 32 кбит/с
  и моно; таймер показывает `мм:сс`, на 570 секундах появляется предупреждение,
  на 600 запись останавливается автоматически с сообщением о лимите 10 минут.
  «Отменить» до отправки очищает запись и не обращается к API, «Отменить» во
  время загрузки обрывает XHR (файл на сервере не создаётся). После остановки
  видны прогресс загрузки и «Расшифровываю…»; успешный ответ `200
  { status: "recognized", text }` содержит только ASR-текст и **не меняет
  главу**. Экран показывает распознанный текст целиком (прокрутка без обрезки)
  и действия «Записать в главу» (подтверждение `raw`), «Отформатировать»
  (фоновая задача: «В очереди на форматирование» → «Форматируется…» → «Готово:
  выберите вариант» или «Ошибка форматирования»), «Сохранить в черновик» и
  «Удалить/отклонить». После `ready` автор выбирает вариант «исходный»/«отформатированный»
  и подтверждает запись; ответ `appended` кладёт обновлённую главу и объём в
  кэш TanStack Query, `draft_saved` показывает «Целевая глава не выбрана или
  удалена. Текст сохранён как черновик.», `409 format_not_ready` — «Отформатированный
  текст ещё не готов.», `409 chapter_busy` — «Глава меняется слишком часто.
  Попробуйте ещё раз.» без потери текста. При ошибке форматирования доступны
  повтор, запись сырого текста, черновик и удаление. Несколько не подтверждённых
  текстов и идущее форматирование не блокируют новую диктовку. Текстовая
  вкладка (`POST /api/dictation/text`) не изменилась: блокирует кнопку,
  сохраняет введённый текст при ошибке и повторяет отправку с тем же
  `Idempotency-Key`, `409 busy` показывает «Дождитесь окончания обработки.»;
  отложенный текст `pending_dictations` показывается с выбором главы и
  применяется через `/api/dictation/pending/apply` один раз. Если запись
  недоступна (нет `MediaRecorder`, запрещён микрофон), экран объясняет проблему
  по-русски без ссылки на чат бота и без запроса `GET /api/session`; ссылка
  «Черновики» ведёт на `/drafts`. Тесты —
  `web/src/screens/DictationScreen.test.tsx`,
  `web/src/screens/DictationScreen.text.test.tsx`,
  `web/src/media/recorder.test.ts` и e2e `web/src/test/e2e-drafts.test.tsx` /
  `web/src/test/e2e-drafts-edge.test.tsx` на фейковых `MediaRecorder`,
  `AudioUploader`, ASR/LLM и API, без сети и микрофона.
- Экран «Черновики» (`web/src/screens/DraftsScreen.tsx`, спека 007 T-006)
  открывается по `/drafts` (ссылки «Черновики» есть в шапках «Книги», «Глава»
  и «Диктовка», возврат — на `/books`). Экран читает
  `GET /api/dictation/texts` (`web/src/api/dictation-texts.ts`) и показывает
  единый список не подтверждённых текстов и черновиков владельца, новые первыми:
  подпись этапа/статуса («Не подтверждено», «В очереди на форматирование»,
  «Форматируется…», «Готово: выберите вариант», «Ошибка форматирования»,
  «Черновик»), цель «Целевая глава: …» или признак черновика, превью и
  раскрытие полного текста через `GET /api/dictation/texts/:textId` в
  `<details>` без обрезки (прокрутка). Действия элемента: «Отформатировать»/
  «Повторить форматирование», «Записать в главу» (в целевую или выбранную
  книгу/главу из существующих списков), «Сохранить в черновик», «Удалить».
  Мутирующие `POST` идут под `Idempotency-Key` на логическую попытку (ключ
  переиспользуется при повторе после ошибки и сбрасывается при смене действия
  и после успеха), кнопки элемента блокируются на время запроса, а ответ
  точечно обновляет только свою запись — остальные элементы не меняются.
  Пока в списке есть `queued`/`running`, TanStack Query опрашивает список
  (`refetchInterval` 1000 мс) и останавливается без активных задач, поэтому
  статус сам меняется на «Готово…» или «Ошибка форматирования» без
  перезагрузки. Состояния: загрузка, пустой список «Черновиков пока нет»,
  ошибка сети/API с кнопкой «Повторить», чужая/несуществующая запись —
  «Не найдено.» без названий, текста и id и без повтора; длинные тексты
  прокручиваются и не обрезаются, `innerHTML`/`dangerouslySetInnerHTML` не
  используются. Проверки — `web/src/screens/DraftsScreen.test.tsx` (16 `it`),
  `web/src/test/e2e-drafts.test.tsx`, `web/src/test/e2e-drafts-edge.test.tsx`,
  `web/src/test/ui-gates.test.tsx` (семь экранов) и `web/src/routes.test.tsx`.
- Экран «Экспорт» (`web/src/screens/ExportScreen.tsx`, T-016) открывается по
  `/export` и отправляет файл книги или главы в чат бота: содержимое в
  мини-приложение не приходит, поэтому скачивания и предпросмотра здесь нет —
  только «Файл отправлен в чат бота» с именем файла. Книги владельца читаются
  `GET /api/books`, по умолчанию выбирается активная; после выбора книги видны
  её главы, итог и варианты «Вся книга»/«Глава». Формат Markdown или DOCX
  выбирается явно, кнопка блокируется на время запроса, а `Idempotency-Key` на
  выбранную цель и формат не даёт отправить второй файл при повторе. Пустая
  книга показывает сообщение без файла, ошибка — русский текст с «Повторить» и
  сохранённым выбором, а чужая/исчезнувшая цель — «Не найдено.» без повтора.
  Ссылка «Экспорт» на экране «Глава» открывает `/export` с предвыбором книги и
  главы; активная книга, глава и текст при экспорте не меняются. Тесты —
  `web/src/screens/ExportScreen.test.tsx` на фейковом сервере экспорта без сети.
- Маршруты: `/books`, `/books/:bookId/chapters`, `/chapters/:chapterId`,
  `/chapters/:chapterId/dictate`, `/chapters/:chapterId/edit`,
  `/edits/:editId`, `/export`, `/drafts`. Неизвестный маршрут ведёт на
  `/books`, невалидный или отсутствующий id — на ближайший родительский экран;
  возврат есть на каждом шаге (ссылка в шапке и Telegram BackButton).
- Визуальный стиль TMA (дизайн-система): тёплое направление «литературный
  дневник» — мягкий бумажный фон с градиентом (`--bg-gradient`), поверхности
  `--surface`/`--surface-elevated`/`--surface-muted`, терракотовый акцент в
  светлой теме и тёплый янтарный в тёмной; обе темы light/dark задаются
  `data-theme` (`colorScheme` Telegram, а при его отсутствии — яркость
  `themeParams.bg_color`) и проверяются на WCAG-контраст в
  `web/src/styles/tokens.test.ts`. `web/src/styles/tokens.css` задаёт шкалу
  теней `--shadow-sm`/`--shadow-md`/`--shadow-lg`, радиусы
  `--radius-sm`/`--radius`/`--radius-lg`/`--radius-pill`, типографику на
  системных шрифтах (`--font-size-xs…xl`, `--font-weight-*`,
  `--line-height`/`--line-height-tight`), видимый фокус
  `--focus-ring`/`--focus-ring-offset`/`--focus-ring-shadow`, токены движения
  `--transition-fast`/`--transition-base`/`--ease-standard`/`--motion-enter-y`/
  `--motion-press-scale`, safe-area через `env(safe-area-inset-*)` и
  `--tap-min: 44px` при mobile-first вёрстке 320–430 px. `global.css` задаёт
  базовую типографику, фон-градиент, ссылки, `:focus-visible` и глобальный
  блок `@media (prefers-reduced-motion: reduce)`, который отключает анимации,
  переходы, трансформации и плавную прокрутку. `web/src/styles/components.css`
  оформляет базовые компоненты (`Button` с вариантами primary/secondary/
  danger/ghost, спиннером и состоянием загрузки, `Field` с ошибкой,
  `Loading` со скелетоном и подписью, `Toast` с кнопкой закрытия и ролями
  `alert`/`status`, `Header` с переносом длинного текста) и все семь экранов
  TMA в едином языке: карточки книг/глав с бейджем активной, вкладки и панели
  диктовки, блоки «до/после», тона статусов черновиков, квитанция экспорта,
  стартовая карточка и инлайн-подтверждение удаления. Эффекты — только CSS:
  `@keyframes enter-up` (появление экрана/карточек/списков ≤250 ms),
  `details-reveal`, `loading-shimmer`, `toast-in`, `button-spin` и отклик
  `:active`; блок `@media (prefers-reduced-motion: reduce)` в
  `components.css` отключает движение и масштаб, оставляя статичный индикатор
  загрузки и подпись «Загрузка…». CSS-контракты длинных текстов
  (`.chapter-view__text` — `pre-wrap` без обрезки,
  `.edit-preview__fragment-text` и `.drafts__full-text` — прокрутка без
  обрезки) сохранены. Экраны и компоненты не используют `innerHTML` и
  `dangerouslySetInnerHTML`, тексты интерфейса на русском.
- В клиентский бандл не попадают `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`,
  `GROQ_API_KEY`, `OPENCODE_GO_API_KEY`, `OPENCODE_GO_SESSION`, `DATABASE_URL`,
  имена `OPENCODE_GO_*` и значения `initData`: имена и характерные
  формы значений проверяются по исходникам и по собранному бандлу в `npm test`
  (`SOFIA_TEST_BUILD=1`: `vite build` во временный каталог), а `npm run test:build`
  запускает только этот гейт. Собранный `web/dist/` указан в `app/.gitignore` и
  не коммитится.

### UI-гейты (T-018)

- `npm test` запускает оба проекта Vitest: `node` (`test/**/*.test.ts`) и
  `web` (`web/src/**/*.test.{ts,tsx}`), где `web` — jsdom + Testing Library.
  Тесты не ходят в сеть, не читают `.env` и не требуют токенов: `fetch`, XHR,
  `MediaRecorder`, часы и Telegram-адаптер подменяются фейками.
- Компонентные тесты покрывают семь экранов — «Книги», «Главы», «Глава»,
  «Диктовка», «Черновики», «Правка» (с предпросмотром) и «Экспорт» — и
  состояния loading/empty/error/pending с русскими текстами. Сквозные правила
  собраны в `web/src/test/ui-gates.test.tsx`: семь экранов, компонентные тесты
  и названия `it` для состояний, `initData` не появляется в DOM и консоли.
- Запрет `innerHTML`/`dangerouslySetInnerHTML`, отсутствие Telegram SDK вне
  `web/src/telegram/` и единственный читатель `window.Telegram.WebApp`
  проверяет `test/web-build.test.ts` по исходникам и по собранному бандлу
  (сборка входит в `npm test`) — один источник истины для этих правил.
- Тема light/dark из `themeParams`/`colorScheme`, safe-area, минимальная зона
  нажатия 44×44 px и mobile-first 320–430 px закреплены
  `web/src/telegram/context.test.tsx`, `web/src/telegram/adapter.test.ts` и
  `web/src/styles/tokens.test.ts` — проверяются CSS-токены и фактический
  `data-theme`/`theme-color` после рендера провайдера. Контракт нового
  визуального слоя — контраст ключевых пар обеих тем, обязательные токены,
  `:focus-visible`, CSS-классы компонентов и экранов, `@keyframes`/переходы
  ≤250 ms и блоки `@media (prefers-reduced-motion: reduce)` в `global.css` и
  `components.css` с сохраняющимся индикатором загрузки — тоже в
  `web/src/styles/tokens.test.ts`.
- Гигиена тестов (`web/src/test/setup.ts`, `web/src/test/hygiene.ts`): после
  каждого теста снимаются таймеры (включая фейковые, даже если тест сам вернул
  реальные часы), обрываются открытые XHR, возвращаются подменённые
  `XMLHttpRequest`/`MediaRecorder`/`fetch`, очищаются `QueryClient`-кэши
  приложения, а `console.error` означает провал теста, дублируется в `stderr`
  и возвращается оригинал после файла. Работа самой гигиены проверяет
  `web/src/test/hygiene.test.ts`.
- `npm run build` собирает backend (`tsc -p tsconfig.build.json` + SQL в
  `dist/`) и UI (`vite build` → `web/dist`), `npm run lint` проверяет
  `tsconfig.json` и `web/tsconfig.json`, `npm run build:web`/`npm run dev:web`
  собирают и поднимают только UI. Полноту документации по скриптам, путям,
  env-ключам и контрактным идентификаторам, а также разделы-контракты T-017
  (команды запуска, long polling и health-only, TTL 24 ч и лимиты, `no-store` и
  SPA-fallback, troubleshooting, пилотный чек-лист с чекбоксами, DOCX в
  LibreOffice Writer) проверяет `test/docs.test.ts` без привязки к точным фразам
  README, а сборку на секреты и Telegram SDK — `test/web-build.test.ts` (сборка
  включена в `npm test`).

## Портируемость: тонкая оболочка Android/iOS

UI уже отделён от Telegram, поэтому будущая нативная оболочка — это WebView с
мостом, а не второе приложение. React Native не нужен: экраны, API-клиент,
кэши, валидация и вёрстка остаются теми же, что в TMA.

- **Единственная точка Telegram** — `web/src/telegram/adapter.ts`. Это
  единственный файл UI, который читает `window.Telegram.WebApp`; экраны,
  компоненты и `web/src/api/client.ts` получают всё через `TelegramContext`.
  Контекст: `initData`, `colorScheme`, `themeParams`, `safeArea`, `ready()`,
  `expand()`, `showBackButton()`, `onBackButton()`, `openBot()`, `close()`.
  Экраны не импортируют Telegram SDK и не знают, откуда пришли данные.
- **Мост `window.__SOFIA_NATIVE__`** имеет тот же контракт и приоритетнее
  WebApp. Оболочка выставляет его в WebView до загрузки приложения:

  | Поле моста | Что передаёт оболочка |
  | --- | --- |
  | `initData` | подписанная строка Telegram `initData` для заголовка `X-Telegram-Init-Data` |
  | `colorScheme` | `"light"` или `"dark"`; при отсутствии тема считается по яркости `themeParams.bg_color` |
  | `themeParams` | палитра Telegram (`bg_color`, `text_color` и т.д.) |
  | `safeArea` | `{ top, right, bottom, left }` в пикселях для «челки» и жестов |
  | `ready`, `expand`, `showBackButton`, `onBackButton`, `openBot`, `close` | методы жизненного цикла; отсутствующие заменяются заглушками |

  Все поля и методы необязательны: оболочка может реализовать только
  `initData`, `themeParams` и `safeArea`, остальное станет no-op.
- **API-клиент переиспользуется как есть**: `web/src/api/client.ts` отправляет
  `X-Telegram-Init-Data`, ставит таймаут, разбирает `ApiError` и на `401`
  показывает «Откройте из бота». Менять его для оболочки не нужно — достаточно,
  чтобы мост отдал валидный `initData`.
- **Сборка переиспользуется как есть**: один и тот же `web/dist` раздаёт сервер
  (`TMA_STATIC_DIR`) или кладёт в assets оболочки; отдельной сборки под Android
  и iOS нет. SPA-fallback на `index.html` уже настроен, поэтому deep link вида
  `/chapters/<id>` открывается в WebView без правок маршрутов.
- **Сервер и домен не меняются**: владелец по-прежнему определяется только по
  проверенному `initData`, а книги, главы, диктовка, правки и экспорт идут через
  те же `/api/*` и сервисы. Оболочка не получает токен бота, ключи провайдеров и
  содержимое рукописи.
- **Что остаётся сделать оболочке** (вне текущей итерации): нативный вход в
  Telegram и получение `initData`, hosting WebView, тема и safe-area, back-жест,
  загрузка файлов из чата. Переписывать экраны, API-клиент и сервер не требуется.

Границы проверяются гейтами: `test/web-build.test.ts` запрещает Telegram SDK
вне `web/src/telegram/`, второй читатель `window.Telegram.WebApp`, `innerHTML` и
секреты в бандле; `web/src/telegram/adapter.test.ts` проверяет приоритет моста
над WebApp и браузерную заглушку; UI-тесты подменяют контекст и `fetchImpl` и не
ходят в сеть.

## Long polling: как бот получает сообщения

Бот работает на **long polling** Telegram Bot API, а не через webhook:

- приложение само открывает исходящие HTTPS-запросы к Telegram и держит
  соединение, пока Telegram не вернёт обновления; публичный URL, домен,
  сертификат и входящий порт не нужны;
- нужен только исходящий доступ в сеть к Telegram и к провайдерам Gemini/Groq;
- long polling стартует только если заданы **и** `TELEGRAM_BOT_TOKEN`, **и**
  `DATABASE_URL` (с применёнными миграциями). Если задана только одна
  переменная, приложение остаётся в режиме health-only и пишет предупреждение в
  лог;
- в long polling запрашиваются только `message` и `callback_query`; grammY
  живёт в `src/adapters/telegram/`, бизнес-логики в адаптере нет;
- **один процесс на токен**: второй экземпляр с тем же токеном конфликтует за
  `getUpdates` и теряет часть сообщений; для второго автора нужен не второй
  процесс, а второй Telegram-аккаунт в том же боте;
- по `SIGINT`/`SIGTERM` long polling и HTTP-сервер закрываются, таймер очистки
  аудио снимается, процесс завершается с кодом `0` (не дольше 5 секунд).

## Диктовка, аудио и TTL

- **Голос TMA (`POST /api/dictation/audio`) — только ASR.** Сервер сохраняет
  распознанный сырой текст в `dictation_texts` (`state=unconfirmed`,
  `format_status=idle`), фиксируя активные книгу и главу на момент диктовки;
  глава и её объём не меняются, пока автор не подтвердит запись. Форматирование
  запускается явным действием «Отформатировать» в фоновой очереди в процессе
  приложения и сохраняет `formatted_text` рядом с `raw_text`. Подтверждение
  `POST /api/dictation/texts/:textId/confirm` пишет выбранный вариант (`raw`
  или `formatted`) через CAS `appendToChapter`; без явной главы используется
  целевая глава записи, а если её удалили или не было — текст становится
  черновиком (`draft_saved`) и не меняет ни одну главу. Повтор подтверждения и
  `Idempotency-Key` не добавляют текст второй раз, а `409 chapter_busy`
  оставляет запись активной для повтора.
- **Текстовая диктовка TMA (`POST /api/dictation/text`) не изменилась:** LLM
  нормализует текст и дописывает его в конец активной главы активной книги
  владельца; без активной книги/главы отформатированный текст сохраняется в
  `pending_dictations` с TTL 60 минут (`PENDING_TTL_MINUTES`) и применяется один
  раз после выбора книги или главы. `pending_dictations` не удаляется и не
  меняется, но новые голосовые тексты в него не попадают; `dictation_texts`
  хранится бессрочно до подтверждения или удаления.
- **Лимит длительности — 10 минут (600 секунд).** Аудио длиннее отклоняется с
  понятным сообщением до ASR: запись не создаётся, глава не меняется. В TMA
  тот же лимит держит экран диктовки: запись останавливается на 600 секундах
  автоматически, на 570 показывается предупреждение, а
  `X-Audio-Duration-Sec` считается по таймеру клиента.
- Голос из TMA (`POST /api/dictation/audio`) уходит XHR с прогрессом, `abort`
  и таймаутом 180 секунд; текстовый (`POST /api/dictation/text`) — обычным
  JSON-запросом. Оба требуют `Idempotency-Key`, поэтому повтор после обрыва
  сети возвращает сохранённый ответ и не создаёт второй текст/запись в главе.
  Исходное аудио и путь к файлу клиенту не возвращаются.
- **Исходное аудио живёт 24 часа.** Файл сохраняется в `AUDIO_DIR` (файл
  `0600`, каталог `0700`) и регистрируется в `audio_files` с
  `expires_at = получение + AUDIO_TTL_HOURS`; автору аудио не отправляется.
- **Часовая очистка (`services/retention.ts`)** запускается сразу при старте и
  раз в час: удаляет файлы с истёкшим `expires_at`, ставит `deleted_at`, а
  также истёкшие `api_requests`. Сбой одного файла логируется и не прерывает
  остальные; просроченное или уже удалённое аудио не используется даже до
  физического удаления. `dictation_texts` и `pending_dictations` retention не
  трогает: бессрочные тексты и черновики переживают перезапуск и закрытие TMA.
- **Одна активная диктовка на автора** относится к ASR/текстовой диктовке:
  второй одновременный запрос до ответа получает `409 busy`, текст не
  перемешивается. Фоновая очередь форматирования идёт отдельно (параллелизм 1
  на процесс, опрос 2 с, аренда 5 мин) и не блокирует новую диктовку, а
  не подтверждённые тексты не мешают создавать следующие.
- Каждая диктовка пишет в `dictation_runs` только `download_ms`, `asr_ms`,
  `llm_ms`, `total_ms` и статус. Голос TMA (только ASR) получает статус
  `recognized` (`llm_ms` — `null`), текстовая диктовка — прежние `ok`,
  `unformatted`, `asr-error`, `llm-error`, `no-active-chapter`, `empty-result`.
  `unformatted` — текст сохранён без форматирования из-за дневной квоты LLM
  (в главу или `pending_dictations` попала сырая расшифровка либо исходный
  текст); у голоса TMA квота на фоновом форматировании даёт `format_status =
  failed`, сохраняет `raw_text` и не пишет в главу. Исчерпание квоты
  `LlmAdapter` распознаёт по `429` с маркером
  `generate_content_free_tier_requests` в теле или по повторному `429` после
  единственного разрешённого повтора и отдаёт `PlanningError` с причиной
  `quota-exhausted`; `RESOURCE_EXHAUSTED` сам по себе признаком квоты не
  считается. Текста рукописи, расшифровки, инструкции и данных автора в
  метриках и логах нет.
- Ошибка ASR у голоса TMA даёт `502 asr_failed` без пустой записи и без
  изменения главы; уже сохранённые `dictation_texts` не теряются, аудио
  остаётся доступным до истечения TTL, автор видит русское сообщение и может
  повторить. Ошибка фонового форматирования (квота, 4xx/5xx, таймаут,
  пустой/невалидный ответ) переводит запись в «Ошибка форматирования» и
  сохраняет сырой текст; доступны повтор форматирования, запись сырого текста
  в главу, черновик и удаление. Исключение для текстовой диктовки —
  исчерпанная дневная квота LLM: `200` с `formatted: false` и русским
  `notice`, текст сохраняется без форматирования в активную главу или
  `pending_dictations`; мини-приложение показывает предупреждение.
  **ASR по умолчанию — только Groq.** При пустом `ASR_PROVIDER` или
  `ASR_PROVIDER=groq` запрос идёт только на
  `https://api.groq.com/openai/v1/audio/transcriptions` (multipart
  `file`/`model`/`language=ru`/`response_format=json`, модель
  `whisper-large-v3-turbo`, `Authorization: Bearer <GROQ_API_KEY>`). Gemini не
  вызывается ни при успехе, ни при ошибке, ни при отсутствии `GROQ_API_KEY`;
  резервной попытки Gemini нет. Без `GROQ_API_KEY` запрос не отправляется:
  диктовка получает `TranscriptionError` → `502 asr_failed`, глава не меняется,
  аудио остаётся под TTL. Groq при 429/5xx получает не больше одного повтора с
  jitter и только при остатке бюджета `ASR_P95_BUDGET_MS`; 4xx (включая 403),
  таймаут, сетевая ошибка, пустой/невалидный JSON не повторяются. Явный
  `ASR_PROVIDER=gemini` сохраняет прежний Gemini-адаптер для совместимости:
  он разбирает наблюдаемые формы ответа (включая `steps[].content[].text`),
  при неразобранном `HTTP 200` делает одну резервную попытку
  `models/{model}:generateContent` с тем же аудио, при 429/5xx — один повтор на
  всю операцию Gemini (резервная форма второго повтора не получает) в остатке
  бюджета p95, а таймаут уходит в прежний fallback Groq при `GROQ_API_KEY`.
  Присутствие `GROQ_API_KEY` само по себе провайдера не переключает.
  **LLM по умолчанию — opencode-go.** При пустом `LLM_PROVIDER` или
  `LLM_PROVIDER=opencode-go` обе операции (`formatTranscript` и `planEdit`)
  идут на OpenAI-совместимый
  `POST https://opencode.ai/inference/go/openai/v1/chat/completions` с
  `Authorization: Bearer <OPENCODE_GO_API_KEY>`, моделью из
  `OPENCODE_GO_MODEL` (по умолчанию `deepseek-v4.1-flash`), сообщениями
  system/user и `response_format` JSON для плана; необязательный
  `x-opencode-session` ставится только при непустом `OPENCODE_GO_SESSION`.
  Gemini не создаётся и не вызывается; `GEMINI_API_KEY` для работы по умолчанию
  не требуется. Промпты и строгая проверка плана (`parseModelEditPlan`/
  `buildEditPlan`) общие с Gemini. Без `OPENCODE_GO_API_KEY` сетевых запросов
  нет: `PlanningError` даёт `502 llm_failed` в текстовой диктовке и `502
  planning_failed` в правке, глава не меняется; у голоса TMA фоновая задача
  форматирования переходит в `failed` с сохранённым `raw_text` и без
  HTTP-ошибки диктовки. 429/5xx получают не больше одного повтора с
  jitter и только в остатке `LLM_P95_BUDGET_MS`; 4xx/403, таймаут, пустой или
  невалидный JSON и неприменимый план не повторяются. Явный
  `LLM_PROVIDER=gemini` сохраняет прежний Gemini-адаптер (включая повторы и
  квоту T-034/T-035); присутствие `OPENCODE_GO_API_KEY` само по себе провайдера
  не переключает, а `NODE_ENV=production` `opencode-go` не запрещает.
- Правка: экран «Правка» TMA принимает инструкцию голосом или текстом, ждёт
  решение, показывает `summary` и фрагмент «до/после»; текст меняется только
  после «Применить», «Отменить» оставляет главу прежней. `POST /api/edits/undo`
  отменяет последнюю применённую правку; если после неё была диктовка или другая
  правка — «глава изменилась».
- Отложенная расшифровка (`pending_dictations`, только текстовая диктовка)
  живёт `PENDING_TTL_MINUTES` (60 минут); повторный выбор не дублирует текст,
  просроченный текст не применяется. Не подтверждённые голосовые тексты и
  черновики хранятся в `dictation_texts` бессрочно и от этого TTL не зависят.

## Экспорт: форматы и временные файлы

Экран «Экспорт» TMA — выбор книги владельца, «вся книга» или «глава», затем
формат. Активная книга и глава не требуются; файл собирает сервер и отправляет
в личный чат автора, TMA получает квитанцию. Отмена на экране завершает сценарий
без файла и без изменения данных.

**Форматы**

| Формат | Что внутри | Имя и MIME |
| --- | --- | --- |
| Markdown (`.md`) | `# Книга`, `## Глава`, текст в порядке `position`; для одной главы — `# Глава` и текст | `<слаг>-YYYY-MM-DD.md`, `text/markdown` |
| DOCX (`.docx`) | OOXML через пакет `docx`: заголовок книги/главы — Heading 1, главы книги — Heading 2, абзацы через пустую строку; валиден по OOXML и открывается в LibreOffice Writer | `<слаг>-YYYY-MM-DD.docx`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |

Имя файла — транслит названия и дата UTC, например `moya-kniga-2026-02-14.md`.
Заголовки схлопываются в одну строку, чтобы перевод строки в названии не создал
поддельный заголовок.

**Временные файлы**

- Экспорт собирается во временный файл в `EXPORT_DIR` (`./data/exports`, файл
  `0600`, каталог `0700`) и удаляется в `finally` — после отправки и при ошибке
  отправки, поэтому после успешного экспорта каталог пуст.
- Если процесс упал посередине экспорта, оставшийся файл безвреден: его можно
  удалить вручную (`rm` внутри `data/exports`), на данные книги он не влияет.
- Пустая книга (нет глав) даёт сообщение без файла. Чужая или неизвестная книга
  или глава — «Книга не найдена.»/«Глава не найдена.» без названий и id, файл не
  создаётся. В логах только тип экспорта, формат, число глав и объём.

## Команды бота и вход в TMA

Бот отвечает только за вход в мини-приложение; голосовые обновления он
игнорирует (ADR-055):

- `/start` — короткий текст и inline-кнопка `web_app` «Открыть TMA» с
  `TMA_PUBLIC_URL`; без переменной кнопки нет, а текст объясняет, что TMA не
  настроена. При старте long polling best-effort ставится меню-кнопка с той же
  ссылкой; ошибка Bot API не мешает polling.
- `/help` — где что делать; меню действий не показывается.
- Любая другая команда — подсказка открыть TMA. Старые команды (`/book_new`,
  `/books`, `/chapters`, `/edit`, `/undo`, `/export` и т.п.) и старые
  inline-кнопки не меняют данные: callback получает ответ-подсказку, текст в чат
  не диктуется и не переключает книгу.
- Голосовое обновление — немедленный no-op: бот не скачивает файл, не заводит
  автора, не вызывает ASR/LLM и сервисы, не создаёт `dictation_texts`,
  `audio_files`, `pending_dictations` или запись в главу и **ничего не
  отвечает** (ни ошибки, ни подсказки). Голосовая диктовка — только в TMA:
  ASR-текст → `dictation_texts` → подтверждение (ADR-052, ADR-053, ADR-055).
- `GET /api/session` по-прежнему отдаёт публичные данные и `botUsername`, но
  экран «Диктовка» ссылку на чат бота не показывает и этот запрос не делает.

## Тесты и гейты

```sh
npm test        # vitest run: проекты node и web + скан бандла, без сети, .env и живого Postgres
npm run test:build  # только гейт сборки: vite build во временный каталог + скан бандла
npm run lint    # tsc --noEmit для сервера и tsc -p web/tsconfig.json для UI
npm run build   # dist/ с копией SQL-миграций и web/dist через vite build
```

- Внешние вызовы (Telegram, Gemini/Groq, файловое хранилище) — за портами и
  адаптерами; в тестах это фейки. SQL проверяется на `pg-mem`.
- `vitest.config.ts` объявляет два проекта: `node` (`test`, без DOM) и `web`
  (`web/src`, jsdom + Testing Library). Тесты UI не ходят в сеть: `fetch`,
  `XMLHttpRequest` и адаптер Telegram подменяются фейками, `initData` —
  тестовое значение в памяти.
- `test/web-build.test.ts` проверяет исходники на имена и характерные значения
  секретов, Telegram SDK, `innerHTML`/`dangerouslySetInnerHTML` и прямые чтения
  `window.Telegram.WebApp` вне адаптера. Настоящий `vite build` во временный
  каталог и скан готового бандла входят в `npm test` (`SOFIA_TEST_BUILD=1`),
  поэтому секреты в сборке ловит штатный прогон гейтов; `npm run test:build`
  запускает только этот файл.
- `test/e2e.test.ts` проходит путь автора на фейковых Telegram/ASR/LLM: вход в
  TMA, книги и главы, голосовую диктовку TMA (ASR → `dictation_texts` →
  подтверждение) и текстовую диктовку, правку с подтверждением и отменой,
  экспорт Markdown и DOCX, второй автор без доступа к первому, старые
  команды/callback и голосовые бота как no-op, метрики и отчёт p50/p95.
  Сценарий диктовки и черновиков дополнительно закреплён в
  `test/api-dictation-texts.test.ts`, `test/dictation-texts.test.ts`,
  `test/dictation-texts-service.test.ts`, `test/formatting-queue.test.ts`,
  `test/formatting-queue-restart.test.ts` и e2e
  `web/src/test/e2e-drafts.test.tsx` / `web/src/test/e2e-drafts-edge.test.tsx`
  (удалённая целевая глава, `409 chapter_busy`, повтор ключа, рестарт очереди,
  матрица изоляции двух авторов). Удаление книги и главы с
  инлайн-подтверждением и обновлением списка/структуры/кэшей закреплено в
  `test/api-books.test.ts` (DELETE, `204`, `404`, `503`, каскад),
  `test/api-chapters.test.ts` (DELETE, перенумерация `0…N-1`, сброс активной
  главы), `test/api-isolation-matrix.test.ts`, `test/owner-isolation.test.ts`,
  `web/src/test/e2e-deletion.test.tsx` и сценарии удаления в
  `test/e2e.test.ts`; правило разбора обёртки плана правки — в
  `test/edit-plan.test.ts`, `test/opencode-llm.test.ts`,
  `test/llm-adapter.test.ts` и `test/e2e-edit-wrapper.test.ts`.
- Opt-in тесты на живом Postgres (`test/chapter-append-live.test.ts`,
  `test/chapter-positions-live.test.ts`, `test/edit-transaction-live.test.ts`,
  `test/api-requests-live.test.ts`, `test/migrate-live.test.ts`) включаются
  только при заданном `TEST_DATABASE_URL`; без неё они пропускаются. Все файлы
  используют одну тестовую базу, а миграции не рассчитаны на параллельный
  запуск, поэтому живой прогон идёт последовательно:
  `TEST_DATABASE_URL=… npx vitest run --project node --no-file-parallelism test/chapter-append-live.test.ts test/chapter-positions-live.test.ts test/edit-transaction-live.test.ts test/api-requests-live.test.ts test/migrate-live.test.ts`.
  База должна быть выделенной: тесты создают авторов и книги и не чистят общую
  базу; `migrate-live` применяет схему идемпотентно.
- `test/config.test.ts` проверяет полноту `.env.example` (единственный тест
  полноты шаблона), а `test/docs.test.ts` — что README называет все переменные
  конфига, новые маршруты (включая `DELETE /api/books/:bookId` и
  `DELETE /api/chapters/:chapterId`), удаление в TMA, правило обёртки плана
  правки и `type` в промпте, визуальный стиль и `prefers-reduced-motion`, экран
  `/drafts`, статусы, ADR и что документация не содержит секретов и обещаний
  обработки голосовых ботом; неизменность ручного чек-листа владельца с
  чекбоксами зафиксирована отдельной проверкой.
- Тесты не ходят во внешнюю сеть, не содержат ключей и не требуют `.env`;
  каждый закрывает свои серверы, пулы и временные каталоги.
- LibreOffice в автоматических гейтах не нужен: OOXML проверяется распаковкой
  ZIP и well-formed XML, открытие в Writer — шаг пилота.

Расчёт p50/p95 можно проверить без базы:

```sh
npm run latency -- --fixture test/fixtures/latency-runs.json
```

## Пилотный чек-лист US-1…US-7

Пилот выполняется на развёрнутой по HTTPS TMA с живыми Telegram, Groq,
opencode-go и Postgres (Gemini по умолчанию не вызывается). Проверяйте на
**Android и iOS, по две последние мажорные версии
каждой ОС** (например, две актуальные версии Android и две актуальные версии
iOS; точные номера ОС и версии Telegram зафиксируйте в отчёте). Создайте
тестовую книгу (не рукопись) и второй Telegram-аккаунт для проверки изоляции.
Автоматический аналог — `npm test` (`test/e2e.test.ts` и
`web/src/test/e2e-*.test.tsx`), но живой пилот проверяет реальные Telegram,
ASR, LLM и WebView.

### Подготовка

- [ ] TMA развёрнута по публичному HTTPS: `curl https://<домен>/health` и
      `curl https://<домен>/ready` отвечают `200`, HTTP перенаправляется на
      HTTPS, сертификат валиден (шаги — [`deploy/README.md`](deploy/README.md)).
- [ ] `npm ci` и `npm test` зелёные на том же коммите, что развёрнут; локальная
      проверка UI — `npm run build` (backend + `web/dist`) и `npm run dev`.
- [ ] В `deploy/.env` (или локальном `app/.env`) заполнены
      `TELEGRAM_BOT_TOKEN`, `GROQ_API_KEY`, `OPENCODE_GO_API_KEY`,
      `DATABASE_URL`, `TMA_PUBLIC_URL`; для ASR по умолчанию `ASR_PROVIDER`
      пуст (`groq`), для LLM `LLM_PROVIDER` пуст (`opencode-go`), при
      необходимости — `OPENCODE_GO_MODEL` и `OPENCODE_GO_SESSION`;
      `GEMINI_API_KEY` нужен только для явного `LLM_PROVIDER=gemini` или
      `ASR_PROVIDER=gemini`; `DATABASE_SSL=require`, если Postgres облачный;
      `OPENCODE_GO_API_KEY` хранится только в локальном env стенда (`0600`) и
      не вынесен в чат, отчёт и issue.
- [ ] В BotFather у бота есть публичный адрес TMA; `/start` показывает кнопку
      «Открыть TMA», а меню-кнопка ведёт туда же.
- [ ] Заведены тестовая книга без рукописи и второй Telegram-аккаунт.
- [ ] Для быстрой проверки TTL можно поставить `AUDIO_TTL_HOURS=1` в локальном
      окружении (по умолчанию 24 часа) и вернуть `24` после проверки.
- [ ] Под рукой раздел [«Откат»](#откат-tma--бот-и-предыдущая-версия): пилот
      считается пройденным только с проверенным откатом.

### US-1. Вход в TMA из бота

- [ ] На каждом проверяемом устройстве (Android и iOS, две последние мажорные
      версии) `/start` → «Открыть TMA» открывает мини-приложение и экран «Книги»
      без команд и меню действий.
- [ ] Показаны только книги владельца; у второго аккаунта — только его книги.
- [ ] Прямая ссылка на TMA в браузере без `initData` не даёт доступа: экран
      «Откройте из бота» (или `401`), данные не запрашиваются, автор не
      создаётся.
- [ ] Старые inline-кнопки и команды из истории чата не меняют данные:
      отвечают подсказкой открыть TMA.
- [ ] Голосовое в чат бота работает как резервная диктовка: текст появляется в
      активной главе (или ждёт выбора главы) и не дублирует диктовку из TMA.
- [ ] Тема light/dark следует теме Telegram, safe-area не обрезает шапку и
      кнопки на устройствах с «чёлкой» и жестами.

### US-2. Экран «Книги»

- [ ] Список книг показывает активную книгу; переключение сохраняется после
      повторного открытия TMA и перезапуска приложения.
- [ ] Создание книги с названием 1…200 символов добавляет её в список и делает
      активной; пустое название и название длиннее 200 символов дают русскую
      ошибку без потери ввода.
- [ ] Двойное нажатие «Создать» не создаёт вторую книгу; ошибка сети
      показывает «Повторить».
- [ ] Пустой список показывает «У вас пока нет книг» и кнопку «Создать книгу»;
      длинный список прокручивается без обрезки.

### US-3. Экран «Главы»

- [ ] Структура книги: главы в порядке `position`, объём каждой и итог по книге;
      активная глава выделена.
- [ ] Добавление, переименование, «выше»/«ниже» и выбор активной сохраняются
      после возврата на экран и перезагрузки TMA; порядок остаётся `0…N-1`, на
      границах списка перестановка недоступна.
- [ ] Название проверяется (1…200 символов, одна строка); ошибка на русском,
      введённый текст не теряется.
- [ ] Пустая книга предлагает «Добавьте первую главу»; экран без книги
      предлагает выбрать или создать книгу; чужая книга даёт «Не найдено.» без
      названий и id.

### US-4. Экран «Глава»

- [ ] Полный текст выбранной главы, название книги и главы, позиция и объём;
      переводы строк сохранены, длинная глава прокручивается и не обрезается;
      полей ручного редактирования нет.
- [ ] Кнопки «Диктовать», «Правка голосом», «Отменить последнюю правку» и
      «Экспорт» доступны; «Экспорт» открывает экран с предвыбранной главой.
- [ ] «Отменить последнюю правку» восстанавливает текст; повторная отмена даёт
      «нечего отменять», а после диктовки — «глава изменилась» и не
      перезаписывает новый текст.
- [ ] После успешной диктовки или правки новый текст и объём видны без полной
      перезагрузки приложения.
- [ ] Возврат по ссылке в шапке и системной/Telegram-кнопкой «Назад» ведёт в
      одно место — к главам книги.

### US-5. Экран «Диктовка»

- [ ] Запись стартует по кнопке, таймер идёт `мм:сс`; на 570 с появляется
      предупреждение, на **600 с (10 минут)** запись останавливается
      автоматически и сразу отправляется с сообщением о лимите.
- [ ] После остановки виден прогресс загрузки и «Расшифровываю…»; текст с
      пунктуацией и абзацами дописывается в конец активной главы, экран
      показывает добавленный текст и новый объём без перезагрузки.
- [ ] «Отменить» во время записи и во время загрузки не меняет главу и не
      создаёт файл на сервере; повторная отправка во время обработки
      заблокирована.
- [ ] Текстовая диктовка работает через ту же нормализацию; ошибка сохраняет
      введённый текст и повтор с тем же `Idempotency-Key` не дублирует его;
      параллельная диктовка даёт «Дождитесь окончания обработки.».
- [ ] Лимиты сервера: аудио длиннее 600 с и больше 20 МБ отклоняется без записи
      в главу и без файла в `AUDIO_DIR`; исходное аудио живёт 24 часа.
- [ ] Если WebView не поддерживает запись или микрофон запрещён, экран
      объясняет это по-русски и предлагает голосовое в чат бота; голосовое
      fallback дописывает текст в активную главу.
- [ ] Без активной главы текст уходит в ожидание и применяется один раз после
      выбора главы в TMA.

### US-6. Экран «Правка» и предпросмотр

- [ ] «Правка голосом» принимает инструкцию голосом и текстом; пока сервер
      отвечает, видно «Готовлю правку…», затем открывается предпросмотр с
      `summary` и фрагментом «до/после».
- [ ] «Применить» меняет только активную главу: текст и объём обновляются;
      «Отменить» оставляет текст прежним.
- [ ] «Отменить последнюю правку» на экране «Глава» возвращает текст; если
      после правки была диктовка — «глава изменилась», повторная отмена —
      «нечего отменять».
- [ ] Устаревший план и повторное решение дают понятные сообщения
      (`409 edit_stale`/`edit_already_decided`), не теряют предпросмотр и не
      применяют план дважды.
- [ ] Перезагрузка страницы предпросмотра не теряет правку; длинный фрагмент
      прокручивается внутри блока и не обрезается.
- [ ] Ошибка ASR/LLM (`502`) и сетевой сбой показываются по-русски, инструкция
      не теряется и повтор не создаёт вторую правку.

### US-7. Экран «Экспорт»

- [ ] Экспорт всей книги в Markdown: файл `‹слаг›-YYYY-MM-DD.md` приходит в чат
      бота, внутри заголовки и текст в порядке глав; в TMA только квитанция
      «Файл отправлен в чат бота», скачивания нет.
- [ ] Экспорт выбранной главы в Markdown и DOCX: в файле только эта глава.
- [ ] DOCX открывается в LibreOffice Writer без предупреждения о повреждении:
      Heading 1/2 и кириллица на месте (шаги — в разделе
      [«Ручная проверка DOCX в LibreOffice Writer»](#ручная-проверка-docx-в-libreoffice-writer)).
- [ ] Пустая книга даёт сообщение без файла; чужая или исчезнувшая цель —
      «Не найдено.» без названий и id; после экспорта `EXPORT_DIR` пуст.
- [ ] Повторное нажатие и повтор после ошибки не отправляют второй файл;
      активная книга, глава и текст рукописи не меняются.

### Два аккаунта, прямая ссылка и старые входы

- [ ] Второй Telegram-аккаунт видит только свои книги, главы, правки и экспорт;
      чужие id дают «Не найдено.» без названий, текста и id.
- [ ] Данные первого автора после действий второго не изменились: те же книги,
      главы, объём и активный выбор.
- [ ] Прямая ссылка без `initData` на каждом устройстве не открывает данные и
      не создаёт автора.
- [ ] Старые inline-кнопки и команды (в том числе `book:*`, `ch:*`, `edit:*`,
      `exp:*`) не меняют данные и не дублируют диктовку.
- [ ] Оба автора работают одновременно: диктовки одного не блокируют другого и
      не попадают в чужую главу.

### Замер p95 (нефункциональное требование)

Пилот: **10 живых диктовок длительностью 1–10 минут** (1, 2, 3, 4, 5, 6, 7, 8,
9 и 10 минут), выполненных из TMA на живом HTTPS-развёртывании. Дождитесь
ответа после каждой, чтобы диктовки не блокировали друг друга; бюджет — **p95
от остановки записи до текста ≤ 60 с**.

```sh
npm run latency                 # последние 500 записей из dictation_runs
npm run latency -- --limit 10   # ровно пилотные десять диктовок
```

- [ ] Сделано 10 диктовок 1–10 минут, все со статусом `ok`.
- [ ] `npm run latency -- --limit 10` печатает число записей, p50/p95/max по
      скачиванию, ASR, LLM и общему времени, цель `p95 ≤ 60 с` и запас.
- [ ] **p95 общего времени ≤ 60 с.** Метрики — только статус и миллисекунды, без
      текста рукописи, расшифровки, инструкции и данных автора.
- [ ] Если `p95 > 60 с` (скрипт завершится кодом `1` и напечатает превышение):
      - вырос `asr_ms` — проверьте `GROQ_API_KEY`, `ASR_PROVIDER` (по умолчанию
        Groq `whisper-large-v3-turbo`, Gemini не вызывается) и доступ/VPN до
        Groq; прежний Gemini-адаптер доступен только явным
        `ASR_PROVIDER=gemini`, смена решения — через ADR-009 и новое решение в
        `app/memory/decisions/`;
      - вырос `download_ms` — проверьте канал и размер голосовых (≤ 20 МБ);
      - вырос `llm_ms` — проверьте `OPENCODE_GO_API_KEY`, `LLM_PROVIDER`
        (по умолчанию opencode-go, Gemini не вызывается), `OPENCODE_GO_MODEL`,
        `LLM_TIMEOUT_MS` и объём текста; повтор разрешён только в остатке
        бюджета p95;
      - зафиксируйте решение ADR и повторите замер теми же 10 диктовками.
- [ ] Результат замера (дата, p50/p95, провайдер) записан в отчёт пилота без
      текста рукописи и персональных данных.

## Откат: TMA → бот и предыдущая версия

Откат проверяется на пилоте и занимает минуты: данные (книги, главы, текст,
активные настройки) остаются в Postgres, меняется только канал доступа.

**1. Быстрый откат на бота без TMA.** Уберите `TMA_PUBLIC_URL` из окружения
(или оставьте пустым) и перезапустите приложение:

```sh
# deploy: правка deploy/.env на сервере, затем из каталога app/deploy
cd app/deploy && docker compose up -d app
# локально: правка app/.env и перезапуск из каталога app
npm run dev
```

- `/api/*` отвечает `503 tma_unavailable`, кнопка «Открыть TMA» в `/start` не
  показывается, мини-приложение данных не получает. Ранее установленная
  меню-кнопка может остаться в клиенте Telegram и вести на недоступную страницу —
  сбросьте её средствами Bot API/BotFather или верните `TMA_PUBLIC_URL`.
- Голосовые обновления бот игнорирует (ADR-055): без TMA голосовая диктовка
  и текстовые действия недоступны, а книги, главы, текст, правки, черновики и
  активный выбор остаются в Postgres и не удаляются. `dictation_texts` хранится
  бессрочно и переживает откат.

**2. Откат на предыдущую версию приложения.** Пересоберите предыдущий коммит
или верните сохранённый образ и поднимите Compose; порядок, бэкап `pg_dump` и
проверка — в [`deploy/README.md`](deploy/README.md), разделы «Обновление» и
«Откат».

```sh
cd app/deploy
docker compose up -d --build   # с предыдущим кодом/образом
curl -fsS https://<домен>/health
curl -fsS https://<домен>/ready
```

- Миграции идут только вперёд: если откат требует старой схемы, восстановите
  дамп из раздела «Бэкап», иначе приложение может не пройти `/ready`.
- Локальный туннель: остановите `cloudflared`/`ngrok`; старый адрес туннеля
  перестаёт работать, а несовпавший `TMA_PUBLIC_URL` даёт `403 forbidden_origin`
  — обновите переменную и перезапустите сервер.

**3. Проверка отката (пилот).**

- [ ] `/health` отвечает `200`; `/ready` — `200` (или ожидаемый `503` без базы),
      в логах нет ошибок конфигурации.
- [ ] `/start` не показывает кнопку TMA, а голосовое в чат бота дописывает текст
      в активную главу.
- [ ] Прямая ссылка на TMA после отката не даёт доступа к данным.
- [ ] Текст и объём контрольной главы до и после отката совпадают; повторная
      отправка голосового не дублирует ранее записанный текст.

## Ручная проверка DOCX в LibreOffice Writer

Валидность OOXML-архива проверяется автоматически: тест распаковывает файл,
требует `[Content_Types].xml`, `_rels/.rels` и `word/document.xml`, проверяет
well-formed XML, заголовки и текст. Открытие в LibreOffice — отдельный шаг
пилота: предупреждение о повреждении зависит от версии Writer и ОС.

Можно открыть DOCX, полученный через `/export`, или собрать файл напрямую — без
базы, токена и сети:

```sh
npx tsx -e "import { writeFile } from 'node:fs/promises'; import { renderBookDocx } from './src/adapters/export/docx.ts'; void (async () => { const data = await renderBookDocx('Пилотная книга', [{ title: 'Глава 1', position: 0, text: 'Проверка кириллицы: ёжик, «София», Йошкар-Ола.' }, { title: 'Глава 2', position: 1, text: 'Второй абзац.' }]); await writeFile('/tmp/sofia-pilot.docx', data); })();"
```

1. Откройте `/tmp/sofia-pilot.docx` в LibreOffice Writer (File → Open).
2. Убедитесь, что **нет** диалога «файл повреждён» / «corrupt» и Writer не
   предлагает восстановление.
3. В Навигаторе (View → Navigator) видны заголовки: «Пилотная книга» —
   Heading 1, «Глава 1» и «Глава 2» — Heading 2, в порядке глав.
4. Кириллица читается без «?» и кракозябр: `ёжик, «София», Йошкар-Ола`.
5. Удалите временный файл: `rm /tmp/sofia-pilot.docx`.

Если предупреждение появилось, файл не прошёл пилот: зафиксируйте версию
LibreOffice и ОС, проверьте распаковку (`word/document.xml` должен открываться
как XML) и заведите дефект — автоматический тест структуры при этом остаётся
зелёным, поэтому одного `npm test` недостаточно.

## Troubleshooting

**`npm run dev` не стартует, в логе ошибка конфигурации.** Сообщение называет
переменную и правило (например, `APP_PORT: должен быть целым числом`), но не
значение. Исправьте переменную в `app/.env` или окружении; пустые значения
считаются незаданными.

**`/health` не отвечает.** Проверьте, что процесс жив и порт совпадает с
`APP_PORT`/`PORT`/`3000`; по умолчанию сервер слушает `127.0.0.1` (`HOST`),
поэтому с другого хоста он недоступен. Порт занят — задайте другой `APP_PORT`.

**Бот молчит, `/health` отвечает.** Нет `TELEGRAM_BOT_TOKEN` и/или
`DATABASE_URL` — приложение в режиме health-only, в логе предупреждение с
причиной. При отсутствии токена `/health` покажет `bot: "disabled"`; если токен
есть, а базы нет — `bot: "enabled"` при `db: "unknown"`, но long polling всё
равно не запустится. Заполните обе переменные в `app/.env` и перезапустите.
Помните: `npm run dev` читает `.env` только из текущего каталога (`app/`).

**`/ready` отвечает `503`.** Пул не подключён или миграции не применены:
проверьте `DATABASE_URL`, доступность Postgres и `npm run migrate`. `/health`
при этом может отвечать `200` — это liveness, а не readiness.

**TMA показывает «Откройте мини-приложение из бота» (`401`).** Запрос пришёл без
`initData` или подпись не прошла: прямая ссылка в браузере, `initData` старше
`TMA_AUTH_MAX_AGE_SEC` (24 ч), подпись не сходится с `TELEGRAM_BOT_TOKEN` или не
задан `TMA_PUBLIC_URL`. Откройте приложение из `/start` бота; токен и публичный
origin должны быть заданы в `app/.env`.

**TMA отвечает `403 forbidden_origin`.** `Origin` запроса не совпадает с origin
`TMA_PUBLIC_URL`. Открывайте приложение по тому же адресу, что указан в
`TMA_PUBLIC_URL`; `POST`/`PATCH`/`DELETE` без `Origin` отклоняются намеренно.

**Туннель открылся, но кнопка ведёт на старый адрес или запросы дают `403`.**
Одноразовый адрес cloudflared/ngrok меняется при перезапуске туннеля. Обновите
`TMA_PUBLIC_URL` до нового origin (без пути, query и fragment) и перезапустите
сервер:
`TMA_PUBLIC_URL` читается при старте и участвует в кнопке бота, меню-кнопке и
проверке `Origin`. Старый адрес в переменной — самая частая причина `403` при
рабочем `/health`.

**TMA отвечает `409 busy`.** У автора уже идёт активная ASR/текстовая диктовка
или построение правки: дождитесь ответа, экран показывает «Дождитесь окончания
обработки.». Повтор с тем же `Idempotency-Key` после ошибки безопасен, а
параллельный дубль намеренно отклоняется. `409 no_active_chapter` — нет активной
главы: выберите главу в TMA. `409 chapter_busy` — текст главы менялся
непрерывно и выбранный вариант не удалось дописать (глава при этом не тронута,
запись `dictation_texts` остаётся не подтверждённой или черновиком): повторите
подтверждение позже. `409 format_not_ready` — запрошен вариант `formatted`, но
фоновая задача ещё не завершилась или завершилась ошибкой: дождитесь статуса
«Готово: выберите вариант», повторите форматирование или запишите сырой текст.
`409 edit_stale` — глава изменилась после построения плана, `409
edit_already_decided` — правка уже применена или отклонена: постройте правку
заново. `409 chapter_changed`/`nothing_to_undo` при отмене значат, что после
правки был новый текст или отменять больше нечего.

**TMA отвечает `413 payload_too_large`.** Аудио больше 20 МБ
(`TMA_AUDIO_MAX_BYTES`) или JSON больше 64 КиБ (`TMA_JSON_MAX_BYTES`). Сократите
запись (лимит 600 с) или текст инструкции; сервер не создаёт файл и не меняет
главу. Заодно проверьте, что Caddy/reverse proxy не режет тело раньше — в
`deploy/Caddyfile` лимит 21 МБ.

**TMA отвечает `502 asr_failed`, `llm_failed`, `planning_failed` или
`export_failed`.** Это сбой внешнего шага, а не данных: ASR/LLM-провайдер не
ответил или вернул неразбираемый ответ (`asr_failed` в голосовой диктовке,
`llm_failed` в текстовой диктовке, `planning_failed` в правке), либо Bot API не
доставил файл экспорта (`export_failed`). Глава и правка не меняются, ключ
идемпотентности освобождается — нажмите «Повторить»; уже сохранённые
`dictation_texts` не теряются. Ошибка фонового форматирования голоса TMA не
даёт `502` диктовке: запись получает статус «Ошибка форматирования» с
сохранённым сырым текстом, а повтор форматирования запускается из «Черновиков»
или «Диктовки». Исключение — исчерпанная дневная квота LLM в текстовой
диктовке: она отвечает `200` с `formatted: false` и предупреждением, текст
сохраняется без форматирования (см. `429` ниже), а не `502`. Проверьте
`GROQ_API_KEY` для ASR (Groq по умолчанию, Gemini не вызывается),
`OPENCODE_GO_API_KEY` для LLM (opencode-go по умолчанию, Gemini не
вызывается), `GEMINI_API_KEY` только для явного `LLM_PROVIDER=gemini` или
`ASR_PROVIDER=gemini`, квоты провайдера и доступ к Bot API; причина пишется в
лог без текста рукописи и ключей. Если ошибка повторяется, сохраните время,
маршрут и статус из лога — этого достаточно для диагностики.

**`/` отвечает `503` «Сборка мини-приложения не найдена».** Нет `index.html` в
`TMA_STATIC_DIR` (`./web/dist`): соберите UI или укажите каталог сборки.
`/health`, `/ready` и `/api` при этом работают.

**`npm run dev:web` показывает «Откройте из бота», и данных нет.** Это
ожидаемое поведение браузера без Telegram: `initData` пустой, приложение не
делает запросов к данным. Для проверки экранов в браузере это нормально, а
реальный сценарий проходите в Telegram по HTTPS-туннелю или на развёрнутой TMA.
Если в Telegram видна старая версия UI, пересоберите `web/dist`
(`npm run build:web`) — сервер раздаёт последнюю сборку.

**`npm run migrate` завершился кодом `1`.** Без `DATABASE_URL` скрипт прямо
просит задать переменную. Если переменная есть: Postgres не запущен, база не
создана, строка подключения некорректна или нет прав. Ошибка не печатает строку
подключения и пароль; для облачной базы нужен `DATABASE_SSL=require`.

**`long polling остановлен с ошибкой` или `409 Conflict`.** С тем же токеном
работает другой экземпляр бота либо для токена установлен webhook. Остановите
лишний процесс; если webhook ставили раньше вручную, удалите его средствами
BotFather/Telegram — при long polling webhook не используется.

**Groq отвечает `401`/`403`.** Проверьте `GROQ_API_KEY` в `app/.env`: ключ
передаётся только заголовком `Authorization` и не печатается в логах. `403` из
России обычно означает блокировку Groq по IP — на стенде/телефоне нужен VPN
(настраивается вне кода). При явном `ASR_PROVIDER=gemini` проверяйте
`GEMINI_API_KEY`. Ключи храните только в окружении.

**opencode-go отвечает `401`/`403`, `429`/`5xx` или «не удалось получить ответ модели».**
Проверьте `OPENCODE_GO_API_KEY`, `OPENCODE_GO_MODEL` (по умолчанию
`deepseek-v4.1-flash`) и при необходимости `OPENCODE_GO_SESSION`: ключ и сессия
передаются только заголовками и не печатаются в логах. Без
`OPENCODE_GO_API_KEY` сетевых запросов нет: диктовка получает `502 llm_failed`,
правка — `502 planning_failed`, глава не меняется. 4xx/403, таймаут, пустой или
невалидный JSON и неприменимый план не повторяются; 429/5xx получают не больше
одного повтора с jitter и только в остатке `LLM_P95_BUDGET_MS`. Ключ подписки
агентов хранится только в локальном env стенда с правами `0600`, не в
репозитории, логах и бандле. Возврат к прежнему Gemini-адаптеру — только явным
`LLM_PROVIDER=gemini` и `GEMINI_API_KEY`; по умолчанию Gemini не вызывается.

**Gemini ответил `200`, а расшифровка не пришла (явный `ASR_PROVIDER=gemini`).**
Адаптер Gemini разбирает известные формы ответа `/v1beta/interactions`
(`output`, `output_text`, `steps[].content[].text`,
`candidates[].content.parts[]`). Если ни одна не дала текста, он делает одну
резервную попытку `models/{model}:generateContent` с
`inlineData`/`transcriptionConfig` и тем же ключом в заголовке; второго повтора
на 429/5xx это не добавляет. Если текста нет и там — `TranscriptionError`
(«не удалось расшифровать»); в этом явном режиме сохраняется прежний fallback
Groq при заданном `GROQ_API_KEY`. По умолчанию (`ASR_PROVIDER` пуст или `groq`)
Gemini не вызывается вовсе: сбой Groq сразу даёт `502 asr_failed`, глава не
меняется, аудио остаётся доступным до `expires_at` (24 часа). В логе —
`form-fallback` с провайдером, моделью, статусом, длительностью и размером,
без аудио и текста.

**`429` или «провайдер недоступен».** У free tier есть дневные и минутные лимиты
(см. `specs/002-mvp/plan.md` §7). Для основного `opencode-go` временный `429` и
`5xx` получают один повтор, только если остаётся бюджет p95; после неудачи
диктовка получает `502 llm_failed`, правка — `502 planning_failed`. В явном
`LLM_PROVIDER=gemini` (и прежнем `ASR_PROVIDER=gemini`) действует квота Gemini:
временный `429` (поминутный rate limit) без признака дневной квоты и `5xx`
получают один повтор, только если остаётся бюджет p95; если он удался,
диктовка идёт обычным путём. Признак исчерпанной дневной квоты Gemini — `429` с
маркером
`generate_content_free_tier_requests` в теле или повторный `429` после
единственного разрешённого повтора; `RESOURCE_EXHAUSTED` сам по себе квотой не
считается, потому что это статус любого `429`. Такой `quota-exhausted` не ждёт
сброса внутри запроса: в текстовой диктовке сервер отвечает `200` с
`formatted: false` и русским предупреждением, сохраняет исходный текст без
форматирования в активную главу либо в `pending_dictations` с обычным TTL
(`смотри «Диктовка, аудио и TTL»`), а `dictation_runs.status` пишет
`unformatted` вместо `llm-error`. У голоса TMA LLM вызывается только фоновой
очередью форматирования: квота переводит запись в «Ошибка форматирования»
(`format_status=failed`) с сохранённым `raw_text`, глава не меняется, автор
видит русское сообщение и может повторить форматирование или записать сырой
текст. В правке `quota-exhausted` по-прежнему даёт `502 planning_failed`: план
без LLM не строится. При таймауте ASR не повторяется и даёт `502 asr_failed`;
в явном режиме `ASR_PROVIDER=gemini` сохраняется прежний fallback Groq, если
задан `GROQ_API_KEY`. Если дневная квота исчерпана — дождитесь сброса или
смените провайдера решением ADR; текст диктовки при этом не потерян.

**«Аудио длиннее 10 минут».** Лимит — 600 секунд, проверяется до ASR и
сохранения файла. Разбейте запись на части.

**«Запись пустая» или ошибка загрузки аудио.** Файл больше 20 МБ
(`TMA_AUDIO_MAX_BYTES`), MIME не поддерживается, длительность вне 1…600 или
тело пустое: сервер отвечает `400`/`413` без файла в `AUDIO_DIR`, без записи
`audio_files` и без изменения главы.

**Диктовка «ушла в ожидание» (`pending_dictations`).** Это только текстовая
диктовка: нет активной книги или главы, поэтому текст сохранён в
`pending_dictations` (TTL `PENDING_TTL_MINUTES`, 60 минут). Выберите главу в
TMA — текст применится один раз; просроченный не применяется. Голос TMA в
`pending_dictations` не пишет: его текст лежит в `dictation_texts` бессрочно до
подтверждения или удаления.

**Текст не появился в главе после голосовой диктовки.** Это ожидаемо: голос
TMA сохраняет ASR-текст в `dictation_texts` и не меняет главу до явного
подтверждения. Откройте «Диктовку» или «Черновики» (`/drafts`), выберите
вариант (`raw`/`formatted`) и нажмите «Записать в главу». Если целевая глава
удалена или не выбрана, запись останется черновиком — выберите главу вручную.

**Аудио не удаляется.** Очистка идёт при старте и раз в час; проверьте
`AUDIO_TTL_HOURS`, `deleted_at`/`expires_at` в `audio_files` и права на
`AUDIO_DIR`. Сбой удаления одного файла не прерывает остальные и повторяется на
следующем часу.

**Экспорт не приходит или «Книга не найдена».** Книга должна принадлежать этому
автору и содержать главы; чужие и неизвестные id дают одинаковый ответ без
названий. Если процесс упал посреди экспорта, в `data/exports` мог остаться
временный файл — удалите его вручную.

**p95 больше 60 секунд.** Смотрите шаг «Замер p95»: какой этап дал вклад,
решение — в ADR, замер повторите теми же диктовками.

**`npm ci` падает.** Проверьте версию Node (нужен 22+) и что `package-lock.json`
не менялся локально; нативные модули проекту не нужны.

**Где посмотреть логи.** JSON в stdout/stderr; `LOG_LEVEL=debug` подробнее.
Токены, строки подключения и тексты рукописи маскируются и не пишутся. Не
вставляйте в issues содержимое `.env` и полные логи без проверки.

## Секреты и данные

- Ключи, токены и строки подключения — только в локальном `app/.env` или
  переменных окружения. В коде, тестах, фикстурах, документации, логах и
  коммитах их нет; в репозитории — только `.env.example` с пустыми значениями.
- Ошибки конфига и логов называют переменную и правило, но не значение;
  `describeError` маскирует строку подключения и токены.
- Текст рукописи, расшифровки и инструкции не попадают в логи, метрики и отчёт
  p95 — только статусы, размеры, объёмы и миллисекунды.
- Исходное аудио живёт не дольше `AUDIO_TTL_HOURS` (24 часа); файлы `0600`,
  каталоги `0700`. `data/` в `.gitignore`.
- Если секрет попал в лог/коммит — отзовите его у провайдера и замените в
  `.env`; в репозиторий исправление не коммитьте со значением.
