/**
 * DictationTextService (T-002): создание из ASR с фиксацией цели, список и
 * детали, черновик, форматирование, удаление и подтверждение через CAS
 * `ChapterService.appendToChapter`. Всё на `pg-mem`, без сети и токенов.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DICTATION_TITLE_MAX_LENGTH,
  DRAFT_SAVED_MESSAGE,
  DictationTextNotFoundError,
  DictationTitleTooLongError,
  EmptyDictationTextError,
  FormatNotReadyError,
  isConfirmedDictationText,
} from "../src/domain/dictation-texts.js";
import { ChapterBusyError, NotFoundError } from "../src/domain/errors.js";
import type { Chapter } from "../src/domain/types.js";
import type { Logger } from "../src/logging.js";
import type { ChapterService } from "../src/services/chapters.js";
import {
  createDictationTextService,
  type DictationTextService,
} from "../src/services/dictation-texts.js";
import {
  createCapturingLogger,
  createSilentLogger,
} from "./helpers/messaging.js";
import {
  createAuthor,
  createTestApp,
  type TestApp,
  type TestServices,
} from "./helpers/services.js";

const BASE_TIME = new Date("2026-12-15T10:00:00.000Z");

function at(offsetSeconds: number): Date {
  return new Date(BASE_TIME.getTime() + offsetSeconds * 1000);
}

function createClock(): { now: () => Date; advance: (seconds: number) => void } {
  let current = BASE_TIME;
  return {
    now: () => {
      const value = new Date(current);
      current = new Date(current.getTime() + 1000);
      return value;
    },
    advance: (seconds) => {
      current = new Date(current.getTime() + seconds * 1000);
    },
  };
}

function createService(
  app: TestServices,
  options: {
    chapters?: ChapterService;
    logger?: Logger;
    now?: () => Date;
    onFormatRequested?: () => void;
  } = {},
): DictationTextService {
  return createDictationTextService({
    texts: app.repositories.dictationTexts,
    chapters: options.chapters ?? app.chapters,
    logger: options.logger ?? createSilentLogger(),
    now: options.now ?? (() => BASE_TIME),
    ...(options.onFormatRequested === undefined
      ? {}
      : { onFormatRequested: options.onFormatRequested }),
  });
}

async function seedTarget(
  app: TestServices,
  ownerId: string,
  title = "Глава 1",
): Promise<{ bookId: string; chapterId: string }> {
  const book = await app.books.createBook(ownerId, "Роман");
  const added = await app.chapters.addChapter(ownerId, { title });
  if (added.kind !== "created") {
    throw new Error(`глава не создана: ${added.kind}`);
  }
  return { bookId: book.id, chapterId: added.chapter.id };
}

async function setFormatted(
  app: TestApp,
  ownerId: string,
  textId: string,
  formattedText: string,
): Promise<void> {
  await app.repositories.dictationTexts.requestFormat(ownerId, textId, at(1));
  await app.repositories.dictationTexts.claimFormatTask(ownerId, textId, at(2));
  await app.repositories.dictationTexts.finishFormatReady(
    ownerId,
    textId,
    formattedText,
    at(3),
  );
}

async function chapterText(
  app: TestApp,
  ownerId: string,
  chapterId: string,
): Promise<string> {
  const chapter = await app.repositories.chapters.findById(ownerId, chapterId);
  if (chapter === null) {
    throw new Error("глава не найдена");
  }
  return chapter.text;
}

async function captureError(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error("ожидалась доменная ошибка");
}

describe("DictationTextService на pg-mem", () => {
  let app: TestApp;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it("создаёт запись из ASR с целью и без цели, пустой текст не создаёт запись", async () => {
    const author = await createAuthor(app, 960_001);
    const target = await seedTarget(app, author.id);
    const service = createService(app);
    const clock = createClock();
    const timed = createService(app, { now: clock.now });

    const withTarget = await timed.createFromAsr(
      author.id,
      "  Распознанный текст.  ",
    );
    expect(withTarget).toMatchObject({
      ownerId: author.id,
      rawText: "Распознанный текст.",
      state: "unconfirmed",
      formatStatus: "idle",
      formatAttempts: 0,
      formattedText: null,
      targetBookId: target.bookId,
      targetChapterId: target.chapterId,
      confirmedAt: null,
      deletedAt: null,
    });

    const other = await createAuthor(app, 960_002);
    const withoutTarget = await timed.createFromAsr(other.id, "Текст без главы.");
    expect(withoutTarget.targetBookId).toBeNull();
    expect(withoutTarget.targetChapterId).toBeNull();
    expect(withoutTarget.state).toBe("unconfirmed");
    expect(withoutTarget.formatStatus).toBe("idle");

    const before = await service.listActive(author.id);
    const error = await captureError(
      service.createFromAsr(author.id, "   \n\t  "),
    );
    expect(error).toBeInstanceOf(EmptyDictationTextError);
    expect(error.message).not.toContain("   ");
    expect(await service.listActive(author.id)).toEqual(before);
  });

  it("не использует активные книгу и главу другого автора", async () => {
    const first = await createAuthor(app, 960_003);
    const second = await createAuthor(app, 960_004);
    const firstTarget = await seedTarget(app, first.id);
    const service = createService(app);

    const noTarget = await service.createFromAsr(first.id, "Первый текст.");
    expect(noTarget.targetBookId).toBe(firstTarget.bookId);
    expect(noTarget.targetChapterId).toBe(firstTarget.chapterId);

    // У второго автора своей активной главы ещё нет: цель — null, а не чужая.
    const secondNoTarget = await service.createFromAsr(second.id, "Второй текст.");
    expect(secondNoTarget.targetBookId).toBeNull();
    expect(secondNoTarget.targetChapterId).toBeNull();

    // После своей активной главы второй автор фиксирует только её.
    const secondTarget = await seedTarget(app, second.id);
    const secondOwn = await service.createFromAsr(second.id, "Свой текст.");
    expect(secondOwn.targetBookId).toBe(secondTarget.bookId);
    expect(secondOwn.targetChapterId).toBe(secondTarget.chapterId);
    expect(secondOwn.targetChapterId).not.toBe(firstTarget.chapterId);
  });

  it("список активных и детали: новые первыми, чужие и несуществующие скрыты", async () => {
    const author = await createAuthor(app, 960_005);
    const stranger = await createAuthor(app, 960_006);
    const clock = createClock();
    const service = createService(app, { now: clock.now });

    const first = await service.createFromAsr(author.id, "Первый.");
    const second = await service.createFromAsr(author.id, "Второй.");
    expect((await service.listActive(author.id)).map((text) => text.id)).toEqual([
      second.id,
      first.id,
    ]);

    await expect(service.get(author.id, first.id)).resolves.toMatchObject({
      id: first.id,
      rawText: "Первый.",
    });
    await expect(service.get(author.id, randomUUID())).resolves.toBeNull();
    await expect(service.get(stranger.id, first.id)).resolves.toBeNull();
    await expect(service.listActive(stranger.id)).resolves.toEqual([]);
  });

  it("перевод в черновик идемпотентен, сохраняет formatted_text и не меняет главу", async () => {
    const author = await createAuthor(app, 960_007);
    const stranger = await createAuthor(app, 960_008);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Текст главы.");
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Сырой текст.");
    await setFormatted(app, author.id, created.id, "Готовый текст.");

    const draft = await service.saveDraft(author.id, created.id);
    expect(draft).toMatchObject({
      state: "draft",
      formatStatus: "ready",
      formattedText: "Готовый текст.",
      rawText: "Сырой текст.",
    });
    const repeated = await service.saveDraft(author.id, created.id);
    expect(repeated).toMatchObject({ state: "draft", rawText: "Сырой текст." });
    expect(await chapterText(app, author.id, target.chapterId)).toBe("Текст главы.");

    await expect(service.saveDraft(stranger.id, created.id)).resolves.toBeNull();
    await expect(service.saveDraft(author.id, randomUUID())).resolves.toBeNull();
  });

  it("постановка форматирования идемпотентна, не создаёт дубль и уведомляет очередь", async () => {
    const author = await createAuthor(app, 960_009);
    const stranger = await createAuthor(app, 960_010);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Текст главы.");
    const clock = createClock();
    let notifications = 0;
    const service = createService(app, {
      now: clock.now,
      onFormatRequested: () => {
        notifications += 1;
      },
    });
    const created = await service.createFromAsr(author.id, "Текст для формата.");

    const queued = await service.requestFormat(author.id, created.id);
    expect(queued).toMatchObject({
      formatStatus: "queued",
      formatAttempts: 0,
      rawText: "Текст для формата.",
    });
    const firstRequestedAt = queued?.formatRequestedAt;
    expect(firstRequestedAt).not.toBeNull();
    expect(notifications).toBe(1);

    clock.advance(30);
    const repeated = await service.requestFormat(author.id, created.id);
    expect(repeated).toMatchObject({
      formatStatus: "queued",
      formatAttempts: 0,
      rawText: "Текст для формата.",
    });
    expect(repeated?.formatRequestedAt).toEqual(firstRequestedAt);
    expect(notifications).toBe(2);
    expect(await chapterText(app, author.id, target.chapterId)).toBe("Текст главы.");

    await app.repositories.dictationTexts.claimFormatTask(author.id, created.id, at(5));
    clock.advance(10);
    const running = await service.requestFormat(author.id, created.id);
    expect(running).toMatchObject({
      formatStatus: "running",
      formatAttempts: 1,
    });
    expect(running?.formatRequestedAt).toEqual(firstRequestedAt);
    // Для running повтор не создаёт новую задачу и не будит очередь.
    expect(notifications).toBe(2);

    await app.repositories.dictationTexts.finishFormatFailed(
      author.id,
      created.id,
      at(6),
    );
    clock.advance(10);
    const retried = await service.requestFormat(author.id, created.id);
    expect(retried?.formatStatus).toBe("queued");
    expect(retried?.formatRequestedAt).not.toEqual(firstRequestedAt);
    expect(notifications).toBe(3);

    await expect(service.requestFormat(stranger.id, created.id)).resolves.toBeNull();
    await expect(service.requestFormat(author.id, randomUUID())).resolves.toBeNull();
  });

  it("rename нормализует название, идемпотентно, не меняет статусы и тексты и даёт null для чужих/решённых", async () => {
    const author = await createAuthor(app, 960_024);
    const stranger = await createAuthor(app, 960_025);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Текст главы.");
    const clock = createClock();
    const service = createService(app, { now: clock.now });
    const created = await service.createFromAsr(author.id, "Сырой текст.");
    await setFormatted(app, author.id, created.id, "Готовый текст.");
    const before = await service.get(author.id, created.id);

    const renamed = await service.rename(author.id, created.id, "  Название главы  ");
    expect(renamed).toMatchObject({
      id: created.id,
      title: "Название главы",
      rawText: "Сырой текст.",
      formattedText: "Готовый текст.",
      state: "unconfirmed",
      formatStatus: "ready",
      confirmedAt: null,
      deletedAt: null,
    });
    expect(renamed?.updatedAt).not.toEqual(before?.updatedAt);
    expect(await chapterText(app, author.id, target.chapterId)).toBe("Текст главы.");

    // Повтор с тем же названием идемпотентен, поля записи те же.
    const repeated = await service.rename(author.id, created.id, "Название главы");
    expect(repeated).toMatchObject({
      id: created.id,
      title: "Название главы",
      rawText: "Сырой текст.",
      formattedText: "Готовый текст.",
      state: "unconfirmed",
      formatStatus: "ready",
    });

    // Пустое/пробельное и null сбрасывают название в null.
    expect(await service.rename(author.id, created.id, "   \n ")).toMatchObject({
      id: created.id,
      title: null,
    });
    expect(await service.rename(author.id, created.id, "Снова название")).toMatchObject({
      title: "Снова название",
    });
    expect(await service.rename(author.id, created.id, null)).toMatchObject({
      title: null,
    });

    // Название длиннее лимита отклоняется, запись не меняется.
    const tooLong = await captureError(
      service.rename(author.id, created.id, "x".repeat(DICTATION_TITLE_MAX_LENGTH + 1)),
    );
    expect(tooLong).toBeInstanceOf(DictationTitleTooLongError);
    expect(tooLong.message).toContain("200");
    expect(await service.get(author.id, created.id)).toMatchObject({
      title: null,
      rawText: "Сырой текст.",
      state: "unconfirmed",
      formatStatus: "ready",
    });
    const maxLength = await service.rename(
      author.id,
      created.id,
      "я".repeat(DICTATION_TITLE_MAX_LENGTH),
    );
    expect(maxLength?.title).toBe("я".repeat(DICTATION_TITLE_MAX_LENGTH));

    // Чужая и несуществующая запись — null и без изменений.
    await expect(
      service.rename(stranger.id, created.id, "Чужое"),
    ).resolves.toBeNull();
    await expect(
      service.rename(author.id, randomUUID(), "Нет записи"),
    ).resolves.toBeNull();
    await expect(service.get(author.id, created.id)).resolves.toMatchObject({
      title: "я".repeat(DICTATION_TITLE_MAX_LENGTH),
    });

    // Удалённую переименовать нельзя.
    await expect(service.remove(author.id, created.id)).resolves.toBe(true);
    await expect(
      service.rename(author.id, created.id, "После удаления"),
    ).resolves.toBeNull();

    // Подтверждённую переименовать нельзя.
    const toConfirm = await service.createFromAsr(author.id, "Подтверждаемый текст.");
    await expect(
      service.rename(author.id, toConfirm.id, "До подтверждения"),
    ).resolves.toMatchObject({ title: "До подтверждения" });
    const outcome = await service.confirm(author.id, toConfirm.id, {
      variant: "raw",
      chapterId: target.chapterId,
    });
    expect(outcome.kind).toBe("appended");
    await expect(
      service.rename(author.id, toConfirm.id, "После подтверждения"),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.findById(author.id, toConfirm.id),
    ).resolves.toMatchObject({
      title: "До подтверждения",
      confirmedAt: outcome.kind === "appended" ? outcome.confirmedAt : null,
    });
  });

  it("searchActive ищет по названию и сырому тексту без учёта регистра, пустой запрос — listActive", async () => {
    const author = await createAuthor(app, 960_026);
    const stranger = await createAuthor(app, 960_027);
    const target = await seedTarget(app, author.id);
    const clock = createClock();
    const service = createService(app, { now: clock.now });

    const byTitle = await service.createFromAsr(author.id, "Первый сырой.");
    await service.rename(author.id, byTitle.id, "Повесть о Море");
    const byRaw = await service.createFromAsr(author.id, "На море шумели волны.");
    const draft = await service.createFromAsr(author.id, "Черновой текст.");
    await service.rename(author.id, draft.id, "Море в черновике");
    await service.saveDraft(author.id, draft.id);
    const other = await service.createFromAsr(author.id, "Лес и деревья.");
    const foreign = await service.createFromAsr(stranger.id, "Чужое море.");

    const before = await service.listActive(author.id);
    const found = await service.searchActive(author.id, "  МОРЕ  ");
    expect(found.map((text) => text.id)).toEqual([
      draft.id,
      byRaw.id,
      byTitle.id,
    ]);
    expect(found.find((text) => text.id === draft.id)?.state).toBe("draft");
    expect(found.find((text) => text.id === byTitle.id)).toMatchObject({
      title: "Повесть о Море",
      rawText: "Первый сырой.",
      state: "unconfirmed",
    });
    expect(found.map((text) => text.id)).not.toContain(other.id);
    expect(found.map((text) => text.id)).not.toContain(foreign.id);

    expect(
      (
        await service.searchActive(author.id, "волны")
      ).map((text) => text.id),
    ).toEqual([byRaw.id]);
    expect(
      (
        await service.searchActive(author.id, "повесть")
      ).map((text) => text.id),
    ).toEqual([byTitle.id]);
    expect(
      await service.searchActive(stranger.id, "повесть"),
    ).toEqual([]);
    expect(
      await service.searchActive(stranger.id, "чужое"),
    ).toMatchObject([{ id: foreign.id }]);

    // Пустой, пробельный и undefined-запрос — весь активный список владельца.
    const activeIds = before.map((text) => text.id);
    expect(
      (await service.searchActive(author.id, "")).map((text) => text.id),
    ).toEqual(activeIds);
    expect(
      (await service.searchActive(author.id, "   \n\t ")).map((text) => text.id),
    ).toEqual(activeIds);
    expect(
      (await service.searchActive(author.id, undefined)).map((text) => text.id),
    ).toEqual(activeIds);

    // Поиск не меняет статусы, тексты и формат записей.
    for (const text of before) {
      await expect(service.get(author.id, text.id)).resolves.toEqual(text);
    }
    expect(await chapterText(app, author.id, target.chapterId)).toBe("");

    // Подтверждённая запись в поиск не попадает и статус не меняется.
    await service.confirm(author.id, byTitle.id, {
      variant: "raw",
      chapterId: target.chapterId,
    });
    expect(
      (await service.searchActive(author.id, "море")).map((text) => text.id),
    ).toEqual([draft.id, byRaw.id]);
  });

  it("удаление очищает текст, идемпотентно, не меняет главу и скрывает запись", async () => {
    const author = await createAuthor(app, 960_011);
    const stranger = await createAuthor(app, 960_012);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Текст главы.");
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Удаляемый текст.");
    await setFormatted(app, author.id, created.id, "Удаляемый готовый.");

    await expect(service.remove(author.id, created.id)).resolves.toBe(true);
    const tombstone = await app.repositories.dictationTexts.findById(
      author.id,
      created.id,
    );
    expect(tombstone).toMatchObject({
      rawText: "",
      formattedText: null,
      deletedAt: BASE_TIME,
    });
    expect(tombstone?.deletedAt).not.toBeNull();
    await expect(service.get(author.id, created.id)).resolves.toBeNull();
    await expect(service.listActive(author.id)).resolves.toEqual([]);
    expect(await chapterText(app, author.id, target.chapterId)).toBe("Текст главы.");

    // Повтор удаления своей записи безопасен, чужая/несуществующая — false.
    await expect(service.remove(author.id, created.id)).resolves.toBe(true);
    await expect(service.remove(stranger.id, created.id)).resolves.toBe(false);
    await expect(service.remove(author.id, randomUUID())).resolves.toBe(false);

    await expect(service.saveDraft(author.id, created.id)).resolves.toBeNull();
    await expect(service.requestFormat(author.id, created.id)).resolves.toBeNull();
    await expect(
      service.confirm(author.id, created.id, { variant: "raw" }),
    ).rejects.toBeInstanceOf(DictationTextNotFoundError);
  });

  it("подтверждение raw без явной главы дописывает текст в целевую главу", async () => {
    const author = await createAuthor(app, 960_013);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Первый абзац.");
    const service = createService(app);
    const created = await service.createFromAsr(
      author.id,
      "Новый текст диктовки.",
    );

    const outcome = await service.confirm(author.id, created.id, {
      variant: "raw",
    });
    expect(outcome.kind).toBe("appended");
    if (outcome.kind !== "appended") {
      throw new Error("ожидалось добавление в главу");
    }
    expect(outcome.textId).toBe(created.id);
    expect(outcome.chapter).toMatchObject({
      id: target.chapterId,
      text: "Первый абзац.\n\nНовый текст диктовки.",
    });
    expect(outcome.addedWords).toBe(3);
    expect(outcome.variant).toBe("raw");
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Первый абзац.\n\nНовый текст диктовки.",
    );

    const stored = await app.repositories.dictationTexts.findById(
      author.id,
      created.id,
    );
    expect(stored).toMatchObject({
      rawText: "",
      formattedText: null,
      confirmedChapterId: target.chapterId,
      confirmedVariant: "raw",
      confirmedAddedWords: 3,
      confirmedAt: outcome.confirmedAt,
    });
    expect(stored).not.toBeNull();
    expect(stored?.confirmedAt).not.toBeNull();
    expect(isConfirmedDictationText(stored!)).toBe(true);
    await expect(service.listActive(author.id)).resolves.toEqual([]);
    await expect(service.get(author.id, created.id)).resolves.toBeNull();
  });

  it("подтверждение formatted требует готового непустого текста и пишет его", async () => {
    const author = await createAuthor(app, 960_014);
    const target = await seedTarget(app, author.id);
    const service = createService(app);

    const notReady = await service.createFromAsr(author.id, "Сырой вариант.");
    const idleError = await captureError(
      service.confirm(author.id, notReady.id, { variant: "formatted" }),
    );
    expect(idleError).toBeInstanceOf(FormatNotReadyError);
    expect((idleError as FormatNotReadyError).code).toBe("format_not_ready");
    await expect(service.get(author.id, notReady.id)).resolves.toMatchObject({
      rawText: "Сырой вариант.",
      confirmedAt: null,
    });
    expect(await chapterText(app, author.id, target.chapterId)).toBe("");

    const emptyReady = await service.createFromAsr(author.id, "Пустой готовый.");
    await setFormatted(app, author.id, emptyReady.id, "   ");
    await expect(
      service.confirm(author.id, emptyReady.id, { variant: "formatted" }),
    ).rejects.toBeInstanceOf(FormatNotReadyError);

    const ready = await service.createFromAsr(author.id, "Сырой текст.");
    await setFormatted(app, author.id, ready.id, "Отформатированный текст.");
    const outcome = await service.confirm(author.id, ready.id, {
      variant: "formatted",
    });
    expect(outcome.kind).toBe("appended");
    if (outcome.kind !== "appended") {
      throw new Error("ожидалось добавление в главу");
    }
    expect(outcome.chapter.text).toBe("Отформатированный текст.");
    expect(outcome.addedWords).toBe(2);
    expect(outcome.variant).toBe("formatted");
    const stored = await app.repositories.dictationTexts.findById(
      author.id,
      ready.id,
    );
    expect(stored).toMatchObject({
      rawText: "",
      formattedText: null,
      confirmedVariant: "formatted",
      confirmedAddedWords: 2,
    });
  });

  it("явный chapterId пишет в выбранную главу, чужой или несуществующий — NotFoundError без данных", async () => {
    const author = await createAuthor(app, 960_015);
    const stranger = await createAuthor(app, 960_016);
    const target = await seedTarget(app, author.id);
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Текст в другую главу.");
    const secondChapter = await app.chapters.addChapter(author.id, {
      title: "Глава 2",
    });
    if (secondChapter.kind !== "created") {
      throw new Error("вторая глава не создана");
    }
    const strangerTarget = await seedTarget(app, stranger.id, "Чужая глава");
    await app.chapters.appendToChapter(
      stranger.id,
      strangerTarget.chapterId,
      "Чужой текст.",
    );

    const foreignError = await captureError(
      service.confirm(author.id, created.id, {
        variant: "raw",
        chapterId: strangerTarget.chapterId,
      }),
    );
    expect(foreignError).toBeInstanceOf(NotFoundError);
    expect(foreignError.message).not.toContain(strangerTarget.chapterId);
    expect(foreignError.message).not.toContain("Чужая глава");
    expect(foreignError.message).not.toContain("Роман");

    const missingId = randomUUID();
    const missingError = await captureError(
      service.confirm(author.id, created.id, {
        variant: "raw",
        chapterId: missingId,
      }),
    );
    expect(missingError).toBeInstanceOf(NotFoundError);
    expect(missingError.message).not.toContain(missingId);

    // После отказов запись активна, ни одна глава не изменилась.
    await expect(service.get(author.id, created.id)).resolves.toMatchObject({
      rawText: "Текст в другую главу.",
      confirmedAt: null,
    });
    expect(await chapterText(app, author.id, target.chapterId)).toBe("");
    expect(await chapterText(app, stranger.id, strangerTarget.chapterId)).toBe(
      "Чужой текст.",
    );

    const outcome = await service.confirm(author.id, created.id, {
      variant: "raw",
      chapterId: secondChapter.chapter.id,
    });
    expect(outcome.kind).toBe("appended");
    if (outcome.kind !== "appended") {
      throw new Error("ожидалось добавление в выбранную главу");
    }
    expect(outcome.chapter.id).toBe(secondChapter.chapter.id);
    expect(outcome.chapter.text).toBe("Текст в другую главу.");
    expect(await chapterText(app, author.id, target.chapterId)).toBe("");
  });

  it("без явной главы при отсутствующей или удалённой цели сохраняет черновик", async () => {
    const author = await createAuthor(app, 960_017);
    const service = createService(app);

    const noTarget = await service.createFromAsr(author.id, "Текст без цели.");
    const draftOutcome = await service.confirm(author.id, noTarget.id, {
      variant: "raw",
    });
    expect(draftOutcome.kind).toBe("draft_saved");
    if (draftOutcome.kind !== "draft_saved") {
      throw new Error("ожидался черновик");
    }
    expect(draftOutcome.message).toBe(DRAFT_SAVED_MESSAGE);
    expect(draftOutcome.message).toContain("черновик");
    expect(draftOutcome.text).toMatchObject({
      id: noTarget.id,
      state: "draft",
      rawText: "Текст без цели.",
    });
    await expect(service.listActive(author.id)).resolves.toMatchObject([
      { id: noTarget.id, state: "draft", rawText: "Текст без цели." },
    ]);

    // Целевая глава была, но её удалили: ссылка стала null, сохраняем черновик
    // и не трогаем оставшуюся главу.
    const target = await seedTarget(app, author.id);
    const withTarget = await service.createFromAsr(author.id, "Удалённая цель.");
    const second = await app.chapters.addChapter(author.id, { title: "Глава 2" });
    if (second.kind !== "created") {
      throw new Error("вторая глава не создана");
    }
    await app.chapters.appendToChapter(author.id, second.chapter.id, "Вторая глава.");
    await app.chapters.deleteChapter(author.id, target.chapterId);

    const deletedTarget = await app.repositories.dictationTexts.findById(
      author.id,
      withTarget.id,
    );
    expect(deletedTarget?.targetChapterId).toBeNull();
    expect(deletedTarget?.targetBookId).toBe(target.bookId);

    const deletedOutcome = await service.confirm(author.id, withTarget.id, {
      variant: "raw",
    });
    expect(deletedOutcome).toMatchObject({
      kind: "draft_saved",
      message: DRAFT_SAVED_MESSAGE,
      text: { id: withTarget.id, state: "draft", rawText: "Удалённая цель." },
    });
    expect(await chapterText(app, author.id, second.chapter.id)).toBe(
      "Вторая глава.",
    );
  });

  it("исчезнувшая между чтением и записью целевая глава тоже даёт черновик", async () => {
    const author = await createAuthor(app, 960_018);
    const target = await seedTarget(app, author.id);
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Текст для гонки.");
    const vanished: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw new NotFoundError("chapter", target.chapterId);
      },
    };
    const racing = createService(app, { chapters: vanished });

    const outcome = await racing.confirm(author.id, created.id, {
      variant: "raw",
    });
    expect(outcome).toMatchObject({
      kind: "draft_saved",
      message: DRAFT_SAVED_MESSAGE,
      text: { id: created.id, state: "draft", rawText: "Текст для гонки." },
    });
    await expect(service.get(author.id, created.id)).resolves.toMatchObject({
      state: "draft",
      rawText: "Текст для гонки.",
      confirmedAt: null,
    });
  });

  it("ChapterBusyError освобождает захват, не теряет текст и позволяет повторить", async () => {
    const author = await createAuthor(app, 960_019);
    const target = await seedTarget(app, author.id);
    await app.chapters.appendToChapter(author.id, target.chapterId, "Исходный текст.");
    const created = await createService(app).createFromAsr(
      author.id,
      "Текст при занятой главе.",
    );
    const busy: ChapterService = {
      ...app.chapters,
      async appendToChapter(): Promise<Chapter> {
        throw new ChapterBusyError();
      },
    };
    const busyService = createService(app, { chapters: busy });

    await expect(
      busyService.confirm(author.id, created.id, { variant: "raw" }),
    ).rejects.toBeInstanceOf(ChapterBusyError);

    const afterBusy = await app.repositories.dictationTexts.findById(
      author.id,
      created.id,
    );
    expect(afterBusy).toMatchObject({
      rawText: "Текст при занятой главе.",
      confirmedAt: null,
      deletedAt: null,
      state: "unconfirmed",
    });
    await expect(busyService.listActive(author.id)).resolves.toMatchObject([
      { id: created.id, rawText: "Текст при занятой главе." },
    ]);
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Исходный текст.",
    );

    // Повтор с настоящим CAS проходит: глава дописана один раз.
    const retried = await createService(app).confirm(author.id, created.id, {
      variant: "raw",
    });
    expect(retried).toMatchObject({
      kind: "appended",
      addedWords: 4,
      chapter: { id: target.chapterId },
    });
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Исходный текст.\n\nТекст при занятой главе.",
    );
  });

  it("повтор подтверждения не добавляет текст второй раз и возвращает сохранённый результат", async () => {
    const author = await createAuthor(app, 960_020);
    const target = await seedTarget(app, author.id);
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Один раз в главу.");
    await setFormatted(app, author.id, created.id, "Другой вариант.");

    const first = await service.confirm(author.id, created.id, {
      variant: "raw",
    });
    expect(first.kind).toBe("appended");
    if (first.kind !== "appended") {
      throw new Error("ожидалось добавление в главу");
    }
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Один раз в главу.",
    );

    // Другой запрос/экземпляр сервиса с другим вариантом возвращает
    // сохранённый результат и не трогает главу.
    const repeated = await createService(app).confirm(author.id, created.id, {
      variant: "formatted",
    });
    expect(repeated).toEqual(first);
    expect(repeated.kind).toBe("appended");
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Один раз в главу.",
    );
    expect(
      await app.repositories.dictationTexts.listActive(author.id),
    ).toEqual([]);
  });

  it("параллельное подтверждение добавляет текст один раз", async () => {
    const author = await createAuthor(app, 960_021);
    const target = await seedTarget(app, author.id);
    const service = createService(app);
    const created = await service.createFromAsr(author.id, "Параллельный текст.");

    const outcomes = await Promise.all([
      service.confirm(author.id, created.id, { variant: "raw" }),
      service.confirm(author.id, created.id, { variant: "raw" }),
    ]);
    for (const outcome of outcomes) {
      expect(outcome.kind).toBe("appended");
    }
    expect(await chapterText(app, author.id, target.chapterId)).toBe(
      "Параллельный текст.",
    );
  });

  it("изоляция двух авторов и логи без текста рукописи и initData", async () => {
    const rawSecret = "СЕКРЕТНЫЙ СЫРОЙ ТЕКСТ РУКОПИСИ";
    const formattedSecret = "СЕКРЕТНЫЙ ОТФОРМАТИРОВАННЫЙ ТЕКСТ";
    const initDataMarker = "query_id=INITDATA-MARKER&hash=secret";
    const logger = createCapturingLogger();
    const service = createService(app, { logger });
    const first = await createAuthor(app, 960_022);
    const second = await createAuthor(app, 960_023);
    const firstTarget = await seedTarget(app, first.id);
    const secondTarget = await seedTarget(app, second.id);
    await app.chapters.appendToChapter(second.id, secondTarget.chapterId, "Чужая глава.");

    const own = await service.createFromAsr(first.id, rawSecret);
    const foreign = await service.createFromAsr(second.id, "Текст второго.");
    await setFormatted(app, second.id, foreign.id, formattedSecret);
    await service.requestFormat(first.id, own.id);
    await service.saveDraft(first.id, own.id);

    await expect(service.listActive(first.id)).resolves.toMatchObject([
      { id: own.id },
    ]);
    await expect(service.listActive(second.id)).resolves.toMatchObject([
      { id: foreign.id },
    ]);
    await expect(service.get(first.id, foreign.id)).resolves.toBeNull();
    await expect(service.get(second.id, own.id)).resolves.toBeNull();
    await expect(service.saveDraft(first.id, foreign.id)).resolves.toBeNull();
    await expect(service.requestFormat(first.id, foreign.id)).resolves.toBeNull();
    await expect(service.remove(first.id, foreign.id)).resolves.toBe(false);
    const foreignTextError = await captureError(
      service.confirm(first.id, foreign.id, { variant: "raw" }),
    );
    const missingTextError = await captureError(
      service.confirm(first.id, randomUUID(), { variant: "raw" }),
    );
    expect(foreignTextError).toBeInstanceOf(DictationTextNotFoundError);
    expect(missingTextError).toBeInstanceOf(DictationTextNotFoundError);
    expect(foreignTextError.message).toBe(missingTextError.message);
    expect(foreignTextError.message).not.toContain("Текст второго.");
    expect(foreignTextError.message).not.toContain(foreign.id);

    const foreignChapterError = await captureError(
      service.confirm(first.id, own.id, {
        variant: "raw",
        chapterId: secondTarget.chapterId,
      }),
    );
    expect(foreignChapterError).toBeInstanceOf(NotFoundError);
    expect(foreignChapterError.message).not.toContain(secondTarget.chapterId);
    expect(foreignChapterError.message).not.toContain("Чужая глава");
    expect(
      await chapterText(app, second.id, secondTarget.chapterId),
    ).toBe("Чужая глава.");

    const ownOutcome = await service.confirm(first.id, own.id, {
      variant: "raw",
      chapterId: firstTarget.chapterId,
    });
    expect(ownOutcome.kind).toBe("appended");
    expect(await chapterText(app, first.id, firstTarget.chapterId)).toBe(
      rawSecret,
    );

    const serialized = JSON.stringify(logger.entries);
    expect(logger.entries.length).toBeGreaterThan(0);
    expect(serialized).not.toContain(rawSecret);
    expect(serialized).not.toContain(formattedSecret);
    expect(serialized).not.toContain(initDataMarker);
  });
});
