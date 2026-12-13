# syntax=docker/dockerfile:1
#
# Образ приложения «София» для одного сервера: бот (long polling), HTTP API,
# собранная TMA и применение SQL-миграций при старте. Сборка multi-stage:
#   build   — полные зависимости, `npm run build` (tsc + SQL + vite build);
#   deps    — только production-зависимости (`npm ci --omit=dev`);
#   runtime — непривилегированный `node`, без devDependencies, исходников,
#             `.env` и ключей.
#
# Контекст сборки — корень `app/` (см. `docker-compose.yml`: `context: ..`),
# поэтому секреты и артефакты разработки отсекает `app/.dockerignore`.

FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV npm_config_update_notifier=false \
    npm_config_fund=false
COPY package.json package-lock.json ./
# В стадии сборки нужны devDependencies: tsc, vite, скрипты копирования SQL.
RUN npm ci --include=dev
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
COPY web ./web
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV NODE_ENV=production \
    npm_config_update_notifier=false \
    npm_config_fund=false
COPY package.json package-lock.json ./
# Runtime-зависимости без devDependencies; этот каталог уходит в образ.
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim AS runtime
# Значения по умолчанию совпадают с compose; секретов и ключей здесь нет —
# они приходят только из env_file (`deploy/.env`, 0600) во время запуска.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    APP_PORT=3000 \
    TMA_STATIC_DIR=/app/web/dist \
    AUDIO_DIR=/data/audio \
    EXPORT_DIR=/data/exports
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY package.json ./
# Каталог данных (аудио и экспорт) принадлежит непривилегированному `node`.
RUN mkdir -p /data/audio /data/exports && chown -R node:node /data
USER node
EXPOSE 3000
# Готовность к трафику — `/ready` (пул и применённые миграции), не `/health`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/ready').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/index.js"]
