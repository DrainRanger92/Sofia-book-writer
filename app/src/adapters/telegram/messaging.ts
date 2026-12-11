/**
 * Реализация `MessagingPort` поверх grammY. Здесь сосредоточены все вызовы Bot
 * API: сценарии и роутер видят только нормализованный порт.
 *
 * Секреты: токен не передаётся сюда и не логируется; ошибки Telegram
 * возвращаются вызывающему, который решает, что показать автору.
 */
import { InputFile, type Api } from "grammy";
import type {
  DownloadedFile,
  InlineKeyboard,
  MessagingPort,
  OutgoingDocument,
  SentMessage,
} from "../../ports/messaging.js";

/** Ограничение Bot API на длину текста одного сообщения. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/** Ограничение на текст всплывающего ответа callback. */
const CALLBACK_TEXT_LIMIT = 200;

/** Режет длинный ответ по абзацам/пробелам, не превышая лимит Telegram. */
export function splitMessage(
  text: string,
  limit = TELEGRAM_TEXT_LIMIT,
): string[] {
  if (text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut <= 0) {
      cut = rest.lastIndexOf(" ", limit);
    }
    if (cut <= 0) {
      cut = limit;
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/u, "");
  }
  if (rest !== "") {
    chunks.push(rest);
  }
  return chunks;
}

function toReplyMarkup(keyboard: InlineKeyboard | undefined): {
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
} {
  if (keyboard === undefined || keyboard.length === 0) {
    return {};
  }
  return {
    reply_markup: {
      inline_keyboard: keyboard.map((row) =>
        row.map((button) => ({ text: button.text, callback_data: button.data })),
      ),
    },
  };
}

function isNotModified(error: unknown): boolean {
  const description =
    typeof error === "object" && error !== null && "description" in error
      ? String((error as { description: unknown }).description)
      : "";
  return description.includes("message is not modified");
}

export function createGrammyMessagingPort(api: Api): MessagingPort {
  return {
    async sendMessage(chatId, text, keyboard): Promise<SentMessage> {
      const chunks = splitMessage(text);
      let lastMessageId: number | null = null;
      for (const [index, chunk] of chunks.entries()) {
        const isLast = index === chunks.length - 1;
        const message = await api.sendMessage(
          chatId,
          chunk,
          isLast ? toReplyMarkup(keyboard) : {},
        );
        lastMessageId = message.message_id;
      }
      return { messageId: lastMessageId };
    },

    async editMessage(chatId, messageId, text, keyboard) {
      try {
        await api.editMessageText(
          chatId,
          messageId,
          text,
          toReplyMarkup(keyboard),
        );
      } catch (error) {
        // Повторный рендер того же текста — не ошибка для UI.
        if (!isNotModified(error)) {
          throw error;
        }
      }
    },

    async answerCallback(callbackId, text) {
      if (text === undefined) {
        await api.answerCallbackQuery(callbackId);
        return;
      }
      await api.answerCallbackQuery(callbackId, {
        text: text.slice(0, CALLBACK_TEXT_LIMIT),
      });
    },

    async sendDocument(chatId, document: OutgoingDocument) {
      await api.sendDocument(chatId, new InputFile(document.data, document.filename), {
        // MIME передаётся Telegram через имя файла; отдельного поля в Bot API нет.
      });
    },

    async downloadFile(fileId): Promise<DownloadedFile> {
      const file = await api.getFile(fileId);
      if (file.file_path === undefined) {
        throw new Error("Telegram не вернул путь к файлу");
      }
      const response = await fetch(
        `https://api.telegram.org/file/bot${api.token}/${file.file_path}`,
      );
      if (!response.ok) {
        throw new Error(`не удалось скачать файл: HTTP ${response.status}`);
      }
      return {
        data: new Uint8Array(await response.arrayBuffer()),
        mimeType: null,
      };
    },
  };
}
