/**
 * Сессия TMA: идемпотентно создаёт или находит автора по проверенному
 * `telegram_id` и отдаёт только публичные данные (specs/003-tma/plan.md §4.2).
 *
 * Владелец здесь — автор из подписи `initData`. Сервис не знает про HTTP и
 * Telegram SDK, поэтому проверяется на `pg-mem` без сети. Внутренний UUID
 * автора и `telegram_id` наружу не отдаются: UI они не нужны.
 */
import type { AuthorProfile } from "../domain/types.js";
import type { AuthorService } from "./authors.js";
import type { BookService } from "./books.js";
import type { ChapterService } from "./chapters.js";

export interface SessionActiveBook {
  id: string;
  title: string;
}

export interface SessionActiveChapter {
  id: string;
  title: string;
  position: number;
}

/** Публичный профиль автора: имя и username, без id и telegram_id. */
export interface SessionAuthor {
  firstName: string | null;
  username: string | null;
}

export interface AuthorSession {
  author: SessionAuthor;
  /** Активная книга владельца; `null` — книг ещё нет или выбор сброшен. */
  activeBook: SessionActiveBook | null;
  /** Активная глава активной книги; `null` — глава не выбрана. */
  activeChapter: SessionActiveChapter | null;
}

export interface SessionService {
  /** Создаёт/находит автора и возвращает его активный контекст. */
  getSession(profile: AuthorProfile): Promise<AuthorSession>;
}

export interface SessionServiceDeps {
  authors: AuthorService;
  books: BookService;
  chapters: ChapterService;
}

export function createSessionService({
  authors,
  books,
  chapters,
}: SessionServiceDeps): SessionService {
  return {
    async getSession(profile) {
      // `ensureAuthor` — upsert по `telegram_id`: повторный запрос не создаёт
      // второго автора, а только обновляет имя/username.
      const author = await authors.ensureAuthor(profile);
      const [activeBook, activeChapter] = await Promise.all([
        books.getActiveBook(author.id),
        chapters.getActiveChapter(author.id),
      ]);
      return {
        author: {
          firstName: author.firstName,
          username: author.username,
        },
        activeBook:
          activeBook === null ? null : { id: activeBook.id, title: activeBook.title },
        activeChapter:
          activeChapter === null
            ? null
            : {
                id: activeChapter.id,
                title: activeChapter.title,
                position: activeChapter.position,
              },
      };
    },
  };
}
