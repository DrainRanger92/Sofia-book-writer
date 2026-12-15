#!/usr/bin/env bash
# Стенд «София» на Linux-телефоне без контейнеров (T-003 спеки 005).
#
# Нативные Node.js 22+ и Postgres 16+ (локальный кластер под текущим
# пользователем через initdb/pg_ctl), сборка приложения, миграции при старте,
# фоновый запуск с pid/логами, проверка /health и /ready, обновление с откатом.
# Docker, Docker Compose, root и контейнеры не используются.
# Секреты читаются только из `deploy/phone/.env` (права 0600), не печатаются.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
ENV_EXAMPLE="$SCRIPT_DIR/.env.example"
STATE_DIR="$SCRIPT_DIR/state"
LOGS_DIR="$STATE_DIR/logs"
RUN_DIR="$STATE_DIR/run"
PGDATA="${SOFIA_STAND_PGDATA:-$STATE_DIR/postgres}"
PGSOCKET="${SOFIA_STAND_PGSOCKET:-$STATE_DIR/postgres-socket}"
APP_LOG="$LOGS_DIR/app.log"
TUNNEL_LOG="$LOGS_DIR/cloudflared.log"
PG_LOG="$LOGS_DIR/postgres.log"
PG_INIT_LOG="$LOGS_DIR/postgres-init.log"
APP_PID_FILE="$RUN_DIR/app.pid"
TUNNEL_PID_FILE="$RUN_DIR/tunnel.pid"
START_TIMEOUT="${SOFIA_STAND_START_TIMEOUT_SEC:-30}"
PG_WAIT_TIMEOUT="${SOFIA_STAND_PG_WAIT_SEC:-30}"
STOP_TIMEOUT="${SOFIA_STAND_STOP_TIMEOUT_SEC:-10}"
HEALTH_TIMEOUT_MS="${SOFIA_STAND_HEALTH_TIMEOUT_MS:-3000}"
TUNNEL_TIMEOUT="${SOFIA_STAND_TUNNEL_TIMEOUT_SEC:-30}"
TELEGRAM_MENU_TEXT="Открыть TMA"

log() { printf '[sofia-stand] %s\n' "$*"; }
err() { printf 'Ошибка: %s\n' "$*" >&2; }
die() { err "$*"; exit 1; }

usage() {
  cat <<'USAGE'
Использование: ./stand.sh <команда> [аргументы]
  install     проверить зависимости, установить пакеты, собрать, подготовить Postgres
  start       поднять Postgres и приложение, дождаться /health и /ready = 200
  stop        остановить приложение, туннель и локальный Postgres стенда
  restart     остановить (включая туннель) и запустить заново
  update      пересобрать и перезапустить с откатом при ошибке сборки/готовности
  status      показать состояние и здоровье; код 0 только при готовом приложении
  logs [N]    показать хвост лога приложения без секретов (по умолчанию 50 строк)
  health      проверить /health и /ready; код 0 только при 200/200
  tunnel      поднять quick tunnel cloudflared, обновить TMA_PUBLIC_URL и меню-кнопку бота
  tunnel-stop остановить туннель cloudflared, не трогая приложение и Postgres
USAGE
}

require_cmd() {
  local name="$1"
  if ! command -v "$name" >/dev/null 2>&1; then
    die "не найдена зависимость «$name». Установите её (см. README стенда) и повторите."
  fi
}

check_node() {
  require_cmd node
  local version major
  version="$(node --version 2>/dev/null || true)"
  version="${version#v}"
  major="${version%%.*}"
  if ! [[ "$major" =~ ^[0-9]+$ ]]; then
    die "не удалось определить версию Node.js (нужен Node.js 22 или новее)"
  fi
  if (( major < 22 )); then
    die "нужен Node.js 22 или новее, установлен: $version"
  fi
}

check_postgres_deps() {
  require_cmd initdb
  require_cmd pg_ctl
  require_cmd psql
  local version major
  version="$(psql --version 2>/dev/null || true)"
  if [[ "$version" =~ ([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"
  else
    die "не удалось определить версию Postgres (psql --version); нужен Postgres 16 или новее"
  fi
  if (( major < 16 )); then
    die "нужен Postgres 16 или новее, установлен: $version"
  fi
}

check_all_deps() {
  check_node
  require_cmd npm
  check_postgres_deps
  require_cmd cloudflared
}

check_runtime_deps() {
  check_node
  check_postgres_deps
}

ensure_env_file() {
  if [[ ! -f "$ENV_FILE" ]]; then
    if [[ ! -f "$ENV_EXAMPLE" ]]; then
      die "не найден шаблон env-файла: $ENV_EXAMPLE"
    fi
    cp "$ENV_EXAMPLE" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    log "создан $ENV_FILE из шаблона (права 0600). Заполните секреты и DATABASE_URL и повторите install."
  else
    chmod 600 "$ENV_FILE"
  fi
}

load_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    die "не найден env-файл стенда: $ENV_FILE. Скопируйте .env.example в .env, chmod 600 и заполните (см. README)."
  fi
  chmod 600 "$ENV_FILE" || die "не удалось выставить права 0600 на $ENV_FILE"
  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]]; then
      continue
    fi
    if [[ "$line" != *=* ]]; then
      die "некорректная строка в env-файле (ожидается KEY=VALUE)"
    fi
    key="${line%%=*}"
    value="${line#*=}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    if ! [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      die "некорректное имя переменной в env-файле: $key"
    fi
    if [[ ${#value} -ge 2 ]]; then
      if [[ "$value" == \"*\" && "$value" == *\" ]]; then
        value="${value:1:${#value}-2}"
      elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
        value="${value:1:${#value}-2}"
      fi
    fi
    export "$key=$value"
  done < "$ENV_FILE"
}

resolve_settings() {
  HOST="${HOST:-127.0.0.1}"
  PORT="${APP_PORT:-${PORT:-3000}}"
  if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
    die "APP_PORT/PORT должен быть целым числом 1…65535"
  fi
  PORT=$((10#$PORT))
  if (( PORT < 1 || PORT > 65535 )); then
    die "APP_PORT/PORT должен быть в диапазоне 1…65535"
  fi
  HEALTH_HOST="$HOST"
  if [[ "$HEALTH_HOST" == "0.0.0.0" || "$HEALTH_HOST" == "::" ]]; then
    HEALTH_HOST="127.0.0.1"
  fi
}

parse_database_url() {
  local url="${DATABASE_URL:-}"
  if [[ -z "$url" ]]; then
    die "не задан DATABASE_URL в $ENV_FILE. Укажите postgres://sofia:<пароль>@127.0.0.1:54329/sofia"
  fi
  local pattern='^postgres(ql)?://([A-Za-z_][A-Za-z0-9_]*):([^@:/]+)@(127\.0\.0\.1|localhost):([0-9]+)/([A-Za-z_][A-Za-z0-9_]*)(\?.*)?$'
  if [[ ! "$url" =~ $pattern ]]; then
    die "DATABASE_URL в $ENV_FILE должен иметь вид postgres://<пользователь>:<пароль>@127.0.0.1:<порт>/<база> (локальный кластер стенда; пароль без @ : /)"
  fi
  PGUSER="${BASH_REMATCH[2]}"
  PGPASSWORD="${BASH_REMATCH[3]}"
  PGPORT="${BASH_REMATCH[5]}"
  PGDATABASE="${BASH_REMATCH[6]}"
  PGPORT=$((10#$PGPORT))
  if (( PGPORT < 1 || PGPORT > 65535 )); then
    die "DATABASE_URL: недопустимый порт Postgres"
  fi
}

ensure_dirs() {
  mkdir -p "$STATE_DIR" "$LOGS_DIR" "$RUN_DIR" "$PGSOCKET"
  chmod 700 "$STATE_DIR" "$LOGS_DIR" "$RUN_DIR" "$PGSOCKET"
}

ensure_data_dirs() {
  local audio="${AUDIO_DIR:-./data/audio}"
  local exports="${EXPORT_DIR:-./data/exports}"
  if [[ "$audio" != /* ]]; then
    audio="$APP_DIR/${audio#./}"
  fi
  if [[ "$exports" != /* ]]; then
    exports="$APP_DIR/${exports#./}"
  fi
  mkdir -p "$audio" "$exports"
  chmod 700 "$audio" "$exports" 2>/dev/null || true
  export AUDIO_DIR="$audio"
  export EXPORT_DIR="$exports"
}

redact_stream() {
  if [[ -f "$ENV_FILE" ]]; then
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const secretKeys = new Set([
        "TELEGRAM_BOT_TOKEN",
        "GEMINI_API_KEY",
        "GROQ_API_KEY",
        "OPENCODE_GO_API_KEY",
        "OPENCODE_GO_SESSION",
        "DATABASE_URL",
        "TEST_DATABASE_URL"
      ]);
      const secrets = [];
      try {
        for (const line of readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
          const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
          if (!match) continue;
          const key = match[1];
          let value = match[2].trim();
          if (value.length >= 2) {
            const first = value.charCodeAt(0);
            const last = value.charCodeAt(value.length - 1);
            if ((first === 34 && last === 34) || (first === 39 && last === 39)) {
              value = value.slice(1, -1);
            }
          }
          if (!value) continue;
          if (secretKeys.has(key)) secrets.push(value);
          const password = /^[a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:([^@\s]+)@/i.exec(value);
          if (password && password[1]) secrets.push(password[1]);
        }
      } catch {}
      let text = readFileSync(0, "utf8");
      for (const value of secrets.sort((a, b) => b.length - a.length)) {
        if (value.length > 0) text = text.split(value).join("[скрыто]");
      }
      text = text.replace(/(postgres(?:ql)?:\/\/[^:@/\s]+:)([^@\s]+)@/gi, "$1[скрыто]@");
      process.stdout.write(text);
    ' "$ENV_FILE"
  else
    cat
  fi
}

show_log_tail() {
  local file="$1"
  local title="$2"
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  printf '%s — хвост %s (последние 30 строк):\n' "$title" "$file" >&2
  tail -n 30 "$file" | redact_stream >&2 || true
}

show_app_log_tail() {
  show_log_tail "$APP_LOG" "Приложение"
}

probe_status() {
  node --input-type=module -e '
    const url = process.argv[1];
    const timeout = Number(process.argv[2] || "3000");
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      process.stdout.write(String(res.status));
    } catch {
      process.stdout.write("000");
    }
  ' "$1" "$HEALTH_TIMEOUT_MS" 2>/dev/null || true
}

is_http_200() {
  local code
  code="$(probe_status "$1")"
  [[ "$code" == "200" ]]
}

pg_cluster_exists() {
  [[ -f "$PGDATA/PG_VERSION" ]]
}

pg_running() {
  pg_cluster_exists && pg_ctl -D "$PGDATA" status >/dev/null 2>&1
}

psql_super() {
  psql -X -q -v ON_ERROR_STOP=1 -h "$PGSOCKET" -p "$PGPORT" -U postgres -d postgres "$@"
}

pg_ready() {
  local out
  if ! out="$(psql_super -tAc 'SELECT 1' 2>/dev/null)"; then
    return 1
  fi
  out="${out//[[:space:]]/}"
  [[ "$out" == "1" ]]
}

ensure_role_and_database() {
  local exists escaped_pw
  escaped_pw="${PGPASSWORD//\'/\'\'}"
  if ! exists="$(psql_super -tAc "SELECT 1 FROM pg_roles WHERE rolname = '$PGUSER'" 2>/dev/null)"; then
    return 1
  fi
  exists="${exists//[[:space:]]/}"
  if [[ "$exists" != "1" ]]; then
    log "создание роли Postgres $PGUSER"
    if ! psql_super <<SQL
CREATE ROLE "$PGUSER" LOGIN PASSWORD '$escaped_pw';
SQL
    then
      return 1
    fi
  else
    if ! psql_super <<SQL
ALTER ROLE "$PGUSER" WITH LOGIN PASSWORD '$escaped_pw';
SQL
    then
      return 1
    fi
  fi
  if ! exists="$(psql_super -tAc "SELECT 1 FROM pg_database WHERE datname = '$PGDATABASE'" 2>/dev/null)"; then
    return 1
  fi
  exists="${exists//[[:space:]]/}"
  if [[ "$exists" != "1" ]]; then
    log "создание базы Postgres $PGDATABASE"
    if ! psql_super <<SQL
CREATE DATABASE "$PGDATABASE" OWNER "$PGUSER";
SQL
    then
      return 1
    fi
  fi
  return 0
}

PG_STARTED_BY_US=0

ensure_postgres() {
  mkdir -p "$STATE_DIR" "$LOGS_DIR" "$RUN_DIR" "$PGSOCKET"
  PG_STARTED_BY_US=0
  local started_by_us=0
  if ! pg_cluster_exists; then
    log "инициализация локального кластера Postgres в $PGDATA"
    mkdir -p "$PGDATA"
    chmod 700 "$PGDATA"
    if ! initdb -D "$PGDATA" -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 >"$PG_INIT_LOG" 2>&1; then
      show_log_tail "$PG_INIT_LOG" "initdb"
      die "не удалось инициализировать кластер Postgres (см. $PG_INIT_LOG)"
    fi
  fi
  if pg_running; then
    log "Postgres уже запущен (порт $PGPORT)"
  else
    log "запуск локального Postgres (порт $PGPORT)"
    if ! pg_ctl -D "$PGDATA" -l "$PG_LOG" -o "-k $PGSOCKET -h 127.0.0.1 -p $PGPORT" start >/dev/null 2>&1; then
      show_log_tail "$PG_LOG" "Postgres"
      die "не удалось запустить Postgres (см. $PG_LOG)"
    fi
    started_by_us=1
    PG_STARTED_BY_US=1
  fi
  local attempts=$((PG_WAIT_TIMEOUT * 5))
  if (( attempts < 1 )); then
    attempts=1
  fi
  local i=0
  while ! pg_ready; do
    if (( i >= attempts )); then
      if (( started_by_us )); then
        pg_ctl -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true
      fi
      show_log_tail "$PG_LOG" "Postgres"
      die "Postgres не готов за ${PG_WAIT_TIMEOUT} с: проверьте DATABASE_URL, порт $PGPORT и $PG_LOG"
    fi
    sleep 0.2
    i=$((i + 1))
  done
  if ! ensure_role_and_database; then
    if (( started_by_us )); then
      pg_ctl -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true
    fi
    show_log_tail "$PG_LOG" "Postgres"
    die "не удалось подготовить роль или базу Postgres по DATABASE_URL"
  fi
  log "Postgres готов (порт $PGPORT, база $PGDATABASE)"
}

stop_postgres() {
  if ! pg_cluster_exists; then
    return 0
  fi
  if ! pg_running; then
    return 0
  fi
  log "остановка локального Postgres"
  pg_ctl -D "$PGDATA" -m fast stop >/dev/null 2>&1 || true
  local i=0
  while pg_running && (( i < 50 )); do
    sleep 0.1
    i=$((i + 1))
  done
  if pg_running; then
    pg_ctl -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true
    i=0
    while pg_running && (( i < 20 )); do
      sleep 0.1
      i=$((i + 1))
    done
  fi
  if pg_running; then
    err "не удалось остановить локальный Postgres (см. $PG_LOG)"
    return 1
  fi
  return 0
}

pid_alive() {
  local pid="$1" state=""
  if ! [[ "$pid" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    return 1
  fi
  if [[ -r "/proc/$pid/stat" ]]; then
    read -r _ _ state _ < "/proc/$pid/stat" 2>/dev/null || true
    if [[ "$state" == "Z" ]]; then
      return 1
    fi
  fi
  return 0
}

current_app_pid() {
  local pid cmd
  if [[ ! -f "$APP_PID_FILE" ]]; then
    return 1
  fi
  pid="$(tr -d '[:space:]' < "$APP_PID_FILE" 2>/dev/null || true)"
  if ! pid_alive "$pid"; then
    return 1
  fi
  if [[ -r "/proc/$pid/cmdline" ]]; then
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    if [[ "$cmd" != *"dist/index.js"* ]]; then
      return 1
    fi
  fi
  printf '%s' "$pid"
  return 0
}

port_in_use() {
  node --input-type=module -e '
    import net from "node:net";
    const host = process.argv[1];
    const port = Number(process.argv[2]);
    const srv = net.createServer();
    const code = await new Promise((resolve) => {
      srv.once("error", (error) => resolve(error.code === "EADDRINUSE" ? 0 : 2));
      srv.once("listening", () => srv.close(() => resolve(1)));
      srv.listen(port, host);
    });
    process.exit(code);
  ' "$HOST" "$PORT" 2>/dev/null
}

stop_app() {
  local pid
  if ! pid="$(current_app_pid)"; then
    rm -f "$APP_PID_FILE"
    log "приложение уже остановлено"
    return 0
  fi
  log "остановка приложения (pid $pid)"
  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  local steps=$((STOP_TIMEOUT * 10))
  while pid_alive "$pid" && (( i < steps )); do
    sleep 0.1
    i=$((i + 1))
  done
  if pid_alive "$pid"; then
    log "SIGTERM не завершил приложение за ${STOP_TIMEOUT} с, отправляю SIGKILL"
    kill -KILL "$pid" 2>/dev/null || true
    i=0
    while pid_alive "$pid" && (( i < 40 )); do
      sleep 0.05
      i=$((i + 1))
    done
  fi
  rm -f "$APP_PID_FILE"
}

start_app_try() {
  local pid port_rc=0
  if pid="$(current_app_pid)"; then
    if is_http_200 "http://$HEALTH_HOST:$PORT/health" && is_http_200 "http://$HEALTH_HOST:$PORT/ready"; then
      log "приложение уже запущено и готово (pid $pid)"
      return 0
    fi
    err "процесс приложения уже запущен (pid $pid), но /health или /ready не отвечают 200; выполните ./stand.sh restart"
    return 1
  fi
  rm -f "$APP_PID_FILE"
  port_in_use || port_rc=$?
  case "$port_rc" in
    0)
      err "порт $PORT на $HOST уже занят: остановите другой процесс или измените APP_PORT в $ENV_FILE"
      return 1
      ;;
    1) ;;
    *)
      err "не удалось проверить доступность порта $PORT"
      return 1
      ;;
  esac
  log "запуск приложения на $HEALTH_HOST:$PORT"
  (
    cd "$APP_DIR"
    exec nohup node dist/index.js >>"$APP_LOG" 2>&1
  ) &
  pid=$!
  printf '%s\n' "$pid" > "$APP_PID_FILE"
  local attempts=$((START_TIMEOUT * 10))
  if (( attempts < 1 )); then
    attempts=1
  fi
  local i=0
  while (( i < attempts )); do
    if ! pid_alive "$pid"; then
      rm -f "$APP_PID_FILE"
      show_app_log_tail
      err "приложение завершилось при запуске (см. $APP_LOG)"
      return 1
    fi
    if is_http_200 "http://$HEALTH_HOST:$PORT/health" && is_http_200 "http://$HEALTH_HOST:$PORT/ready"; then
      log "приложение готово (pid $pid): /health 200, /ready 200"
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  kill -TERM "$pid" 2>/dev/null || true
  i=0
  while pid_alive "$pid" && (( i < 20 )); do
    sleep 0.05
    i=$((i + 1))
  done
  if pid_alive "$pid"; then
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.05
  fi
  rm -f "$APP_PID_FILE"
  show_app_log_tail
  err "приложение не стало готово за ${START_TIMEOUT} с: /health или /ready не отвечают 200"
  return 1
}

# --- Quick tunnel cloudflared (T-004): TMA_PUBLIC_URL и меню-кнопка бота ---

extract_tunnel_url() {
  local file="$1" content word
  if [[ ! -f "$file" ]]; then
    return 1
  fi
  content="$(tr -c '[:alnum:]:._/-' '\n' < "$file" 2>/dev/null || true)"
  while IFS= read -r word; do
    if [[ "$word" =~ ^https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+trycloudflare\.com$ ]]; then
      printf '%s' "$word"
      return 0
    fi
  done <<< "$content"
  return 1
}

current_tunnel_pid() {
  local pid cmd
  if [[ ! -f "$TUNNEL_PID_FILE" ]]; then
    return 1
  fi
  pid="$(tr -d '[:space:]' < "$TUNNEL_PID_FILE" 2>/dev/null || true)"
  if ! pid_alive "$pid"; then
    return 1
  fi
  if [[ -r "/proc/$pid/cmdline" ]]; then
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    if [[ "$cmd" != *"cloudflared"* ]]; then
      return 1
    fi
  fi
  printf '%s' "$pid"
  return 0
}

stop_tunnel() {
  local pid
  if ! pid="$(current_tunnel_pid)"; then
    rm -f "$TUNNEL_PID_FILE"
    return 0
  fi
  log "остановка туннеля cloudflared (pid $pid)"
  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  local steps=$((STOP_TIMEOUT * 10))
  while pid_alive "$pid" && (( i < steps )); do
    sleep 0.1
    i=$((i + 1))
  done
  if pid_alive "$pid"; then
    log "SIGTERM не завершил cloudflared за ${STOP_TIMEOUT} с, отправляю SIGKILL"
    kill -KILL "$pid" 2>/dev/null || true
    i=0
    while pid_alive "$pid" && (( i < 40 )); do
      sleep 0.05
      i=$((i + 1))
    done
  fi
  rm -f "$TUNNEL_PID_FILE"
  return 0
}

start_tunnel_and_get_url() {
  TUNNEL_URL=""
  if ! : > "$TUNNEL_LOG"; then
    err "не удалось открыть лог cloudflared: $TUNNEL_LOG"
    return 1
  fi
  rm -f "$TUNNEL_PID_FILE"
  log "запуск quick tunnel cloudflared на http://127.0.0.1:$PORT"
  (
    cd "$APP_DIR" || exit 1
    exec nohup env \
      -u TELEGRAM_BOT_TOKEN \
      -u GROQ_API_KEY \
      -u GEMINI_API_KEY \
      -u OPENCODE_GO_API_KEY \
      -u OPENCODE_GO_SESSION \
      -u DATABASE_URL \
      -u TEST_DATABASE_URL \
      cloudflared tunnel --url "http://127.0.0.1:$PORT" >>"$TUNNEL_LOG" 2>&1
  ) &
  local pid=$!
  printf '%s\n' "$pid" > "$TUNNEL_PID_FILE"
  local attempts=$((TUNNEL_TIMEOUT * 10))
  if (( attempts < 1 )); then
    attempts=1
  fi
  local i=0 url
  while (( i < attempts )); do
    if ! pid_alive "$pid"; then
      rm -f "$TUNNEL_PID_FILE"
      show_log_tail "$TUNNEL_LOG" "cloudflared"
      err "процесс cloudflared завершился до получения публичного URL (см. $TUNNEL_LOG)"
      return 1
    fi
    if url="$(extract_tunnel_url "$TUNNEL_LOG")"; then
      TUNNEL_URL="$url"
      log "туннель cloudflared опубликован: $TUNNEL_URL"
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  stop_tunnel
  show_log_tail "$TUNNEL_LOG" "cloudflared"
  err "cloudflared не выдал публичный URL https://…trycloudflare.com за ${TUNNEL_TIMEOUT} с; туннель остановлен"
  return 1
}

write_tma_public_url() {
  local url="$1" tmp="${ENV_FILE}.tmp.$$" line found=0
  if ! : > "$tmp"; then
    return 1
  fi
  if ! chmod 600 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*TMA_PUBLIC_URL[[:space:]]*= ]]; then
      if ! printf 'TMA_PUBLIC_URL=%s\n' "$url" >> "$tmp"; then
        rm -f "$tmp"
        return 1
      fi
      found=1
    else
      if ! printf '%s\n' "$line" >> "$tmp"; then
        rm -f "$tmp"
        return 1
      fi
    fi
  done < "$ENV_FILE"
  if (( found == 0 )); then
    if ! printf 'TMA_PUBLIC_URL=%s\n' "$url" >> "$tmp"; then
      rm -f "$tmp"
      return 1
    fi
  fi
  if ! chmod 600 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  if ! mv -f "$tmp" "$ENV_FILE"; then
    rm -f "$tmp"
    return 1
  fi
  chmod 600 "$ENV_FILE" || return 1
  return 0
}

update_menu_button() {
  local url="$1" output
  if output="$(node --input-type=module -e '
    const url = process.argv[1];
    const text = process.env.SOFIA_MENU_TEXT || "Открыть TMA";
    const token = process.env.TELEGRAM_BOT_TOKEN || "";
    if (!token) {
      console.error("не задан TELEGRAM_BOT_TOKEN: меню-кнопка не обновлена");
      process.exit(2);
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/setChatMenuButton`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          menu_button: { type: "web_app", text, web_app: { url } },
        }),
        signal: AbortSignal.timeout(Number(process.env.SOFIA_STAND_TELEGRAM_TIMEOUT_MS || "10000")),
      });
      let data = null;
      try {
        data = await res.json();
      } catch {}
      if (!res.ok || !data || data.ok !== true) {
        const code = data && typeof data.error_code === "number" ? data.error_code : res.status;
        const description =
          data && typeof data.description === "string" ? data.description : "ответ без ok: true";
        console.error(`Telegram Bot API setChatMenuButton: ошибка ${code}: ${description}`);
        process.exit(1);
      }
      console.log("Telegram Bot API setChatMenuButton: ok: true");
    } catch {
      console.error("не удалось вызвать Telegram Bot API setChatMenuButton: сеть или таймаут");
      process.exit(1);
    }
  ' "$url" 2>&1)"; then
    printf '%s\n' "$output" | redact_stream
    return 0
  else
    printf '%s\n' "${output:-}" | redact_stream >&2
    err "не удалось обновить меню-кнопку бота через Telegram Bot API setChatMenuButton"
    return 1
  fi
}

cleanup_tunnel_failure() {
  stop_tunnel
  if (( PG_STARTED_BY_US )); then
    stop_postgres
  fi
}

cmd_tunnel() {
  check_runtime_deps
  require_cmd cloudflared
  load_env
  resolve_settings
  parse_database_url
  if [[ -z "${TELEGRAM_BOT_TOKEN:-}" ]]; then
    die "не задан TELEGRAM_BOT_TOKEN в $ENV_FILE: без токена бота нельзя обновить меню-кнопку"
  fi
  ensure_dirs
  ensure_data_dirs
  ensure_postgres
  export SOFIA_MENU_TEXT="$TELEGRAM_MENU_TEXT"
  local was_running=0
  if current_app_pid >/dev/null; then
    was_running=1
  fi
  stop_tunnel
  if ! start_tunnel_and_get_url; then
    cleanup_tunnel_failure
    return 1
  fi
  local backup="${ENV_FILE}.bak.$$"
  rm -f "$backup"
  if ! cp "$ENV_FILE" "$backup" || ! chmod 600 "$backup"; then
    rm -f "$backup"
    cleanup_tunnel_failure
    die "не удалось сохранить резервную копию env перед сменой TMA_PUBLIC_URL"
  fi
  if ! write_tma_public_url "$TUNNEL_URL"; then
    rm -f "$backup" "${ENV_FILE}.tmp.$$"
    cleanup_tunnel_failure
    die "не удалось атомарно записать TMA_PUBLIC_URL в $ENV_FILE: env не изменён"
  fi
  export TMA_PUBLIC_URL="$TUNNEL_URL"
  stop_app
  if ! start_app_try; then
    err "приложение не стало готово с новым TMA_PUBLIC_URL; возвращаю предыдущий env"
    stop_app
    if ! mv -f "$backup" "$ENV_FILE"; then
      err "не удалось вернуть предыдущий env из $backup"
    fi
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    rm -f "$backup" "${ENV_FILE}.tmp.$$"
    cleanup_tunnel_failure
    if (( was_running )); then
      load_env
      resolve_settings
      parse_database_url
      export SOFIA_MENU_TEXT="$TELEGRAM_MENU_TEXT"
      if start_app_try; then
        log "приложение снова запущено с предыдущим TMA_PUBLIC_URL"
      else
        err "не удалось вернуть приложение с предыдущим TMA_PUBLIC_URL"
      fi
    fi
    return 1
  fi
  rm -f "$backup"
  if ! update_menu_button "$TUNNEL_URL"; then
    return 1
  fi
  log "туннель готов: $TUNNEL_URL; TMA_PUBLIC_URL обновлён, приложение перезапущено, меню-кнопка обновлена"
  return 0
}

cmd_tunnel_stop() {
  stop_tunnel
  log "туннель остановлен"
}

restore_build() {
  local backup_dir="$1"
  if [[ -d "$backup_dir/dist" ]]; then
    rm -rf "$APP_DIR/dist"
    cp -a "$backup_dir/dist" "$APP_DIR/dist"
  else
    rm -rf "$APP_DIR/dist"
  fi
  if [[ -d "$backup_dir/web/dist" ]]; then
    mkdir -p "$APP_DIR/web"
    rm -rf "$APP_DIR/web/dist"
    cp -a "$backup_dir/web/dist" "$APP_DIR/web/dist"
  else
    rm -rf "$APP_DIR/web/dist"
  fi
}

cmd_install() {
  check_all_deps
  ensure_env_file
  load_env
  resolve_settings
  parse_database_url
  ensure_dirs
  ensure_data_dirs
  log "установка зависимостей: npm ci"
  if ! ( cd "$APP_DIR" && npm ci ); then
    die "не удалось установить зависимости (npm ci); подробности выше"
  fi
  log "сборка приложения: npm run build"
  if ! ( cd "$APP_DIR" && npm run build ); then
    die "не удалось собрать приложение (npm run build); подробности выше"
  fi
  ensure_postgres
  log "установка завершена: приложение собрано, Postgres готов. Запуск: ./stand.sh start"
}

cmd_start() {
  check_runtime_deps
  load_env
  resolve_settings
  parse_database_url
  ensure_dirs
  ensure_data_dirs
  ensure_postgres
  if ! start_app_try; then
    if (( PG_STARTED_BY_US )); then
      stop_postgres
    fi
    return 1
  fi
  return 0
}

cmd_stop() {
  if pg_cluster_exists; then
    require_cmd pg_ctl
  fi
  stop_tunnel
  stop_app
  stop_postgres
  log "стенд остановлен"
}

cmd_restart() {
  cmd_stop
  cmd_start
}

cmd_update() {
  check_runtime_deps
  require_cmd npm
  load_env
  resolve_settings
  parse_database_url
  ensure_dirs
  ensure_data_dirs
  local backup_dir="$STATE_DIR/previous-dist"
  rm -rf "$backup_dir"
  mkdir -p "$backup_dir"
  if [[ -d "$APP_DIR/dist" ]]; then
    cp -a "$APP_DIR/dist" "$backup_dir/dist"
  fi
  if [[ -d "$APP_DIR/web/dist" ]]; then
    mkdir -p "$backup_dir/web"
    cp -a "$APP_DIR/web/dist" "$backup_dir/web/dist"
  fi
  log "обновление: npm ci"
  if ! ( cd "$APP_DIR" && npm ci ); then
    restore_build "$backup_dir"
    rm -rf "$backup_dir"
    err "не удалось установить зависимости (npm ci); текущий запуск не изменён"
    return 1
  fi
  log "обновление: npm run build"
  if ! ( cd "$APP_DIR" && npm run build ); then
    restore_build "$backup_dir"
    rm -rf "$backup_dir"
    err "сборка не удалась; возвращена предыдущая сборка, текущий запуск не затронут"
    return 1
  fi
  ensure_postgres
  local was_running=0 old_pid=""
  if old_pid="$(current_app_pid)"; then
    was_running=1
  fi
  stop_app
  if start_app_try; then
    rm -rf "$backup_dir"
    log "обновление завершено: приложение перезапущено, миграции применены при старте"
    return 0
  fi
  err "новая версия не запустилась (сборка/миграции/готовность); откат на предыдущую сборку"
  stop_app
  restore_build "$backup_dir"
  if (( was_running )); then
    if start_app_try; then
      log "предыдущая версия снова запущена"
    else
      err "не удалось вернуть предыдущую версию; запустите ./stand.sh start вручную"
    fi
  fi
  rm -rf "$backup_dir"
  return 1
}

cmd_status() {
  check_node
  load_env
  resolve_settings
  if pg_cluster_exists; then
    require_cmd pg_ctl
  fi
  local app_state="остановлено"
  local pg_state="остановлен"
  local pid=""
  local healthy=1
  local health="000"
  local ready="000"
  if pid="$(current_app_pid)"; then
    app_state="запущено (pid $pid)"
    healthy=0
  fi
  if pg_cluster_exists && pg_running; then
    pg_state="запущен"
  fi
  if (( healthy == 0 )); then
    health="$(probe_status "http://$HEALTH_HOST:$PORT/health")"
    ready="$(probe_status "http://$HEALTH_HOST:$PORT/ready")"
    if [[ "$health" != "200" || "$ready" != "200" ]]; then
      healthy=1
    fi
  fi
  printf 'Приложение: %s\nPostgres: %s\n/health: %s\n/ready: %s\n' "$app_state" "$pg_state" "$health" "$ready"
  if (( healthy == 0 )); then
    return 0
  fi
  return 1
}

cmd_health() {
  check_node
  load_env
  resolve_settings
  local pid
  if ! pid="$(current_app_pid)"; then
    log "приложение не запущено"
    return 1
  fi
  local health ready
  health="$(probe_status "http://$HEALTH_HOST:$PORT/health")"
  ready="$(probe_status "http://$HEALTH_HOST:$PORT/ready")"
  log "pid $pid: /health $health, /ready $ready"
  if [[ "$health" == "200" && "$ready" == "200" ]]; then
    return 0
  fi
  return 1
}

cmd_logs() {
  check_node
  local lines="${1:-50}"
  if ! [[ "$lines" =~ ^[0-9]+$ ]] || (( 10#$lines < 1 )); then
    die "logs: количество строк должно быть положительным целым числом"
  fi
  if [[ ! -f "$APP_LOG" ]]; then
    log "лог приложения пока пуст: $APP_LOG"
    return 0
  fi
  tail -n "$((10#$lines))" "$APP_LOG" | redact_stream
}

main() {
  if [[ $# -lt 1 ]]; then
    usage >&2
    return 2
  fi
  local cmd="$1"
  shift
  case "$cmd" in
    install) cmd_install ;;
    start) cmd_start ;;
    stop) cmd_stop ;;
    restart) cmd_restart ;;
    update) cmd_update ;;
    status) cmd_status ;;
    logs) cmd_logs "$@" ;;
    health) cmd_health ;;
    tunnel) cmd_tunnel ;;
    tunnel-stop) cmd_tunnel_stop ;;
    -h | --help | help) usage ;;
    *)
      usage >&2
      return 2
      ;;
  esac
}

main "$@"
