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
    expect(config.geminiAsrModel).toBe("gemini-transcribe-1");
    expect(config.geminiLlmModel).toBe("gemini-4-hydrogen");
    expect(config.asrTimeoutMs).toBe(40_000);
    expect(config.llmTimeoutMs).toBe(12_000);
    expect(config.audioDir).toBe("./data/audio");
    expect(config.exportDir).toBe("./data/exports");
    expect(config.audioTtlHours).toBe(24);
    expect(config.pendingTtlMinutes).toBe(60);
    expect(config.telegramBotToken).toBeUndefined();
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.groqApiKey).toBeUndefined();
    expect(config.testDatabaseUrl).toBeUndefined();
  });

  it("пустые значения считаются незаданными (как в .env.example)", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "",
      GEMINI_API_KEY: "   ",
      DATABASE_URL: "",
      GROQ_API_KEY: "",
      TEST_DATABASE_URL: "",
      APP_PORT: "",
      GEMINI_ASR_MODEL: "",
    });

    expect(config.port).toBe(3000);
    expect(config.telegramBotToken).toBeUndefined();
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.groqApiKey).toBeUndefined();
    expect(config.testDatabaseUrl).toBeUndefined();
    expect(config.geminiAsrModel).toBe("gemini-transcribe-1");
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

describe("describeConfig", () => {
  it("не печатает значения секретов, только признак наличия", () => {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: "unit-test-telegram-value",
      GEMINI_API_KEY: "unit-test-gemini-value",
      DATABASE_URL: "postgres://sofia@127.0.0.1:5432/unit-test-sentinel",
      GROQ_API_KEY: "unit-test-groq-value",
    });

    const serialized = JSON.stringify(describeConfig(config));
    expect(serialized).toContain('"telegramBotToken":"set"');
    expect(serialized).toContain('"geminiApiKey":"set"');
    expect(serialized).toContain('"databaseUrl":"set"');
    expect(serialized).toContain('"groqApiKey":"set"');
    expect(serialized).not.toContain("unit-test-telegram-value");
    expect(serialized).not.toContain("unit-test-gemini-value");
    expect(serialized).not.toContain("unit-test-sentinel");
    expect(serialized).not.toContain("unit-test-groq-value");
  });
});

describe("app/.env.example", () => {
  const content = readFileSync(new URL("../.env.example", import.meta.url), "utf8");

  it("содержит все переменные конфига, включая необязательные", () => {
    for (const key of CONFIG_ENV_KEYS) {
      expect(content).toMatch(new RegExp(`^${key}=$`, "m"));
    }
  });

  it("не содержит значений и секретов", () => {
    const linesWithValues = content
      .split(/\r?\n/)
      .filter((line) => /^[A-Z][A-Z0-9_]*=.+/.test(line));
    expect(linesWithValues).toEqual([]);
  });
});
