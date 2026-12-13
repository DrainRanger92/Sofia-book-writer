/**
 * T-019, часть 2: безопасность HTTP API (specs/003-tma).
 *
 * Адресные негативные и пограничные проверки, дополняющие матрицу изоляции:
 * поддельный/просроченный `initData` — 401, чужой `Origin` — 403, запросы без
 * `Origin` на POST/PATCH/DELETE — 403, GET без `Origin` не открывает чужие
 * данные, лимиты JSON/аудио/длительности/MIME не оставляют файлов и записей,
 * а логи успешных и ошибочных запросов не содержат данных автора.
 *
 * Сеть наружу, токены, `.env` и живой Telegram не используются: `pg-mem`,
 * фейковые ASR/LLM/`MessagingPort` и loopback-сервер.
 */
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_VOICE_DURATION_SEC } from "../src/domain/audio.js";
import {
  ALICE,
  ALICE_TEXT,
  AUDIO_BYTES,
  BOB,
  DICTATION_ASR_TEXT,
  FORBIDDEN_ORIGIN_BODY,
  NOT_FOUND_BODY,
  NOW_SEC,
  PAYLOAD_TOO_LARGE_BODY,
  UNAUTHORIZED_BODY,
  api,
  countRows,
  createIsolationDirs,
  expectBody,
  expectNoMarkers,
  initDataFor,
  markersOf,
  removeIsolationDirs,
  seedAuthor,
  snapshot,
  startIsolationHarness,
  type IsolationDirs,
  type IsolationHarness,
  type RequestOptions,
  type SeededAuthor,
} from "./helpers/api-isolation.js";
import { TEST_BOT_TOKEN, buildSignedInitData } from "./helpers/init-data.js";
import { createTestApp, type TestApp } from "./helpers/services.js";
import { testConfig, type TestServer } from "./helpers/http.js";

describe("HTTP API: безопасность (T-019)", () => {
  let app: TestApp;
  let alice: SeededAuthor;
  let bob: SeededAuthor;
  let dirs: IsolationDirs;
  let servers: TestServer[];

  beforeEach(async () => {
    app = await createTestApp();
    dirs = await createIsolationDirs();
    servers = [];
    alice = await seedAuthor(app, ALICE, "alice");
    bob = await seedAuthor(app, BOB, "bob");
  });

  afterEach(async () => {
    for (const server of servers) {
      await server.close();
    }
    await app.close();
    await removeIsolationDirs(dirs);
  });

  async function start(
    options: { audioMaxBytes?: number } = {},
  ): Promise<IsolationHarness> {
    const config =
      options.audioMaxBytes === undefined
        ? undefined
        : testConfig({ TMA_AUDIO_MAX_BYTES: String(options.audioMaxBytes) });
    const harness = await startIsolationHarness({
      app,
      dirs,
      ...(config === undefined ? {} : { config }),
    });
    servers.push(harness.server);
    return harness;
  }

  it("поддельная подпись и просроченный auth_date дают одинаковый 401", async () => {
    const current = await start();
    const authorsBefore = await countRows(app, "authors");
    const initial = await snapshot(app);
    const UNKNOWN = 850_099;
    const forged = initDataFor(UNKNOWN, { hash: "f".repeat(64) });
    const foreignToken = buildSignedInitData({
      authDate: NOW_SEC,
      userId: UNKNOWN,
      botToken: "000000000:other-test-token",
    });
    const expired = initDataFor(ALICE, { authDate: NOW_SEC - 86_401 });
    const future = initDataFor(ALICE, { authDate: NOW_SEC + 61 });
    const noUser = initDataFor(ALICE, { omitUser: true });

    const cases: { path: string; options: RequestOptions }[] = [
      { path: "/api/books", options: { method: "GET" } },
      {
        path: "/api/books",
        options: {
          method: "POST",
          key: randomUUID(),
          json: { title: "Книга" },
        },
      },
      {
        path: `/api/chapters/${alice.activeChapterId}`,
        options: { method: "GET" },
      },
      {
        path: "/api/dictation/audio",
        options: {
          method: "POST",
          key: randomUUID(),
          raw: AUDIO_BYTES,
          contentType: "audio/webm",
          durationSec: 1,
        },
      },
      {
        path: "/api/export",
        options: {
          method: "POST",
          key: randomUUID(),
          json: { scope: "book", targetId: alice.book.id, format: "markdown" },
        },
      },
    ];
    const badInitData = [forged, foreignToken, expired, future, noUser, null, ""];

    for (const testCase of cases) {
      for (const initData of badInitData) {
        const response = await api(current.server, testCase.path, {
          ...testCase.options,
          initData,
          telegramId: ALICE,
        });
        await expectBody(response, 401, UNAUTHORIZED_BODY);
      }
    }

    expect(await countRows(app, "authors")).toBe(authorsBefore);
    expect(await snapshot(app)).toEqual(initial);
  });

  it("чужой Origin даёт 403, а POST/PATCH/DELETE без Origin отклоняются", async () => {
    const current = await start();
    const initial = await snapshot(app);
    const markers = markersOf(bob);

    const foreign = [
      await api(current.server, "/api/books", {
        telegramId: ALICE,
        origin: "https://evil.example.test",
      }),
      await api(current.server, `/api/chapters/${alice.activeChapterId}`, {
        telegramId: ALICE,
        origin: "https://evil.example.test",
      }),
      await api(current.server, "/api/books", {
        method: "POST",
        telegramId: ALICE,
        key: randomUUID(),
        json: { title: "Книга с чужого Origin" },
        origin: "https://evil.example.test",
      }),
      await api(current.server, "/api/books", {
        method: "DELETE",
        telegramId: ALICE,
        origin: "https://evil.example.test",
      }),
    ];
    for (const response of foreign) {
      expectNoMarkers(
        await expectBody(response, 403, FORBIDDEN_ORIGIN_BODY),
        markers,
      );
    }

    const withoutOrigin = [
      await api(current.server, "/api/books", {
        method: "POST",
        telegramId: ALICE,
        key: randomUUID(),
        json: { title: "Книга без Origin" },
        origin: null,
      }),
      await api(current.server, `/api/chapters/${alice.activeChapterId}`, {
        method: "PATCH",
        telegramId: ALICE,
        json: { title: "Без Origin" },
        origin: null,
      }),
      await api(current.server, "/api/books", {
        method: "DELETE",
        telegramId: ALICE,
        origin: null,
      }),
    ];
    for (const response of withoutOrigin) {
      await expectBody(response, 403, FORBIDDEN_ORIGIN_BODY);
    }

    // GET без Origin разрешён, но чужие данные не открывает.
    const own = await api(current.server, "/api/books", {
      telegramId: ALICE,
      origin: null,
    });
    expect(own.status).toBe(200);
    expectNoMarkers(await own.text(), markers);

    const foreignChapter = await api(
      current.server,
      `/api/chapters/${bob.activeChapterId}`,
      { telegramId: ALICE, origin: null },
    );
    expectNoMarkers(
      await expectBody(foreignChapter, 404, NOT_FOUND_BODY),
      markers,
    );

    expect(await snapshot(app)).toEqual(initial);
  });

  it("лимиты: JSON, аудио, длительность и MIME отклоняются без файлов и записей", async () => {
    // Основные проверки идут с уменьшенным до 1 КиБ лимитом: контракт `413`
    // проверяется без лишней пересылки. Сам дефолтный предел аудио `20 МБ`
    // (20 000 000 байт из `src/config.ts`) проверяется ниже отдельным
    // сервером с настоящей конфигурацией: критерий #5 требует именно
    // «аудио > 20 МБ — 413», поэтому ссылки на `test/api-dictation.test.ts`
    // (там другой предел — 20 МиБ аудиослоя) недостаточно.
    const current = await start({ audioMaxBytes: 1_024 });
    const initial = await snapshot(app);
    const audioBefore = await countRows(app, "audio_files");
    const runsBefore = await countRows(app, "dictation_runs");
    const textBefore = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );

    // JSON больше 64 КиБ: 413, книга не создана, ключ освобождён.
    const oversized = await api(current.server, "/api/books", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: { title: "Я".repeat(70 * 1024) },
    });
    await expectBody(oversized, 413, PAYLOAD_TOO_LARGE_BODY);

    // JSON в пределах лимита, но название длиннее 200 символов: 400.
    const invalidTitle = await api(current.server, "/api/books", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      json: { title: "Ж".repeat(300) },
    });
    const invalidBody = (await invalidTitle.json()) as {
      error: { code: string };
    };
    expect(invalidTitle.status).toBe(400);
    expect(invalidBody.error.code).toBe("validation_error");

    // Аудио больше лимита (1 КиБ в этом прогоне): 413, `.part`-файл удалён,
    // записи нет.
    const tooBig = await api(current.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      raw: new Uint8Array(1_025).fill(1),
      contentType: "audio/webm",
      durationSec: 1,
    });
    await expectBody(tooBig, 413, PAYLOAD_TOO_LARGE_BODY);

    // Дефолтный предел 20 МБ на настоящей конфигурации: тело 20 000 001 байт,
    // то есть ровно «> 20 МБ» из критерия #5. Ответ — 413 от HTTP-слоя.
    const wide = await start();
    const defaultLimit = wide.server.config.tmaAudioMaxBytes;
    expect(defaultLimit).toBe(20_000_000);
    const overDefault = await api(wide.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      raw: new Uint8Array(defaultLimit + 1).fill(1),
      contentType: "audio/webm",
      durationSec: 1,
    });
    await expectBody(overDefault, 413, PAYLOAD_TOO_LARGE_BODY);

    // Длительность 601 с и 0 с: 400 до чтения тела.
    for (const duration of [MAX_VOICE_DURATION_SEC + 1, 0]) {
      const response = await api(current.server, "/api/dictation/audio", {
        method: "POST",
        telegramId: ALICE,
        key: randomUUID(),
        raw: AUDIO_BYTES,
        contentType: "audio/webm",
        durationSec: duration,
      });
      const body = (await response.json()) as { error: { code: string } };
      expect(response.status, String(duration)).toBe(400);
      expect(body.error.code).toBe("validation_error");
    }
    const noDuration = await api(current.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      raw: AUDIO_BYTES,
      contentType: "audio/webm",
    });
    expect(noDuration.status).toBe(400);

    // Неподдерживаемый MIME: 400, тело не читается и файл не создаётся.
    const wrongMime = await api(current.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      key: randomUUID(),
      raw: AUDIO_BYTES,
      contentType: "audio/mpeg",
      durationSec: 1,
    });
    const wrongMimeBody = (await wrongMime.json()) as { error: { code: string } };
    expect(wrongMime.status).toBe(400);
    expect(wrongMimeBody.error.code).toBe("validation_error");

    // После всех отказов: ни временных файлов, ни аудио, ни текста, ни ключей.
    expect(await readdir(dirs.uploadDir)).toEqual([]);
    expect(current.dictation.storage.files.size).toBe(0);
    // У второго сервера своё хранилище в памяти: 20 МБ тоже не сохранены.
    expect(wide.dictation.storage.files.size).toBe(0);
    expect(await countRows(app, "audio_files")).toBe(audioBefore);
    expect(await countRows(app, "dictation_runs")).toBe(runsBefore);
    expect(await countRows(app, "api_requests")).toBe(0);
    const textAfter = await app.database.pool.query<{ text: string }>(
      "select text from chapters where id = $1",
      [alice.activeChapterId],
    );
    expect(textAfter.rows[0]?.text).toBe(textBefore.rows[0]?.text);
    expect(await snapshot(app)).toEqual(initial);
  });

  it("логи успешных и ошибочных запросов не содержат данных автора", async () => {
    const current = await start();
    const aliceInitData = initDataFor(ALICE);
    const bobInitData = initDataFor(BOB);
    const keys: string[] = [];
    const key = (): string => {
      const value = randomUUID();
      keys.push(value);
      return value;
    };

    // Успешные запросы: чтение рукописи, диктовка, правка, экспорт.
    const books = await api(current.server, "/api/books", {
      telegramId: ALICE,
      initData: aliceInitData,
    });
    expect(books.status).toBe(200);
    const chapter = await api(
      current.server,
      `/api/chapters/${alice.activeChapterId}`,
      { telegramId: ALICE, initData: aliceInitData },
    );
    expect(chapter.status).toBe(200);
    const dictationText = "СЕКРЕТ-ЛОГ-ДИКТОВКИ";
    const dictation = await api(current.server, "/api/dictation/text", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      json: { text: dictationText },
    });
    expect(dictation.status).toBe(200);
    const audioDictation = await api(current.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      raw: AUDIO_BYTES,
      contentType: "audio/webm",
      durationSec: 1,
    });
    expect(audioDictation.status).toBe(200);
    const instruction = "замени слово";
    const edit = await api(current.server, "/api/edits/text", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      json: { instruction },
    });
    expect(edit.status).toBe(201);
    const editBody = (await edit.json()) as { editId: string };
    const preview = await api(current.server, `/api/edits/${editBody.editId}`, {
      telegramId: ALICE,
      initData: aliceInitData,
    });
    expect(preview.status).toBe(200);
    // Сводка живёт в ответе предпросмотра и в БД, но не в логах: берём её из
    // фактического ответа, а не из константы.
    const previewBody = (await preview.json()) as { summary: string };
    expect(previewBody.summary.length).toBeGreaterThan(0);
    const exported = await api(current.server, "/api/export", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      json: { scope: "book", targetId: alice.book.id, format: "markdown" },
    });
    expect(exported.status).toBe(200);

    // Ошибочные запросы: 403, 401, 404, 413 и 400.
    const foreignOrigin = await api(current.server, "/api/books", {
      initData: aliceInitData,
      origin: "https://evil.example.test",
    });
    expect(foreignOrigin.status).toBe(403);
    const forged = await api(current.server, "/api/books", {
      initData: initDataFor(ALICE, { hash: "e".repeat(64) }),
    });
    expect(forged.status).toBe(401);
    const foreignChapter = await api(
      current.server,
      `/api/chapters/${bob.activeChapterId}`,
      { telegramId: ALICE, initData: aliceInitData },
    );
    expect(foreignChapter.status).toBe(404);
    const tooLarge = await api(current.server, "/api/books", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      json: { title: "Ю".repeat(70 * 1024) },
    });
    expect(tooLarge.status).toBe(413);
    const wrongMime = await api(current.server, "/api/dictation/audio", {
      method: "POST",
      telegramId: ALICE,
      initData: aliceInitData,
      key: key(),
      raw: AUDIO_BYTES,
      contentType: "audio/mpeg",
      durationSec: 1,
    });
    expect(wrongMime.status).toBe(400);

    // Access-лог пишется на `finish`; ждём статусы, а не спим.
    await vi.waitFor(() => {
      const statuses = current.server.logs
        .filter((entry) => entry.message === "http-запрос")
        .map((entry) => entry.fields["status"]);
      for (const status of [200, 201, 400, 401, 403, 404, 413]) {
        expect(statuses, `status ${status}`).toContain(status);
      }
    });

    const serialized = JSON.stringify([...current.server.logs, ...current.logs.entries]);
    // Данные автора берутся из снимка `seedAuthor`, а не из исходных констант:
    // `seedAuthor` применяет правку, поэтому актуальный `alice.text` отличается
    // от `ALICE_TEXT`, а у Боба есть свой applied-текст, сводка и путь аудио.
    // `markersOf` покрывает текст, заголовки, pending, сводку, `audioPath` и id;
    // отдельно проверяются результат фейкового ASR, сводка предпросмотра и
    // инструкция — они тоже не должны попадать в лог.
    const forbidden = [
      aliceInitData,
      bobInitData,
      TEST_BOT_TOKEN,
      DICTATION_ASR_TEXT,
      dictationText,
      previewBody.summary,
      instruction,
      new TextDecoder().decode(AUDIO_BYTES),
      ...keys,
      ...markersOf(alice),
      ...markersOf(bob),
    ];
    // Самопроверка (T-027): список запрещённых маркеров обязан покрывать
    // актуальные данные авторов, а не исходные константы. Если заменить
    // `markersOf(alice)`/`markersOf(bob)` на `ALICE_TEXT` (замечание ревью №2),
    // проверки ниже краснеют: актуальный текст, pending, сводка и `audioPath`
    // после применённой правки отличаются от `ALICE_TEXT`.
    expect(alice.text).not.toBe(ALICE_TEXT);
    expect(() =>
      expectNoMarkers(`лог ${alice.text}`, [ALICE_TEXT]),
    ).not.toThrow();
    for (const marker of [
      alice.text,
      bob.text,
      alice.pendingText,
      bob.pendingText,
      alice.editSummary,
      bob.editSummary,
      alice.audioPath,
      bob.audioPath,
      DICTATION_ASR_TEXT,
      previewBody.summary,
      dictationText,
      aliceInitData,
      bobInitData,
      ...keys,
    ]) {
      expect(forbidden, marker).toContain(marker);
    }
    expect(forbidden).not.toContain(ALICE_TEXT);
    expectNoMarkers(serialized, forbidden);
    expect(serialized).not.toContain("x-telegram-init-data");
    expect(serialized).not.toContain("idempotency-key");
  });
});
