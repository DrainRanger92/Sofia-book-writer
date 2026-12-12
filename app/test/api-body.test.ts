import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIO_BODY_TIMEOUT_MS,
  BodyReadError,
  JSON_BODY_TIMEOUT_MS,
  readJsonBody,
  readRawBody,
} from "../src/http/api/body.js";
import { closeServer } from "../src/http/server.js";

type Reader = (request: IncomingMessage) => Promise<unknown>;

interface BodyServer {
  url: string;
  close(): Promise<void>;
}

async function startBodyServer(reader: Reader): Promise<BodyServer> {
  const server: Server = createServer((request, response) => {
    reader(request).then(
      (body) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, body }));
      },
      (error: unknown) => {
        const reason = error instanceof BodyReadError ? error.reason : "unknown";
        const status = reason === "too_large" ? 413 : reason === "timeout" ? 408 : 400;
        response.writeHead(status, {
          "content-type": "application/json",
          connection: "close",
        });
        response.end(JSON.stringify({ error: reason }));
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}

describe("лимиты тела запроса", () => {
  let server: BodyServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  it("по умолчанию JSON-запрос ограничен 90 с, аудио — 180 с", () => {
    expect(JSON_BODY_TIMEOUT_MS).toBe(90_000);
    expect(AUDIO_BODY_TIMEOUT_MS).toBe(180_000);
  });

  it("читает JSON в пределах лимита", async () => {
    server = await startBodyServer((request) =>
      readJsonBody(request, { maxBytes: 1_024 }),
    );

    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Книга" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      body: { title: "Книга" },
    });
  });

  it("отклоняет JSON-тело больше 64 КиБ с 413", async () => {
    server = await startBodyServer((request) =>
      readJsonBody(request, { maxBytes: 65_536 }),
    );

    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: "x".repeat(65_536) }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "too_large" });
  });

  it("отклоняет невалидный JSON как 400", async () => {
    server = await startBodyServer((request) =>
      readJsonBody(request, { maxBytes: 1_024 }),
    );

    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_json" });
  });

  it("считает сырое аудио потоково и не принимает лишний байт", async () => {
    server = await startBodyServer((request) =>
      readRawBody(request, { maxBytes: 64 }),
    );

    const exact = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "audio/webm" },
      body: new Uint8Array(64).fill(1),
    });
    expect(exact.status).toBe(200);

    const tooLarge = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "audio/webm" },
      body: new Uint8Array(65).fill(1),
    });
    expect(tooLarge.status).toBe(413);
    await expect(tooLarge.json()).resolves.toEqual({ error: "too_large" });
  });

  it("прерывает чтение по таймауту и отвечает 408", async () => {
    server = await startBodyServer((request) =>
      readRawBody(request, { maxBytes: 1_024, timeoutMs: 50 }),
    );

    const request = httpRequest(`${server.url}/`, {
      method: "POST",
      headers: { "content-type": "audio/webm", "content-length": "100" },
    });
    const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
      request.once("response", resolve);
      request.once("error", reject);
    });
    request.write("partial");

    const response = await responsePromise;
    expect(response.statusCode).toBe(408);

    request.destroy();
  });
});
