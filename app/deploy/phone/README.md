# Стенд «София» на Linux-телефоне без контейнеров

Скрипты запускают и обновляют приложение на Linux-телефоне нативным Node.js и
нативным Postgres, без Docker, Docker Compose, контейнеров и локального
Whisper. Прод-артефакты `deploy/Dockerfile`, `deploy/docker-compose.yml`,
`deploy/Caddyfile` стендом не используются и не меняются.

## Требования к Linux-телефону

- Linux с bash и стандартными утилитами (`cp`, `chmod`, `tail`, `nohup`);
  скрипты не требуют root и не вызывают `sudo`.
- **Node.js 22 LTS или новее** (`node --version` → `v22+`) и `npm`.
- **Postgres 16+ нативно**: в `PATH` должны быть `initdb`, `pg_ctl`, `psql`
  одной версии 16+. На Debian/Ubuntu пакет `postgresql` кладёт утилиты в
  `/usr/lib/postgresql/<версия>/bin` — добавьте каталог в `PATH` или сделайте
  симлинки. Пакеты системы ставятся штатным менеджером (это может требовать
  root на этапе установки пакетов; сами скрипты стенда root не требуют).
- **`cloudflared`** в `PATH` — для публикации TMA через quick tunnel
  (`./stand.sh tunnel` поднимает туннель, обновляет `TMA_PUBLIC_URL` и
  меню-кнопку бота; `install` проверяет наличие `cloudflared`).
- Свободный локальный порт из `APP_PORT`/`PORT` (по умолчанию `3000`) и порт
  локального Postgres из `DATABASE_URL` (например `54329`).
- Доступ в интернет к Groq и opencode-go. В России для Groq нужен VPN на
  телефоне (настраивается вне скриптов; без VPN Groq отвечает `403`).

## Локальный env-файл

Файл: **`app/deploy/phone/.env`**. Он указан в `app/.gitignore`, в
репозиторий не попадает и обязан иметь права **0600**. В репозитории лежит
только шаблон `app/deploy/phone/.env.example` с именами переменных и пустыми
значениями; `install`/`start`/`update`/`status`/`health` принудительно
выставляют `0600` и не печатают значения переменных.

```sh
cd app/deploy/phone
cp .env.example .env
chmod 600 .env
$EDITOR .env   # локально, не коммитить
```

Заполните:

| Переменная | Назначение |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | токен BotFather: long polling, проверка `initData`, вход в TMA |
| `TELEGRAM_BOT_USERNAME` | имя бота без `@` для ссылки «Открыть бота в Telegram» (необязательно) |
| `GROQ_API_KEY` | ключ Groq ASR — основной провайдер по умолчанию (Gemini не вызывается) |
| `OPENCODE_GO_API_KEY` | ключ подписки opencode-go — основной LLM (форматирование и план правки) |
| `OPENCODE_GO_MODEL` | модель opencode-go; пусто = `deepseek-v4.1-flash` |
| `OPENCODE_GO_SESSION` | необязательная сессия opencode-go (`x-opencode-session`) |
| `DATABASE_URL` | строка подключения к локальному кластеру стенда: `postgres://sofia:<пароль>@127.0.0.1:54329/sofia`; пароль без `@`, `:`, `/` |
| `DATABASE_SSL` | `disable` для локального кластера |
| `APP_PORT` / `PORT` | порт HTTP-сервера (приоритет у `APP_PORT`, иначе `3000`) |
| `HOST` | `127.0.0.1` (по умолчанию); туннель публикует локальный порт |
| `TMA_PUBLIC_URL` | публичный HTTPS-origin TMA без пути; обновляется `./stand.sh tunnel` |
| `AUDIO_DIR`, `EXPORT_DIR` | каталоги данных; пусто = `./data/audio` и `./data/exports` от `app/` |
| `LOG_LEVEL`, `NODE_ENV` | логи и окружение приложения |
| `ASR_PROVIDER`, `LLM_PROVIDER`, `ASR_TIMEOUT_MS`, `LLM_TIMEOUT_MS`, `TMA_STATIC_DIR` | необязательные настройки приложения |

Пароль в `DATABASE_URL` должен состоять из простых символов без `@`, `:`, `/`.
Скрипты и приложение не печатают `DATABASE_URL`, пароль, токен бота и ключи;
хвосты логов дополнительно маскируются.

## Нативный Postgres стенда

Стенд поднимает **собственный локальный кластер** Postgres под пользователем
телефона (без root):

- данные кластера: `app/deploy/phone/state/postgres`;
- unix-сокет: `app/deploy/phone/state/postgres-socket`;
- superuser кластера: `postgres`, локальное подключение через сокет — trust,
  TCP — по паролю; `initdb` создаёт кластер при первом `install`;
- порт, роль и база берутся из `DATABASE_URL` (хост только `127.0.0.1` или
  `localhost`); роль и база создаются/обновляются при необходимости, повторный
  запуск идемпотентен;
- системный и чужий Postgres не используется и не останавливается: скрипты
  работают только с кластером в `state/postgres`;
- остановка стенда останавливает только свои процессы приложения и локальный
  кластер; данные кластера, `AUDIO_DIR`, `EXPORT_DIR` и `.env` переживают
  остановку и обновление.

Миграции применяет само приложение при старте (`runMigrations`), поэтому
`update`/`start` сначала поднимают Postgres и дожидаются `/ready` → 200.

## Операции скрипта

Единственная точка входа — исполняемый `app/deploy/phone/stand.sh`:

```sh
cd app/deploy/phone
./stand.sh install    # зависимости, сборка, каталоги, локальный Postgres, БД/роль
./stand.sh start      # Postgres (если нужно) и приложение в фоне + ожидание /health и /ready
./stand.sh status     # процессы и здоровье; код 0 только при живом приложении и 200/200
./stand.sh health     # проверить /health и /ready; код 0 только при 200/200
./stand.sh logs 100   # хвост лога приложения без секретов (по умолчанию 50 строк)
./stand.sh restart    # остановить (включая туннель) и запустить заново (идемпотентно)
./stand.sh update     # npm ci + сборка, перезапуск с миграциями, откат при ошибке
./stand.sh tunnel     # quick tunnel cloudflared → TMA_PUBLIC_URL → restart → меню-кнопка бота
./stand.sh tunnel-stop # остановить только cloudflared, оставив приложение и Postgres
./stand.sh stop       # SIGTERM → SIGKILL приложению, туннелю и остановка своего Postgres
```

Поведение операций:

- **`install`** проверяет `node` ≥22, `npm`, `initdb`/`pg_ctl`/`psql` Postgres
  16+ и `cloudflared`; при отсутствии печатает русскую ошибку с именем
  инструмента и возвращает ненулевой код. Затем создаёт `.env` из шаблона
  (0600), выполняет `npm ci` и `npm run build`, создаёт каталоги состояния,
  данных и логов, инициализирует и запускает локальный кластер Postgres,
  создаёт роль и базу по `DATABASE_URL`. Повторный запуск идемпотентен.
- **`start`** проверяет зависимости и env, поднимает Postgres (если остановлен),
  проверяет, что порт свободен, запускает `node dist/index.js` в фоне с окружением
  из `.env`, пишет pid и лог и ждёт `/health` → 200 и `/ready` → 200 с таймаутом
  (по умолчанию 30 с). При занятом порте, недоступной БД, раннем выходе или
  таймауте возвращает ненулевой код, печатает хвост лога без секретов и не
  оставляет запущенных процессов.
- **`stop`** завершает процесс приложения по pid (сначала `SIGTERM`, затем
  `SIGKILL`, если не завершился за 10 с) и останавливает только локальный
  кластер стенда. Повторная остановка — успешный no-op.
- **`restart`** идемпотентен: останавливает (если нужно) и запускает заново.
- **`update`** делает резервную копию `dist/` и `web/dist/`, выполняет `npm ci`
  и `npm run build`, поднимает Postgres и перезапускает приложение (миграции
  применяются при старте). Ошибка сборки возвращает предыдущую сборку и не
  трогает работающий процесс. Если новая версия не стала готова (`/health` или
  `/ready` не 200), скрипт останавливает её, возвращает предыдущую сборку,
  запускает её снова и возвращает ненулевой код. БД, данные (`AUDIO_DIR`,
  `EXPORT_DIR`) и `.env` сохраняются.
- **`status`** печатает состояние приложения и Postgres, коды `/health` и
  `/ready`; код возврата 0 только если процесс приложения жив и оба ответа 200.
- **`health`** проверяет живой pid приложения и `/health` + `/ready`; 0 только
  при 200/200.
- **`logs [N]`** печатает последние N строк лога приложения (по умолчанию 50)
  с маскированием секретов и пароля `DATABASE_URL`.
- **`tunnel`** (quick tunnel cloudflared) запускает
  `cloudflared tunnel --url http://127.0.0.1:<APP_PORT>`, читает stdout/stderr в
  `state/logs/cloudflared.log` с таймаутом и берёт первый валидный публичный
  HTTPS-origin `https://…trycloudflare.com` (строки без схемы `https://`, с
  путём или чужим доменом отбрасываются). Полученный origin атомарно (временный
  файл + rename, права `0600`) записывается в `TMA_PUBLIC_URL` файла
  `app/deploy/phone/.env` с сохранением остальных переменных и комментариев,
  после чего приложение перезапускается и скрипт ждёт `/health` и `/ready` → 200
  уже с новым origin. Затем вызывается Telegram Bot API
  `https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setChatMenuButton` с
  `menu_button` типа `web_app`, тем же URL и русским текстом кнопки «Открыть
  TMA»; успех подтверждается ответом `ok: true`. Токен берётся только из env и
  не печатается в выводе и логах. При ошибке записи env или готовности
  приложения скрипт останавливает туннель, возвращает предыдущий env (и прежний
  запуск приложения, если он был), не оставляет лишних процессов и возвращает
  ненулевой код.
- **`tunnel-stop`** останавливает только процесс `cloudflared` по
  `state/run/tunnel.pid`; приложение и Postgres продолжают работать. `stop`,
  `restart` и повторный `tunnel` также останавливают старый туннель, поэтому
  дублирующихся процессов cloudflared и приложения не остаётся. `update`
  перезапускает только приложение и сохраняет запущенный туннель.
- При отсутствии `TELEGRAM_BOT_TOKEN` команда `tunnel` сразу печатает русскую
  ошибку и завершается с ненулевым кодом, не меняя `TMA_PUBLIC_URL` и не
  запуская туннель. Если Telegram Bot API отклонил `setChatMenuButton`
  (HTTP-ошибка, `ok: false` или сеть/таймаут), скрипт печатает русское сообщение
  с кодом/описанием без токена и возвращает ненулевой код; новый туннель,
  приложение и `TMA_PUBLIC_URL` остаются согласованными на новом URL — исправьте
  токен или сеть и повторите `./stand.sh tunnel`.

Таймауты можно переопределить переменными окружения запуска
`SOFIA_STAND_START_TIMEOUT_SEC`, `SOFIA_STAND_PG_WAIT_SEC`,
`SOFIA_STAND_STOP_TIMEOUT_SEC`, `SOFIA_STAND_HEALTH_TIMEOUT_MS`,
`SOFIA_STAND_TUNNEL_TIMEOUT_SEC` (по умолчанию 30 с),
`SOFIA_STAND_TELEGRAM_TIMEOUT_MS` (по умолчанию 10000 мс).

## Публикация TMA через quick tunnel cloudflared

Quick tunnel не требует домена, named tunnel, Caddy и ACME-сертификатов: это
временный HTTPS-адрес на `trycloudflare.com`, который публикует локальный
`http://127.0.0.1:<APP_PORT>`. При каждом запуске `./stand.sh tunnel` URL
меняется, поэтому:

1. Запустите приложение (или дайте `tunnel` запустить его сам) и выполните
   `./stand.sh tunnel` из `app/deploy/phone`.
2. Дождитесь строки `туннель готов: https://…trycloudflare.com`: скрипт обновил
   `TMA_PUBLIC_URL` в `app/deploy/phone/.env`, перезапустил приложение и обновил
   меню-кнопку бота.
3. Откройте TMA заново из бота (кнопка меню `web_app` ведёт на новый URL).
   Старые вкладки/ссылки с прежним origin получат `403 forbidden_origin` —
   это ожидаемо: сервер сверяет `Origin` с `TMA_PUBLIC_URL`; закройте старую
   вкладку и откройте TMA из бота заново.
4. Остановите туннель командой `./stand.sh tunnel-stop` (приложение останется)
   или весь стенд командой `./stand.sh stop` (остановятся приложение, туннель и
   локальный Postgres). Повторный `./stand.sh tunnel` заменяет старый туннель,
   старый `TMA_PUBLIC_URL` и меню-кнопку новым адресом.

Ошибки `tunnel`: нет `cloudflared` в `PATH`; процесс `cloudflared` завершился
раньше публикации URL; URL не появился за таймаут; приложение не стало готово
(`/health`/`/ready` не 200) — во всех случаях печатается русская ошибка,
процессы туннеля и нового приложения завершаются, а `TMA_PUBLIC_URL` не
остаётся в несогласованном состоянии. Лог tunnel-вывода —
`app/deploy/phone/state/logs/cloudflared.log`; лог приложения —
`app/deploy/phone/state/logs/app.log`; секреты и токен бота в них не пишутся.
VPN для Groq настраивается на телефоне вне скриптов и вне кода: в России без
VPN Groq отвечает `403`, стенд и туннель это не обходят и прокси не настраивают.

## Файлы, логи и pid

Все изменяемые файлы стенда лежат в `app/deploy/phone/` и перечислены в
`app/.gitignore`:

| Путь | Назначение |
| --- | --- |
| `app/deploy/phone/.env` | локальные секреты, права `0600`, в git не попадает |
| `app/deploy/phone/state/logs/app.log` | stdout/stderr приложения (JSON-логи) |
| `app/deploy/phone/state/logs/cloudflared.log` | stdout/stderr quick tunnel cloudflared (без токена и ключей) |
| `app/deploy/phone/state/logs/postgres.log` | лог локального Postgres |
| `app/deploy/phone/state/logs/postgres-init.log` | лог первого `initdb` |
| `app/deploy/phone/state/run/app.pid` | pid приложения |
| `app/deploy/phone/state/run/tunnel.pid` | pid процесса cloudflared |
| `app/deploy/phone/state/postgres/postmaster.pid` | pid локального Postgres |
| `app/deploy/phone/state/postgres/` | данные локального кластера Postgres |
| `app/data/audio`, `app/data/exports` | данные по умолчанию (`AUDIO_DIR`, `EXPORT_DIR`) |

Проверить здоровье вручную (без секретов в выводе):

```sh
./stand.sh status
./stand.sh health
# или напрямую, порт из APP_PORT/PORT:
#   /health — 200 {"status":"ok",...}
#   /ready  — 200 только при готовом пуле и применённых миграциях
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
```

## Безопасность

- Секреты — только в `app/deploy/phone/.env` с правами `0600`; шаблон
  `.env.example` содержит только имена и пустые значения. Не передавайте
  секреты аргументами команд и не включайте `set -x` для env-файла.
- Скрипты не печатают значения переменных, `DATABASE_URL` с паролем, токен
  бота и ключи провайдеров; `logs` и хвосты логов при ошибках маскируют
  значения секретов и пароль в URL.
- `stop`/`start`/`update`/`tunnel`/`tunnel-stop` работают только с pid
  приложения и туннеля стенда (`state/run/app.pid`, `state/run/tunnel.pid`) и
  локальным кластером `state/postgres`; чужие процессы и чужие данные Postgres
  не затрагиваются (`update` не удаляет БД, данные и env). Процесс cloudflared
  запускается без переменных с токеном бота и ключами провайдеров, поэтому они
  не попадают в `state/logs/cloudflared.log`.
- Docker/Docker Compose/контейнеры не вызываются; локальный Whisper не
  используется; VPN для Groq настраивается на телефоне вне скриптов.

## Диагностика

- **Нет зависимости** (`node`, `npm`, `initdb`, `pg_ctl`, `psql`,
  `cloudflared`) — сообщение с именем инструмента и ненулевой код; установите
  пакет и повторите `./stand.sh install`.
- **Postgres не готов** — проверьте `state/logs/postgres.log`, порт и роль из
  `DATABASE_URL`; `./stand.sh start` заново поднимет кластер.
- **Порт занят** — сообщение `порт … уже занят`; остановите другой процесс или
  измените `APP_PORT` в `.env`.
- **Ошибка сборки/обновления** — текущий запуск не ломается; исправьте ошибку,
  повторите `./stand.sh update`, при необходимости — `./stand.sh logs`.
- **Права на `.env`** — скрипты выставляют `0600`; вручную:
  `chmod 600 app/deploy/phone/.env`.
- **`cloudflared` не выдал URL** — проверьте `state/logs/cloudflared.log`,
  наличие `cloudflared` в `PATH` и доступ в интернет; скрипт сам останавливает
  туннель и не меняет `TMA_PUBLIC_URL`. Повторите `./stand.sh tunnel`.
- **`403 forbidden_origin` в TMA** — адрес туннеля сменился при новом запуске;
  закройте старую вкладку и откройте TMA из бота заново (меню-кнопка обновлена
  скриптом). Прямая ссылка на старый `trycloudflare.com` больше не совпадает с
  `TMA_PUBLIC_URL`.
- **Ошибка Telegram Bot API (`setChatMenuButton`)** — в сообщении есть код и
  описание без токена; проверьте `TELEGRAM_BOT_TOKEN` в env и сеть, затем
  повторите `./stand.sh tunnel`. Без токена команда завершается сразу и не
  запускает туннель.

## Ограничение приёмки

Офлайн-тесты `app/test/phone-stand.test.ts` проверяют скрипты во временном
каталоге с фейковыми `node`/`npm`/`initdb`/`pg_ctl`/`psql`/`cloudflared`,
фейковым Telegram Bot API (подмена `fetch`), фейковым приложением и временным
env-файлом — без сети, живого Postgres, реального Telegram и Docker. Живой
прогон на Linux-телефоне с настоящими Node.js, Postgres, `cloudflared` и
реальным ботом выполняет вручную владелец (человек); отдельной задачи-приёмки с
evidence нет.
