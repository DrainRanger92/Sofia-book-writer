/**
 * Чистый рендерер DOCX для экспорта (specs/002-mvp/plan.md §5.5).
 *
 * OOXML-контейнер собирает пакет `docx`: книга — заголовок первого уровня,
 * главы — второго уровня и абзацы текста в порядке `position`; одна глава —
 * заголовок первого уровня и текст. Рендерер не знает ни файловой системы, ни
 * Telegram, ни базы, поэтому проверяется без сети и LibreOffice: тест
 * распаковывает архив и читает `word/document.xml`.
 *
 * Кириллица попадает в XML как UTF-8; заголовки заранее схлопываются в одну
 * строку (`sanitizeHeading`), чтобы перевод строки в названии не создал
 * поддельный заголовок.
 */
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import {
  exportFileName,
  normalizeBody,
  sanitizeHeading,
  type FileNameFallback,
  type RenderableChapter,
} from "./common.js";

/** MIME DOCX-файла в `MessagingPort.sendDocument`. */
export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Расширение временного файла и имени файла в чате. */
export const DOCX_EXTENSION = "docx";

/** Заголовок документа; пустой текст не создаёт пустую строку в файле. */
function heading(
  text: string,
  level: typeof HeadingLevel.HEADING_1 | typeof HeadingLevel.HEADING_2,
): Paragraph {
  return new Paragraph({
    heading: level,
    children: [new TextRun({ text })],
  });
}

/**
 * Абзацы текста главы: пустая строка (`\n\n`) разделяет абзацы, одиночный
 * перевод строки остаётся мягким переносом внутри абзаца. Так рукопись
 * сохраняет авторскую разбивку, а не превращается в один абзац.
 */
function bodyParagraphs(text: string): Paragraph[] {
  const normalized = normalizeBody(text);
  if (normalized === "") {
    return [];
  }
  return normalized.split(/\n{2,}/u).map((block) => {
    const lines = block.split("\n");
    return new Paragraph({
      children: lines.map((line, index) =>
        index === 0
          ? new TextRun({ text: line })
          : new TextRun({ text: line, break: 1 }),
      ),
    });
  });
}

/** Собирает OOXML-архив из готовых абзацев и возвращает байты файла. */
async function pack(children: readonly Paragraph[], title: string): Promise<Uint8Array> {
  const document = new Document({
    creator: "София",
    title,
    description: "Экспорт книги из Telegram-бота «София»",
    sections: [{ children: [...children] }],
  });
  const buffer = await Packer.toBuffer(document);
  return new Uint8Array(buffer);
}

/**
 * Вся книга: заголовок книги, затем главы второго уровня и их абзацы в порядке
 * `position`. Порядок берётся из `position`, а не из порядка массива.
 */
export async function renderBookDocx(
  bookTitle: string,
  chapters: readonly RenderableChapter[],
): Promise<Uint8Array> {
  const ordered = [...chapters].sort((left, right) => left.position - right.position);
  const children: Paragraph[] = [heading(sanitizeHeading(bookTitle), HeadingLevel.HEADING_1)];
  for (const chapter of ordered) {
    children.push(heading(sanitizeHeading(chapter.title), HeadingLevel.HEADING_2));
    children.push(...bodyParagraphs(chapter.text));
  }
  return pack(children, sanitizeHeading(bookTitle));
}

/** Одна глава: заголовок первого уровня и текст без остальных глав книги. */
export async function renderChapterDocx(chapter: RenderableChapter): Promise<Uint8Array> {
  const title = sanitizeHeading(chapter.title);
  return pack([heading(title, HeadingLevel.HEADING_1), ...bodyParagraphs(chapter.text)], title);
}

/** Имя отправляемого файла: слаг названия книги/главы и дата UTC. */
export function docxFileName(
  title: string,
  date: Date,
  fallback: FileNameFallback,
): string {
  return exportFileName(title, date, fallback, DOCX_EXTENSION);
}
