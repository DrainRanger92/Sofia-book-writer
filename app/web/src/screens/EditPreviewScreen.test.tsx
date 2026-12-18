import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import type { EditPreviewResponse } from "@contracts";
import { readEditChapter, rememberEditChapter } from "../lib/edit-chapter";
import { renderPreview } from "../test/edit-render";
import {
  EDIT_CHAPTER_ID,
  EDIT_ID,
  FakeEditServer,
  type FakeEditServerOptions,
} from "../test/edit-fakes";
import { apiError, deferred } from "../test/fakes";

/**
 * Компонентные тесты экрана «Предпросмотр правки» (T-015).
 *
 * Сеть не используется: `GET /api/edits/:editId`, `apply` и `reject` отвечает
 * `FakeEditServer`, а `/chapters/:chapterId` — настоящий экран «Глава» на том же
 * фейковом API. Поэтому проверяется весь путь: предпросмотр → «Применить» →
 * обновлённый текст главы; предпросмотр → «Отменить» → неизменённый текст.
 * Перезагрузка `/edits/:editId` рендерится вторым вызовом: предпросмотр снова
 * приходит из API.
 */

const NO_EDITS_MESSAGE = "Не найдено.";

function seedPreview(server: FakeEditServer, overrides: Partial<EditPreviewResponse> = {}): EditPreviewResponse {
  const response: EditPreviewResponse = {
    editId: server.editId,
    chapterTitle: "Начало",
    summary: server.summary,
    fragment: {
      paragraphIndex: 0,
      before: server.before,
      after: server.after,
    },
    ...overrides,
  };
  server.registerPreview(response);
  rememberEditChapter(server.editId, EDIT_CHAPTER_ID);
  return response;
}

function createServer(overrides: Partial<FakeEditServerOptions> = {}): FakeEditServer {
  return new FakeEditServer(overrides);
}

/** Блоки «до» и «после»: проверяются данные, а не оформление. */
function fragmentBlocks(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(".edit-preview__fragment-text"),
  ];
}

beforeEach(() => {
  sessionStorage.clear();
});

describe("экран «Предпросмотр правки»: данные", () => {
  it("показывает summary и фрагмент «до/после» и восстанавливает их после перезагрузки", async () => {
    const server = createServer();
    seedPreview(server, {
      summary: "Переставить финал в начало.",
      fragment: {
        paragraphIndex: 1,
        before: "Второй абзац главы.",
        after: "Второй абзац главы, переставленный в начало.",
      },
    });

    renderPreview({ server });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Переставить финал в начало.")).toBeInTheDocument();
    expect(screen.getByText("Абзац 2 · глава «Начало»")).toBeInTheDocument();
    const blocks = fragmentBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.textContent).toBe("Второй абзац главы.");
    expect(blocks[1]?.textContent).toBe(
      "Второй абзац главы, переставленный в начало.",
    );
    expect(server.callsTo(`/api/edits/${EDIT_ID}`)).toHaveLength(1);

    // Перезагрузка страницы: тот же экран и тот же ответ API, а не пустота.
    cleanup();
    renderPreview({ server });
    expect(await screen.findByText("Переставить финал в начало.")).toBeInTheDocument();
    expect(server.callsTo(`/api/edits/${EDIT_ID}`)).toHaveLength(2);
  });

  it("оформляет блоки «до/после» и действия предпросмотра", async () => {
    const server = createServer();
    seedPreview(server);
    renderPreview({ server });

    const summaryHeading = await screen.findByRole("heading", {
      level: 2,
      name: "Что изменится",
    });
    expect(summaryHeading).toHaveClass("edit-preview__title");
    expect(summaryHeading).toHaveAttribute("id", "edit-preview-summary");
    const section = summaryHeading.closest("section");
    expect(section).toHaveClass("edit-preview");
    expect(section).toHaveAttribute("aria-labelledby", "edit-preview-summary");
    expect(screen.getByText(server.summary)).toHaveClass(
      "edit-preview__summary",
    );
    expect(screen.getByText("Абзац 1 · глава «Начало»")).toHaveClass(
      "edit-preview__meta",
    );

    const beforeHeading = screen.getByRole("heading", { level: 3, name: "До" });
    const afterHeading = screen.getByRole("heading", {
      level: 3,
      name: "После",
    });
    expect(beforeHeading).toHaveClass("edit-preview__fragment-title");
    expect(afterHeading).toHaveClass("edit-preview__fragment-title");
    const beforePart = beforeHeading.closest(".edit-preview__fragment-part");
    const afterPart = afterHeading.closest(".edit-preview__fragment-part");
    expect(beforePart).toHaveClass("edit-preview__fragment-part--before");
    expect(afterPart).toHaveClass("edit-preview__fragment-part--after");
    const blocks = fragmentBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.parentElement).toBe(beforePart);
    expect(blocks[1]?.parentElement).toBe(afterPart);

    expect(document.querySelector(".edit-preview__actions")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Применить" })).toHaveClass(
      "button",
      "button--primary",
      "button--full",
    );
    expect(screen.getByRole("button", { name: "Отменить" })).toHaveClass(
      "button",
      "button--secondary",
      "button--full",
    );
  });

  it("длинный фрагмент отдаётся целиком: данные не обрезаются", async () => {
    const before = Array.from(
      { length: 300 },
      (_, index) => `Строка ${index + 1}: длинный абзац правки.`,
    ).join("\n\n");
    const server = createServer();
    seedPreview(server, {
      fragment: { paragraphIndex: 0, before, after: "Короткий абзац." },
    });

    renderPreview({ server });

    await screen.findByText("Абзац 1 · глава «Начало»");
    const blocks = fragmentBlocks();
    expect(blocks[0]?.textContent).toBe(before);
    expect(blocks[0]?.textContent?.split("\n\n")).toHaveLength(300);
    // Прокрутка внутри блока задана CSS (styles/tokens.test.ts), а не обрезкой.
    expect(blocks[0]).toHaveClass("edit-preview__fragment-text");
  });

  it("чужая или несуществующая правка показывает «Не найдено.» без кнопок решения", async () => {
    const server = createServer();
    // Подсказка о главе осталась от прошлой попытки: у несуществующей правки
    // она больше не нужна и должна быть забыта.
    rememberEditChapter(EDIT_ID, EDIT_CHAPTER_ID);

    renderPreview({ server });

    expect(await screen.findByText(NO_EDITS_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Применить" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();
    expect(screen.queryByText("Повторить")).toBeNull();
    expect(server.calls).toHaveLength(1);
    expect(readEditChapter(EDIT_ID)).toBeNull();
  });

  it("без правки в маршруте предлагает открыть книгу и не запрашивает данные", () => {
    const server = createServer();

    renderPreview({ server, path: "/edits" });

    expect(screen.getByText("Правка не выбрана")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Выбрать книгу" })).toHaveAttribute(
      "href",
      "/books",
    );
    expect(server.calls).toHaveLength(0);
  });
});

describe("экран «Предпросмотр правки»: решение", () => {
  it("«Применить» вызывает apply, обновляет главу и возвращает на /chapters/:chapterId", async () => {
    const user = userEvent.setup();
    const server = createServer();
    seedPreview(server);
    const { router } = renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Применить" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/chapters/${EDIT_CHAPTER_ID}`);
    });
    expect(server.callsTo(`/api/edits/${EDIT_ID}/apply`)).toHaveLength(1);
    // Глава обновлена: текст и объём пришли из ответа применения.
    const heading = await screen.findByRole("heading", {
      level: 2,
      name: "Начало",
    });
    expect(heading).toBeInTheDocument();
    const text = document.querySelector<HTMLElement>(".chapter-view__text");
    expect(text?.textContent).toBe("Первый абзац главы.");
    expect(await screen.findByText("Позиция 1 · 3 слова")).toBeInTheDocument();

    // Кэш предпросмотра после решения удалён: возврат «назад» запрашивает его
    // заново, а не показывает устаревшие кнопки решения.
    await act(async () => {
      await router.navigate(`/edits/${EDIT_ID}`);
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    expect(server.callsTo(`/api/edits/${EDIT_ID}`)).toHaveLength(2);
  });

  it("«Отменить» вызывает reject и оставляет текст главы без изменений", async () => {
    const user = userEvent.setup();
    const server = createServer();
    seedPreview(server);
    const firstText = server.chapters[0]?.text;
    const { router } = renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Отменить" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/chapters/${EDIT_CHAPTER_ID}`);
    });
    expect(server.callsTo(`/api/edits/${EDIT_ID}/reject`)).toHaveLength(1);
    expect(server.chapters[0]?.text).toBe(firstText);
    // Возврат ведёт на экран «Глава», а он читает главу тем же API: текст
    // приходит асинхронно. Ждём отрисовку вместо синхронного чтения DOM —
    // иначе проверка зависит от скорости машины (T-026).
    await waitFor(() => {
      expect(
        document.querySelector<HTMLElement>(".chapter-view__text")?.textContent,
      ).toBe(firstText);
    });
  });

  it("«Отменить» без подсказки о главе возвращает к книгам и не меняет текст", async () => {
    const user = userEvent.setup();
    const server = createServer();
    // Прямая ссылка после перезагрузки: глава правки неизвестна.
    const response: EditPreviewResponse = {
      editId: server.editId,
      chapterTitle: "Начало",
      summary: server.summary,
      fragment: { paragraphIndex: 0, before: server.before, after: server.after },
    };
    server.registerPreview(response);
    const firstText = server.chapters[0]?.text;
    const { router } = renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Отменить" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/books");
    });
    expect(server.chapters[0]?.text).toBe(firstText);
  });

  it("устаревший план показывает русское сообщение и не блокирует возврат", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const preview = seedPreview(server);
    server.applyResponse = apiError(
      409,
      "edit_stale",
      "Глава изменилась после предпросмотра. Постройте правку заново.",
    );
    const { router } = renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Применить" }));

    expect(
      await screen.findByText(
        "Глава изменилась после предпросмотра. Постройте правку заново.",
      ),
    ).toBeInTheDocument();
    // Текст предпросмотра не потерян, а решение можно принять заново.
    expect(screen.getByText(preview.summary)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Применить" })).toBeEnabled();
    expect(
      screen.getByRole("link", { name: "Построить правку заново" }),
    ).toHaveAttribute("href", `/chapters/${EDIT_CHAPTER_ID}/edit`);

    // Возврат к главе не заблокирован.
    await user.click(screen.getByRole("link", { name: "Назад к главе" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/chapters/${EDIT_CHAPTER_ID}`);
    });
    expect(router.state.location.pathname).not.toContain("/edits/");
  });

  it("повторное решение показывает «Решение по правке уже принято.»", async () => {
    const user = userEvent.setup();
    const server = createServer();
    seedPreview(server);
    server.applyResponse = apiError(
      409,
      "edit_already_decided",
      "Решение по правке уже принято.",
    );
    renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Применить" }));

    expect(
      await screen.findByText("Решение по правке уже принято."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Применить" })).toBeEnabled();
  });

  it("отказ с ошибкой показывает русский текст и оставляет предпросмотр", async () => {
    const user = userEvent.setup();
    const server = createServer();
    const preview = seedPreview(server);
    server.rejectResponse = apiError(
      409,
      "edit_already_decided",
      "Решение по правке уже принято.",
    );
    renderPreview({ server });

    await user.click(await screen.findByRole("button", { name: "Отменить" }));

    expect(
      await screen.findByText("Решение по правке уже принято."),
    ).toBeInTheDocument();
    // Экран не ушёл с предпросмотра и не потерял данные.
    expect(screen.getByText(preview.summary)).toBeInTheDocument();
    expect(fragmentBlocks()).toHaveLength(2);
  });
});

describe("экран «Предпросмотр правки»: загрузка", () => {
  it("показывает «Загружаю предпросмотр…», пока правка не пришла", async () => {
    const server = createServer();
    seedPreview(server);
    const gate = deferred<void>();
    const fetchEdit = server.fetch;
    server.fetch = async (input, init) => {
      await gate.promise;
      return fetchEdit(input, init);
    };

    renderPreview({ server });

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Загружаю предпросмотр…",
    );

    gate.resolve();
    expect(
      await screen.findByRole("button", { name: "Применить" }),
    ).toBeInTheDocument();
  });
});
