/**
 * HTTP API диктовки TMA (T-010, specs/003-tma/plan.md §4.2, §4.4):
 * `POST /api/dictation/audio|text`, `GET /api/dictation/pending`,
 * `POST /api/dictation/pending/apply`.
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem`, фейковых ASR/LLM/часах
 * и `initData`: сеть наружу, реальные токены, Telegram и `.env` не нужны.
 *
 * Проверяются: голос 600/601 с, MIME и размер, `413`/`408`/обрыв с пустым
 * каталогом временных загрузок сразу после ответа, `download_ms` из времени
 * приёма загрузки, `recognized` с не подтверждённым текстом в `dictation_texts`
 * без вызова LLM и без изменения главы/фрагментов/`pending_dictations`,
 * `422 empty_result`, `409 busy`, повтор с тем же `Idempotency-Key`, `502`
 * ASR с возможностью повтора и сохранением ранее записанных текстов,
 * неизменность текстовой диктовки и `pending` (сохранение, `GET`, однократное
 * применение, истечение TTL), два автора и отсутствие аудио/текста/пути/
 * `initData`/ключа в логах.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DICTATION_QUOTA_NOTICE,
  dictationAudioResponseSchema,
  dictationResponseSchema,
  pendingApplyResponseSchema,
  pendingDictationStateSchema,
} from "../src/api/contracts.js";
import {
  BOT_API_MAX_DOWNLOAD_BYTES,
  MAX_VOICE_DURATION_SEC,
} from "../src/domain/audio.js";
import {
  ChapterBusyError,
  PlanningError,
  TranscriptionError,
} from "../src/domain/errors.js";
import type { Author, Chapter } from "../src/domain/types.js";
import type { AsrPort, Transcript } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import { createAudioService } from "../src/services/audio.js";
import { createDictationService } from "../src/services/dictation.js";
import type { ChapterService } from "../src/services/chapters.js";
import { createDictationRoutes } from "../src/http/api/handlers/dictation.js";
import type { ApiRoute } from "../src/http/api/router.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
  type FakeAsr,
  type FakeLlm,
  type TestDictation,
} from "./helpers/dictation.js";
import {
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
} from "./helpers/messaging.js";
import {
  createMemoryAudioStorage,
  type MemoryAudioStorage,
} from "./helpers/audio.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_820_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 830_001;
const BOB = 830_002;
const AUDIO_MARKER = "SECRET-TMA-AUDIO-BYTES";
const TEXT_MARKER = "Секретный текст автора";
const FORMATTED = "Отформатированный текст.";

interface AudioFileRow {
  telegram_file_id: string | null;
  mime_type: string | null;
  duration_sec: number | string;
  size_bytes: number | string | null;
  created_at: Date | string;
  expires_at: Date | string;
}

interface RunRow {
  download_ms: number | string | null;
  asr_ms: number | string | null;
  llm_ms: number | string | null;
  total_ms: number | string;
  status: string;
}

interface FragmentRow {
  source: string;
  text: string;
}

interface DictationTextRow {
  id: string;
  owner_id: string;
  target_book_id: string | null;
  target_chapter_id: string | null;
  raw_text: string;
  formatted_text: string | null;
  state: string;
  format_status: string;
  confirmed_at: Date | string | null;
  deleted_at: Date | string | null;
}

interface Harness {
  app: TestApp;
  logs: ReturnType<typeof createCapturingLogger>;
  asr: FakeAsr;
  llm: FakeLlm;
  dictation: TestDictation;
  storage: MemoryAudioStorage;
  uploadDir: string;
}

interface HarnessOptions {
  asr?: AsrPort;
  llm?: LlmPort;
}

/** Управляемые часы: TTL, `pending` и `download_ms` проверяются точно. */
let nowMs = NOW_MS;
let tick = 0;

const fakeNow = (): Date => new Date(nowMs);
const fakeClock = (): number => {
  tick += 1;
  return tick;
};

function initDataFor(telegramId = ALICE): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
  });
}

interface AudioRequestOptions {
  telegramId?: number;
  mimeType?: string;
  durationSec?: number;
  key?: string;
  /** `false` — заголовок длительности не отправляется вовсе. */
  withDuration?: boolean;
}

function audioHeaders(options: AudioRequestOptions = {}): Record<string, string> {
  const headers: Record<string, string> = {
    "x-telegram-init-data": initDataFor(options.telegramId ?? ALICE),
    origin: TEST_PUBLIC_URL,
    "content-type": options.mimeType ?? "audio/webm",
    "idempotency-key": options.key ?? randomUUID(),
  };
  if (options.withDuration !== false) {
    headers["x-audio-duration-sec"] = String(options.durationSec ?? 60);
  }
  return headers;
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function errorCodeOf(body: Record<string, unknown>): unknown {
  const error = body["error"];
  return typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)["code"]
    : undefined;
}

interface TextRequestOptions {
  telegramId?: number;
  key?: string;
}

function postText(
  server: TestServer,
  text: string,
  options: TextRequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/dictation/text`, {
    method: "POST",
    headers: {
      "x-telegram-init-data": initDataFor(options.telegramId ?? ALICE),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
      "idempotency-key": options.key ?? randomUUID(),
    },
    body: JSON.stringify({ text }),
  });
}

function postAudio(
  server: TestServer,
  body: Uint8Array,
  options: AudioRequestOptions = {},
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/dictation/audio`, {
    method: "POST",
    headers: audioHeaders(options),
    body,
  });
}

function getPending(server: TestServer, telegramId = ALICE): Promise<Response> {
  return fetch(`${server.baseUrl}/api/dictation/pending`, {
    headers: { "x-telegram-init-data": initDataFor(telegramId) },
  });
}

function applyPending(
  server: TestServer,
  chapterId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/dictation/pending/apply`, {
    method: "POST",
    headers: {
      "x-telegram-init-data": initDataFor(telegramId),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
    },
    body: JSON.stringify({ chapterId }),
  });
}

describe("HTTP API диктовки TMA (T-010)", () => {
  let app: TestApp;
  let uploadDir: string;
  let servers: TestServer[];

  async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
    const logs = createCapturingLogger();
    const asr = (options.asr ?? createFakeAsr()) as FakeAsr;
    const llm = (options.llm ?? createFakeLlm(async () => FORMATTED)) as FakeLlm;
    const storage = createMemoryAudioStorage();
    const dictation = createTestDictation({
      app,
      messaging: createFakeMessagingPort(),
      logger: logs,
      storage,
      asr,
      llm,
      now: fakeNow,
      clockMs: fakeClock,
    });
    return { app, logs, asr, llm, dictation, storage, uploadDir };
  }

  async function startServer(
    harness: Harness,
    options: {
      config?: ReturnType<typeof testConfig>;
      audioBodyTimeoutMs?: number;
      routes?: readonly ApiRoute[];
    } = {},
  ): Promise<TestServer> {
    const server = await startTestServer({
      app: harness.app,
      dictation: harness.dictation.service,
      uploadTmpDir: harness.uploadDir,
      now: () => nowMs,
      ...(options.config === undefined ? {} : { config: options.config }),
      ...(options.audioBodyTimeoutMs === undefined
        ? {}
        : { audioBodyTimeoutMs: options.audioBodyTimeoutMs }),
      ...(options.routes === undefined ? {} : { routes: options.routes }),
    });
    servers.push(server);
    return server;
  }

  /** Автор с активной книгой и главой; `seedText` дописан фрагментом. */
  async function seedActiveChapter(
    telegramId: number,
    seedText = "Первый абзац.",
  ): Promise<{ author: Author; chapter: Chapter }> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, {
      title: "Глава первая",
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    if (seedText !== "") {
      await app.chapters.appendToChapter(author.id, added.chapter.id, seedText);
    }
    return { author, chapter: added.chapter };
  }

  /** Автор с книгой и главой, но без активной главы: диктовка уходит в pending. */
  async function seedWithoutActiveChapter(
    telegramId: number,
  ): Promise<{ author: Author; chapter: Chapter }> {
    const seeded = await seedActiveChapter(telegramId, "");
    // Сбрасываем активную книгу: getActiveChapter вернёт null.
    await app.repositories.books.setActiveBookId(seeded.author.id, null);
    return seeded;
  }

  async function audioRows(authorId: string): Promise<AudioFileRow[]> {
    const result = await app.database.pool.query<AudioFileRow>(
      `select telegram_file_id, mime_type, duration_sec, size_bytes, created_at, expires_at
         from audio_files where author_id = $1 order by created_at asc`,
      [authorId],
    );
    return result.rows;
  }

  async function runs(authorId: string): Promise<RunRow[]> {
    const result = await app.database.pool.query<RunRow>(
      `select download_ms, asr_ms, llm_ms, total_ms, status
         from dictation_runs where author_id = $1`,
      [authorId],
    );
    return result.rows;
  }

  async function fragments(): Promise<FragmentRow[]> {
    const result = await app.database.pool.query<FragmentRow>(
      "select source, text from fragments",
    );
    return result.rows;
  }

  async function dictationTextRows(): Promise<DictationTextRow[]> {
    const result = await app.database.pool.query<DictationTextRow>(
      `select id, owner_id, target_book_id, target_chapter_id, raw_text,
              formatted_text, state, format_status, confirmed_at, deleted_at
         from dictation_texts order by created_at asc`,
    );
    return result.rows;
  }

  async function countRows(table: string): Promise<number> {
    const result = await app.database.pool.query<{ n: number }>(
      `select count(*)::int as n from ${table}`,
    );
    return result.rows[0]?.n ?? 0;
  }

  async function chapterText(chapterId: string): Promise<string> {
    const result = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return result.rows[0]?.text ?? "";
  }

  beforeEach(async () => {
    nowMs = NOW_MS;
    tick = 0;
    app = await createTestApp();
    uploadDir = await mkdtemp(join(tmpdir(), "sofia-tma-upload-"));
    servers = [];
  });

  afterEach(async () => {
    for (const server of servers) {
      await server.close();
    }
    await app.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  it("голос сохраняет ASR-текст как не подтверждённый и не меняет главу", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const response = await postAudio(server, audio, {
      durationSec: MAX_VOICE_DURATION_SEC,
      mimeType: "audio/webm;codecs=opus",
    });

    expect(response.status).toBe(200);
    const body = dictationAudioResponseSchema.parse(await response.json());
    expect(body.status).toBe("recognized");
    expect(body.text).toMatchObject({
      state: "unconfirmed",
      formatStatus: "idle",
      rawText: "сырая расшифровка",
      formattedText: null,
      target: {
        bookId: chapter.bookId,
        bookTitle: "Роман",
        chapterId: chapter.id,
        chapterTitle: "Глава первая",
      },
    });
    // LLM не вызывался, глава, фрагменты и pending не изменились.
    expect(harness.llm.formatted).toEqual([]);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    expect(await countRows("pending_dictations")).toBe(0);
    // Исходное аудио и путь к файлу клиенту не возвращаются.
    expect(JSON.stringify(body)).not.toContain(AUDIO_MARKER);
    // Каталог временных загрузок пуст сразу после ответа, без поллинга.
    expect(await readdir(harness.uploadDir)).toEqual([]);

    const rows = await audioRows(author.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.telegram_file_id).toBeNull();
    expect(rows[0]?.mime_type).toBe("audio/webm");
    expect(Number(rows[0]?.duration_sec)).toBe(MAX_VOICE_DURATION_SEC);
    expect(Number(rows[0]?.size_bytes)).toBe(audio.byteLength);
    const expiresAt = new Date(rows[0]?.expires_at ?? 0).getTime();
    const createdAt = new Date(rows[0]?.created_at ?? 0).getTime();
    expect(expiresAt - createdAt).toBe(24 * 60 * 60 * 1000);

    const textRows = await dictationTextRows();
    expect(textRows).toHaveLength(1);
    expect(textRows[0]).toMatchObject({
      owner_id: author.id,
      target_book_id: chapter.bookId,
      target_chapter_id: chapter.id,
      raw_text: "сырая расшифровка",
      formatted_text: null,
      state: "unconfirmed",
      format_status: "idle",
    });

    const runRows = await runs(author.id);
    expect(runRows).toHaveLength(1);
    expect(runRows[0]?.status).toBe("recognized");
    // download_ms TMA — время приёма загрузки, а не null (скачивания не было).
    expect(runRows[0]?.download_ms).not.toBeNull();
    // ASR-метрики заполнены, LLM-шаг не выполнялся.
    expect(runRows[0]?.asr_ms).not.toBeNull();
    expect(runRows[0]?.llm_ms).toBeNull();
    expect(runRows[0]?.total_ms).not.toBeNull();
    // Успешный ответ сохранён для повтора с тем же Idempotency-Key.
    expect(await countRows("api_requests")).toBe(1);
  });

  it("handleAudio возвращает recognized без LLM, а download_ms равен uploadMs", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const result = await harness.dictation.service.handleAudio(author, {
      data: audio,
      mimeType: "audio/ogg",
      durationSec: 42,
      uploadMs: 1_234,
    });

    expect(result.kind).toBe("recognized");
    if (result.kind !== "recognized") {
      throw new Error("ожидался recognized");
    }
    expect(result.text.rawText).toBe("сырая расшифровка");
    expect(result.text.targetChapterId).toBe(chapter.id);
    expect(result.target).toMatchObject({
      bookId: chapter.bookId,
      chapterId: chapter.id,
    });
    expect(harness.asr.calls).toHaveLength(1);
    expect(Buffer.from(harness.asr.calls[0]?.data ?? new Uint8Array()).toString()).toBe(
      AUDIO_MARKER,
    );
    expect(harness.asr.calls[0]?.mimeType).toBe("audio/ogg");
    // Голос TMA не вызывает LLM и не меняет главу с фрагментами.
    expect(harness.llm.formatted).toEqual([]);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);

    const runRows = await runs(author.id);
    expect(runRows).toHaveLength(1);
    expect(Number(runRows[0]?.download_ms)).toBe(1_234);
    expect(runRows[0]?.status).toBe("recognized");
    expect(runRows[0]?.asr_ms).not.toBeNull();
    expect(runRows[0]?.llm_ms).toBeNull();
  });

  it("пустой результат ASR даёт 422 empty_result и не создаёт запись", async () => {
    const asr = createFakeAsr(async () => ({ text: "  \n  ", model: "fake-asr" }));
    const harness = await createHarness({ asr });
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postAudio(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
    );

    expect(response.status).toBe(422);
    expect(errorCodeOf(await jsonOf(response))).toBe("empty_result");
    expect(await dictationTextRows()).toHaveLength(0);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    expect(await countRows("pending_dictations")).toBe(0);
    expect(harness.llm.formatted).toEqual([]);
    const runRows = await runs(author.id);
    expect(runRows).toHaveLength(1);
    expect(runRows[0]?.status).toBe("empty-result");
    expect(runRows[0]?.asr_ms).not.toBeNull();
    expect(runRows[0]?.llm_ms).toBeNull();
    // Ключ освобождён: пустой результат не сохранён как ответ.
    expect(await countRows("api_requests")).toBe(0);
  });

  it("голос без активной главы сохраняет цель пустой и не пишет pending", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedWithoutActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postAudio(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
    );

    expect(response.status).toBe(200);
    const body = dictationAudioResponseSchema.parse(await response.json());
    expect(body.text.target).toBeNull();
    const textRows = await dictationTextRows();
    expect(textRows).toHaveLength(1);
    expect(textRows[0]).toMatchObject({
      owner_id: author.id,
      target_book_id: null,
      target_chapter_id: null,
      raw_text: "сырая расшифровка",
      state: "unconfirmed",
    });
    expect(await countRows("pending_dictations")).toBe(0);
    expect(await chapterText(chapter.id)).toBe("");
    expect(await fragments()).toHaveLength(0);
  });

  it("601 с, 0 с и отсутствие заголовка длительности дают 400 без файла и записи", async () => {
    const harness = await createHarness();
    const { author } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const tooLong = await postAudio(server, audio, {
      durationSec: MAX_VOICE_DURATION_SEC + 1,
    });
    expect(tooLong.status).toBe(400);
    expect(errorCodeOf(await jsonOf(tooLong))).toBe("validation_error");

    const zero = await postAudio(server, audio, { durationSec: 0 });
    expect(zero.status).toBe(400);

    const missing = await postAudio(server, audio, { withDuration: false });
    expect(missing.status).toBe(400);
    expect(errorCodeOf(await jsonOf(missing))).toBe("validation_error");

    // Ни файла в AUDIO_DIR, ни записи, ни временного .part.
    expect(harness.storage.files.size).toBe(0);
    expect(await audioRows(author.id)).toHaveLength(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("dictation_runs")).toBe(0);
  });

  it("неподдерживаемый MIME и пустое тело дают 400 без файла и записи", async () => {
    const harness = await createHarness();
    const { author } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const wrongMime = await postAudio(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
      { mimeType: "audio/mpeg" },
    );
    expect(wrongMime.status).toBe(400);
    expect(errorCodeOf(await jsonOf(wrongMime))).toBe("validation_error");

    const empty = await postAudio(server, new Uint8Array(0), {
      mimeType: "audio/ogg",
    });
    expect(empty.status).toBe(400);
    expect(errorCodeOf(await jsonOf(empty))).toBe("validation_error");

    expect(harness.storage.files.size).toBe(0);
    expect(await audioRows(author.id)).toHaveLength(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
  });

  it("413: размер больше лимита байт, каталог временных загрузок пуст", async () => {
    const harness = await createHarness();
    const server = await startServer(harness, {
      config: testConfig({ TMA_AUDIO_MAX_BYTES: "1024" }),
    });

    const response = await postAudio(server, new Uint8Array(1_025).fill(1));

    expect(response.status).toBe(413);
    expect(errorCodeOf(await jsonOf(response))).toBe("payload_too_large");
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("audio_files")).toBe(0);

    // Второй предел — 20 МБ самого аудиослоя: тело проходит лимит HTTP
    // (`TMA_AUDIO_MAX_BYTES` поднят), но IntakeService отклоняет его как
    // слишком большое — тоже 413 и без файла/записи.
    const wideServer = await startServer(harness, {
      config: testConfig({ TMA_AUDIO_MAX_BYTES: "21000000" }),
    });
    const tooBigForIntake = await postAudio(
      wideServer,
      new Uint8Array(BOT_API_MAX_DOWNLOAD_BYTES + 1),
    );
    expect(tooBigForIntake.status).toBe(413);
    expect(errorCodeOf(await jsonOf(tooBigForIntake))).toBe("payload_too_large");
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("audio_files")).toBe(0);
  });

  it("408: таймаут загрузки оставляет каталог временных загрузок пустым", async () => {
    const harness = await createHarness();
    const server = await startServer(harness, { audioBodyTimeoutMs: 50 });

    const request = httpRequest(`${server.baseUrl}/api/dictation/audio`, {
      method: "POST",
      headers: { ...audioHeaders(), "content-length": "100" },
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

    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("audio_files")).toBe(0);
  });

  it("обрыв клиента удаляет .part до завершения обработчика", async () => {
    const harness = await createHarness();
    let handled: () => void = () => undefined;
    const handlerFinished = new Promise<void>((resolve) => {
      handled = resolve;
    });
    const routes: ApiRoute[] = createDictationRoutes({
      dictation: harness.dictation.service,
    }).map((route) => ({
      ...route,
      handler: async (context) => {
        try {
          return await route.handler(context);
        } finally {
          handled();
        }
      },
    }));
    const server = await startServer(harness, { routes });

    const request = httpRequest(`${server.baseUrl}/api/dictation/audio`, {
      method: "POST",
      headers: { ...audioHeaders(), "content-length": "100" },
    });
    request.on("error", () => undefined);
    request.write("partial");
    // Даём серверу открыть .part и начать приём: обрыв должен застать файл.
    await new Promise((resolve) => setTimeout(resolve, 20));
    request.destroy();

    // Барьер — завершение обработчика: уборка идёт до reject, без поллинга.
    await handlerFinished;
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("audio_files")).toBe(0);
  });

  it("текстовая диктовка нормализует текст и дописывает его в активную главу", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postText(server, `  ${TEXT_MARKER}.  `);
    expect(response.status).toBe(200);
    const body = dictationResponseSchema.parse(await response.json());
    expect(body.status).toBe("ok");
    expect(body.addedWords).toBe(3);
    expect(body.chapter?.id).toBe(chapter.id);
    expect(body.chapter?.text).toBe(`Первый абзац.\n\n${TEXT_MARKER}.`);
    expect(body.formatted).toBe(true);
    expect(body.notice).toBeNull();
    // LLM получил текст автора (нормализация в сценарии), а не голос; схема
    // контракта уже обрезала крайние пробелы.
    expect(harness.llm.formatted).toEqual([`${TEXT_MARKER}.`]);

    const again = await postText(server, "Ещё одна мысль.");
    expect(again.status).toBe(200);
    const second = dictationResponseSchema.parse(await again.json());
    expect(second.chapter?.text).toBe(
      `Первый абзац.\n\n${TEXT_MARKER}.\n\nЕщё одна мысль.`,
    );
    expect(await fragments()).toHaveLength(2);
  });

  it("одна диктовка на автора: параллельный запрос получает 409 busy", async () => {
    let started: () => void = () => undefined;
    const asrStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release: () => void = () => undefined;
    const asrGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asr = createFakeAsr(async (): Promise<Transcript> => {
      started();
      await asrGate;
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const harness = await createHarness({ asr });
    const { author } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const firstPromise = postAudio(server, audio, { key: randomUUID() });
    await asrStarted;
    const second = await postAudio(server, audio, { key: randomUUID() });
    expect(second.status).toBe(409);
    expect(errorCodeOf(await jsonOf(second))).toBe("busy");

    release();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect(await fragments()).toHaveLength(0);
    expect(await audioRows(author.id)).toHaveLength(1);
    expect(await dictationTextRows()).toHaveLength(1);

    // Не подтверждённый текст не держит блокировку: новая диктовка проходит
    // и сохраняет второй текст, не меняя главу.
    const next = await postAudio(server, audio, { key: randomUUID() });
    expect(next.status).toBe(200);
    expect(await dictationTextRows()).toHaveLength(2);
    expect(await fragments()).toHaveLength(0);
  });

  it("бот и TMA делят блокировку «одна диктовка на автора» в процессе", async () => {
    let release: () => void = () => undefined;
    const asrGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const asrStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gatedAsr = createFakeAsr(async (): Promise<Transcript> => {
      started();
      await asrGate;
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const harness = await createHarness();
    const { author } = await seedActiveChapter(ALICE);
    // Два экземпляра сервиса — как у бота и у HTTP API в composition root:
    // общий набор «в полёте» передаётся снаружи.
    const sharedInFlight = new Set<string>();
    const audio = createAudioService({
      audioFiles: app.repositories.audioFiles,
      now: fakeNow,
    });
    const makeService = (asr: AsrPort) =>
      createDictationService({
        intake: harness.dictation.intake,
        audio,
        asr,
        llm: harness.llm,
        chapters: app.chapters,
        dictationTexts: harness.dictation.dictationTexts,
        fragments: app.repositories.fragments,
        runs: app.repositories.dictationRuns,
        pending: app.repositories.pendingDictations,
        pendingTtlMinutes: 60,
        inFlight: sharedInFlight,
        logger: harness.logs,
        now: fakeNow,
        clockMs: fakeClock,
      });
    const tma = makeService(gatedAsr);
    const bot = makeService(createFakeAsr());

    const audioUpload = tma.handleAudio(author, {
      data: new TextEncoder().encode(AUDIO_MARKER),
      mimeType: "audio/webm",
      durationSec: 60,
      uploadMs: 10,
    });
    await asrStarted;
    // Пока TMA-диктовка в ASR, диктовка из бота получает «занято», а не пишет
    // вторым фрагментом.
    await expect(bot.handleText(author, "Текст из бота.")).resolves.toEqual({
      kind: "busy",
    });

    release();
    await expect(audioUpload).resolves.toMatchObject({ kind: "recognized" });
    expect(await fragments()).toHaveLength(0);
    expect(await dictationTextRows()).toHaveLength(1);
  });

  it("повтор с тем же Idempotency-Key не дублирует текст и не создаёт второе аудио", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);
    const key = randomUUID();

    const first = await postAudio(server, audio, { key });
    expect(first.status).toBe(200);
    const firstBody = dictationAudioResponseSchema.parse(await first.json());

    const second = await postAudio(server, audio, { key });
    expect(second.status).toBe(200);
    const secondBody = dictationAudioResponseSchema.parse(await second.json());

    expect(secondBody).toEqual(firstBody);
    expect(secondBody.text.rawText).toBe("сырая расшифровка");
    // Повтор сохранённого ответа не создаёт вторую запись текста и аудио.
    expect(await dictationTextRows()).toHaveLength(1);
    expect(harness.llm.formatted).toEqual([]);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    expect(await audioRows(author.id)).toHaveLength(1);
    expect(await readdir(harness.uploadDir)).toEqual([]);
  });

  it("ошибка ASR даёт 502, не создаёт запись и не теряет ранее сохранённый текст", async () => {
    let calls = 0;
    const asr = createFakeAsr(async () => {
      calls += 1;
      if (calls === 2) {
        throw new TranscriptionError("providers-unavailable");
      }
      return {
        text: calls === 1 ? "первый распознанный текст" : "второй распознанный текст",
        model: "fake-asr",
      };
    });
    const harness = await createHarness({ asr });
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const saved = await postAudio(server, audio, { key: randomUUID() });
    expect(saved.status).toBe(200);
    const failedKey = randomUUID();
    const failed = await postAudio(server, audio, { key: failedKey });
    expect(failed.status).toBe(502);
    expect(errorCodeOf(await jsonOf(failed))).toBe("asr_failed");
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    // Резервирование ключа освобождено: повтор не получает busy.
    expect(await countRows("api_requests")).toBe(1);
    expect((await runs(author.id)).map((row) => row.status)).toEqual([
      "recognized",
      "asr-error",
    ]);
    // Ранее сохранённый текст остался на месте, пустая запись не появилась.
    expect((await dictationTextRows()).map((row) => row.raw_text)).toEqual([
      "первый распознанный текст",
    ]);

    const retried = await postAudio(server, audio, { key: failedKey });
    expect(retried.status).toBe(200);
    const body = dictationAudioResponseSchema.parse(await retried.json());
    expect(body.text.rawText).toBe("второй распознанный текст");
    expect((await dictationTextRows()).map((row) => row.raw_text)).toEqual([
      "первый распознанный текст",
      "второй распознанный текст",
    ]);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
  });

  it("ошибка LLM даёт 502, не меняет главу и позволяет повторить с тем же ключом", async () => {
    let calls = 0;
    const llm = createFakeLlm(async (rawText) => {
      calls += 1;
      if (calls === 1) {
        throw new PlanningError("provider-unavailable");
      }
      return rawText.trim();
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const failed = await postText(server, "Новая мысль.", { key });
    expect(failed.status).toBe(502);
    expect(errorCodeOf(await jsonOf(failed))).toBe("llm_failed");
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    expect(await countRows("api_requests")).toBe(0);

    const retried = await postText(server, "Новая мысль.", { key });
    expect(retried.status).toBe(200);
    const body = dictationResponseSchema.parse(await retried.json());
    expect(body.chapter?.text).toBe("Первый абзац.\n\nНовая мысль.");
  });

  it("квота LLM: текст сохраняется без форматирования, 200 с предупреждением и повтор не дублирует", async () => {
    const llm = createFakeLlm(async () => {
      throw new PlanningError("quota-exhausted");
    });
    const harness = await createHarness({ llm });
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const response = await postText(server, "Новая мысль.", { key });
    expect(response.status).toBe(200);
    const body = dictationResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      status: "ok",
      addedWords: 2,
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
      pending: null,
    });
    expect(body.chapter?.text).toBe("Первый абзац.\n\nНовая мысль.");
    expect(body.chapter?.wordCount).toBe(4);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nНовая мысль.");
    expect(await fragments()).toEqual([{ source: "text", text: "Новая мысль." }]);
    expect(await runs(author.id)).toHaveLength(1);
    expect((await runs(author.id))[0]?.status).toBe("unformatted");
    expect(await countRows("api_requests")).toBe(1);

    // Повтор с тем же ключом возвращает сохранённый ответ и не добавляет текст.
    const again = await postText(server, "Новая мысль.", { key });
    expect(again.status).toBe(200);
    const repeated = dictationResponseSchema.parse(await again.json());
    expect(repeated).toEqual(body);
    expect(await fragments()).toHaveLength(1);
    expect(await runs(author.id)).toHaveLength(1);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.\n\nНовая мысль.");
  });

  it("квота LLM не влияет на голос TMA: LLM не вызывается, авто-записи в главу нет", async () => {
    const llm = createFakeLlm(async () => {
      throw new PlanningError("quota-exhausted");
    });
    const harness = await createHarness({ llm });
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const response = await postAudio(server, audio);
    expect(response.status).toBe(200);
    const body = dictationAudioResponseSchema.parse(await response.json());
    expect(body.status).toBe("recognized");
    expect(body.text.rawText).toBe("сырая расшифровка");
    expect(body.text.state).toBe("unconfirmed");
    expect(body.text.formatStatus).toBe("idle");
    // Прежней авто-записи сырого текста при квоте LLM больше нет: LLM вообще
    // не вызывался, глава и фрагменты не менялись.
    expect(llm.formatted).toEqual([]);
    expect(await chapterText(chapter.id)).toBe("Первый абзац.");
    expect(await fragments()).toHaveLength(0);
    expect(await dictationTextRows()).toHaveLength(1);
    const runRows = await runs(author.id);
    expect(runRows).toHaveLength(1);
    expect(runRows[0]?.status).toBe("recognized");
    expect(runRows[0]?.llm_ms).toBeNull();
    expect(await audioRows(author.id)).toHaveLength(1);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("api_requests")).toBe(1);
  });

  it("квота LLM без активной главы: pending с TTL, 200, formatted:false и предупреждением", async () => {
    const llm = createFakeLlm(async () => {
      throw new PlanningError("quota-exhausted");
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedWithoutActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postText(server, "Отложенная мысль.");
    expect(response.status).toBe(200);
    const body = dictationResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      status: "pending",
      addedWords: 0,
      chapter: null,
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
    });
    expect(body.pending?.words).toBe(2);
    expect(body.pending?.expiresAt).toBe(
      new Date(NOW_MS + 60 * 60_000).toISOString(),
    );
    expect(await chapterText(chapter.id)).toBe("");
    expect(await countRows("pending_dictations")).toBe(1);

    const state = pendingDictationStateSchema.parse(
      await (await getPending(server)).json(),
    );
    expect(state).toEqual({
      kind: "active",
      expiresAt: body.pending?.expiresAt ?? "",
    });

    const appliedResponse = await applyPending(server, chapter.id);
    expect(appliedResponse.status).toBe(200);
    const applied = pendingApplyResponseSchema.parse(
      await appliedResponse.json(),
    );
    expect(applied.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe("Отложенная мысль.");
  });

  it("без активной главы текст уходит в pending и применяется ровно один раз", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    const { chapter } = await seedWithoutActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postText(server, "Отложенная мысль.");
    expect(response.status).toBe(200);
    const body = dictationResponseSchema.parse(await response.json());
    expect(body.status).toBe("pending");
    expect(body.chapter).toBeNull();
    expect(body.addedWords).toBe(0);
    expect(body.pending?.words).toBe(2);
    expect(body.pending?.expiresAt).toBeDefined();
    expect(await chapterText(chapter.id)).toBe("");

    const stateResponse = await getPending(server);
    expect(stateResponse.status).toBe(200);
    const state = pendingDictationStateSchema.parse(await stateResponse.json());
    expect(state).toEqual({ kind: "active", expiresAt: body.pending?.expiresAt ?? "" });

    const appliedResponse = await applyPending(server, chapter.id);
    expect(appliedResponse.status).toBe(200);
    const applied = pendingApplyResponseSchema.parse(await appliedResponse.json());
    expect(applied.kind).toBe("applied");
    expect(applied.addedWords).toBe(2);
    expect(applied.chapter?.text).toBe("Отложенная мысль.");
    expect(await chapterText(chapter.id)).toBe("Отложенная мысль.");

    // Второе применение ничего не добавляет: текст уже в главе.
    const againResponse = await applyPending(server, chapter.id);
    const again = pendingApplyResponseSchema.parse(await againResponse.json());
    expect(again.kind).toBe("none");
    expect(await chapterText(chapter.id)).toBe("Отложенная мысль.");
    expect(await fragments()).toHaveLength(1);
    expect(await countRows("pending_dictations")).toBe(1);
  });

  it("просроченный отложенный текст не применяется и больше не ждёт выбора", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    const { chapter } = await seedWithoutActiveChapter(ALICE);
    const server = await startServer(harness);

    const saved = dictationResponseSchema.parse(
      await (await postText(server, "Отложенная мысль.")).json(),
    );
    expect(saved.status).toBe("pending");

    // TTL отложенного текста — 60 минут: после него текст не применяется.
    nowMs += 61 * 60_000;

    const appliedResponse = await applyPending(server, chapter.id);
    const applied = pendingApplyResponseSchema.parse(await appliedResponse.json());
    expect(applied.kind).toBe("expired");
    expect(applied.chapter).toBeNull();
    expect(applied.expiresAt).toBe(saved.pending?.expiresAt);
    expect(await chapterText(chapter.id)).toBe("");
    expect(await fragments()).toHaveLength(0);

    // Просроченная запись закрыта: повторный `GET` уже не сообщает об истечении.
    const state = pendingDictationStateSchema.parse(
      await (await getPending(server)).json(),
    );
    expect(state.kind).toBe("none");
  });

  it("применение pending при исчерпании CAS отвечает 409 chapter_busy и не теряет текст", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    const { chapter } = await seedWithoutActiveChapter(ALICE);
    const plainServer = await startServer(harness);

    // Текст отложен обычным путём: активной главы нет.
    const saved = dictationResponseSchema.parse(
      await (await postText(plainServer, "Отложенная мысль.")).json(),
    );
    expect(saved.status).toBe("pending");

    // Применение идёт на сервисе, где дописывание исчерпало CAS-повтор: глава
    // меняется непрерывно, поэтому текст не записывается устаревшим значением.
    const busyChapters: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw new ChapterBusyError();
      },
    };
    const logs = createCapturingLogger();
    const asr = createFakeAsr();
    const llm = createFakeLlm();
    const storage = createMemoryAudioStorage();
    const busyDictation = createTestDictation({
      app: { ...app, chapters: busyChapters },
      messaging: createFakeMessagingPort(),
      logger: logs,
      storage,
      asr,
      llm,
      now: fakeNow,
      clockMs: fakeClock,
    });
    const server = await startServer({
      app,
      logs,
      asr,
      llm,
      dictation: busyDictation,
      storage,
      uploadDir,
    });

    const response = await applyPending(server, chapter.id);
    // Конфликт состояния, а не 500: у автора есть понятный текст и повтор.
    expect(response.status).toBe(409);
    expect(errorCodeOf(await jsonOf(response))).toBe("chapter_busy");
    expect(await chapterText(chapter.id)).toBe("");

    // pending не помечен применённым: текст остаётся доступен после повтора.
    const state = pendingDictationStateSchema.parse(
      await (await getPending(server)).json(),
    );
    expect(state.kind).toBe("active");
  });

  it("два автора: диктовка и pending одного не трогают главу другого", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    const alice = await seedWithoutActiveChapter(ALICE);
    const bob = await seedActiveChapter(BOB, "");
    const server = await startServer(harness);

    const bobText = await postText(server, "Текст Боба.", { telegramId: BOB });
    expect(bobText.status).toBe(200);
    expect(await chapterText(bob.chapter.id)).toBe("Текст Боба.");
    expect(await chapterText(alice.chapter.id)).toBe("");

    // pending есть только у Алисы; чужая глава неотличима от несуществующей.
    const alicePending = await postText(server, "Текст Алисы.", {
      telegramId: ALICE,
    });
    expect(
      dictationResponseSchema.parse(await alicePending.json()).status,
    ).toBe("pending");

    const foreign = await applyPending(server, bob.chapter.id, ALICE);
    expect(foreign.status).toBe(404);
    expect(errorCodeOf(await jsonOf(foreign))).toBe("not_found");
    expect(await chapterText(bob.chapter.id)).toBe("Текст Боба.");
    expect(await chapterText(alice.chapter.id)).toBe("");

    // После отказа текст Алисы не потерян: применяется к её главе.
    const own = await applyPending(server, alice.chapter.id, ALICE);
    const ownBody = pendingApplyResponseSchema.parse(await own.json());
    expect(ownBody.kind).toBe("applied");
    expect(await chapterText(alice.chapter.id)).toBe("Текст Алисы.");
  });

  it("логи TMA-диктовки не содержат аудио, текста, пути, initData и ключа", async () => {
    const harness = await createHarness({ llm: createFakeLlm() });
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const audioResponse = await postAudio(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
      { durationSec: 42, mimeType: "audio/ogg", key },
    );
    expect(audioResponse.status).toBe(200);
    const textResponse = await postText(server, `${TEXT_MARKER}.`);
    expect(textResponse.status).toBe(200);

    const dump = JSON.stringify([harness.logs.entries, server.logs]);
    expect(dump).not.toContain(AUDIO_MARKER);
    expect(dump).not.toContain(TEXT_MARKER);
    expect(dump).not.toContain(harness.uploadDir);
    expect(dump).not.toContain(initDataFor(ALICE));
    expect(dump).not.toContain(key);
    // Метаданные для диагностики остались: длительность, MIME, время приёма.
    expect(dump).toContain('"durationSec":42');
    expect(dump).toContain('"mimeType":"audio/ogg"');
    expect(dump).toContain('"uploadMs"');
    expect(dump).toContain('"status":"recognized"');
    // Расшифровка ASR тоже не попадает в логи, как и текст рукописи.
    expect(dump).not.toContain("сырая расшифровка");
    // Access-лог по-прежнему только метод, шаблон, статус и время.
    expect(dump).toContain("/api/dictation/audio");
  });
});
