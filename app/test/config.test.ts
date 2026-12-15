import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONFIG_ENV_KEYS,
  ConfigError,
  describeConfig,
  loadConfig,
} from "../src/config.js";

describe("loadConfig: значения по умолчанию", () => {
  it("возвращает конфиг без обязательных секретов и .env", () => {
    const config = loadConfig({});

    expect(config.port).toBe(3000);
    expect(config.nodeEnv).toBe("development");
    expect(config.logLevel).toBe("info");
    expect(config.databaseSsl).toBe("disable");
    expect(config.asrProvider).toBe("groq");
    expect(config.llmProvider).toBe("opencode-go");
    expect(config.geminiAsrModel).toBe("gemini-transcribe-1");
    expect(config.geminiLlmModel).toBe("gemini-4-hydrogen");
    expect(config.opencodeGoModel).toBe("deepseek-v4.1-flash");
    expect(config.asrTimeoutMs).toBe(40_000);
    expect(config.llmTimeoutMs).toBe(12_000);
    expect(config.audioDir).toBe("./data/audio");
    expect(config.exportDir).toBe("./data/exports");
    expect(config.audioTtlHours).toBe(24);
    expect(config.pendingTtlMinutes).toBe(60);
    expect(config.host).toBe("127.0.0.1");
    expect(config.tmaPublicUrl).toBeUndefined();
    expect(config.tmaStaticDir).toBe("./web/dist");
    expect(config.tmaAuthMaxAgeSec).toBe(86_400);
    expect(config.tmaJsonMaxBytes).toBe(65_536);
    expect(config.tmaAudioMaxBytes).toBe(20_000_000);
    expect(config.telegramBotToken).toBeUndefined();
    expect(config.telegramBotUsername).toBeUndefined();
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.groqApiKey).toBeUndefined();
    expect(config.opencodeGoApiKey).toBeUndefined();
    expect(config.opencodeGoSession).toBeUndefined();
    expect(config.testDatabaseUrl).toBeUndefined();
  });

  it("пустые значения считаются незаданными (как в .env.example)", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "",
      ASR_PROVIDER: "",
      LLM_PROVIDER: "",
      GEMINI_API_KEY: "   ",
      DATABASE_URL: "",
      GROQ_API_KEY: "",
      OPENCODE_GO_API_KEY: "   ",
      OPENCODE_GO_MODEL: "",
      OPENCODE_GO_SESSION: "",
      TEST_DATABASE_URL: "",
      APP_PORT: "",
      GEMINI_ASR_MODEL: "",
      TMA_PUBLIC_URL: "",
      TMA_STATIC_DIR: "   ",
      HOST: "",
      TELEGRAM_BOT_USERNAME: "",
    });

    expect(config.port).toBe(3000);
    expect(config.telegramBotToken).toBeUndefined();
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.groqApiKey).toBeUndefined();
    expect(config.opencodeGoApiKey).toBeUndefined();
    expect(config.opencodeGoSession).toBeUndefined();
    expect(config.testDatabaseUrl).toBeUndefined();
    expect(config.asrProvider).toBe("groq");
    expect(config.llmProvider).toBe("opencode-go");
    expect(config.geminiAsrModel).toBe("gemini-transcribe-1");
    expect(config.opencodeGoModel).toBe("deepseek-v4.1-flash");
    expect(config.tmaPublicUrl).toBeUndefined();
    expect(config.tmaStaticDir).toBe("./web/dist");
    expect(config.host).toBe("127.0.0.1");
    expect(config.telegramBotUsername).toBeUndefined();
  });
});

describe("loadConfig: выбор ASR-провайдера", () => {
  it("пустой или groq — Groq по умолчанию, явное gemini сохраняется", () => {
    expect(loadConfig({}).asrProvider).toBe("groq");
    expect(loadConfig({ ASR_PROVIDER: "" }).asrProvider).toBe("groq");
    expect(loadConfig({ ASR_PROVIDER: "groq" }).asrProvider).toBe("groq");
    expect(loadConfig({ ASR_PROVIDER: "gemini" }).asrProvider).toBe("gemini");
  });

  it("наличие ключей не переключает провайдера", () => {
    expect(
      loadConfig({ GROQ_API_KEY: "unit-test-groq", GEMINI_API_KEY: "unit-test-gemini" })
        .asrProvider,
    ).toBe("groq");
    expect(
      loadConfig({
        ASR_PROVIDER: "gemini",
        GROQ_API_KEY: "unit-test-groq",
      }).asrProvider,
    ).toBe("gemini");
  });

  it("отклоняет неизвестного провайдера без значения из env", () => {
    let caught: unknown;
    try {
      loadConfig({ ASR_PROVIDER: "local-whisper" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain("ASR_PROVIDER");
    expect(message).toContain("groq, gemini");
    expect(message).not.toContain("local-whisper");
  });
});

describe("loadConfig: выбор LLM-провайдера", () => {
  it("пустой или opencode-go — opencode-go по умолчанию, явное gemini сохраняется", () => {
    expect(loadConfig({}).llmProvider).toBe("opencode-go");
    expect(loadConfig({ LLM_PROVIDER: "" }).llmProvider).toBe("opencode-go");
    expect(loadConfig({ LLM_PROVIDER: "opencode-go" }).llmProvider).toBe(
      "opencode-go",
    );
    expect(loadConfig({ LLM_PROVIDER: "gemini" }).llmProvider).toBe("gemini");
  });

  it("наличие ключей не переключает провайдера, а production не запрещает opencode-go", () => {
    expect(
      loadConfig({
        OPENCODE_GO_API_KEY: "unit-test-opencode",
        GEMINI_API_KEY: "unit-test-gemini",
      }).llmProvider,
    ).toBe("opencode-go");
    expect(
      loadConfig({
        LLM_PROVIDER: "gemini",
        OPENCODE_GO_API_KEY: "unit-test-opencode",
      }).llmProvider,
    ).toBe("gemini");
    expect(
      loadConfig({
        NODE_ENV: "production",
        LLM_PROVIDER: "opencode-go",
      }).llmProvider,
    ).toBe("opencode-go");
    expect(
      loadConfig({
        NODE_ENV: "production",
        OPENCODE_GO_API_KEY: "unit-test-opencode",
      }).llmProvider,
    ).toBe("opencode-go");
  });

  it("отклоняет неизвестного провайдера без значения из env", () => {
    let caught: unknown;
    try {
      loadConfig({ LLM_PROVIDER: "local-llm" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain("LLM_PROVIDER");
    expect(message).toContain("opencode-go, gemini");
    expect(message).not.toContain("local-llm");
  });
});

describe("loadConfig: порт", () => {
  it("APP_PORT приоритетнее PORT", () => {
    expect(loadConfig({ APP_PORT: "4100", PORT: "4200" }).port).toBe(4100);
  });

  it("без APP_PORT берётся PORT", () => {
    expect(loadConfig({ PORT: "4200" }).port).toBe(4200);
  });

  it("без обоих — 3000", () => {
    expect(loadConfig({}).port).toBe(3000);
  });
});

describe("loadConfig: необязательные переменные", () => {
  it("читаются модели, таймауты, каталоги, TTL и TLS", () => {
    const config = loadConfig({
      GEMINI_ASR_MODEL: "asr-test-model",
      GEMINI_LLM_MODEL: "llm-test-model",
      OPENCODE_GO_MODEL: "opencode-test-model",
      OPENCODE_GO_API_KEY: "unit-test-opencode",
      OPENCODE_GO_SESSION: "unit-test-session",
      ASR_TIMEOUT_MS: "30000",
      LLM_TIMEOUT_MS: "9000",
      AUDIO_DIR: "/tmp/audio",
      EXPORT_DIR: "/tmp/exports",
      AUDIO_TTL_HOURS: "12",
      PENDING_TTL_MINUTES: "30",
      DATABASE_SSL: "require",
      LOG_LEVEL: "debug",
      NODE_ENV: "test",
    });

    expect(config.geminiAsrModel).toBe("asr-test-model");
    expect(config.geminiLlmModel).toBe("llm-test-model");
    expect(config.opencodeGoModel).toBe("opencode-test-model");
    expect(config.opencodeGoApiKey).toBe("unit-test-opencode");
    expect(config.opencodeGoSession).toBe("unit-test-session");
    expect(config.asrTimeoutMs).toBe(30_000);
    expect(config.llmTimeoutMs).toBe(9_000);
    expect(config.audioDir).toBe("/tmp/audio");
    expect(config.exportDir).toBe("/tmp/exports");
    expect(config.audioTtlHours).toBe(12);
    expect(config.pendingTtlMinutes).toBe(30);
    expect(config.databaseSsl).toBe("require");
    expect(config.logLevel).toBe("debug");
    expect(config.nodeEnv).toBe("test");
  });

  it("читает TMA-настройки, HOST и имя бота", () => {
    const config = loadConfig({
      TMA_PUBLIC_URL: "https://sofia.example.com/",
      TMA_STATIC_DIR: "/srv/tma/dist",
      TMA_AUTH_MAX_AGE_SEC: "3600",
      TMA_JSON_MAX_BYTES: "131072",
      TMA_AUDIO_MAX_BYTES: "10000000",
      HOST: "0.0.0.0",
      TELEGRAM_BOT_USERNAME: "@sofia_bot",
    });

    // Публичный URL нормализуется до origin: путь и завершающий слэш не нужны.
    expect(config.tmaPublicUrl).toBe("https://sofia.example.com");
    expect(config.tmaStaticDir).toBe("/srv/tma/dist");
    expect(config.tmaAuthMaxAgeSec).toBe(3600);
    expect(config.tmaJsonMaxBytes).toBe(131_072);
    expect(config.tmaAudioMaxBytes).toBe(10_000_000);
    expect(config.host).toBe("0.0.0.0");
    expect(config.telegramBotUsername).toBe("sofia_bot");
  });

  it("в development допускает http только для localhost", () => {
    expect(loadConfig({ TMA_PUBLIC_URL: "http://localhost:5173" }).tmaPublicUrl).toBe(
      "http://localhost:5173",
    );
    expect(
      loadConfig({ TMA_PUBLIC_URL: "http://127.0.0.1:3000", NODE_ENV: "test" })
        .tmaPublicUrl,
    ).toBe("http://127.0.0.1:3000");
  });

  it("принимает строки подключения Postgres", () => {
    const config = loadConfig({
      DATABASE_URL: "postgres://sofia@127.0.0.1:5432/sofia",
      TEST_DATABASE_URL: "postgresql://sofia@127.0.0.1:5432/sofia_test",
    });

    expect(config.databaseUrl).toBe("postgres://sofia@127.0.0.1:5432/sofia");
    expect(config.testDatabaseUrl).toBe("postgresql://sofia@127.0.0.1:5432/sofia_test");
  });
});

describe("loadConfig: ошибки валидации", () => {
  it("отклоняет нечисловой APP_PORT, называя переменную, но не значение", () => {
    let caught: unknown;
    try {
      loadConfig({ APP_PORT: "not-a-port" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain("APP_PORT");
    expect(message).not.toContain("not-a-port");
  });

  it("не печатает строку подключения с паролем", () => {
    const secret = "super-secret-password";
    let caught: unknown;
    try {
      loadConfig({ DATABASE_URL: `mysql://sofia:${secret}@db.example.com:3306/sofia` });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("mysql");
  });

  it("отклоняет отрицательный таймаут без вывода значения", () => {
    let caught: unknown;
    try {
      loadConfig({ ASR_TIMEOUT_MS: "-1" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain("ASR_TIMEOUT_MS");
    expect((caught as Error).message).not.toContain("-1");
  });

  it("сообщает допустимые значения LOG_LEVEL без значения из env", () => {
    let caught: unknown;
    try {
      loadConfig({ LOG_LEVEL: "verbose" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as Error).message;
    expect(message).toContain("LOG_LEVEL");
    expect(message).toContain("error, warn, info, debug");
    expect(message).not.toContain("verbose");
  });
});

describe("loadConfig: ошибки TMA и HOST", () => {
  function messageOf(env: Record<string, string | undefined>): string {
    try {
      loadConfig(env);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as Error).message;
    }
    throw new Error("ожидалась ConfigError");
  }

  it("отклоняет TMA_PUBLIC_URL с путём, query или фрагментом", () => {
    for (const value of [
      "https://sofia.example.com/app",
      "https://sofia.example.com/?token=secret",
      "https://sofia.example.com/#fragment",
    ]) {
      const message = messageOf({ TMA_PUBLIC_URL: value });
      expect(message).toContain("TMA_PUBLIC_URL");
      expect(message).not.toContain(value);
    }
  });

  it("требует https в production", () => {
    const message = messageOf({
      NODE_ENV: "production",
      TMA_PUBLIC_URL: "http://sofia.example.com",
    });

    expect(message).toContain("TMA_PUBLIC_URL");
    expect(message).toContain("production");
    expect(message).not.toContain("http://sofia.example.com");
  });

  it("не пускает http на внешний хост в development", () => {
    const message = messageOf({ TMA_PUBLIC_URL: "http://sofia.example.com" });

    expect(message).toContain("TMA_PUBLIC_URL");
    expect(message).toContain("localhost");
  });

  it("проверяет окно auth_date и лимиты тела", () => {
    const smallWindow = messageOf({ TMA_AUTH_MAX_AGE_SEC: "42" });
    expect(smallWindow).toContain("TMA_AUTH_MAX_AGE_SEC");
    expect(smallWindow).not.toContain("42");

    const bigWindow = messageOf({ TMA_AUTH_MAX_AGE_SEC: "999999" });
    expect(bigWindow).toContain("TMA_AUTH_MAX_AGE_SEC");

    expect(messageOf({ TMA_JSON_MAX_BYTES: "1" })).toContain("TMA_JSON_MAX_BYTES");
    expect(messageOf({ TMA_AUDIO_MAX_BYTES: "-5" })).toContain("TMA_AUDIO_MAX_BYTES");
  });

  it("отклоняет невалидное имя бота и HOST без вывода значений", () => {
    const username = messageOf({ TELEGRAM_BOT_USERNAME: "bad-name!" });
    expect(username).toContain("TELEGRAM_BOT_USERNAME");
    expect(username).not.toContain("bad-name!");

    const host = messageOf({ HOST: "bad host" });
    expect(host).toContain("HOST");
    expect(host).not.toContain("bad host");
  });
});

describe("describeConfig", () => {
  it("не печатает значения секретов, только признак наличия", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "unit-test-telegram-value",
      ASR_PROVIDER: "gemini",
      LLM_PROVIDER: "gemini",
      GEMINI_API_KEY: "unit-test-gemini-value",
      DATABASE_URL: "postgres://sofia@127.0.0.1:5432/unit-test-sentinel",
      GROQ_API_KEY: "unit-test-groq-value",
      OPENCODE_GO_API_KEY: "unit-test-opencode-value",
      OPENCODE_GO_SESSION: "unit-test-session-value",
      TMA_PUBLIC_URL: "https://sofia.example.com",
      TELEGRAM_BOT_USERNAME: "sofia_bot",
    });

    const serialized = JSON.stringify(describeConfig(config));
    expect(serialized).toContain('"asrProvider":"gemini"');
    expect(serialized).toContain('"llmProvider":"gemini"');
    expect(serialized).toContain('"telegramBotToken":"set"');
    expect(serialized).toContain('"geminiApiKey":"set"');
    expect(serialized).toContain('"databaseUrl":"set"');
    expect(serialized).toContain('"groqApiKey":"set"');
    expect(serialized).toContain('"opencodeGoApiKey":"set"');
    expect(serialized).toContain('"opencodeGoSession":"set"');
    expect(serialized).toContain('"opencodeGoModel":"deepseek-v4.1-flash"');
    expect(serialized).toContain('"tmaPublicUrl":"https://sofia.example.com"');
    expect(serialized).toContain('"tmaStaticDir":"./web/dist"');
    expect(serialized).toContain('"telegramBotUsername":"sofia_bot"');
    expect(serialized).not.toContain("unit-test-telegram-value");
    expect(serialized).not.toContain("unit-test-gemini-value");
    expect(serialized).not.toContain("unit-test-sentinel");
    expect(serialized).not.toContain("unit-test-groq-value");
    expect(serialized).not.toContain("unit-test-opencode-value");
    expect(serialized).not.toContain("unit-test-session-value");
  });
});

describe("app/.env.example", () => {
  const content = readFileSync(new URL("../.env.example", import.meta.url), "utf8");

  /**
   * Единственная проверка полноты шаблона (T-025): каждая переменная конфига
   * ровно один раз и с пустым значением, переменных вне `CONFIG_ENV_KEYS` нет.
   * `test/docs.test.ts` шаблон на полноту не проверяет — источник истины один.
   */
  it("содержит ровно переменные конфига с пустыми значениями", () => {
    const lines = content.split(/\r?\n/);
    const keys = lines
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => line.slice(0, line.indexOf("=")));

    for (const key of CONFIG_ENV_KEYS) {
      expect(content).toMatch(new RegExp(`^${key}=$`, "m"));
    }
    expect(new Set(keys)).toEqual(new Set(CONFIG_ENV_KEYS));
    expect(keys).toHaveLength(CONFIG_ENV_KEYS.length);

    const linesWithValues = lines.filter((line) => /^[A-Z][A-Z0-9_]*=.+/.test(line));
    expect(linesWithValues).toEqual([]);
  });
});

describe("deploy/phone/.env.example", () => {
  const content = readFileSync(
    new URL("../deploy/phone/.env.example", import.meta.url),
    "utf8",
  );
  const lines = content.split(/\r?\n/);
  const assignments = lines.filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line));
  const keys = assignments.map((line) => line.slice(0, line.indexOf("=")));

  it("содержит ключи стенда с пустыми значениями и не требует GEMINI_API_KEY", () => {
    for (const key of [
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_BOT_USERNAME",
      "GROQ_API_KEY",
      "OPENCODE_GO_API_KEY",
      "OPENCODE_GO_MODEL",
      "OPENCODE_GO_SESSION",
      "ASR_PROVIDER",
      "LLM_PROVIDER",
      "DATABASE_URL",
      "APP_PORT",
      "TMA_PUBLIC_URL",
      "AUDIO_DIR",
      "EXPORT_DIR",
    ]) {
      expect(content, key).toMatch(new RegExp(`^${key}=$`, "m"));
    }
    for (const key of keys) {
      expect(CONFIG_ENV_KEYS, key).toContain(key);
    }
    expect(new Set(keys).size).toBe(keys.length);
    expect(assignments.filter((line) => /^[A-Z][A-Z0-9_]*=.+/.test(line))).toEqual(
      [],
    );
    expect(content).not.toMatch(/^GEMINI_API_KEY=/mu);
  });
});
