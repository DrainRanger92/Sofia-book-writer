/**
 * Фейковые ASR/LLM и сборка сервиса правок для тестов T-010.
 *
 * Сеть, токены и `.env` не нужны: порты и аудиохранилище — в памяти, БД —
 * `pg-mem`. Тест задаёт, какой план вернёт LLM, и проверяет, что до
 * подтверждения `chapters.text` не меняется.
 */
import type { Logger } from "../../src/logging.js";
import type { AsrPort } from "../../src/ports/asr.js";
import type { AudioStoragePort } from "../../src/ports/audio.js";
import type { LlmPort } from "../../src/ports/llm.js";
import type { MessagingPort } from "../../src/ports/messaging.js";
import type { ChapterService } from "../../src/services/chapters.js";
import { createAudioService } from "../../src/services/audio.js";
import { createEditService, type EditService } from "../../src/services/edits.js";
import { createIntakeService, type IntakeService } from "../../src/services/intake.js";
import { createMemoryAudioStorage } from "./audio.js";
import { createFakeAsr, createFakeLlm } from "./dictation.js";
import type { TestServices } from "./services.js";

/** Заглушка для тестов, которые не проверяют правки: сценарии не вызываются. */
export function createFakeEditService(
  overrides: Partial<EditService> = {},
): EditService {
  const notConfigured = (): never => {
    throw new Error("сервис правок не настроен в этом тесте");
  };
  return {
    awaitVoiceInstruction: () => undefined,
    isAwaitingInstruction: () => false,
    consumeVoiceInstruction: () => false,
    handleTextInstruction: async () => notConfigured(),
    handleVoiceInstruction: async () => notConfigured(),
    handleAudioInstruction: async () => notConfigured(),
    getPreview: async () => notConfigured(),
    confirm: async () => notConfigured(),
    undo: async () => notConfigured(),
    reject: async () => notConfigured(),
    ...overrides,
  };
}

export interface TestEditsOptions {
  app: TestServices;
  messaging: MessagingPort;
  logger: Logger;
  asr?: AsrPort;
  llm?: LlmPort;
  storage?: AudioStoragePort;
  /** Подмена сервиса глав: тесты сбоя БД на записи текста. */
  chapters?: ChapterService;
  /** Фейковые часы для `applied_at`/`undone_at`; по умолчанию — текущее время. */
  now?: () => Date;
  /** Монотонные миллисекунды TTL режима правки. */
  clockMs?: () => number;
  /** TTL ожидания голосовой инструкции; по умолчанию 5 минут. */
  modeTtlMs?: number;
  audioTtlHours?: number;
}

export interface TestEdits {
  service: EditService;
  intake: IntakeService;
  asr: AsrPort;
  llm: LlmPort;
  storage: AudioStoragePort;
}

/** Собирает сервис правок с фейковыми ASR/LLM поверх pg-mem и Telegram. */
export function createTestEditService(options: TestEditsOptions): TestEdits {
  const storage = options.storage ?? createMemoryAudioStorage();
  const asr = options.asr ?? createFakeAsr();
  const llm = options.llm ?? createFakeLlm();
  const intake = createIntakeService({
    audioFiles: options.app.repositories.audioFiles,
    storage,
    messaging: options.messaging,
    logger: options.logger,
    audioTtlHours: options.audioTtlHours ?? 24,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const service = createEditService({
    intake,
    audio: createAudioService({
      audioFiles: options.app.repositories.audioFiles,
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    asr,
    llm,
    chapters: options.chapters ?? options.app.chapters,
    edits: options.app.repositories.edits,
    transactions: options.app.transactions,
    logger: options.logger,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.clockMs === undefined ? {} : { clockMs: options.clockMs }),
    ...(options.modeTtlMs === undefined ? {} : { modeTtlMs: options.modeTtlMs }),
  });
  return { service, intake, asr, llm, storage };
}
