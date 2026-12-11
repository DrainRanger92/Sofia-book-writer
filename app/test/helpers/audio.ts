import type { AudioStoragePort, StoredAudio } from "../../src/ports/audio.js";

export interface MemoryAudioStorage extends AudioStoragePort {
  /** Сохранённые файлы: путь → содержимое (копия, как на диске). */
  files: Map<string, Uint8Array>;
  /** Пути, которые просили удалить; нужны для проверки уборки мусора. */
  removedPaths: string[];
}

/**
 * Хранилище аудио в памяти для сценариев роутера: без файловой системы и сети.
 * Права 0600 проверяются отдельно на настоящем адаптере с временным каталогом.
 */
export function createMemoryAudioStorage(): MemoryAudioStorage {
  const files = new Map<string, Uint8Array>();
  const removedPaths: string[] = [];

  return {
    files,
    removedPaths,
    async save({ data, extension }): Promise<StoredAudio> {
      const path = `/memory/audio/${files.size + 1}.${extension}`;
      files.set(path, data.slice());
      return { path, sizeBytes: data.byteLength };
    },
    async remove(path): Promise<void> {
      files.delete(path);
      removedPaths.push(path);
    },
  };
}
