/**
 * e2e TMA (009/T-017): шапка, меню-переплёт с «корешком», ручная «Лампа»,
 * редиректы старых путей и Telegram BackButton.
 *
 * Сценарии идут через настоящий HTTP API на `pg-mem`, боевые маршруты
 * `web/src/routes.tsx` и фейковые внешние порты. Переключение «Лампы»
 * проверяется по `data-lamp`, `sessionStorage` и отсутствию запросов к
 * серверу; старое состояние сессии переживает повторное монтирование TMA.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { PATHS } from "../paths";
import {
  chapterTextBlock,
  createBookViaApi,
  createChapterViaApi,
  createObservedClient,
  dictateTextViaApi,
  expectCleanLogs,
  uploadAudioViaApi,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  openTma,
  useTmaFixture,
} from "./e2e-harness";
import { fakeTelegramWithBack } from "./fakes";

const BOOK_TITLE = "Книга навигации";
const CHAPTER_TITLE = "Глава навигации";
const DRAFT_RAW = "Черновик для счётчика меню";

const fixture = useTmaFixture();

describe("e2e TMA: шапка, меню и лампа", () => {
  it("шапка показывает книгу, «Лампа» по умолчанию evening, daylight живёт в сессии и не ходит на сервер", async () => {
    const f = fixture();
    const { bookId } = await seedBook(f);
    const CHAPTER_TEXT = "Текст главы навигации.";
    await dictateTextViaApi(f.aliceClient, CHAPTER_TEXT);
    f.script.transcripts.push(DRAFT_RAW);
    await uploadAudioViaApi(f.uploader);

    // Telegram colorScheme — light, но режим берётся из локальной сессии: evening.
    const { client, requests } = createObservedClient(
      f.server,
      f.aliceInitData,
    );
    const view = openTma({
      fixture: f,
      client,
      initialEntries: [PATHS.toc],
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector(".tma-header__book")?.textContent).toBe(
        BOOK_TITLE,
      );
    });
    await screen.findByText(/Глав: 1/u);

    expect(document.documentElement.getAttribute("data-lamp")).toBe("evening");
    expect(
      document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
    ).toBe("#1E1915");
    const lamp = screen.getByRole("button", {
      name: "Переключить свет лампы",
    });
    expect(lamp).toHaveAttribute("aria-pressed", "true");
    expect(lamp).toHaveTextContent("Лампа");

    // К моменту переключения все начальные запросы завершены: новых быть не должно.
    await waitFor(() => {
      expect(
        requests.filter((entry) => entry.path === `/api/books/${bookId}/chapters`)
          .length,
      ).toBeGreaterThan(0);
    });
    const requestsBeforeLamp = requests.length;

    await userEvent.setup().click(lamp);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-lamp")).toBe(
        "daylight",
      );
    });
    expect(lamp).toHaveAttribute("aria-pressed", "false");
    expect(
      document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
    ).toBe("#F7F3EB");
    expect(window.sessionStorage.getItem("sofia.lamp.mode")).toBe("daylight");
    expect(requests).toHaveLength(requestsBeforeLamp);

    // Повторное открытие TMA в той же сессии сохраняет daylight из sessionStorage.
    view.unmount();
    const reopened = openTma({
      fixture: f,
      client,
      initialEntries: [PATHS.toc],
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector(".tma-header__book")?.textContent).toBe(
        BOOK_TITLE,
      );
    });
    await screen.findByText(/Глав: 1/u);
    expect(document.documentElement.getAttribute("data-lamp")).toBe("daylight");
    expect(
      screen.getByRole("button", { name: "Переключить свет лампы" }),
    ).toHaveAttribute("aria-pressed", "false");

    // Обратное переключение возвращает evening и тоже не делает запросов.
    const requestsBeforeBack = requests.length;
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Переключить свет лампы" }));
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-lamp")).toBe(
        "evening",
      );
    });
    expect(window.sessionStorage.getItem("sofia.lamp.mode")).toBe("evening");
    expect(requests).toHaveLength(requestsBeforeBack);
    reopened.unmount();

    // Шапка и экран «Глава» доступны по основному маршруту `/`.
    const home = openTma({ fixture: f, initialEntries: [PATHS.home] });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Глава" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: CHAPTER_TITLE }),
    ).toBeInTheDocument();
    expect(chapterTextBlock().textContent).toBe(CHAPTER_TEXT);
    expect(document.querySelector(".tma-header__book")?.textContent).toBe(
      BOOK_TITLE,
    );
    home.unmount();

    expectCleanLogs(
      f,
      [
        BOOK_TITLE,
        CHAPTER_TITLE,
        CHAPTER_TEXT,
        DRAFT_RAW,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("меню-переплёт открывается «корешком» и кнопкой, закрывается BackButton и выбором раздела, счётчик черновиков на месте", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const { chapterId } = await seedBook(f);
    f.script.transcripts.push(DRAFT_RAW);
    await uploadAudioViaApi(f.uploader);

    const telegram = fakeTelegramWithBack(f.aliceInitData);
    const view = openTma({
      fixture: f,
      telegram,
      initialEntries: [PATHS.toc],
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector(".tma-header__book")?.textContent).toBe(
        BOOK_TITLE,
      );
    });

    const menuButton = screen.getByRole("button", {
      name: "Открыть меню блокнота",
    });
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(telegram.isBackVisible()).toBe(false);

    // «Корешок» слева раскрывает меню; разделы ведут на свои маршруты.
    await user.click(
      await screen.findByRole("button", { name: "Раскрыть переплёт" }),
    );
    const drawer = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(
      document.querySelector(".app-layout__content"),
    ).toHaveAttribute("aria-hidden", "true");
    expect(telegram.isBackVisible()).toBe(true);
    expect(
      within(drawer).getByRole("link", { name: "Глава" }),
    ).toHaveAttribute("href", PATHS.chapter(chapterId));
    expect(
      within(drawer).getByRole("link", { name: "Оглавление" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(drawer).getByRole("link", { name: "Экспорт" }),
    ).toHaveAttribute("href", PATHS.export);
    const draftsLink = within(drawer).getByRole("link", { name: "Черновики" });
    await waitFor(() => {
      expect(within(draftsLink).getByText("1")).toBeInTheDocument();
    });

    // Telegram BackButton закрывает меню первым и не уводит с экрана.
    telegram.pressBack();
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Навигация по блокноту" }),
      ).toBeNull();
    });
    expect(view.router.state.location.pathname).toBe(PATHS.toc);
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => {
      expect(telegram.isBackVisible()).toBe(false);
    });

    // Кнопка меню шапки открывает переплёт; Escape закрывает его.
    await user.click(menuButton);
    await screen.findByRole("dialog", { name: "Навигация по блокноту" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Навигация по блокноту" }),
      ).toBeNull();
    });

    // Выбор раздела «Черновики» ведёт на /drafts и закрывает меню.
    await user.click(menuButton);
    const openedDrawer = await screen.findByRole("dialog", {
      name: "Навигация по блокноту",
    });
    await user.click(
      within(openedDrawer).getByRole("link", { name: "Черновики" }),
    );
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.drafts);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Навигация по блокноту" }),
    ).toBeNull();

    // На экране с возвратом BackButton ведёт в «Оглавление».
    await waitFor(() => {
      expect(telegram.isBackVisible()).toBe(true);
    });
    telegram.pressBack();
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.toc);
    });

    expectCleanLogs(
      f,
      [
        BOOK_TITLE,
        CHAPTER_TITLE,
        DRAFT_RAW,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("старые пути /books, /books/:id/chapters и /chapters/:id/dictate редиректят на новые экраны", async () => {
    const f = fixture();
    const { bookId, chapterId } = await seedBook(f);

    const view = openTma({ fixture: f, initialEntries: ["/books"] });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.toc);
    });

    await view.router.navigate(`/books/${bookId}/chapters`);
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.toc);
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();

    await view.router.navigate(`/books/${bookId}`);
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.toc);
    });

    await view.router.navigate(PATHS.dictate(chapterId));
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.dictation);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();

    // Неизвестный маршрут ведёт в «Оглавление».
    await view.router.navigate("/unknown/route");
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(PATHS.toc);
    });

    expectCleanLogs(
      f,
      [
        BOOK_TITLE,
        CHAPTER_TITLE,
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
    expect(bookId).toBeTruthy();
  });
});

async function seedBook(
  f: ReturnType<typeof fixture>,
): Promise<{ bookId: string; chapterId: string }> {
  const book = await createBookViaApi(f.aliceClient, BOOK_TITLE);
  const structure = await createChapterViaApi(
    f.aliceClient,
    book.id,
    CHAPTER_TITLE,
  );
  const chapter = structure.chapters[0];
  if (chapter === undefined) {
    throw new Error("e2e: глава не создана");
  }
  return { bookId: book.id, chapterId: chapter.id };
}
