import type { Logger } from "../../src/logging.js";
import type {
  InlineKeyboard,
  MessagingPort,
  OutgoingDocument,
} from "../../src/ports/messaging.js";

export interface SentMessage {
  chatId: number;
  text: string;
  keyboard: InlineKeyboard | undefined;
}

export interface AnsweredCallback {
  callbackId: string;
  text: string | undefined;
}

export interface FakeMessagingPort extends MessagingPort {
  sent: SentMessage[];
  answered: AnsweredCallback[];
  documents: { chatId: number; document: OutgoingDocument }[];
  /** URL меню-кнопок: по ним проверяется стартовая настройка TMA. */
  menuButtons: string[];
  lastMessage(): SentMessage | undefined;
}

export interface FakeMessagingPortOptions {
  /** Фейковая меню-кнопка: тест «best-effort» задаёт здесь ошибку Bot API. */
  setMenuButton?: (url: string) => Promise<void>;
}

/**
 * Фейковый `MessagingPort`: записывает вызовы в память, не ходит в сеть и не
 * требует токена. Этого достаточно для всех сценариев роутера.
 */
export function createFakeMessagingPort(
  options: FakeMessagingPortOptions = {},
): FakeMessagingPort {
  const sent: SentMessage[] = [];
  const answered: AnsweredCallback[] = [];
  const documents: { chatId: number; document: OutgoingDocument }[] = [];
  const menuButtons: string[] = [];

  return {
    sent,
    answered,
    documents,
    menuButtons,
    lastMessage: () => sent.at(-1),
    async sendMessage(chatId, text, keyboard) {
      sent.push({ chatId, text, keyboard });
      return { messageId: sent.length };
    },
    async answerCallback(callbackId, text) {
      answered.push({ callbackId, text });
    },
    async sendDocument(chatId, document) {
      documents.push({ chatId, document });
    },
    async setMenuButton(url) {
      menuButtons.push(url);
      if (options.setMenuButton !== undefined) {
        await options.setMenuButton(url);
      }
    },
  };
}

export interface LogEntry {
  level: "error" | "warn" | "info" | "debug";
  message: string;
  fields: Record<string, unknown>;
}

export interface CapturingLogger extends Logger {
  entries: LogEntry[];
}

/** Логгер для проверки приватности: хранит всё, что в него писали. */
export function createCapturingLogger(): CapturingLogger {
  const entries: LogEntry[] = [];
  const push =
    (level: LogEntry["level"]) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      entries.push({ level, message, fields });
    };
  return {
    entries,
    error: push("error"),
    warn: push("warn"),
    info: push("info"),
    debug: push("debug"),
  };
}

/** Логгер-заглушка: тесты не должны шуметь в stdout. */
export function createSilentLogger(): Logger {
  return {
    error: () => undefined,
    warn: () => undefined,
    info: () => undefined,
    debug: () => undefined,
  };
}
