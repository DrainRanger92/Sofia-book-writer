/**
 * Доступность исходного аудио для ASR (specs/002-mvp/plan.md §5.4).
 *
 * Единственная точка, через которую сценарий диктовки проверяет файл перед
 * передачей в ASR: аудио с истёкшим `expires_at` или уже помеченное `deleted_at`
 * не передаётся в ASR даже до физического удаления файла с диска. Удалением
 * занимается retention (T-018), поэтому здесь только признак доступности.
 */
import {
  audioAvailability,
  type AudioFile,
  type AudioAvailability,
} from "../domain/audio.js";
import type { AudioFileRepository } from "../ports/repositories.js";

/** Причина недоступности: нет записи у автора, истёк TTL или файл удалён. */
export type AudioUnavailableReason =
  | Exclude<AudioAvailability, "available">
  | "missing";

export type AudioLookup =
  | { kind: "available"; file: AudioFile }
  | { kind: "unavailable"; reason: AudioUnavailableReason };

export interface AudioService {
  /**
   * Аудио для расшифровки. `unavailable` — файл нельзя передавать в ASR;
   * `missing` одинаков для чужого и несуществующего id.
   */
  getForTranscription(authorId: string, audioFileId: string): Promise<AudioLookup>;
}

export interface AudioServiceDeps {
  audioFiles: AudioFileRepository;
  /** Фейковые часы в тестах; по умолчанию — текущее время. */
  now?: () => Date;
}

export function createAudioService(deps: AudioServiceDeps): AudioService {
  const { audioFiles } = deps;
  const now = deps.now ?? (() => new Date());

  return {
    async getForTranscription(authorId, audioFileId) {
      const file = await audioFiles.findById(authorId, audioFileId);
      if (file === null) {
        return { kind: "unavailable", reason: "missing" };
      }
      const availability = audioAvailability(file, now());
      if (availability !== "available") {
        return { kind: "unavailable", reason: availability };
      }
      return { kind: "available", file };
    },
  };
}
