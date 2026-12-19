/**
 * E2E TMA (007/T-008): голосовая диктовка без записи в главу, фоновая
 * форматировка с управляемой задержкой LLM и подтверждение formatted/raw через
 * экран «Черновики».
 *
 * Сценарий идёт через настоящий HTTP API на `pg-mem` (загрузка аудио, ASR,
 * фоновая очередь форматирования, `dictation_texts`, подтверждение через CAS) и
 * настоящие экраны `web/src/routes.tsx` в `MemoryRouter`. Внешние ASR/LLM/
 * Telegram/медиа — фейки; сети, токенов и `.env` нет.
 */
import { randomUUID } from "node:crypto";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { ChapterStructure, ChapterTextResponse } from "@contracts";
import { PATHS } from "../paths";
import { queryKeys } from "../api/query";
import { deferred } from "./fakes";
import {
  chapterText,
  chapterTextBlock,
  confirmDictationTextViaApi,
  dictationTextDetail,
  expectCleanLogs,
  formatDictationTextViaApi,
  listDictationTexts,
  occurrences,
  seedBookWithChapter,
  uploadAudioViaApi,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  openTma,
  useTmaFixture,
} from "./e2e-harness";

const CHAPTER_TITLE = "Глава голоса";
const INITIAL_TEXT = "Начальный текст.";
const VOICE_RAW = "сырая голосовая диктовка";
const VOICE_RAW_SECOND = "вторая голосовая диктовка";
const FORMATTED_ONE = "Отформатированная первая диктовка.";
const FORMATTED_RAW = "сырой текст для форматирования";
const FORMATTED_TEXT = "Отформатированный текст для главы.";
const RAW_ONLY = "Второй исходный текст.";

const fixture = useTmaFixture();

function wordsOf(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/u).length;
}

async function authorIdOf(
  f: ReturnType<typeof fixture>,
): Promise<string> {
  const author = await f.app.repositories.authors.findByTelegramId(
    ALICE_TELEGRAM_ID,
  );
  if (author === null) {
    throw new Error("e2e: автор не создан");
  }
  return author.id;
}

async function waitFormatReady(
  f: ReturnType<typeof fixture>,
  textId: string,
): Promise<void> {
  await waitFor(async () => {
    const detail = await dictationTextDetail(f.aliceClient, textId);
    expect(detail.text.formatStatus).toBe("ready");
  });
}

describe("e2e TMA: черновики голосовой диктовки", () => {
  it("голос TMA: стоп записи ведёт в черновики и не меняет главу; форматирование с задержкой LLM не блокирует ответ и следующую диктовку", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга голоса",
      CHAPTER_TITLE,
    );
    const authorId = await authorIdOf(f);
    await f.app.chapters.appendToChapter(authorId, chapterId, INITIAL_TEXT);
    const chapterBefore = await chapterText(f.aliceClient, chapterId);
    expect(chapterBefore.chapter.text).toBe(INITIAL_TEXT);
    expect(chapterBefore.chapter.wordCount).toBe(wordsOf(INITIAL_TEXT));

    // Управляемая задержка LLM: первая задача повиснет на `formatGate`, пока
    // тест не убедится, что HTTP-ответ и следующая диктовка уже доступны.
    const formatStarted = deferred<void>();
    const formatGate = deferred<void>();
    const originalFormat = f.llm.formatTranscript.bind(f.llm);
    f.llm.formatTranscript = async (rawText) => {
      if (rawText === VOICE_RAW) {
        formatStarted.resolve(undefined);
        await formatGate.promise;
      }
      return originalFormat(rawText);
    };
    f.script.formats.set(VOICE_RAW, FORMATTED_ONE);

    try {
      const view = openTma({ fixture: f, initialEntries: [PATHS.dictation] });
      expect(
        await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
      ).toBeInTheDocument();
      expect(
        await screen.findByText(new RegExp(`Глава: ${CHAPTER_TITLE}`, "u")),
      ).toBeInTheDocument();

      // Стоп записи сразу сохраняет черновик и ставит форматирование: глава и
      // её объём не меняются до явного подтверждения в «Черновиках».
      f.script.transcripts.push(VOICE_RAW);
      await user.click(
        await screen.findByRole("button", { name: "Начать запись" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Остановить и сохранить" }),
      );
      expect(
        await screen.findByRole("heading", { level: 1, name: "Черновики" }),
      ).toBeInTheDocument();
      expect(await screen.findByText(VOICE_RAW)).toBeInTheDocument();
      expect(
        await screen.findByText(/В очереди на форматирование|Форматируется…/u),
      ).toBeInTheDocument();

      const afterFirstVoice = await chapterText(f.aliceClient, chapterId);
      expect(afterFirstVoice.chapter.text).toBe(INITIAL_TEXT);
      expect(afterFirstVoice.chapter.wordCount).toBe(
        chapterBefore.chapter.wordCount,
      );
      const structureAfterFirst = await f.aliceClient.get<ChapterStructure>(
        `/api/books/${bookId}/chapters`,
      );
      expect(
        structureAfterFirst.chapters.find((entry) => entry.id === chapterId)
          ?.wordCount,
      ).toBe(chapterBefore.chapter.wordCount);
      expect(structureAfterFirst.totalWords).toBe(
        chapterBefore.chapter.wordCount,
      );

      // Тот же ASR-текст виден в списке черновиков и в деталях.
      const listAfterFirst = await listDictationTexts(f.aliceClient);
      expect(listAfterFirst.items).toHaveLength(1);
      const firstItem = listAfterFirst.items[0];
      expect(firstItem?.preview).toBe(VOICE_RAW);
      expect(firstItem?.state).toBe("draft");
      expect(firstItem?.target?.chapterId).toBe(chapterId);
      const firstDetail = await dictationTextDetail(
        f.aliceClient,
        firstItem?.id ?? "",
      );
      expect(firstDetail.text.rawText).toBe(VOICE_RAW);
      expect(firstDetail.text.formattedText).toBeNull();

      // LLM ещё не ответил: фоновая очередь ждёт `formatGate`, а следующая
      // диктовка уже доступна и не блокируется ожиданием.
      await formatStarted.promise;
      expect(firstDetail.text.id).toBeTruthy();
      expect(f.llm.formatted).not.toContain(VOICE_RAW);

      await view.router.navigate(PATHS.dictation);
      expect(
        await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
      ).toBeInTheDocument();
      f.script.transcripts.push(VOICE_RAW_SECOND);
      await user.click(
        await screen.findByRole("button", { name: "Начать запись" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Остановить и сохранить" }),
      );
      expect(
        await screen.findByRole("heading", { level: 1, name: "Черновики" }),
      ).toBeInTheDocument();
      expect(await screen.findByText(VOICE_RAW_SECOND)).toBeInTheDocument();

      const afterSecondVoice = await chapterText(f.aliceClient, chapterId);
      expect(afterSecondVoice.chapter.text).toBe(INITIAL_TEXT);
      expect(afterSecondVoice.chapter.wordCount).toBe(
        chapterBefore.chapter.wordCount,
      );
      const listAfterSecond = await listDictationTexts(f.aliceClient);
      expect(listAfterSecond.items).toHaveLength(2);
      expect(listAfterSecond.items.map((item) => item.preview).sort()).toEqual(
        [VOICE_RAW, VOICE_RAW_SECOND].sort(),
      );
      expect(f.asr.calls).toHaveLength(2);

      // Завершаем задержанную LLM-задачу: текст становится `ready`, глава всё
      // ещё не меняется до явного подтверждения.
      formatGate.resolve(undefined);
      await waitFormatReady(f, firstItem?.id ?? "");
      const ready = await dictationTextDetail(
        f.aliceClient,
        firstItem?.id ?? "",
      );
      expect(ready.text.formatStatus).toBe("ready");
      expect(ready.text.formattedText).toBe(FORMATTED_ONE);
      expect(ready.text.rawText).toBe(VOICE_RAW);
      expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
        INITIAL_TEXT,
      );
      expect(
        f.logs.entries.some((entry) => entry.fields.status === "ready"),
      ).toBe(true);

      // Логи сервера, сервисов и очереди без текста рукописи и данных автора.
      const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
      for (const marker of [
        VOICE_RAW,
        VOICE_RAW_SECOND,
        FORMATTED_ONE,
        INITIAL_TEXT,
        CHAPTER_TITLE,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
        f.aliceInitData,
        "ownerId",
        "initData",
        "telegram_id",
        "telegramId",
      ]) {
        expect(logText).not.toContain(marker);
      }
      expectCleanLogs(
        f,
        [
          VOICE_RAW,
          VOICE_RAW_SECOND,
          FORMATTED_ONE,
          INITIAL_TEXT,
          CHAPTER_TITLE,
          "Книга голоса",
          ALICE_FIRST_NAME,
          ALICE_USERNAME,
          String(ALICE_TELEGRAM_ID),
        ],
        [f.aliceInitData],
      );
    } finally {
      // Ошибка до конца сценария не должна оставлять воркер навсегда на
      // управляемой задержке: иначе закрытие фикстуры зависнет.
      formatGate.resolve(undefined);
    }
  });

  it("после ready подтверждение formatted и raw через «Черновики» дописывает выбранный вариант один раз, обновляет кэш и убирает запись", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { bookId, chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга черновиков",
      CHAPTER_TITLE,
    );
    const authorId = await authorIdOf(f);
    await f.app.chapters.appendToChapter(authorId, chapterId, INITIAL_TEXT);

    // Две голосовые записи: первая отформатирована, вторая остаётся сырой.
    f.script.transcripts.push(FORMATTED_RAW);
    f.script.formats.set(FORMATTED_RAW, FORMATTED_TEXT);
    const firstVoice = await uploadAudioViaApi(f.uploader);
    expect(firstVoice.status).toBe("recognized");
    expect(firstVoice.text.rawText).toBe(FORMATTED_RAW);
    f.script.transcripts.push(RAW_ONLY);
    const secondVoice = await uploadAudioViaApi(f.uploader);
    expect(secondVoice.text.rawText).toBe(RAW_ONLY);

    await formatDictationTextViaApi(f.aliceClient, firstVoice.text.id);
    await waitFormatReady(f, firstVoice.text.id);

    // Открываем книгу и главу до «Черновиков»: кэш главы и структуры уже есть,
    // поэтому подтверждение обязано обновить именно его, а не только сервер.
    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.chapters(bookId)],
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    // Дожидаемся структуры в кэше: иначе переход отменит запрос и проверять
    // обновление кэша структуры будет нечего.
    expect(await screen.findByText(CHAPTER_TITLE)).toBeInTheDocument();
    await view.router.navigate(PATHS.chapter(chapterId));
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(INITIAL_TEXT);
    });
    await view.router.navigate(PATHS.drafts);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const formattedPreview = await screen.findByText(FORMATTED_RAW);
    const formattedCard = formattedPreview.closest("article") as HTMLElement;
    expect(
      within(formattedCard).getByText("Готово: выберите вариант"),
    ).toBeInTheDocument();
    await user.click(
      within(formattedCard).getByRole("button", { name: "Открыть" }),
    );
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.click(
      within(sheet).getByRole("tab", { name: "Отформатированный" }),
    );
    await user.click(
      within(sheet).getByRole("button", { name: "Записать в главу" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(FORMATTED_RAW)).toBeNull();
    });

    const expectedAfterFormatted = `${INITIAL_TEXT}\n\n${FORMATTED_TEXT}`;
    expect(
      (await chapterText(f.aliceClient, chapterId)).chapter.text,
    ).toBe(expectedAfterFormatted);
    expect(
      occurrences(
        (await chapterText(f.aliceClient, chapterId)).chapter.text,
        FORMATTED_TEXT,
      ),
    ).toBe(1);

    // Кэш главы и структуры обновлён ответом подтверждения.
    const chapterCache = view.queryClient.getQueryData<ChapterTextResponse>(
      queryKeys.chapter(chapterId),
    );
    expect(chapterCache?.chapter.text).toBe(expectedAfterFormatted);
    expect(chapterCache?.chapter.wordCount).toBe(
      wordsOf(expectedAfterFormatted),
    );
    const structureCache = view.queryClient.getQueryData<ChapterStructure>(
      queryKeys.structure(bookId),
    );
    expect(
      structureCache?.chapters.find((entry) => entry.id === chapterId)
        ?.wordCount,
    ).toBe(wordsOf(expectedAfterFormatted));
    expect(structureCache?.totalWords).toBe(wordsOf(expectedAfterFormatted));

    // Запись исчезла из активного списка, вторая осталась.
    expect(
      (await listDictationTexts(f.aliceClient)).items.map((item) => item.id),
    ).toEqual([secondVoice.text.id]);

    // Повтор подтверждения с новым ключом не добавляет текст второй раз.
    const repeated = await confirmDictationTextViaApi(
      f.aliceClient,
      firstVoice.text.id,
      { variant: "formatted" },
      randomUUID(),
    );
    expect(repeated.kind).toBe("appended");
    const afterRepeat = await chapterText(f.aliceClient, chapterId);
    expect(afterRepeat.chapter.text).toBe(expectedAfterFormatted);
    expect(occurrences(afterRepeat.chapter.text, FORMATTED_TEXT)).toBe(1);

    // Вторая запись: подтверждение исходного варианта.
    const rawPreview = await screen.findByText(RAW_ONLY);
    const rawCard = rawPreview.closest("article") as HTMLElement;
    await user.click(
      within(rawCard).getByRole("button", { name: "Записать" }),
    );
    await waitFor(() => {
      expect(screen.queryByText(RAW_ONLY)).toBeNull();
    });
    expect(
      await screen.findByText("Черновиков пока нет"),
    ).toBeInTheDocument();

    const finalText = `${expectedAfterFormatted}\n\n${RAW_ONLY}`;
    const finalChapter = await chapterText(f.aliceClient, chapterId);
    expect(finalChapter.chapter.text).toBe(finalText);
    expect(occurrences(finalChapter.chapter.text, RAW_ONLY)).toBe(1);
    expect(
      occurrences(finalChapter.chapter.text, FORMATTED_TEXT),
    ).toBe(1);
    expect((await listDictationTexts(f.aliceClient)).items).toEqual([]);
    const finalChapterCache = view.queryClient.getQueryData<ChapterTextResponse>(
      queryKeys.chapter(chapterId),
    );
    expect(finalChapterCache?.chapter.text).toBe(finalText);
    const finalStructureCache =
      view.queryClient.getQueryData<ChapterStructure>(
        queryKeys.structure(bookId),
      );
    expect(
      finalStructureCache?.chapters.find((entry) => entry.id === chapterId)
        ?.wordCount,
    ).toBe(wordsOf(finalText));
    expect(finalStructureCache?.totalWords).toBe(wordsOf(finalText));

    // Экран «Глава» показывает обновлённый текст без расхождения с кэшем.
    await view.router.navigate(PATHS.chapter(chapterId));
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(finalText);
    });

    const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
    for (const marker of [
      INITIAL_TEXT,
      FORMATTED_RAW,
      FORMATTED_TEXT,
      RAW_ONLY,
      ALICE_FIRST_NAME,
      ALICE_USERNAME,
      String(ALICE_TELEGRAM_ID),
      f.aliceInitData,
      "ownerId",
      "initData",
      "telegram_id",
      "telegramId",
    ]) {
      expect(logText).not.toContain(marker);
    }
    expectCleanLogs(
      f,
      [
        INITIAL_TEXT,
        FORMATTED_RAW,
        FORMATTED_TEXT,
        RAW_ONLY,
        CHAPTER_TITLE,
        "Книга черновиков",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
    expect(f.messaging.documents).toHaveLength(0);
  });
});
