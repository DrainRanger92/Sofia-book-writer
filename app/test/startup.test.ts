import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { planStartup } from "../src/startup.js";

type StartupConfig = Pick<Config, "telegramBotToken" | "databaseUrl">;

describe("planStartup", () => {
  it("без токена работает health-only", () => {
    expect(
      planStartup({ telegramBotToken: undefined, databaseUrl: undefined }),
    ).toEqual({ mode: "health-only", reason: "no-telegram-token" });
  });

  it("без базы работает health-only даже при наличии токена", () => {
    expect(
      planStartup({
        telegramBotToken: "unit-test-token",
        databaseUrl: undefined,
      }),
    ).toEqual({ mode: "health-only", reason: "no-database-url" });
  });

  it("с токеном и базой запускает long polling", () => {
    const config: StartupConfig = {
      telegramBotToken: "unit-test-token",
      databaseUrl: "postgresql://sofia@localhost:5432/sofia",
    };
    expect(planStartup(config)).toEqual({
      mode: "bot",
      token: "unit-test-token",
    });
  });
});
