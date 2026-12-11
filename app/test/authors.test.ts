import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../src/domain/errors.js";
import { createTestApp, type TestApp } from "./helpers/services.js";

const PROFILE = { telegramId: 100_001, username: "sofia", firstName: "София" };

describe("AuthorService", () => {
  let app: TestApp;

  beforeEach(async () => {
    app = await createTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it("создаёт автора по telegram_id и сохраняет профиль", async () => {
    const author = await app.authors.ensureAuthor(PROFILE);

    expect(author.id).toEqual(expect.any(String));
    expect(author.telegramId).toBe(PROFILE.telegramId);
    expect(author.username).toBe(PROFILE.username);
    expect(author.firstName).toBe(PROFILE.firstName);
    expect(author.createdAt).toBeInstanceOf(Date);

    const found = await app.authors.findByTelegramId(PROFILE.telegramId);
    expect(found?.id).toBe(author.id);
  });

  it("идемпотентен: повторный вызов не создаёт второго автора и обновляет профиль", async () => {
    const first = await app.authors.ensureAuthor(PROFILE);
    const second = await app.authors.ensureAuthor({
      telegramId: PROFILE.telegramId,
      username: "sofia_new",
      firstName: "София Новая",
    });

    expect(second.id).toBe(first.id);
    expect(second.username).toBe("sofia_new");
    expect(second.firstName).toBe("София Новая");

    const count = await app.database.pool.query<{ n: number }>(
      "select count(*)::int as n from authors where telegram_id = $1",
      [PROFILE.telegramId],
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("не затирает username и имя, если Telegram их не прислал", async () => {
    await app.authors.ensureAuthor(PROFILE);
    const updated = await app.authors.ensureAuthor({
      telegramId: PROFILE.telegramId,
      username: null,
      firstName: null,
    });

    expect(updated.username).toBe(PROFILE.username);
    expect(updated.firstName).toBe(PROFILE.firstName);
  });

  it("обрезает пробелы и считает пустые поля отсутствующими", async () => {
    const author = await app.authors.ensureAuthor({
      telegramId: 100_002,
      username: "  sofia  ",
      firstName: "   ",
    });

    expect(author.username).toBe("sofia");
    expect(author.firstName).toBeNull();
  });

  it("возвращает null для неизвестного автора, а не исключение", async () => {
    await expect(app.authors.findByTelegramId(999_999)).resolves.toBeNull();
  });

  it("отклоняет некорректный telegram_id", async () => {
    for (const telegramId of [0, -1, 1.5, Number.NaN]) {
      await expect(
        app.authors.ensureAuthor({ telegramId, username: null, firstName: null }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });
});
