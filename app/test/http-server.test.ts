import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOT_READY_STATE,
  READY_STATE,
  createStaticBuild,
  fixedReadiness,
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import {
  TEST_BOT_TOKEN,
  buildSignedInitData,
} from "./helpers/init-data.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

function today(): string {
  return buildSignedInitData({ authDate: Math.floor(Date.now() / 1000) });
}

describe("/ready", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  it("отвечает 200, когда пул и миграции готовы", async () => {
    server = await startTestServer({ readiness: fixedReadiness(READY_STATE) });

    const response = await fetch(`${server.baseUrl}/ready`);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      db: "ok",
      migrations: "ok",
    });
  });

  it("отвечает 503, когда пул или миграции не готовы", async () => {
    server = await startTestServer({ readiness: fixedReadiness(NOT_READY_STATE) });

    const response = await fetch(`${server.baseUrl}/ready`);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      status: "not_ready",
      db: "unavailable",
      migrations: "unknown",
    });
  });

  it("сбой проверки готовности превращается в 503 без деталей", async () => {
    server = await startTestServer({
      readiness: fixedReadiness(async () => {
        throw new Error("connection refused: postgres://user:secret@db");
      }),
    });

    const response = await fetch(`${server.baseUrl}/ready`);
    const text = await response.text();

    expect(response.status).toBe(503);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("postgres://");
  });
});

describe("405 для /health, /ready и статики", () => {
  let server: TestServer | undefined;
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (cleanup !== undefined) {
      await cleanup();
      cleanup = undefined;
    }
  });

  it("POST /health и POST /ready отвечают 405 с Allow: GET", async () => {
    server = await startTestServer();

    const health = await fetch(`${server.baseUrl}/health`, { method: "POST" });
    const ready = await fetch(`${server.baseUrl}/ready`, { method: "POST" });

    for (const response of [health, ready]) {
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
      await expect(response.json()).resolves.toEqual({
        error: { code: "method_not_allowed", message: "Метод не поддерживается." },
      });
    }
  });

  it("POST на статику отвечает 405 с Allow: GET, HEAD и русским текстом", async () => {
    const build = await createStaticBuild({
      "index.html": "<html><body>ok</body></html>",
    });
    cleanup = build.cleanup;
    server = await startTestServer({ staticDir: build.dir });

    const response = await fetch(`${server.baseUrl}/`, { method: "POST" });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
    expect(await response.text()).toContain("Метод не поддерживается");
  });
});

describe("статика: границы каталога сборки", () => {
  let server: TestServer | undefined;
  let root: string | undefined;
  let outside: string | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    for (const dir of [root, outside]) {
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
    root = undefined;
    outside = undefined;
  });

  /** Сборка с `index.html` и файлом-приманкой за пределами каталога. */
  async function serveWithOutsideSecret(): Promise<string> {
    const build = await createStaticBuild({
      "index.html": "<html><body>СОФИЯ-TMA</body></html>",
      "assets/index-abc12345.js": "console.log('sofia');",
    });
    root = build.dir;
    outside = await mkdtemp(join(tmpdir(), "sofia-outside-"));
    await writeFile(join(outside, "secret.txt"), "ЧУЖОЙ-СЕКРЕТ", "utf8");
    if (server === undefined) {
      server = await startTestServer({ staticDir: build.dir });
    }
    return server.baseUrl;
  }

  it("`..`-traversal в percent-encoding не выходит из TMA_STATIC_DIR", async () => {
    const baseUrl = await serveWithOutsideSecret();

    // `%2f` не нормализуется URL-парсером, поэтому `..` доходит до сервера и
    // отсекается лексической проверкой каталога.
    for (const path of [
      "/..%2fsecret.txt",
      "/%2e%2e%2fsecret.txt",
      "/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      const text = await response.text();
      expect(response.status, path).toBe(404);
      expect(text, path).not.toContain("ЧУЖОЙ-СЕКРЕТ");
    }

    // Percent-encoded точки нормализует сам URL-парсер (WHATWG): запрос
    // превращается в `/etc/passwd` и остаётся внутри каталога — либо 404, либо
    // SPA-fallback, но не чтение файла снаружи.
    const normalized = await fetch(`${baseUrl}/%2e%2e/%2e%2e/etc/passwd`);
    const normalizedText = await normalized.text();
    expect([200, 404]).toContain(normalized.status);
    expect(normalizedText).not.toContain("root:");
  });

  it("symlink на файл за пределами каталога не отдаётся — 404", async () => {
    const baseUrl = await serveWithOutsideSecret();
    await symlink(join(outside ?? "", "secret.txt"), join(root ?? "", "leak.txt"));

    const response = await fetch(`${baseUrl}/leak.txt`);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("ЧУЖОЙ-СЕКРЕТ");
  });

  it("symlink на каталог за пределами не отдаёт index.html и не уходит в SPA", async () => {
    const baseUrl = await serveWithOutsideSecret();
    await writeFile(join(outside ?? "", "index.html"), "ЧУЖОЙ-ИНДЕКС", "utf8");
    await symlink(outside ?? "", join(root ?? "", "leak-dir"));

    for (const path of ["/leak-dir/", "/leak-dir/index.html", "/leak-dir"]) {
      const response = await fetch(`${baseUrl}${path}`);
      const text = await response.text();
      expect(response.status, path).toBe(404);
      expect(text, path).not.toContain("ЧУЖОЙ-ИНДЕКС");
    }
  });

  it("symlink внутри каталога сборки не ломает раздачу", async () => {
    const baseUrl = await serveWithOutsideSecret();
    await symlink(
      join(root ?? "", "assets", "index-abc12345.js"),
      join(root ?? "", "alias.js"),
    );

    const response = await fetch(`${baseUrl}/alias.js`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("sofia");
  });
});

describe("API: JSON 404 и 503 вместо HTML", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  it("неизвестный /api/* отвечает JSON 404", async () => {
    server = await startTestServer();

    const response = await fetch(`${server.baseUrl}/api/unknown/path`);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({
      error: { code: "not_found", message: "Не найдено." },
    });
  });

  it("без TMA_PUBLIC_URL отвечает 503 tma_unavailable", async () => {
    server = await startTestServer({ config: testConfig({ TMA_PUBLIC_URL: "" }) });

    const response = await fetch(`${server.baseUrl}/api/session`);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "tma_unavailable",
        message: "Мини-приложение недоступно.",
      },
    });
  });
});

describe("статика TMA и SPA-fallback", () => {
  let server: TestServer | undefined;
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (cleanup !== undefined) {
      await cleanup();
      cleanup = undefined;
    }
  });

  async function serveBuild(): Promise<string> {
    const build = await createStaticBuild({
      "index.html": "<!doctype html><html><body>СОФИЯ-TMA</body></html>",
      "assets/index-abc12345.js": "console.log('sofia');",
    });
    cleanup = build.cleanup;
    server = await startTestServer({ staticDir: build.dir });
    return server.baseUrl;
  }

  it("отдаёт index.html с no-store и заголовками безопасности", async () => {
    const baseUrl = await serveBuild();

    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("СОФИЯ-TMA");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://web.telegram.org",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("permissions-policy")).toBe("microphone=(self)");
  });

  it("неизвестный не-API путь отдаёт index.html (SPA-fallback)", async () => {
    const baseUrl = await serveBuild();

    const response = await fetch(`${baseUrl}/books/42/chapters`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("СОФИЯ-TMA");
  });

  it("хэшированные ассеты кэшируются immutable", async () => {
    const baseUrl = await serveBuild();

    const response = await fetch(`${baseUrl}/assets/index-abc12345.js`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await response.text()).toContain("sofia");
  });

  it("отсутствующий файл с расширением даёт 404, а не index.html", async () => {
    const baseUrl = await serveBuild();

    const response = await fetch(`${baseUrl}/assets/missing.js`);

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Не найдено");
  });

  it("HEAD / отдаёт заголовки без тела", async () => {
    const baseUrl = await serveBuild();

    const response = await fetch(`${baseUrl}/`, { method: "HEAD" });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("без сборки / отвечает 503, а /health и API работают", async () => {
    const app: TestApp = await createTestApp();
    try {
      server = await startTestServer({
        app,
        staticDir: "/nonexistent-tma-build",
        now: () => Date.now(),
      });

      const root = await fetch(`${server.baseUrl}/`);
      const health = await fetch(`${server.baseUrl}/health`);
      const session = await fetch(`${server.baseUrl}/api/session`, {
        headers: { "x-telegram-init-data": today() },
      });

      expect(root.status).toBe(503);
      expect(await root.text()).toContain("Сборка мини-приложения не найдена");
      expect(health.status).toBe(200);
      expect(session.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("access-лог HTTP-слоя", () => {
  let server: TestServer | undefined;
  let app: TestApp | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (app !== undefined) {
      await app.close();
      app = undefined;
    }
  });

  it("пишет только метод, шаблон пути, статус и время, без initData и данных", async () => {
    app = await createTestApp();
    server = await startTestServer({ app });
    const initData = today();

    await fetch(`${server.baseUrl}/api/session`, {
      headers: { "x-telegram-init-data": initData },
    });
    await fetch(`${server.baseUrl}/api/does-not-exist`);
    await fetch(`${server.baseUrl}/health`);

    // `finish` на сервере может сработать после получения ответа клиентом.
    await vi.waitFor(() => {
      expect(
        server?.logs.some(
          (entry) =>
            entry.message === "http-запрос" &&
            entry.fields["route"] === "/api/session",
        ),
      ).toBe(true);
    });
    const accessLogs = server.logs.filter((entry) => entry.message === "http-запрос");
    expect(accessLogs.length).toBeGreaterThanOrEqual(3);

    const sessionLog = accessLogs.find(
      (entry) => entry.fields["route"] === "/api/session",
    );
    expect(sessionLog?.fields).toEqual({
      method: "GET",
      route: "/api/session",
      status: 200,
      durationMs: expect.any(Number),
    });

    const unknownLog = accessLogs.find((entry) => entry.fields["route"] === "/api/*");
    expect(unknownLog?.fields["status"]).toBe(404);

    const serialized = JSON.stringify(server.logs);
    expect(serialized).not.toContain(initData);
    expect(serialized).not.toContain(TEST_BOT_TOKEN);
    expect(serialized).not.toContain("София");
  });

  it("для статики пишет шаблон static и не логирует путь", async () => {
    const build = await createStaticBuild({
      "index.html": "<html><body>ok</body></html>",
    });
    try {
      server = await startTestServer({ staticDir: build.dir });

      await fetch(`${server.baseUrl}/books/secret-book-id`);

      await vi.waitFor(() => {
        expect(
          server?.logs.some(
            (item) => item.message === "http-запрос" && item.fields["route"] === "static",
          ),
        ).toBe(true);
      });
      const entry = server.logs.find(
        (item) => item.message === "http-запрос" && item.fields["route"] === "static",
      );
      expect(entry?.fields["method"]).toBe("GET");
      expect(entry?.fields["status"]).toBe(200);
      expect(JSON.stringify(server.logs)).not.toContain("secret-book-id");
    } finally {
      await build.cleanup();
    }
  });

  it("не логирует чужой Origin и текст ошибки", async () => {
    server = await startTestServer();

    await fetch(`${server.baseUrl}/api/session`, {
      headers: {
        "x-telegram-init-data": today(),
        origin: "https://evil.example.test",
      },
    });

    const serialized = JSON.stringify(server.logs);
    expect(serialized).not.toContain("evil.example.test");
    expect(serialized).toContain('"status":403');
    expect(serialized).not.toContain("forbidden_origin");
  });
});
