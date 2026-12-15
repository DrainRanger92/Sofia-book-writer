import { z } from "zod";

export type LogLevel = "error" | "warn" | "info" | "debug";
export type NodeEnv = "development" | "test" | "production";
export type DatabaseSsl = "disable" | "require";
export type AsrProvider = "groq" | "gemini";
export type LlmProvider = "opencode-go" | "gemini";

/**
 * Типизированный конфиг приложения. Секреты (`telegramBotToken`,
 * `geminiApiKey`, `databaseUrl`, `groqApiKey`, `opencodeGoApiKey`,
 * `opencodeGoSession`, `testDatabaseUrl`) хранятся только в памяти процесса:
 * ни `loadConfig`, ни сообщения об ошибках не печатают их значения.
 *
 * TMA-поля (спека 003, plan §9) описывают публичный origin мини-приложения,
 * каталог собранного UI и лимиты HTTP-слоя. `tmaPublicUrl` уже нормализован до
 * origin: путь, query и fragment не допускаются.
 */
export interface Config {
  host: string;
  port: number;
  telegramBotToken: string | undefined;
  telegramBotUsername: string | undefined;
  asrProvider: AsrProvider;
  llmProvider: LlmProvider;
  geminiApiKey: string | undefined;
  databaseUrl: string | undefined;
  groqApiKey: string | undefined;
  opencodeGoApiKey: string | undefined;
  opencodeGoSession: string | undefined;
  geminiAsrModel: string;
  geminiLlmModel: string;
  opencodeGoModel: string;
  asrTimeoutMs: number;
  llmTimeoutMs: number;
  audioDir: string;
  exportDir: string;
  audioTtlHours: number;
  pendingTtlMinutes: number;
  tmaPublicUrl: string | undefined;
  tmaStaticDir: string;
  tmaAuthMaxAgeSec: number;
  tmaJsonMaxBytes: number;
  tmaAudioMaxBytes: number;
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

/** Целое число в диапазоне `min…max`; пустое значение — значение по умолчанию. */
const boundedInt = (defaultValue: number, min: number, max: number) =>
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
      .min(min, `должен быть в диапазоне ${min}…${max}`)
      .max(max, `должен быть в диапазоне ${min}…${max}`)
      .default(defaultValue),
  );

/** Hostname, для которого в development допустим http: локальная разработка. */
const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1"]);

const tmaPublicUrlField = z.preprocess(
  emptyToUndefined,
  z.string().min(1, "не может быть пустым").optional(),
);

const botUsernameField = z.preprocess(
  (value) => {
    const cleaned = emptyToUndefined(value);
    if (typeof cleaned !== "string") {
      return cleaned;
    }
    const withoutAt = cleaned.trim().replace(/^@/, "");
    return withoutAt === "" ? undefined : withoutAt;
  },
  z
    .string()
    .min(1, "не может быть пустым")
    .max(32, "должен быть не длиннее 32 символов")
    .regex(/^[A-Za-z0-9_]+$/, "допустимы латинские буквы, цифры и _")
    .optional(),
);

const baseEnvSchema = z.object({
  APP_PORT: portField,
  PORT: portField,
  HOST: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .min(1, "не может быть пустым")
      .refine((value) => !/\s/.test(value), "не должен содержать пробелов")
      .default("127.0.0.1"),
  ),
  TELEGRAM_BOT_TOKEN: optionalString,
  TELEGRAM_BOT_USERNAME: botUsernameField,
  ASR_PROVIDER: z.preprocess(
    emptyToUndefined,
    z
      .enum(["groq", "gemini"], {
        message: "допустимые значения: groq, gemini",
      })
      .default("groq"),
  ),
  LLM_PROVIDER: z.preprocess(
    emptyToUndefined,
    z
      .enum(["opencode-go", "gemini"], {
        message: "допустимые значения: opencode-go, gemini",
      })
      .default("opencode-go"),
  ),
  GEMINI_API_KEY: optionalString,
  DATABASE_URL: optionalPostgresUrl,
  GROQ_API_KEY: optionalString,
  OPENCODE_GO_API_KEY: optionalString,
  OPENCODE_GO_SESSION: optionalString,
  GEMINI_ASR_MODEL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("gemini-transcribe-1"),
  ),
  GEMINI_LLM_MODEL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("gemini-4-hydrogen"),
  ),
  OPENCODE_GO_MODEL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("deepseek-v4.1-flash"),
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
  // TMA (спека 003, §9): публичный origin, статика и лимиты HTTP-слоя.
  TMA_PUBLIC_URL: tmaPublicUrlField,
  TMA_STATIC_DIR: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "не может быть пустым").default("./web/dist"),
  ),
  TMA_AUTH_MAX_AGE_SEC: boundedInt(86_400, 60, 604_800),
  TMA_JSON_MAX_BYTES: boundedInt(65_536, 1_024, 1_048_576),
  TMA_AUDIO_MAX_BYTES: boundedInt(20_000_000, 1_024, 104_857_600),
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

/**
 * Проверка `TMA_PUBLIC_URL` как origin. Схема и форма проверяются после разбора
 * объекта, потому что правило «только https в production» зависит от
 * `NODE_ENV`. Сообщение называет правило, но не значение.
 */
const envSchema = baseEnvSchema.superRefine((data, ctx) => {
  if (data.TMA_PUBLIC_URL === undefined) {
    return;
  }
  const issue = tmaPublicUrlIssue(data.TMA_PUBLIC_URL, data.NODE_ENV);
  if (issue !== null) {
    ctx.addIssue({ code: "custom", path: ["TMA_PUBLIC_URL"], message: issue });
  }
});

export type EnvInput = Record<string, string | undefined>;

const ENV_KEYS = [
  "APP_PORT",
  "PORT",
  "HOST",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_BOT_USERNAME",
  "ASR_PROVIDER",
  "LLM_PROVIDER",
  "GEMINI_API_KEY",
  "DATABASE_URL",
  "GROQ_API_KEY",
  "OPENCODE_GO_API_KEY",
  "OPENCODE_GO_MODEL",
  "OPENCODE_GO_SESSION",
  "GEMINI_ASR_MODEL",
  "GEMINI_LLM_MODEL",
  "ASR_TIMEOUT_MS",
  "LLM_TIMEOUT_MS",
  "AUDIO_DIR",
  "EXPORT_DIR",
  "AUDIO_TTL_HOURS",
  "PENDING_TTL_MINUTES",
  "TMA_PUBLIC_URL",
  "TMA_STATIC_DIR",
  "TMA_AUTH_MAX_AGE_SEC",
  "TMA_JSON_MAX_BYTES",
  "TMA_AUDIO_MAX_BYTES",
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
 * Правило публичного origin TMA. Возвращает текст ошибки без значения или
 * `null`, если URL допустим: http(s), без учётных данных, пути, query и
 * fragment; в production — только https; в development/test http разрешён
 * только для localhost/127.0.0.1/::1.
 */
function tmaPublicUrlIssue(value: string, nodeEnv: NodeEnv): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "должен быть корректным URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "должен начинаться с https:// или http://";
  }
  if (url.username !== "" || url.password !== "") {
    return "не должен содержать учётные данные";
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return "должен быть origin без пути";
  }
  if (url.search !== "") {
    return "должен быть origin без параметров";
  }
  if (url.hash !== "") {
    return "должен быть origin без фрагмента";
  }
  if (nodeEnv === "production" && url.protocol !== "https:") {
    return "в production требуется https";
  }
  if (url.protocol === "http:" && !LOCAL_HOSTNAMES.has(url.hostname)) {
    return "http разрешён только для localhost";
  }
  return null;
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
    host: data.HOST,
    port: data.APP_PORT ?? data.PORT ?? 3000,
    telegramBotToken: data.TELEGRAM_BOT_TOKEN,
    telegramBotUsername: data.TELEGRAM_BOT_USERNAME,
    asrProvider: data.ASR_PROVIDER,
    llmProvider: data.LLM_PROVIDER,
    geminiApiKey: data.GEMINI_API_KEY,
    databaseUrl: data.DATABASE_URL,
    groqApiKey: data.GROQ_API_KEY,
    opencodeGoApiKey: data.OPENCODE_GO_API_KEY,
    opencodeGoSession: data.OPENCODE_GO_SESSION,
    geminiAsrModel: data.GEMINI_ASR_MODEL,
    geminiLlmModel: data.GEMINI_LLM_MODEL,
    opencodeGoModel: data.OPENCODE_GO_MODEL,
    asrTimeoutMs: data.ASR_TIMEOUT_MS,
    llmTimeoutMs: data.LLM_TIMEOUT_MS,
    audioDir: data.AUDIO_DIR,
    exportDir: data.EXPORT_DIR,
    audioTtlHours: data.AUDIO_TTL_HOURS,
    pendingTtlMinutes: data.PENDING_TTL_MINUTES,
    tmaPublicUrl:
      data.TMA_PUBLIC_URL === undefined ? undefined : new URL(data.TMA_PUBLIC_URL).origin,
    tmaStaticDir: data.TMA_STATIC_DIR,
    tmaAuthMaxAgeSec: data.TMA_AUTH_MAX_AGE_SEC,
    tmaJsonMaxBytes: data.TMA_JSON_MAX_BYTES,
    tmaAudioMaxBytes: data.TMA_AUDIO_MAX_BYTES,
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
    host: config.host,
    port: config.port,
    nodeEnv: config.nodeEnv,
    logLevel: config.logLevel,
    databaseSsl: config.databaseSsl,
    asrProvider: config.asrProvider,
    llmProvider: config.llmProvider,
    telegramBotToken: config.telegramBotToken === undefined ? "unset" : "set",
    geminiApiKey: config.geminiApiKey === undefined ? "unset" : "set",
    databaseUrl: config.databaseUrl === undefined ? "unset" : "set",
    groqApiKey: config.groqApiKey === undefined ? "unset" : "set",
    opencodeGoApiKey: config.opencodeGoApiKey === undefined ? "unset" : "set",
    opencodeGoSession: config.opencodeGoSession === undefined ? "unset" : "set",
    geminiAsrModel: config.geminiAsrModel,
    geminiLlmModel: config.geminiLlmModel,
    opencodeGoModel: config.opencodeGoModel,
    asrTimeoutMs: config.asrTimeoutMs,
    llmTimeoutMs: config.llmTimeoutMs,
    audioDir: config.audioDir,
    exportDir: config.exportDir,
    audioTtlHours: config.audioTtlHours,
    pendingTtlMinutes: config.pendingTtlMinutes,
    tmaPublicUrl: config.tmaPublicUrl ?? "unset",
    tmaStaticDir: config.tmaStaticDir,
    tmaAuthMaxAgeSec: config.tmaAuthMaxAgeSec,
    tmaJsonMaxBytes: config.tmaJsonMaxBytes,
    tmaAudioMaxBytes: config.tmaAudioMaxBytes,
    telegramBotUsername: config.telegramBotUsername ?? "unset",
  };
}

export const CONFIG_ENV_KEYS = ENV_KEYS;
