/**
 * E2E TMA (007/T-008): крайние случаи подтверждения голосовых текстов.
 *
 * - удалённая/отсутствующая целевая глава превращает подтверждение в черновик
 *   без изменения глав, а затем черновик пишется в выбранную книгу/главу;
 * - `409 chapter_busy` сохраняет текст и не добавляет его в главу, повтор
 *   дописывает ровно один раз;
 * - повтор подтверждения с тем же и новым `Idempotency-Key` не дублирует текст.
 */
import { randomUUID } from "node:crypto";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DRAFT_SAVED_MESSAGE } from "../../../src/domain/dictation-texts.js";
import { ChapterBusyError } from "../../../src/domain/errors.js";
import { PATHS } from "../paths";
import {
  chapterText,
  confirmDictationTextViaApi,
  createBookViaApi,
  createChapterViaApi,
  dictationTextDetail,
  expectCleanLogs,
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

const TARGET_RAW = "Текст удалённой целевой главы.";
const TARGET_TITLE = "Удаляемая глава";
const CHOSEN_TITLE = "Выбранная глава";
const MISSING_RAW = "Текст без активной главы.";
const BUSY_RAW = "Текст при занятой главе.";
const BUSY_TITLE = "Глава занята";
const REPEAT_RAW = "Текст для повтора ключа.";

const fixture = useTmaFixture();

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

describe("e2e TMA: черновики — удалённая глава, busy и идемпотентность", () => {
  it("удалённая целевая глава даёт черновик без изменения глав, затем текст пишется в выбранную книгу и главу", async () => {
    const f = fixture();
    const user = userEvent.setup();

    // Вторая книга с главой — цель для выбора черновика.
    const chosenBook = await createBookViaApi(f.aliceClient, "Книга выбора");
    const chosenStructure = await createChapterViaApi(
      f.aliceClient,
      chosenBook.id,
      CHOSEN_TITLE,
    );
    const chosenChapterId = chosenStructure.chapters[0]?.id ?? "";
    if (chosenChapterId === "") {
      throw new Error("e2e: выбранная глава не создана");
    }
    // Последняя созданная книга/глава становится активной: диктовка целится
    // именно в неё, а затем глава удаляется.
    const { chapterId: deletedChapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга с удаляемой главой",
      TARGET_TITLE,
    );

    f.script.transcripts.push(TARGET_RAW);
    const uploaded = await uploadAudioViaApi(f.uploader);
    expect(uploaded.status).toBe("recognized");
    expect(uploaded.text.target?.chapterId).toBe(deletedChapterId);
    expect(uploaded.text.target?.chapterTitle).toBe(TARGET_TITLE);

    const authorId = await authorIdOf(f);
    await f.app.chapters.deleteChapter(authorId, deletedChapterId);
    const detached = await dictationTextDetail(
      f.aliceClient,
      uploaded.text.id,
    );
    expect(detached.text.target).toBeNull();
    expect(
      (await chapterText(f.aliceClient, chosenChapterId)).chapter.text,
    ).toBe("");

    openTma({ fixture: f, initialEntries: [PATHS.drafts] });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const preview = await screen.findByText(TARGET_RAW);
    const card = preview.closest("article") as HTMLElement;
    expect(within(card).getByText("Цель не выбрана")).toBeInTheDocument();

    // Шторка «Просмотр черновика»: подтверждение без явной главы при
    // удалённой цели превращает запись в черновик, выбранная глава не меняется.
    await user.click(within(card).getByRole("button", { name: "Открыть" }));
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.click(
      within(sheet).getByRole("button", { name: "Записать в главу" }),
    );
    expect(
      await within(sheet).findByText(DRAFT_SAVED_MESSAGE),
    ).toBeInTheDocument();
    const draft = await dictationTextDetail(f.aliceClient, uploaded.text.id);
    expect(draft.text.state).toBe("draft");
    expect(draft.text.rawText).toBe(TARGET_RAW);
    expect(
      (await chapterText(f.aliceClient, chosenChapterId)).chapter.text,
    ).toBe("");

    // Выбор другой книги и главы в шторке: черновик пишется в выбранную цель.
    const bookSelect = await within(sheet).findByLabelText("Книга");
    await user.selectOptions(bookSelect, chosenBook.id);
    const chapterSelect = await within(sheet).findByLabelText("Глава");
    await user.selectOptions(chapterSelect, chosenChapterId);
    await user.click(
      within(sheet).getByRole("button", { name: "Записать в главу" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(TARGET_RAW)).toBeNull();
    });
    expect(
      await screen.findByText("Черновиков пока нет"),
    ).toBeInTheDocument();

    const written = await chapterText(f.aliceClient, chosenChapterId);
    expect(written.chapter.text).toBe(TARGET_RAW);
    expect(written.chapter.title).toBe(CHOSEN_TITLE);
    expect((await listDictationTexts(f.aliceClient)).items).toEqual([]);
    expect(
      occurrences(
        (await chapterText(f.aliceClient, chosenChapterId)).chapter.text,
        TARGET_RAW,
      ),
    ).toBe(1);
    expectCleanLogs(
      f,
      [
        "Книга выбора",
        "Книга с удаляемой главой",
        TARGET_TITLE,
        CHOSEN_TITLE,
        TARGET_RAW,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("голос без активной главы сохраняется с пустой целью и подтверждается черновиком, не меняя главы", async () => {
    const f = fixture();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга с главой",
      "Глава с текстом",
    );
    const authorId = await authorIdOf(f);
    await f.app.chapters.appendToChapter(authorId, chapterId, "Текст главы.");
    // Активной становится книга без глав: активной главы нет, цель пустая.
    await createBookViaApi(f.aliceClient, "Книга без глав");

    f.script.transcripts.push(MISSING_RAW);
    const uploaded = await uploadAudioViaApi(f.uploader);
    expect(uploaded.status).toBe("recognized");
    expect(uploaded.text.rawText).toBe(MISSING_RAW);
    expect(uploaded.text.target).toBeNull();
    const beforeChapter = await chapterText(f.aliceClient, chapterId);

    const confirmed = await confirmDictationTextViaApi(
      f.aliceClient,
      uploaded.text.id,
      { variant: "raw" },
    );
    expect(confirmed.kind).toBe("draft_saved");
    if (confirmed.kind !== "draft_saved") {
      throw new Error("ожидался draft_saved");
    }
    expect(confirmed.message).toBe(DRAFT_SAVED_MESSAGE);
    expect(confirmed.text.state).toBe("draft");
    expect(confirmed.text.rawText).toBe(MISSING_RAW);
    expect(confirmed.text.target).toBeNull();

    // Глава с текстом не изменилась, запись осталась черновиком в списке.
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      beforeChapter.chapter.text,
    );
    const detail = await dictationTextDetail(f.aliceClient, uploaded.text.id);
    expect(detail.text.state).toBe("draft");
    expect(detail.text.target).toBeNull();
    const list = await listDictationTexts(f.aliceClient);
    expect(list.items.map((item) => item.id)).toEqual([uploaded.text.id]);
    expect(list.items[0]?.state).toBe("draft");
    expectCleanLogs(
      f,
      [
        "Книга с главой",
        "Книга без глав",
        "Глава с текстом",
        "Текст главы.",
        MISSING_RAW,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("409 chapter_busy сохраняет текст без дубля при повторе; повтор подтверждения и Idempotency-Key не добавляют текст второй раз", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBookWithChapter(
      f.aliceClient,
      "Книга занятости",
      BUSY_TITLE,
    );

    openTma({ fixture: f, initialEntries: [PATHS.dictation] });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(new RegExp(`Глава: ${BUSY_TITLE}`, "u")),
    ).toBeInTheDocument();

    f.script.transcripts.push(BUSY_RAW);
    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(
      await screen.findByRole("button", { name: "Остановить и сохранить" }),
    );
    // Стоп записи сразу ведёт в «Черновики»: ASR → черновик → форматирование.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const preview = await screen.findByText(BUSY_RAW);
    const card = preview.closest("article") as HTMLElement;

    // Глава «занята» на первой попытке подтверждения: CAS не смог дописать.
    const originalAppend = f.app.chapters.appendToChapter.bind(f.app.chapters);
    let busyOnce = true;
    f.app.chapters.appendToChapter = async (ownerId, targetId, addition) => {
      if (busyOnce) {
        busyOnce = false;
        throw new ChapterBusyError();
      }
      return originalAppend(ownerId, targetId, addition);
    };

    await user.click(within(card).getByRole("button", { name: "Записать" }));
    expect(
      await screen.findByText("Дождитесь окончания обработки."),
    ).toBeInTheDocument();

    // Текст и запись не потеряны, глава не изменилась.
    expect(screen.getByText(BUSY_RAW)).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe("");
    const afterBusyList = await listDictationTexts(f.aliceClient);
    expect(afterBusyList.items).toHaveLength(1);
    const afterBusyDetail = await dictationTextDetail(
      f.aliceClient,
      afterBusyList.items[0]?.id ?? "",
    );
    expect(afterBusyDetail.text.state).toBe("draft");
    expect(afterBusyDetail.text.rawText).toBe(BUSY_RAW);

    // Повтор подтверждения дописывает текст ровно один раз.
    await user.click(within(card).getByRole("button", { name: "Записать" }));
    expect(
      await screen.findByText(`Текст записан в главу «${BUSY_TITLE}».`),
    ).toBeInTheDocument();
    const afterRetry = await chapterText(f.aliceClient, chapterId);
    expect(afterRetry.chapter.text).toBe(BUSY_RAW);
    expect(occurrences(afterRetry.chapter.text, BUSY_RAW)).toBe(1);
    expect((await listDictationTexts(f.aliceClient)).items).toEqual([]);

    // Отдельная запись: повтор с тем же ключом возвращает сохранённый ответ,
    // новый ключ — сохранённый результат без второго добавления в главу.
    f.script.transcripts.push(REPEAT_RAW);
    const uploaded = await uploadAudioViaApi(f.uploader);
    const key = randomUUID();
    const first = await confirmDictationTextViaApi(
      f.aliceClient,
      uploaded.text.id,
      { variant: "raw" },
      key,
    );
    expect(first.kind).toBe("appended");
    const afterFirst = `${BUSY_RAW}\n\n${REPEAT_RAW}`;
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterFirst,
    );

    const replay = await confirmDictationTextViaApi(
      f.aliceClient,
      uploaded.text.id,
      { variant: "raw" },
      key,
    );
    expect(replay).toEqual(first);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterFirst,
    );

    const anotherKey = await confirmDictationTextViaApi(
      f.aliceClient,
      uploaded.text.id,
      { variant: "raw" },
      randomUUID(),
    );
    expect(anotherKey.kind).toBe("appended");
    const finalText = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(finalText).toBe(afterFirst);
    expect(occurrences(finalText, REPEAT_RAW)).toBe(1);
    expect(occurrences(finalText, BUSY_RAW)).toBe(1);
    expectCleanLogs(
      f,
      [
        "Книга занятости",
        BUSY_TITLE,
        BUSY_RAW,
        REPEAT_RAW,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
