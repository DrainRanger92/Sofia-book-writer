import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onUnauthorized } from "./client";
import { EDIT_PARAGRAPH_INDEX_HEADER } from "./edits";
import {
  AUDIO_DURATION_HEADER,
  createXhrUploader,
  DEFAULT_AUDIO_PATH,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  type AudioUploader,
} from "./upload";

/** Минимальный XHR-фейк: сеть не используется, ответ задаёт тест. */
class FakeXhr {
  static instances: FakeXhr[] = [];

  method = "";
  url = "";
  timeout = 0;
  withCredentials = true;
  headers: Record<string, string> = {};
  responseText = "";
  status = 0;
  sentBody: unknown = undefined;
  aborted = false;
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: unknown): void {
    this.sentBody = body;
  }

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }

  progress(loaded: number, total: number): void {
    this.upload.onprogress?.({
      lengthComputable: true,
      loaded,
      total,
    } as ProgressEvent);
  }

  respond(status: number, body: string): void {
    this.status = status;
    this.responseText = body;
    this.onload?.();
  }
}

const createUploader = (): AudioUploader =>
  createXhrUploader({
    getInitData: () => "init-data-value",
    xhrFactory: () => new FakeXhr() as unknown as XMLHttpRequest,
  });

const lastXhr = (): FakeXhr => {
  const xhr = FakeXhr.instances.at(-1);
  if (!xhr) {
    throw new Error("XHR не создан");
  }
  return xhr;
};

const audio = (): Blob => new Blob(["audio-bytes"], { type: "audio/webm" });

beforeEach(() => {
  FakeXhr.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("XHR-загрузка аудио", () => {
  it("шлёт initData, тип, длительность и ключ идемпотентности", async () => {
    const onProgress = vi.fn();
    const uploader = createUploader();

    const handle = uploader.upload<{ chapterId: string }>({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 12.6,
      idempotencyKey: "f0f0f0f0-0000-4000-8000-000000000000",
      onProgress,
    });

    const xhr = lastXhr();
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe(DEFAULT_AUDIO_PATH);
    expect(xhr.headers["X-Telegram-Init-Data"]).toBe("init-data-value");
    expect(xhr.headers["Content-Type"]).toBe("audio/webm");
    expect(xhr.headers[AUDIO_DURATION_HEADER]).toBe("13");
    expect(xhr.headers["Idempotency-Key"]).toBe(
      "f0f0f0f0-0000-4000-8000-000000000000",
    );
    // Без области заголовок абзаца не отправляется.
    expect(xhr.headers[EDIT_PARAGRAPH_INDEX_HEADER]).toBeUndefined();
    expect(xhr.timeout).toBe(DEFAULT_UPLOAD_TIMEOUT_MS);
    expect(xhr.withCredentials).toBe(false);

    xhr.progress(50, 100);
    expect(onProgress).toHaveBeenCalledWith({ loaded: 50, total: 100, percent: 50 });

    xhr.respond(201, '{"chapterId":"chapter-1"}');
    await expect(handle.promise).resolves.toEqual({ chapterId: "chapter-1" });
    expect(xhr.sentBody).toBeInstanceOf(Blob);
  });

  it("paragraphIndex отправляется заголовком X-Edit-Paragraph-Index и не меняет остальные", async () => {
    for (const paragraphIndex of [0, 2]) {
      const uploader = createUploader();
      const handle = uploader.upload<{ editId: string }>({
        path: "/api/edits/audio",
        audio: audio(),
        contentType: "audio/webm;codecs=opus",
        durationSec: 12.6,
        idempotencyKey: "f0f0f0f0-0000-4000-8000-000000000000",
        paragraphIndex,
      });

      const xhr = lastXhr();
      expect(xhr.url).toBe("/api/edits/audio");
      expect(xhr.headers[EDIT_PARAGRAPH_INDEX_HEADER]).toBe(String(paragraphIndex));
      expect(EDIT_PARAGRAPH_INDEX_HEADER).toBe("X-Edit-Paragraph-Index");
      expect(xhr.headers["X-Telegram-Init-Data"]).toBe("init-data-value");
      expect(xhr.headers["Content-Type"]).toBe("audio/webm;codecs=opus");
      expect(xhr.headers[AUDIO_DURATION_HEADER]).toBe("13");
      expect(xhr.headers["Idempotency-Key"]).toBe(
        "f0f0f0f0-0000-4000-8000-000000000000",
      );

      xhr.respond(201, '{"editId":"edit-1"}');
      await expect(handle.promise).resolves.toEqual({ editId: "edit-1" });
    }
  });

  it("abort() прерывает загрузку и отклоняет промис", async () => {
    const uploader = createUploader();
    const handle = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
    });
    const xhr = lastXhr();

    handle.abort();

    expect(xhr.aborted).toBe(true);
    await expect(handle.promise).rejects.toMatchObject({ status: 0, code: "aborted" });
  });

  it("прерывается внешним AbortSignal", async () => {
    const controller = new AbortController();
    const uploader = createUploader();
    const handle = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
      signal: controller.signal,
    });
    const xhr = lastXhr();

    controller.abort();

    expect(xhr.aborted).toBe(true);
    await expect(handle.promise).rejects.toMatchObject({ code: "aborted" });
  });

  it("не отправляет уже отменённый запрос", async () => {
    const controller = new AbortController();
    controller.abort();
    const uploader = createUploader();

    const handle = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
      signal: controller.signal,
    });

    await expect(handle.promise).rejects.toMatchObject({ code: "aborted" });
    expect(lastXhr().sentBody).toBeUndefined();
  });

  it("разбирает конверт ошибки сервера", async () => {
    const uploader = createUploader();
    const handle = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
    });

    lastXhr().respond(413, '{"error":{"code":"payload_too_large","message":"Слишком большой запрос."}}');

    await expect(handle.promise).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
      message: "Слишком большой запрос.",
    });
  });

  it("на 401 уведомляет приложение об экране «Откройте из бота»", async () => {
    const handler = vi.fn();
    const unsubscribe = onUnauthorized(handler);
    const uploader = createUploader();
    const handle = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
    });

    lastXhr().respond(401, '{"error":{"code":"unauthorized","message":"Откройте мини-приложение из бота."}}');

    await expect(handle.promise).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("сетевой сбой и таймаут дают коды network_error и timeout", async () => {
    const uploader = createUploader();

    const network = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
    });
    lastXhr().onerror?.();
    await expect(network.promise).rejects.toMatchObject({ code: "network_error" });

    const timeout = uploader.upload({
      audio: audio(),
      contentType: "audio/webm",
      durationSec: 3,
    });
    lastXhr().ontimeout?.();
    await expect(timeout.promise).rejects.toMatchObject({ code: "timeout" });
  });
});
