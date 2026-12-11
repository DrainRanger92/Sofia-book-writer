/**
 * Преобразование update grammY в нормализованный `IncomingEvent`. Чистая
 * функция без сети: адаптер только читает поля update и не вызывает Bot API.
 */
import type { User } from "grammy/types";
import type { Update } from "grammy/types";
import type { AuthorProfile, IncomingEvent, IncomingVoice } from "../../domain/types.js";

function toAuthorProfile(user: User): AuthorProfile {
  return {
    telegramId: user.id,
    username: user.username ?? null,
    firstName: user.first_name,
  };
}

function toVoice(
  voice: { file_id: string; duration: number; mime_type?: string; file_size?: number } | undefined,
): IncomingVoice | null {
  if (voice === undefined) {
    return null;
  }
  return {
    fileId: voice.file_id,
    durationSec: voice.duration,
    mimeType: voice.mime_type ?? null,
    fileSizeBytes: voice.file_size ?? null,
  };
}

/**
 * Возвращает `null` для обновлений, которые MVP пока не обрабатывает (фото,
 * стикеры и т.п.), чтобы адаптер их молча пропускал.
 */
export function toIncomingEvent(update: Update): IncomingEvent | null {
  const callback = update.callback_query;
  if (callback !== undefined) {
    const message = callback.message;
    const chatId =
      message !== undefined && "chat" in message ? message.chat.id : callback.from.id;
    return {
      author: toAuthorProfile(callback.from),
      chatId,
      text: null,
      voice: null,
      callback: {
        id: callback.id,
        data: callback.data ?? "",
        messageId: message?.message_id ?? null,
      },
    };
  }

  const message = update.message;
  if (message === undefined) {
    return null;
  }
  const text = message.text ?? null;
  const voice = toVoice(message.voice);
  if (text === null && voice === null) {
    return null;
  }
  return {
    author: toAuthorProfile(message.from),
    chatId: message.chat.id,
    text,
    voice,
    callback: null,
  };
}
