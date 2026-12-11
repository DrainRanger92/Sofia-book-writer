import { z } from "zod";

export type LogLevel = "error" | "warn" | "info" | "debug";
export type NodeEnv = "development" | "test" | "production";
export type DatabaseSsl = "disable" | "require";

/**
 * Типизированный конфиг приложения. Секреты (`telegramBotToken`,
 * `geminiApiKey`, `databaseUrl`, `groqApiKey`, `testDatabaseUrl`) хранятся
 * только в памяти процесса: ни `loadConfig`, ни сообщения об ошибках не
 * печатают их значения.
 */
export interface Config {
  port: number;
  telegramBotToken: string | undefined;
  geminiApiKey: string | undefined;
  databaseUrl: string | undefined;
  groqApiKey: string | undefined;
  geminiAsrModel: string;
  geminiLlmModel: string;
  asrTimeoutMs: number;
  llmTimeoutMs: number;
  audioDir: string;
  exportDir: string;
  audioTtlHours: number;
  pendingTtlMinutes: number;
  databaseSsl: DatabaseSsl;
  testDatabaseUrl: string | undefined;
  logLevel: LogLevel;
  nodeEnv: NodeEnv;
}

/** Ошибка конфигурации: перечисляет имена переменных, но не их значения. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
};

const optionalString = z.preprocess(
  emptyToUndefined,
  z.string().min(1, "не может быть пустым").optional(),
);

const optionalPostgresUrl = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .refine(isPostgresUrl, "должен быть корректной строкой подключения Postgres")
    .optional(),
);

const portField = z.preprocess(
  (value) => {
    const cleaned = emptyToUndefined(value);
    if (typeof cleaned === "string" && /^\d+$/.test(cleaned.trim())) {
      return Number(cleaned.trim());
    }
    return cleaned;
  },
  z
    .number({ message: "должен быть целым числом" })
    .int("должен быть целым числом")
    .min(1, "должен быть в диапазоне 1…65535")
    .max(65535, "должен быть в диапазоне 1…65535")
    .optional(),
);

const positiveInt = (defaultValue: number, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(
    (value) => {
      const cleaned = emptyToUndefined(value);
      if (typeof cleaned === "string" && /^\d+$/.test(cleaned.trim())) {
        return Number(cleaned.trim());
      }
      return cleaned;
    },
    z
      .number({ message: "должен быть целым числом" })
      .int("должен быть целым числом")
      .min(1, "должен быть больше нуля")
      .max(max, `должен быть не больше ${max}`)
      .default(defaultValue),
  );

const envSchema = z.object({
  APP_PORT: portField,
  PORT: portField,
  TELEGRAM_BOT_TOKEN: optionalString,
  GEMINI_API_KEY: optionalString,
  DATABASE_URL: optionalPostgresUrl,
  GROQ_API_KEY: optionalString,
  GEMINI_ASR_MODEL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("gemini-transcribe-1"),
  ),
  GEMINI_LLM_MODEL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("gemini-4-hydrogen"),
  ),
  ASR_TIMEOUT_MS: positiveInt(40_000, 600_000),
  LLM_TIMEOUT_MS: positiveInt(12_000, 600_000),
  AUDIO_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("./data/audio"),
  ),
  EXPORT_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("./data/exports"),
  ),
  AUDIO_TTL_HOURS: positiveInt(24, 24 * 365),
  PENDING_TTL_MINUTES: positiveInt(60, 60 * 24 * 365),
  DATABASE_SSL: z.preprocess(
    emptyToUndefined,
    z
      .enum(["disable", "require"], {
        message: "допустимые значения: disable, require",
      })
      .default("disable"),
  ),
  TEST_DATABASE_URL: optionalPostgresUrl,
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z
      .enum(["error", "warn", "info", "debug"], {
        message: "допустимые значения: error, warn, info, debug",
      })
      .default("info"),
  ),
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z
      .enum(["development", "test", "production"], {
        message: "допустимые значения: development, test, production",
      })
      .default("development"),
  ),
});

export type EnvInput = Record<string, string | undefined>;

const ENV_KEYS = [
  "APP_PORT",
  "PORT",
  "TELEGRAM_BOT_TOKEN",
  "GEMINI_API_KEY",
  "DATABASE_URL",
  "GROQ_API_KEY",
  "GEMINI_ASR_MODEL",
  "GEMINI_LLM_MODEL",
  "ASR_TIMEOUT_MS",
  "LLM_TIMEOUT_MS",
  "AUDIO_DIR",
  "EXPORT_DIR",
  "AUDIO_TTL_HOURS",
  "PENDING_TTL_MINUTES",
  "DATABASE_SSL",
  "TEST_DATABASE_URL",
  "LOG_LEVEL",
  "NODE_ENV",
] as const;

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "postgres:" || url.protocol === "postgresql:";
  } catch {
    return false;
  }
}

/**
 * Читает и валидирует окружение. Приоритет порта: `APP_PORT`, затем `PORT`,
 * затем 3000. Пустые значения считаются незаданными.
 *
 * @throws {ConfigError} если env не проходит схему; текст ошибки содержит
 * только имена переменных и правило, без значений (секретов).
 */
export function loadConfig(env: EnvInput = process.env): Config {
  const input: EnvInput = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      input[key] = value;
    }
  }

  const parsed = envSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(formatConfigIssues(parsed.error));
  }

  const data = parsed.data;
  return {
    port: data.APP_PORT ?? data.PORT ?? 3000,
    telegramBotToken: data.TELEGRAM_BOT_TOKEN,
    geminiApiKey: data.GEMINI_API_KEY,
    databaseUrl: data.DATABASE_URL,
    groqApiKey: data.GROQ_API_KEY,
    geminiAsrModel: data.GEMINI_ASR_MODEL,
    geminiLlmModel: data.GEMINI_LLM_MODEL,
    asrTimeoutMs: data.ASR_TIMEOUT_MS,
    llmTimeoutMs: data.LLM_TIMEOUT_MS,
    audioDir: data.AUDIO_DIR,
    exportDir: data.EXPORT_DIR,
    audioTtlHours: data.AUDIO_TTL_HOURS,
    pendingTtlMinutes: data.PENDING_TTL_MINUTES,
    databaseSsl: data.DATABASE_SSL,
    testDatabaseUrl: data.TEST_DATABASE_URL,
    logLevel: data.LOG_LEVEL,
    nodeEnv: data.NODE_ENV,
  };
}

/**
 * Форматирует ошибки схемы, оставляя только имя переменной и правило.
 * Значения (в том числе секреты и строки подключения) не попадают в текст.
 */
function formatConfigIssues(error: z.ZodError): string {
  const details = error.issues.map((issue) => {
    const key = issue.path.length > 0 ? issue.path.join(".") : "env";
    return `${key}: ${issue.message}`;
  });
  const unique = [...new Set(details)];
  return `некорректные переменные окружения: ${unique.join("; ")}`;
}

/** Безопасное представление конфига: секреты заменены на признак наличия. */
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    port: config.port,
    nodeEnv: config.nodeEnv,
    logLevel: config.logLevel,
    databaseSsl: config.databaseSsl,
    telegramBotToken: config.telegramBotToken === undefined ? "unset" : "set",
    geminiApiKey: config.geminiApiKey === undefined ? "unset" : "set",
    databaseUrl: config.databaseUrl === undefined ? "unset" : "set",
    groqApiKey: config.groqApiKey === undefined ? "unset" : "set",
    geminiAsrModel: config.geminiAsrModel,
    geminiLlmModel: config.geminiLlmModel,
    asrTimeoutMs: config.asrTimeoutMs,
    llmTimeoutMs: config.llmTimeoutMs,
    audioDir: config.audioDir,
    exportDir: config.exportDir,
    audioTtlHours: config.audioTtlHours,
    pendingTtlMinutes: config.pendingTtlMinutes,
  };
}

export const CONFIG_ENV_KEYS = ENV_KEYS;
