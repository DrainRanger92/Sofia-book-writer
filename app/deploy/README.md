# Деплой «Софии» на один сервер

Runbook описывает размещение бота, HTTP API, мини-приложения (TMA) и Postgres на
одном сервере: Compose, Caddy с автоматическим HTTPS (ACME), health/ready,
автоперезапуск, ротация логов, бэкап, обновление и откат.

Артефакты лежат в `app/deploy/`:

| Файл | Назначение |
| --- | --- |
| `Dockerfile` | multi-stage сборка backend и `web/dist`; runtime без devDependencies, пользователь `node`, `HEALTHCHECK` на `/ready` |
| `docker-compose.yml` | сервисы `app`, `db` (`postgres:16-alpine`), `caddy`; volume `app-data` для аудио/экспорта, `env_file: .env`, `restart: unless-stopped`, ротация логов |
| `Caddyfile` | ACME TLS, HTTP→HTTPS, `reverse_proxy app:3000`, тело ≤ 21 МБ, таймауты 240 с, HSTS и security headers |
| `.env.example` | имена переменных деплоя и пустые значения; реальные значения — только в `deploy/.env` |
| `../.dockerignore` | в образ не попадают `.env`, `deploy/` (включая `deploy/.env`), `node_modules`, `dist`, `web/dist`, `data`, тесты; `Dockerfile` читает сам сборщик |

Живое развёртывание, выдача сертификата и проверка TMA на устройствах
подтверждаются на сервере (T-023); здесь — конфигурация и команды проверки.

## Что разворачивается

- `app` — один процесс Node.js 22: бот (long polling), `/health`, `/ready`,
  JSON API `/api/*`, статика `web/dist` и применение SQL-миграций при старте.
- `db` — Postgres 16 в контейнере, данные в volume `db-data`, готовность
  проверяется `pg_isready`.
- `caddy` — принимает 80/443, получает сертификат Let's Encrypt на
  `APP_DOMAIN`, перенаправляет HTTP на HTTPS и проксирует всё на `app:3000`.
  Порт 3000 и 5432 наружу не публикуются.

Один экземпляр приложения: long polling и блокировки в памяти не допускают
второй процесс, поэтому `app` не масштабируется горизонтально.

## Требования

- Сервер с публичным IPv4 (желательно и IPv6), Docker Engine и Compose v2.
- 2 vCPU / 2 ГБ RAM и 20 ГБ диска — достаточно для одного автора и пилота;
  аудио живёт до 24 ч, экспорт удаляется после отправки.
- Домен, которым вы управляете (A/AAAA-записи).
- Аккаунт BotFather с токеном бота, ключи Gemini (обязательно) и Groq
  (необязательный fallback ASR).

## 1. DNS и порты

1. `A`-запись домена (и `AAAA`, если есть IPv6) — на IP сервера. Имя должно
   совпадать с `APP_DOMAIN`; CNAME на другой домен для TMA не подходит.
2. Открыты снаружи:
   - `80/tcp` — ACME HTTP-01 и редирект на HTTPS;
   - `443/tcp` — HTTPS; `443/udp` — HTTP/3 (необязательно, но Caddy его
     использует, если порт открыт);
   - `22/tcp` — SSH для администрирования.
3. Закрыты `3000/tcp` и `5432/tcp`: приложение и база доступны только внутри
   compose-сети.
4. Проверка с другой машины: `dig +short "$APP_DOMAIN"` возвращает IP сервера.

## 2. BotFather и TMA

1. `/setdomain` в BotFather → домен (`APP_DOMAIN`). Без этого Telegram не
   откроет web_app-кнопку.
2. `TMA_PUBLIC_URL` в `deploy/.env` — тот же origin без пути:
   `https://<APP_DOMAIN>`. Приложение сверяет с ним `Origin` и строит ссылку
   кнопки «Открыть TMA»; несовпадение даёт `403`, отсутствие — `503`.
   До появления DNS и сертификата TMA можно проверить локально через
   HTTPS-туннель (cloudflared/ngrok): порядок и диагностика — в
   [`../README.md`](../README.md#локальный-запуск-tma-через-https-туннель).
3. Кнопка TMA показывается в `/start` только при заданном `TMA_PUBLIC_URL`;
   без него остаётся голосовой fallback.

## 3. Подготовка окружения и секретов

```sh
git clone <репозиторий> sofia && cd sofia/app/deploy
cp .env.example .env
chmod 600 .env
$EDITOR .env
```

Заполнить в `deploy/.env`:

- `APP_DOMAIN` — домен без схемы (`sofia.example.com`);
- `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` — учётные данные `db`
  (пароль длинный, случайный; только буквы и цифры, иначе он требует
  URL-кодирования в `DATABASE_URL`, а `$` в `env_file` нужно экранировать);
- `DATABASE_URL` — для встроенной базы
  `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB>`
  (те же значения, что выше). Для managed Postgres — строка провайдера
  (TLS включается следующей переменной); сервис `db` тогда можно удалить;
- `DATABASE_SSL` — `require` для managed Postgres (TLS с проверкой доступности
  базы); для встроенного `db` оставить пустым — приложение использует `disable`;
- `TELEGRAM_BOT_TOKEN` — токен BotFather;
- `GEMINI_API_KEY` — ключ Gemini; `GROQ_API_KEY` — необязательный fallback;
- `TMA_PUBLIC_URL` — `https://<APP_DOMAIN>`.

`DATABASE_SSL` — необязательная переменная: в `deploy/.env.example` строка есть
с пустым значением, но её отсутствие в шаблоне тоже допустимо. Значение
`require` задаётся только в боевом `deploy/.env` для managed Postgres; пустое
значение означает `disable` для встроенного `db`. Так же её трактует гейт
`test/deploy-config.test.ts`, поэтому критерий №4 T-021 и гейт не противоречат
друг другу.

Правила секретов:

- значения живут только в `deploy/.env` с правами `0600` (`chmod 600 .env`);
  файл в `.gitignore` (`app/.gitignore` → `deploy/.env`, корневой `.env`);
- в репозитории есть только `deploy/.env.example` с именами и пустыми
  значениями; `test/deploy-config.test.ts` падает, если в `deploy/` появится
  непустое значение секретной переменной, токен или строка подключения;
- `.env` не попадает в образ (`app/.dockerignore`), в `docker compose config`
  его значения подставляются только из локального файла на сервере;
- доступ к Docker-сокету равен доступу к секретам: `docker inspect` показывает
  переменные окружения контейнера, поэтому на сервере не должно быть
  посторонних пользователей в группе `docker`;
- ротация ключей — заменить значение в `deploy/.env` и выполнить
  `docker compose up -d app`.

## 4. Запуск

Статическая проверка конфигурации без значений секретов (можно на любой машине
с Docker Compose, реальные ключи не нужны). **Не запускайте её в каталоге с
боевым `deploy/.env`**: `cp .env.example .env` затрёт секреты, а последующее
удаление файла их потеряет. Блок ниже копирует артефакты во временный каталог и
удаляет его; боевой `deploy/.env` не трогается.

```sh
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/app/deploy"
  cp Dockerfile docker-compose.yml Caddyfile .env.example "$tmp/app/deploy/"
  cd "$tmp/app/deploy"
  cp .env.example .env          # шаблон с пустыми значениями только в tmp
  docker compose config --quiet # синтаксис и подстановка без печати значений
  docker run --rm -e APP_DOMAIN=sofia.example.test \
    -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" \
    caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
)
```

`docker compose config` разворачивает подстановку из временного `.env`; в выводе
нет ни одного секрета репозитория. `caddy validate` проверяет синтаксис и
директивы `Caddyfile` настоящим Caddy; `-e APP_DOMAIN=…` обязателен, иначе
`{$APP_DOMAIN}` подставится пустым и Caddy не примет пустой адрес сайта.
`sofia.example.test` — заведомо несуществующий домен: validate не запрашивает
сертификат и не требует DNS. Эти две команды — то, что принимают сами Compose и
Caddy (живое развёртывание и HTTPS подтверждает T-023).

Офлайн-гейт `test/deploy-config.test.ts` (входит в `npm test`) проверяет
контракт артефактов без Docker: стадии `Dockerfile`, сервисы и healthcheck
compose, поля `Caddyfile`, пустые значения `.env.example` и отсутствие
настоящих ключей. Его YAML-, Caddy- и Dockerfile-парсеры понимают только
**подмножество** форматов (ограничения перечислены в `test/helpers/deploy.ts`):
flow-mapping и anchors в YAML, необязательные директивы Caddy и продолжения
инструкций Dockerfile они разбирают не полностью. Поэтому офлайн-гейт
`docker compose config` и `caddy validate` **не заменяет**, и критерий №6 T-021
офлайн-гейтом не доказан: настоящие инструменты запускает opt-in
`npm run test:deploy` (`SOFIA_DEPLOY_TOOLS=1`, `test/deploy-tools.test.ts`) на
машине с Docker — во временном каталоге с копиями артефактов, пустым `.env` и
`-e APP_DOMAIN=sofia.example.test`. Без Docker/Caddy прогон даёт явный skip с
причиной, а не зелёную проверку; обычный `npm test` инструменты не запускает.

```sh
cd sofia/app/deploy
docker compose config --quiet   # синтаксис и подстановка без вывода значений
docker compose up -d --build
docker compose ps
```

- `docker compose up -d --build` собирает образ по `Dockerfile` и поднимает
  `db`, `app`, `caddy`; `restart: unless-stopped` возвращает контейнеры после
  падения и перезагрузки сервера.
- Команда healthcheck записана дважды — `HEALTHCHECK` в `Dockerfile` и
  `healthcheck.test` в `docker-compose.yml`: compose **перекрывает**
  инструкцию образа, поэтому без второй копии compose проверял бы устаревшую
  команду. Совпадение команд — контракт: его доказывает
  `test/deploy-config.test.ts`, и мутация любой из двух копий краснит гейт.
- Миграции применяются при старте приложения (`src/index.ts` →
  `runMigrations`) до открытия HTTP-порта; повторный запуск идемпотентен,
  отдельный `npm run migrate` в контейнере не нужен.
- `db` стартует первым: `app` ждёт `condition: service_healthy` (`pg_isready`),
  `caddy` поднимается вместе с `app`. Пока `app` не готов, `/ready` отвечает
  `503`, а healthcheck контейнера — `unhealthy`.
- Первый запуск Caddy может занять до минуты: ACME проходит HTTP-01 на
  `APP_DOMAIN`.

## 5. Проверка: health, ready, HTTPS, TMA

В командах ниже `APP_DOMAIN` — домен из `deploy/.env`; при работе из другой
оболочки задайте его явно: `export APP_DOMAIN=sofia.example.com`.

```sh
curl -fsS "https://$APP_DOMAIN/health"      # 200 {"status":"ok",...}
curl -fsS "https://$APP_DOMAIN/ready"       # 200: пул и schema_migrations готовы
curl -s -o /dev/null -w '%{http_code}\n' "https://$APP_DOMAIN/health"   # 200
curl -s -o /dev/null -w '%{http_code}\n' "https://$APP_DOMAIN/ready"    # 200
curl -sI "http://$APP_DOMAIN/health" | head -1                          # 301 на https
```

- `/health` — живость процесса, без базы и секретов; отвечает 200 и в
  health-only режиме.
- `/ready` — готовность к трафику: пул Postgres и применённые миграции;
  `503` означает, что `DATABASE_URL` не задан/неверен или миграции не
  применились.
- TLS: `curl -vI "https://$APP_DOMAIN/health"` показывает валидный сертификат
  Let's Encrypt; `docker compose logs caddy | grep -i certificate` — выдача
  сертификата.
- TMA: открыть бота в Telegram, `/start` → «Открыть TMA»; экран должен
  показать книги. Прямая ссылка без `initData` показывает «Откройте из бота»,
  а `/api` без подписи отвечает `401`.
- Полный пилот US-1…US-7 на Android/iOS (две последние мажорные версии),
  лимиты, темы, два аккаунта и замер p95 — в
  [`../README.md`](../README.md#пилотный-чек-лист-us-1us-7). Откат на
  предыдущую версию и на голосового бота — разделы 9–10 ниже.
- Ошибки `502`/`503`/`413` — раздел «Troubleshooting».

Проверка самого образа (без devDependencies, `.env` и тестов):

```sh
docker run --rm --entrypoint id sofia-app:latest                     # uid=1000(node)
docker run --rm --entrypoint sh sofia-app:latest -c \
  'test ! -e /app/.env && test ! -d /app/test && echo clean'
docker run --rm --entrypoint sh sofia-app:latest -c \
  'test -d /app/node_modules/vitest && echo dev-deps || echo no-dev-deps'
```

## 6. Логи и ротация

```sh
docker compose logs -f app          # JSON-логи приложения и бота
docker compose logs --tail=200 caddy
docker compose logs --tail=200 db
docker compose ps                   # статус и healthcheck
```

- Логи приложения — построчный JSON в stdout/stderr, без `initData`, текста
  рукописи, ключей и строк подключения.
- Ротация задана в compose для всех сервисов: драйвер `json-file`,
  `max-size: 10m`, `max-file: 5` (до 50 МБ на сервис). Отдельный logrotate не
  нужен.
- `docker compose logs` не печатает секреты: значения из `deploy/.env` в логи
  не попадают.

## 7. Обновление

```sh
cd sofia && git pull --ff-only
cd app/deploy
docker compose up -d --build
docker compose ps
curl -fsS "https://$APP_DOMAIN/ready"
```

- Собирается новый образ, контейнер `app` пересоздаётся с тем же volume
  `app-data`; аудио и экспорт сохраняются.
- Миграции аддитивные и применяются при старте; откат кода безопасен.
- Отдельный тег образа для отката: `docker tag sofia-app:latest
  sofia-app:backup-<дата>` перед обновлением.

### Уникальные позиции глав (миграция 004)

`004_chapter_positions.sql` создаёт уникальный индекс
`chapters_book_position_uidx` на `chapters (book_id, position)`: две главы одной
книги не могут стоять на одной позиции. Миграция аддитивная (только индекс),
идемпотентная и ничего не переписывает; приложение само держит порядок `0…N-1`
и меняет позиции двухфазно.

На базе с историей до этой версии дубли позиций возможны: их оставляла гонка
`max(position)+1` без блокировки. **Перед обновлением** проверьте их:

```sh
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"' <<'SQL'
select book_id, position, count(*) as chapters
from chapters
group by book_id, position
having count(*) > 1
order by book_id, position;
SQL
```

- Строк нет — можно обновляться: миграция применится при старте `app`.
- Строки есть — сначала нормализуйте данные (ниже). Если этого не сделать,
  `create unique index` упадёт, транзакция миграции откатится, версия
  `004_chapter_positions` не запишется, а `app` не запустится: `/ready`
  отвечает `503`, контейнер unhealthy. Данные миграция при этом не меняет —
  вслепую ничего не перенумеровывается.
- Порядок чистки: снимите дамп (§8), сохраните `id`/`position` глав и
  перенумеруйте каждую книгу в её текущем порядке (`position, created_at, id`)
  в `0…N-1`:

```sql
with numbered as (
  select id,
         row_number() over (
           partition by book_id order by position, created_at, id
         ) - 1 as next_position
  from chapters
)
update chapters c
set position = numbered.next_position, updated_at = now()
from numbered
where c.id = numbered.id
  and c.position <> numbered.next_position;
```

- Нормализацию выполняйте **до** применения 004: пока уникального индекса нет,
  одиночный `update` может пройти через промежуточное совпадение. После
  обновления те же позиции переписывает само приложение (`create`/`reorder`/
  `delete`), вручную это уже не нужно.
- После чистки повторите запрос проверки (он должен быть пустым) и снова
  поднимите `app`: миграция создаст ограничение и запишет версию. Повторный
  запуск ничего не меняет.
- Откат кода на версию до 004 уникальный индекс не ломает, но старый код снова
  может создавать дубли позиций — после отката держите проверку из этого
  раздела в мониторинге.

## 8. Бэкап

```sh
# Дамп базы (только данные приложения), без вывода значений переменных.
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' \
  | gzip > "backup-$(date +%F).sql.gz"

# Аудио и выгрузки из volume app-data (имя: <project>_app-data).
docker run --rm -v sofia_app-data:/data -v "$PWD":/backup alpine \
  tar czf "/backup/app-data-$(date +%F).tgz" -C / data
```

- `pg_dump` — ежедневно по cron/systemd timer; хранить вне сервера.
- Восстановление:
  `gunzip -c backup-<дата>.sql.gz | docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'`.
- Volume `caddy-data` содержит сертификаты и состояние ACME; при переносе
  сервера его можно не копировать — Caddy получит сертификат заново.

## 9. Откат

```sh
# 1. Вернуть предыдущий код и образ.
cd sofia && git checkout <предыдущий-коммит-или-тег>
cd app/deploy && docker compose up -d --build

# 2. Либо вернуть сохранённый образ.
docker tag sofia-app:backup-<дата> sofia-app:latest
docker compose up -d app

# 3. Проверить ready и логи.
curl -fsS "https://$APP_DOMAIN/ready"
docker compose logs --tail=100 app
```

- Миграции аддитивные, поэтому старый код работает на новой схеме; если
  откат сопровождается восстановлением базы — использовать дамп из раздела 8.
- Перед откатом зафиксировать текущий коммит (`git rev-parse HEAD`), чтобы
  вернуться вперёд.

## 10. Откат на голосового бота

Голосовой сценарий не зависит от Caddy и TMA: бот работает через long polling,
а голосовое сообщение скачивается и расшифровывается тем же сервисом. Ниже два
независимых варианта — остановить Caddy (приложение и бот живы, TMA снаружи
недоступна) и выключить TMA в самом приложении (`503` и кнопка без ссылки).

### 10.1 Остановить Caddy: нет HTTPS и TMA, приложение работает

```sh
cd app/deploy
docker compose stop caddy
docker compose up -d app
```

- Снаружи пропадают HTTPS, TMA и проверки `/health`/`/ready` по домену: запросы
  к ним не доходят. Сам контейнер `app` остаётся живым: внутри compose-сети
  `/health` и `/ready` отвечают, бот продолжает принимать `/start` и голосовые
  сообщения, диктовка пишется в активную главу.
- `TMA_PUBLIC_URL` по-прежнему задан, поэтому кнопка «Открыть TMA» в `/start`
  остаётся (ведёт на недоступный HTTPS); приложение не отвечает `503
  tma_unavailable` — снаружи до `/api` просто нет HTTPS-пути.
- Вернуть: `docker compose up -d caddy`.

### 10.2 Выключить TMA в приложении: `503 tma_unavailable` без кнопки

```sh
cd app/deploy
# Убрать TMA_PUBLIC_URL из deploy/.env (или оставить значение пустым).
docker compose up -d app
```

- Приложение перезапускается без `TMA_PUBLIC_URL`: `/api` отвечает `503
  tma_unavailable`, кнопка TMA в `/start` не показывается, голосовой сценарий
  работает. Caddy можно не останавливать — HTTPS, `/health` и `/ready`
  обслуживаются, а TMA получает отказ API.
- Вернуть: задать `TMA_PUBLIC_URL=https://<APP_DOMAIN>` и выполнить
  `docker compose up -d app caddy`.

- `TMA_PUBLIC_URL` — единственный переключатель кнопки TMA; убирать домен в
  BotFather (`/setdomain` с пустым значением) имеет смысл только при
  длительном отключении TMA. Вернуть — `/setdomain` с тем же доменом.
  Ранее установленная меню-кнопка живёт на стороне Telegram: после выключения
  TMA она может остаться и вести на недоступную страницу — сбросьте её
  средствами Bot API/BotFather или верните `TMA_PUBLIC_URL`.
- Проверить, что данные не потеряны: книги, главы и текст остаются в Postgres;
  после возврата TMA экраны показывают то же состояние.

## 11. Troubleshooting

| Симптом | Причина и действие |
| --- | --- |
| Caddy не получает сертификат | DNS не указывает на сервер, закрыт 80/tcp, домен не совпадает с `APP_DOMAIN`; `docker compose logs caddy`, `dig +short "$APP_DOMAIN"`. Лимит Let's Encrypt — подождать и повторить |
| `/ready` отвечает `503` | Пустой/неверный `DATABASE_URL`, `db` не прошёл `pg_isready` или миграции упали; `docker compose logs db app` |
| `/health` отвечает `200`, а `/` — `503` | В образе нет собранной TMA (`TMA_STATIC_DIR`): пересобрать образ (`npm run build:web`); сам `/health` отвечает `200`, пока жив процесс |
| `502` от Caddy | `app` не слушает 3000 или unhealthy; `docker compose ps`, `curl /health` внутри `app` |
| `413` на диктовку | Тело больше 21 МБ: сырое аудио TMA 20 МБ + запас; проверить длительность ≤ 600 с и битрейт |
| Запрос диктовки обрывается | Таймауты Caddy 240 с; проверить `servers.timeouts` и `transport http` в `Caddyfile`, повторить с тем же `Idempotency-Key` |
| `401`/`403` в TMA | `initData` просрочен (переоткрыть из бота) или `Origin` не совпадает с `TMA_PUBLIC_URL` |
| Контейнер `unhealthy` | Docker не перезапускает контейнер по `unhealthy` (только по exit), а `restart: unless-stopped` возвращает его после падения процесса; `/ready` в `unhealthy` означает неготовность базы/миграций — `docker compose ps`, логи `app` и `db`; Caddy до готовности отдаёт `502` |
| Диск заполняется | Аудио живёт 24 ч (retention), экспорт удаляется после отправки; проверить `app-data` и логи Postgres; ротация логов 10 МБ × 5 |
| Истёк сертификат | Caddy продлевает автоматически; `docker compose logs caddy`, `openssl s_client -connect "$APP_DOMAIN:443" -servername "$APP_DOMAIN" </dev/null` |

## Ограничения

- Один экземпляр `app`: long polling и блокировки в памяти. Второй контейнер
  не запускать.
- Управляемый Postgres вместо `db`: удалить сервис, задать `DATABASE_URL` и
  `DATABASE_SSL=require`; миграции применит `app` при старте.
- `docker compose config` подставляет значения `env_file` из локального
  `deploy/.env` — вывод не публиковать в тикетах и переписке.
