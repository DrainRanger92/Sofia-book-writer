import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Author, Book, Chapter, EditOperation, EditPlan } from "../src/domain/types.js";
import { chapterHash } from "../src/domain/edit-plan.js";
import { countWords } from "../src/domain/word-count.js";
import type { ChapterService } from "../src/services/chapters.js";
import type { EditConfirmResult, EditService, EditUndoResult } from "../src/services/edits.js";
import { createFakeLlm } from "./helpers/dictation.js";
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
const AFTER_DELETE = ["Первый абзац.", "Второй абзац."].join("\n\n");
const AFTER_SHORTEN = ["Коротко.", "Второй абзац."].join("\n\n");
const DICTATED = "Новый абзац.";

interface Seeded {
  author: Author;
  book: Book;
  chapter: Chapter;
}

interface EditRow {
  id: string;
  status: string;
  before_text: string;
  after_text: string | null;
  base_hash: string;
  applied_at: Date | string | null;
  undone_at: Date | string | null;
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

function plannerFor(operations: EditOperation[]) {
  return createFakeLlm(
    async (text) => text,
    async () => modelPlan(operations),
  );
}

describe("отмена последней правки и безопасность применения (T-011)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: CapturingLogger;

  async function seed(telegramId: number, text = CHAPTER_TEXT): Promise<Seeded> {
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

  function build(options: { chapters?: ChapterService } = {}): EditService {
    return createTestEditService({
      app,
      messaging,
      logger,
      now: () => BASE_TIME,
      clockMs: () => 1_000,
      ...(options.chapters === undefined ? {} : { chapters: options.chapters }),
    }).service;
  }

  async function editRow(editId: string): Promise<EditRow | undefined> {
    const result = await app.database.pool.query<EditRow>(
      "select id, status, before_text, after_text, base_hash, applied_at, undone_at from edits where id = $1",
      [editId],
    );
    return result.rows[0];
  }

  async function chapterText(chapterId: string): Promise<string> {
    const result = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [chapterId],
    );
    return result.rows[0]?.text ?? "";
  }

  /** Строит план и подтверждает его: так в тесте появляется применённая правка. */
  async function applyPlan(
    author: Author,
    operations: EditOperation[],
  ): Promise<{ edits: EditService; editId: string; confirmed: EditConfirmResult }> {
    const edits = build({});
    const llm = plannerFor(operations);
    const withLlm = createTestEditService({
      app,
      messaging,
      logger,
      llm,
      now: () => BASE_TIME,
      clockMs: () => 1_000,
    }).service;
    const proposed = await withLlm.handleTextInstruction(author, "инструкция");
    if (proposed.kind !== "proposed") {
      throw new Error(`план не построен: ${proposed.kind}`);
    }
    const confirmed = await withLlm.confirm(author.id, proposed.editId);
    return { edits, editId: proposed.editId, confirmed };
  }

  beforeEach(async () => {
    app = await createTestApp();
    messaging = createFakeMessagingPort();
    logger = createCapturingLogger();
  });

  afterEach(async () => {
    await app.close();
  });

  it("/undo восстанавливает before_text, ставит undone и undone_at, повторная отмена пуста", async () => {
    const { author, chapter } = await seed(980_101);
    const { edits, editId, confirmed } = await applyPlan(author, [{ type: "delete_last" }]);

    expect(confirmed.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect((await editRow(editId))?.status).toBe("applied");
    expect((await editRow(editId))?.after_text).toBe(AFTER_DELETE);

    const undone: EditUndoResult = await edits.undo(author.id);

    expect(undone).toMatchObject({
      kind: "undone",
      chapterTitle: "Глава 1",
      restoredWords: countWords(CHAPTER_TEXT),
    });
    if (undone.kind !== "undone") {
      throw new Error("правка не отменена");
    }
    // Отмена отдаёт главу из той же транзакции: текст восстановлен, объём прежний.
    expect(undone.chapter.id).toBe(chapter.id);
    expect(undone.chapter.text).toBe(CHAPTER_TEXT);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    const row = await editRow(editId);
    expect(row?.status).toBe("undone");
    expect(row?.undone_at).not.toBeNull();

    // Повторная отмена: нечего отменять, текст остаётся восстановленным.
    expect(await edits.undo(author.id)).toEqual({ kind: "nothing-to-undo" });
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    expect((await editRow(editId))?.status).toBe("undone");
  });

  it("структура после применения и отмены показывает актуальный объём", async () => {
    const { author, chapter } = await seed(980_102);
    const { edits } = await applyPlan(author, [{ type: "delete_last" }]);

    const applied = await app.chapters.getStructure(author.id);
    expect(applied?.chapters[0]?.wordCount).toBe(countWords(AFTER_DELETE));
    expect(applied?.totalWords).toBe(countWords(AFTER_DELETE));
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);

    await edits.undo(author.id);

    const undone = await app.chapters.getStructure(author.id);
    expect(undone?.chapters[0]?.wordCount).toBe(countWords(CHAPTER_TEXT));
    expect(undone?.totalWords).toBe(countWords(CHAPTER_TEXT));
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("отмена не перезаписывает более новый текст после диктовки", async () => {
    const { author, chapter } = await seed(980_103);
    const { edits, editId } = await applyPlan(author, [{ type: "delete_last" }]);

    // После правки пришла диктовка: текст уже не равен after_text.
    await app.repositories.chapters.appendText(author.id, chapter.id, DICTATED);
    const changed = `${AFTER_DELETE}\n\n${DICTATED}`;
    expect(await chapterText(chapter.id)).toBe(changed);

    expect(await edits.undo(author.id)).toEqual({ kind: "chapter-changed" });
    expect(await chapterText(chapter.id)).toBe(changed);
    // Правка остаётся применённой: отмена не состоялась.
    expect((await editRow(editId))?.status).toBe("applied");
    expect((await editRow(editId))?.undone_at).toBeNull();
  });

  it("повторное подтверждение не меняет текст: правка уже применена", async () => {
    const { author, chapter } = await seed(980_104);
    const { edits, editId } = await applyPlan(author, [{ type: "delete_last" }]);

    expect(await edits.confirm(author.id, editId)).toEqual({
      kind: "already-decided",
      status: "applied",
    });
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);

    // Даже если после применения была диктовка, повторное подтверждение не
    // применяет план к новому тексту.
    await app.repositories.chapters.appendText(author.id, chapter.id, DICTATED);
    const changed = `${AFTER_DELETE}\n\n${DICTATED}`;
    expect(await edits.confirm(author.id, editId)).toEqual({
      kind: "already-decided",
      status: "applied",
    });
    expect(await chapterText(chapter.id)).toBe(changed);
  });

  it("повторная отмена не откатывает более раннюю правку", async () => {
    const { author, chapter } = await seed(980_105);
    const first = await applyPlan(author, [{ type: "delete_last" }]);
    expect(first.confirmed.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);

    const second = await applyPlan(author, [
      { type: "shorten_paragraph", paragraphIndex: 0, text: "Коротко." },
    ]);
    expect(second.confirmed.kind).toBe("applied");
    expect(await chapterText(chapter.id)).toBe(AFTER_SHORTEN);

    // Первая отмена возвращает текст ко второй правке.
    expect((await second.edits.undo(author.id)).kind).toBe("undone");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect((await editRow(second.editId))?.status).toBe("undone");

    // Вторая отмена не трогает более раннюю применённую правку.
    expect((await second.edits.undo(author.id)).kind).toBe("nothing-to-undo");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect((await editRow(first.editId))?.status).toBe("applied");
    expect((await editRow(first.editId))?.undone_at).toBeNull();
  });

  it("конфликт base_hash: устаревший план не применяется, текст прежний", async () => {
    const { author, chapter } = await seed(980_106);
    const edits = build({});
    const llm = plannerFor([{ type: "delete_last" }]);
    const withLlm = createTestEditService({
      app,
      messaging,
      logger,
      llm,
      now: () => BASE_TIME,
      clockMs: () => 1_000,
    }).service;
    const proposed = await withLlm.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }
    expect(proposed.plan.baseHash).toBe(chapterHash(CHAPTER_TEXT));

    await app.repositories.chapters.appendText(author.id, chapter.id, DICTATED);
    const changed = `${CHAPTER_TEXT}\n\n${DICTATED}`;

    expect(await withLlm.confirm(author.id, proposed.editId)).toEqual({ kind: "stale" });
    expect(await chapterText(chapter.id)).toBe(changed);
    expect((await editRow(proposed.editId))?.status).toBe("proposed");
    expect((await editRow(proposed.editId))?.base_hash).toBe(proposed.plan.baseHash);
    // Отменять нечего: правка не была применена.
    expect(await edits.undo(author.id)).toEqual({ kind: "nothing-to-undo" });
    expect(await chapterText(chapter.id)).toBe(changed);
  });

  it("конкурентное подтверждение применяет правку один раз", async () => {
    const { author, chapter } = await seed(980_107);
    const edits = build({});
    const withLlm = createTestEditService({
      app,
      messaging,
      logger,
      llm: plannerFor([{ type: "delete_last" }]),
      now: () => BASE_TIME,
      clockMs: () => 1_000,
    }).service;
    const proposed = await withLlm.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    const results = await Promise.all([
      withLlm.confirm(author.id, proposed.editId),
      withLlm.confirm(author.id, proposed.editId),
    ]);

    const applied = results.filter((result) => result.kind === "applied");
    const decided = results.filter((result) => result.kind === "already-decided");
    expect(applied).toHaveLength(1);
    expect(decided).toHaveLength(1);
    expect(decided[0]).toEqual({ kind: "already-decided", status: "applied" });
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    const row = await editRow(proposed.editId);
    expect(row?.status).toBe("applied");
    expect(row?.after_text).toBe(AFTER_DELETE);
    expect(row?.applied_at).not.toBeNull();
    // Повторная отмена после конкурентного нажатия откатывает одну правку.
    expect((await edits.undo(author.id)).kind).toBe("undone");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("конкурентная отмена восстанавливает текст один раз", async () => {
    const { author, chapter } = await seed(980_108);
    const { edits } = await applyPlan(author, [{ type: "delete_last" }]);

    const results = await Promise.all([edits.undo(author.id), edits.undo(author.id)]);

    expect(results.filter((result) => result.kind === "undone")).toHaveLength(1);
    expect(results.filter((result) => result.kind === "nothing-to-undo")).toHaveLength(1);
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
    // Одна правка отменена, повторная отмена не вернула её назад.
    const statuses = await app.database.pool.query<{ status: string }>(
      "select status from edits",
    );
    expect(statuses.rows.map((row) => row.status)).toEqual(["undone"]);
  });

  it("ошибка БД при применении оставляет текст прежним", async () => {
    const { author, chapter } = await seed(980_109);
    const broken: ChapterService = {
      ...app.chapters,
      async replaceTextIfCurrent() {
        throw new Error("db-error");
      },
    };
    const withLlm = createTestEditService({
      app,
      messaging,
      logger,
      chapters: broken,
      llm: plannerFor([{ type: "delete_last" }]),
      now: () => BASE_TIME,
      clockMs: () => 1_000,
    }).service;
    const proposed = await withLlm.handleTextInstruction(author, "удали последнее");
    if (proposed.kind !== "proposed") {
      throw new Error("план не построен");
    }

    await expect(withLlm.confirm(author.id, proposed.editId)).rejects.toThrow("db-error");
    expect(await chapterText(chapter.id)).toBe(CHAPTER_TEXT);
  });

  it("ошибка БД при отмене оставляет применённый текст", async () => {
    const { author, chapter } = await seed(980_110);
    const { editId } = await applyPlan(author, [{ type: "delete_last" }]);
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);

    const broken: ChapterService = {
      ...app.chapters,
      async replaceTextIfCurrent() {
        throw new Error("db-error");
      },
    };
    const edits = build({ chapters: broken });

    await expect(edits.undo(author.id)).rejects.toThrow("db-error");
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
    expect((await editRow(editId))?.after_text).toBe(AFTER_DELETE);
  });

  it("чужой edit_id и чужая глава не дают доступа и не меняют данные", async () => {
    const owner = await seed(980_111);
    const stranger = await seed(980_112, "Чужой текст.");
    const { editId } = await applyPlan(owner.author, [{ type: "delete_last" }]);
    expect(await chapterText(owner.chapter.id)).toBe(AFTER_DELETE);

    const edits = build({});

    // Чужое подтверждение и чужой /undo не находят правку и не трогают тексты.
    expect(await edits.confirm(stranger.author.id, editId)).toEqual({ kind: "not-found" });
    expect(await edits.undo(stranger.author.id)).toEqual({ kind: "nothing-to-undo" });
    expect(await chapterText(owner.chapter.id)).toBe(AFTER_DELETE);
    expect(await chapterText(stranger.chapter.id)).toBe("Чужой текст.");
    expect((await editRow(editId))?.status).toBe("applied");

    // Владелец может отменить свою правку; чужая глава остаётся нетронутой.
    expect((await edits.undo(owner.author.id)).kind).toBe("undone");
    expect(await chapterText(owner.chapter.id)).toBe(CHAPTER_TEXT);
    expect(await chapterText(stranger.chapter.id)).toBe("Чужой текст.");
  });

  it("без активной главы отменять нечего", async () => {
    const { author, book, chapter } = await seed(980_113);
    const { edits } = await applyPlan(author, [{ type: "delete_last" }]);
    await app.repositories.chapters.setActiveChapterId(author.id, book.id, null);

    expect(await edits.undo(author.id)).toEqual({ kind: "no-active-chapter" });
    expect(await chapterText(chapter.id)).toBe(AFTER_DELETE);
  });
});
