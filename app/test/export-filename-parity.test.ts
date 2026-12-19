/**
 * Паритет имени файла экспорта между UI и сервером (T-020).
 *
 * Предпросмотр «Будет отправлен: …» в TMA показывает имя, которое сервер
 * отправит в чат: `<транслит-слаг>-<YYYY-MM-DD UTC>.<md|docx>` (ADR-012/013).
 * UI-модуль `web/src/lib/export-filename.ts` намеренно не импортирует серверный
 * код, поэтому этот тест сверяет его с `exportFileName`, `transliterateToSlug`,
 * `exportDate` и рендерерами `markdownFileName`/`docxFileName` на одном наборе
 * входов. Любое расхождение компонента имени (слага, фолбэка, даты UTC или
 * расширения) роняет тест.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  exportDate as serverExportDate,
  exportFileName as serverExportFileName,
  transliterateToSlug as serverTransliterateToSlug,
} from "../src/adapters/export/common.js";
import { docxFileName } from "../src/adapters/export/docx.js";
import { markdownFileName } from "../src/adapters/export/markdown.js";
import {
  exportDate,
  exportFileName,
  transliterateToSlug,
  type ExportFileExtension,
  type ExportFileNameFallback,
} from "../web/src/lib/export-filename.js";

const LONG_TITLE = `${"Очень длинное название книги ".repeat(12)}конец`;
const TITLES = [
  "Моя книга: черновик",
  "Глава 1. Начало",
  "Щука, ёж, юла, яма, цыплёнок, хвост, чай",
  "Їжак і ґанок, єнот",
  "Hello, World! 2026",
  "  Пробелы   и\tтабы  ",
  "Книга\nс переводом",
  "!!! ??? —",
  "",
  "   ",
  LONG_TITLE,
] as const;

const FALLBACKS: readonly ExportFileNameFallback[] = ["book", "chapter"];

/** Даты по обе стороны полуночи UTC: имя меняется вместе с календарным днём. */
const DATES = [
  new Date("2026-02-14T23:59:59.999Z"),
  new Date("2026-02-15T00:00:00.000Z"),
] as const;

const FORMATS: ReadonlyArray<{
  readonly format: "markdown" | "docx";
  readonly extension: ExportFileExtension;
  readonly serverRenderFileName: (
    title: string,
    date: Date,
    fallback: ExportFileNameFallback,
  ) => string;
}> = [
  {
    format: "markdown",
    extension: "md",
    serverRenderFileName: markdownFileName,
  },
  { format: "docx", extension: "docx", serverRenderFileName: docxFileName },
];

describe("имя файла экспорта: UI-правило совпадает с серверным", () => {
  it("слаг, дата UTC, фолбэк, расширение и оба формата паритетны на общем наборе входов", () => {
    // Набор покрывает кириллицу, латиницу, пробелы/пунктуацию, пустое и
    // длинное (>200) название, оба фолбэка и даты до/после полуночи UTC.
    expect(LONG_TITLE.length).toBeGreaterThan(200);
    expect(new Set(TITLES.map((title) => transliterateToSlug(title))).size).toBeGreaterThan(3);

    for (const title of TITLES) {
      expect(transliterateToSlug(title), `слаг: ${JSON.stringify(title)}`).toBe(
        serverTransliterateToSlug(title),
      );
      for (const fallback of FALLBACKS) {
        for (const date of DATES) {
          expect(exportDate(date), `дата: ${date.toISOString()}`).toBe(
            serverExportDate(date),
          );
          for (const format of FORMATS) {
            const uiName = exportFileName(
              title,
              date,
              fallback,
              format.extension,
            );
            const serverName = serverExportFileName(
              title,
              date,
              fallback,
              format.extension,
            );
            const rendererName = format.serverRenderFileName(
              title,
              date,
              fallback,
            );
            const label = `${JSON.stringify(title)} / ${fallback} / ${date.toISOString()} / ${format.format}`;
            expect(uiName, label).toBe(serverName);
            expect(uiName, label).toBe(rendererName);
          }
        }
      }
    }
  });

  it("фиксирует ожидаемые фолбэки, дату и расширение для всех компонентов", () => {
    const beforeMidnight = new Date("2026-02-14T23:59:59.999Z");
    const afterMidnight = new Date("2026-02-15T00:00:00.000Z");

    expect(exportFileName("Моя книга: черновик", beforeMidnight, "book", "md")).toBe(
      "moya-kniga-chernovik-2026-02-14.md",
    );
    expect(exportFileName("", afterMidnight, "chapter", "docx")).toBe(
      "chapter-2026-02-15.docx",
    );
    expect(exportFileName("   !!!   ", beforeMidnight, "book", "docx")).toBe(
      "book-2026-02-14.docx",
    );
    expect(exportFileName(LONG_TITLE, afterMidnight, "chapter", "md")).toMatch(
      /^[a-z0-9-]+-2026-02-15\.md$/u,
    );
    expect(transliterateToSlug(LONG_TITLE)).toHaveLength(60);
    expect(exportDate(beforeMidnight)).toBe("2026-02-14");
    expect(exportDate(afterMidnight)).toBe("2026-02-15");
  });

  it("модуль UI не импортирует серверный код, zod, React и сеть", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../web/src/lib/export-filename.ts", import.meta.url)),
      "utf8",
    );
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(code).not.toMatch(/^\s*import\b/mu);
    expect(code).not.toMatch(/\b(?:zod|react|fetch|XMLHttpRequest)\b/u);
  });
});
