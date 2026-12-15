/**
 * Тексты нового бота (T-017): вход в TMA и голосовой fallback.
 *
 * Все сообщения — на русском и собраны в одном модуле. Команд и inline-меню
 * действий здесь больше нет: книги, главы, диктовка, правки и экспорт живут в
 * мини-приложении, а бот объясняет это и принимает голосовые.
 */

/** Текст inline-кнопки `web_app` и меню-кнопки чата. */
export const OPEN_TMA_BUTTON = "Открыть TMA";

/** TMA не настроена (`TMA_PUBLIC_URL` не задан): кнопку показать некуда. */
export const TMA_NOT_CONFIGURED =
  "Мини-приложение не настроено: не задан TMA_PUBLIC_URL, поэтому открыть TMA пока нельзя.";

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

export const INTERNAL_ERROR =
  "Не удалось выполнить действие. Попробуйте ещё раз позже.";

/** Короткий ответ на старую кнопку; тот же смысл — в сообщении с кнопкой TMA. */
export const CALLBACK_HINT =
  "Кнопка устарела: действия перенесены в мини-приложение.";

/**
 * Русская форма слова «слово» для числа: 1 слово, 2 слова, 5 слов.
 * Нужна, чтобы объём добавленного текста читался как обычный текст.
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

/** Подсказка, куда открыть TMA: одинаковая для `/start`, `/help` и подсказок. */
function tmaHint(tmaAvailable: boolean): string {
  return tmaAvailable
    ? "Откройте мини-приложение кнопкой ниже."
    : TMA_NOT_CONFIGURED;
}

/** Приветствие `/start`; имя автора из update подставляется, если оно есть. */
export function startText(
  firstName: string | null,
  tmaAvailable: boolean,
): string {
  const greeting =
    firstName === null || firstName.trim() === ""
      ? "Здравствуйте!"
      : `Здравствуйте, ${firstName.trim()}!`;
  const lines = [
    `${greeting} Я София — помогу написать книгу.`,
    "",
    tmaAvailable
      ? "Книги, главы, диктовка, правка и экспорт — в мини-приложении. Откройте его кнопкой ниже."
      : TMA_NOT_CONFIGURED,
    "",
    "Голосовое можно отправить и в этот чат: я расшифрую его и допишу в активную главу.",
  ];
  if (tmaAvailable) {
    lines.push(
      "Если активной главы нет, текст сохранится и применится после выбора главы в мини-приложении.",
    );
  }
  lines.push("", "Команды: /start и /help.");
  return lines.join("\n");
}

/** `/help` без меню действий: где что делать и как работает голосовой fallback. */
export function helpText(tmaAvailable: boolean): string {
  return [
    "Я работаю в мини-приложении: там книги, главы, диктовка, правка и экспорт.",
    tmaHint(tmaAvailable),
    "",
    "Здесь доступны только /start и /help.",
    "Голосовое в этом чате — резервная диктовка в активную главу; без активной главы текст ждёт выбора в мини-приложении.",
  ].join("\n");
}

/** Неизвестная команда: меню действий больше нет, все действия — в TMA. */
export function unknownCommandText(tmaAvailable: boolean): string {
  return [
    "Такой команды нет: действия перенесены в мини-приложение.",
    tmaHint(tmaAvailable),
    "Голосовое можно отправить и здесь — оно станет диктовкой.",
  ].join(" ");
}

/** Обычный текст в чате больше не диктуется: TMA — единственный редактор. */
export function textNotDictatedText(tmaAvailable: boolean): string {
  return [
    "Текст в этом чате больше не диктуется: вводите его в мини-приложении.",
    tmaHint(tmaAvailable),
    "А голосовое можно отправить и здесь — я допишу его в активную главу.",
  ].join(" ");
}

/** Сообщение на старую кнопку: коротко объясняет, что делать. */
export function callbackText(tmaAvailable: boolean): string {
  return `${CALLBACK_HINT} ${tmaHint(tmaAvailable)}`;
}

/**
 * Длительность в русской форме: «45 с», «10 мин», «5 мин 30 с». Нужна для
 * сообщения о лимите 10 минут.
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
export function dictationSavedText(
  chapterTitle: string,
  addedWords: number,
): string {
  return `Добавлено в главу «${chapterTitle}»: ${wordsLabel(addedWords)}.`;
}

/**
 * Активной главы нет, поэтому отформатированный текст отложен. TTL в минутах
 * виден автору, чтобы он понимал, сколько есть времени на выбор в TMA.
 */
export function pendingSavedText(
  savedWords: number,
  ttlMinutes: number,
): string {
  return `Активная глава не выбрана — расшифровка сохранена (${wordsLabel(savedWords)}). Ждёт выбора ${ttlMinutes} мин.`;
}

/** Бот подсказывает, где применить отложенный текст: в мини-приложении. */
export const PENDING_OPEN_TMA =
  "Откройте мини-приложение и выберите главу — отложенный текст добавится в неё.";

/**
 * Форматирование не удалось: глава не изменена, фрагмент не создан. Текст
 * автора уже принят, поэтому повтор сообщения безопасен.
 */
export const FORMATTING_FAILED =
  "Не удалось обработать текст: сервис форматирования недоступен. Глава не изменилась — попробуйте ещё раз позже.";

/**
 * Исчерпана дневная квота Gemini на форматирование, но текст не потерян: он
 * добавлен в конец активной главы без форматирования.
 */
export function unformattedSavedText(
  chapterTitle: string,
  addedWords: number,
): string {
  return `Квота Gemini на форматирование исчерпана — текст добавлен в главу «${chapterTitle}» без форматирования: ${wordsLabel(addedWords)}.`;
}

/**
 * Квота на форматирование исчерпана, активной главы нет: сырой текст сохранён
 * в `pending_dictations` и ждёт выбора главы в мини-приложении.
 */
export function unformattedPendingText(
  savedWords: number,
  ttlMinutes: number,
): string {
  return `Квота Gemini на форматирование исчерпана — текст сохранён без форматирования (${wordsLabel(savedWords)}) и ждёт выбора главы ${ttlMinutes} мин.`;
}

/** Второе сообщение во время обработки первой диктовки: текст не смешивается. */
export const DICTATION_BUSY =
  "Дождитесь окончания предыдущей диктовки: она ещё обрабатывается.";

/** Модель вернула пустой текст: добавлять в главу нечего. */
export const DICTATION_EMPTY =
  "Из сообщения не получилось текста. Глава не изменилась — попробуйте ещё раз.";

