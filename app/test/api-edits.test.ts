/**
 * HTTP API предпросмотра правки TMA (T-011, specs/003-tma/plan.md §4):
 * `POST /api/edits/text|audio` и `GET /api/edits/:editId`.
 *
 * Тесты идут на реальном сервере в loopback, `pg-mem`, фейковых ASR/LLM/часах и
 * `initData`: сеть наружу, реальные токены, Telegram и `.env` не нужны.
 *
 * Проверяются: предпросмотр для всех четырёх операций плана, неизменный
 * `chapters.text` до подтверждения, ответ без полной рукописи, `GET` после
 * перезагрузки (новый сервис), чужая правка `404`, `409 no_active_chapter`,
 * `400` на пустую инструкцию, `502 asr_failed`/`planning_failed` без создания
 * правки с повтором по тому же ключу, идемпотентность и параллельный дубль, два
 * автора и отсутствие инструкции/текста в логах.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EDIT_PARAGRAPH_INDEX_HEADER,
  EDIT_PARAGRAPH_INDEX_MESSAGE,
  EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
  EDIT_SCOPE_VIOLATION_MESSAGE,
  editPreviewResponseSchema,
} from "../src/api/contracts.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
} from "../src/adapters/llm-prompts.js";
import { PlanningError, TranscriptionError } from "../src/domain/errors.js";
import { splitParagraphs } from "../src/domain/edit-plan.js";
import type { Author, Chapter, EditOperation, EditPlan } from "../src/domain/types.js";
import type { AsrPort, Transcript } from "../src/ports/asr.js";
import type { LlmPort, PlanEditInput } from "../src/ports/llm.js";
import { createEditRoutes } from "../src/http/api/handlers/edits.js";
import type { ApiRoute } from "../src/http/api/router.js";
import {
  createFakeAsr,
  createFakeLlm,
  type FakeAsr,
  type FakeLlm,
} from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import {
  TEST_BOT_TOKEN,
  TEST_PUBLIC_URL,
  buildSignedInitData,
} from "./helpers/init-data.js";
import {
  startTestServer,
  testConfig,
  type TestServer,
} from "./helpers/http.js";
import { createCapturingLogger } from "./helpers/messaging.js";
import {
  createMemoryAudioStorage,
  type MemoryAudioStorage,
} from "./helpers/audio.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_830_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 840_001;
const BOB = 840_002;

const CHAPTER_TEXT = "Первый абзац.\n\nВторой абзац длинный.\n\nТретий абзац.";

const INSTRUCTIONS = {
  shorten: "сократи второй",
  move: "переставь третий",
  delete: "удали последний",
  replace: "замени слово",
} as const;

const AUDIO_MARKER = "SECRET-EDIT-AUDIO-BYTES";

interface EditRow {
  id: string;
  chapter_id: string;
  author_id: string;
  instruction: string;
  status: string;
  before_text: string;
  after_text: string | null;
  base_hash: string;
  plan: { summary: string; operations: EditOperation[] };
}

interface Harness {
  app: TestApp;
  logs: ReturnType<typeof createCapturingLogger>;
  asr: FakeAsr;
  llm: FakeLlm;
  edits: ReturnType<typeof createTestEditService>["service"];
  storage: MemoryAudioStorage;
  uploadDir: string;
}

/** План правки так, как его возвращает порт LLM: хеш и предпросмотр считает сервис. */
function planEdit(summary: string, operations: EditOperation[]): EditPlan {
  return { summary, operations, previewText: "", baseHash: "" };
}

/** Планы для четырёх операций: тест проверяет их по инструкции. */
const PLANS: Record<string, EditPlan> = {
  [INSTRUCTIONS.shorten]: planEdit("Сокращает второй абзац.", [
    { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
  ]),
  [INSTRUCTIONS.move]: planEdit("Переставляет третий абзац в начало.", [
    { type: "move_block", from: 2, to: 0 },
  ]),
  [INSTRUCTIONS.delete]: planEdit("Удаляет последний абзац.", [
    { type: "delete_last" },
  ]),
  [INSTRUCTIONS.replace]: planEdit("Заменяет слово «Второй».", [
    { type: "replace_text", find: "Второй абзац", replace: "Средний абзац" },
  ]),
};

function planForInstruction(input: PlanEditInput): Promise<EditPlan> {
  const found = PLANS[input.instruction.trim().toLowerCase()];
  if (found === undefined) {
    throw new PlanningError("invalid-schema");
  }
  return Promise.resolve(found);
}

function initDataFor(telegramId = ALICE): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: telegramId,
    firstName: "София",
    username: "sofia",
  });
}

interface TextRequestOptions {
  telegramId?: number;
  key?: string;
  paragraphIndex?: unknown;
}

function postTextInstruction(
  server: TestServer,
  instruction: string,
  options: TextRequestOptions = {},
): Promise<Response> {
  const payload: Record<string, unknown> = { instruction };
  if ("paragraphIndex" in options) {
    payload["paragraphIndex"] = options.paragraphIndex;
  }
  return fetch(`${server.baseUrl}/api/edits/text`, {
    method: "POST",
    headers: {
      "x-telegram-init-data": initDataFor(options.telegramId ?? ALICE),
      origin: TEST_PUBLIC_URL,
      "content-type": "application/json",
      "idempotency-key": options.key ?? randomUUID(),
    },
    body: JSON.stringify(payload),
  });
}

interface AudioRequestOptions {
  telegramId?: number;
  mimeType?: string;
  durationSec?: number;
  key?: string;
  paragraphIndex?: string | number;
}

function postAudioInstruction(
  server: TestServer,
  body: Uint8Array,
  options: AudioRequestOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "x-telegram-init-data": initDataFor(options.telegramId ?? ALICE),
    origin: TEST_PUBLIC_URL,
    "content-type": options.mimeType ?? "audio/webm",
    "x-audio-duration-sec": String(options.durationSec ?? 42),
    "idempotency-key": options.key ?? randomUUID(),
  };
  if (options.paragraphIndex !== undefined) {
    headers[EDIT_PARAGRAPH_INDEX_HEADER] = String(options.paragraphIndex);
  }
  return fetch(`${server.baseUrl}/api/edits/audio`, {
    method: "POST",
    headers,
    body,
  });
}

function getEditPreview(
  server: TestServer,
  editId: string,
  telegramId = ALICE,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/edits/${editId}`, {
    headers: { "x-telegram-init-data": initDataFor(telegramId) },
  });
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

describe("HTTP API предпросмотра правки (T-011)", () => {
  let app: TestApp;
  let uploadDir: string;
  let servers: TestServer[];

  async function createHarness(
    options: { asr?: AsrPort; llm?: LlmPort } = {},
  ): Promise<Harness> {
    const logs = createCapturingLogger();
    const asr = (options.asr ?? createFakeAsr()) as FakeAsr;
    const llm = (options.llm ?? createFakeLlm(undefined, planForInstruction)) as FakeLlm;
    const storage = createMemoryAudioStorage();
    const edits = createTestEditService({
      app,
      logger: logs,
      storage,
      asr,
      llm,
      now: () => new Date(NOW_MS),
    }).service;
    return { app, logs, asr, llm, edits, storage, uploadDir };
  }

  async function startServer(
    harness: Harness,
    options: {
      edits?: Harness["edits"];
      config?: ReturnType<typeof testConfig>;
      routes?: readonly ApiRoute[];
    } = {},
  ): Promise<TestServer> {
    const server = await startTestServer({
      app: harness.app,
      edits: options.edits ?? harness.edits,
      uploadTmpDir: harness.uploadDir,
      now: () => NOW_MS,
      ...(options.config === undefined ? {} : { config: options.config }),
      ...(options.routes === undefined ? {} : { routes: options.routes }),
    });
    servers.push(server);
    return server;
  }

  /** Автор с активной главой из трёх абзацев. */
  async function seedActiveChapter(
    telegramId: number,
    text = CHAPTER_TEXT,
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
    for (const paragraph of splitParagraphs(text)) {
      await app.chapters.appendToChapter(author.id, added.chapter.id, paragraph);
    }
    return { author, chapter: added.chapter };
  }

  async function editRows(chapterId: string): Promise<EditRow[]> {
    const result = await app.database.pool.query<EditRow>(
      `select id, chapter_id, author_id, instruction, status, before_text, after_text,
              base_hash, plan
         from edits where chapter_id = $1 order by created_at asc`,
      [chapterId],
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
    app = await createTestApp();
    uploadDir = await mkdtemp(join(tmpdir(), "sofia-edit-upload-"));
    servers = [];
  });

  afterEach(async () => {
    for (const server of servers) {
      await server.close();
    }
    await app.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  it("текстовая инструкция: 201, summary и фрагмент, глава не меняется", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postTextInstruction(server, INSTRUCTIONS.shorten);

    expect(response.status).toBe(201);
    const body = editPreviewResponseSchema.parse(await response.json());
    expect(body.chapterTitle).toBe("Глава первая");
    expect(body.summary).toBe("Сокращает второй абзац.");
    expect(body.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    // В ответе только предпросмотр: ни полной рукописи, ни инструкции, ни плана.
    expect(Object.keys(body).sort()).toEqual([
      "chapterTitle",
      "editId",
      "fragment",
      "summary",
    ]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("Первый абзац.");
    expect(raw).not.toContain("Третий абзац.");
    expect(raw).not.toContain(INSTRUCTIONS.shorten);

    // `chapters.text` до подтверждения не меняется, правка сохранена как `proposed`.
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    const rows = await editRows(chapter.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.author_id).toBe(author.id);
    expect(rows[0]?.status).toBe("proposed");
    expect(rows[0]?.instruction).toBe(INSTRUCTIONS.shorten);
    expect(rows[0]?.before_text).toBe(CHAPTER_TEXT);
    expect(rows[0]?.after_text).toBeNull();
    expect(rows[0]?.base_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.plan.operations).toEqual([
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
    ]);
  });

  it("фрагмент для всех четырёх типов операций", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const cases: {
      instruction: string;
      fragment: { paragraphIndex: number; before: string; after: string };
    }[] = [
      {
        instruction: INSTRUCTIONS.shorten,
        fragment: {
          paragraphIndex: 1,
          before: "Второй абзац длинный.",
          after: "Второй.",
        },
      },
      {
        instruction: INSTRUCTIONS.move,
        fragment: {
          paragraphIndex: 0,
          before: "Первый абзац.",
          after: "Третий абзац.",
        },
      },
      {
        instruction: INSTRUCTIONS.delete,
        fragment: { paragraphIndex: 2, before: "Третий абзац.", after: "" },
      },
      {
        instruction: INSTRUCTIONS.replace,
        fragment: {
          paragraphIndex: 1,
          before: "Второй абзац длинный.",
          after: "Средний абзац длинный.",
        },
      },
    ];

    for (const testCase of cases) {
      const response = await postTextInstruction(server, testCase.instruction);
      expect(response.status, testCase.instruction).toBe(201);
      const body = editPreviewResponseSchema.parse(await response.json());
      expect(body.fragment, testCase.instruction).toEqual(testCase.fragment);
    }
  });

  it("голосовая инструкция: ASR → та же правка, аудио в каталоге не остаётся", async () => {
    const asr = createFakeAsr(async () => ({
      text: INSTRUCTIONS.shorten,
      model: "fake-asr",
    }));
    const harness = await createHarness({ asr });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const response = await postAudioInstruction(server, audio, {
      mimeType: "audio/webm;codecs=opus",
      durationSec: 42,
    });

    expect(response.status).toBe(201);
    const body = editPreviewResponseSchema.parse(await response.json());
    expect(body.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    // ASR получил именно загруженное аудио, а инструкцией стала расшифровка.
    expect(Buffer.from(harness.asr.calls[0]?.data ?? new Uint8Array()).toString()).toBe(
      AUDIO_MARKER,
    );
    expect(harness.asr.calls[0]?.mimeType).toBe("audio/webm");
    expect(harness.llm.plans[0]?.instruction).toBe(INSTRUCTIONS.shorten);
    // Каталог временных загрузок пуст сразу после ответа, аудио зарегистрировано.
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("audio_files")).toBe(1);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("GET /api/edits/:editId после перезагрузки отдаёт тот же предпросмотр", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const created = editPreviewResponseSchema.parse(
      await (await postTextInstruction(server, INSTRUCTIONS.replace)).json(),
    );

    // Новый процесс: другой сервис правок и другой HTTP-сервер поверх той же базы.
    const restarted = await createHarness();
    const newServer = await startServer(restarted);
    const response = await getEditPreview(newServer, created.editId);

    expect(response.status).toBe(200);
    const body = editPreviewResponseSchema.parse(await response.json());
    expect(body).toEqual(created);
    // Ничего не кэшировано в памяти: новый сервис даже не вызывал LLM.
    expect(restarted.llm.plans).toHaveLength(0);
    expect(restarted.asr.calls).toHaveLength(0);
  });

  it("чужая, несуществующая и не-UUID правка дают одинаковый 404 not_found", async () => {
    const harness = await createHarness();
    const alice = await seedActiveChapter(ALICE);
    await seedActiveChapter(BOB, "Абзац Боба.");
    const server = await startServer(harness);

    const created = editPreviewResponseSchema.parse(
      await (await postTextInstruction(server, INSTRUCTIONS.shorten)).json(),
    );

    const foreign = await getEditPreview(server, created.editId, BOB);
    const missing = await getEditPreview(server, randomUUID(), BOB);
    const invalid = await getEditPreview(server, "not-a-uuid", BOB);

    const bodies: Record<string, unknown>[] = [];
    for (const response of [foreign, missing, invalid]) {
      expect(response.status).toBe(404);
      const body = await jsonOf(response);
      bodies.push(body);
      expect(errorCodeOf(body)).toBe("not_found");
      expect(JSON.stringify(body)).not.toContain("Глава первая");
      expect(JSON.stringify(body)).not.toContain(created.editId);
    }
    // Ответы одинаковы: по ним нельзя узнать о чужой правке.
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[2]).toEqual(bodies[1]);

    // Своя правка по-прежнему читается.
    const own = await getEditPreview(server, created.editId, ALICE);
    expect(own.status).toBe(200);
    expect(editPreviewResponseSchema.parse(await own.json())).toEqual(created);
    expect(await editRows(alice.chapter.id)).toHaveLength(1);
  });

  it("без активной главы — 409 no_active_chapter и ни правки, ни аудио", async () => {
    const harness = await createHarness();
    const { author, chapter } = await seedActiveChapter(ALICE);
    // Сброс активной книги: активной главы у автора больше нет.
    await app.repositories.books.setActiveBookId(author.id, null);
    const server = await startServer(harness);

    const text = await postTextInstruction(server, INSTRUCTIONS.shorten);
    expect(text.status).toBe(409);
    expect(errorCodeOf(await jsonOf(text))).toBe("no_active_chapter");

    const audio = await postAudioInstruction(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
    );
    expect(audio.status).toBe(409);
    expect(errorCodeOf(await jsonOf(audio))).toBe("no_active_chapter");

    expect(await editRows(chapter.id)).toHaveLength(0);
    expect(await countRows("edits")).toBe(0);
    expect(await countRows("audio_files")).toBe(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(harness.llm.plans).toHaveLength(0);
    expect(harness.asr.calls).toHaveLength(0);
  });

  it("пустая инструкция текстом и пустая расшифровка — 400 без правки", async () => {
    const asr = createFakeAsr(async () => ({ text: "   ", model: "fake-asr" }));
    const harness = await createHarness({ asr });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    for (const instruction of ["", "   ", "\n\t "]) {
      const response = await postTextInstruction(server, instruction);
      expect(response.status, JSON.stringify(instruction)).toBe(400);
      expect(errorCodeOf(await jsonOf(response))).toBe("validation_error");
    }

    // Пустое тело и отсутствие поля — тоже 400 до сервиса.
    const emptyBody = await fetch(`${server.baseUrl}/api/edits/text`, {
      method: "POST",
      headers: {
        "x-telegram-init-data": initDataFor(ALICE),
        origin: TEST_PUBLIC_URL,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({}),
    });
    expect(emptyBody.status).toBe(400);
    expect(errorCodeOf(await jsonOf(emptyBody))).toBe("validation_error");

    // Слишком длинная инструкция отклоняется схемой до сервиса.
    const tooLong = await postTextInstruction(server, "и".repeat(2_001));
    expect(tooLong.status).toBe(400);
    expect(errorCodeOf(await jsonOf(tooLong))).toBe("validation_error");

    const silent = await postAudioInstruction(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
    );
    expect(silent.status).toBe(400);
    expect(errorCodeOf(await jsonOf(silent))).toBe("validation_error");

    expect(await editRows(chapter.id)).toHaveLength(0);
    expect(harness.llm.plans).toHaveLength(0);
    expect(await countRows("edits")).toBe(0);
  });

  it("лимиты и MIME голосовой инструкции — 400/413 без правки и аудио", async () => {
    const harness = await createHarness();
    const server = await startServer(harness);
    const { chapter } = await seedActiveChapter(ALICE);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    const tooLongVoice = await postAudioInstruction(server, audio, { durationSec: 601 });
    expect(tooLongVoice.status).toBe(400);
    expect(errorCodeOf(await jsonOf(tooLongVoice))).toBe("validation_error");

    const wrongMime = await postAudioInstruction(server, audio, { mimeType: "audio/mpeg" });
    expect(wrongMime.status).toBe(400);
    expect(errorCodeOf(await jsonOf(wrongMime))).toBe("validation_error");

    const limited = await startServer(harness, {
      config: testConfig({ TMA_AUDIO_MAX_BYTES: "1024" }),
    });
    const tooLarge = await postAudioInstruction(limited, new Uint8Array(1_025).fill(1));
    expect(tooLarge.status).toBe(413);
    expect(errorCodeOf(await jsonOf(tooLarge))).toBe("payload_too_large");

    expect(await editRows(chapter.id)).toHaveLength(0);
    expect(await countRows("audio_files")).toBe(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(harness.asr.calls).toHaveLength(0);
  });

  it("ошибка ASR — 502 asr_failed, правка не создана, повтор по тому же ключу разрешён", async () => {
    let calls = 0;
    const asr = createFakeAsr(async (): Promise<Transcript> => {
      calls += 1;
      if (calls === 1) {
        throw new TranscriptionError("providers-unavailable");
      }
      return { text: INSTRUCTIONS.shorten, model: "fake-asr" };
    });
    const harness = await createHarness({ asr });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);
    const key = randomUUID();

    const failed = await postAudioInstruction(server, audio, { key });
    expect(failed.status).toBe(502);
    expect(errorCodeOf(await jsonOf(failed))).toBe("asr_failed");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect(await countRows("edits")).toBe(0);
    // Резервирование ключа освобождено: повтор не получает busy.
    expect(await countRows("api_requests")).toBe(0);

    const retried = await postAudioInstruction(server, audio, { key });
    expect(retried.status).toBe(201);
    expect(await countRows("edits")).toBe(1);
    expect((await editRows(chapter.id))[0]?.status).toBe("proposed");
  });

  it("ошибка LLM — 502 planning_failed, правка не создана, глава не меняется", async () => {
    let calls = 0;
    const llm = createFakeLlm(undefined, async (input) => {
      calls += 1;
      if (calls === 1) {
        throw new PlanningError("provider-unavailable");
      }
      return planForInstruction(input);
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const failed = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(failed.status).toBe(502);
    expect(errorCodeOf(await jsonOf(failed))).toBe("planning_failed");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect(await countRows("edits")).toBe(0);
    expect(await countRows("api_requests")).toBe(0);

    // Повтор с тем же ключом проходит: план построен со второй попытки.
    const retried = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(retried.status).toBe(201);
    expect(await countRows("edits")).toBe(1);
  });

  it("неприменимый план модели — 502 planning_failed без правки", async () => {
    // Модель «сокращает» несуществующий абзац: план не применяется к главе.
    const llm = createFakeLlm(
      undefined,
      async () =>
        planEdit("Сокращает десятый абзац.", [
          { type: "shorten_paragraph", paragraphIndex: 9, text: "Нет." },
        ]),
    );
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postTextInstruction(server, "сократи десятый");

    expect(response.status).toBe(502);
    expect(errorCodeOf(await jsonOf(response))).toBe("planning_failed");
    expect(await countRows("edits")).toBe(0);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("повтор с тем же Idempotency-Key возвращает ту же правку", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const first = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(first.status).toBe(201);
    const firstBody = editPreviewResponseSchema.parse(await first.json());

    const second = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(second.status).toBe(201);
    const secondBody = editPreviewResponseSchema.parse(await second.json());

    expect(secondBody).toEqual(firstBody);
    expect(await editRows(chapter.id)).toHaveLength(1);
    // LLM вызван один раз: повтор получил сохранённый ответ.
    expect(harness.llm.plans).toHaveLength(1);
    expect(await countRows("api_requests")).toBe(1);
  });

  it("параллельный дубль с тем же ключом получает 409 busy и не создаёт вторую правку", async () => {
    let started: () => void = () => undefined;
    const planStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release: () => void = () => undefined;
    const planGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const llm = createFakeLlm(undefined, async (input): Promise<EditPlan> => {
      started();
      await planGate;
      return planForInstruction(input);
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const firstPromise = postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    await planStarted;

    const duplicate = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(duplicate.status).toBe(409);
    expect(errorCodeOf(await jsonOf(duplicate))).toBe("busy");

    release();
    const first = await firstPromise;
    expect(first.status).toBe(201);
    expect(await editRows(chapter.id)).toHaveLength(1);
    expect(harness.llm.plans).toHaveLength(1);
  });

  it("два автора: правка и предпросмотр одного не видны другому", async () => {
    const harness = await createHarness();
    const alice = await seedActiveChapter(ALICE);
    const bob = await seedActiveChapter(BOB, "Первый абзац Боба.\n\nВторой абзац Боба.");
    const server = await startServer(harness);

    const aliceEdit = editPreviewResponseSchema.parse(
      await (await postTextInstruction(server, INSTRUCTIONS.shorten)).json(),
    );
    const bobEdit = editPreviewResponseSchema.parse(
      await (
        await postTextInstruction(server, INSTRUCTIONS.shorten, { telegramId: BOB })
      ).json(),
    );

    expect(bobEdit.editId).not.toBe(aliceEdit.editId);
    expect(bobEdit.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац Боба.",
      after: "Второй.",
    });
    expect(aliceEdit.fragment.before).toBe("Второй абзац длинный.");

    // Чужая правка неотличима от несуществующей и не раскрывает названий.
    const foreign = await getEditPreview(server, bobEdit.editId, ALICE);
    expect(foreign.status).toBe(404);
    const body = await jsonOf(foreign);
    expect(errorCodeOf(body)).toBe("not_found");
    expect(JSON.stringify(body)).not.toContain("Глава первая");

    expect(await editRows(alice.chapter.id)).toHaveLength(1);
    expect(await editRows(bob.chapter.id)).toHaveLength(1);
    // Тексты обоих авторов не изменились.
    expect(await chapterText(alice.chapter.id)).toBe(CHAPTER_TEXT);
    expect(await chapterText(bob.chapter.id)).toBe(
      "Первый абзац Боба.\n\nВторой абзац Боба.",
    );
  });

  it("логи не содержат инструкции, текста главы, initData и ключа", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const response = await postTextInstruction(server, INSTRUCTIONS.shorten, { key });
    expect(response.status).toBe(201);
    const body = editPreviewResponseSchema.parse(await response.json());
    const read = await getEditPreview(server, body.editId);
    expect(read.status).toBe(200);

    const dump = JSON.stringify([harness.logs.entries, server.logs]);
    expect(dump).not.toContain(INSTRUCTIONS.shorten);
    expect(dump).not.toContain("Второй абзац длинный.");
    expect(dump).not.toContain(CHAPTER_TEXT);
    expect(dump).not.toContain(initDataFor(ALICE));
    expect(dump).not.toContain(key);
    expect(dump).not.toContain(TEST_BOT_TOKEN);
    for (const promptMarker of [
      PLAN_EDIT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      FORMAT_TRANSCRIPT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      "Команда автора:",
      "Ограничение области правки",
      "Ниже расшифровка диктовки",
    ]) {
      if (promptMarker !== "") {
        expect(dump).not.toContain(promptMarker);
      }
    }
    // Диагностика осталась: статус, число операций и объёмы.
    expect(dump).toContain('"status":"proposed"');
    expect(dump).toContain('"operations":1');
    expect(dump).toContain("/api/edits/text");
    expect(dump).toContain("/api/edits/:editId");
  });

  it("текстовая правка абзаца: paragraphIndex уходит в LLM, предпросмотр выбранного абзаца", async () => {
    const llm = createFakeLlm(undefined, async (input): Promise<EditPlan> => {
      if (input.instruction === "сократи абзац") {
        return planEdit("Сокращает второй абзац.", [
          { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
        ]);
      }
      if (input.instruction === "замени слово") {
        return planEdit("Заменяет слово во втором абзаце.", [
          { type: "replace_text", find: "Второй", replace: "Средний" },
        ]);
      }
      throw new PlanningError("invalid-schema");
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const shortened = await postTextInstruction(server, "сократи абзац", {
      paragraphIndex: 1,
    });
    expect(shortened.status).toBe(201);
    const shortenedBody = editPreviewResponseSchema.parse(await shortened.json());
    expect(shortenedBody.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    expect(shortenedBody.summary).toBe("Сокращает второй абзац.");

    const replaced = await postTextInstruction(server, "замени слово", {
      paragraphIndex: 1,
    });
    expect(replaced.status).toBe(201);
    const replacedBody = editPreviewResponseSchema.parse(await replaced.json());
    expect(replacedBody.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Средний абзац длинный.",
    });

    expect(harness.llm.plans).toEqual([
      {
        instruction: "сократи абзац",
        chapterText: CHAPTER_TEXT,
        paragraphIndex: 1,
      },
      {
        instruction: "замени слово",
        chapterText: CHAPTER_TEXT,
        paragraphIndex: 1,
      },
    ]);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect(await editRows(chapter.id)).toHaveLength(2);
  });

  it("невалидный paragraphIndex в теле — 400 validation_error без LLM и правки", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    for (const bad of [-1, 1.5, "1", null, true]) {
      const response = await postTextInstruction(server, INSTRUCTIONS.shorten, {
        paragraphIndex: bad,
      });
      expect(response.status, String(bad)).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "validation_error",
          message: EDIT_PARAGRAPH_INDEX_MESSAGE,
        },
      });
    }

    expect(EDIT_PARAGRAPH_INDEX_MESSAGE).toBe(
      "Номер абзаца для правки — целое число от 0.",
    );
    expect(await editRows(chapter.id)).toHaveLength(0);
    expect(await countRows("api_requests")).toBe(0);
    expect(harness.llm.plans).toHaveLength(0);
  });

  it("голосовая правка абзаца: заголовок X-Edit-Paragraph-Index уходит в LLM", async () => {
    const asr = createFakeAsr(async () => ({
      text: "сократи абзац",
      model: "fake-asr",
    }));
    const llm = createFakeLlm(undefined, async (input): Promise<EditPlan> => {
      expect(input.paragraphIndex).toBe(1);
      return planEdit("Сокращает второй абзац.", [
        { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
      ]);
    });
    const harness = await createHarness({ asr, llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const response = await postAudioInstruction(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
      { paragraphIndex: 1 },
    );

    expect(response.status).toBe(201);
    const body = editPreviewResponseSchema.parse(await response.json());
    expect(body.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    expect(harness.llm.plans).toEqual([
      {
        instruction: "сократи абзац",
        chapterText: CHAPTER_TEXT,
        paragraphIndex: 1,
      },
    ]);
    expect(harness.asr.calls).toHaveLength(1);
    expect(await countRows("audio_files")).toBe(1);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("невалидный X-Edit-Paragraph-Index — 400 до чтения тела без ASR/аудио/LLM", async () => {
    const harness = await createHarness();
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const audio = new TextEncoder().encode(AUDIO_MARKER);

    for (const bad of ["", "-1", "1.5", "abc", "1e2", "+1", "999999999999999999999"]) {
      const response = await postAudioInstruction(server, audio, {
        paragraphIndex: bad,
      });
      expect(response.status, bad).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "validation_error",
          message: EDIT_PARAGRAPH_INDEX_MESSAGE,
        },
      });
    }

    expect(EDIT_PARAGRAPH_INDEX_HEADER).toBe("x-edit-paragraph-index");
    expect(await countRows("audio_files")).toBe(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(harness.asr.calls).toHaveLength(0);
    expect(harness.llm.plans).toHaveLength(0);
    expect(await editRows(chapter.id)).toHaveLength(0);
    expect(await countRows("api_requests")).toBe(0);
  });

  it("несуществующий абзац и пустая глава — 400 invalid_paragraph без LLM/ASR/правки", async () => {
    const harness = await createHarness();
    const alice = await seedActiveChapter(ALICE);
    const bob = await seedActiveChapter(BOB, "");
    const server = await startServer(harness);

    for (const [telegramId, paragraphIndex] of [
      [ALICE, 3],
      [ALICE, 99],
      [BOB, 0],
    ] as const) {
      const response = await postTextInstruction(server, INSTRUCTIONS.shorten, {
        telegramId,
        paragraphIndex,
      });
      expect(response.status, `${telegramId}:${paragraphIndex}`).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "invalid_paragraph",
          message: EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
        },
      });
    }

    const audio = await postAudioInstruction(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
      { paragraphIndex: 4 },
    );
    expect(audio.status).toBe(400);
    await expect(audio.json()).resolves.toEqual({
      error: {
        code: "invalid_paragraph",
        message: EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
      },
    });

    expect(EDIT_PARAGRAPH_NOT_FOUND_MESSAGE).toBe(
      "Такого абзаца в главе нет. Обновите главу и выберите абзац заново.",
    );
    expect(harness.llm.plans).toHaveLength(0);
    expect(harness.asr.calls).toHaveLength(0);
    expect(await countRows("edits")).toBe(0);
    expect(await countRows("audio_files")).toBe(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);
    expect(await countRows("api_requests")).toBe(0);
    expect(await chapterText(alice.chapter.id)).toBe(CHAPTER_TEXT);
    expect(await chapterText(bob.chapter.id)).toBe("");
  });

  it("план вне выбранного абзаца — 422 scope_violation, план не сохранён, повтор ключа", async () => {
    let calls = 0;
    const llm = createFakeLlm(undefined, async (input): Promise<EditPlan> => {
      calls += 1;
      expect(input.paragraphIndex).toBe(1);
      if (calls === 1) {
        return planEdit("Меняет первый абзац.", [
          { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый." },
        ]);
      }
      return planEdit("Сокращает второй абзац.", [
        { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
      ]);
    });
    const harness = await createHarness({ llm });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const key = randomUUID();

    const violated = await postTextInstruction(server, INSTRUCTIONS.shorten, {
      key,
      paragraphIndex: 1,
    });
    expect(violated.status).toBe(422);
    await expect(violated.json()).resolves.toEqual({
      error: {
        code: "scope_violation",
        message: EDIT_SCOPE_VIOLATION_MESSAGE,
      },
    });
    expect(EDIT_SCOPE_VIOLATION_MESSAGE).toBe(
      "Правка абзаца не может изменить другие абзацы или структуру главы. Глава не изменена.",
    );
    expect(await countRows("edits")).toBe(0);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    // Ошибка освободила ключ: им можно повторить запрос.
    expect(await countRows("api_requests")).toBe(0);

    const retried = await postTextInstruction(server, INSTRUCTIONS.shorten, {
      key,
      paragraphIndex: 1,
    });
    expect(retried.status).toBe(201);
    expect(editPreviewResponseSchema.parse(await retried.json()).fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац длинный.",
      after: "Второй.",
    });
    expect(await countRows("edits")).toBe(1);
    expect(harness.llm.plans).toHaveLength(2);
  });

  it("голосовой план вне абзаца и PlanningError scope-violation — 422 без правки", async () => {
    const asr = createFakeAsr(async () => ({
      text: "сократи абзац",
      model: "fake-asr",
    }));
    const outOfScope = createFakeLlm(undefined, async () =>
      planEdit("Меняет первый абзац.", [
        { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый." },
      ]),
    );
    const harness = await createHarness({ asr, llm: outOfScope });
    const { chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    const audio = await postAudioInstruction(
      server,
      new TextEncoder().encode(AUDIO_MARKER),
      { paragraphIndex: 1 },
    );
    expect(audio.status).toBe(422);
    await expect(audio.json()).resolves.toEqual({
      error: {
        code: "scope_violation",
        message: EDIT_SCOPE_VIOLATION_MESSAGE,
      },
    });
    expect(await countRows("edits")).toBe(0);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect(await countRows("api_requests")).toBe(0);
    expect(await readdir(harness.uploadDir)).toEqual([]);

    const adapted = await createHarness({
      llm: createFakeLlm(undefined, async () => {
        throw new PlanningError("scope-violation");
      }),
    });
    const adaptedServer = await startServer(adapted);
    const text = await postTextInstruction(adaptedServer, INSTRUCTIONS.shorten, {
      paragraphIndex: 1,
    });
    expect(text.status).toBe(422);
    await expect(text.json()).resolves.toEqual({
      error: {
        code: "scope_violation",
        message: EDIT_SCOPE_VIOLATION_MESSAGE,
      },
    });
    expect(await countRows("edits")).toBe(0);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("правка абзаца: применение, 409 edit_stale при смене главы и повтор", async () => {
    const llm = createFakeLlm(undefined, async (input): Promise<EditPlan> => {
      expect(input.paragraphIndex).toBe(1);
      return planEdit("Сокращает второй абзац.", [
        { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй." },
      ]);
    });
    const harness = await createHarness({ llm });
    const { author, chapter } = await seedActiveChapter(ALICE);
    const server = await startServer(harness);
    const postDecision = (path: string): Promise<Response> =>
      fetch(`${server.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "x-telegram-init-data": initDataFor(ALICE),
          origin: TEST_PUBLIC_URL,
        },
      });

    const created = await postTextInstruction(server, INSTRUCTIONS.shorten, {
      paragraphIndex: 1,
    });
    expect(created.status).toBe(201);
    const editId = editPreviewResponseSchema.parse(await created.json()).editId;

    // Глава изменилась после предпросмотра (например, пришла диктовка).
    const changedText = `${CHAPTER_TEXT}\n\nНовый абзац.`;
    await app.chapters.appendToChapter(author.id, chapter.id, "Новый абзац.");
    expect(await chapterText(chapter.id)).toBe(changedText);

    const stale = await postDecision(`/api/edits/${editId}/apply`);
    expect(stale.status).toBe(409);
    const staleBody = await jsonOf(stale);
    expect(errorCodeOf(staleBody)).toBe("edit_stale");
    expect(await chapterText(chapter.id)).toBe(changedText);
    expect((await editRows(chapter.id))[0]?.status).toBe("proposed");
    // Устаревшая правка не изменяет текст и не теряет новый абзац.
    expect((await editRows(chapter.id))[0]?.after_text).toBeNull();

    const reproposed = await postTextInstruction(server, INSTRUCTIONS.shorten, {
      paragraphIndex: 1,
    });
    expect(reproposed.status).toBe(201);
    const newEditId = editPreviewResponseSchema.parse(await reproposed.json()).editId;
    expect(newEditId).not.toBe(editId);

    const applied = await postDecision(`/api/edits/${newEditId}/apply`);
    expect(applied.status).toBe(200);
    const expected = "Первый абзац.\n\nВторой.\n\nТретий абзац.\n\nНовый абзац.";
    await expect(applied.json()).resolves.toEqual({
      kind: "applied",
      chapter: expect.objectContaining({ id: chapter.id, text: expected }),
    });
    expect(await chapterText(chapter.id)).toBe(expected);
    const rows = await editRows(chapter.id);
    expect(rows.map((row) => row.status)).toEqual(["proposed", "applied"]);
    expect(harness.llm.plans).toHaveLength(2);
  });

  it("без сервиса правок маршруты отвечают 503 tma_unavailable", async () => {
    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startTestServer({
      app: harness.app,
      uploadTmpDir: harness.uploadDir,
      now: () => NOW_MS,
    });
    servers.push(server);

    const response = await postTextInstruction(server, INSTRUCTIONS.shorten);
    expect(response.status).toBe(503);
    expect(errorCodeOf(await jsonOf(response))).toBe("tma_unavailable");
    expect(await countRows("edits")).toBe(0);
  });

  it("маршруты модуля правок: шесть путей, GET инструкции — 404, чужой метод — 405", async () => {
    const routes: ApiRoute[] = createEditRoutes({ edits: undefined });
    expect(routes.map((route) => `${route.method} ${route.pattern}`)).toEqual([
      "POST /api/edits/text",
      "POST /api/edits/audio",
      "POST /api/edits/undo",
      "POST /api/edits/:editId/apply",
      "POST /api/edits/:editId/reject",
      "GET /api/edits/:editId",
    ]);

    const harness = await createHarness();
    await seedActiveChapter(ALICE);
    const server = await startServer(harness);

    // «text» — не id правки: GET по этому пути отвечает тем же 404, что и на
    // несуществующую правку.
    const wrongResource = await fetch(`${server.baseUrl}/api/edits/text`, {
      headers: { "x-telegram-init-data": initDataFor(ALICE) },
    });
    expect(wrongResource.status).toBe(404);
    expect(errorCodeOf(await jsonOf(wrongResource))).toBe("not_found");

    const wrongMethod = await fetch(`${server.baseUrl}/api/edits/text`, {
      method: "DELETE",
      headers: {
        "x-telegram-init-data": initDataFor(ALICE),
        origin: TEST_PUBLIC_URL,
      },
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toContain("POST");
  });
});
