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

/**
 * Операция плана правки (specs/002-mvp/plan.md §5.3). План содержит только
 * проверяемые операции, которые сервис правок применяет детерминированно,
 * поэтому свободного текста «перепиши главу» в плане нет.
 *
 * Индексы абзацев — 0-based, абзацы разделены пустой строкой. Операции
 * применяются по порядку, и каждая видит результат предыдущих.
 */
export type EditOperation =
  /** Заменить абзац `paragraphIndex` более коротким текстом. */
  | { type: "shorten_paragraph"; paragraphIndex: number; text: string }
  /** Переставить абзац `from` на место `to`. */
  | { type: "move_block"; from: number; to: number }
  /** Удалить последний абзац главы. */
  | { type: "delete_last" }
  /** Заменить первое вхождение `find` на `replace` (пустой `replace` — удаление). */
  | { type: "replace_text"; find: string; replace: string };

/**
 * Готовый к подтверждению план правки. `summary` — короткое описание для
 * автора, `previewText` — результат детерминированного применения операций,
 * `baseHash` — SHA-256 текста главы, к которому план применим: правка не
 * должна попасть на другую версию рукописи. `baseHash` и `previewText`
 * считает приложение, а не модель.
 */
export interface EditPlan {
  summary: string;
  operations: EditOperation[];
  previewText: string;
  baseHash: string;
}

export interface AddChapterInput {
  title: string;
  /** Книга; `null`/отсутствие — активная книга автора. */
  bookId?: string | null;
}

/**
 * Статус правки в `edits` (specs/002-mvp/plan.md §4). `proposed` — план показан
 * автору и ждёт решения, `applied` — применён, `rejected` — автор отказался,
 * `undone` — отменён после применения (T-011).
 */
export type EditStatus = "proposed" | "applied" | "rejected" | "undone";

/**
 * Правка главы: снимок текста до применения, план и привязка к версии рукописи.
 * `baseHash` — SHA-256 `beforeText`, по нему подтверждение понимает, что глава
 * изменилась после построения плана, и не применяет устаревший план.
 */
export interface Edit {
  id: string;
  chapterId: string;
  authorId: string;
  /** Инструкция автора (голосом или текстом); в логи не попадает. */
  instruction: string;
  plan: EditPlan;
  status: EditStatus;
  beforeText: string;
  /** Текст после применения; `null`, пока правка не применена. */
  afterText: string | null;
  baseHash: string;
  createdAt: Date;
  appliedAt: Date | null;
  undoneAt: Date | null;
}
