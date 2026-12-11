import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MENU_EDIT,
  editCancelCallback,
  editConfirmCallback,
} from "../src/adapters/telegram/callback-data.js";
import {
  CALLBACK_OUTDATED,
  EDIT_NOTHING_TO_UNDO,
  EDIT_NOT_FOUND,
  EDIT_PLAN_INAPPLICABLE,
  EDIT_REJECTED,
  EDIT_STALE,
  EDIT_UNDO_CHAPTER_CHANGED,
  EDIT_VOICE_PROMPT,
  NO_ACTIVE_CHAPTER,
  dictationSavedText,
  editAlreadyDecidedText,
  editAppliedText,
  editUndoneText,
  transcriptionFailedText,
  wordsLabel,
} from "../src/adapters/telegram/texts.js";
import { PlanningError, TranscriptionError } from "../src/domain/errors.js";
import { countWords } from "../src/domain/word-count.js";
import type {
  Author,
  AuthorProfile,
  EditOperation,
  EditPlan,
  IncomingEvent,
} from "../src/domain/types.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import { createRouter, type Router } from "../src/services/router.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
} from "./helpers/dictation.js";
import { createTestEditService } from "./helpers/edits.js";
import { createFakeExportService } from "./helpers/export.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 970_001;
const CHAPTER_TEXT = ["Первый абзац.", "Второй абзац.", "Третий абзац."].join("\n\n");

interface Seeded {
  author: Author;
  chapterId: string;
}

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function textEvent(author: AuthorProfile, text: string): IncomingEvent {
  return { author, chatId: CHAT_ID, text, voice: null, callback: null };
}

function voiceEvent(author: AuthorProfile, fileId = "voice-1"): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: { fileId, durationSec: 20, mimeType: "audio/ogg", fileSizeBytes: 4 },
    callback: null,
  };
}

function callbackEvent(
  author: AuthorProfile,
  data: string,
  callbackId = "callback-1",
): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: null,
    callback: { id: callbackId, data, messageId: 7 },
  };
}

function modelPlan(operations: EditOperation[], summary = "План правки"): EditPlan {
  return { summary, operations, previewText: "", baseHash: "0".repeat(64) };
}

function keyboardData(message: FakeMessagingPort["sent"][number] | undefined): string[] {
  return (message?.keyboard ?? []).flat().map((button) => button.data);
}

describe("роутер: правки голосом и текстом (T-010)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;

  async function seed(telegramId: number, text = CHAPTER_TEXT): Promise<Seeded> {
    const author = await createAuthor(app, telegramId);
    await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    await app.repositories.chapters.appendText(author.id, added.chapter.id, text);
    return { author, chapterId: added.chapter.id };
  }

  function buildRouter(options: { asr?: AsrPort; llm?: LlmPort } = {}): Router {
    const asr = options.asr ?? createFakeAsr();
    const llm = options.llm ?? createFakeLlm();
    const dictation = createTestDictation({
      app,
      messaging,
      logger,
      asr,
      llm,
      clockMs: () => 0,
    });
    const edits = createTestEditService({
      app,
      messaging,
      logger,
      asr,
      llm,
      clockMs: () => 0,
    });
    return createRouter({
      authors: app.authors,
      books: app.books,
      chapters: app.chapters,
      dictation: dictation.service,
      edits: edits.service,
      exporter: createFakeExportService(),
      messaging,
      logger,
    });
  }

  async function editRows(): Promise<
    {
      id: string;
      status: string;
      before_text: string;
      after_text: string | null;
      applied_at: Date | string | null;
      undone_at: Date | string | null;
    }[]
  > {
    const result = await app.database.pool.query<{
      id: string;
      status: string;
      before_text: string;
      after_text: string | null;
      applied_at: Date | string | null;
      undone_at: Date | string | null;
    }>(
      "select id, status, before_text, after_text, applied_at, undone_at from edits order by created_at asc",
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
  });

  afterEach(async () => {
    await app.close();
  });

  it("`/edit` без аргумента переводит следующее голосовое в инструкцию", async () => {
    const { author, chapterId } = await seed(970_101);
    const asr = createFakeAsr(async () => ({
      text: "сократи второй абзац",
      model: "fake-asr",
    }));
    const llm = createFakeLlm(
      async (text) => text,
      async () =>
        modelPlan(
          [{ type: "shorten_paragraph", paragraphIndex: 1, text: "Второй коротко." }],
          "Сократить второй абзац",
        ),
    );
    const router = buildRouter({ asr, llm });

    await router.handle(textEvent(profileOf(author), "/edit"));
    expect(messaging.lastMessage()?.text).toBe(EDIT_VOICE_PROMPT);
    expect(await editRows()).toHaveLength(0);
    expect(asr.calls).toHaveLength(0);

    await router.handle(voiceEvent(profileOf(author), "voice-edit"));
    const proposal = messaging.lastMessage();
    expect(asr.calls).toHaveLength(1);
    expect(proposal?.text).toContain("Сократить второй абзац");
    expect(proposal?.text).toContain("Второй коротко.");
    expect(keyboardData(proposal).some((data) => data.startsWith("edit:confirm:"))).toBe(true);
    expect(keyboardData(proposal).some((data) => data.startsWith("edit:cancel:"))).toBe(true);
    // До подтверждения текст главы не меняется.
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    const rows = await editRows();
    expect(rows).toHaveLength(1);
    const editId = rows[0]?.id ?? "";
    expect(rows[0]?.status).toBe("proposed");

    await router.handle(
      callbackEvent(profileOf(author), editConfirmCallback(editId), "cb-confirm"),
    );
    expect(await chapterText(chapterId)).toBe(
      ["Первый абзац.", "Второй коротко.", "Третий абзац."].join("\n\n"),
    );
    expect((await editRows())[0]?.status).toBe("applied");
    expect(messaging.lastMessage()?.text).toBe(editAppliedText("Глава 1", 6, 6));
    expect(messaging.answered.at(-1)).toEqual({
      callbackId: "cb-confirm",
      text: undefined,
    });
  });

  it("кнопка «Правка голосом» включает тот же режим", async () => {
    const { author } = await seed(970_102);
    const asr = createFakeAsr(async () => ({ text: "удали последнее", model: "fake-asr" }));
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ asr, llm });

    await router.handle(callbackEvent(profileOf(author), MENU_EDIT, "cb-edit"));
    expect(messaging.lastMessage()?.text).toBe(EDIT_VOICE_PROMPT);

    await router.handle(voiceEvent(profileOf(author)));
    expect(messaging.lastMessage()?.text).toContain("Удалить последний абзац");
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("`/edit <текст>` строит план сразу, а обычное голосовое остаётся диктовкой", async () => {
    const { author, chapterId } = await seed(970_103);
    const asr = createFakeAsr(async () => ({ text: "сырая расшифровка", model: "fake-asr" }));
    const llm = createFakeLlm(
      async () => "Добавленный текст.",
      async () =>
        modelPlan(
          [{ type: "move_block", from: 0, to: 2 }],
          "Переставить первый абзац в конец",
        ),
    );
    const router = buildRouter({ asr, llm });

    await router.handle(textEvent(profileOf(author), "/edit переставь абзацы"));
    expect(messaging.lastMessage()?.text).toContain("Переставить первый абзац в конец");
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    expect(await editRows()).toHaveLength(1);

    // Режим не включён: следующее голосовое — диктовка.
    await router.handle(voiceEvent(profileOf(author)));
    expect(await chapterText(chapterId)).toBe(`${CHAPTER_TEXT}\n\nДобавленный текст.`);
    expect(await editRows()).toHaveLength(1);
    expect(messaging.lastMessage()?.text).toContain(
      dictationSavedText("Глава 1", 2),
    );
  });

  it("кнопка «Отмена» переводит правку в rejected и не меняет текст", async () => {
    const { author, chapterId } = await seed(970_104);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";

    await router.handle(
      callbackEvent(profileOf(author), editCancelCallback(editId), "cb-cancel"),
    );

    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("rejected");
    expect(messaging.lastMessage()?.text).toBe(EDIT_REJECTED);

    // Подтверждение после отказа уже не применяет план.
    await router.handle(callbackEvent(profileOf(author), editConfirmCallback(editId)));
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("rejected");
  });

  it("устаревший план просит повторить правку и не меняет главу", async () => {
    const { author, chapterId } = await seed(970_105);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";
    await app.repositories.chapters.appendText(author.id, chapterId, "Новый абзац.");
    const changed = `${CHAPTER_TEXT}\n\nНовый абзац.`;

    await router.handle(callbackEvent(profileOf(author), editConfirmCallback(editId)));

    expect(messaging.lastMessage()?.text).toBe(EDIT_STALE);
    expect(await chapterText(chapterId)).toBe(changed);
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("чужой edit_id и подделанный callback отклоняются без изменения данных", async () => {
    const owner = await seed(970_106);
    const stranger = await seed(970_107, "Чужой текст.");
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });

    await router.handle(textEvent(profileOf(owner.author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";

    await router.handle(
      callbackEvent(profileOf(stranger.author), editConfirmCallback(editId), "cb-foreign"),
    );
    expect(messaging.lastMessage()?.text).toBe(EDIT_NOT_FOUND);
    expect(await chapterText(owner.chapterId)).toBe(CHAPTER_TEXT);
    expect(await chapterText(stranger.chapterId)).toBe("Чужой текст.");
    expect((await editRows())[0]?.status).toBe("proposed");

    // Подделанный callback: невалидный UUID — устаревшая кнопка, без действий.
    await router.handle(
      callbackEvent(profileOf(stranger.author), "edit:confirm:not-a-uuid", "cb-forged"),
    );
    expect(messaging.lastMessage()?.text).toBe(CALLBACK_OUTDATED);
    expect((await editRows())[0]?.status).toBe("proposed");
  });

  it("без активной главы бот просит выбрать её и не строит план", async () => {
    const { author, chapterId } = await seed(970_108);
    const rows = await app.database.pool.query<{ book_id: string }>(
      "select book_id from chapters where id = $1",
      [chapterId],
    );
    const bookId = rows.rows[0]?.book_id ?? "";
    await app.repositories.chapters.setActiveChapterId(author.id, bookId, null);

    const asr = createFakeAsr();
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }]),
    );
    const router = buildRouter({ asr, llm });

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    expect(messaging.lastMessage()?.text).toBe(NO_ACTIVE_CHAPTER);
    expect(await editRows()).toHaveLength(0);

    // Голосовая инструкция в режиме правки тоже просит выбрать главу.
    await router.handle(textEvent(profileOf(author), "/edit"));
    await router.handle(voiceEvent(profileOf(author)));
    expect(messaging.lastMessage()?.text).toBe(NO_ACTIVE_CHAPTER);
    expect(asr.calls).toHaveLength(0);
    expect(await editRows()).toHaveLength(0);
  });

  it("невалидный план даёт понятное сообщение и не меняет главу", async () => {
    const { author, chapterId } = await seed(970_111);
    const failing: LlmPort = {
      async formatTranscript(rawText) {
        return rawText;
      },
      async planEdit() {
        throw new PlanningError("invalid-schema");
      },
    };
    const router = buildRouter({ llm: failing });

    await router.handle(textEvent(profileOf(author), "/edit сократи абзац"));

    expect(messaging.lastMessage()?.text).toBe(EDIT_PLAN_INAPPLICABLE);
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    expect(await editRows()).toHaveLength(0);
  });

  it("предпросмотр укладывается в лимит сообщения Telegram", async () => {
    const { author } = await seed(970_109);
    const operations: EditOperation[] = Array.from({ length: 20 }, () => ({
      type: "shorten_paragraph" as const,
      paragraphIndex: 0,
      text: "Слово ".repeat(60).trim(),
    }));
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan(operations, "Очень длинный план"),
    );
    const router = buildRouter({ llm });

    await router.handle(textEvent(profileOf(author), "/edit сократи абзац"));
    const message = messaging.lastMessage();
    if (message === undefined) {
      throw new Error("сообщение не отправлено");
    }

    expect(message.text.length).toBeLessThanOrEqual(4096);
    expect(message.text).toContain("Очень длинный план");
    expect(message.text).toContain("Что изменится:");
    expect(message.text).toContain("• Абзац 1:");
    // Часть операций не влезла: предпросмотр сокращён, а не обрезан посередине.
    expect(message.text).toContain("• …");
  });

  it("ошибка ASR сбрасывает режим: следующее голосовое снова диктовка", async () => {
    const { author, chapterId } = await seed(970_110);
    let calls = 0;
    const asr = createFakeAsr(async () => {
      calls += 1;
      if (calls === 1) {
        throw new TranscriptionError("providers-unavailable");
      }
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const llm = createFakeLlm(
      async () => "Текст диктовки.",
      async () => modelPlan([{ type: "delete_last" }]),
    );
    const router = buildRouter({ asr, llm });

    await router.handle(textEvent(profileOf(author), "/edit"));
    await router.handle(voiceEvent(profileOf(author)));
    expect(messaging.lastMessage()?.text).toBe(transcriptionFailedText(24));
    expect(await editRows()).toHaveLength(0);

    // Режим уже сброшен: голосовое обрабатывается как диктовка.
    await router.handle(voiceEvent(profileOf(author), "voice-2"));
    expect(await chapterText(chapterId)).toBe(`${CHAPTER_TEXT}\n\nТекст диктовки.`);
    expect(await editRows()).toHaveLength(0);
    expect(messaging.lastMessage()?.text).toContain(
      dictationSavedText("Глава 1", 2),
    );
  });

  it("`/undo` отменяет последнюю применённую правку, повтор сообщает «нечего отменять»", async () => {
    const { author, chapterId } = await seed(970_112);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });
    const afterDelete = ["Первый абзац.", "Второй абзац."].join("\n\n");

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";
    await router.handle(
      callbackEvent(profileOf(author), editConfirmCallback(editId), "cb-confirm"),
    );
    expect(await chapterText(chapterId)).toBe(afterDelete);
    expect((await editRows())[0]?.status).toBe("applied");

    // `/structure` показывает объём по актуальному тексту после применения.
    await router.handle(textEvent(profileOf(author), "/structure"));
    expect(messaging.lastMessage()?.text).toContain(wordsLabel(countWords(afterDelete)));

    await router.handle(textEvent(profileOf(author), "/undo"));
    expect(messaging.lastMessage()?.text).toBe(
      editUndoneText("Глава 1", countWords(CHAPTER_TEXT)),
    );
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    const undone = (await editRows())[0];
    expect(undone?.status).toBe("undone");
    expect(undone?.undone_at).not.toBeNull();

    // После отмены структура пересчитывает объём по восстановленному тексту.
    await router.handle(textEvent(profileOf(author), "/structure"));
    expect(messaging.lastMessage()?.text).toContain(wordsLabel(countWords(CHAPTER_TEXT)));

    // Повторный /undo не откатывает ничего и не меняет текст.
    await router.handle(textEvent(profileOf(author), "/undo"));
    expect(messaging.lastMessage()?.text).toBe(EDIT_NOTHING_TO_UNDO);
    expect(await chapterText(chapterId)).toBe(CHAPTER_TEXT);
    expect((await editRows())[0]?.status).toBe("undone");
  });

  it("повторное подтверждение сообщает «правка уже применена» и не меняет текст", async () => {
    const { author, chapterId } = await seed(970_113);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });
    const afterDelete = ["Первый абзац.", "Второй абзац."].join("\n\n");

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";
    await router.handle(callbackEvent(profileOf(author), editConfirmCallback(editId)));
    expect(await chapterText(chapterId)).toBe(afterDelete);

    // Второе нажатие «Подтвердить»: текст не переписывается.
    await router.handle(
      callbackEvent(profileOf(author), editConfirmCallback(editId), "cb-confirm-2"),
    );
    expect(messaging.lastMessage()?.text).toBe(editAlreadyDecidedText("applied"));
    expect(await chapterText(chapterId)).toBe(afterDelete);
    expect((await editRows())[0]?.status).toBe("applied");

    // Даже если после правки пришла диктовка, повтор не применяет план к ней.
    await app.repositories.chapters.appendText(author.id, chapterId, "Новый абзац.");
    const changed = `${afterDelete}\n\nНовый абзац.`;
    await router.handle(
      callbackEvent(profileOf(author), editConfirmCallback(editId), "cb-confirm-3"),
    );
    expect(messaging.lastMessage()?.text).toBe(editAlreadyDecidedText("applied"));
    expect(await chapterText(chapterId)).toBe(changed);
  });

  it("`/undo` не перезаписывает текст, изменившийся после правки", async () => {
    const { author, chapterId } = await seed(970_114);
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });
    const afterDelete = ["Первый абзац.", "Второй абзац."].join("\n\n");

    await router.handle(textEvent(profileOf(author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";
    await router.handle(callbackEvent(profileOf(author), editConfirmCallback(editId)));
    expect(await chapterText(chapterId)).toBe(afterDelete);

    await app.repositories.chapters.appendText(author.id, chapterId, "Новый абзац.");
    const changed = `${afterDelete}\n\nНовый абзац.`;

    await router.handle(textEvent(profileOf(author), "/undo"));
    expect(messaging.lastMessage()?.text).toBe(EDIT_UNDO_CHAPTER_CHANGED);
    expect(await chapterText(chapterId)).toBe(changed);
    expect((await editRows())[0]?.status).toBe("applied");
  });

  it("справка упоминает /undo, а подделанный callback отмены ничего не меняет", async () => {
    const owner = await seed(970_115);
    const stranger = await seed(970_116, "Чужой текст.");
    const llm = createFakeLlm(
      async (text) => text,
      async () => modelPlan([{ type: "delete_last" }], "Удалить последний абзац"),
    );
    const router = buildRouter({ llm });

    await router.handle(textEvent(profileOf(owner.author), "/help"));
    expect(messaging.lastMessage()?.text).toContain("/undo");

    await router.handle(textEvent(profileOf(owner.author), "/edit удали последнее"));
    const editId = (await editRows())[0]?.id ?? "";
    await router.handle(callbackEvent(profileOf(owner.author), editConfirmCallback(editId)));
    const afterDelete = ["Первый абзац.", "Второй абзац."].join("\n\n");

    // Чужой автор с валидным, но чужим edit_id: данных не видит и не меняет.
    await router.handle(
      callbackEvent(profileOf(stranger.author), editCancelCallback(editId), "cb-forged"),
    );
    expect(messaging.lastMessage()?.text).toBe(EDIT_NOT_FOUND);
    expect(await chapterText(owner.chapterId)).toBe(afterDelete);
    expect(await chapterText(stranger.chapterId)).toBe("Чужой текст.");
    expect((await editRows())[0]?.status).toBe("applied");
  });
});
