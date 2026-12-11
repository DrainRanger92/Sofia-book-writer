import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import {
  closeServer,
  createHealthServer,
  healthPayload,
  startHealthServer,
  type HealthServerHandle,
} from "../src/http/health.js";

function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({}), port: 0, ...overrides };
}

describe("health-эндпоинт", () => {
  let handle: HealthServerHandle | undefined;

  afterEach(async () => {
    if (handle !== undefined) {
      await closeServer(handle.server);
      handle = undefined;
    }
  });

  it("GET /health отвечает 200 и JSON status: ok", async () => {
    handle = await startHealthServer(testConfig());

    const response = await fetch(handle.url);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.bot).toBe("disabled");
    expect(body.db).toBe("unknown");
    expect(typeof body.uptimeSec).toBe("number");
  });

  it("не раскрывает токен бота в ответе", async () => {
    handle = await startHealthServer(testConfig({ telegramBotToken: "unit-test-value" }));

    const response = await fetch(handle.url);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain('"bot":"enabled"');
    expect(text).not.toContain("unit-test-value");
  });

  it("с настроенной базой показывает db: ok и не раскрывает строку подключения", async () => {
    handle = await startHealthServer(
      testConfig({
        databaseUrl: "postgresql://sofia:unit-secret@localhost:5432/sofia",
      }),
    );

    const response = await fetch(handle.url);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain('"db":"ok"');
    expect(text).not.toContain("unit-secret");
    expect(text).not.toContain("postgresql://");
  });

  it("неизвестный путь отдаёт 404", async () => {
    handle = await startHealthServer(testConfig());

    const response = await fetch(handle.url.replace("/health", "/ready"));

    expect(response.status).toBe(404);
  });

  it("healthPayload считает uptime без внешних вызовов", () => {
    const payload = healthPayload(testConfig(), Date.now() - 3_500);

    expect(payload.status).toBe("ok");
    expect(payload.uptimeSec).toBeGreaterThanOrEqual(3);
    expect(payload.bot).toBe("disabled");
  });

  it("сервер закрывается, не оставляя открытых соединений", async () => {
    const local = await startHealthServer(testConfig());
    await fetch(local.url);

    await expect(closeServer(local.server)).resolves.toBeUndefined();
    await expect(fetch(local.url)).rejects.toThrow();
  });

  it("createHealthServer не слушает до вызова listen", () => {
    const server = createHealthServer(testConfig());
    expect(server.listening).toBe(false);
    server.close();
  });
});
