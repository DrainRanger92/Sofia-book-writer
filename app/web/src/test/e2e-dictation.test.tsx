/**
 * e2e TMA (T-020, 007/T-005, 009/T-014): диктовка в мини-приложении.
 *
 * Проверяется сквозной путь голоса и текста через настоящий HTTP API: голос
 * по стопу уходит в `/api/dictation/audio` → черновик → форматирование и ведёт
 * на `/drafts`, глава не меняется до явного подтверждения в «Черновиках»;
 * текст идёт в `/api/dictation/text` в активную главу; повтор с тем же
 * `Idempotency-Key` не добавляет текст и не создаёт второй прогон, а
 * отложенный текст TMA без активной главы применяется один раз после выбора
 * главы.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { PendingApplyResponse, PendingDictationState } from "@contracts";
import { DICTATION_QUOTA_NOTICE } from "../../../src/api/contracts.js";
import { PlanningError } from "../../../src/domain/errors.js";
import { PATHS } from "../paths";
import {
  chapterText,
  createBookViaApi,
  dictateTextViaApi,
  dictationTextDetail,
  expectCleanLogs,
  listDictationTexts,
  occurrences,
  seedBookWithChapter,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  openTma,
  useTmaFixture,
} from "./e2e-harness";

const PENDING_RAW = "сырой отложенный текст";
const PENDING_TEXT = "Отложенный текст из TMA.";

const fixture = useTmaFixture();

async function countRuns(authorId: string): Promise<number> {
  const result = await fixture().app.database.pool.query<{ n: number }>(
    "select count(*)::int as n from dictation_runs where author_id = $1",
    [authorId],
  );
  return result.rows[0]?.n ?? 0;
}

/** Подменяет форматирование LLM у выбранных сырых текстов на `quota-exhausted`. */
function failFormattingWithQuota(
  f: ReturnType<typeof fixture>,
  rawTexts: readonly string[],
): void {
  const quota = new Set(rawTexts);
  const original = f.llm.formatTranscript.bind(f.llm);
  f.llm.formatTranscript = async (rawText) => {
    if (quota.has(rawText)) {
      throw new PlanningError("quota-exhausted");
    }
    return original(rawText);
  };
}

describe("e2e TMA: диктовка голосом и текстом", () => {
  it("текст TMA без активной главы сохраняется в pending и применяется в TMA один раз", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга первая",
      "Глава первая",
    );
    // Вторая книга без глав становится активной: активной главы у автора нет,
    // поэтому текстовая диктовка TMA уходит в `pending_dictations`.
    const emptyBook = await createBookViaApi(f.aliceClient, "Книга без глав");
    expect(emptyBook.isActive).toBe(true);

    f.script.formats.set(PENDING_RAW, PENDING_TEXT);
    const saved = await dictateTextViaApi(f.aliceClient, PENDING_RAW);
    expect(saved).toMatchObject({ status: "pending", chapter: null });
    expect(saved.pending?.words).toBe(
      PENDING_TEXT.trim().split(/\s+/u).length,
    );

    // Экран «Диктовка» берёт активную главу из сессии, а не активирует её из
    // URL: возвращаем первую книгу и главу активными, чтобы выбрать главу для
    // отложенного текста.
    await f.aliceClient.post(`/api/books/${bookId}/activate`);
    await f.aliceClient.post(`/api/chapters/${chapterId}/activate`);
    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.dictation],
    });
    expect(
      await screen.findByRole("heading", { name: "Есть отложенный текст" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Глава" })).toHaveValue(
      chapterId,
    );

    await user.click(screen.getByRole("button", { name: "Применить текст" }));
    expect(
      await screen.findByText("Текст добавлен в главу «Глава первая»."),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      PENDING_TEXT,
    );

    // Применение однократное: pending закрыт, повторный вызов ничего не меняет.
    const pendingState = await f.aliceClient.get<PendingDictationState>(
      "/api/dictation/pending",
    );
    expect(pendingState.kind).toBe("none");
    const again = await f.aliceClient.post<PendingApplyResponse>(
      "/api/dictation/pending/apply",
      { chapterId },
    );
    expect(again.kind).toBe("none");
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      PENDING_TEXT,
    );

    expect(view.router.state.location.pathname).toBe(PATHS.dictation);
    expect(screen.getByRole("heading", { level: 1, name: "Диктовка" })).toBeInTheDocument();

    // Голос в этом сценарии не отправлялся: ASR и загрузок нет.
    expect(f.asr.calls).toHaveLength(0);
    expect(f.uploader.requests).toHaveLength(0);
    expectCleanLogs(
      f,
      [
        "Книга первая",
        "Глава первая",
        "Книга без глав",
        PENDING_RAW,
        PENDING_TEXT,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("текст из TMA и повтор с тем же Idempotency-Key не дублируют текст и прогоны", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга вторая",
      "Глава вторая",
    );
    const author = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (author === null) {
      throw new Error("e2e: автор не создан");
    }

    openTma({ fixture: f, initialEntries: [PATHS.dictation] });
    await screen.findByRole("heading", { name: "Диктовка" });
    await screen.findByText(/Глава: Глава вторая/u);

    // Текстовая диктовка руками автора через экран TMA.
    const uiRaw = "Текст из TMA";
    const uiText = "Текст из TMA.";
    f.script.formats.set(uiRaw, uiText);
    await user.click(screen.getByRole("tab", { name: "Текст" }));
    await user.type(screen.getByLabelText("Текст диктовки"), uiRaw);
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await waitFor(() => {
      expect(screen.getByText(uiText)).toBeInTheDocument();
    });
    await waitFor(async () => {
      expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
        uiText,
      );
    });

    // Повтор запроса с тем же ключом возвращает сохранённый ответ и не
    // добавляет текст второй раз.
    const repeated = "Повтор по ключу";
    const key = "3f0f3e2c-6f0b-4f0a-9d3e-2b6a9f0d1111";
    const first = await dictateTextViaApi(f.aliceClient, repeated, key);
    const runsAfterFirst = await countRuns(author.id);
    const second = await dictateTextViaApi(f.aliceClient, repeated, key);

    expect(first.status).toBe("ok");
    expect(second).toEqual(first);
    expect(second.chapter?.text).toBe(first.chapter?.text);
    expect(await countRuns(author.id)).toBe(runsAfterFirst);

    const text = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(occurrences(text, repeated)).toBe(1);
    expect(occurrences(text, uiText)).toBe(1);
    expect(text).toBe(`${uiText}\n\n${repeated}`);
    // Аудио в этом сценарии не отправлялось и черновиков нет.
    expect(f.uploader.requests).toHaveLength(0);
    expect((await listDictationTexts(f.aliceClient)).items).toEqual([]);
    expect(
      await f.app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).toBeNull();
    expectCleanLogs(
      f,
      [
        "Книга вторая",
        "Глава вторая",
        uiRaw,
        uiText,
        repeated,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("голос TMA сохраняет черновик и не пишет в главу до подтверждения; текст при квоте не дублируется", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга квоты",
      "Глава квоты",
    );
    const author = await f.app.repositories.authors.findByTelegramId(
      ALICE_TELEGRAM_ID,
    );
    if (author === null) {
      throw new Error("e2e: автор не создан");
    }
    const rawVoice = "сырая расшифровка голоса";
    const rawText = "сырой текст диктовки";
    f.script.transcripts.push(rawVoice);
    failFormattingWithQuota(f, [rawVoice, rawText]);

    openTma({ fixture: f, initialEntries: [PATHS.dictation] });
    await screen.findByRole("heading", { level: 1, name: "Диктовка" });
    await screen.findByText(/Глава: Глава квоты/u);
    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(
      await screen.findByRole("button", { name: "Остановить и сохранить" }),
    );

    // Стоп записи сразу ведёт в «Черновики»: распознанный текст сохранён как
    // черновик, промежуточной расшифровки и четырёх действий на «Диктовке» нет.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(rawVoice)).toBeInTheDocument();
    expect(screen.queryByText("Текст в главе «Глава квоты»")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Распознанный текст" }),
    ).toBeNull();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe("");
    expect(
      await f.app.repositories.pendingDictations.findLatestUnconsumed(author.id),
    ).toBeNull();

    const afterVoiceList = await listDictationTexts(f.aliceClient);
    expect(afterVoiceList.items).toHaveLength(1);
    const voiceItem = afterVoiceList.items[0];
    expect(voiceItem?.state).toBe("draft");
    expect(voiceItem?.target?.chapterId).toBe(chapterId);
    await waitFor(async () => {
      const detail = await dictationTextDetail(
        f.aliceClient,
        voiceItem?.id ?? "",
      );
      expect(detail.text.formatStatus).toBe("failed");
    });
    const runRows = await f.app.database.pool.query<{ status: string }>(
      "select status from dictation_runs where author_id = $1",
      [author.id],
    );
    expect(runRows.rows.map((row) => row.status)).toEqual(["recognized"]);

    // Ошибка форматирования видна в шторке черновика: её можно повторить.
    const card = (await screen.findByText(rawVoice)).closest(
      "article",
    ) as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "Открыть" }));
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    expect(
      await within(sheet).findByRole("button", {
        name: "Повторить форматирование",
      }),
    ).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Закрыть" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // Только явное подтверждение в «Черновиках» переносит сырой текст.
    await user.click(within(card).getByRole("button", { name: "Записать" }));
    expect(
      await screen.findByText("Текст записан в главу «Глава квоты»."),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      rawVoice,
    );

    // Текст при квоте — 200 с `formatted:false`; повтор с тем же ключом
    // возвращает сохранённый ответ и не добавляет текст второй раз.
    const key = "4b1f0d3c-5d7e-4f6a-8b9c-0d1e2f3a4b5c";
    const first = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(first).toMatchObject({
      status: "ok",
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
    });
    expect(first.chapter?.text).toBe(`${rawVoice}\n\n${rawText}`);
    const runsAfterFirst = await countRuns(author.id);
    const second = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(second).toEqual(first);
    expect(await countRuns(author.id)).toBe(runsAfterFirst);
    const finalText = (await chapterText(f.aliceClient, chapterId)).chapter
      .text;
    expect(finalText).toBe(`${rawVoice}\n\n${rawText}`);
    expect(occurrences(finalText, rawText)).toBe(1);
    expectCleanLogs(
      f,
      [
        "Книга квоты",
        "Глава квоты",
        rawVoice,
        rawText,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("квота LLM без активной главы: pending с TTL и предупреждением применяется в TMA", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга ожидания",
      "Глава ожидания",
    );
    // Активной становится пустая книга: активной главы нет, текст уходит в pending.
    await createBookViaApi(f.aliceClient, "Книга без глав");
    const rawText = "сырой отложенный текст";
    failFormattingWithQuota(f, [rawText]);
    const key = "5c2e1a4d-6e8f-4a7b-9c0d-1e2f3a4b5c6d";

    const first = await dictateTextViaApi(f.aliceClient, rawText, key);
    expect(first).toMatchObject({
      status: "pending",
      formatted: false,
      notice: DICTATION_QUOTA_NOTICE,
      chapter: null,
    });
    expect(first.pending?.words).toBe(3);
    expect(first.pending?.expiresAt).toBeTruthy();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe("");
    expect(await dictateTextViaApi(f.aliceClient, rawText, key)).toEqual(first);

    // Экран «Диктовка» показывает главы активной книги, поэтому возвращаем
    // первую книгу и её главу активными перед открытием.
    await f.aliceClient.post(`/api/books/${bookId}/activate`);
    await f.aliceClient.post(`/api/chapters/${chapterId}/activate`);
    openTma({ fixture: f, initialEntries: [PATHS.dictation] });
    expect(
      await screen.findByText("Есть отложенный текст"),
    ).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Глава" })).toHaveValue(
      chapterId,
    );
    await user.click(screen.getByRole("button", { name: "Применить текст" }));
    expect(
      await screen.findByText("Текст добавлен в главу «Глава ожидания»."),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      rawText,
    );
    expectCleanLogs(
      f,
      [
        "Книга ожидания",
        "Глава ожидания",
        "Книга без глав",
        rawText,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
