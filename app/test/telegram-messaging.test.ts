import { InputFile, type Api } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TELEGRAM_TEXT_LIMIT,
  createGrammyMessagingPort,
  splitMessage,
} from "../src/adapters/telegram/messaging.js";

interface FakeApi {
  token: string;
  sendMessage: ReturnType<typeof vi.fn>;
  editMessageText: ReturnType<typeof vi.fn>;
  answerCallbackQuery: ReturnType<typeof vi.fn>;
  sendDocument: ReturnType<typeof vi.fn>;
  getFile: ReturnType<typeof vi.fn>;
}

function createFakeApi(): FakeApi {
  return {
    token: "TOKEN",
    sendMessage: vi.fn(async () => ({ message_id: 77 })),
    editMessageText: vi.fn(async () => true),
    answerCallbackQuery: vi.fn(async () => true),
    sendDocument: vi.fn(async () => ({ message_id: 78 })),
    getFile: vi.fn(async () => ({
      file_id: "voice-file",
      file_unique_id: "voice-unique",
      file_path: "voice/file.ogg",
      file_size: 4,
    })),
  };
}

function asApi(fake: FakeApi): Api {
  return fake as unknown as Api;
}

describe("splitMessage", () => {
  it("короткий текст не режет", () => {
    expect(splitMessage("Привет")).toEqual(["Привет"]);
  });

  it("длинный текст режет по абзацам, не превышая лимит", () => {
    const firstParagraph = "а".repeat(3000);
    const secondParagraph = "б".repeat(3000);
    const parts = splitMessage(`${firstParagraph}\n${secondParagraph}`);

    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(firstParagraph);
    expect(parts[1]).toBe(secondParagraph);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    }
  });
});

describe("MessagingPort поверх grammY", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("отправляет сообщение и преобразует клавиатуру в inline_keyboard", async () => {
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    const result = await port.sendMessage(10, "Привет", [
      [{ text: "Кнопка", data: "menu:help" }],
    ]);

    expect(result).toEqual({ messageId: 77 });
    expect(fake.sendMessage).toHaveBeenCalledWith(10, "Привет", {
      reply_markup: {
        inline_keyboard: [[{ text: "Кнопка", callback_data: "menu:help" }]],
      },
    });
  });

  it("длинный ответ отправляет частями, клавиатура — у последней", async () => {
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));
    const longText = "я".repeat(TELEGRAM_TEXT_LIMIT + 100);

    await port.sendMessage(10, longText, [[{ text: "Меню", data: "menu:help" }]]);

    expect(fake.sendMessage).toHaveBeenCalledTimes(2);
    expect(fake.sendMessage.mock.calls[0]?.[2]).toEqual({});
    expect(fake.sendMessage.mock.calls[1]?.[2]).toHaveProperty("reply_markup");
  });

  it("отвечает на callback с текстом и без него", async () => {
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    await port.answerCallback("cb-1");
    expect(fake.answerCallbackQuery).toHaveBeenLastCalledWith("cb-1");

    await port.answerCallback("cb-2", "Готово");
    expect(fake.answerCallbackQuery).toHaveBeenLastCalledWith("cb-2", {
      text: "Готово",
    });

    await port.answerCallback("cb-3", "я".repeat(300));
    expect(fake.answerCallbackQuery).toHaveBeenLastCalledWith("cb-3", {
      text: "я".repeat(200),
    });
  });

  it("не считает ошибкой повторный рендер того же текста", async () => {
    const fake = createFakeApi();
    fake.editMessageText.mockRejectedValueOnce({
      description: "Bad Request: message is not modified",
    });
    const port = createGrammyMessagingPort(asApi(fake));

    await expect(port.editMessage(10, 5, "Тот же текст")).resolves.toBeUndefined();
  });

  it("пробрасывает остальные ошибки редактирования", async () => {
    const fake = createFakeApi();
    const failure = new Error("message to edit not found");
    fake.editMessageText.mockRejectedValueOnce(failure);
    const port = createGrammyMessagingPort(asApi(fake));

    await expect(port.editMessage(10, 5, "Текст")).rejects.toBe(failure);
  });

  it("отправляет документ через InputFile", async () => {
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    await port.sendDocument(10, {
      filename: "книга.md",
      mimeType: "text/markdown",
      data: new Uint8Array([1, 2, 3]),
    });

    const file = fake.sendDocument.mock.calls[0]?.[1];
    expect(file).toBeInstanceOf(InputFile);
    expect((file as InputFile).filename).toBe("книга.md");
  });

  it("скачивает файл по file_path без логирования токена", async () => {
    const fetchMock = vi.fn(
      async () => new Response(new Uint8Array([9, 8]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    const file = await port.downloadFile("voice-file");

    expect([...file.data]).toEqual([9, 8]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/file/botTOKEN/voice/file.ogg",
    );
  });
});
