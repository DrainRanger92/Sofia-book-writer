/**
 * Преобразование доменных моделей в DTO API (specs/003-tma/plan.md §4.2).
 *
 * Мапперы общие для обработчиков книг и глав: ответ всегда собирается по схемам
 * `src/api/contracts.ts`, а внутренние поля (`ownerId`) и `Date` наружу не
 * попадают. Время отдаётся строкой ISO 8601 (UTC), чтобы JSON клиента не
 * зависел от парсера дат.
 */
import {
  DICTATION_TEXT_PREVIEW_LENGTH,
  type ApiBook,
  type ApiChapterSummary,
  type ApiChapterText,
  type DictationTextDetail,
  type DictationTextListItem,
  type DictationTextTarget,
} from "../../api/contracts.js";
import type { DictationText } from "../../domain/dictation-texts.js";
import type { Book, Chapter } from "../../domain/types.js";
import { countWords } from "../../domain/word-count.js";

/** DTO книги: без `ownerId`; `isActive` считается по активной книге автора. */
export function toApiBook(book: Book, activeBookId: string | null): ApiBook {
  return {
    id: book.id,
    title: book.title,
    isActive: book.id === activeBookId,
    createdAt: book.createdAt.toISOString(),
  };
}

/** DTO главы в структуре: объём считается по каноническому тексту главы. */
export function toApiChapterSummary(chapter: Chapter): ApiChapterSummary {
  return {
    id: chapter.id,
    title: chapter.title,
    position: chapter.position,
    wordCount: countWords(chapter.text),
  };
}

/**
 * DTO главы с полным текстом (T-005): `text` передаётся как есть, без обрезки и
 * нормализации, поэтому экран «Глава» показывает рукопись целиком. `bookId`,
 * `createdAt` и `updatedAt` не отдаются — это служебные поля БД.
 */
export function toApiChapterText(chapter: Chapter): ApiChapterText {
  return {
    id: chapter.id,
    title: chapter.title,
    position: chapter.position,
    text: chapter.text,
    wordCount: countWords(chapter.text),
  };
}

/**
 * Превью для списка не подтверждённых текстов и черновиков: первые 200
 * символов (по code points, чтобы не разрезать суррогатную пару). Полный текст
 * отдаётся только в деталях.
 */
export function toDictationTextPreview(rawText: string): string {
  const characters = [...rawText];
  if (characters.length <= DICTATION_TEXT_PREVIEW_LENGTH) {
    return rawText;
  }
  return characters.slice(0, DICTATION_TEXT_PREVIEW_LENGTH).join("");
}

function hasFormattedText(text: DictationText): boolean {
  return text.formattedText !== null && text.formattedText.trim() !== "";
}

/**
 * DTO элемента списка: без `ownerId`, `rawText`/`formattedText` целиком и
 * служебных полей (`formatAttempts`, отметки времени этапов, tombstone-поля).
 */
export function toApiDictationTextListItem(
  text: DictationText,
  target: DictationTextTarget | null,
): DictationTextListItem {
  return {
    id: text.id,
    title: text.title,
    state: text.state,
    formatStatus: text.formatStatus,
    preview: toDictationTextPreview(text.rawText),
    hasFormatted: hasFormattedText(text),
    target,
    createdAt: text.createdAt.toISOString(),
    updatedAt: text.updatedAt.toISOString(),
  };
}

/**
 * DTO деталей: полный `rawText` и `formattedText`, статусы и цель, но без
 * владельца и служебных полей хранения.
 */
export function toApiDictationTextDetail(
  text: DictationText,
  target: DictationTextTarget | null,
): DictationTextDetail {
  return {
    id: text.id,
    title: text.title,
    state: text.state,
    formatStatus: text.formatStatus,
    rawText: text.rawText,
    formattedText: text.formattedText,
    target,
    createdAt: text.createdAt.toISOString(),
    updatedAt: text.updatedAt.toISOString(),
  };
}
