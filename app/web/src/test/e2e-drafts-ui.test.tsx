/**
 * e2e TMA (009/T-017): «Черновики» и шторка «Просмотр черновика» на настоящем
 * HTTP API — серверный поиск `?q=`, фолбэк названия «Без названия»,
 * переименование через `PATCH`, выбор цели для любого черновика,
 * «Исходный»/«Отформатированный», явное подтверждение записи и удаление с
 * инлайн-подтверждением.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { PATHS } from "../paths";
import {
  createBookViaApi,
  createChapterViaApi,
  createObservedClient,
  dictationTextDetail,
  expectCleanLogs,
  formatDictationTextViaApi,
  listDictationTexts,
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

const BOOK_TITLE = "Книга черновиков";
const CHAPTER_TITLE = "Глава черновиков";
const OTHER_BOOK_TITLE = "Другая книга";
const OTHER_CHAPTER_TITLE = "Другая глава";
const RAW_FORMATTED = "Уникальное слово форматируемой записи.";
const FORMATTED_TEXT = "Отформатированная запись для главы.";
const RAW_UNFORMATTED = "Второе сырое слово другой записи.";
const SEARCH_QUERY = "форматируемой";
const RENAMED_TITLE = "Мой черновик";

const fixture = useTmaFixture();

async function waitFormatReady(
  client: ReturnType<typeof fixture>["aliceClient"],
  textId: string,
): Promise<void> {
  await waitFor(async () => {
    const detail = await dictationTextDetail(client, textId);
    expect(detail.text.formatStatus).toBe("ready");
  });
}

describe("e2e TMA: «Черновики» — поиск, название, цель, варианты, удаление", () => {
  it("ищет на сервере, переименовывает, выбирает цель и вариант, подтверждает запись и удаляет черновик", async () => {
    const f = fixture();
    const user = userEvent.setup();
    await seedBookWithChapter(f.aliceClient, BOOK_TITLE, CHAPTER_TITLE);

    f.script.transcripts.push(RAW_FORMATTED);
    const formatted = await uploadAudioViaApi(f.uploader);
    expect(await dictationTextDetail(f.aliceClient, formatted.text.id)).toMatchObject({
      text: { title: null, rawText: RAW_FORMATTED },
    });
    f.script.transcripts.push(RAW_UNFORMATTED);
    const unformatted = await uploadAudioViaApi(f.uploader);
    expect(unformatted.text.rawText).toBe(RAW_UNFORMATTED);

    f.script.formats.set(RAW_FORMATTED, FORMATTED_TEXT);
    await formatDictationTextViaApi(f.aliceClient, formatted.text.id);
    await waitFormatReady(f.aliceClient, formatted.text.id);

    // Вторая книга с главой — новая цель для черновика.
    const otherBook = await createBookViaApi(f.aliceClient, OTHER_BOOK_TITLE);
    const otherStructure = await createChapterViaApi(
      f.aliceClient,
      otherBook.id,
      OTHER_CHAPTER_TITLE,
    );
    const otherChapterId = otherStructure.chapters[0]?.id ?? "";
    if (otherChapterId === "") {
      throw new Error("e2e: целевая глава не создана");
    }

    const { client, requests } = createObservedClient(
      f.server,
      f.aliceInitData,
    );
    openTma({ fixture: f, client, initialEntries: [PATHS.drafts] });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(RAW_FORMATTED)).toBeInTheDocument();
    expect(await screen.findByText(RAW_UNFORMATTED)).toBeInTheDocument();
    // У записей нет названия — UI показывает фолбэк «Без названия».
    const formattedCard = screen.getByText(RAW_FORMATTED).closest("article") as HTMLElement;
    const unformattedCard = screen.getByText(RAW_UNFORMATTED).closest(
      "article",
    ) as HTMLElement;
    expect(
      await within(formattedCard).findByRole("heading", {
        name: "Без названия",
      }),
    ).toBeInTheDocument();
    expect(
      await within(unformattedCard).findByRole("heading", {
        name: "Без названия",
      }),
    ).toBeInTheDocument();

    // Серверный поиск: в запросе уходит `?q=`, список показывает только
    // подходящую запись, клиентской фильтрации нет.
    const search = screen.getByLabelText("Поиск по черновикам");
    await user.type(search, SEARCH_QUERY);
    await waitFor(() => {
      expect(
        requests.some(
          (entry) =>
            entry.method === "GET" &&
            entry.path ===
              `/api/dictation/texts?q=${encodeURIComponent(SEARCH_QUERY)}` &&
            entry.status === 200,
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText(RAW_UNFORMATTED)).toBeNull();
    });
    expect(screen.getByText(RAW_FORMATTED)).toBeInTheDocument();

    // Открывает шторку найденного черновика и переименовывает через PATCH.
    await user.click(
      within(screen.getByText(RAW_FORMATTED).closest("article") as HTMLElement).getByRole(
        "button",
        { name: "Открыть" },
      ),
    );
    const sheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    expect(
      await within(sheet).findByRole("heading", { name: "Без названия" }),
    ).toBeInTheDocument();
    await user.click(
      within(sheet).getByRole("button", { name: "Изменить название" }),
    );
    const titleInput = within(sheet).getByLabelText("Название черновика");
    await user.type(titleInput, RENAMED_TITLE);
    await user.click(
      within(sheet).getByRole("button", { name: "Сохранить" }),
    );
    await waitFor(() => {
      expect(
        requests.some(
          (entry) =>
            entry.method === "PATCH" &&
            entry.path ===
              `/api/dictation/texts/${formatted.text.id}` &&
            entry.status === 200,
        ),
      ).toBe(true);
    });
    expect(
      await within(sheet).findByRole("heading", { name: RENAMED_TITLE }),
    ).toBeInTheDocument();
    expect(
      (await dictationTextDetail(f.aliceClient, formatted.text.id)).text.title,
    ).toBe(RENAMED_TITLE);

    // Переключатель «Исходный»/«Отформатированный» показывает тексты варианта.
    expect(
      await within(sheet).findByText("Готово: выберите вариант"),
    ).toBeInTheDocument();
    await user.click(
      within(sheet).getByRole("tab", { name: "Отформатированный" }),
    );
    await waitFor(() => {
      expect(
        document.querySelector(".drafts__full-text")?.textContent,
      ).toBe(FORMATTED_TEXT);
    });
    await user.click(within(sheet).getByRole("tab", { name: "Исходный" }));
    await waitFor(() => {
      expect(
        document.querySelector(".drafts__full-text")?.textContent,
      ).toBe(RAW_FORMATTED);
    });

    // Выбор другой цели для любого черновика и подтверждение записи.
    const bookSelect = await within(sheet).findByLabelText("Книга");
    await user.selectOptions(bookSelect, otherBook.id);
    const chapterSelect = await within(sheet).findByLabelText("Глава");
    expect(
      await within(chapterSelect).findByRole("option", {
        name: OTHER_CHAPTER_TITLE,
      }),
    ).toBeInTheDocument();
    await user.selectOptions(chapterSelect, otherChapterId);
    await user.click(
      within(sheet).getByRole("tab", { name: "Отформатированный" }),
    );
    expect(
      await within(sheet).findByText(FORMATTED_TEXT),
    ).toBeInTheDocument();

    // Явное подтверждение: запись уходит в выбранную главу, карточка исчезает.
    await user.click(
      within(sheet).getByRole("button", { name: "Записать в главу" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(RAW_FORMATTED)).toBeNull();
    });
    expect(
      requests.some(
        (entry) =>
          entry.method === "POST" &&
          entry.path === `/api/dictation/texts/${formatted.text.id}/confirm` &&
          entry.status === 200,
      ),
    ).toBe(true);
    const targetChapter = await client.get<{
      chapter: { text: string };
    }>(`/api/chapters/${otherChapterId}`);
    expect(targetChapter.chapter.text).toBe(FORMATTED_TEXT);

    // Поиск дал пустой результат; очистка возвращает весь список.
    expect(
      await screen.findByText("Ничего не найдено"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Очистить поиск" }));
    expect(await screen.findByText(RAW_UNFORMATTED)).toBeInTheDocument();

    // Удаление с инлайн-подтверждением «Удалить?»/«Да».
    await user.click(
      within(screen.getByText(RAW_UNFORMATTED).closest("article") as HTMLElement).getByRole(
        "button",
        { name: "Открыть" },
      ),
    );
    const secondSheet = await screen.findByRole("dialog", {
      name: "Просмотр черновика",
    });
    await user.click(within(secondSheet).getByRole("button", { name: "Удалить" }));
    expect(within(secondSheet).getByText("Удалить?")).toBeInTheDocument();
    await user.click(within(secondSheet).getByRole("button", { name: "Да" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(RAW_UNFORMATTED)).toBeNull();
    });
    expect(
      await screen.findByText("Черновиков пока нет"),
    ).toBeInTheDocument();
    expect(
      requests.some(
        (entry) =>
          entry.method === "DELETE" &&
          entry.path === `/api/dictation/texts/${unformatted.text.id}` &&
          entry.status === 204,
      ),
    ).toBe(true);
    expect((await listDictationTexts(f.aliceClient)).items).toEqual([]);

    expectCleanLogs(
      f,
      [
        BOOK_TITLE,
        CHAPTER_TITLE,
        OTHER_BOOK_TITLE,
        OTHER_CHAPTER_TITLE,
        RAW_FORMATTED,
        RAW_UNFORMATTED,
        FORMATTED_TEXT,
        RENAMED_TITLE,
        SEARCH_QUERY,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
