---
id: 033
title: Деплой на один сервер — Compose `app`+`db`+`caddy`, Caddy с ACME и статические гейты конфигурации
status: accepted
date: 2026-12-13
---

# ADR-033: деплой на один сервер

## Контекст

T-021 спеки 003: бот, HTTP API, мини-приложение и Postgres должны жить на одном
сервере с автоматическим HTTPS; приложение уже отдаёт `/health`, `/ready` и
статику `web/dist`, миграции применяет при старте. Кода приложения задача не
меняет — только артефакты размещения. В среде агентов нет Docker: ни
`docker compose config`, ни `caddy validate` в гейтах не запускаются, ревьюер
работает read-only и не может поднять контейнеры. Защищённые пути
(`orchestrator/`, `dsh/`, `docker/`, `aidevteam.toml`, `aidevteam`) трогать
нельзя, поэтому всё размещение живёт в `app/deploy/`.

## Решение

1. **Артефакты — в `app/deploy/`**: `Dockerfile`, `docker-compose.yml`,
   `Caddyfile`, `.env.example`, `README.md` (runbook). Кода приложения и
   protected paths не касаемся.
2. **Образ — multi-stage** `node:22-bookworm-slim`: стадии `deps`/`build`
   (`npm ci`, `npm run build` → backend `dist/` и `web/dist`), runtime с
   `npm ci --omit=dev`, `USER node`, каталоги `/data/audio` и `/data/exports`
   с `chown node:node`, `HEALTHCHECK` на `/ready`; `.dockerignore` отсекает
   `.env*`, `node_modules`, `dist`, `data`, `web/dist` и `deploy/` — образа с
   секретами и dev-зависимостями нет.
3. **Compose: три сервиса** — `app` (`env_file: .env`, `restart:
   unless-stopped`, volume `app-data` для аудио/экспорта, лимиты логов,
   healthcheck на `/ready`), `db` (`postgres:16-alpine`, volume, `pg_isready`,
   наружу не публикуется), `caddy` (единственный, кто публикует 80/443,
   volumes для данных и конфига). `TMA_PUBLIC_URL` — публичный origin.
4. **Caddy — край**: ACME TLS на `{$APP_DOMAIN}`, `redir … permanent`
   (HTTP→HTTPS, это 301), проксирование на `app:3000`, лимит тела 21 МБ,
   таймауты чтения/записи не меньше 240 с (аудио 180 с + запас), HSTS и
   security headers; CSP и остальные заголовки остаются за приложением.
5. **Секреты — только `deploy/.env`** (0600, в `app/.gitignore`), шаблон
   `deploy/.env.example` содержит только имена и пустые значения; `DATABASE_SSL`
   — необязательная переменная для managed Postgres.
6. **Гейты — статические, потому что Docker недоступен**: `test/deploy-config.test.ts`
   (30 `it`) и `test/helpers/deploy.ts` (парсеры подмножеств YAML/Caddyfile/
   Dockerfile + проверки мутациями) доказывают структуру артефактов; реальные
   `docker compose config` и `caddy validate` остаются ручными шагами runbook
   (`-e APP_DOMAIN=…`, отдельный временный каталог, не затирать боевой `.env`).
7. **Runbook — часть контракта приёмки**: DNS и порты 80/443, BotFather
   `/setdomain`, `TMA_PUBLIC_URL`, `docker compose up -d --build`, миграции при
   старте, проверки `/health` и `/ready`, логи, обновление, `pg_dump`, откат и
   отключение TMA (удаление `TMA_PUBLIC_URL` → `/api` 503 `tma_unavailable`).
   Живое развёртывание и HTTPS подтверждаются в T-023.

## Последствия

- Приложение не меняется, размещение воспроизводимо одним `docker compose up`;
  секретов в репозитории и образе нет, наружу смотрит только Caddy.
- **Долг:** критерий «`docker compose config`/поля Caddyfile» доказан
  самописным парсером, а не реальным инструментом — опечатки в необязательных
  директивах (`encode`, `header`, `tls`) гейт не ловят; лечится opt-in прогоном
  `docker compose config`/`caddy validate` в среде с Docker (факт `064`).
- Проверка прав `0600` для `deploy/.env` доказывается только мутацией на
  временном файле (в репозитории файла нет); дубль healthcheck в `Dockerfile` и
  `compose` оставлен с комментарием о синхронизации; тест `caddy.ports`
  сравнивает ровно три строки и сломается при добавлении порта (например,
  метрик).
- Цена: dev 6,92M, два раунда ревью 1,47M + 1,33M, два фикса 4,89M + 6,44M,
  цикл 21,05M без LEARN; `APPROVE` не получен, T-021 `done` при 0/8 чекбоксов
  (факты `062`–`064`).
- Следующие шаги: T-022 (документация, портируемость, env, пилотный чек-лист)
  и T-023 (живой пилот на Android/iOS и подтверждение HTTPS).
