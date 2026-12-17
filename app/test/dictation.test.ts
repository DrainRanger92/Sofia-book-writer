import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIO_UNAVAILABLE,
  DICTATION_BUSY,
  OPEN_TMA_BUTTON,
} from "../src/adapters/telegram/texts.js";
import { appendFragment } from "../src/domain/dictation.js";
import { PlanningError, TranscriptionError } from "../src/domain/errors.js";
import type { Author, AuthorProfile, Book, Chapter, IncomingEvent } from "../src/domain/types.js";
import type { AsrPort } from "../src/ports/asr.js";
import type { LlmPort } from "../src/ports/llm.js";
import type { AudioService } from "../src/services/audio.js";
import type { DictationService } from "../src/services/dictation.js";
import { createRouter, type Router } from "../src/services/router.js";
import {
  createFakeAsr,
  createFakeLlm,
  createTestDictation,
  type TestDictation,
} from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 930_001;
const TMA_URL = "https://tma.example.com";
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

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function voiceEvent(author: AuthorProfile): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: {
      fileId: "voice-1",
      durationSec: 45,
      mimeType: "audio/ogg",
      fileSizeBytes: AUDIO_BYTES.byteLength,
    },
    callback: null,
  };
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

describe("сценарий диктовки (T-009)", () => {
  let app: TestApp;
  let messaging: FakeMessagingPort;
  let logger: ReturnType<typeof createCapturingLogger>;
  let nowMs: number;

  /** Управляемые часы: метрики шагов проверяются точными значениями. */
  const clockMs = (): number => nowMs;

  interface Harness {
    router: Router;
    dictation: DictationService;
  }

  function buildRouter(asr: AsrPort, llm: LlmPort): Harness {
    const dictation: TestDictation = createTestDictation({
      app,
      messaging,
      logger,
      asr,
      llm,
      clockMs,
    });
    const router = createRouter({
      authors: app.authors,
      dictation: dictation.service,
      messaging,
      logger,
      tmaPublicUrl: TMA_URL,
    });
    return { router, dictation: dictation.service };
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
    messaging = createFakeMessagingPort({
      // Скачивание занимает 40 мс управляемых часов: метрика шага отдельная.
      download: async () => {
        nowMs += 40;
        return { data: AUDIO_BYTES, mimeType: "audio/ogg" };
      },
    });
    logger = createCapturingLogger();
    nowMs = 0;
  });

  afterEach(async () => {
    await app.close();
  });

  it("голосовое: ASR → форматирование → конец активной главы, фрагмент и метрики", async () => {
    const { author, chapter } = await seed(930_101);
    const asr = createFakeAsr(async () => {
      nowMs += 120;
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const llm = createFakeLlm(async () => {
      nowMs += 300;
      return "  Второй абзац.  ";
    });
    const { router } = buildRouter(asr, llm);

    await router.handle(voiceEvent(profileOf(author)));

    // Текст лёг в конец активной главы через пустую строку.
    expect(await chapterText(author.id)).toBe("Первый абзац.\n\nВторой абзац.");
    // Фрагмент с источником voice, моделью ASR и ссылкой на аудио.
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toHaveLength(1);
    const fragment = fragments[0];
    if (fragment === undefined) {
      throw new Error("фрагмент не создан");
    }
    expect(fragment.source).toBe("voice");
    expect(fragment.text).toBe("Второй абзац.");
    expect(fragment.asr_model).toBe("fake-asr");
    expect(fragment.audio_file_id).not.toBeNull();

    // Метрики: download_ms, asr_ms, llm_ms и total_ms в целых миллисекундах.
    const runs = await runsOf(author.id);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    if (run === undefined) {
      throw new Error("метрики не записаны");
    }
    expect(run.status).toBe("ok");
    expect(Number(run.download_ms)).toBe(40);
    expect(Number(run.asr_ms)).toBe(120);
    expect(Number(run.llm_ms)).toBe(300);
    expect(Number(run.total_ms)).toBe(460);
    expect(run.audio_file_id).toBe(fragment.audio_file_id);

    // Ответ: название главы и число добавленных слов, кнопка в TMA.
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain("«Глава 1»");
    expect(reply).toContain("2 слова");
    expect((messaging.lastMessage()?.keyboard ?? []).flat()).toEqual([
      { text: OPEN_TMA_BUTTON, webAppUrl: TMA_URL },
    ]);

    // Текст виден в структуре книги (экспорт проверяется в T-012).
    const structure = await app.chapters.getStructure(author.id);
    expect(structure?.chapters[0]?.wordCount).toBe(4);
    expect(structure?.totalWords).toBe(4);

    // ASR получил байты сохранённого файла и MIME, а аудио автору не ушло.
    expect(asr.calls).toHaveLength(1);
    expect(asr.calls[0]?.data).toEqual(AUDIO_BYTES);
    expect(asr.calls[0]?.mimeType).toBe("audio/ogg");
    expect(messaging.documents).toEqual([]);

    // В логах нет ни текста рукописи/расшифровки, ни содержимого аудио.
    const logDump = JSON.stringify(logger.entries);
    expect(logDump).not.toContain(AUDIO_MARKER);
    expect(logDump).not.toContain("Первый абзац");
    expect(logDump).not.toContain("Второй абзац");
    expect(logDump).not.toContain("сырая расшифровка");
    expect(logDump).toContain('"status":"ok"');
  });

  it("текст: LLM-нормализация, фрагмент source=text и метрики без ASR", async () => {
    const { author, chapter } = await seed(930_102);
    const llm = createFakeLlm(async (raw) => {
      nowMs += 150;
      return raw.replace(/\s+/gu, " ").trim();
    });
    const { dictation } = buildRouter(createFakeAsr(), llm);

    // Текстовая диктовка боту больше недоступна (T-017), но сервис TMA
    // по-прежнему нормализует текст тем же путём.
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
    // ASR для текста не вызывается.
    expect(llm.formatted).toEqual(["  второй   абзац "]);
  });

  it("ошибка ASR: понятное сообщение, глава не меняется, статус asr-error", async () => {
    const { author, chapter } = await seed(930_103);
    const asr = createFakeAsr(async () => {
      nowMs += 80;
      throw new TranscriptionError("providers-unavailable");
    });
    const llm = createFakeLlm();
    const { router } = buildRouter(asr, llm);

    await router.handle(voiceEvent(profileOf(author)));

    expect(await chapterText(author.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);
    // LLM не вызывался: расшифровки нет.
    expect(llm.formatted).toEqual([]);

    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("asr-error");
    expect(Number(runs[0]?.asr_ms)).toBe(80);
    expect(runs[0]?.llm_ms).toBeNull();

    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain("Не удалось расшифровать голосовое");
    expect(reply).toContain("хранится 24 ч");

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
    const dictation = createTestDictation({
      app,
      messaging,
      logger,
      asr,
      llm,
      audio,
      clockMs,
    });
    const router = createRouter({
      authors: app.authors,
      dictation: dictation.service,
      messaging,
      logger,
      tmaPublicUrl: TMA_URL,
    });

    await router.handle(voiceEvent(profileOf(author)));

    // Истёкшее аудио не передаётся ни в ASR, ни в LLM, глава не меняется.
    expect(asr.calls).toHaveLength(0);
    expect(llm.formatted).toHaveLength(0);
    expect(await chapterText(author.id)).toBe("Первый абзац.");
    expect(messaging.lastMessage()?.text).toBe(AUDIO_UNAVAILABLE);
    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("asr-error");
    expect(runs[0]?.asr_ms).toBeNull();
  });

  it("ошибка LLM: понятное сообщение, глава и фрагменты не меняются, статус llm-error", async () => {
    const { author, chapter } = await seed(930_104);
    const asr = createFakeAsr(async () => {
      nowMs += 60;
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const llm = createFakeLlm(async () => {
      nowMs += 40;
      throw new PlanningError("timeout");
    });
    const { router } = buildRouter(asr, llm);

    await router.handle(voiceEvent(profileOf(author)));

    expect(await chapterText(author.id)).toBe("Первый абзац.");
    expect(await fragmentsOf(chapter.id)).toHaveLength(0);

    const runs = await runsOf(author.id);
    expect(runs[0]?.status).toBe("llm-error");
    expect(Number(runs[0]?.asr_ms)).toBe(60);
    expect(Number(runs[0]?.llm_ms)).toBe(40);

    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain("сервис форматирования недоступен");
    expect(reply).toContain("Глава не изменилась");
  });

  it("на автора одна диктовка: второе голосовое получает «дождитесь окончания»", async () => {
    const { author, chapter } = await seed(930_105);
    let releaseAsr: () => void = () => undefined;
    const asrGate = new Promise<void>((resolve) => {
      releaseAsr = resolve;
    });
    let signalAsrStarted: () => void = () => undefined;
    const asrStarted = new Promise<void>((resolve) => {
      signalAsrStarted = resolve;
    });
    const asr = createFakeAsr(async () => {
      signalAsrStarted();
      await asrGate;
      return { text: "сырая расшифровка", model: "fake-asr" };
    });
    const llm = createFakeLlm(async () => "Первый вариант.");
    const { router } = buildRouter(asr, llm);

    const first = router.handle(voiceEvent(profileOf(author)));
    await asrStarted;
    // Пока первая диктовка в ASR, второе сообщение не обрабатывается.
    await router.handle(voiceEvent(profileOf(author)));
    expect(messaging.lastMessage()?.text).toBe(DICTATION_BUSY);

    releaseAsr();
    await first;

    // Текст первой диктовки не перемешался со вторым сообщением.
    expect(await chapterText(author.id)).toBe("Первый абзац.\n\nПервый вариант.");
    expect(llm.formatted).toEqual(["сырая расшифровка"]);
    const fragments = await fragmentsOf(chapter.id);
    expect(fragments).toHaveLength(1);
    expect(fragments[0]?.source).toBe("voice");
    // Второе сообщение не создало ни фрагмента, ни прогона.
    expect(await runsOf(author.id)).toHaveLength(1);
  });

  it("без активной главы голосовое откладывается, бот ведёт в TMA", async () => {
    const author = await createAuthor(app, 930_106);
    const llm = createFakeLlm(async () => "Текст без главы.");
    const { dictation } = buildRouter(createFakeAsr(), llm);

    // Текст из TMA идёт тем же сервисом: без активной главы он откладывается.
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
    const { dictation } = buildRouter(createFakeAsr(), llm);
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
    const strangerHarness = buildRouter(
      createFakeAsr(),
      createFakeLlm(async () => "Чужой текст."),
    );
    await strangerHarness.dictation.handleText(stranger.author, "Чужой текст.");

    expect(await chapterText(author.id)).toBe(
      "Текст первой книги.\n\nНовая диктовка.",
    );
    expect(await chapterText(stranger.author.id)).toBe(
      "Текст чужой книги.\n\nЧужой текст.",
    );
    expect(await fragmentsOf(firstChapter.id)).toHaveLength(1);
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
    const { dictation } = buildRouter(asr, llm);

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
});
