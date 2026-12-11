import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chapterHash,
  splitParagraphs,
} from "../src/domain/edit-plan.js";
import type {
  Author,
  AuthorProfile,
  Book,
  Chapter,
  EditOperation,
  EditPlan,
  IncomingVoice,
} from "../src/domain/types.js";
import { PlanningError } from "../src/domain/errors.js";
import { countWords } from "../src/domain/word-count.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { EditConfirmResult, EditService } from "../src/services/edits.js";
import {
  createFakeAsr,
  createFakeLlm,
  type FakeLlm,
} from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type CapturingLogger,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const BASE_TIME = new Date("2026-12-13T10:00:00.000Z");
const CHAPTER_TEXT = ["Первый абзац.", "Второй абзац.", "Третий абзац."].join("\n\n");

interface Seeded {
  author: Author;
  book: Book;
  chapter: Chapter;
}

interface EditRow {
  id: string;
  chapter_id: string;
  author_id: string;
  instruction: string;
  plan: { summary: string; operations: EditOperation[]; baseHash: string; previewText: string };
  status: string;
  before_text: string;
  after_text: string | null;
  base_hash: string;
  applied_at: Date | string | null;
}

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

/** Голосовое в режиме правки: содержимое подменяет фейковый download. */
function voiceEvent(author: AuthorProfile): IncomingVoice {
  return {
    fileId: "voice-edit",
    durationSec: 20,
    mimeType: "audio/ogg",
    fileSizeBytes: 4,
  };
}

/** План, как его отдаёт порт: приложение пересчитает previewText и baseHash. */
function modelPlan(operations: EditOperation[], summary = "План правки"): EditPlan {
  return {
    summary,
    operations,
    previewText: "модель придумала предпросмотр",
    baseHash: "model-hash",
  };
}

describe("правки голосом и текстом (T-010)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: CapturingLogger;
  let clock: number;

  async function seed(
    telegramId: number,
    text = CHAPTER_TEXT,
  ): Promise<Seeded> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    if (text !== "") {
      await app.repositories.chapters.appendText(author.id, added.chapter.id, text);
    }
    const chapter = await app.chapters.getActiveChapter(author.id);
    if (chapter === null) {
      throw new Error("активная глава не найдена");
    }
    return { author, book, chapter };
  }

  function build(options: {
    llm?: LlmPort;
    asr?: AsrPort;
    modeTtlMs?: number;
  } = {}): EditService {
    return createTestEditService({
      app,
      messaging,
      logger,
      ...(options.llm === undefined ? {} : { llm: options.llm }),
      ...(options.asr === undefined ? {} : { asr: options.asr }),
      now: () => BASE_TIME,
      clockMs: () => clock,
      ...(options.modeTtlMs === undefined ? {} : { modeTtlMs: options.modeTtlMs }),
    }).service;
  }

  async function editRows(): Promise<EditRow[]> {
    const result = await app.database.pool.query<EditRow>(
      "select id, chapter_id, author_id, instruction, plan, status, before_text, after_text, base_hash, applied_at from edits order by created_at asc",
    );
    return result.rows;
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
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
    clock = 1_000;
  });

  afterEach(async () => {
    await app.close();
  });

  it("план для текстовой инструкции создаёт edits.proposed и не меняет главу", async () => {
    const { author, chapter } = await seed(960_101);
    const llm = createFakeLlm(
      async (text) => text,
      async () =>
        modelPlan(
          [{ type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." }],
          "Сократить второй абзац",
        ),
    );
    const edits = build({ llm });

    const result = await edits.handleTextInstruction(author, "сократи второй абзац");

    expect(result.kind).toBe("proposed");
    if (result.kind !== "proposed") {
      throw new Error("план не построен");
    }
    // План считает приложение: previewText и baseHash модели не доверяем.
    expect(result.plan.previewText).toBe(
      ["Первый абзац.", "Второй коротко.", "Третий абзац."].join("\n\n"),
    );
    expect(result.plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));
    expect(result.beforeText).toBe(CHAPTER_TEXT);
    expect(result.chapterTitle).toBe("Глава 1");
    // Глава до подтверждения не меняется.
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);

    const rows = await editRows();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("правка не создана");
    }
    expect(row.id).toBe(result.editId);
    expect(row.status).toBe("proposed");
    expect(row.instruction).toBe("сократи второй абзац");
    expect(row.before_text).toBe(CHAPTER_TEXT);
    expect(row.base_hash).toBe(chapterHash(CHAPTER_TEXT));
    expect(row.after_text).toBeNull();
    expect(row.applied_at).toBeNull();
    expect(row.plan.summary).toBe("Сократить второй абзац");
    expect(row.plan.operations).toEqual([
      { type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." },
    ]);
    expect(row.plan.previewText).toBe(result.plan.previewText);
    expect(llm.plans).toEqual([
      { instruction: "сократи второй абзац", chapterText: CHAPTER_TEXT },
    ]);
    // Приватность логов: ни инструкция, ни текст главы в лог не попадают.
    const logged = JSON.stringify(logger.entries);
    expect(logged).not.toContain("сократи второй абзац");
    expect(logged).not.toContain(CHAPTER_TEXT);
  });

  it.each([
    {
      name: "сократи абзац",
      operations: [
        { type: "shorten_paragraph", paragraphIndex: 0, text: "Коротко." },
      ] as EditOperation[],
      expected: ["Коротко.", "Второй абзац.", "Третий абзац."].join("\n\n"),
    },
    {
      name: "переставь",
      operations: [{ type: "move_block", from: 0, to: 2 }] as EditOperation[],
      expected: ["Второй абзац.", "Третий абзац.", "Первый абзац."].join("\n\n"),
    },
    {
      name: "удали последнее",
      operations: [{ type: "delete_last" }] as EditOperation[],
      expected: ["Первый абзац.", "Второй абзац."].join("\n\n"),
    },
  ])("команда «$name»: подтверждение применяет план", async ({ operations, expected }) => {
    const { author, chapter } = await seed(960_102);
    const edits = build({
      llm: createFakeLlm(async (text) => text, async () => modelPlan(operations)),
    });

    const proposed = await edits.handleTextInstruction(author, "инструкция");
    if (proposed.kind !== "proposed") {
      throw new Error(`план не построен: ${proposed.kind}`);
    }

    const confirmed = await edits.confirm(author.id, proposed.editId);

    expect(confirmed.kind).toBe("applied");
    if (confirmed.kind !== "applied") {
      throw new Error("правка не применена");
    }
    expect(await chapterText(chapter.id)).toBe(expected);
    expect(confirmed.beforeWords).toBe(6);
    expect(confirmed.afterWords).toBe(countWords(expected));
    const structure = await app.chapters.getStructure(author.id);
    expect(structure?.chapters[0]?.wordCount).toBe(countWords(expected));

    const row = (await editRows())[0];
    expect(row?.status).toBe("applied");
    expect(row?.after_text).toBe(expected);
    expect(row?.applied_at).not.toBeNull();
  });

  it("отказ переводит правку в rejected и оставляет текст прежним", async () => {
    const { author, chapter } = await seed(960_103);
    const edits = build({
      llm: createFakeLlm(
        async (text) => text,
        async () => modelPlan([{ type: "delete_last" }]),
      ),
    });

    const proposed = await edits.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    expect(await edits.reject(author.id, proposed.editId)).toEqual({ kind: "rejected" });
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    const row = (await editRows())[0];
    expect(row?.status).toBe("rejected");
    expect(row?.after_text).toBeNull();

    // Повторный отказ и подтверждение не меняют решение и текст.
    expect(await edits.reject(author.id, proposed.editId)).toEqual({
      kind: "already-decided",
      status: "rejected",
    });
    expect(await edits.confirm(author.id, proposed.editId)).toEqual({
      kind: "already-decided",
      status: "rejected",
    });
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("устаревший план не применяется: base_hash не совпал", async () => {
    const { author, chapter } = await seed(960_104);
    const edits = build({
      llm: createFakeLlm(
        async (text) => text,
        async () => modelPlan([{ type: "delete_last" }]),
      ),
    });

    const proposed = await edits.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    // Глава изменилась после построения плана — например, пришла диктовка.
    const changed = `${CHAPTER_TEXT}\n\nНовый абзац.`;
    await app.repositories.chapters.appendText(author.id, chapter.id, "Новый абзац.");

    expect(await edits.confirm(author.id, proposed.editId)).toEqual({ kind: "stale" });
    expect(await chapterText(chapter.id)).toBe(changed);
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("чужой edit_id не раскрывает данные и не меняет главу", async () => {
    const owner = await seed(960_105);
    const stranger = await seed(960_106, "Чужой текст.");
    const edits = build({
      llm: createFakeLlm(
        async (text) => text,
        async () => modelPlan([{ type: "delete_last" }]),
      ),
    });

    const proposed = await edits.handleTextInstruction(owner.author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    expect(await edits.confirm(stranger.author.id, proposed.editId)).toEqual({
      kind: "not-found",
    });
    expect(await edits.reject(stranger.author.id, proposed.editId)).toEqual({
      kind: "not-found",
    });
    expect(await chapterText(owner.chapter.id)).toBe(CHAPTER_TEXT);
    expect(await chapterText(stranger.chapter.id)).toBe("Чужой текст.");
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("без активной главы план не строится и правка не создаётся", async () => {
    const { author, book } = await seed(960_107);
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);
    const llm = createFakeLlm(async (text) => text, async () => modelPlan([{ type: "delete_last" }]));
    const edits = build({ llm });

    expect(await edits.handleTextInstruction(author, "удали последнее")).toEqual({
      kind: "no-active-chapter",
    });
    expect(await editRows()).toHaveLength(0);
    expect(llm.plans).toHaveLength(0);

    // Голосовая инструкция тоже не скачивает аудио без активной главы.
    const asr = createFakeAsr();
    const voiceEdits = build({ llm, asr });
    expect(await voiceEdits.handleVoiceInstruction(author, voiceEvent(profileOf(author)))).toEqual({
      kind: "no-active-chapter",
    });
    expect(asr.calls).toHaveLength(0);
    expect(messaging.downloaded).toHaveLength(0);
  });

  it("невалидный план и ошибка провайдера дают planning-failed без записи", async () => {
    const { author, chapter } = await seed(960_108);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "shorten_paragraph", paragraphIndex: -1, text: "x" }] as EditOperation[]),
    );
    const edits = build({ llm });

    expect(await edits.handleTextInstruction(author, "плохой план")).toEqual({
      kind: "planning-failed",
      reason: "invalid-schema",
    });
    expect(await editRows()).toHaveLength(0);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);

    const failing = createFakeLlm(async (text) => text, async () => {
      throw new PlanningError("provider-unavailable");
    });
    expect(
      await build({ llm: failing }).handleTextInstruction(author, "недоступно"),
    ).toEqual({ kind: "planning-failed", reason: "provider-unavailable" });
    expect(await editRows()).toHaveLength(0);
  });

  it("голосовая инструкция распознаётся через ASR и строит план активной главы", async () => {
    const { author, chapter } = await seed(960_109);
    const asr = createFakeAsr(async () => ({
      text: "сократи второй абзац",
      model: "fake-asr",
    }));
    const llm: FakeLlm = createFakeLlm(
      async (text) => text,
      async () =>
        modelPlan(
          [{ type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." }],
          "Сократить второй абзац",
        ),
    );
    const edits = build({ asr, llm });

    const result = await edits.handleVoiceInstruction(
      author,
      voiceEvent(profileOf(author)),
    );

    expect(result.kind).toBe("proposed");
    expect(asr.calls).toHaveLength(1);
    // В LLM ушла именно расшифровка инструкции, а не текст диктовки.
    expect(llm.plans[0]?.instruction).toBe("сократи второй абзац");
    expect(llm.plans[0]?.chapterText).toBe(CHAPTER_TEXT);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("режим правки: ожидание сбрасывается после голосового и по TTL", async () => {
    const edits = build({ modeTtlMs: 5_000 });

    expect(edits.isAwaitingInstruction("author-1")).toBe(false);
    edits.awaitVoiceInstruction("author-1");
    expect(edits.isAwaitingInstruction("author-1")).toBe(true);
    // Режим забирает одно голосовое: следующее снова диктовка.
    expect(edits.consumeVoiceInstruction("author-1")).toBe(true);
    expect(edits.isAwaitingInstruction("author-1")).toBe(false);
    expect(edits.consumeVoiceInstruction("author-1")).toBe(false);

    edits.awaitVoiceInstruction("author-2");
    clock += 4_999;
    expect(edits.isAwaitingInstruction("author-2")).toBe(true);
    clock += 1;
    // Ровно на границе TTL режим уже истёк.
    expect(edits.isAwaitingInstruction("author-2")).toBe(false);
    expect(edits.consumeVoiceInstruction("author-2")).toBe(false);
  });

  it("подтверждение правки другой (неактивной) главы отклоняется", async () => {
    const { author, book, chapter } = await seed(960_110);
    const edits = build({
      llm: createFakeLlm(
        async (text) => text,
        async () => modelPlan([{ type: "delete_last" }]),
      ),
    });

    const proposed = await edits.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    const second = await app.chapters.addChapter(author.id, { title: "Глава 2" });
    if (second.kind !== "created") {
      throw new Error("вторая глава не создана");
    }
    expect(second.chapter.bookId).toBe(book.id);

    const result: EditConfirmResult = await edits.confirm(author.id, proposed.editId);
    expect(result).toEqual({ kind: "not-active-chapter" });
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("proposed");
    // Порядок абзацев не изменился: текст первой главы не тронут.
    expect(splitParagraphs(await chapterText(chapter.id))).toHaveLength(3);
  });
});
