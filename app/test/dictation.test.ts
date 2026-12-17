import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFragment } from "../src/domain/dictation.js";
import { PlanningError, TranscriptionError } from "../src/domain/errors.js";
import type { Author, Book, Chapter } from "../src/domain/types.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { AudioService } from "../src/services/audio.js";
import type { DictationService } from "../src/services/dictation.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
} from "./helpers/dictation.js";
import { createCapturingLogger } from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const AUDIO_MARKER = "SECRET-AUDIO-BYTES";
const AUDIO_BYTES = new TextEncoder().encode(AUDIO_MARKER);

interface FragmentRow {
  id: string;
  chapter_id: string;
  source: string;
  text: string;
  asr_model: string | null;
  audio_file_id: string | null;
}

interface RunRow {
  id: string;
  author_id: string;
  audio_file_id: string | null;
  download_ms: number | string | null;
  asr_ms: number | string | null;
  llm_ms: number | string | null;
  total_ms: number | string;
  status: string;
}

describe("диктовка: склейка фрагментов", () => {
  it("добавляет текст в конец главы через пустую строку", () => {
    expect(appendFragment("Первый абзац.", "Второй абзац.")).toBe(
      "Первый абзац.\n\nВторой абзац.",
    );
    // Пустая глава принимает фрагмент без ведущих переводов строки.
    expect(appendFragment("", "Первый абзац.")).toBe("Первый абзац.");
    expect(appendFragment("   ", "Первый абзац.")).toBe("Первый абзац.");
    // Пробелы по краям не создают лишних пустых строк.
    expect(appendFragment("Первый абзац.\n\n", "  Второй.  ")).toBe(
      "Первый абзац.\n\nВторой.",
    );
    // Пустой фрагмент ничего не меняет.
    expect(appendFragment("Текст.", "   ")).toBe("Текст.");
  });
});

describe("сценарий диктовки TMA (T-009, 007/T-005, 007/T-007)", () => {
  let app: TestApp;
  let logger: ReturnType<typeof createCapturingLogger>;
  let nowMs: number;

  /** Управляемые часы: метрики шагов проверяются точными значениями. */
  const clockMs = (): number => nowMs;

  function buildDictation(
    asr: AsrPort = createFakeAsr(),
    llm: LlmPort = createFakeLlm(),
    audio?: AudioService,
  ): DictationService {
    return createTestDictation({
      app,
      logger,
      asr,
      llm,
      clockMs,
      ...(audio === undefined ? {} : { audio }),
    }).service;
  }

  interface Seeded {
    author: Author;
    book: Book;
    chapter: Chapter;
  }

  /** Автор с активной книгой и активной главой; текст главы — `seedText`. */
  async function seed(
    telegramId: number,
    seedText = "Первый абзац.",
  ): Promise<Seeded> {
    const author = await createAuthor(app, telegramId);
    const book = await app.books.createBook(author.id, "Роман");
    const added = await app.chapters.addChapter(author.id, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error("глава не создана");
    }
    await app.repositories.chapters.appendText(
      author.id,
      added.chapter.id,
      seedText,
    );
    return { author, book, chapter: added.chapter };
  }

  async function chapterText(authorId: string): Promise<string> {
    const chapter = await app.chapters.getActiveChapter(authorId);
    return chapter?.text ?? "";
  }

  async function fragmentsOf(chapterId: string): Promise<FragmentRow[]> {
    const result = await app.database.pool.query<FragmentRow>(
      "select id, chapter_id, source, text, asr_model, audio_file_id from fragments where chapter_id = $1 order by created_at asc",
      [chapterId],
    );
    return result.rows;
  }

  async function runsOf(authorId: string): Promise<RunRow[]> {
    const result = await app.database.pool.query<RunRow>(
      "select id, author_id, audio_file_id, download_ms, asr_ms, llm_ms, total_ms, status from dictation_runs where author_id = $1 order by created_at asc",
      [authorId],
    );
    return result.rows;
  }

  beforeEach(async () => {
    app = await createTestApp();
    logger = createCapturingLogger();
    nowMs = 0;
  });

  afterEach(async () => {
    await app.close();
  });

  it("голос TMA: handleAudio сохраняет ASR-текст без LLM и не меняет главу", async () => {
    const { author, book, chapter } = await seed(930_109, "Исходный текст.");
    const asr = createFakeAsr(async () => ({
      text: "распознанная речь",
      model: "fake-asr",
    }));
    const llm = createFakeLlm(async () => {
      throw new Error("LLM не должен вызываться для голоса TMA");
    });
    const dictation = buildDictation(asr, llm);
    nowMs = 0;

    const result = await dictation.handleAudio(author, {
      data: new Uint8Array([1, 2, 3]),
      mimeType: "audio/webm",
      durationSec: 15,
      uploadMs: 7,
    });

    expect(result.kind).toBe("recognized");
    if (result.kind !== "recognized") {
      throw new Error("ожидался recognized");
    }
    expect(result.text.rawText).toBe("распознанная речь");
    expect(result.text.state).toBe("unconfirmed");
    expect(result.text.formatStatus).toBe("idle");
    expect(result.text.targetBookId).toBe(book.id);
    expect(result.text.targetChapterId).toBe(chapter.id);
    expect(result.target).toMatchObject({
      bookId: book.id,
      chapterId: chapter.id,
      chapterTitle: "Глава 1",
    });
    // LLM не вызывался, глава и журнал фрагментов не тронуты, pending пуст.
    expect(llm.formatted).toEqual([]);
    expect(await chapterText(author.id)).toBe("Исходный текст.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    const pendingRows = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from pending_dictations where author_id = $1",
      [author.id],
    );
    expect(pendingRows.rows[0]?.n).toBe(0);

    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("recognized");
    expect(runs[0]?.asr_ms).not.toBeNull();
    expect(runs[0]?.llm_ms).toBeNull();
    expect(Number(runs[0]?.download_ms)).toBe(7);
  });

  it("текст: LLM-нормализация, фрагмент source=text и метрики без ASR", async () => {
    const { author, chapter } = await seed(930_102);
    const llm = createFakeLlm(async (raw) => {
      nowMs += 150;
      return raw.replace(/\s+/gu, " ").trim();
    });
    const dictation = buildDictation(createFakeAsr(), llm);

    await dictation.handleText(author, "  второй   абзац ");

    expect(await chapterText(author.id)).toBe("Первый абзац.\n\nвторой абзац");
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]?.source).toBe("text");
    expect(fragments[0]?.asr_model).toBeNull();
    expect(fragments[0]?.audio_file_id).toBeNull();

    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("ok");
    expect(runs[0]?.download_ms).toBeNull();
    expect(runs[0]?.asr_ms).toBeNull();
    expect(Number(runs[0]?.llm_ms)).toBe(150);
    expect(Number(runs[0]?.total_ms)).toBe(150);
    expect(llm.formatted).toEqual(["  второй   абзац "]);
    expect(jsonLogsWithoutText("второй абзац")).toBe(true);
  });

  it("ошибка ASR голоса TMA: asr-failed, глава не меняется, статус asr-error", async () => {
    const { author, chapter } = await seed(930_103);
    const asr = createFakeAsr(async () => {
      nowMs += 80;
      throw new TranscriptionError("providers-unavailable");
    });
    const llm = createFakeLlm();
    const dictation = buildDictation(asr, llm);

    const result = await dictation.handleAudio(author, {
      data: AUDIO_BYTES,
      mimeType: "audio/ogg",
      durationSec: 30,
      uploadMs: 40,
    });

    expect(result).toEqual({ kind: "asr-failed", ttlHours: 24 });
    expect(await chapterText(author.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    expect(llm.formatted).toEqual([]);

    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("asr-error");
    expect(Number(runs[0]?.asr_ms)).toBe(80);
    expect(runs[0]?.llm_ms).toBeNull();

    // Аудио сохранено и доступно до TTL: автор может повторить попытку.
    const audio = await app.database.pool.query<{ id: string }>(
      "select id from audio_files where author_id = $1",
      [author.id],
    );
    expect(audio.rows).toHaveLength(1);
    expect(audio.rows[0]?.id).toBe(runs[0]?.audio_file_id);
  });

  it("недоступное аудио не уходит в ASR: audio-unavailable без вызова провайдеров", async () => {
    const { author } = await seed(930_109);
    const asr = createFakeAsr();
    const llm = createFakeLlm();
    const audio: AudioService = {
      getForTranscription: async () => ({ kind: "unavailable", reason: "expired" }),
    };
    const dictation = buildDictation(asr, llm, audio);

    const result = await dictation.handleAudio(author, {
      data: AUDIO_BYTES,
      mimeType: "audio/ogg",
      durationSec: 30,
      uploadMs: 10,
    });

    // Истёкшее аудио не передаётся ни в ASR, ни в LLM, глава не меняется.
    expect(result).toEqual({
      kind: "audio-unavailable",
      reason: "expired",
    });
    expect(asr.calls).toHaveLength(0);
    expect(llm.formatted).toHaveLength(0);
    expect(await chapterText(author.id)).toBe("Первый абзац.");
    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("asr-error");
    expect(runs[0]?.asr_ms).toBeNull();
  });

  it("ошибка LLM текста: llm-failed, глава и фрагменты не меняются, статус llm-error", async () => {
    const { author, chapter } = await seed(930_104);
    const llm = createFakeLlm(async () => {
      nowMs += 40;
      throw new PlanningError("timeout");
    });
    const dictation = buildDictation(createFakeAsr(), llm);

    const result = await dictation.handleText(author, "Новый абзац.");

    expect(result).toEqual({ kind: "llm-failed" });
    expect(await chapterText(author.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);

    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("llm-error");
    expect(Number(runs[0]?.llm_ms)).toBe(40);
  });

  it("на автора одна диктовка: второе сообщение получает busy", async () => {
    const { author, chapter } = await seed(930_105);
    let releaseLlm: () => void = () => undefined;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    let signalLlmStarted: () => void = () => undefined;
    const llmStarted = new Promise<void>((resolve) => {
      signalLlmStarted = resolve;
    });
    const llm = createFakeLlm(async () => {
      signalLlmStarted();
      await llmGate;
      return "Первый вариант.";
    });
    const dictation = buildDictation(createFakeAsr(), llm);

    const first = dictation.handleText(author, "первый текст");
    await llmStarted;
    // Пока первая диктовка обрабатывается, вторая не принимается.
    const second = await dictation.handleText(author, "второй текст");
    expect(second).toEqual({ kind: "busy" });

    releaseLlm();
    const firstResult = await first;
    expect(firstResult.kind).toBe("saved");

    // Текст первой диктовки не перемешался со вторым сообщением.
    expect(await chapterText(author.id)).toBe("Первый абзац.\n\nПервый вариант.");
    expect(llm.formatted).toEqual(["первый текст"]);
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]?.source).toBe("text");
    // Второе сообщение не создало ни фрагмента, ни прогона.
    expect(await runsOf(author.id)).toHaveLength(1);
    expect(jsonLogsWithoutText("второй текст")).toBe(true);
  });

  it("без активной главы текст откладывается до выбора в TMA", async () => {
    const author = await createAuthor(app, 930_106);
    const llm = createFakeLlm(async () => "Текст без главы.");
    const dictation = buildDictation(createFakeAsr(), llm);

    await dictation.handleText(author, "Текст без главы.");

    // Текст прошёл нормализацию и сохранён в pending_dictations, а не потерян.
    expect(llm.formatted).toEqual(["Текст без главы."]);

    const pendingRows = await app.database.pool.query<{ text: string }>(
      "select text from pending_dictations where author_id = $1",
      [author.id],
    );
    expect(pendingRows.rows).toEqual([{ text: "Текст без главы." }]);

    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("no-active-chapter");
    expect(runs[0]?.asr_ms).toBeNull();
    expect(Number(runs[0]?.llm_ms)).toBe(0);
  });

  it("текст попадает только в активную главу владельца", async () => {
    const { author, book: firstBook, chapter: firstChapter } = await seed(
      930_107,
      "Текст первой книги.",
    );
    // Вторая книга и её глава становятся активными.
    await app.books.createBook(author.id, "Вторая");
    const secondAdded = await app.chapters.addChapter(author.id, {
      title: "Глава 2",
    });
    if (secondAdded.kind !== "created") {
      throw new Error("глава не создана");
    }
    await app.repositories.chapters.appendText(
      author.id,
      secondAdded.chapter.id,
      "Текст второй книги.",
    );
    // Возвращаем активной первую книгу: вторая остаётся неактивной.
    await app.books.switchActiveBook(author.id, firstBook.id);
    await app.chapters.setActiveChapter(author.id, firstChapter.id);

    const llm = createFakeLlm(async (raw) => raw.trim());
    const dictation = buildDictation(createFakeAsr(), llm);
    await dictation.handleText(author, "Новая диктовка.");

    expect(await chapterText(author.id)).toBe(
      "Текст первой книги.\n\nНовая диктовка.",
    );
    const secondChapter = await app.repositories.chapters.findById(
      author.id,
      secondAdded.chapter.id,
    );
    expect(secondChapter?.text).toBe("Текст второй книги.");
    expect(await fragmentsOf(secondAdded.chapter.id)).toHaveLength(0);

    // Чужой автор текст в главу владельца не добавляет.
    const stranger = await seed(930_108, "Текст чужой книги.");
    const strangerDictation = buildDictation(
      createFakeAsr(),
      createFakeLlm(async () => "Чужой текст."),
    );
    await strangerDictation.handleText(stranger.author, "Чужой текст.");

    expect(await chapterText(author.id)).toBe(
      "Текст первой книги.\n\nНовая диктовка.",
    );
    expect(await chapterText(stranger.author.id)).toBe(
      "Текст чужой книги.\n\nЧужой текст.",
    );
    expect(await fragmentsOf(firstChapter.id)).toHaveLength(1);
  });

  /** В логи не попадают ни текст рукописи, ни расшифровка, ни содержимое аудио. */
  function jsonLogsWithoutText(secret: string): boolean {
    const dump = JSON.stringify(logger.entries);
    return (
      !dump.includes(secret) &&
      !dump.includes("Первый абзац") &&
      !dump.includes(AUDIO_MARKER)
    );
  }
});
