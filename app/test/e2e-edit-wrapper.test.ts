/**
 * E2E/интеграционный тест правки с opencode-адаптером (T-011).
 *
 * Проверяется сквозной путь `POST /api/edits/text` → `GET /api/edits/:id` →
 * `POST /api/edits/:id/apply` поверх реального HTTP-сервера и `pg-mem`, когда
 * opencode-go отвечает JSON с однозначной обёрткой `{"move_block": {…}}` в
 * смешанном списке операций: план и предпросмотр строятся без `502
 * planning_failed`, глава меняется только после `apply`. Невалидная обёртка
 * даёт прежнюю русскую ошибку `502 planning_failed`, не создаёт правку и не
 * меняет главу. `fetch` адаптера фейковый: сети, токенов и `.env` нет.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
  EDIT_SCOPE_VIOLATION_MESSAGE,
  chapterTextResponseSchema,
  editApplyResponseSchema,
  editPreviewResponseSchema,
} from "../src/api/contracts.js";
import {
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
} from "../src/adapters/llm-prompts.js";
import { EDIT_STALE_MESSAGE } from "../src/http/api/errors.js";
import type { FetchLike } from "../src/adapters/http.js";
import {
  OPENCODE_GO_DEFAULT_MODEL,
  OPENCODE_GO_LLM_ENDPOINT,
  createOpenCodeLlmAdapter,
} from "../src/adapters/opencode/llm.js";
import { splitParagraphs } from "../src/domain/edit-plan.js";
import { createFakeAsr } from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import { createMemoryAudioStorage } from "./helpers/audio.js";
import { TEST_PUBLIC_URL, buildSignedInitData } from "./helpers/init-data.js";
import {
  startTestServer,
  type TestServer,
} from "./helpers/http.js";
import {
  createCapturingLogger,
  type CapturingLogger,
} from "./helpers/messaging.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const NOW_MS = 1_840_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const ALICE = 860_001;
const AUTHOR_MARKER = "МАРКЕР-АВТОРА-ПРАВКИ";
const LOGIN_MARKER = "author_edit_wrapper";
const API_KEY = "test-opencode-key-not-a-secret";
const CHAPTER_TITLE = "Глава для обёртки";
const BOOK_TITLE = "Роман для обёртки";
const CHAPTER_TEXT = "Первый абзац.\n\nВторой абзац.\n\nТретий абзац.";
const INSTRUCTION = "Поменяй абзацы и сократи первый";
const SUMMARY = "Меняет порядок и сокращает абзац.";
const EXPECTED_TEXT = "Средний абзац.\n\nТретий абзац.\n\nКороткий первый.";
const INVALID_SUMMARY_MARKER = "МАРКЕР-НЕВАЛИДНОЙ-ОБЁРТКИ";

interface RecordedRequest {
  url: string;
  init: RequestInit;
}

interface Harness {
  app: TestApp;
  logs: CapturingLogger;
  requests: RecordedRequest[];
  authorId: string;
  chapterId: string;
  server: TestServer;
}

function initDataFor(): string {
  return buildSignedInitData({
    authDate: NOW_SEC,
    userId: ALICE,
    firstName: AUTHOR_MARKER,
    username: LOGIN_MARKER,
  });
}

function openCodeChatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content } }],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function planContent(plan: unknown): string {
  return JSON.stringify(plan);
}

describe("e2e правки с opencode-адаптером: обёртка плана (T-011)", () => {
  let app: TestApp;
  let logs: CapturingLogger;
  let requests: RecordedRequest[];
  let server: TestServer | undefined;

  beforeEach(async () => {
    app = await createTestApp();
    logs = createCapturingLogger();
    requests = [];
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    await app.close();
  });

  async function startHarness(modelContent: string): Promise<Harness> {
    const fetchImpl: FetchLike = async (url, init) => {
      requests.push({ url, init });
      return openCodeChatResponse(modelContent);
    };
    const llm = createOpenCodeLlmAdapter({
      config: {
        opencodeGoApiKey: API_KEY,
        opencodeGoModel: OPENCODE_GO_DEFAULT_MODEL,
        llmTimeoutMs: 12_000,
      },
      fetch: fetchImpl,
      logger: logs,
      p95BudgetMs: 60_000,
      random: () => 0.5,
      sleep: async () => undefined,
      now: () => 0,
    });
    const edits = createTestEditService({
      app,
      logger: logs,
      asr: createFakeAsr(),
      llm,
      storage: createMemoryAudioStorage(),
      now: () => new Date(NOW_MS),
    }).service;
    const author = await app.authors.ensureAuthor({
      telegramId: ALICE,
      firstName: AUTHOR_MARKER,
      username: LOGIN_MARKER,
    });
    const book = await app.books.createBook(author.id, BOOK_TITLE);
    const added = await app.chapters.addChapter(author.id, {
      title: CHAPTER_TITLE,
      bookId: book.id,
    });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    for (const paragraph of splitParagraphs(CHAPTER_TEXT)) {
      await app.chapters.appendToChapter(author.id, added.chapter.id, paragraph);
    }
    const started = await startTestServer({
      app,
      edits,
      now: () => NOW_MS,
    });
    server = started;
    return {
      app,
      logs,
      requests,
      authorId: author.id,
      chapterId: added.chapter.id,
      server: started,
    };
  }

  async function postInstruction(
    harness: Harness,
    instruction: string,
    options: { paragraphIndex?: number } = {},
  ): Promise<Response> {
    const payload: Record<string, unknown> = { instruction };
    if (options.paragraphIndex !== undefined) {
      payload["paragraphIndex"] = options.paragraphIndex;
    }
    return fetch(`${harness.server.baseUrl}/api/edits/text`, {
      method: "POST",
      headers: {
        "x-telegram-init-data": initDataFor(),
        origin: TEST_PUBLIC_URL,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(payload),
    });
  }

  async function chapterTextOf(chapterId: string): Promise<string> {
    const result = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return result.rows[0]?.text ?? "";
  }

  async function editRows(): Promise<
    { status: string; before_text: string; after_text: string | null }[]
  > {
    const result = await app.database.pool.query<{
      status: string;
      before_text: string;
      after_text: string | null;
    }>("select status, before_text, after_text from edits order by created_at asc");
    return result.rows;
  }

  function expectLogsClean(
    harness: Harness,
    extraMarkers: readonly string[] = [],
  ): void {
    const dump = JSON.stringify([...harness.logs.entries, ...harness.server.logs]);
    for (const marker of [
      ...extraMarkers,
      BOOK_TITLE,
      CHAPTER_TITLE,
      CHAPTER_TEXT,
      INSTRUCTION,
      SUMMARY,
      AUTHOR_MARKER,
      LOGIN_MARKER,
      String(ALICE),
      initDataFor(),
      API_KEY,
      PLAN_EDIT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      FORMAT_TRANSCRIPT_SYSTEM_PROMPT.split("\n")[0] ?? "",
      "Команда автора:",
      "Ограничение области правки",
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(dump, marker).not.toContain(marker);
    }
  }

  it("обёртка move_block в смешанном списке строит предпросмотр и применяет правку без 502", async () => {
    const mixedWrappedPlan = {
      summary: SUMMARY,
      operations: [
        { type: "replace_text", find: "Второй", replace: "Средний" },
        { move_block: { from: 0, to: 2 } },
        { shorten_paragraph: { paragraphIndex: 2, text: "Короткий первый." } },
      ],
    };
    const harness = await startHarness(planContent(mixedWrappedPlan));
    const chapterId = harness.chapterId;

    const proposed = await postInstruction(harness, INSTRUCTION);
    expect(proposed.status).toBe(201);
    const preview = editPreviewResponseSchema.parse(await proposed.json());
    expect(preview.chapterTitle).toBe(CHAPTER_TITLE);
    expect(preview.summary).toBe(SUMMARY);
    expect(preview.fragment).toEqual({
      paragraphIndex: 0,
      before: "Первый абзац.",
      after: "Средний абзац.",
    });
    expect(JSON.stringify(preview)).not.toContain("Короткий первый.");
    // До подтверждения глава не меняется, но правка уже сохранена.
    expect(await chapterTextOf(chapterId)).toBe(CHAPTER_TEXT);
    expect(await editRows()).toEqual([
      { status: "proposed", before_text: CHAPTER_TEXT, after_text: null },
    ]);

    // Реальный запрос ушёл в opencode-go с инструкцией и текстом главы.
    expect(harness.requests).toHaveLength(1);
    const request = harness.requests[0];
    expect(request?.url).toBe(OPENCODE_GO_LLM_ENDPOINT);
    expect(String(request?.init.body)).toContain(INSTRUCTION);
    expect(String(request?.init.body)).toContain("Первый абзац.");

    const previewAfterReload = await fetch(
      `${harness.server.baseUrl}/api/edits/${preview.editId}`,
      { headers: { "x-telegram-init-data": initDataFor() } },
    );
    expect(previewAfterReload.status).toBe(200);
    expect(editPreviewResponseSchema.parse(await previewAfterReload.json())).toEqual(
      preview,
    );

    const applied = await fetch(
      `${harness.server.baseUrl}/api/edits/${preview.editId}/apply`,
      {
        method: "POST",
        headers: {
          "x-telegram-init-data": initDataFor(),
          origin: TEST_PUBLIC_URL,
        },
      },
    );
    expect(applied.status).toBe(200);
    const result = editApplyResponseSchema.parse(await applied.json());
    expect(result.kind).toBe("applied");
    expect(result.chapter.text).toBe(EXPECTED_TEXT);
    expect(await chapterTextOf(chapterId)).toBe(EXPECTED_TEXT);
    const chapterResponse = await fetch(
      `${harness.server.baseUrl}/api/chapters/${chapterId}`,
      { headers: { "x-telegram-init-data": initDataFor() } },
    );
    expect(chapterResponse.status).toBe(200);
    expect(
      chapterTextResponseSchema.parse(await chapterResponse.json()).chapter.text,
    ).toBe(EXPECTED_TEXT);
    expect(harness.requests).toHaveLength(1);
    expect(await editRows()).toEqual([
      { status: "applied", before_text: CHAPTER_TEXT, after_text: EXPECTED_TEXT },
    ]);
    expectLogsClean(harness);
  });

  it("область абзаца: ограничение в промпте, предпросмотр абзаца и правка только его", async () => {
    const scopedPlan = {
      summary: SUMMARY,
      operations: [
        { shorten_paragraph: { paragraphIndex: 1, text: "Второй коротко." } },
        { replace_text: { find: "Второй", replace: "Средний" } },
      ],
    };
    const harness = await startHarness(planContent(scopedPlan));

    const proposed = await postInstruction(harness, INSTRUCTION, {
      paragraphIndex: 1,
    });
    expect(proposed.status).toBe(201);
    const preview = editPreviewResponseSchema.parse(await proposed.json());
    expect(preview.summary).toBe(SUMMARY);
    expect(preview.fragment).toEqual({
      paragraphIndex: 1,
      before: "Второй абзац.",
      after: "Средний коротко.",
    });
    expect(JSON.stringify(preview)).not.toContain("Первый абзац.");
    expect(await chapterTextOf(harness.chapterId)).toBe(CHAPTER_TEXT);
    expect(await editRows()).toEqual([
      { status: "proposed", before_text: CHAPTER_TEXT, after_text: null },
    ]);

    expect(harness.requests).toHaveLength(1);
    const requestBody = String(harness.requests[0]?.init.body);
    expect(requestBody).toContain(INSTRUCTION);
    expect(requestBody).toContain("Ограничение области правки: правка только абзаца [1]");
    expect(requestBody).toContain("Запрещены move_block, delete_last");

    const applied = await fetch(
      `${harness.server.baseUrl}/api/edits/${preview.editId}/apply`,
      {
        method: "POST",
        headers: {
          "x-telegram-init-data": initDataFor(),
          origin: TEST_PUBLIC_URL,
        },
      },
    );
    expect(applied.status).toBe(200);
    const expected = "Первый абзац.\n\nСредний коротко.\n\nТретий абзац.";
    expect(editApplyResponseSchema.parse(await applied.json()).chapter.text).toBe(
      expected,
    );
    expect(await chapterTextOf(harness.chapterId)).toBe(expected);
    expect(harness.requests).toHaveLength(1);

    const logsDump = JSON.stringify([...harness.logs.entries, ...harness.server.logs]);
    expect(logsDump).not.toContain("Ограничение области правки");
    expect(logsDump).not.toContain("Второй коротко.");
    expectLogsClean(harness);
  });

  it("план вне выбранного абзаца: 422 scope_violation, план не сохранён, глава не изменена", async () => {
    const outOfScopePlan = {
      summary: INVALID_SUMMARY_MARKER,
      operations: [{ move_block: { from: 0, to: 2 } }],
    };
    const harness = await startHarness(planContent(outOfScopePlan));

    const response = await postInstruction(harness, INSTRUCTION, {
      paragraphIndex: 1,
    });
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "scope_violation",
        message: EDIT_SCOPE_VIOLATION_MESSAGE,
      },
    });
    expect(await editRows()).toEqual([]);
    expect(await chapterTextOf(harness.chapterId)).toBe(CHAPTER_TEXT);
    expect(harness.requests).toHaveLength(1);
    expect(String(harness.requests[0]?.init.body)).toContain(
      "Ограничение области правки: правка только абзаца [1]",
    );
    expectLogsClean(harness, [INVALID_SUMMARY_MARKER]);
  });

  it("невалидная обёртка даёт прежнюю ошибку planning_failed и не меняет главу", async () => {
    const invalidWrappedPlan = {
      summary: INVALID_SUMMARY_MARKER,
      operations: [{ move_block: { from: 0, to: "второй" } }],
    };
    const harness = await startHarness(planContent(invalidWrappedPlan));
    const chapterId = harness.chapterId;

    const response = await postInstruction(harness, INSTRUCTION);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: {
        code: "planning_failed",
        message: "Не удалось построить правку. Попробуйте ещё раз.",
      },
    });
    expect(await editRows()).toEqual([]);
    expect(await chapterTextOf(chapterId)).toBe(CHAPTER_TEXT);
    expect(harness.requests).toHaveLength(1);
    expectLogsClean(harness, [INVALID_SUMMARY_MARKER]);
  });

  it("несуществующий абзац: 400 invalid_paragraph без вызова модели, правки и утечек в логи", async () => {
    const harness = await startHarness(
      planContent({
        summary: SUMMARY,
        operations: [
          { shorten_paragraph: { paragraphIndex: 1, text: "Второй коротко." } },
        ],
      }),
    );
    const response = await postInstruction(harness, INSTRUCTION, {
      paragraphIndex: 99,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "invalid_paragraph",
        message: EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
      },
    });
    expect(EDIT_PARAGRAPH_NOT_FOUND_MESSAGE).toBe(
      "Такого абзаца в главе нет. Обновите главу и выберите абзац заново.",
    );
    expect(harness.requests).toHaveLength(0);
    expect(await editRows()).toEqual([]);
    expect(await chapterTextOf(harness.chapterId)).toBe(CHAPTER_TEXT);
    expectLogsClean(harness);
  });

  it("устаревший план: 409 edit_stale сохраняет главу, новая инструкция и повтор применяют правку", async () => {
    const harness = await startHarness(
      planContent({
        summary: SUMMARY,
        operations: [
          { shorten_paragraph: { paragraphIndex: 1, text: "Второй коротко." } },
        ],
      }),
    );
    const proposed = await postInstruction(harness, INSTRUCTION, {
      paragraphIndex: 1,
    });
    expect(proposed.status).toBe(201);
    const preview = editPreviewResponseSchema.parse(await proposed.json());

    // Глава изменилась после предпросмотра: план устарел.
    const addition = "Новый абзац после предпросмотра.";
    await harness.app.chapters.appendToChapter(
      harness.authorId,
      harness.chapterId,
      addition,
    );
    const changedText = `${CHAPTER_TEXT}\n\n${addition}`;
    expect(await chapterTextOf(harness.chapterId)).toBe(changedText);

    const stale = await fetch(
      `${harness.server.baseUrl}/api/edits/${preview.editId}/apply`,
      {
        method: "POST",
        headers: {
          "x-telegram-init-data": initDataFor(),
          origin: TEST_PUBLIC_URL,
        },
      },
    );
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toEqual({
      error: { code: "edit_stale", message: EDIT_STALE_MESSAGE },
    });
    expect(await chapterTextOf(harness.chapterId)).toBe(changedText);
    expect(await editRows()).toEqual([
      { status: "proposed", before_text: CHAPTER_TEXT, after_text: null },
    ]);

    // Повтор: новая инструкция строит план по актуальной главе и применяется.
    const reproposed = await postInstruction(harness, INSTRUCTION, {
      paragraphIndex: 1,
    });
    expect(reproposed.status).toBe(201);
    const newPreview = editPreviewResponseSchema.parse(await reproposed.json());
    expect(newPreview.editId).not.toBe(preview.editId);
    const applied = await fetch(
      `${harness.server.baseUrl}/api/edits/${newPreview.editId}/apply`,
      {
        method: "POST",
        headers: {
          "x-telegram-init-data": initDataFor(),
          origin: TEST_PUBLIC_URL,
        },
      },
    );
    expect(applied.status).toBe(200);
    const expected = `Первый абзац.\n\nВторой коротко.\n\nТретий абзац.\n\n${addition}`;
    expect(editApplyResponseSchema.parse(await applied.json()).chapter.text).toBe(
      expected,
    );
    expect(await chapterTextOf(harness.chapterId)).toBe(expected);
    expect(harness.requests).toHaveLength(2);
    expectLogsClean(harness, [addition, expected]);
  });
});
