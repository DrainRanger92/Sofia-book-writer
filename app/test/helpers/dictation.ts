/**
 * Фейковые ASR/LLM и сборка сценария диктовки для тестов.
 *
 * Сеть, токены и `.env` не нужны: порты реализуются в памяти, аудиохранилище —
 * `createMemoryAudioStorage`. Поведение шагов задаётся функцией, поэтому тест
 * воспроизводит успех, ошибку провайдера и блокировку «в полёте».
 */
import { PlanningError } from "../../src/domain/errors.js";
import type { EditPlan } from "../../src/domain/types.js";
import type { Logger } from "../../src/logging.js";
import type { AsrPort, TranscribeInput, Transcript } from "../../src/ports/asr.js";
import type { AudioStoragePort } from "../../src/ports/audio.js";
import type { LlmPort, PlanEditInput } from "../../src/ports/llm.js";
import type { AudioFileRepository } from "../../src/ports/repositories.js";
import type { MessagingPort } from "../../src/ports/messaging.js";
import { createAudioService, type AudioService } from "../../src/services/audio.js";
import { createDictationService, type DictationService } from "../../src/services/dictation.js";
import {
  createDictationTextService,
  type DictationTextService,
} from "../../src/services/dictation-texts.js";
import { createIntakeService, type IntakeService } from "../../src/services/intake.js";
import { createMemoryAudioStorage } from "./audio.js";
import type { TestServices } from "./services.js";

export interface FakeAsr extends AsrPort {
  /** Аргументы вызовов: тест проверяет, что в ASR ушли именно эти байты. */
  calls: TranscribeInput[];
}

/** Фейковый ASR: по умолчанию возвращает стабильную расшифровку. */
export function createFakeAsr(
  handler: (input: TranscribeInput) => Promise<Transcript> = async () => ({
    text: "сырая расшифровка",
    model: "fake-asr",
  }),
): FakeAsr {
  const calls: TranscribeInput[] = [];
  return {
    calls,
    async transcribe(input) {
      calls.push(input);
      return handler(input);
    },
  };
}

export interface FakeLlm extends LlmPort {
  /** Входы форматирования: проверяем, что LLM получил расшифровку или текст. */
  formatted: string[];
  /** Входы планирования правки: инструкция и текст главы. */
  plans: PlanEditInput[];
}

/**
 * Фейковый LLM: форматирование отдаёт заданную строку; план правки по
 * умолчанию — ошибка, чтобы тест явно задавал нужный сценарий (T-010).
 */
export function createFakeLlm(
  handler: (rawText: string) => Promise<string> = async (rawText) => rawText.trim(),
  planHandler: (input: PlanEditInput) => Promise<EditPlan> = async () => {
    throw new PlanningError("invalid-schema");
  },
): FakeLlm {
  const formatted: string[] = [];
  const plans: PlanEditInput[] = [];
  return {
    formatted,
    plans,
    async formatTranscript(rawText) {
      formatted.push(rawText);
      return handler(rawText);
    },
    async planEdit(input): Promise<EditPlan> {
      plans.push(input);
      return planHandler(input);
    },
  };
}

export interface TestDictationOptions {
  app: TestServices;
  messaging: MessagingPort;
  logger: Logger;
  storage?: AudioStoragePort;
  /** Переопределение репозитория аудио: тест ошибки регистрации файла. */
  audioFiles?: AudioFileRepository;
  /** Переопределение слоя доступности аудио: тест истёкшего/удалённого файла. */
  audio?: AudioService;
  audioTtlHours?: number;
  /** Фейковые часы приёма: от них считаются `created_at`/`expires_at` аудио. */
  now?: () => Date;
  asr?: AsrPort;
  llm?: LlmPort;
  /** Монотонные миллисекунды: управляемые часы для проверки метрик. */
  clockMs?: () => number;
  /** TTL отложенной расшифровки; по умолчанию 60 минут, как в конфиге. */
  pendingTtlMinutes?: number;
  /** Общая блокировка «одна диктовка на автора» для бота и TMA. */
  inFlight?: Set<string>;
}

export interface TestDictation {
  service: DictationService;
  /** Сервис не подтверждённых голосовых текстов и черновиков (007). */
  dictationTexts: DictationTextService;
  intake: IntakeService;
  asr: AsrPort;
  llm: LlmPort;
  storage: AudioStoragePort;
}

/** Собирает диктовку с фейковыми ASR/LLM поверх pg-mem и фейкового Telegram. */
export function createTestDictation(options: TestDictationOptions): TestDictation {
  const storage = options.storage ?? createMemoryAudioStorage();
  const asr = options.asr ?? createFakeAsr();
  const llm = options.llm ?? createFakeLlm();
  const audioFiles = options.audioFiles ?? options.app.repositories.audioFiles;
  const audio =
    options.audio ??
    createAudioService({
      audioFiles,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  const intake = createIntakeService({
    audioFiles,
    storage,
    messaging: options.messaging,
    logger: options.logger,
    audioTtlHours: options.audioTtlHours ?? 24,
    ...(options.now === undefined ? {} : { now: options.now }),
    // Общие управляемые часы: так метрика скачивания входит в общий total_ms,
    // который проверяет тест.
    ...(options.clockMs === undefined ? {} : { clockMs: options.clockMs }),
  });
  const dictationTexts = createDictationTextService({
    texts: options.app.repositories.dictationTexts,
    chapters: options.app.chapters,
    logger: options.logger,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const service = createDictationService({
    intake,
    audio,
    asr,
    llm,
    chapters: options.app.chapters,
    dictationTexts,
    fragments: options.app.repositories.fragments,
    runs: options.app.repositories.dictationRuns,
    pending: options.app.repositories.pendingDictations,
    pendingTtlMinutes: options.pendingTtlMinutes ?? 60,
    ...(options.inFlight === undefined ? {} : { inFlight: options.inFlight }),
    logger: options.logger,
    clockMs: options.clockMs ?? (() => 0),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { service, dictationTexts, intake, asr, llm, storage };
}
