import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../config.js";

/** Публичный ответ `/health`: без секретов, токенов и строк подключения. */
export interface HealthPayload {
  status: "ok";
  uptimeSec: number;
  bot: "enabled" | "disabled";
  /**
   * `ok` — база настроена и миграции применены до старта health-сервера;
   * `unknown` — приложение работает без базы (health-only).
   */
  db: "ok" | "unknown";
}

export interface HealthServerHandle {
  server: Server;
  port: number;
  url: string;
}

export function healthPayload(config: Config, startedAt: number): HealthPayload {
  return {
    status: "ok",
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    bot: config.telegramBotToken === undefined ? "disabled" : "enabled",
    db: config.databaseUrl === undefined ? "unknown" : "ok",
  };
}

/**
 * Создаёт HTTP-сервер smoke-гейта: `GET /health` всегда отвечает 200, пока
 * процесс жив. Никаких внешних вызовов и обращений к БД здесь нет.
 */
export function createHealthServer(config: Config, startedAt = Date.now()): Server {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (request.method === "GET" && url.pathname === "/health") {
      const body = JSON.stringify(healthPayload(config, startedAt));
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(body);
      return;
    }

    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
}

/** Поднимает health-сервер на `config.port` (локальный интерфейс). */
export async function startHealthServer(
  config: Config,
  startedAt = Date.now(),
): Promise<HealthServerHandle> {
  const server = createHealthServer(config, startedAt);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, "127.0.0.1");
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("health-сервер не получил TCP-адрес");
  }
  const port = (address as AddressInfo).port;
  return { server, port, url: `http://127.0.0.1:${port}/health` };
}

/** Закрывает сервер, не дожидаясь keep-alive соединений. */
export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeIdleConnections();
  });
}
