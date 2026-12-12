/**
 * Преобразование доменных моделей в DTO API (specs/003-tma/plan.md §4.2).
 *
 * Мапперы общие для обработчиков книг и глав: ответ всегда собирается по схемам
 * `src/api/contracts.ts`, а внутренние поля (`ownerId`) и `Date` наружу не
 * попадают. Время отдаётся строкой ISO 8601 (UTC), чтобы JSON клиента не
 * зависел от парсера дат.
 */
import type {
  ApiBook,
  ApiChapterSummary,
  ApiChapterText,
} from "../../api/contracts.js";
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
