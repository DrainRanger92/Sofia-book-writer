import { describe, expect, it } from "vitest";
import { ChaptersScreen } from "./ChaptersScreen";
import { TocScreen } from "./TocScreen";

/**
 * Прежний экран «Главы» заменён единым «Оглавлением»: сценарии структуры,
 * добавления, переименования, перемещения, выбора и удаления главы перенесены
 * в `TocScreen.test.tsx` без ослабления. Здесь проверяется только совместимость
 * реэкспорта для ссылок документации.
 */
describe("экран «Главы» заменён единым «Оглавлением»", () => {
  it("реэкспортирует TocScreen без отдельной реализации", () => {
    expect(ChaptersScreen).toBe(TocScreen);
  });
});
