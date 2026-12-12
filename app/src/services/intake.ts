/**
 * Входной слой диктовки: единый обработчик голосовых и текстовых сообщений
 * (specs/002-mvp/plan.md §5.4).
 *
 * Порядок для голосового важен: длительность и размер проверяются до
 * скачивания, поэтому лишний трафик и файлы не появляются. Файл регистрируется
 * в `audio_files` только после успешного скачивания и записи на диск; если
 * регистрация не удалась, сохранённый файл удаляется, чтобы не оставлять мусор
 * без записи. Логи содержат только длительность, размер, статус и путь — без
 * содержимого аудио и текста.
 *
 * Приём заканчивается сохранённым аудио: сценарий «ASR → глава» живёт в
 * `services/dictation.ts` и получает содержимое файла в результате приёма.
 */
import {
  audioExpiresAt,
  audioExtension,
  isAudioDataTooLarge,
  isVoiceDurationAllowed,
  isVoiceFileIdMissing,
  isVoiceTooLarge,
  voiceDurationSec,
  type AudioFile,
} from "../domain/audio.js";
import type { Author, IncomingVoice } from "../domain/types.js";
import type { Logger } from "../logging.js";
import type { AudioStoragePort } from "../ports/audio.js";
import type { MessagingPort } from "../ports/messaging.js";
import type { AudioFileRepository } from "../ports/repositories.js";

export type VoiceIntakeResult =
  | {
      kind: "voice-saved";
      audioFile: AudioFile;
      ttlHours: number;
      /** Содержимое скачанного файла: дальше его получает ASR-сценарий. */
      data: Uint8Array;
      /** Время скачивания из Telegram: часть метрик p50/p95 (T-016). */
      downloadMs: number;
    }
  | { kind: "voice-too-long"; durationSec: number }
  | { kind: "voice-missing-file" }
  | { kind: "voice-too-large"; sizeBytes: number | null }
  | { kind: "voice-download-failed" }
  | { kind: "voice-not-stored" };

export type TextIntakeResult =
  | { kind: "text-accepted"; charCount: number }
  | { kind: "text-empty" };

export interface IntakeService {
  /** Проверяет лимит, скачивает, сохраняет и регистрирует аудио с TTL. */
  handleVoice(author: Author, voice: IncomingVoice): Promise<VoiceIntakeResult>;
  /** Принимает текст без требования активной главы; содержимое в лог не идёт. */
  handleText(author: Author, text: string): Promise<TextIntakeResult>;
}

export interface IntakeServiceDeps {
  audioFiles: AudioFileRepository;
  storage: AudioStoragePort;
  messaging: MessagingPort;
  logger: Logger;
  /** TTL аудио в часах (`AUDIO_TTL_HOURS`, по умолчанию 24). */
  audioTtlHours: number;
  /** Фейковые часы в тестах: от них считаются `created_at` и `expires_at`. */
  now?: () => Date;
  /** Монотонные миллисекунды для метрики скачивания; в тестах — управляемые. */
  clockMs?: () => number;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function createIntakeService(deps: IntakeServiceDeps): IntakeService {
  const { audioFiles, storage, messaging, logger, audioTtlHours } = deps;
  const now = deps.now ?? (() => new Date());
  const clock = deps.clockMs ?? (() => Date.now());

  return {
    async handleVoice(author, voice): Promise<VoiceIntakeResult> {
      const durationSec = voiceDurationSec(voice);

      // 1. Лимит 10 минут — до скачивания: файл и запись не создаются.
      if (!isVoiceDurationAllowed(durationSec)) {
        logger.warn("голосовое отклонено по длительности", {
          status: "too-long",
          durationSec,
          limitSec: 600,
        });
        return { kind: "voice-too-long", durationSec };
      }

      // 2. Без file_id скачивать нечего: это ошибка входа, а не «нет голоса».
      if (isVoiceFileIdMissing(voice)) {
        logger.warn("голосовое без file_id", {
          status: "missing-file-id",
          durationSec,
          sizeBytes: voice.fileSizeBytes,
        });
        return { kind: "voice-missing-file" };
      }

      // 3. Файл больше лимита Bot API не скачать — отклоняем до запроса.
      if (isVoiceTooLarge(voice)) {
        logger.warn("голосовое больше лимита скачивания", {
          status: "too-large",
          durationSec,
          sizeBytes: voice.fileSizeBytes,
        });
        return { kind: "voice-too-large", sizeBytes: voice.fileSizeBytes };
      }

      // 4. Скачивание: ошибка или пустой ответ — сообщение автору, без записи.
      // Время шага пишется в метрики отдельно от ASR/LLM (T-016).
      let data: Uint8Array;
      let downloadedMimeType: string | null = null;
      let downloadMs = 0;
      const downloadStartedAt = clock();
      try {
        const downloaded = await messaging.downloadFile(voice.fileId);
        data = downloaded.data;
        downloadedMimeType = downloaded.mimeType;
        downloadMs = Math.max(0, Math.round(clock() - downloadStartedAt));
      } catch (error) {
        logger.warn("не удалось скачать голосовое", {
          status: "download-failed",
          durationSec,
          sizeBytes: voice.fileSizeBytes,
          reason: errorName(error),
        });
        return { kind: "voice-download-failed" };
      }

      if (data.byteLength === 0 || isAudioDataTooLarge(data)) {
        logger.warn("скачанное голосовое неполное или слишком большое", {
          status: "download-invalid",
          durationSec,
          sizeBytes: data.byteLength,
        });
        return { kind: "voice-download-failed" };
      }

      // 5. Запись на диск: только теперь путь существует.
      const mimeType = voice.mimeType ?? downloadedMimeType;
      let stored;
      try {
        stored = await storage.save({ data, extension: audioExtension(mimeType) });
      } catch (error) {
        logger.error("не удалось сохранить голосовое", {
          status: "store-failed",
          durationSec,
          sizeBytes: data.byteLength,
          reason: errorName(error),
        });
        return { kind: "voice-not-stored" };
      }

      // 6. Регистрация с TTL от получения. При ошибке файл удаляем: запись и
      // файл должны появляться вместе, иначе аудио останется без владельца.
      const receivedAt = now();
      try {
        const audioFile = await audioFiles.create(author.id, {
          telegramFileId: voice.fileId,
          path: stored.path,
          mimeType,
          durationSec,
          sizeBytes: stored.sizeBytes,
          createdAt: receivedAt,
          expiresAt: audioExpiresAt(receivedAt, audioTtlHours),
        });
        logger.info("голосовое сохранено", {
          status: "saved",
          durationSec,
          sizeBytes: stored.sizeBytes,
          downloadMs,
          path: stored.path,
        });
        return {
          kind: "voice-saved",
          audioFile,
          ttlHours: audioTtlHours,
          data,
          downloadMs,
        };
      } catch (error) {
        logger.error("не удалось зарегистрировать аудио", {
          status: "registration-failed",
          durationSec,
          sizeBytes: stored.sizeBytes,
          reason: errorName(error),
        });
        try {
          await storage.remove(stored.path);
        } catch (cleanupError) {
          logger.warn("не удалось удалить несохранённое аудио", {
            status: "cleanup-failed",
            path: stored.path,
            reason: errorName(cleanupError),
          });
        }
        return { kind: "voice-not-stored" };
      }
    },

    async handleText(author, text): Promise<TextIntakeResult> {
      const normalized = text.trim();
      if (normalized === "") {
        logger.warn("пустой текст не принят", { status: "text-empty" });
        return { kind: "text-empty" };
      }
      const charCount = [...normalized].length;
      // В лог идут только метаданные: содержимое текста — данные автора.
      logger.info("текст принят", { status: "text-accepted", charCount });
      return { kind: "text-accepted", charCount };
    },
  };
}
