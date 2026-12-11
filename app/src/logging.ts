import type { LogLevel } from "./config.js";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

/**
 * Безопасное описание ошибки для логов: имя типа и сообщение, из которого
 * вырезаны переданные секреты и учётные данные из строк подключения.
 * Сообщения `pg` могут содержать хост, но не должны попадать в лог целиком
 * со значением `DATABASE_URL`.
 */
export function describeError(error: unknown, secrets: readonly string[] = []): string {
  const name = error instanceof Error ? error.name : "UnknownError";
  const message = error instanceof Error ? error.message : String(error);
  let safe = message.replace(
    /(postgres(?:ql)?:\/\/)[^\s/@]*@/gi,
    "$1[redacted]@",
  );
  for (const secret of secrets) {
    if (secret !== "") {
      safe = safe.split(secret).join("[redacted]");
    }
  }
  const limit = 500;
  if (safe.length > limit) {
    safe = `${safe.slice(0, limit)}…`;
  }
  return `${name}: ${safe}`;
}

export interface Logger {
  error(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Структурный логгер приложения. Пишет JSON в stdout/stderr и не форматирует
 * значения секретов: передавать их в `fields` запрещено (см. app/AGENTS.md).
 */
export function createLogger(level: LogLevel = "info"): Logger {
  const threshold = LEVEL_WEIGHT[level];

  const write = (
    entryLevel: LogLevel,
    message: string,
    fields: Record<string, unknown> = {},
  ): void => {
    if (LEVEL_WEIGHT[entryLevel] > threshold) {
      return;
    }
    const line = JSON.stringify({
      level: entryLevel,
      time: new Date().toISOString(),
      message,
      ...fields,
    });
    if (entryLevel === "error") {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  };

  return {
    error: (message, fields) => write("error", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    info: (message, fields) => write("info", message, fields),
    debug: (message, fields) => write("debug", message, fields),
  };
}
