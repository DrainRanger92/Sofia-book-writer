import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Server } from "node:http";
import type { Readable } from "node:stream";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logging.js";
import { shutdown } from "../src/shutdown.js";

const APP_ROOT = fileURLToPath(new URL("..", import.meta.url));

type AppProcess = ChildProcessByStdio<null, Readable, Readable>;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error !== undefined ? reject(error) : resolve()));
  });
  return port;
}

/**
 * Запас на старт процесса (T-026): замер под параллельной нагрузкой — 17,4 с
 * от `spawn` до первого 200 от `/health` (на свободной машине ~5–8 с). Дефолтные
 * 10 с не покрывали старт `tsx` под нагрузкой и давали ложный красный.
 */
const READY_DEADLINE_MS = 60_000;

async function waitForHealth(url: string, child: AppProcess): Promise<void> {
  const deadline = Date.now() + READY_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`процесс завершился до готовности, код ${child.exitCode}`);
    }
    try {
      const response = await fetch(url);
      if (response.status === 200) {
        return;
      }
    } catch {
      // сервер ещё не слушает
    }
    await delay(100);
  }
  throw new Error(
    `/health не ответил 200 за ${READY_DEADLINE_MS / 1000} с: ${url}`,
  );
}

function waitForExit(child: AppProcess): Promise<number | null> {
  return new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
}

describe("остановка процесса", () => {
  let child: AppProcess | undefined;

  afterEach(() => {
    if (child !== undefined && child.exitCode === null) {
      child.kill("SIGKILL");
      child = undefined;
    }
  });

  it(
    "npm run dev-процесс закрывается по SIGTERM с кодом 0",
    async () => {
      const port = await freePort();
      const app = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: APP_ROOT,
        env: {
          ...process.env,
          APP_PORT: String(port),
          LOG_LEVEL: "error",
          NODE_ENV: "test",
          // Гейт не зависит от локального app/.env: пустые значения считаются
          // незаданными, поэтому процесс поднимается в health-only.
          DATABASE_URL: "",
          TELEGRAM_BOT_TOKEN: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = app;

      await waitForHealth(`http://127.0.0.1:${port}/health`, app);

      app.kill("SIGTERM");
      const exitCode = await Promise.race([
        waitForExit(app),
        delay(7_000).then(() => {
          throw new Error("процесс не завершился по SIGTERM за 7 с");
        }),
      ]);

      expect(exitCode).toBe(0);
    },
    // 60 с ожидания готовности + запас на запуск, SIGTERM и выход процесса.
    90_000,
  );
});


function fakeLogger(): Logger {
  return {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
}

describe("shutdown", () => {
  it("закрывает сервер и пул подключений и завершается с кодом 0", async () => {
    const exits: number[] = [];
    const closed: string[] = [];
    const pool = { end: vi.fn() } as unknown as Pool;

    shutdown(
      { server: {} as Server, pool },
      fakeLogger(),
      "SIGTERM",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => {
          closed.push("server");
        },
        closePool: async () => {
          closed.push("pool");
        },
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(closed.sort()).toEqual(["pool", "server"]);
  });

  it("без базы закрывает только сервер", async () => {
    const exits: number[] = [];
    const closePool = vi.fn();

    shutdown(
      { server: {} as Server, pool: undefined },
      fakeLogger(),
      "SIGINT",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => undefined,
        closePool: closePool as unknown as (pool: Pool) => Promise<void>,
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(closePool).not.toHaveBeenCalled();
  });

  it("останавливает long polling вместе с сервером", async () => {
    const exits: number[] = [];
    const stop = vi.fn(async () => undefined);

    shutdown(
      { server: {} as Server, pool: undefined, bot: { stop } },
      fakeLogger(),
      "SIGTERM",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => undefined,
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("останавливает таймер очистки по SIGINT/SIGTERM", async () => {
    const exits: number[] = [];
    const stop = vi.fn();

    shutdown(
      { server: {} as Server, pool: undefined, retention: { stop } },
      fakeLogger(),
      "SIGINT",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => undefined,
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("останавливает очередь форматирования до закрытия пула", async () => {
    const exits: number[] = [];
    const order: string[] = [];
    const stop = vi.fn(async () => {
      order.push("queue");
    });

    shutdown(
      { server: {} as Server, pool: {} as Pool, formattingQueue: { stop } },
      fakeLogger(),
      "SIGTERM",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => {
          order.push("server");
        },
        closePool: async () => {
          order.push("pool");
        },
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([0]);
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(order.indexOf("queue")).toBeLessThan(order.indexOf("pool"));
  });

  it("ошибка закрытия пула даёт код 1", async () => {
    const exits: number[] = [];
    const logger = fakeLogger();

    shutdown(
      { server: {} as Server, pool: {} as Pool },
      logger,
      "SIGTERM",
      {
        exit: (code) => exits.push(code),
        closeServer: async () => undefined,
        closePool: async () => {
          throw new Error("pool close failed");
        },
      },
    );

    await vi.waitFor(() => {
      expect(exits).toEqual([1]);
    });
    expect(logger.error).toHaveBeenCalled();
  });
});
