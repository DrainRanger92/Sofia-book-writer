/**
 * Реализация `MessagingPort` поверх grammY. Здесь сосредоточены все вызовы Bot
 * API: сценарии и роутер видят только нормализованный порт.
 *
 * Секреты: токен не передаётся сюда и не логируется; ошибки Telegram
 * возвращаются вызывающему, который решает, что показать автору.
 */
import { Api } from "grammy";
import { OPEN_TMA_BUTTON } from "./texts.js";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import type {
  DownloadedFile,
  InlineButton,
  InlineKeyboard,
  MessagingPort,
  OutgoingDocument,
  SentMessage,
} from "../../ports/messaging.js";

/** Ограничение Bot API на длину текста одного сообщения. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/** Ограничение на текст всплывающего ответа callback. */
const CALLBACK_TEXT_LIMIT = 200;

/** Текст меню-кнопки чата: открывает то же мини-приложение, что и `/start`. */
export const MENU_BUTTON_TEXT = OPEN_TMA_BUTTON;

/** Базовый URL Bot API: токен подставляется в путь и не попадает в ошибки. */
const TELEGRAM_API_BASE = "https://api.telegram.org";

interface BotApiResponse {
  ok?: boolean;
  description?: string;
}

/**
 * Отправка документа напрямую в Bot API: `Api.sendDocument` из grammY собирает
 * multipart-часть файла с жёстким `content-type: application/octet-stream`,
 * поэтому MIME рендерера (Markdown или OOXML) до Telegram не доходил. Здесь
 * файл уходит `Blob`-ом с типом из порта: Telegram получает тот же
 * `Content-Type`, что выбрал рендерер.
 */
async function sendDocumentToBotApi(
  token: string,
  chatId: number,
  document: OutgoingDocument,
): Promise<void> {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append(
    "document",
    new Blob([new Uint8Array(document.data)], { type: document.mimeType }),
    document.filename,
  );
  const response = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const payload = (await response
    .json()
    .catch(() => null)) as BotApiResponse | null;
  if (!response.ok || payload?.ok === false) {
    // Описание Bot API полезно для диагностики, но токен в URL не попадает.
    const reason = payload?.description ?? `HTTP ${response.status}`;
    throw new Error(`Telegram не принял файл: ${reason}`);
  }
}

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

/**
 * Кнопка Bot API: `web_app` открывает мини-приложение, `callback_data` —
 * старый callback (в новом боте таких кнопок нет, но порт их поддерживает).
 */
function toBotButton(button: InlineButton): InlineKeyboardButton {
  if (button.webAppUrl !== undefined) {
    return { text: button.text, web_app: { url: button.webAppUrl } };
  }
  return { text: button.text, callback_data: button.data ?? "" };
}

function toReplyMarkup(keyboard: InlineKeyboard | undefined): {
  reply_markup?: InlineKeyboardMarkup;
} {
  if (keyboard === undefined || keyboard.length === 0) {
    return {};
  }
  return {
    reply_markup: {
      inline_keyboard: keyboard.map((row) => row.map(toBotButton)),
    },
  };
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
      await sendDocumentToBotApi(api.token, chatId, document);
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

    async setMenuButton(url) {
      await api.setChatMenuButton({
        menu_button: {
          type: "web_app",
          text: MENU_BUTTON_TEXT,
          web_app: { url },
        },
      });
    },
  };
}

/**
 * `MessagingPort` поверх Bot API без запуска `Bot` и long polling.
 *
 * HTTP-слою TMA (экспорт, T-013) нужен тот же канал доставки файла, что и боту,
 * но обработчик запроса не должен создавать второй polling-клиент. Экземпляр
 * `Api` хранит только токен и делает исходящие вызовы Bot API.
 */
export function createTelegramMessagingPort(token: string): MessagingPort {
  return createGrammyMessagingPort(new Api(token));
}
