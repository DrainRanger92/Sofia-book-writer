/**
 * Порт исходящих сообщений. Сценарии (router) вызывают только его, поэтому не
 * импортируют grammY: в тестах порт заменяется фейком, а в приложении —
 * адаптером Telegram.
 */

/**
 * Кнопка inline-клавиатуры: `data` уходит в callback-данные Telegram, а
 * `webAppUrl` открывает мини-приложение (`web_app`). Заполнено ровно одно поле.
 */
export interface InlineButton {
  text: string;
  /** callback-данные; для кнопки открытия TMA не задаются. */
  data?: string;
  /** Публичный URL Telegram Mini App: кнопка открывает TMA. */
  webAppUrl?: string;
}

/** Ряды кнопок: внешний массив — строки клавиатуры. */
export type InlineKeyboard = ReadonlyArray<ReadonlyArray<InlineButton>>;

export interface SentMessage {
  /** id отправленного сообщения; `null`, если Telegram его не вернул. */
  messageId: number | null;
}

export interface OutgoingDocument {
  filename: string;
  mimeType: string;
  data: Uint8Array;
}

export interface DownloadedFile {
  data: Uint8Array;
  mimeType: string | null;
}

/**
 * Все ответы бота идут через этот контракт. Адаптер grammY реализует его поверх
 * Bot API; фейк в тестах записывает вызовы без сети и токенов.
 */
export interface MessagingPort {
  sendMessage(
    chatId: number,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<SentMessage>;
  /** Ответ на нажатие кнопки: убирает «часики» и может показать короткий текст. */
  answerCallback(callbackId: string, text?: string): Promise<void>;
  sendDocument(chatId: number, document: OutgoingDocument): Promise<void>;
  /** Скачивание voice по `file_id`; используется голосовым fallback (T-017). */
  downloadFile(fileId: string): Promise<DownloadedFile>;
  /**
   * Меню-кнопка чата с мини-приложением. Вызывается при старте long polling
   * best-effort: ошибка Bot API не должна останавливать бота.
   */
  setMenuButton(url: string): Promise<void>;
}
