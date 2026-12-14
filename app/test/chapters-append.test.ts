import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChapterRepository } from "../src/db/repositories/chapters.js";
import type { QueryRow, Queryable } from "../src/db/query.js";
import { ChapterBusyError, NotFoundError } from "../src/domain/errors.js";
import { countWords } from "../src/domain/word-count.js";
import type { Author, Chapter } from "../src/domain/types.js";
import { CHAPTER_BUSY_MESSAGE, describeHttpError } from "../src/http/api/errors.js";
import { createChapterService, type ChapterService } from "../src/services/chapters.js";
import { createTestDictation } from "./helpers/dictation.js";
import { createFakeMessagingPort, createSilentLogger } from "./helpers/messaging.js";
import {
  createAuthor,
  createTestApp,
  type TestApp,
  type TestServices,
} from "./helpers/services.js";

/**
 * Дописывание главы: склейка `appendFragment` и защита от потери текста.
 *
 * `pg-mem` выполняет запросы последовательно и не умеет настоящие блокировки,
 * поэтому здесь доказывается только CAS: текст для записи не берётся из
 * чтения, сделанного до ожидания, а при 0 обновлённых строк операция
 * перечитывает главу. Реальную блокировку под конкуренцией доказывает opt-in
 * тест `chapter-append-live.test.ts` под `TEST_DATABASE_URL`.
 */
describe("дописывание главы (CAS и семантика appendFragment)", () => {
  let app: TestApp;
  let author: Author;
  let chapter: Chapter;

  beforeEach(async () => {
    app = await createTestApp();
    author = await createAuthor(app, 320_001);
    await app.books.createBook(author.id, "Книга");
    const added = await app.chapters.addChapter(author.id, { title: "Глава" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    chapter = added.chapter;
  });

  afterEach(async () => {
    await app.close();
  });

  async function setText(text: string): Promise<void> {
    await app.database.pool.query("update chapters set text = $1 where id = $2", [
      text,
      chapter.id,
    ]);
  }

  async function storedText(): Promise<string | null> {
    const row = await app.repositories.chapters.findById(author.id, chapter.id);
    return row?.text ?? null;
  }

  async function setUpdatedAt(value: Date): Promise<void> {
    await app.database.pool.query("update chapters set updated_at = $1 where id = $2", [
      value,
      chapter.id,
    ]);
  }

  async function storedUpdatedAt(): Promise<number> {
    const result = await app.database.pool.query<{ updated_at: Date | string }>(
      "select updated_at from chapters where id = $1",
      [chapter.id],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error("глава исчезла");
    }
    return new Date(row.updated_at).getTime();
  }

  it("пустая и пробельная глава принимает фрагмент без ведущих переводов строки", async () => {
    const first = await app.chapters.appendToChapter(
      author.id,
      chapter.id,
      "  Первый абзац.  ",
    );
    expect(first.text).toBe("Первый абзац.");
    expect(await storedText()).toBe("Первый абзац.");

    await setText("   \n\n  ");
    const second = await app.chapters.appendToChapter(author.id, chapter.id, "Второй абзац.");
    expect(second.text).toBe("Второй абзац.");
    expect(await storedText()).toBe("Второй абзац.");
  });

  it("хвостовые пробелы и переводы строк дают ровно один разделитель `\\n\\n`", async () => {
    await setText("Первый абзац.  \n\n\n");

    const updated = await app.chapters.appendToChapter(
      author.id,
      chapter.id,
      "\n  Второй абзац.  \n",
    );

    expect(updated.text).toBe("Первый абзац.\n\nВторой абзац.");
    expect(updated.text.match(/\n\n/gu)).toHaveLength(1);
    expect(updated.text.endsWith("Второй абзац.")).toBe(true);
    expect(await storedText()).toBe(updated.text);
  });

  it("результат appendToChapter содержит новый текст и объём главы", async () => {
    await setText("Первый абзац.");

    const updated = await app.chapters.appendToChapter(
      author.id,
      chapter.id,
      "Добавленный фрагмент.",
    );

    expect(updated.id).toBe(chapter.id);
    expect(updated.text).toBe("Первый абзац.\n\nДобавленный фрагмент.");
    // Объём считается по каноническому тексту главы, как в структуре и DTO.
    expect(countWords(updated.text)).toBe(4);
    expect(await storedText()).toBe(updated.text);
  });

  it("пустой фрагмент не меняет текст главы", async () => {
    await setText("Текст главы.");

    const updated = await app.chapters.appendToChapter(author.id, chapter.id, "   \n ");

    expect(updated.text).toBe("Текст главы.");
    expect(await storedText()).toBe("Текст главы.");
  });

  it("пустой фрагмент не двигает updated_at: содержимое не изменилось", async () => {
    await setText("Текст главы.");
    const old = new Date("2026-01-01T00:00:00.000Z");
    await setUpdatedAt(old);

    const updated = await app.chapters.appendToChapter(author.id, chapter.id, " \n\t ");

    expect(updated.text).toBe("Текст главы.");
    // `updated_at` означает «изменилось содержимое»: пустая запись его не двигает.
    expect(updated.updatedAt.getTime()).toBe(old.getTime());
    expect(await storedUpdatedAt()).toBe(old.getTime());
  });

  it("чужая и удалённая глава не меняют данные и дают null/NotFoundError", async () => {
    const stranger = await createAuthor(app, 320_002, "stranger");
    await setText("Текст владельца.");
    const before = await storedText();

    expect(await app.repositories.chapters.appendText(stranger.id, chapter.id, "Взлом.")).toBeNull();
    await expect(
      app.chapters.appendToChapter(stranger.id, chapter.id, "Взлом."),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await storedText()).toBe(before);

    await app.chapters.deleteChapter(author.id, chapter.id);
    expect(await app.repositories.chapters.appendText(author.id, chapter.id, "Поздний текст.")).toBeNull();
    await expect(
      app.chapters.appendToChapter(author.id, chapter.id, "Поздний текст."),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await storedText()).toBeNull();
  });

  it("при изменении текста между чтением и записью перечитывает главу, а не затирает правку", async () => {
    await setText("Исходный текст.");
    // Между чтением и первой записью главу меняет подтверждённая правка:
    // update по устаревшему `text` вернёт 0 строк, и дописывание обязано
    // перечитать новую строку. Здесь pg-mem не доказывает блокировку — только
    // CAS-повтор; настоящая гонка проверяется live-тестом.
    const race = new RaceQueryable(app.database.pool, { swapText: "Исправленный текст." });
    const repository = createChapterRepository(race);

    const updated = await repository.appendText(author.id, chapter.id, "Новый фрагмент.");

    expect(updated?.text).toBe("Исправленный текст.\n\nНовый фрагмент.");
    // Текст, прочитанный до записи, не использован: правка сохранена.
    expect(updated?.text).not.toContain("Исходный текст.");
    expect(await storedText()).toBe("Исправленный текст.\n\nНовый фрагмент.");
    // Первый update вернул 0 строк, после перечитывания понадобился второй.
    expect(race.updateAttempts).toBe(2);
    expect(race.reads).toBeGreaterThanOrEqual(2);
  });

  it("удаление главы между чтением и записью даёт null без частичной записи", async () => {
    await setText("Текст.");
    const race = new RaceQueryable(app.database.pool, { remove: true });
    const repository = createChapterRepository(race);

    await expect(repository.appendText(author.id, chapter.id, "Фрагмент.")).resolves.toBeNull();

    expect(race.updateAttempts).toBe(1);
    expect(await storedText()).toBeNull();
  });

  it("исчерпание CAS-попыток даёт ChapterBusyError и не портит текст главы", async () => {
    await setText("Исходный текст.");
    const race = new RaceQueryable(app.database.pool, {
      swapText: "Конкурентный текст.",
      always: true,
    });
    const repository = createChapterRepository(race);

    await expect(
      repository.appendText(author.id, chapter.id, "Новый фрагмент."),
    ).rejects.toBeInstanceOf(ChapterBusyError);

    // Пять промахов CAS (APPEND_MAX_ATTEMPTS): фрагмент не применён, а текст
    // главы остаётся конкурентным, а не перезаписан прочитанным до ожидания.
    expect(race.updateAttempts).toBe(5);
    expect(await storedText()).toBe("Конкурентный текст.");
    expect(await storedText()).not.toContain("Новый фрагмент.");
  });

  it("исчерпание CAS даёт HTTP 409 chapter_busy, а не 500", () => {
    expect(describeHttpError(new ChapterBusyError())).toEqual({
      status: 409,
      code: "chapter_busy",
      message: CHAPTER_BUSY_MESSAGE,
    });
    expect(CHAPTER_BUSY_MESSAGE).toContain("Попробуйте ещё раз");
  });

  it("диктовка при исчерпании CAS не теряет текст: сохраняет его в pending", async () => {
    await setText("Исходный текст.");
    const busy: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw new ChapterBusyError();
      },
    };
    const services: TestServices = { ...app, chapters: busy };
    const dictation = createTestDictation({
      app: services,
      messaging: createFakeMessagingPort(),
      logger: createSilentLogger(),
    }).service;

    const result = await dictation.handleText(author, "Текст новой диктовки.");

    // Тот же контракт, что и при исчезнувшей главе: текст отложен, а не потерян.
    expect(result.kind).toBe("pending-saved");
    const saved = await app.repositories.pendingDictations.findLatestUnconsumed(author.id);
    expect(saved?.text).toBe("Текст новой диктовки.");
    // Глава не изменилась: устаревший текст не записан.
    expect(await storedText()).toBe("Исходный текст.");
  });

  it("применение pending дописывает фрагмент к актуальному тексту и не повторяется", async () => {
    await setText("Исходный текст.");
    const createdAt = new Date();
    await app.repositories.pendingDictations.create(author.id, {
      text: "Отложенный текст.",
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 60 * 60_000),
    });
    const race = new RaceQueryable(app.database.pool, { swapText: "Исправленный текст." });
    // Применение pending идёт тем же `appendToChapter`, поэтому проверяется
    // через настоящий сервис диктовки: правка, «пришедшая» после чтения, цела.
    const services: TestServices = {
      repositories: app.repositories,
      transactions: app.transactions,
      authors: app.authors,
      books: app.books,
      chapters: createChapterService({
        books: app.repositories.books,
        chapters: createChapterRepository(race),
        transactions: app.transactions,
      }),
    };
    const dictation = createTestDictation({
      app: services,
      messaging: createFakeMessagingPort(),
      logger: createSilentLogger(),
    }).service;

    const applied = await dictation.applyPending(author.id, chapter.id);

    expect(applied.kind).toBe("applied");
    if (applied.kind !== "applied") {
      throw new Error("отложенный текст не применён");
    }
    expect(applied.chapter.text).toBe("Исправленный текст.\n\nОтложенный текст.");
    expect(applied.addedWords).toBe(2);
    expect(await storedText()).toBe("Исправленный текст.\n\nОтложенный текст.");

    // Повторный выбор главы не добавляет тот же текст второй раз.
    await expect(dictation.applyPending(author.id, chapter.id)).resolves.toEqual({
      kind: "none",
    });
    expect(await storedText()).toBe("Исправленный текст.\n\nОтложенный текст.");
  });
});

/** Настройки подмены строки между чтением и записью. */
interface RaceOptions {
  /** Новый текст, который «запишет» конкурентная операция. */
  swapText?: string;
  /** Удалить главу вместо изменения текста. */
  remove?: boolean;
  /** Подменять текст на каждом проходе: проверка исчерпания CAS-попыток. */
  always?: boolean;
}

/**
 * `Queryable`, который на первом update дописывания имитирует конкурентную
 * запись: меняет строку и возвращает 0 строк, как это сделал бы Postgres после
 * ожидания блокировки. Все остальные запросы идут в настоящий `pg-mem`.
 */
class RaceQueryable implements Queryable {
  updateAttempts = 0;
  reads = 0;
  private raced = false;

  constructor(
    private readonly pool: Queryable,
    private readonly options: RaceOptions,
  ) {}

  async query<Row extends QueryRow = QueryRow>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }> {
    if (isAppendCompareAndSet(text)) {
      this.updateAttempts += 1;
      if (!text.includes("text = $4")) {
        // Без CAS Postgres применил бы update к тексту, прочитанному до
        // ожидания, и затёр бы конкурентную правку. Имитируем это поведение,
        // чтобы тест падал, если условие `text = $4` пропадёт из запроса.
        return this.pool.query<Row>(text, values);
      }
      if (!this.raced || this.options.always === true) {
        this.raced = true;
        const chapterId = values?.[1];
        if (this.options.remove === true) {
          await this.pool.query("delete from chapters where id = $1", [chapterId]);
        } else {
          await this.pool.query("update chapters set text = $1 where id = $2", [
            this.options.swapText,
            chapterId,
          ]);
        }
        return { rows: [] };
      }
    }
    if (text.includes("from chapters c join books b")) {
      this.reads += 1;
    }
    return this.pool.query<Row>(text, values);
  }
}

/** Update дописывания: `update chapters set text = …`. */
function isAppendCompareAndSet(text: string): boolean {
  return text.includes("update chapters") && text.includes("set text = $1");
}
