/**
 * Тексты бота (T-017, 007/T-007): только вход в TMA.
 *
 * Все сообщения — на русском и собраны в одном модуле. Команд и inline-меню
 * действий здесь больше нет: книги, главы, диктовка, правки и экспорт живут в
 * мини-приложении, а бот объясняет это. Голосовые в чате бота не принимаются
 * и не обрабатываются.
 */

/** Текст inline-кнопки `web_app` и меню-кнопки чата. */
export const OPEN_TMA_BUTTON = "Открыть TMA";

/** TMA не настроена (`TMA_PUBLIC_URL` не задан): кнопку показать некуда. */
export const TMA_NOT_CONFIGURED =
  "Мини-приложение не настроено: не задан TMA_PUBLIC_URL, поэтому открыть TMA пока нельзя.";

export const INTERNAL_ERROR =
  "Не удалось выполнить действие. Попробуйте ещё раз позже.";

/** Короткий ответ на старую кнопку; тот же смысл — в сообщении с кнопкой TMA. */
export const CALLBACK_HINT =
  "Кнопка устарела: действия перенесены в мини-приложение.";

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
  return [
    `${greeting} Я София — помогу написать книгу.`,
    "",
    tmaAvailable
      ? "Книги, главы, диктовка, правка и экспорт — в мини-приложении. Откройте его кнопкой ниже."
      : TMA_NOT_CONFIGURED,
    "",
    "Команды: /start и /help.",
  ].join("\n");
}

/** `/help` без меню действий: где что делать. */
export function helpText(tmaAvailable: boolean): string {
  return [
    "Я работаю в мини-приложении: там книги, главы, диктовка, правка и экспорт.",
    tmaHint(tmaAvailable),
    "",
    "Здесь доступны только /start и /help.",
  ].join("\n");
}

/** Неизвестная команда: меню действий больше нет, все действия — в TMA. */
export function unknownCommandText(tmaAvailable: boolean): string {
  return [
    "Такой команды нет: действия перенесены в мини-приложение.",
    tmaHint(tmaAvailable),
  ].join(" ");
}

/** Обычный текст в чате больше не диктуется: TMA — единственный редактор. */
export function textNotDictatedText(tmaAvailable: boolean): string {
  return [
    "Текст в этом чате больше не диктуется: вводите его в мини-приложении.",
    tmaHint(tmaAvailable),
  ].join(" ");
}

/** Сообщение на старую кнопку: коротко объясняет, что делать. */
export function callbackText(tmaAvailable: boolean): string {
  return `${CALLBACK_HINT} ${tmaHint(tmaAvailable)}`;
}
