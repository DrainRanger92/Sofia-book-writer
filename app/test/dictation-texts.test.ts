/**
 * Слой хранения не подтверждённых голосовых текстов и черновиков (T-001):
 * доменные правила и pg-mem-репозиторий без сети, токенов и живого Postgres.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activeDictationTexts,
  canRequestDictationFormatting,
  isActiveDictationText,
  isConfirmedDictationText,
  isFormattedDictationTextReady,
  markDictationTextDraft,
  resolveDictationTextVariant,
  type DictationText,
} from "../src/domain/dictation-texts.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const BASE_TIME = new Date("2026-12-15T10:00:00.000Z");

function at(offsetSeconds: number): Date {
  return new Date(BASE_TIME.getTime() + offsetSeconds * 1000);
}

function sampleText(overrides: Partial<DictationText> = {}): DictationText {
  return {
    id: randomUUID(),
    ownerId: randomUUID(),
    targetBookId: null,
    targetChapterId: null,
    rawText: "сырой текст",
    formattedText: null,
    state: "unconfirmed",
    formatStatus: "idle",
    formatAttempts: 0,
    formatRequestedAt: null,
    formatStartedAt: null,
    formatFinishedAt: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    confirmedAt: null,
    confirmedChapterId: null,
    confirmedVariant: null,
    confirmedAddedWords: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("доменные правила текстов диктовки", () => {
  it("активный список исключает подтверждённые и удалённые записи", () => {
    const active = sampleText();
    const confirmed = sampleText({
      confirmedAt: at(1),
      confirmedChapterId: randomUUID(),
      confirmedVariant: "raw",
    });
    const deleted = sampleText({ deletedAt: at(2), rawText: "" });

    expect(isActiveDictationText(active)).toBe(true);
    expect(isActiveDictationText(confirmed)).toBe(false);
    expect(isActiveDictationText(deleted)).toBe(false);
    expect(isConfirmedDictationText(confirmed)).toBe(true);
    expect(activeDictationTexts([confirmed, active, deleted])).toEqual([active]);
  });

  it("перевод в черновик сохраняет готовый formatted_text и этап форматирования", () => {
    const ready = sampleText({
      formatStatus: "ready",
      formattedText: "готовый текст",
    });
    const draft = markDictationTextDraft(ready, at(5));

    expect(draft).not.toBeNull();
    expect(draft).toMatchObject({
      state: "draft",
      formatStatus: "ready",
      formattedText: "готовый текст",
      rawText: "сырой текст",
    });
    expect(draft?.updatedAt).toEqual(at(5));

    // Исходная запись не мутируется, а решённые записи не меняются.
    expect(ready.state).toBe("unconfirmed");
    expect(
      markDictationTextDraft(sampleText({ confirmedAt: at(1) }), at(5)),
    ).toBeNull();
    expect(
      markDictationTextDraft(sampleText({ deletedAt: at(1) }), at(5)),
    ).toBeNull();
  });

  it("вариант formatted доступен только при готовом непустом результате", () => {
    const ready = sampleText({
      formatStatus: "ready",
      formattedText: "  готово  ",
    });
    const idle = sampleText();
    const emptyReady = sampleText({ formatStatus: "ready", formattedText: "   " });

    expect(isFormattedDictationTextReady(ready)).toBe(true);
    expect(isFormattedDictationTextReady(idle)).toBe(false);
    expect(isFormattedDictationTextReady(emptyReady)).toBe(false);
    expect(resolveDictationTextVariant(ready, "raw")).toBe("сырой текст");
    expect(resolveDictationTextVariant(ready, "formatted")).toBe("  готово  ");
    expect(resolveDictationTextVariant(idle, "formatted")).toBeNull();
    expect(resolveDictationTextVariant(emptyReady, "formatted")).toBeNull();
    expect(
      resolveDictationTextVariant(sampleText({ deletedAt: at(1) }), "raw"),
    ).toBeNull();
    expect(
      canRequestDictationFormatting(sampleText({ formatStatus: "idle" })),
    ).toBe(true);
    expect(
      canRequestDictationFormatting(sampleText({ formatStatus: "ready" })),
    ).toBe(true);
    expect(
      canRequestDictationFormatting(sampleText({ formatStatus: "queued" })),
    ).toBe(false);
    expect(
      canRequestDictationFormatting(sampleText({ formatStatus: "running" })),
    ).toBe(false);
  });
});

describe("DictationTextRepository на pg-mem", () => {
  let app: TestApp;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  async function addText(
    ownerId: string,
    options: {
      rawText?: string;
      targetBookId?: string | null;
      targetChapterId?: string | null;
      createdAt?: Date;
    } = {},
  ): Promise<DictationText> {
    return app.repositories.dictationTexts.create(ownerId, {
      rawText: options.rawText ?? "сырой текст",
      targetBookId: options.targetBookId ?? null,
      targetChapterId: options.targetChapterId ?? null,
      createdAt: options.createdAt ?? BASE_TIME,
    });
  }

  async function seedTarget(ownerId: string): Promise<{
    bookId: string;
    chapterId: string;
  }> {
    const book = await app.books.createBook(ownerId, "Роман");
    const added = await app.chapters.addChapter(ownerId, { title: "Глава 1" });
    if (added.kind !== "created") {
      throw new Error(`глава не создана: ${added.kind}`);
    }
    return { bookId: book.id, chapterId: added.chapter.id };
  }

  it("создаёт запись с умолчаниями и целевой книгой/главой", async () => {
    const author = await createAuthor(app, 950_001);
    const target = await seedTarget(author.id);

    const created = await addText(author.id, {
      rawText: "распознанный текст",
      targetBookId: target.bookId,
      targetChapterId: target.chapterId,
      createdAt: at(10),
    });

    expect(created).toMatchObject({
      ownerId: author.id,
      targetBookId: target.bookId,
      targetChapterId: target.chapterId,
      rawText: "распознанный текст",
      formattedText: null,
      state: "unconfirmed",
      formatStatus: "idle",
      formatAttempts: 0,
      formatRequestedAt: null,
      formatStartedAt: null,
      formatFinishedAt: null,
      confirmedAt: null,
      confirmedChapterId: null,
      confirmedVariant: null,
      confirmedAddedWords: null,
      deletedAt: null,
    });
    expect(created.createdAt).toEqual(at(10));
    expect(created.updatedAt).toEqual(at(10));
    await expect(app.repositories.dictationTexts.findById(author.id, created.id)).resolves.toEqual(
      created,
    );
  });

  it("список активных: новые первыми, черновики видны, удалённые и подтверждённые скрыты", async () => {
    const author = await createAuthor(app, 950_002);
    const first = await addText(author.id, { rawText: "первый", createdAt: at(1) });
    const second = await addText(author.id, { rawText: "второй", createdAt: at(2) });
    const third = await addText(author.id, { rawText: "третий", createdAt: at(3) });

    expect((await app.repositories.dictationTexts.listActive(author.id)).map((text) => text.id)).toEqual([
      third.id,
      second.id,
      first.id,
    ]);

    const draft = await app.repositories.dictationTexts.markDraft(author.id, second.id, at(4));
    expect(draft?.state).toBe("draft");
    expect((await app.repositories.dictationTexts.listActive(author.id)).map((text) => text.id)).toContain(
      second.id,
    );

    // Удалённая запись остаётся tombstone-строкой, но в активный список не попадает.
    await expect(
      app.repositories.dictationTexts.softDelete(author.id, first.id, at(5)),
    ).resolves.toBe(true);
    const deleted = await app.repositories.dictationTexts.findById(author.id, first.id);
    expect(deleted).toMatchObject({
      id: first.id,
      rawText: "",
      formattedText: null,
      deletedAt: at(5),
    });

    const claimed = await app.repositories.dictationTexts.claimConfirmation(
      author.id,
      third.id,
      at(6),
    );
    expect(claimed?.confirmedAt).toEqual(at(6));
    expect((await app.repositories.dictationTexts.listActive(author.id)).map((text) => text.id)).toEqual([
      second.id,
    ]);
  });

  it("перевод в черновик не сбрасывает готовый formatted_text", async () => {
    const author = await createAuthor(app, 950_003);
    const text = await addText(author.id);
    await app.repositories.dictationTexts.requestFormat(author.id, text.id, at(1));
    await app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(2));
    const ready = await app.repositories.dictationTexts.finishFormatReady(
      author.id,
      text.id,
      "отформатированный текст",
      at(3),
    );
    expect(ready?.formatStatus).toBe("ready");

    const draft = await app.repositories.dictationTexts.markDraft(author.id, text.id, at(4));
    expect(draft).toMatchObject({
      state: "draft",
      formatStatus: "ready",
      formattedText: "отформатированный текст",
      rawText: "сырой текст",
      updatedAt: at(4),
    });
  });

  it("постановка форматирования идемпотентна, захват задачи — ровно один", async () => {
    const author = await createAuthor(app, 950_004);
    const text = await addText(author.id);

    const queued = await app.repositories.dictationTexts.requestFormat(
      author.id,
      text.id,
      at(1),
    );
    expect(queued).toMatchObject({
      formatStatus: "queued",
      formatAttempts: 0,
      formatRequestedAt: at(1),
      formatStartedAt: null,
      formatFinishedAt: null,
    });

    // Повтор для queued возвращает текущую запись без второй задачи.
    const repeated = await app.repositories.dictationTexts.requestFormat(
      author.id,
      text.id,
      at(5),
    );
    expect(repeated).toMatchObject({
      formatStatus: "queued",
      formatRequestedAt: at(1),
      formatAttempts: 0,
    });

    const [firstClaim, secondClaim] = await Promise.all([
      app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(6)),
      app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(7)),
    ]);
    const winners = [firstClaim, secondClaim].filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({
      formatStatus: "running",
      formatAttempts: 1,
    });

    // Пока задача running, повторная постановка не создаёт дубль.
    const during = await app.repositories.dictationTexts.requestFormat(
      author.id,
      text.id,
      at(8),
    );
    expect(during).toMatchObject({
      formatStatus: "running",
      formatRequestedAt: at(1),
      formatAttempts: 1,
    });

    const finished = await app.repositories.dictationTexts.finishFormatReady(
      author.id,
      text.id,
      "готовый вариант",
      at(9),
    );
    expect(finished).toMatchObject({
      formatStatus: "ready",
      formattedText: "готовый вариант",
      formatFinishedAt: at(9),
      formatAttempts: 1,
      rawText: "сырой текст",
    });
    // Завершить уже закрытую задачу второй раз нельзя.
    await expect(
      app.repositories.dictationTexts.finishFormatReady(
        author.id,
        text.id,
        "другой вариант",
        at(10),
      ),
    ).resolves.toBeNull();

    // Повтор после ready снова ставит задачу.
    const again = await app.repositories.dictationTexts.requestFormat(
      author.id,
      text.id,
      at(11),
    );
    expect(again).toMatchObject({
      formatStatus: "queued",
      formatRequestedAt: at(11),
      formatFinishedAt: null,
      formatAttempts: 1,
    });
  });

  it("ошибка форматирования сохраняет сырой текст, requeue возвращает running в queued", async () => {
    const author = await createAuthor(app, 950_005);
    const text = await addText(author.id, { rawText: "важный сырой текст" });
    await app.repositories.dictationTexts.requestFormat(author.id, text.id, at(1));
    await app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(2));

    const requeued = await app.repositories.dictationTexts.requeueFormatTask(
      author.id,
      text.id,
      at(3),
    );
    expect(requeued).toMatchObject({
      formatStatus: "queued",
      formatStartedAt: null,
      formatFinishedAt: null,
    });
    await expect(
      app.repositories.dictationTexts.requeueFormatTask(author.id, text.id, at(4)),
    ).resolves.toBeNull();

    await app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(5));
    const failed = await app.repositories.dictationTexts.finishFormatFailed(
      author.id,
      text.id,
      at(6),
    );
    expect(failed).toMatchObject({
      formatStatus: "failed",
      formatFinishedAt: at(6),
      rawText: "важный сырой текст",
      formattedText: null,
      formatAttempts: 2,
    });
    // Из failed автор может повторить форматирование.
    const retried = await app.repositories.dictationTexts.requestFormat(
      author.id,
      text.id,
      at(7),
    );
    expect(retried?.formatStatus).toBe("queued");
  });

  it("системная очередь: listQueued и requeueRunning по аренде", async () => {
    const author = await createAuthor(app, 950_006);
    const first = await addText(author.id, { createdAt: at(1) });
    const second = await addText(author.id, { createdAt: at(2) });
    await app.repositories.dictationTexts.requestFormat(author.id, first.id, at(3));
    await app.repositories.dictationTexts.requestFormat(author.id, second.id, at(4));

    const queued = await app.repositories.dictationTextQueue.listQueued(10);
    expect(queued.map((text) => text.id)).toEqual([first.id, second.id]);

    await app.repositories.dictationTexts.claimFormatTask(author.id, first.id, at(5));
    await app.repositories.dictationTexts.claimFormatTask(author.id, second.id, at(20));
    await expect(app.repositories.dictationTextQueue.listQueued(10)).resolves.toEqual([]);

    // Истёкшая аренда возвращает только старую задачу.
    const requeued = await app.repositories.dictationTextQueue.requeueRunning(
      at(30),
      at(10),
    );
    expect(requeued).toBe(1);
    const rows = await app.repositories.dictationTexts.listActive(author.id);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(first.id)).toMatchObject({
      formatStatus: "queued",
      formatStartedAt: null,
    });
    expect(byId.get(second.id)?.formatStatus).toBe("running");

    // Зависшая вторая задача возвращается при старте (без staleBefore).
    expect(await app.repositories.dictationTextQueue.requeueRunning(at(40))).toBe(1);
    expect(
      (await app.repositories.dictationTexts.listActive(author.id)).every(
        (row) => row.formatStatus === "queued",
      ),
    ).toBe(true);
  });

  it("захват подтверждения, освобождение при сбое и фиксация результата", async () => {
    const author = await createAuthor(app, 950_007);
    const text = await addText(author.id, { rawText: "подтверждаемый текст" });
    const chapterId = randomUUID();

    const [firstClaim, secondClaim] = await Promise.all([
      app.repositories.dictationTexts.claimConfirmation(author.id, text.id, at(1)),
      app.repositories.dictationTexts.claimConfirmation(author.id, text.id, at(2)),
    ]);
    const winners = [firstClaim, secondClaim].filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    const claimedAt = winners[0]!.confirmedAt!;

    // Освобождение захвата возвращает запись в активные и позволяет повторить.
    await expect(
      app.repositories.dictationTexts.releaseConfirmation(
        author.id,
        text.id,
        claimedAt,
        at(3),
      ),
    ).resolves.toBe(true);
    await expect(
      app.repositories.dictationTexts.releaseConfirmation(
        author.id,
        text.id,
        claimedAt,
        at(4),
      ),
    ).resolves.toBe(false);
    const afterRelease = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(afterRelease).toMatchObject({
      confirmedAt: null,
      rawText: "подтверждаемый текст",
      deletedAt: null,
    });
    expect(isActiveDictationText(afterRelease!)).toBe(true);

    const claimedAgain = await app.repositories.dictationTexts.claimConfirmation(
      author.id,
      text.id,
      at(5),
    );
    expect(claimedAgain?.confirmedAt).toEqual(at(5));
    const completed = await app.repositories.dictationTexts.completeConfirmation(
      author.id,
      text.id,
      at(5),
      {
        chapterId,
        variant: "raw",
        addedWords: 2,
        confirmedAt: at(6),
      },
    );
    expect(completed).toMatchObject({
      rawText: "",
      formattedText: null,
      confirmedAt: at(6),
      confirmedChapterId: chapterId,
      confirmedVariant: "raw",
      confirmedAddedWords: 2,
    });
    expect(isConfirmedDictationText(completed!)).toBe(true);
    expect(isActiveDictationText(completed!)).toBe(false);

    // Повторная фиксация с тем же захватом не записывает результат дважды.
    await expect(
      app.repositories.dictationTexts.completeConfirmation(
        author.id,
        text.id,
        at(5),
        {
          chapterId,
          variant: "raw",
          addedWords: 2,
          confirmedAt: at(7),
        },
      ),
    ).resolves.toBeNull();
    await expect(app.repositories.dictationTexts.listActive(author.id)).resolves.toEqual([]);
    const tombstone = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(tombstone).toMatchObject({
      confirmedVariant: "raw",
      confirmedChapterId: chapterId,
      rawText: "",
      formattedText: null,
    });
  });

  it("мягкое удаление очищает текст, идемпотентно и сохраняет tombstone", async () => {
    const author = await createAuthor(app, 950_008);
    const text = await addText(author.id, { rawText: "удаляемый текст" });
    await app.repositories.dictationTexts.requestFormat(author.id, text.id, at(1));
    await app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(2));
    await app.repositories.dictationTexts.finishFormatReady(
      author.id,
      text.id,
      "удаляемый готовый",
      at(3),
    );

    await expect(
      app.repositories.dictationTexts.softDelete(author.id, text.id, at(4)),
    ).resolves.toBe(true);
    const deleted = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(deleted).toMatchObject({
      rawText: "",
      formattedText: null,
      deletedAt: at(4),
    });

    // Повторное удаление безопасно и не меняет отметку времени.
    await expect(
      app.repositories.dictationTexts.softDelete(author.id, text.id, at(9)),
    ).resolves.toBe(true);
    const repeated = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(repeated?.deletedAt).toEqual(at(4));
    expect(await app.repositories.dictationTexts.listActive(author.id)).toEqual([]);

    // Удалённую запись нельзя подтвердить или вернуть в форматирование.
    await expect(
      app.repositories.dictationTexts.claimConfirmation(author.id, text.id, at(10)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.requestFormat(author.id, text.id, at(10)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.markDraft(author.id, text.id, at(10)),
    ).resolves.toBeNull();
  });

  it("удалённая во время форматирования запись не перезаписывается воркером", async () => {
    const author = await createAuthor(app, 950_009);
    const text = await addText(author.id, { rawText: "сырой текст" });
    await app.repositories.dictationTexts.requestFormat(author.id, text.id, at(1));
    await app.repositories.dictationTexts.claimFormatTask(author.id, text.id, at(2));
    await app.repositories.dictationTexts.softDelete(author.id, text.id, at(3));

    await expect(
      app.repositories.dictationTexts.finishFormatReady(
        author.id,
        text.id,
        "поздний результат",
        at(4),
      ),
    ).resolves.toBeNull();
    const row = await app.repositories.dictationTexts.findById(author.id, text.id);
    expect(row).toMatchObject({
      rawText: "",
      formattedText: null,
      deletedAt: at(3),
    });
    await expect(app.repositories.dictationTextQueue.listQueued(10)).resolves.toEqual([]);
  });

  it("изоляция двух авторов: чужие записи не читаются и не изменяются", async () => {
    const first = await createAuthor(app, 950_010);
    const second = await createAuthor(app, 950_011);
    const own = await addText(first.id, { rawText: "текст первого" });
    const foreign = await addText(second.id, { rawText: "текст второго" });

    await expect(
      app.repositories.dictationTexts.listActive(first.id),
    ).resolves.toEqual([own]);
    await expect(
      app.repositories.dictationTexts.listActive(second.id),
    ).resolves.toEqual([foreign]);
    await expect(
      app.repositories.dictationTexts.findById(first.id, foreign.id),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.findById(second.id, own.id),
    ).resolves.toBeNull();

    await expect(
      app.repositories.dictationTexts.markDraft(first.id, foreign.id, at(1)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.requestFormat(first.id, foreign.id, at(1)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.claimFormatTask(first.id, foreign.id, at(2)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.claimConfirmation(first.id, foreign.id, at(3)),
    ).resolves.toBeNull();
    await expect(
      app.repositories.dictationTexts.softDelete(first.id, foreign.id, at(4)),
    ).resolves.toBe(false);

    const untouched = await app.repositories.dictationTexts.findById(second.id, foreign.id);
    expect(untouched).toMatchObject({
      rawText: "текст второго",
      state: "unconfirmed",
      formatStatus: "idle",
      confirmedAt: null,
      deletedAt: null,
    });
  });
});
