/**
 * Роутер входящих событий: разбирает команды, текст и callback-данные и
 * вызывает доменные сервисы. Работает только с `IncomingEvent` и
 * `MessagingPort`, поэтому не импортирует grammY и тестируется с фейковым портом.
 *
 * Инварианты безопасности:
 * - владелец всегда берётся из `event.author` (профиль из update), никогда из
 *   текста или callback-данных;
 * - чужой/неизвестный id обрабатывается сервисом с `ownerId` и даёт одинаковый
 *   ответ «Книга не найдена.» без названий, id и других данных;
 * - в логи не попадают текст сообщения и содержимое callback.
 */
import { NotFoundError, ValidationError } from "../domain/errors.js";
import { exportEmptyBookText } from "../domain/export.js";
import { normalizeTitle } from "../domain/title.js";
import type {
  Author,
  Book,
  ChapterSummary,
  IncomingEvent,
  MoveDirection,
} from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { InlineKeyboard, MessagingPort } from "../ports/messaging.js";
import {
  parseCallbackData,
  type CallbackAction,
} from "../adapters/telegram/callback-data.js";
import {
  booksKeyboard,
  chaptersKeyboard,
  editDecisionKeyboard,
  exportBooksKeyboard,
  exportCancelKeyboard,
  exportChaptersKeyboard,
  exportFormatKeyboard,
  exportScopeKeyboard,
  mainMenuKeyboard,
} from "../adapters/telegram/keyboards.js";
import {
  AMBIGUOUS_BOOK_TITLE,
  AMBIGUOUS_CHAPTER_TITLE,
  AUDIO_UNAVAILABLE,
  BOOKS_EMPTY,
  BOOK_NEW_USAGE,
  BOOK_NOT_FOUND,
  BOOK_SWITCH_USAGE,
  CALLBACK_OUTDATED,
  CHAPTERS_NO_ACTIVE_BOOK,
  CHAPTER_NEW_USAGE,
  CHAPTER_NOT_FOUND,
  CHAPTER_RENAME_USAGE,
  CHAPTER_SWITCH_USAGE,
  DICTATION_BUSY,
  DICTATION_EMPTY,
  EDIT_INSTRUCTION_EMPTY,
  EDIT_INVALID_PLAN,
  EDIT_NOTHING_TO_UNDO,
  EDIT_NOT_ACTIVE_CHAPTER,
  EDIT_NOT_FOUND,
  EDIT_REJECTED,
  EDIT_STALE,
  EDIT_UNDO_CHAPTER_CHANGED,
  EDIT_VOICE_PROMPT,
  EXPORT_CANCELLED,
  EXPORT_CHOOSE_BOOK,
  EXPORT_NO_BOOKS,
  FORMATTING_FAILED,
  HELP_TEXT,
  INTERNAL_ERROR,
  NO_ACTIVE_CHAPTER,
  PENDING_CHOOSE_BOOK,
  PENDING_EXPIRED,
  PENDING_NO_BOOKS,
  TEXT_EMPTY,
  UNKNOWN_COMMAND,
  VOICE_DOWNLOAD_FAILED,
  VOICE_MISSING_FILE,
  VOICE_NOT_STORED,
  VOICE_TOO_LARGE,
  bookCreatedText,
  bookSwitchedText,
  booksText,
  chapterCreatedText,
  chapterMovedText,
  chapterRenamedText,
  chapterSelectedText,
  chaptersText,
  dictationSavedText,
  editAlreadyDecidedText,
  editAppliedText,
  editPlanningFailedText,
  editPreviewLines,
  editProposedText,
  editUndoneText,
  exportChooseChapterText,
  exportChooseFormatText,
  exportChooseScopeText,
  invalidTitleText,
  pendingAppliedText,
  pendingEmptyBookText,
  pendingSavedText,
  pendingSelectChapterText,
  startText,
  structureText,
  transcriptionFailedText,
  voiceTooLongText,
} from "../adapters/telegram/texts.js";
import type { AuthorService } from "./authors.js";
import type { BookService } from "./books.js";
import type { ChapterService } from "./chapters.js";
import type {
  DictationResult,
  DictationService,
  VoiceIntakeRejection,
} from "./dictation.js";
import type { EditProposeResult, EditService } from "./edits.js";
import type { ExportScope, ExportService } from "./export.js";
import type { ExportFormat } from "../adapters/export/renderers.js";

export interface RouterDeps {
  authors: AuthorService;
  books: BookService;
  chapters: ChapterService;
  /** Сквозной сценарий диктовки: ASR/LLM → конец активной главы. */
  dictation: DictationService;
  /** Правки голосом и текстом: план → подтверждение/отказ. */
  edits: EditService;
  /** Экспорт книги/главы в Markdown/DOCX: файл уходит в чат (T-014). */
  exporter: ExportService;
  messaging: MessagingPort;
  logger: Logger;
}

export interface Router {
  /** Обрабатывает одно нормализованное событие; ошибки не выходят наружу. */
  handle(event: IncomingEvent): Promise<void>;
}

interface ParsedCommand {
  name: string;
  args: string;
}

type BookMatch =
  | { kind: "one"; book: Book }
  | { kind: "many"; books: Book[] }
  | { kind: "none" };

type ChapterMatch =
  | { kind: "one"; chapter: ChapterSummary }
  | { kind: "many"; chapters: ChapterSummary[] }
  | { kind: "none" };

/**
 * Разбирает команду Telegram: `/book_new`, `/book_new@bot Название`, лишние
 * пробелы. Возвращает `null`, если текст не является командой.
 */
export function parseCommand(text: string): ParsedCommand | null {
  const value = text.trim();
  const match = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(value);
  if (match === null) {
    return null;
  }
  return {
    name: (match[1] ?? "").toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

/**
 * Ищет книгу по номеру в списке (1…n) или по названию. Сравнение названий
 * нечувствительно к регистру и лишним пробелам; неоднозначность возвращается
 * явно, чтобы UI предложил кнопки.
 */
export function resolveBook(books: readonly Book[], raw: string): BookMatch {
  const value = raw.trim();
  if (value === "") {
    return { kind: "none" };
  }
  if (/^\d+$/u.test(value)) {
    const book = books[Number(value) - 1];
    if (book !== undefined) {
      return { kind: "one", book };
    }
    // Номер вне списка: возможно, книга так и называется — проверяем название.
  }

  let title: string;
  try {
    title = normalizeTitle(value, "book");
  } catch {
    return { kind: "none" };
  }
  const key = title.toLocaleLowerCase("ru");
  const matches = books.filter(
    (book) => book.title.toLocaleLowerCase("ru") === key,
  );
  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length > 1) {
    return { kind: "many", books: matches };
  }
  const [book] = matches;
  return book === undefined ? { kind: "none" } : { kind: "one", book };
}

/** Форма события для безопасного лога: без текста и callback-данных. */
function eventKind(event: IncomingEvent): "callback" | "voice" | "text" {
  if (event.callback !== null) {
    return "callback";
  }
  return event.voice !== null ? "voice" : "text";
}

/** Одинаковый ответ для чужого и несуществующего объекта, без деталей. */
function notFoundText(error: NotFoundError): string {
  return error.resource === "chapter" ? CHAPTER_NOT_FOUND : BOOK_NOT_FOUND;
}

/**
 * Ищет главу по номеру в списке (1…n) или по названию. Сравнение названий
 * нечувствительно к регистру и лишним пробелам, неоднозначность возвращается
 * явно — UI предложит кнопки.
 */
export function resolveChapter(
  chapters: readonly ChapterSummary[],
  raw: string,
): ChapterMatch {
  const value = raw.trim();
  if (value === "") {
    return { kind: "none" };
  }
  if (/^\d+$/u.test(value)) {
    const chapter = chapters[Number(value) - 1];
    if (chapter !== undefined) {
      return { kind: "one", chapter };
    }
    // Номер вне списка: возможно, глава так и называется — проверяем название.
  }

  let title: string;
  try {
    title = normalizeTitle(value, "chapter");
  } catch {
    return { kind: "none" };
  }
  const key = title.toLocaleLowerCase("ru");
  const matches = chapters.filter(
    (chapter) => chapter.title.toLocaleLowerCase("ru") === key,
  );
  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length > 1) {
    return { kind: "many", chapters: matches };
  }
  const [chapter] = matches;
  return chapter === undefined ? { kind: "none" } : { kind: "one", chapter };
}

export function createRouter(deps: RouterDeps): Router {
  const { authors, books, chapters, dictation, edits, exporter, messaging, logger } = deps;

  async function send(
    chatId: number,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    await messaging.sendMessage(chatId, text, keyboard);
  }

  async function showStart(author: Author, chatId: number): Promise<void> {
    await send(chatId, startText(author.firstName), mainMenuKeyboard());
  }

  async function showBooks(ownerId: string, chatId: number): Promise<void> {
    const list = await books.listBooks(ownerId);
    if (list.books.length === 0) {
      await send(chatId, BOOKS_EMPTY, mainMenuKeyboard());
      return;
    }
    await send(chatId, booksText(list), booksKeyboard(list));
  }

  /**
   * Переключает активную книгу. Если ждёт отложенная расшифровка, сразу
   * показывает главы новой книги: автор выбирает главу, и текст применяется.
   * Просроченный текст не применяется, но автор видит сообщение об истечении.
   */
  async function switchTo(
    author: Author,
    chatId: number,
    bookId: string,
  ): Promise<void> {
    const book = await books.switchActiveBook(author.id, bookId);
    const pending = await dictation.getPendingState(author.id);
    if (pending.kind === "expired") {
      await send(
        chatId,
        `${bookSwitchedText(book.title)}\n\n${PENDING_EXPIRED}`,
        mainMenuKeyboard(),
      );
      return;
    }
    if (pending.kind === "active") {
      const structure = await chapters.getStructure(author.id);
      if (structure !== null && structure.chapters.length > 0) {
        await send(
          chatId,
          pendingSelectChapterText(book.title),
          chaptersKeyboard(structure),
        );
        return;
      }
      await send(
        chatId,
        `${bookSwitchedText(book.title)}\n\n${pendingEmptyBookText(book.title)}`,
        mainMenuKeyboard(),
      );
      return;
    }
    await send(chatId, bookSwitchedText(book.title), mainMenuKeyboard());
  }

  async function switchByArgument(
    author: Author,
    chatId: number,
    raw: string,
  ): Promise<void> {
    if (raw.trim() === "") {
      await send(chatId, BOOK_SWITCH_USAGE, mainMenuKeyboard());
      return;
    }
    const list = await books.listBooks(author.id);
    if (list.books.length === 0) {
      await send(chatId, BOOKS_EMPTY, mainMenuKeyboard());
      return;
    }
    const match = resolveBook(list.books, raw);
    if (match.kind === "none") {
      await send(chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
      return;
    }
    if (match.kind === "many") {
      await send(
        chatId,
        AMBIGUOUS_BOOK_TITLE,
        booksKeyboard({ books: match.books, activeBookId: list.activeBookId }),
      );
      return;
    }
    await switchTo(author, chatId, match.book.id);
  }

  /**
   * Показывает, куда применить отложенную расшифровку: книги (если активной
   * нет) или главы активной книги. Текст уже сохранён, поэтому выбор можно
   * продолжить позже — pending живёт до TTL.
   */
  async function showPendingSelection(
    author: Author,
    chatId: number,
    result: Extract<DictationResult, { kind: "pending-saved" }>,
  ): Promise<void> {
    const saved = pendingSavedText(result.savedWords, result.ttlMinutes);
    const list = await books.listBooks(author.id);
    if (list.books.length === 0) {
      await send(chatId, `${saved}\n\n${PENDING_NO_BOOKS}`, mainMenuKeyboard());
      return;
    }

    const structure = await chapters.getStructure(author.id);
    if (structure === null) {
      await send(chatId, `${saved}\n\n${PENDING_CHOOSE_BOOK}`, booksKeyboard(list));
      return;
    }
    if (structure.chapters.length === 0) {
      await send(
        chatId,
        `${saved}\n\n${pendingEmptyBookText(structure.book.title)}`,
        booksKeyboard(list),
      );
      return;
    }
    await send(
      chatId,
      `${saved}\n\n${pendingSelectChapterText(structure.book.title)}`,
      chaptersKeyboard(structure),
    );
  }

  /**
   * Применяет отложенный текст к только что выбранной главе. Просроченный
   * текст не меняет главу, повторный выбор ничего не дублирует: сценарий сам
   * проверяет TTL и атомарно помечает запись применённой.
   */
  async function applyPendingAfterSelection(
    author: Author,
    chatId: number,
    chapter: Pick<ChapterSummary, "id" | "title">,
  ): Promise<void> {
    const applied = await dictation.applyPending(author.id, chapter.id);
    switch (applied.kind) {
      case "applied":
        await showChapters(
          author.id,
          chatId,
          pendingAppliedText(applied.chapterTitle, applied.addedWords),
        );
        return;
      case "expired":
        await showChapters(
          author.id,
          chatId,
          `${chapterSelectedText(chapter.title)}\n\n${PENDING_EXPIRED}`,
        );
        return;
      case "none":
        await showChapters(author.id, chatId, chapterSelectedText(chapter.title));
        return;
    }
  }

  async function createBook(
    author: Author,
    chatId: number,
    rawTitle: string,
  ): Promise<void> {
    try {
      const book = await books.createBook(author.id, rawTitle);
      await send(chatId, bookCreatedText(book.title), mainMenuKeyboard());
    } catch (error) {
      if (error instanceof ValidationError) {
        await send(chatId, invalidTitleText(error.message), mainMenuKeyboard());
        return;
      }
      throw error;
    }
  }

  /**
   * Показывает главы активной книги. `prefix` — результат действия (глава
   * создана/переименована/перемещена), чтобы не отправлять два сообщения.
   */
  async function showChapters(
    ownerId: string,
    chatId: number,
    prefix?: string,
  ): Promise<void> {
    const structure = await chapters.getStructure(ownerId);
    if (structure === null) {
      await send(chatId, CHAPTERS_NO_ACTIVE_BOOK, mainMenuKeyboard());
      return;
    }
    const text =
      prefix === undefined ? chaptersText(structure) : `${prefix}\n\n${chaptersText(structure)}`;
    await send(chatId, text, chaptersKeyboard(structure));
  }

  async function showStructure(ownerId: string, chatId: number): Promise<void> {
    const structure = await chapters.getStructure(ownerId);
    if (structure === null) {
      await send(chatId, CHAPTERS_NO_ACTIVE_BOOK, mainMenuKeyboard());
      return;
    }
    await send(chatId, structureText(structure), chaptersKeyboard(structure));
  }

  /**
   * Меню экспорта (T-014). Шаг 1: только книги владельца. Активная книга и
   * глава не нужны — выбор целиком задаётся кнопками.
   */
  async function showExportBooks(author: Author, chatId: number): Promise<void> {
    const list = await books.listBooks(author.id);
    if (list.books.length === 0) {
      await send(chatId, EXPORT_NO_BOOKS, mainMenuKeyboard());
      return;
    }
    await send(chatId, EXPORT_CHOOSE_BOOK, exportBooksKeyboard(list.books));
  }

  /**
   * Шаг 2: всю книгу или одну главу. Книга читается с `ownerId`, поэтому
   * чужой/устаревший id даёт `NotFoundError` → «Книга не найдена.» без названий.
   */
  async function showExportScope(
    author: Author,
    chatId: number,
    bookId: string,
  ): Promise<void> {
    const structure = await chapters.getStructure(author.id, bookId);
    if (structure === null) {
      await send(chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
      return;
    }
    await send(
      chatId,
      exportChooseScopeText(structure.book.title),
      exportScopeKeyboard(bookId),
    );
  }

  /** Шаг 3 для главы: только главы выбранной книги владельца. */
  async function showExportChapters(
    author: Author,
    chatId: number,
    bookId: string,
  ): Promise<void> {
    const structure = await chapters.getStructure(author.id, bookId);
    if (structure === null) {
      await send(chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
      return;
    }
    if (structure.chapters.length === 0) {
      await send(chatId, exportEmptyBookText(structure.book.title), exportCancelKeyboard());
      return;
    }
    await send(
      chatId,
      exportChooseChapterText(structure.book.title),
      exportChaptersKeyboard(structure.chapters),
    );
  }

  /**
   * Шаг 3 для формата: перед показом кнопок проверяем владельца выбранной книги
   * или главы. Подделанный callback не раскрывает данные — только «не найдено».
   */
  async function showExportFormat(
    author: Author,
    chatId: number,
    scope: ExportScope,
    targetId: string,
  ): Promise<void> {
    if (scope === "book") {
      const structure = await chapters.getStructure(author.id, targetId);
      if (structure === null) {
        await send(chatId, BOOK_NOT_FOUND, mainMenuKeyboard());
        return;
      }
      await send(
        chatId,
        exportChooseFormatText(structure.book.title, "book"),
        exportFormatKeyboard("book", targetId),
      );
      return;
    }
    const chapter = await chapters.getChapter(author.id, targetId);
    await send(
      chatId,
      exportChooseFormatText(chapter.title, "chapter"),
      exportFormatKeyboard("chapter", targetId),
    );
  }

  /**
   * Шаг 4: сервис экспорта сам читает книгу/главу с `ownerId`, рендерит формат и
   * удаляет временный файл после `sendDocument`. Чужой id даёт `NotFoundError`.
   * Пустая книга — не файл, а сообщение: сервис не отправляет его сам (T-013),
   * поэтому бот показывает текст результата в чате.
   */
  async function exportByCallback(
    author: Author,
    chatId: number,
    scope: ExportScope,
    targetId: string,
    format: ExportFormat,
  ): Promise<void> {
    if (scope === "book") {
      const result = await exporter.exportBook(author.id, chatId, targetId, format);
      if (result.kind === "empty-book") {
        await send(chatId, result.message);
      }
      return;
    }
    await exporter.exportChapter(author.id, chatId, targetId, format);
  }

  async function createChapter(
    author: Author,
    chatId: number,
    rawTitle: string,
  ): Promise<void> {
    try {
      const result = await chapters.addChapter(author.id, { title: rawTitle });
      if (result.kind === "no-active-book") {
        await send(chatId, CHAPTERS_NO_ACTIVE_BOOK, mainMenuKeyboard());
        return;
      }
      // Новая глава сразу становится активной: если ждёт отложенная
      // расшифровка, она применяется к ней, а не остаётся висеть до TTL.
      const applied = await dictation.applyPending(author.id, result.chapter.id);
      const created = chapterCreatedText(result.chapter.title);
      if (applied.kind === "applied") {
        await showChapters(
          author.id,
          chatId,
          `${created}\n\n${pendingAppliedText(applied.chapterTitle, applied.addedWords)}`,
        );
        return;
      }
      if (applied.kind === "expired") {
        await showChapters(
          author.id,
          chatId,
          `${created}\n\n${PENDING_EXPIRED}`,
        );
        return;
      }
      await showChapters(author.id, chatId, created);
    } catch (error) {
      if (error instanceof ValidationError) {
        await send(
          chatId,
          invalidTitleText(error.message, CHAPTER_NEW_USAGE),
          mainMenuKeyboard(),
        );
        return;
      }
      throw error;
    }
  }

  async function renameActiveChapter(
    author: Author,
    chatId: number,
    rawTitle: string,
  ): Promise<void> {
    const active = await chapters.getActiveChapter(author.id);
    if (active === null) {
      await send(chatId, NO_ACTIVE_CHAPTER, mainMenuKeyboard());
      return;
    }
    try {
      const renamed = await chapters.renameChapter(author.id, active.id, rawTitle);
      await showChapters(author.id, chatId, chapterRenamedText(renamed.title));
    } catch (error) {
      if (error instanceof ValidationError) {
        await send(
          chatId,
          invalidTitleText(error.message, CHAPTER_RENAME_USAGE),
          mainMenuKeyboard(),
        );
        return;
      }
      throw error;
    }
  }

  async function moveActiveChapter(
    author: Author,
    chatId: number,
    direction: MoveDirection,
  ): Promise<void> {
    const active = await chapters.getActiveChapter(author.id);
    if (active === null) {
      await send(chatId, NO_ACTIVE_CHAPTER, mainMenuKeyboard());
      return;
    }
    await chapters.moveChapter(author.id, active.id, direction);
    await showChapters(author.id, chatId, chapterMovedText(active.title));
  }

  async function switchChapterByArgument(
    author: Author,
    chatId: number,
    raw: string,
  ): Promise<void> {
    if (raw.trim() === "") {
      await send(chatId, CHAPTER_SWITCH_USAGE, mainMenuKeyboard());
      return;
    }
    const structure = await chapters.getStructure(author.id);
    if (structure === null) {
      await send(chatId, CHAPTERS_NO_ACTIVE_BOOK, mainMenuKeyboard());
      return;
    }
    if (structure.chapters.length === 0) {
      await send(chatId, chaptersText(structure), chaptersKeyboard(structure));
      return;
    }
    const match = resolveChapter(structure.chapters, raw);
    if (match.kind === "none") {
      await send(chatId, CHAPTER_NOT_FOUND, chaptersKeyboard(structure));
      return;
    }
    if (match.kind === "many") {
      await send(chatId, AMBIGUOUS_CHAPTER_TITLE, chaptersKeyboard(structure));
      return;
    }
    const chapter = await chapters.setActiveChapter(author.id, match.chapter.id);
    await applyPendingAfterSelection(author, chatId, chapter);
  }

  /**
   * `/edit` без текста включает режим инструкции для следующего голосового,
   * `/edit <текст>` сразу строит план. Явный текст снимает ожидание голосовой
   * инструкции — режим не «срабатывает» повторно на следующую диктовку.
   */
  async function startEdit(
    author: Author,
    chatId: number,
    rawInstruction: string,
  ): Promise<void> {
    if (rawInstruction.trim() === "") {
      edits.awaitVoiceInstruction(author.id);
      await send(chatId, EDIT_VOICE_PROMPT, mainMenuKeyboard());
      return;
    }
    await sendEditProposal(chatId, await edits.handleTextInstruction(author, rawInstruction));
  }

  async function handleCommand(
    author: Author,
    event: IncomingEvent,
    command: ParsedCommand,
  ): Promise<void> {
    switch (command.name) {
      case "start":
        await showStart(author, event.chatId);
        return;
      case "help":
        await send(event.chatId, HELP_TEXT, mainMenuKeyboard());
        return;
      case "book_new":
        if (command.args === "") {
          await send(event.chatId, BOOK_NEW_USAGE, mainMenuKeyboard());
          return;
        }
        await createBook(author, event.chatId, command.args);
        return;
      case "books":
        await showBooks(author.id, event.chatId);
        return;
      case "book_switch":
        await switchByArgument(author, event.chatId, command.args);
        return;
      case "chapter_new":
        if (command.args === "") {
          await send(event.chatId, CHAPTER_NEW_USAGE, mainMenuKeyboard());
          return;
        }
        await createChapter(author, event.chatId, command.args);
        return;
      case "chapters":
        await showChapters(author.id, event.chatId);
        return;
      case "structure":
        await showStructure(author.id, event.chatId);
        return;
      case "chapter_rename":
        if (command.args === "") {
          await send(event.chatId, CHAPTER_RENAME_USAGE, mainMenuKeyboard());
          return;
        }
        await renameActiveChapter(author, event.chatId, command.args);
        return;
      case "chapter_switch":
        await switchChapterByArgument(author, event.chatId, command.args);
        return;
      case "chapter_up":
        await moveActiveChapter(author, event.chatId, "up");
        return;
      case "chapter_down":
        await moveActiveChapter(author, event.chatId, "down");
        return;
      case "edit":
        await startEdit(author, event.chatId, command.args);
        return;
      case "undo":
        await undoLastEdit(author, event.chatId);
        return;
      case "export":
        await showExportBooks(author, event.chatId);
        return;
      default:
        await send(event.chatId, UNKNOWN_COMMAND, mainMenuKeyboard());
        return;
    }
  }

  /**
   * `/undo` — отмена последней применённой правки активной главы. Сервис сам
   * проверяет статус и версию текста в транзакции; роутер только переводит
   * результат в русский ответ и не раскрывает чужие данные.
   */
  async function undoLastEdit(author: Author, chatId: number): Promise<void> {
    const result = await edits.undo(author.id);
    switch (result.kind) {
      case "undone":
        await send(
          chatId,
          editUndoneText(result.chapterTitle, result.restoredWords),
          mainMenuKeyboard(),
        );
        return;
      case "nothing-to-undo":
        await send(chatId, EDIT_NOTHING_TO_UNDO, mainMenuKeyboard());
        return;
      case "chapter-changed":
        await send(chatId, EDIT_UNDO_CHAPTER_CHANGED, mainMenuKeyboard());
        return;
      case "no-active-chapter":
        await send(chatId, NO_ACTIVE_CHAPTER, mainMenuKeyboard());
        return;
    }
  }

  /**
   * Отказ входного слоя для голосового: одинаковые сообщения для диктовки и
   * правки, чтобы автор не различал внутренние причины.
   */
  async function sendVoiceRejection(
    chatId: number,
    reason: VoiceIntakeRejection,
  ): Promise<void> {
    switch (reason.kind) {
      case "voice-too-long":
        await send(chatId, voiceTooLongText(reason.durationSec), mainMenuKeyboard());
        return;
      case "voice-missing-file":
        await send(chatId, VOICE_MISSING_FILE, mainMenuKeyboard());
        return;
      case "voice-too-large":
        await send(chatId, VOICE_TOO_LARGE, mainMenuKeyboard());
        return;
      case "voice-download-failed":
        await send(chatId, VOICE_DOWNLOAD_FAILED, mainMenuKeyboard());
        return;
      case "voice-not-stored":
        await send(chatId, VOICE_NOT_STORED, mainMenuKeyboard());
        return;
    }
  }

  /**
   * Показывает план правки до применения: `summary`, предпросмотр затронутого
   * фрагмента и кнопки «Подтвердить»/«Отмена». `chapters.text` не меняется —
   * правка применится только после явного подтверждения.
   */
  async function sendEditProposal(
    chatId: number,
    result: EditProposeResult,
  ): Promise<void> {
    switch (result.kind) {
      case "proposed":
        await send(
          chatId,
          editProposedText({
            chapterTitle: result.chapterTitle,
            summary: result.summary,
            previewLines: editPreviewLines(result.plan, result.beforeText),
          }),
          editDecisionKeyboard(result.editId),
        );
        return;
      case "no-active-chapter":
        await send(chatId, NO_ACTIVE_CHAPTER, mainMenuKeyboard());
        return;
      case "instruction-empty":
        await send(chatId, EDIT_INSTRUCTION_EMPTY, mainMenuKeyboard());
        return;
      case "planning-failed":
        await send(chatId, editPlanningFailedText(result.reason), mainMenuKeyboard());
        return;
      case "asr-failed":
        await send(chatId, transcriptionFailedText(result.ttlHours), mainMenuKeyboard());
        return;
      case "audio-unavailable":
        await send(chatId, AUDIO_UNAVAILABLE, mainMenuKeyboard());
        return;
      case "voice-rejected":
        await sendVoiceRejection(chatId, result.reason);
        return;
    }
  }

  /**
   * Ответ на результат диктовки. Голос и текст отвечают одинаково: название
   * главы и число добавленных слов, понятная ошибка ASR/LLM или отказ входного
   * слоя. Без активной главы показываются книги/главы для применения
   * отложенного текста. Аудио автору не отправляется.
   */
  async function sendDictationResult(
    author: Author,
    chatId: number,
    result: DictationResult,
  ): Promise<void> {
    switch (result.kind) {
      case "saved":
        await send(
          chatId,
          dictationSavedText(result.chapterTitle, result.addedWords),
          mainMenuKeyboard(),
        );
        return;
      case "pending-saved":
        await showPendingSelection(author, chatId, result);
        return;
      case "busy":
        await send(chatId, DICTATION_BUSY, mainMenuKeyboard());
        return;
      case "asr-failed":
        await send(chatId, transcriptionFailedText(result.ttlHours), mainMenuKeyboard());
        return;
      case "audio-unavailable":
        await send(chatId, AUDIO_UNAVAILABLE, mainMenuKeyboard());
        return;
      case "llm-failed":
        await send(chatId, FORMATTING_FAILED, mainMenuKeyboard());
        return;
      case "empty-result":
        await send(chatId, DICTATION_EMPTY, mainMenuKeyboard());
        return;
      case "text-empty":
        await send(chatId, TEXT_EMPTY, mainMenuKeyboard());
        return;
      case "voice-rejected":
        await sendVoiceRejection(chatId, result.reason);
        return;
    }
  }

  /**
   * Обычный текст (не команда). Сначала проверяем, не название ли это книги —
   * так работает переключение текстом; иначе текст нормализует LLM и дописывает
   * в конец активной главы владельца. Без активной главы текст откладывается
   * в `pending_dictations` до выбора книги и главы (T-019).
   */
  async function handleText(
    author: Author,
    event: IncomingEvent,
    text: string,
  ): Promise<void> {
    const list = await books.listBooks(author.id);
    if (list.books.length > 0) {
      const match = resolveBook(list.books, text);
      if (match.kind === "one") {
        await switchTo(author, event.chatId, match.book.id);
        return;
      }
      if (match.kind === "many") {
        await send(
          event.chatId,
          AMBIGUOUS_BOOK_TITLE,
          booksKeyboard({ books: match.books, activeBookId: list.activeBookId }),
        );
        return;
      }
    }
    await sendDictationResult(
      author,
      event.chatId,
      await dictation.handleText(author, text),
    );
  }

  /**
   * Голосовое: ASR и форматирование выполняет сценарий диктовки, роутер только
   * переводит результат в русский ответ. Аудио остаётся в хранилище до TTL и
   * автору не отправляется.
   */
  async function handleVoice(
    author: Author,
    event: IncomingEvent,
    voice: NonNullable<IncomingEvent["voice"]>,
  ): Promise<void> {
    // После `/edit` следующее голосовое — инструкция, а не диктовка. Режим
    // забирается до обработки: ошибка ASR не оставит его включённым.
    if (edits.consumeVoiceInstruction(author.id)) {
      await sendEditProposal(
        event.chatId,
        await edits.handleVoiceInstruction(author, voice),
      );
      return;
    }
    await sendDictationResult(
      author,
      event.chatId,
      await dictation.handleVoice(author, voice),
    );
  }

  async function handleMenu(
    author: Author,
    event: IncomingEvent,
    action: Extract<CallbackAction, { kind: "menu" }>,
  ): Promise<void> {
    switch (action.target) {
      case "books":
        await showBooks(author.id, event.chatId);
        return;
      case "help":
        await send(event.chatId, HELP_TEXT, mainMenuKeyboard());
        return;
      case "new":
        await send(event.chatId, BOOK_NEW_USAGE, mainMenuKeyboard());
        return;
      case "chapters":
        await showChapters(author.id, event.chatId);
        return;
      case "structure":
        await showStructure(author.id, event.chatId);
        return;
      case "chapter-new":
        await send(event.chatId, CHAPTER_NEW_USAGE, mainMenuKeyboard());
        return;
      case "edit":
        await startEdit(author, event.chatId, "");
        return;
      case "export":
        await showExportBooks(author, event.chatId);
        return;
    }
  }

  /**
   * Проверяет, что глава из callback принадлежит активной книге автора. Кнопки
   * показывают только её главы, поэтому устаревший (после смены книги) или
   * чужой id не должны менять данные: ответ одинаковый, без деталей.
   */
  async function findActiveBookChapter(
    author: Author,
    chatId: number,
    callbackId: string,
    chapterId: string,
  ): Promise<ChapterSummary | null> {
    const structure = await chapters.getStructure(author.id);
    if (structure === null) {
      await messaging.answerCallback(callbackId, CHAPTERS_NO_ACTIVE_BOOK);
      await send(chatId, CHAPTERS_NO_ACTIVE_BOOK, mainMenuKeyboard());
      return null;
    }
    const chapter = structure.chapters.find((item) => item.id === chapterId);
    if (chapter === undefined) {
      await messaging.answerCallback(callbackId, CHAPTER_NOT_FOUND);
      await send(chatId, CHAPTER_NOT_FOUND, mainMenuKeyboard());
      return null;
    }
    return chapter;
  }

  /** Выбор активной главы кнопкой: сохраняется в `book_settings`. */
  async function selectChapterByCallback(
    author: Author,
    chatId: number,
    callbackId: string,
    chapterId: string,
  ): Promise<void> {
    const target = await findActiveBookChapter(author, chatId, callbackId, chapterId);
    if (target === null) {
      return;
    }
    const chapter = await chapters.setActiveChapter(author.id, target.id);
    await applyPendingAfterSelection(author, chatId, chapter);
    // В ответе на callback только «часики»: название главы может быть длинным,
    // а лимит текста callback — 200 символов.
    await messaging.answerCallback(callbackId);
  }

  /** Перестановка главы кнопкой «выше»/«ниже» с нормализацией позиций. */
  async function moveChapterByCallback(
    author: Author,
    chatId: number,
    callbackId: string,
    chapterId: string,
    direction: MoveDirection,
  ): Promise<void> {
    const target = await findActiveBookChapter(author, chatId, callbackId, chapterId);
    if (target === null) {
      return;
    }
    await chapters.moveChapter(author.id, target.id, direction);
    await showChapters(author.id, chatId, chapterMovedText(target.title));
    await messaging.answerCallback(callbackId);
  }

  /**
   * Подтверждение правки кнопкой. План применяется только к активной главе и
   * только если её текст совпадает с `baseHash`; иначе автор видит, почему
   * правка не применена, и может повторить её.
   */
  async function confirmEditByCallback(
    author: Author,
    chatId: number,
    callbackId: string,
    editId: string,
  ): Promise<void> {
    const result = await edits.confirm(author.id, editId);
    let text = INTERNAL_ERROR;
    switch (result.kind) {
      case "applied":
        text = editAppliedText(result.chapterTitle, result.beforeWords, result.afterWords);
        break;
      case "stale":
        text = EDIT_STALE;
        break;
      case "invalid-plan":
        text = EDIT_INVALID_PLAN;
        break;
      case "no-active-chapter":
        text = NO_ACTIVE_CHAPTER;
        break;
      case "not-active-chapter":
        text = EDIT_NOT_ACTIVE_CHAPTER;
        break;
      case "not-found":
        text = EDIT_NOT_FOUND;
        break;
      case "already-decided":
        text = editAlreadyDecidedText(result.status);
        break;
    }
    await messaging.answerCallback(callbackId);
    await send(chatId, text);
  }

  /** Отказ кнопкой: статус `rejected`, текст главы остаётся прежним. */
  async function cancelEditByCallback(
    author: Author,
    chatId: number,
    callbackId: string,
    editId: string,
  ): Promise<void> {
    const result = await edits.reject(author.id, editId);
    const text =
      result.kind === "rejected"
        ? EDIT_REJECTED
        : result.kind === "not-found"
          ? EDIT_NOT_FOUND
          : editAlreadyDecidedText(result.status);
    await messaging.answerCallback(callbackId);
    await send(chatId, text);
  }

  async function handleCallback(
    author: Author,
    event: IncomingEvent,
    callback: NonNullable<IncomingEvent["callback"]>,
  ): Promise<void> {
    const action = parseCallbackData(callback.data);
    if (action === null) {
      await messaging.answerCallback(callback.id, CALLBACK_OUTDATED);
      await send(event.chatId, CALLBACK_OUTDATED, mainMenuKeyboard());
      return;
    }

    if (action.kind === "menu") {
      await messaging.answerCallback(callback.id);
      await handleMenu(author, event, action);
      return;
    }

    try {
      switch (action.kind) {
        case "book-switch":
          await switchTo(author, event.chatId, action.bookId);
          await messaging.answerCallback(callback.id);
          return;
        case "chapter-select":
          await selectChapterByCallback(
            author,
            event.chatId,
            callback.id,
            action.chapterId,
          );
          return;
        case "chapter-move":
          await moveChapterByCallback(
            author,
            event.chatId,
            callback.id,
            action.chapterId,
            action.direction,
          );
          return;
        case "edit-confirm":
          await confirmEditByCallback(author, event.chatId, callback.id, action.editId);
          return;
        case "edit-cancel":
          await cancelEditByCallback(author, event.chatId, callback.id, action.editId);
          return;
        case "export-book":
          await showExportScope(author, event.chatId, action.bookId);
          await messaging.answerCallback(callback.id);
          return;
        case "export-whole-book":
          await showExportFormat(author, event.chatId, "book", action.bookId);
          await messaging.answerCallback(callback.id);
          return;
        case "export-chapter-list":
          await showExportChapters(author, event.chatId, action.bookId);
          await messaging.answerCallback(callback.id);
          return;
        case "export-chapter":
          await showExportFormat(author, event.chatId, "chapter", action.chapterId);
          await messaging.answerCallback(callback.id);
          return;
        case "export-format":
          // Файл отправляет сервис экспорта; ответ на callback — после отправки,
          // чтобы ошибка «не найдено» ушла автором из общего обработчика.
          await exportByCallback(
            author,
            event.chatId,
            action.scope,
            action.targetId,
            action.format,
          );
          await messaging.answerCallback(callback.id);
          return;
        case "export-cancel":
          await messaging.answerCallback(callback.id);
          await send(event.chatId, EXPORT_CANCELLED, mainMenuKeyboard());
          return;
      }
    } catch (error) {
      if (error instanceof NotFoundError) {
        // Одинаковый ответ для чужого и несуществующего id, без деталей.
        const text = notFoundText(error);
        await messaging.answerCallback(callback.id, text);
        await send(event.chatId, text, mainMenuKeyboard());
        return;
      }
      if (error instanceof ValidationError) {
        // Устаревший список (главы успели переставить) — просим открыть заново.
        await messaging.answerCallback(callback.id, CALLBACK_OUTDATED);
        await send(event.chatId, CALLBACK_OUTDATED, mainMenuKeyboard());
        return;
      }
      throw error;
    }
  }

  async function safeSend(chatId: number, text: string): Promise<void> {
    try {
      await send(chatId, text);
    } catch {
      // Ответ уже не доставить; повторять через рекурсию нельзя.
      logger.warn("не удалось отправить сообщение об ошибке", { kind: "text" });
    }
  }

  async function reportError(event: IncomingEvent, error: unknown): Promise<void> {
    const kind = eventKind(event);
    const text =
      error instanceof ValidationError
        ? invalidTitleText(error.message)
        : error instanceof NotFoundError
          ? notFoundText(error)
          : INTERNAL_ERROR;

    if (error instanceof ValidationError || error instanceof NotFoundError) {
      // Только тип ошибки: текст пользователя и callback-данные в лог не идут.
      logger.debug("запрос отклонён", { kind, reason: error.name });
    } else {
      logger.error("ошибка обработки события", {
        kind,
        reason: error instanceof Error ? error.name : "UnknownError",
      });
    }

    if (event.callback !== null) {
      try {
        await messaging.answerCallback(event.callback.id, text);
      } catch {
        logger.warn("не удалось ответить на callback", { kind: "callback" });
      }
    }
    await safeSend(event.chatId, text);
  }

  return {
    async handle(event) {
      try {
        const author = await authors.ensureAuthor(event.author);
        if (event.callback !== null) {
          await handleCallback(author, event, event.callback);
          return;
        }
        if (event.text !== null) {
          const command = parseCommand(event.text);
          if (command === null) {
            await handleText(author, event, event.text);
          } else {
            await handleCommand(author, event, command);
          }
          return;
        }
        if (event.voice !== null) {
          await handleVoice(author, event, event.voice);
        }
      } catch (error) {
        await reportError(event, error);
      }
    },
  };
}
