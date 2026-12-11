import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Update } from "grammy/types";
import {
  createTelegramBot,
  createUpdateDispatcher,
} from "../src/adapters/telegram/bot.js";
import { bookSwitchCallback } from "../src/adapters/telegram/callback-data.js";
import { toIncomingEvent } from "../src/adapters/telegram/update.js";
import type { MessagingPort } from "../src/ports/messaging.js";
import type { Router } from "../src/services/router.js";
import {
  createCapturingLogger,
  createSilentLogger,
} from "./helpers/messaging.js";

const USER = {
  id: 700_001,
  is_bot: false,
  first_name: "Иван",
  username: "ivan",
} as const;

const CHAT = { id: 700_100, type: "private", first_name: "Иван" } as const;

const textUpdate: Update = {
  update_id: 1,
  message: {
    message_id: 10,
    date: 1_700_000_000,
    chat: CHAT,
    from: USER,
    text: "/start",
  },
};

const voiceUpdate: Update = {
  update_id: 2,
  message: {
    message_id: 11,
    date: 1_700_000_000,
    chat: CHAT,
    from: USER,
    voice: {
      file_id: "voice-file-1",
      file_unique_id: "voice-unique-1",
      duration: 7,
      mime_type: "audio/ogg",
      file_size: 2048,
    },
  },
};

describe("toIncomingEvent", () => {
  it("преобразует текстовое сообщение и профиль автора", () => {
    expect(toIncomingEvent(textUpdate)).toEqual({
      author: { telegramId: 700_001, username: "ivan", firstName: "Иван" },
      chatId: 700_100,
      text: "/start",
      voice: null,
      callback: null,
    });
  });

  it("преобразует callback_query: id, данные и сообщение", () => {
    const bookId = randomUUID();
    const update: Update = {
      update_id: 3,
      callback_query: {
        id: "callback-42",
        from: USER,
        chat_instance: "instance",
        data: bookSwitchCallback(bookId),
        message: {
          message_id: 20,
          date: 1_700_000_000,
          chat: CHAT,
        },
      },
    };

    expect(toIncomingEvent(update)).toMatchObject({
      chatId: 700_100,
      text: null,
      voice: null,
      callback: {
        id: "callback-42",
        data: `book:switch:${bookId}`,
        messageId: 20,
      },
    });
  });

  it("преобразует voice без текста", () => {
    expect(toIncomingEvent(voiceUpdate)).toMatchObject({
      text: null,
      voice: {
        fileId: "voice-file-1",
        durationSec: 7,
        mimeType: "audio/ogg",
        fileSizeBytes: 2048,
      },
      callback: null,
    });
  });

  it("пропускает обновления, которые MVP не обрабатывает", () => {
    expect(toIncomingEvent({ update_id: 4 })).toBeNull();
    const photoOnly: Update = {
      update_id: 5,
      message: {
        message_id: 12,
        date: 1_700_000_000,
        chat: CHAT,
        from: USER,
        photo: [
          {
            file_id: "photo-1",
            file_unique_id: "photo-unique-1",
            width: 10,
            height: 10,
          },
        ],
      },
    };
    expect(toIncomingEvent(photoOnly)).toBeNull();
  });
});

describe("сборка grammY-адаптера", () => {
  it("создаёт бота без сети и отдаёт роутеру MessagingPort", () => {
    const routerFactory = vi.fn(
      (_messaging: MessagingPort): Router => ({ handle: async () => undefined }),
    );

    createTelegramBot({
      token: "unit-test-token",
      logger: createSilentLogger(),
      routerFactory,
    });

    expect(routerFactory).toHaveBeenCalledTimes(1);
    const messaging = routerFactory.mock.calls[0]?.[0];
    expect(messaging).toBeDefined();
    expect(typeof messaging?.sendMessage).toBe("function");
  });
});

describe("адаптер update: вызов роутера", () => {
  it("передаёт роутеру нормализованное событие, а не update grammY", async () => {
    const handle = vi.fn(async () => undefined);
    const router: Router = { handle };
    const dispatch = createUpdateDispatcher({
      router,
      logger: createSilentLogger(),
    });

    await dispatch(textUpdate);

    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({
      author: { telegramId: 700_001, username: "ivan", firstName: "Иван" },
      chatId: 700_100,
      text: "/start",
      voice: null,
      callback: null,
    });
  });

  it("не логирует токен, текст и содержимое callback при ошибке", async () => {
    const token = "123456:unit-test-token";
    const callbackData = bookSwitchCallback(randomUUID());
    const logger = createCapturingLogger();
    const router: Router = {
      handle: async () => {
        throw new Error(`${token} ${callbackData} текст рукописи`);
      },
    };
    const dispatch = createUpdateDispatcher({ router, logger });

    await dispatch({
      update_id: 6,
      callback_query: {
        id: "callback-err",
        from: USER,
        chat_instance: "instance",
        data: callbackData,
      },
    });

    const logDump = JSON.stringify(logger.entries);
    expect(logDump).toContain("ошибка обработки обновления");
    expect(logDump).toContain('"error":"Error"');
    expect(logDump).not.toContain(token);
    expect(logDump).not.toContain(callbackData);
    expect(logDump).not.toContain("текст рукописи");
  });
});
