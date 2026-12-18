import { describe, expect, it } from "vitest";
import { BooksScreen } from "./BooksScreen";
import { TocScreen } from "./TocScreen";

/**
 * Прежний экран «Книги» заменён единым «Оглавлением»: сценарии списка,
 * создания, переименования, удаления и выбора книги перенесены в
 * `TocScreen.test.tsx` без ослабления. Здесь проверяется только совместимость
 * реэкспорта для ссылок документации.
 */
describe("экран «Книги» заменён единым «Оглавлением»", () => {
  it("реэкспортирует TocScreen без отдельной реализации", () => {
    expect(BooksScreen).toBe(TocScreen);
  });
});
