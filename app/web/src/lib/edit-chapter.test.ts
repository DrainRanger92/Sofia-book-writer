import { beforeEach, describe, expect, it } from "vitest";
import {
  forgetEditChapter,
  readEditChapter,
  rememberEditChapter,
} from "./edit-chapter";

const EDIT_ID = "44444444-4444-4444-8444-444444444444";
const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";

/**
 * Подсказка «правка → глава» (T-015): `reject` не возвращает id главы, поэтому
 * экран запоминает его в `sessionStorage`, чтобы после перезагрузки кнопки
 * решения возвращали в ту же главу. Тест проверяет запись, чтение, удаление и
 * отказ от невалидных id.
 */
describe("подсказка главы для правки", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("запоминает главу и отдаёт её после перезагрузки", () => {
    rememberEditChapter(EDIT_ID, CHAPTER_ID);
    expect(readEditChapter(EDIT_ID)).toBe(CHAPTER_ID);
  });

  it("не запоминает невалидные id и не отдаёт чужую подсказку", () => {
    rememberEditChapter("not-a-uuid", CHAPTER_ID);
    rememberEditChapter(EDIT_ID, "not-a-uuid");
    expect(readEditChapter(EDIT_ID)).toBeNull();
    expect(readEditChapter("not-a-uuid")).toBeNull();
    expect(readEditChapter("55555555-5555-4555-8555-555555555555")).toBeNull();
  });

  it("забывает главу после принятого решения", () => {
    rememberEditChapter(EDIT_ID, CHAPTER_ID);
    forgetEditChapter(EDIT_ID);
    expect(readEditChapter(EDIT_ID)).toBeNull();
  });

  it("не копит подсказки нерешённых правок сверх предела", () => {
    const editId = (index: number): string =>
      `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`;

    for (let index = 0; index < 25; index += 1) {
      rememberEditChapter(editId(index), CHAPTER_ID);
    }

    const hints: string[] = [];
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith("sofia.edit.chapter.") === true) {
        hints.push(key);
      }
    }
    expect(hints).toHaveLength(20);
    // Самая свежая подсказка на месте, самые старые вытеснены.
    expect(readEditChapter(editId(24))).toBe(CHAPTER_ID);
    expect(readEditChapter(editId(0))).toBeNull();
  });

  it("повторная запись делает подсказку самой свежей", () => {
    const editId = (index: number): string =>
      `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`;

    for (let index = 0; index < 20; index += 1) {
      rememberEditChapter(editId(index), CHAPTER_ID);
    }
    // Обновляем самую старую и добавляем ещё одну: вытесняется следующая.
    rememberEditChapter(editId(0), CHAPTER_ID);
    rememberEditChapter(editId(20), CHAPTER_ID);

    expect(readEditChapter(editId(0))).toBe(CHAPTER_ID);
    expect(readEditChapter(editId(20))).toBe(CHAPTER_ID);
    expect(readEditChapter(editId(1))).toBeNull();
  });
});
