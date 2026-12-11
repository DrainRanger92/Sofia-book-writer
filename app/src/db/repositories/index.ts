import type {
  AuthorRepository,
  BookRepository,
  ChapterRepository,
} from "../../ports/repositories.js";
import type { Queryable } from "../query.js";
import { createAuthorRepository } from "./authors.js";
import { createBookRepository } from "./books.js";
import { createChapterRepository } from "./chapters.js";

export interface Repositories {
  authors: AuthorRepository;
  books: BookRepository;
  chapters: ChapterRepository;
}

/** Собирает Postgres-репозитории поверх пула (`pg` или `pg-mem` в тестах). */
export function createRepositories(db: Queryable): Repositories {
  return {
    authors: createAuthorRepository(db),
    books: createBookRepository(db),
    chapters: createChapterRepository(db),
  };
}
