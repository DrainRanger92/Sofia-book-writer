/**
 * Типы домена книг и глав (specs/002-mvp/plan.md §3–§4).
 *
 * Идентификаторы — UUID в виде строк (их генерирует приложение), время — UTC
 * `Date`. Владелец книги — `Book.ownerId`; глава принадлежит книге, поэтому её
 * владелец определяется через книгу, а не отдельным полем.
 */

/** Автор — он же владелец всех своих книг. */
export interface Author {
  id: string;
  telegramId: number;
  username: string | null;
  firstName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Профиль автора из Telegram-обновления. Это вход `ensureAuthor`: телеграмный
 * id — единственное, по чему автор опознаётся, остальные поля обновляются.
 */
export interface AuthorProfile {
  telegramId: number;
  username: string | null;
  firstName: string | null;
}

export interface Book {
  id: string;
  ownerId: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface Chapter {
  id: string;
  bookId: string;
  title: string;
  /** Позиция в книге: 0…n-1, уникальна в пределах книги. */
  position: number;
  /** Канонический текст главы (заполняется диктовкой и правками). */
  text: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Глава в структуре книги: без текста, зато с объёмом. */
export interface ChapterSummary {
  id: string;
  title: string;
  position: number;
  wordCount: number;
}

/**
 * Структура книги для UI: главы в порядке `position`, объём каждой и общий
 * объём. Пустая книга — это `chapters: []` и `totalWords: 0`, а не ошибка.
 */
export interface BookStructure {
  book: Book;
  /** Активная глава книги или `null`, если выбор не сделан. */
  activeChapterId: string | null;
  chapters: ChapterSummary[];
  totalWords: number;
}

/**
 * Список книг автора для UI. Пустое состояние явное: `books: []` и
 * `activeBookId: null`, исключения нет.
 */
export interface BookList {
  books: Book[];
  activeBookId: string | null;
}

/**
 * Голосовое сообщение в нормализованном виде. Поля повторяют то, что нужно
 * сценариям (длительность, тип, размер), но не типы Telegram: адаптер заполняет
 * их из update, сервисы о Bot API не знают.
 */
export interface IncomingVoice {
  fileId: string;
  durationSec: number;
  mimeType: string | null;
  fileSizeBytes: number | null;
}

/** Нажатие inline-кнопки: id нужно, чтобы ответить Telegram, `data` — наш протокол. */
export interface IncomingCallback {
  id: string;
  data: string;
  messageId: number | null;
}

/**
 * Нормализованное событие входа. Роутер и сценарии получают только его, поэтому
 * не импортируют grammY и тестируются с фейковым `MessagingPort`.
 *
 * Владелец всегда берётся из `author` (профиль из update), а не из текста или
 * callback-данных: payload считается недоверенным.
 */
export interface IncomingEvent {
  author: AuthorProfile;
  chatId: number;
  /** Текст сообщения (команда или обычный текст); `null` — его нет. */
  text: string | null;
  voice: IncomingVoice | null;
  callback: IncomingCallback | null;
}

/** Результат добавления главы: либо глава, либо просьба выбрать книгу. */
export type AddChapterResult =
  | { kind: "created"; chapter: Chapter }
  | { kind: "no-active-book" };

/** Направление перестановки главы кнопками «выше»/«ниже». */
export type MoveDirection = "up" | "down";

export interface AddChapterInput {
  title: string;
  /** Книга; `null`/отсутствие — активная книга автора. */
  bookId?: string | null;
}
