import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  unlink,
} from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIO_BODY_TIMEOUT_MS,
  AUDIO_TEMP_FILE_MODE,
  BodyReadError,
  JSON_BODY_TIMEOUT_MS,
  readAudioBody,
  readJsonBody,
  readRawBody,
  type AudioTempFs,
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

/**
 * Обрыв соединения клиентом — отдельная ветка `aborted`: чтение отклоняется с
 * этой причиной, а не висит до таймаута и не превращается в `invalid_json`.
 */
describe("обрыв клиента (aborted)", () => {
  let server: BodyServer | undefined;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
  });

  it("чтение JSON отклоняется как aborted, а не по таймауту", async () => {
    let reason: string | undefined;
    let started: () => void = () => undefined;
    let finished: () => void = () => undefined;
    const readerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const readerFinished = new Promise<void>((resolve) => {
      finished = resolve;
    });
    server = await startBodyServer((request) => {
      // Подписка на события происходит синхронно в `readJsonBody`, поэтому
      // после `started` обрыв гарантированно увидит `aborted`.
      const reading = readJsonBody(request, { maxBytes: 1_024 }).catch(
        (error: unknown) => {
          reason = error instanceof BodyReadError ? error.reason : "other";
          throw error;
        },
      );
      started();
      void reading.finally(finished).catch(() => undefined);
      return reading;
    });

    const request = httpRequest(`${server.url}/`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100" },
    });
    request.on("error", () => undefined);
    request.write("{");
    await readerStarted;
    request.destroy();

    await readerFinished;
    expect(reason).toBe("aborted");
  });

  it("оборванное до подписки соединение даёт aborted и не оставляет .part", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sofia-aborted-"));
    try {
      // Соединение уже закрыто, событие `aborted` прошло до вызова чтения:
      // проверка `destroyed` не даёт запросу висеть до 180-секундного таймаута.
      const destroyedRequest = {
        readableEnded: false,
        destroyed: true,
      } as unknown as IncomingMessage;

      await expect(
        readAudioBody(destroyedRequest, { maxBytes: 1_024, tempDir }),
      ).rejects.toMatchObject({ reason: "aborted" });
      expect(await readdir(tempDir)).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

/**
 * Временные загрузки аудио (T-010): `.part`-файл удаляется до ответа на успехе,
 * `413`, `408`, обрыве клиента и ошибке записи. Проверка каталога идёт сразу
 * после ответа (для обрыва — после завершения обработчика), без `sleep` и
 * поллинга.
 */
describe("временные загрузки аудио (T-010)", () => {
  let server: BodyServer | undefined;
  let tempDir: string;

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  function startTempDir(): Promise<void> {
    return mkdtemp(join(tmpdir(), "sofia-upload-")).then((dir) => {
      tempDir = dir;
    });
  }

  it("успех: возвращает содержимое и время приёма, .part удалён до ответа", async () => {
    await startTempDir();
    let seenPath = "";
    let seenMode = 0;
    const fs: AudioTempFs = {
      mkdir,
      open: async (path, flags, mode) => {
        seenPath = path;
        seenMode = mode;
        return open(path, flags, mode);
      },
      readFile,
      unlink,
    };
    server = await startBodyServer((request) =>
      readAudioBody(request, { maxBytes: 1_024, tempDir, fs }).then((body) => ({
        content: Buffer.from(body.data).toString("utf8"),
        sizeBytes: body.sizeBytes,
        hasReceivedMs: Number.isFinite(body.receivedMs) && body.receivedMs >= 0,
      })),
    );

    const payload = new TextEncoder().encode("audio-bytes");
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "audio/webm" },
      body: payload,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      body: {
        content: "audio-bytes",
        sizeBytes: payload.byteLength,
        hasReceivedMs: true,
      },
    });
    // Дескриптор открывается заранее, с правами 0600 и суффиксом .part.
    expect(seenMode).toBe(AUDIO_TEMP_FILE_MODE);
    expect(seenPath.startsWith(tempDir)).toBe(true);
    expect(seenPath.endsWith(".part")).toBe(true);
    // Каталог пуст сразу после ответа: уборка закончилась до response.end().
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("413: лимит байт оставляет каталог пустым", async () => {
    await startTempDir();
    server = await startBodyServer((request) =>
      readAudioBody(request, { maxBytes: 64, tempDir }),
    );

    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "audio/webm" },
      body: new Uint8Array(65).fill(1),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "too_large" });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("408: таймаут оставляет каталог пустым", async () => {
    await startTempDir();
    server = await startBodyServer((request) =>
      readAudioBody(request, { maxBytes: 1_024, timeoutMs: 50, tempDir }),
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
    response.resume();
    request.destroy();
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("обрыв клиента даёт aborted и удаляет .part до завершения обработчика", async () => {
    await startTempDir();
    let abortedReason: string | undefined;
    let created: () => void = () => undefined;
    const fileCreated = new Promise<void>((resolve) => {
      created = resolve;
    });
    let handled: () => void = () => undefined;
    const handlerFinished = new Promise<void>((resolve) => {
      handled = resolve;
    });
    const fs: AudioTempFs = {
      mkdir,
      open: async (path, flags, mode) => {
        const file = await open(path, flags, mode);
        created();
        return file;
      },
      readFile,
      unlink,
    };
    server = await startBodyServer(async (request) => {
      try {
        return await readAudioBody(request, { maxBytes: 1_024, tempDir, fs });
      } catch (error) {
        abortedReason =
          error instanceof BodyReadError ? error.reason : "other";
        throw error;
      } finally {
        handled();
      }
    });

    const request = httpRequest(`${server.url}/`, {
      method: "POST",
      headers: { "content-type": "audio/webm", "content-length": "100" },
    });
    request.on("error", () => undefined);
    request.write("partial");
    // Дожидаемся открытия .part: обрыв должен застать файл на диске.
    await fileCreated;
    request.destroy();

    // Барьер — завершение обработчика (уборка идёт до reject), без поллинга.
    await handlerFinished;
    expect(abortedReason).toBe("aborted");
    expect(await readdir(tempDir)).toEqual([]);
  });

  it("ошибка записи удаляет .part и не оставляет мусора", async () => {
    await startTempDir();
    const fs: AudioTempFs = {
      mkdir,
      open: async (path, flags, mode) => {
        const file = await open(path, flags, mode);
        return {
          write: async () => {
            throw new Error("диск переполнен");
          },
          close: () => file.close(),
        };
      },
      readFile,
      unlink,
    };
    server = await startBodyServer((request) =>
      readAudioBody(request, { maxBytes: 1_024, tempDir, fs }),
    );

    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "audio/webm" },
      body: new Uint8Array(32).fill(1),
    });

    // BodyReadError("storage_failed") в тестовом сервере — 400, но главное:
    // файла не осталось. Сам статус 500 проверяет HTTP-слой диктовки.
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "storage_failed" });
    expect(await readdir(tempDir)).toEqual([]);
  });
});
