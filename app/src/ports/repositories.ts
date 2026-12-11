/**
 * Порты репозиториев: доменные сервисы работают только через этот контракт,
 * поэтому не импортируют `pg` и тестируются на `pg-mem`.
 *
 * Правила изоляции по владельцу:
 * - у книг и глав `ownerId` — первый аргумент каждого метода, включая чтение по
 *   id; метода «получить книгу/главу по одному id» в контракте нет;
 * - чужой или несуществующий объект даёт `null`/`false`, чтобы сервис отдал
 *   одинаковый `NotFoundError` и не раскрыл чужие данные;
 * - у автора владелец — он сам: методы принимают `telegramId` из обновления
 *   Telegram, а не произвольный id, поэтому прочитать автора «по id» нельзя.
 */

import type { Author, AuthorProfile, Book, Chapter } from "../domain/types.js";

export interface AuthorRepository {
  /** Идемпотентный upsert по `telegram_id`: создаёт автора или обновляет профиль. */
  ensureByTelegramId(profile: AuthorProfile): Promise<Author>;
  /** Автор по telegram id из обновления; `null` — автора ещё нет. */
  findByTelegramId(telegramId: number): Promise<Author | null>;
}

export interface NewBook {
  title: string;
}

export interface BookRepository {
  create(ownerId: string, input: NewBook): Promise<Book>;
  /** Книги автора в порядке создания; пустой массив — валидное состояние. */
  list(ownerId: string): Promise<Book[]>;
  findById(ownerId: string, bookId: string): Promise<Book | null>;
  /** `true` — книга удалена; `false` — не найдена или чужая. */
  delete(ownerId: string, bookId: string): Promise<boolean>;
  /** Активная книга автора из `author_settings`; `null` — выбор не сделан. */
  getActiveBookId(ownerId: string): Promise<string | null>;
  /**
   * Сохраняет активную книгу (или сбрасывает выбор при `null`). `false` —
   * книга не принадлежит автору.
   */
  setActiveBookId(ownerId: string, bookId: string | null): Promise<boolean>;
}

export interface NewChapter {
  title: string;
  text?: string;
}

export interface ChapterRepository {
  /**
   * Добавляет главу в конец книги (позиция = max + 1). `null` — книга не
   * принадлежит автору.
   */
  create(ownerId: string, bookId: string, input: NewChapter): Promise<Chapter | null>;
  /** Главы книги в порядке `position`, с текстом; чужая книга даёт `[]`. */
  listByBook(ownerId: string, bookId: string): Promise<Chapter[]>;
  findById(ownerId: string, chapterId: string): Promise<Chapter | null>;
  /** `null` — глава не найдена или чужая. */
  rename(ownerId: string, chapterId: string, title: string): Promise<Chapter | null>;
  /**
   * Переписывает позиции глав в заданном порядке (0…n-1). `null` — набор id не
   * совпадает с главами книги (устаревший список в UI) или книга чужая.
   */
  reorder(
    ownerId: string,
    bookId: string,
    orderedChapterIds: readonly string[],
  ): Promise<Chapter[] | null>;
  /** `true` — глава удалена; `false` — не найдена или чужая. */
  delete(ownerId: string, chapterId: string): Promise<boolean>;
  /** Активная глава книги из `book_settings`; `null` — выбор не сделан. */
  getActiveChapterId(ownerId: string, bookId: string): Promise<string | null>;
  /**
   * Сохраняет активную главу книги (или сбрасывает выбор при `null`). `false` —
   * глава не принадлежит книге/автору.
   */
  setActiveChapterId(
    ownerId: string,
    bookId: string,
    chapterId: string | null,
  ): Promise<boolean>;
}
