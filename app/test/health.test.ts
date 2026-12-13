import { afterEach, describe, expect, it } from "vitest";
import { closeServer } from "../src/http/server.js";
import { healthPayload } from "../src/http/health.js";
import { planStartup } from "../src/startup.js";
import { TEST_BOT_TOKEN } from "./helpers/init-data.js";
import { startTestServer, testConfig, type TestServer } from "./helpers/http.js";

describe("/health: контракт MVP", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  it("GET /health отвечает 200 и JSON status: ok без базы", async () => {
    server = await startTestServer({
      config: testConfig({ TELEGRAM_BOT_TOKEN: "", TMA_PUBLIC_URL: "" }),
      staticDir: "/nonexistent-tma-build",
    });

    const response = await fetch(`${server.baseUrl}/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.bot).toBe("disabled");
    expect(body.db).toBe("unknown");
    expect(typeof body.uptimeSec).toBe("number");
  });

  it("не раскрывает токен бота в ответе", async () => {
    server = await startTestServer();

    const response = await fetch(`${server.baseUrl}/health`);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain('"bot":"enabled"');
    expect(text).not.toContain(TEST_BOT_TOKEN);
  });

  it("с настроенной базой показывает db: ok и не раскрывает строку подключения", async () => {
    server = await startTestServer({
      config: testConfig({
        DATABASE_URL: "postgresql://sofia:unit-secret@localhost:5432/sofia",
      }),
    });

    const response = await fetch(`${server.baseUrl}/health`);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain('"db":"ok"');
    expect(text).not.toContain("unit-secret");
    expect(text).not.toContain("postgresql://");
  });

  it("healthPayload считает uptime без внешних вызовов", () => {
    const payload = healthPayload(testConfig({ TELEGRAM_BOT_TOKEN: "" }), Date.now() - 3_500);

    expect(payload.status).toBe("ok");
    expect(payload.uptimeSec).toBeGreaterThanOrEqual(3);
    expect(payload.bot).toBe("disabled");
    expect(payload.db).toBe("unknown");
  });

  /**
   * `bot` — наличие токена, а не факт long polling: при токене без
   * `DATABASE_URL` запуск health-only (`startup.ts`). Расхождение осознанное и
   * описано в README (troubleshooting): `/health` не ходит в базу и не знает,
   * поднялся ли polling.
   */
  it("с токеном без DATABASE_URL показывает bot: enabled при health-only запуске", () => {
    const config = testConfig({ DATABASE_URL: "" });

    expect(config.databaseUrl).toBeUndefined();
    expect(planStartup(config)).toEqual({
      mode: "health-only",
      reason: "no-database-url",
    });
    expect(healthPayload(config, Date.now())).toMatchObject({
      status: "ok",
      bot: "enabled",
      db: "unknown",
    });
  });

  it("сервер закрывается, не оставляя открытых соединений", async () => {
    const local = await startTestServer({ config: testConfig({ TMA_PUBLIC_URL: "" }) });
    await fetch(`${local.baseUrl}/health`);

    await expect(closeServer(local.handle.server)).resolves.toBeUndefined();
    await expect(fetch(`${local.baseUrl}/health`)).rejects.toThrow();
  });

  it("выставляет заголовки безопасности на /health", async () => {
    server = await startTestServer();

    const response = await fetch(`${server.baseUrl}/health`);

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("permissions-policy")).toBe("microphone=(self)");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://web.telegram.org",
    );
  });
});
