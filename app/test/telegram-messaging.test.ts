import type { Api } from "grammy";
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
  getFile: ReturnType<typeof vi.fn>;
}

function createFakeApi(): FakeApi {
  return {
    token: "TOKEN",
    sendMessage: vi.fn(async () => ({ message_id: 77 })),
    editMessageText: vi.fn(async () => true),
    answerCallbackQuery: vi.fn(async () => true),
    getFile: vi.fn(async () => ({
      file_id: "voice-file",
      file_unique_id: "voice-unique",
      file_path: "voice/file.ogg",
      file_size: 4,
    })),
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFetchMock(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): ReturnType<typeof vi.fn> {
  return vi.fn(handler);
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

  it("отправляет документ multipart-частью с MIME рендерера", async () => {
    const fetchMock = createFetchMock(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    await port.sendDocument(10, {
      filename: "книга.md",
      mimeType: "text/markdown",
      data: new Uint8Array([1, 2, 3]),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/botTOKEN/sendDocument");
    expect(init.method).toBe("POST");
    const form = init.body as FormData;
    expect(form.get("chat_id")).toBe("10");
    const file = form.get("document") as File;
    // MIME из порта уходит в content-type части, а не теряется в имени файла.
    expect(file.type).toBe("text/markdown");
    expect(file.name).toBe("книга.md");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("ошибка Bot API не раскрывает токен и содержит описание", async () => {
    const fetchMock = createFetchMock(async () =>
      jsonResponse({ ok: false, description: "Bad Request: chat not found" }, 400),
    );
    vi.stubGlobal("fetch", fetchMock);
    const fake = createFakeApi();
    const port = createGrammyMessagingPort(asApi(fake));

    const failure = await port
      .sendDocument(10, {
        filename: "книга.md",
        mimeType: "text/markdown",
        data: new Uint8Array([1]),
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("chat not found");
    expect((failure as Error).message).not.toContain("TOKEN");
  });

  it("скачивает файл по file_path без логирования токена", async () => {
    const fetchMock = createFetchMock(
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
