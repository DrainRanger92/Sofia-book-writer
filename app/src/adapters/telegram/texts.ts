/**
 * Тексты интерфейса бота. Все сообщения — на русском и собраны в одном модуле,
 * чтобы UI не расползался по сценариям. Модуль не импортирует grammY.
 */
import { splitParagraphs } from "../../domain/edit-plan.js";
import type { PlanningFailureReason } from "../../domain/errors.js";
import type { BookList, BookStructure, EditPlan, EditStatus } from "../../domain/types.js";
import type { ExportScope } from "../export/common.js";

export const BOOK_NOT_FOUND = "Книга не найдена.";

export const CHAPTER_NOT_FOUND = "Глава не найдена.";

export const BOOKS_EMPTY =
  "У вас пока нет книг. Создайте первую: /book_new Название";

export const BOOK_NEW_USAGE = "Укажите название книги: /book_new Название";

export const BOOK_SWITCH_USAGE =
  "Укажите название или номер книги: /book_switch Название";

export const CHAPTER_NEW_USAGE = "Укажите название главы: /chapter_new Название";

export const CHAPTER_RENAME_USAGE =
  "Укажите новое название главы: /chapter_rename Новое название";

export const CHAPTER_SWITCH_USAGE =
  "Укажите название или номер главы: /chapter_switch Название";

export const CHAPTERS_NO_ACTIVE_BOOK =
  "Сначала создайте или выберите книгу: /book_new Название или /books.";

export const NO_ACTIVE_CHAPTER =
  "Активная глава не выбрана. Добавьте главу: /chapter_new Название или выберите её в /chapters.";

export const AMBIGUOUS_CHAPTER_TITLE =
  "Найдено несколько глав с таким названием. Выберите нужную кнопкой.";

export const UNKNOWN_COMMAND =
  "Неизвестная команда. Отправьте /help, чтобы увидеть доступные команды и кнопки.";

/** `file_id` не пришёл в update: скачивать нечего, файл и запись не создаются. */
export const VOICE_MISSING_FILE =
  "Не удалось получить голосовое сообщение: Telegram не передал файл. Отправьте его ещё раз.";

/** Bot API не отдаёт боту файлы больше 20 МБ — сообщаем до попытки скачивания. */
export const VOICE_TOO_LARGE =
  "Голосовое слишком большое для скачивания (лимит 20 МБ). Запишите фрагмент короче.";

export const VOICE_DOWNLOAD_FAILED =
  "Не удалось скачать голосовое сообщение. Попробуйте отправить его ещё раз.";

export const VOICE_NOT_STORED =
  "Не удалось сохранить голосовое сообщение. Попробуйте отправить его ещё раз позже.";

export const TEXT_EMPTY = "Текст пустой. Отправьте текст сообщения.";

export const INTERNAL_ERROR =
  "Не удалось выполнить действие. Попробуйте ещё раз позже.";

export const CALLBACK_OUTDATED =
  "Кнопка устарела. Откройте список заново: /chapters или /books.";

export const AMBIGUOUS_BOOK_TITLE =
  "Найдено несколько книг с таким названием. Выберите нужную кнопкой.";

/**
 * Русская форма слова «слово» для числа: 1 слово, 2 слова, 5 слов.
 * Нужна, чтобы объём главы и книги читался как обычный текст.
 */
export function wordsLabel(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return `${count} слов`;
  }
  if (mod10 === 1) {
    return `${count} слово`;
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return `${count} слова`;
  }
  return `${count} слов`;
}

/** Приветствие `/start`; имя автора из update подставляется, если оно есть. */
export function startText(firstName: string | null): string {
  const greeting =
    firstName === null || firstName.trim() === ""
      ? "Здравствуйте!"
      : `Здравствуйте, ${firstName.trim()}!`;
  return [
    `${greeting} Я София — помогу написать книгу.`,
    "",
    "Начните с книги: /book_new Название — она станет активной.",
    "Главы активной книги: /chapter_new Название, список — /chapters.",
    "Список ваших книг — /books, переключение — кнопкой или /book_switch.",
    "",
    "Все команды и кнопки — /help.",
  ].join("\n");
}

export const HELP_TEXT = [
  "Что я умею сейчас:",
  "",
  "/start — главное меню",
  "/help — эта справка",
  "/book_new Название — создать книгу (до 200 символов) и сделать её активной",
  "/books — ваши книги и активная книга",
  "/book_switch Название или номер — переключить активную книгу",
  "/chapter_new Название — добавить главу в активную книгу и выбрать её",
  "/chapters — главы активной книги, активная глава и объём",
  "/chapter_switch Название или номер — выбрать активную главу",
  "/chapter_rename Новое название — переименовать активную главу",
  "/chapter_up и /chapter_down — переставить активную главу выше или ниже",
  "/structure — книга, главы по порядку и общий объём",
  "/edit Инструкция — правка активной главы: план покажу до применения",
  "/edit без текста — следующее голосовое станет инструкцией правки",
  "/undo — отменить последнюю применённую правку активной главы",
  "/export — экспорт книги или главы в Markdown или DOCX",
  "",
  "Кнопки под сообщением:",
  "«📚 Мои книги» — список ваших книг и переключение активной",
  "«📖 Главы» — главы активной книги, выбор и перестановка",
  "«➕ Новая книга» и «➕ Новая глава» — подсказки, как создать",
  "«📊 Структура» — структура активной книги с объёмом",
  "«📤 Экспорт» — выбрать книгу, всю книгу или главу и формат файла",
  "«✏️ Правка голосом» — следующее голосовое станет инструкцией правки",
  "«❓ Помощь» — эта справка",
  "",
  "Название книги можно отправить и текстом — я сделаю её активной.",
  "Правку активной главы показываю планом: текст меняется только после «Подтвердить».",
  "Голосовое до 10 минут и текст добавляю в конец активной главы; аудио храню сутки.",
  "Пока обрабатываю диктовку, следующее сообщение попросит дождаться окончания.",
].join("\n");

export function bookCreatedText(title: string): string {
  return `Книга «${title}» создана и стала активной.`;
}

export function bookSwitchedText(title: string): string {
  return `Активная книга — «${title}».`;
}

/** Список книг с отметкой активной; нумерация нужна для `/book_switch <номер>`. */
export function booksText(list: BookList): string {
  const lines = ["📚 Ваши книги:"];
  list.books.forEach((book, index) => {
    const active = book.id === list.activeBookId;
    lines.push(`${index + 1}. ${active ? "✅" : "▫️"} «${book.title}»${active ? " — активная" : ""}`);
  });
  lines.push("", "Переключить: кнопка ниже или /book_switch Название (номер).");
  return lines.join("\n");
}

export function chapterCreatedText(title: string): string {
  return `Глава «${title}» добавлена и стала активной.`;
}

export function chapterRenamedText(title: string): string {
  return `Глава переименована: «${title}».`;
}

export function chapterSelectedText(title: string): string {
  return `Активная глава — «${title}».`;
}

export function chapterMovedText(title: string): string {
  return `Глава «${title}» перемещена.`;
}

/**
 * Главы активной книги по порядку: номер, отметка активной и объём каждой.
 * Пустая книга показывает явное пустое состояние с подсказкой.
 */
export function chaptersText(structure: BookStructure): string {
  const lines = [`📖 Главы книги «${structure.book.title}»:`];
  if (structure.chapters.length === 0) {
    lines.push("", "Глав пока нет. Добавьте первую: /chapter_new Название");
    return lines.join("\n");
  }

  structure.chapters.forEach((chapter, index) => {
    const active = chapter.id === structure.activeChapterId;
    const marker = active ? "✅" : "▫️";
    lines.push(
      `${index + 1}. ${marker} «${chapter.title}» — ${wordsLabel(chapter.wordCount)}${active ? " — активная" : ""}`,
    );
  });
  lines.push("", `Всего: ${wordsLabel(structure.totalWords)}.`);
  return lines.join("\n");
}

/** Структура книги: главы по порядку, объём каждой и общий объём. */
export function structureText(structure: BookStructure): string {
  const lines = [`📊 Структура книги «${structure.book.title}»:`];
  if (structure.chapters.length === 0) {
    lines.push("", "Глав пока нет.");
  } else {
    structure.chapters.forEach((chapter, index) => {
      lines.push(`${index + 1}. «${chapter.title}» — ${wordsLabel(chapter.wordCount)}`);
    });
  }
  lines.push("", `Общий объём: ${wordsLabel(structure.totalWords)}.`);
  return lines.join("\n");
}

/** Подсказка при некорректном названии: текст ошибки домена плюс пример ввода. */
export function invalidTitleText(reason: string, usage = BOOK_NEW_USAGE): string {
  return `${reason}.\n${usage}`;
}

/**
 * Длительность в русской форме: «45 с», «10 мин», «5 мин 30 с». Нужна для
 * подтверждений и сообщения о лимите 10 минут.
 */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.trunc(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes === 0) {
    return `${rest} с`;
  }
  return rest === 0 ? `${minutes} мин` : `${minutes} мин ${rest} с`;
}

/** Размер файла для подтверждения: байты не показываются, только КБ/МБ. */
export function formatSize(bytes: number): string {
  const kilobytes = Math.max(0, Math.trunc(bytes)) / 1024;
  if (kilobytes < 1024) {
    return `${Math.max(1, Math.round(kilobytes))} КБ`;
  }
  return `${(kilobytes / 1024).toFixed(1).replace(".", ",")} МБ`;
}

/** Русская форма слова «символ» для числа: 1 символ, 2 символа, 5 символов. */
export function symbolsLabel(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) {
    return `${count} символов`;
  }
  if (mod10 === 1) {
    return `${count} символ`;
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return `${count} символа`;
  }
  return `${count} символов`;
}

/** Отказ по лимиту 10 минут: автор видит, сколько длилось его сообщение. */
export function voiceTooLongText(durationSec: number): string {
  return [
    `Голосовое длиной ${formatDuration(durationSec)} не принято: лимит — 10 минут.`,
    "Запишите фрагмент короче и отправьте снова.",
  ].join(" ");
}

/**
 * Расшифровка не удалась ни у Gemini, ни у fallback: сообщение понятное и без
 * внутренних деталей провайдеров. Аудио к этому моменту уже сохранено, поэтому
 * автор может повторить попытку, пока не истёк TTL.
 */
export function transcriptionFailedText(ttlHours: number): string {
  return [
    "Не удалось расшифровать голосовое: сервис распознавания речи недоступен.",
    `Аудио сохранено и хранится ${ttlHours} ч с момента получения — попробуйте позже.`,
  ].join(" ");
}

/** Аудио уже недоступно по TTL или удалено: в ASR оно не передавалось. */
export const AUDIO_UNAVAILABLE =
  "Аудио для расшифровки больше недоступно: срок хранения истёк или файл удалён. Отправьте голосовое ещё раз.";

/**
 * Текст добавлен в конец активной главы: автор видит название главы и объём
 * добавленного, чтобы понять, куда ушла диктовка.
 */
export function dictationSavedText(chapterTitle: string, addedWords: number): string {
  return `Добавлено в главу «${chapterTitle}»: ${wordsLabel(addedWords)}.`;
}

/**
 * Активной книги или главы нет, поэтому отформатированный текст отложен.
 * TTL в минутах виден автору, чтобы он понимал, сколько есть времени на выбор.
 */
export function pendingSavedText(savedWords: number, ttlMinutes: number): string {
  return `Активная глава не выбрана — расшифровка сохранена (${wordsLabel(savedWords)}). Ждёт выбора ${ttlMinutes} мин.`;
}

/** Книг нет вовсе: выбирать нечего, но текст не потерян. */
export const PENDING_NO_BOOKS = [
  "Расшифровка сохранена, но книг пока нет.",
  "Создайте книгу и главу: /book_new Название, затем /chapter_new Название.",
  "После этого выберите главу — отложенный текст добавится в неё.",
].join(" ");

/** Активной книги нет: показываем книги, чтобы выбрать её, а затем главу. */
export const PENDING_CHOOSE_BOOK =
  "Выберите книгу кнопкой ниже, затем главу — отложенный текст добавится в неё.";

/** В активной книге нет глав: показываем книги, чтобы выбрать другую. */
export function pendingEmptyBookText(bookTitle: string): string {
  return [
    `В книге «${bookTitle}» пока нет глав: добавьте главу — /chapter_new Название`,
    "или выберите другую книгу кнопкой ниже.",
  ].join(" ");
}

/** Активная книга есть: показываем её главы для применения текста. */
export function pendingSelectChapterText(bookTitle: string): string {
  return [
    `Книга «${bookTitle}» активна.`,
    "Выберите главу кнопкой ниже: отложенная расшифровка добавится в неё.",
  ].join(" ");
}

/** Отложенный текст применён к выбранной главе. */
export function pendingAppliedText(chapterTitle: string, addedWords: number): string {
  return `Отложенная расшифровка добавлена в главу «${chapterTitle}»: ${wordsLabel(addedWords)}.`;
}

/** Текст просрочен: не применяется, глава остаётся прежней. */
export const PENDING_EXPIRED =
  "Отложенная расшифровка истекла и не была добавлена. Глава не изменилась.";

/**
 * Форматирование не удалось: глава не изменена, фрагмент не создан. Текст
 * автора уже принят, поэтому повтор сообщения безопасен.
 */
export const FORMATTING_FAILED =
  "Не удалось обработать текст: сервис форматирования недоступен. Глава не изменилась — попробуйте ещё раз позже.";

/** Второе сообщение во время обработки первой диктовки: текст не смешивается. */
export const DICTATION_BUSY =
  "Дождитесь окончания предыдущей диктовки: она ещё обрабатывается.";

/** Модель вернула пустой текст: добавлять в главу нечего. */
export const DICTATION_EMPTY =
  "Из сообщения не получилось текста. Глава не изменилась — попробуйте ещё раз.";


/** Лимит текста одного сообщения Telegram, символы. */
export const TELEGRAM_MESSAGE_MAX_CHARS = 4096;

/** Длина фрагмента в предпросмотре: видно суть, но сообщение остаётся коротким. */
const PREVIEW_FRAGMENT_MAX = 240;

/** Обрезка длинного фрагмента для предпросмотра; многоточие показывает пропуск. */
export function truncateForMessage(text: string, limit = PREVIEW_FRAGMENT_MAX): string {
  const characters = [...text.trim()];
  if (characters.length <= limit) {
    return characters.join("");
  }
  return `${characters.slice(0, Math.max(1, limit - 1)).join("")}…`;
}

/**
 * `EDIT_VOICE_PROMPT` — ответ на `/edit` без аргумента и кнопку «Правка
 * голосом»: следующее голосовое будет инструкцией, а не диктовкой.
 */
export const EDIT_VOICE_PROMPT = [
  "Режим правки включён: отправьте голосовое с инструкцией.",
  "Например: «сократи второй абзац», «переставь абзацы», «удали последнее».",
  "Режим ждёт 5 минут и сбрасывается после обработки; обычная диктовка вернётся сразу.",
].join(" ");

export const EDIT_INSTRUCTION_EMPTY =
  "Инструкция пустая. Отправьте /edit и голосовое или /edit текст инструкции.";

/** Модель не смогла построить применимый план: глава не меняется. */
export const EDIT_PLAN_INAPPLICABLE = [
  "Не удалось построить применимый план правки.",
  "Глава не изменилась — переформулируйте инструкцию и попробуйте ещё раз.",
].join(" ");

/** Сервис планирования недоступен (таймаут, провайдер, нет ключа). */
export const EDIT_PLAN_UNAVAILABLE = [
  "Сервис планирования правки недоступен.",
  "Глава не изменилась — попробуйте ещё раз позже.",
].join(" ");

/** Ответ по причине `PlanningError`: автору важен не провайдер, а что делать. */
export function editPlanningFailedText(reason: PlanningFailureReason): string {
  switch (reason) {
    case "empty-response":
    case "invalid-json":
    case "invalid-schema":
    case "inapplicable-plan":
      return EDIT_PLAN_INAPPLICABLE;
    case "timeout":
    case "provider-unavailable":
    case "no-api-key":
      return EDIT_PLAN_UNAVAILABLE;
  }
}

/** Чужой и несуществующий `editId` дают один и тот же ответ без деталей. */
export const EDIT_NOT_FOUND = "Правка не найдена.";

/** Глава изменилась после построения плана: устаревший план не применяется. */
export const EDIT_STALE = [
  "Глава изменилась после построения плана, поэтому правка не применена.",
  "Повторите правку — я построю новый план по текущему тексту.",
].join(" ");

/** План из хранилища не применим к текущему тексту: текст не меняется. */
export const EDIT_INVALID_PLAN = [
  "План правки не применим к текущей главе, поэтому текст не изменён.",
  "Повторите правку — я построю новый план.",
].join(" ");

/** Правка относится к неактивной главе: переносить её на другую нельзя. */
export const EDIT_NOT_ACTIVE_CHAPTER =
  "Эта правка относится к другой главе. Выберите нужную главу и повторите правку.";

/** Отказ автора: план не применяется, текст остаётся прежним. */
export const EDIT_REJECTED = "Правка отменена. Текст главы не изменился.";

/**
 * Отменять нечего: у активной главы нет применённой правки или предыдущая уже
 * отменена. Повторный `/undo` не откатывает более раннюю правку.
 */
export const EDIT_NOTHING_TO_UNDO =
  "Нечего отменять: у активной главы нет применённой правки.";

/**
 * Текст изменился после правки (диктовка или другая правка). Отмена не
 * перезаписывает более новый текст, автор видит причину.
 */
export const EDIT_UNDO_CHAPTER_CHANGED = [
  "Глава изменилась после этой правки — например, была диктовка или другая правка.",
  "Отмена не применена, текст главы оставлен как есть.",
].join(" ");

/** Подтверждение уже применённой/отменённой правки не меняет текст. */
export function editAlreadyDecidedText(status: EditStatus): string {
  switch (status) {
    case "applied":
      return "Правка уже применена.";
    case "rejected":
    case "undone":
      return "Правка уже отменена.";
    case "proposed":
      return "Правка ещё ждёт решения.";
  }
}

/**
 * Строки предпросмотра по операциям плана: автор видит затронутый абзац или
 * порядок, а не всю главу. Длинные фрагменты обрезаются.
 */
export function editPreviewLines(plan: EditPlan, beforeText: string): string[] {
  const paragraphs = splitParagraphs(beforeText);
  return plan.operations.map((operation) => {
    switch (operation.type) {
      case "shorten_paragraph": {
        const current = paragraphs[operation.paragraphIndex];
        const before =
          current === undefined
            ? ""
            : `«${truncateForMessage(current, 120)}» → `;
        return `Абзац ${operation.paragraphIndex + 1}: ${before}«${truncateForMessage(operation.text)}»`;
      }
      case "move_block":
        return `Порядок: абзац ${operation.from + 1} → место ${operation.to + 1}`;
      case "delete_last": {
        const last = paragraphs.at(-1);
        return last === undefined
          ? "Последний абзац будет удалён."
          : `Последний абзац будет удалён: «${truncateForMessage(last, 120)}»`;
      }
      case "replace_text":
        return operation.replace.trim() === ""
          ? `Удаление: «${truncateForMessage(operation.find, 120)}»`
          : `Замена: «${truncateForMessage(operation.find, 120)}» → «${truncateForMessage(operation.replace)}»`;
    }
  });
}

/**
 * Собирает сообщение с планом: `summary`, предпросмотр затронутого фрагмента и
 * кнопки решения. Сообщение всегда укладывается в лимит Telegram: сначала
 * сокращается список операций, а не заголовок и подсказка.
 */
export function editProposedText(input: {
  chapterTitle: string;
  summary: string;
  previewLines: readonly string[];
}): string {
  const header = [
    `✏️ План правки главы «${input.chapterTitle}»:`,
    "",
    input.summary,
    "",
    "Что изменится:",
  ].join("\n");
  const footer = "До подтверждения текст главы не меняется.";
  const previewBudget =
    TELEGRAM_MESSAGE_MAX_CHARS - header.length - footer.length - 8;

  const preview: string[] = [];
  let used = 0;
  for (const line of input.previewLines) {
    const rendered = `• ${line}`;
    if (used + rendered.length + 1 > previewBudget) {
      preview.push("• …");
      break;
    }
    preview.push(rendered);
    used += rendered.length + 1;
  }

  const message = [header, ...preview, "", footer].join("\n");
  return message.length <= TELEGRAM_MESSAGE_MAX_CHARS
    ? message
    : `${message.slice(0, TELEGRAM_MESSAGE_MAX_CHARS - 1)}…`;
}

/** Подтверждённая правка применена: видно главу и новый объём. */
export function editAppliedText(
  chapterTitle: string,
  beforeWords: number,
  afterWords: number,
): string {
  return `Правка применена к главе «${chapterTitle}»: ${wordsLabel(beforeWords)} → ${wordsLabel(afterWords)}.`;
}

/** Последняя применённая правка отменена: текст главы восстановлен. */
export function editUndoneText(chapterTitle: string, restoredWords: number): string {
  return `Правка отменена: глава «${chapterTitle}» восстановлена — ${wordsLabel(restoredWords)}.`;
}

/**
 * Пустая книга: глав нет, поэтому файл не создаётся — автору не нужен пустой
 * документ. Сообщение объясняет, что экспортировать нечего и что сделать.
 */
export function exportEmptyBookText(bookTitle: string): string {
  const title = bookTitle.trim().replace(/\s+/gu, " ");
  return [
    `В книге «${title}» пока нет глав — экспортировать нечего.`,
    "Добавьте главу: /chapter_new Название",
  ].join(" ");
}

/** Книг нет вовсе: меню экспорта показывает подсказку, а не пустую клавиатуру. */
export const EXPORT_NO_BOOKS =
  "У вас пока нет книг — экспортировать нечего. Создайте книгу: /book_new Название";

/** Первый шаг `/export`: выбор книги владельца. */
export const EXPORT_CHOOSE_BOOK =
  "📤 Что экспортировать? Выберите книгу кнопкой ниже.";

/** Второй шаг: вся книга или одна глава. */
export function exportChooseScopeText(bookTitle: string): string {
  return `📤 Книга «${bookTitle}». Экспортировать всю книгу или одну главу?`;
}

/** Третий шаг для главы: только главы выбранной книги. */
export function exportChooseChapterText(bookTitle: string): string {
  return `📤 Глава книги «${bookTitle}». Выберите главу кнопкой ниже.`;
}

/** Третий шаг: формат файла для книги или главы. */
export function exportChooseFormatText(title: string, scope: ExportScope): string {
  const what = scope === "book" ? "книги" : "главы";
  return `📤 Формат для ${what} «${title}»: Markdown (.md) или DOCX (.docx).`;
}

/** «Отмена» завершает сценарий: выбор ни на что не влияет, данные не меняются. */
export const EXPORT_CANCELLED = "Экспорт отменён. Данные не изменены.";
