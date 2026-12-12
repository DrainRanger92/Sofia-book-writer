import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIO_DIR_MODE,
  AUDIO_FILE_MODE,
  createFileAudioStorage,
  type AudioStorageFs,
} from "../src/adapters/audio/store.js";
import {
  audioExpiresAt,
  BOT_API_MAX_DOWNLOAD_BYTES,
  MAX_VOICE_DURATION_SEC,
} from "../src/domain/audio.js";
import type {
  Author,
  AuthorProfile,
  IncomingEvent,
  IncomingVoice,
} from "../src/domain/types.js";
import {
  PENDING_NO_BOOKS,
  TEXT_EMPTY,
  VOICE_DOWNLOAD_FAILED,
  VOICE_MISSING_FILE,
  VOICE_NOT_STORED,
  VOICE_TOO_LARGE,
  pendingSavedText,
  voiceTooLongText,
} from "../src/adapters/telegram/texts.js";
import type { AudioFileRepository } from "../src/ports/repositories.js";
import { createAudioService } from "../src/services/audio.js";
import { createRouter, type Router } from "../src/services/router.js";
import { createTestDictation } from "./helpers/dictation.js";
import {
  createCapturingLogger,
  createFakeMessagingPort,
  type FakeMessagingPort,
} from "./helpers/messaging.js";
import { createFakeEditService } from "./helpers/edits.js";
import { createFakeExportService } from "./helpers/export.js";
import { createAuthor, createTestApp, type TestApp } from "./helpers/services.js";

const CHAT_ID = 920_001;
const AUDIO_MARKER = "SECRET-AUDIO-CONTENT";
const AUDIO_BYTES = new TextEncoder().encode(AUDIO_MARKER);
const TEXT_MARKER = "Секретный текст автора";

type AudioRow = {
  id: string;
  author_id: string;
  telegram_file_id: string | null;
  path: string;
  mime_type: string | null;
  duration_sec: number | string;
  size_bytes: number | string | null;
  created_at: Date | string;
  expires_at: Date | string;
  deleted_at: Date | string | null;
};

function profileOf(author: Author): AuthorProfile {
  return {
    telegramId: author.telegramId,
    username: author.username,
    firstName: author.firstName,
  };
}

function toTime(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function voiceEvent(
  author: AuthorProfile,
  overrides: Partial<IncomingVoice> = {},
): IncomingEvent {
  return {
    author,
    chatId: CHAT_ID,
    text: null,
    voice: {
      fileId: "voice-1",
      durationSec: 60,
      mimeType: "audio/ogg",
      fileSizeBytes: AUDIO_BYTES.byteLength,
      ...overrides,
    },
    callback: null,
  };
}

function textEvent(author: AuthorProfile, text: string): IncomingEvent {
  return { author, chatId: CHAT_ID, text, voice: null, callback: null };
}

async function audioRows(app: TestApp, authorId: string): Promise<AudioRow[]> {
  const result = await app.database.pool.query<AudioRow>(
    "select * from audio_files where author_id = $1",
    [authorId],
  );
  return result.rows;
}

describe("вход голоса и текста (T-006)", () => {
  let app: TestApp;
  let directory: string;
  let current: Date;
  let logger: ReturnType<typeof createCapturingLogger>;
  let storage: ReturnType<typeof createFileAudioStorage>;
  let messaging: FakeMessagingPort;
  let router: Router;

  /** Фейковые часы: от них считаются `created_at`, `expires_at` и TTL. */
  const clock = (): Date => current;

  function buildRouter(
    port: FakeMessagingPort,
    audioStorage = storage,
    audioFiles = app.repositories.audioFiles,
  ): Router {
    // Приём аудио и текст обслуживает сценарий диктовки (T-009): ASR/LLM
    // вызываются, но активной главы в этих тестах нет, поэтому результат
    // уходит в pending, а не в главу.
    const dictation = createTestDictation({
      app,
      messaging: port,
      logger,
      storage: audioStorage,
      audioFiles,
      now: clock,
    });
    return createRouter({
      authors: app.authors,
      books: app.books,
      chapters: app.chapters,
      dictation: dictation.service,
      edits: createFakeEditService(),
      exporter: createFakeExportService(),
      messaging: port,
      logger,
    });
  }

  beforeEach(async () => {
    current = new Date("2026-12-11T10:00:00.000Z");
    app = await createTestApp();
    directory = await mkdtemp(join(tmpdir(), "sofia-audio-"));
    logger = createCapturingLogger();
    storage = createFileAudioStorage(directory);
    messaging = createFakeMessagingPort({
      download: async () => ({ data: AUDIO_BYTES, mimeType: "audio/ogg" }),
    });
    router = buildRouter(messaging);
  });

  afterEach(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("600 с скачивается, сохраняется с правами 0600 и регистрируется с TTL 24 ч", async () => {
    const author = await createAuthor(app, 920_101);

    await router.handle(
      voiceEvent(profileOf(author), { durationSec: MAX_VOICE_DURATION_SEC }),
    );

    expect(messaging.downloaded).toEqual(["voice-1"]);
    const rows = await audioRows(app, author.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("запись audio_files не создана");
    }
    expect(row.telegram_file_id).toBe("voice-1");
    expect(row.mime_type).toBe("audio/ogg");
    expect(Number(row.duration_sec)).toBe(MAX_VOICE_DURATION_SEC);
    expect(Number(row.size_bytes)).toBe(AUDIO_BYTES.byteLength);
    expect(row.deleted_at).toBeNull();

    // TTL отсчитывается от получения файла (фейковые часы), а не от now() базы.
    const createdAt = toTime(row.created_at);
    const expiresAt = toTime(row.expires_at);
    expect(createdAt.toISOString()).toBe(current.toISOString());
    expect(expiresAt.toISOString()).toBe(audioExpiresAt(current, 24).toISOString());
    expect(expiresAt.getTime() - createdAt.getTime()).toBe(24 * 60 * 60 * 1000);

    // Файл лежит в AUDIO_DIR, доступен только владельцу и не пуст.
    expect(row.path.startsWith(directory)).toBe(true);
    const file = await stat(row.path);
    expect(file.isFile()).toBe(true);
    expect(file.mode & 0o777).toBe(AUDIO_FILE_MODE);
    expect(await readFile(row.path)).toEqual(Buffer.from(AUDIO_BYTES));

    // Активной главы нет: аудио сохранено и доступно до TTL, а расшифровка
    // отложена до выбора книги и главы (T-019), поэтому не теряется.
    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(pendingSavedText(2, 60));
    expect(reply).toContain(PENDING_NO_BOOKS);
    // Аудио автору не отправляется.
    expect(messaging.documents).toEqual([]);
  });

  it("601 с отклоняется до скачивания: файла и записи нет", async () => {
    const author = await createAuthor(app, 920_102);

    await router.handle(
      voiceEvent(profileOf(author), { durationSec: MAX_VOICE_DURATION_SEC + 1 }),
    );

    expect(messaging.downloaded).toEqual([]);
    expect(await audioRows(app, author.id)).toHaveLength(0);
    expect(await readdir(directory)).toEqual([]);
    expect(messaging.lastMessage()?.text).toBe(voiceTooLongText(601));
    expect(messaging.lastMessage()?.text).toContain("лимит — 10 минут");
  });

  it("без file_id, больше 20 МБ и ошибка скачивания не создают запись", async () => {
    const author = await createAuthor(app, 920_103);
    const profile = profileOf(author);

    await router.handle(voiceEvent(profile, { fileId: "   " }));
    expect(messaging.lastMessage()?.text).toBe(VOICE_MISSING_FILE);

    await router.handle(
      voiceEvent(profile, { fileSizeBytes: BOT_API_MAX_DOWNLOAD_BYTES + 1 }),
    );
    expect(messaging.lastMessage()?.text).toBe(VOICE_TOO_LARGE);

    const failing = createFakeMessagingPort({
      download: async () => {
        throw new Error("сеть недоступна");
      },
    });
    await buildRouter(failing).handle(voiceEvent(profile, { fileId: "voice-fail" }));
    expect(failing.lastMessage()?.text).toBe(VOICE_DOWNLOAD_FAILED);

    // Пустой (недокачанный) ответ Telegram тоже не регистрируется.
    const empty = createFakeMessagingPort({
      download: async () => ({ data: new Uint8Array(), mimeType: null }),
    });
    await buildRouter(empty).handle(voiceEvent(profile, { fileId: "voice-empty" }));
    expect(empty.lastMessage()?.text).toBe(VOICE_DOWNLOAD_FAILED);

    expect(messaging.downloaded).toEqual([]);
    expect(failing.downloaded).toEqual(["voice-fail"]);
    expect(empty.downloaded).toEqual(["voice-empty"]);
    expect(await audioRows(app, author.id)).toHaveLength(0);
    expect(await readdir(directory)).toEqual([]);
  });

  it("ошибка регистрации удаляет уже сохранённый файл", async () => {
    const author = await createAuthor(app, 920_108);
    const failingRepository: AudioFileRepository = {
      create: async () => {
        throw new Error("база недоступна");
      },
      findById: async () => null,
    };
    const failingRouter = buildRouter(messaging, storage, failingRepository);

    await failingRouter.handle(voiceEvent(profileOf(author), { fileId: "voice-db-fail" }));

    expect(messaging.lastMessage()?.text).toBe(VOICE_NOT_STORED);
    // Файл не остался без записи в audio_files.
    expect(await readdir(directory)).toEqual([]);
    expect(await audioRows(app, author.id)).toHaveLength(0);
  });

  it("приводит права существующего AUDIO_DIR к 0700", async () => {
    await chmod(directory, 0o755);
    await storage.save({ data: AUDIO_BYTES, extension: "ogg" });

    expect((await stat(directory)).mode & 0o777).toBe(AUDIO_DIR_MODE);
  });

  it("при сбое chmod удаляет уже созданный файл, а не оставляет его без записи", async () => {
    // Каталог приводится к 0700 успешно; сбой случается только на файле.
    const fsOps: AudioStorageFs = {
      mkdir,
      writeFile,
      unlink,
      chmod: async (path, mode) => {
        if (String(path).endsWith(".ogg")) {
          throw new Error("chmod failed");
        }
        await chmod(path, mode);
      },
    };
    const failingStorage = createFileAudioStorage(directory, fsOps);

    await expect(
      failingStorage.save({ data: AUDIO_BYTES, extension: "ogg" }),
    ).rejects.toThrow("chmod failed");
    expect(await readdir(directory)).toEqual([]);
  });

  it("истёкшее аудио недоступно для ASR, даже пока файл лежит на диске", async () => {
    const author = await createAuthor(app, 920_104);
    const stranger = await createAuthor(app, 920_105, "stranger");

    await router.handle(voiceEvent(profileOf(author), { durationSec: 120 }));
    const rows = await audioRows(app, author.id);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("запись audio_files не создана");
    }
    const audio = createAudioService({
      audioFiles: app.repositories.audioFiles,
      now: clock,
    });

    const available = await audio.getForTranscription(author.id, row.id);
    expect(available.kind).toBe("available");

    // За миллисекунду до TTL аудио ещё доступно, ровно в expires_at — уже нет.
    current = new Date(toTime(row.expires_at).getTime() - 1);
    expect((await audio.getForTranscription(author.id, row.id)).kind).toBe("available");

    current = toTime(row.expires_at);
    expect(await audio.getForTranscription(author.id, row.id)).toEqual({
      kind: "unavailable",
      reason: "expired",
    });
    // Физическое удаление делает retention (T-018): файл ещё существует.
    expect((await stat(row.path)).isFile()).toBe(true);

    // Помеченное удалённым аудио тоже недоступно (retention уже прошёл).
    await app.database.pool.query(
      "update audio_files set deleted_at = $2 where id = $1",
      [row.id, current],
    );
    expect(await audio.getForTranscription(author.id, row.id)).toEqual({
      kind: "unavailable",
      reason: "deleted",
    });

    // Чужое аудио неотличимо от несуществующего.
    expect(await audio.getForTranscription(stranger.id, row.id)).toEqual({
      kind: "unavailable",
      reason: "missing",
    });
  });

  it("текст без активной главы откладывается до выбора книги и главы", async () => {
    const profile: AuthorProfile = {
      telegramId: 920_106,
      username: "text-author",
      firstName: "Анна",
    };

    await router.handle(textEvent(profile, "  Это черновик главы.  "));

    const reply = messaging.lastMessage()?.text ?? "";
    expect(reply).toContain(pendingSavedText(3, 60));
    expect(reply).toContain(PENDING_NO_BOOKS);

    const author = await app.authors.findByTelegramId(profile.telegramId);
    expect(author).not.toBeNull();
    if (author === null) {
      throw new Error("автор не создан");
    }
    // Активной книги/главы нет, и приём текста этого не требует.
    expect((await app.books.listBooks(author.id)).books).toEqual([]);
    expect(await audioRows(app, author.id)).toHaveLength(0);

    // Пустой текст — понятный отказ, а не падение.
    await router.handle(textEvent(profile, "   "));
    expect(messaging.lastMessage()?.text).toBe(TEXT_EMPTY);
  });

  it("логи содержат только длительность, размер, статус и путь", async () => {
    const author = await createAuthor(app, 920_107);

    await router.handle(voiceEvent(profileOf(author), { durationSec: 90 }));
    await router.handle(textEvent(profileOf(author), TEXT_MARKER));

    const dump = JSON.stringify(logger.entries);
    // Ни содержимого аудио, ни текста автора в логах нет.
    expect(dump).not.toContain(AUDIO_MARKER);
    expect(dump).not.toContain(TEXT_MARKER);
    // А метаданные для диагностики есть.
    expect(dump).toContain('"durationSec":90');
    expect(dump).toContain('"status":"saved"');
    expect(dump).toContain('"path"');
    expect(dump).toContain('"status":"text-accepted"');
    // Путь и байты не уходят автору: только текстовые подтверждения.
    const replies = messaging.sent.map((entry) => entry.text).join("\n");
    expect(replies).not.toContain(AUDIO_MARKER);
    expect(replies).not.toContain(TEXT_MARKER);
    expect(messaging.documents).toEqual([]);
  });

  /**
   * Загрузка аудио из TMA (T-010): то же хранилище и та же таблица, что у
   * голосового бота, но `telegram_file_id = null`, а `download_ms` берётся из
   * времени приёма загрузки. Проверки идут до записи файла: отклонённая
   * загрузка не оставляет ни файла, ни строки в `audio_files`.
   */
  describe("приём загрузки из TMA (T-010)", () => {
    const UPLOAD_MARKER = "SECRET-TMA-AUDIO-CONTENT";
    const uploadBytes = new TextEncoder().encode(UPLOAD_MARKER);

    function buildIntake() {
      return createTestDictation({
        app,
        messaging,
        logger,
        storage,
        audioFiles: app.repositories.audioFiles,
        now: clock,
      }).intake;
    }

    it("600 с сохраняется с правами 0600, telegram_file_id = null и TTL 24 ч", async () => {
      const author = await createAuthor(app, 920_201);

      const saved = await buildIntake().handleAudioUpload(author, {
        data: uploadBytes,
        mimeType: "audio/webm",
        durationSec: MAX_VOICE_DURATION_SEC,
        uploadMs: 1_234,
      });

      expect(saved.kind).toBe("audio-saved");
      if (saved.kind !== "audio-saved") {
        throw new Error("загрузка не принята");
      }
      // download_ms диктовки — время приёма загрузки, а не скачивания из Bot API.
      expect(saved.downloadMs).toBe(1_234);
      expect(saved.ttlHours).toBe(24);
      expect(saved.audioFile.telegramFileId).toBeNull();
      expect(saved.audioFile.mimeType).toBe("audio/webm");
      expect(saved.audioFile.durationSec).toBe(MAX_VOICE_DURATION_SEC);
      expect(saved.audioFile.sizeBytes).toBe(uploadBytes.byteLength);
      expect(saved.audioFile.expiresAt.toISOString()).toBe(
        audioExpiresAt(current, 24).toISOString(),
      );

      // Файл — тот же аудиослой: имя UUID, расширение по MIME, права 0600.
      expect(saved.audioFile.path.endsWith(".webm")).toBe(true);
      const file = await stat(saved.audioFile.path);
      expect(file.mode & 0o777).toBe(AUDIO_FILE_MODE);
      expect(await readFile(saved.audioFile.path)).toEqual(Buffer.from(uploadBytes));

      const rows = await audioRows(app, author.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.telegram_file_id).toBeNull();
      expect(toTime(rows[0]?.expires_at ?? current)).toEqual(saved.audioFile.expiresAt);
      expect(await readdir(directory)).toHaveLength(1);
    });

    it("1 с и MIME с параметрами codecs принимаются, расширение — по MIME", async () => {
      const intake = buildIntake();
      const cases = [
        { mimeType: "audio/webm;codecs=opus", extension: ".webm" },
        { mimeType: "audio/mp4", extension: ".m4a" },
        { mimeType: "AUDIO/OGG", extension: ".ogg" },
      ];

      for (const [index, entry] of cases.entries()) {
        const author = await createAuthor(app, 920_210 + index);
        const saved = await intake.handleAudioUpload(author, {
          data: uploadBytes,
          mimeType: entry.mimeType,
          durationSec: 1,
          uploadMs: 0,
        });
        expect(saved.kind, entry.mimeType).toBe("audio-saved");
        if (saved.kind !== "audio-saved") {
          continue;
        }
        expect(saved.audioFile.mimeType).toBe(
          entry.mimeType.split(";")[0]?.toLowerCase(),
        );
        expect(saved.audioFile.path.endsWith(entry.extension)).toBe(true);
      }
    });

    it("0 и 601 с, чужой MIME, пустое тело и больше 20 МБ отклоняются без файла и записи", async () => {
      const intake = buildIntake();
      const author = await createAuthor(app, 920_202);

      await expect(
        intake.handleAudioUpload(author, {
          data: uploadBytes,
          mimeType: "audio/webm",
          durationSec: MAX_VOICE_DURATION_SEC + 1,
          uploadMs: 10,
        }),
      ).resolves.toEqual({ kind: "audio-too-long", durationSec: 601 });

      await expect(
        intake.handleAudioUpload(author, {
          data: uploadBytes,
          mimeType: "audio/webm",
          durationSec: 0,
          uploadMs: 10,
        }),
      ).resolves.toEqual({ kind: "audio-too-long", durationSec: 0 });

      // audio/mpeg и video/webm MediaRecorder не присылает — это не диктовка.
      for (const mimeType of ["audio/mpeg", "video/webm", ""]) {
        await expect(
          intake.handleAudioUpload(author, {
            data: uploadBytes,
            mimeType,
            durationSec: 60,
            uploadMs: 10,
          }),
          mimeType,
        ).resolves.toEqual({ kind: "audio-unsupported-mime" });
      }

      await expect(
        intake.handleAudioUpload(author, {
          data: new Uint8Array(),
          mimeType: "audio/ogg",
          durationSec: 60,
          uploadMs: 10,
        }),
      ).resolves.toEqual({ kind: "audio-empty" });

      // Ровно 20 МБ — ещё лимит, на байт больше — отказ до записи файла.
      const atLimit = await intake.handleAudioUpload(author, {
        data: new Uint8Array(BOT_API_MAX_DOWNLOAD_BYTES),
        mimeType: "audio/ogg",
        durationSec: 60,
        uploadMs: 10,
      });
      expect(atLimit.kind).toBe("audio-saved");
      await expect(
        intake.handleAudioUpload(author, {
          data: new Uint8Array(BOT_API_MAX_DOWNLOAD_BYTES + 1),
          mimeType: "audio/ogg",
          durationSec: 60,
          uploadMs: 10,
        }),
      ).resolves.toEqual({
        kind: "audio-too-large",
        sizeBytes: BOT_API_MAX_DOWNLOAD_BYTES + 1,
      });

      // Отклонённые загрузки не оставили ни строк, ни файлов; принятая на
      // границе — ровно одна запись и один файл.
      const rows = await audioRows(app, author.id);
      expect(rows).toHaveLength(1);
      expect(await readdir(directory)).toHaveLength(1);
    });

    it("логи TMA-загрузки: длительность, размер, MIME и время, без аудио и пути", async () => {
      const author = await createAuthor(app, 920_203);
      const intake = buildIntake();

      await intake.handleAudioUpload(author, {
        data: uploadBytes,
        mimeType: "audio/ogg",
        durationSec: 90,
        uploadMs: 77,
      });

      const dump = JSON.stringify(logger.entries);
      expect(dump).not.toContain(UPLOAD_MARKER);
      // Путь к сохранённому файлу HTTP-путь не логирует (у бота он остаётся).
      expect(dump).not.toContain(directory);
      expect(dump).toContain('"durationSec":90');
      expect(dump).toContain(`"sizeBytes":${uploadBytes.byteLength}`);
      expect(dump).toContain('"mimeType":"audio/ogg"');
      expect(dump).toContain('"uploadMs":77');
      expect(dump).toContain('"status":"saved"');
    });
  });
});
