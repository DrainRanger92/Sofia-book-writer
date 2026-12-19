/**
 * UI-гейты мини-приложения (T-018, 009/T-017).
 *
 * - семь пользовательских экранов и шторок («Глава», «Оглавление»,
 *   «Черновики», «Просмотр черновика», «Диктовка», «Правка главы» с
 *   предпросмотром, «Экспорт») объявлены и покрыты компонентными тестами;
 * - названия `it` в тестах экранов закрепляют состояния loading/empty/error/
 *   pending и русские тексты: поведение проверяется в самих компонентных
 *   тестах, а гейт не даёт потерять сценарий при переписывании файла и не
 *   принимает пустое `it("…", () => {})` или пропущенный `it.skip` за проверку;
 * - `initData` не попадает в DOM и консоль ни на одном маршруте, а также при
 *   открытом меню-переплёте и открытых шторках («Новая книга», «Просмотр
 *   черновика», «Правка главы», «Предпросмотр правки»).
 *
 * Запрет `innerHTML`/Telegram SDK, границы адаптера и сканирование сборки —
 * один источник истины `test/web-build.test.ts` (проект `node`). Тема,
 * safe-area, 44×44 px и mobile-first — `telegram/context.test.tsx` и
 * `styles/tokens.test.ts`, чтобы CSS-токены не дублировались в двух гейтах.
 *
 * Тесты не ходят в сеть: `fetch` подменён ответами фейкового API, сеть и
 * Telegram не используются.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { ApiClient } from "../api/client";
import { PATHS } from "../paths";
import { apiError, jsonResponse, fakeTelegram } from "./fakes";
import { withTestSession } from "./session";

// `import.meta.dirname` не зависит от cwd и обёртки CI (в отличие от
// `process.cwd()`); в jsdom он доступен, потому что тест исполняет Node.
const WEB_ROOT = join(import.meta.dirname, "../..");
const WEB_SRC = join(WEB_ROOT, "src");

const readSource = (path: string): string => readFileSync(join(WEB_SRC, path), "utf8");

interface ScreenComponent {
  readonly module: string;
  readonly component: string;
}

interface ScreenGate {
  readonly name: string;
  /** Модули экрана/шторки, которые проверяет гейт. */
  readonly components: readonly ScreenComponent[];
  readonly tests: readonly string[];
  /**
   * Подстроки названий `it`, которые обязаны быть в тестах экрана: загрузка,
   * пустое состояние, ошибка или pending и русские тексты. Так гейт привязан к
   * проверяемому поведению, а не к регэкспам по исходнику теста.
   */
  readonly states: readonly string[];
}

/** Семь экранов и шторок мини-приложения и их компонентные тесты. */
const SCREENS: readonly ScreenGate[] = [
  {
    name: "Глава",
    components: [{ module: "screens/ChapterScreen.tsx", component: "ChapterScreen" }],
    tests: ["screens/ChapterScreen.test.tsx"],
    states: [
      "загружает главу",
      "пустой текст",
      "ошибка сети показывает русский текст",
      "оформляет главу: заголовок",
      "нет активной главы",
      "абзацы",
      "отменяет последнюю правку",
      "Не найдено.",
      "кнопка в заголовке и back-кнопка Telegram",
    ],
  },
  {
    name: "Оглавление",
    components: [{ module: "screens/TocScreen.tsx", component: "TocScreen" }],
    tests: ["screens/TocScreen.test.tsx"],
    states: [
      "загружает GET /api/books",
      "пустой список",
      "ошибка сети показывает повтор",
      "блокирует кнопку на время запроса",
      "название книги, главы по порядку",
      "выделяет активную книгу",
      "активную главу",
      "пустая книга",
      "блокирует кнопки",
      "ошибка загрузки глав",
      "создаёт книгу",
      "переименовывает книгу",
      "удаляет книгу",
      "добавляет главу",
      "переименовывает главу",
      "«выше»/«ниже»",
      "выбор активной главы",
      "открытие главы",
    ],
  },
  {
    name: "Диктовка",
    components: [
      { module: "screens/DictationScreen.tsx", component: "DictationScreen" },
    ],
    tests: [
      "screens/DictationScreen.test.tsx",
      "screens/DictationScreen.text.test.tsx",
    ],
    states: [
      "Загрузка главы",
      "ответ pending",
      "ошибка ASR",
      "ошибка сети",
      "оформляет вкладки и панели диктовки",
      "audio → draft → format",
      "переходит на /drafts",
      "без активной главы",
      "не показывает промежуточную расшифровку",
      "повтор с тем же Idempotency-Key",
      "запрещённый микрофон",
    ],
  },
  {
    name: "Правка главы (с предпросмотром)",
    components: [
      { module: "components/EditSheet.tsx", component: "EditSheet" },
    ],
    tests: ["screens/EditSheet.test.tsx"],
    states: [
      "Загрузка главы",
      "пустая инструкция",
      "ошибка ASR",
      "Загружаю предпросмотр",
      "оформляет вкладки правки",
      "оформляет блоки «до/после»",
      "правка абзаца",
      "400 invalid_paragraph",
      "409 edit_stale",
      "409 edit_already_decided",
      "«Применить» вызывает apply",
      "«Назад» вызывает reject",
      "восстанавливает предпросмотр после перезагрузки",
    ],
  },
  {
    name: "Экспорт",
    components: [{ module: "screens/ExportScreen.tsx", component: "ExportScreen" }],
    tests: ["screens/ExportScreen.test.tsx"],
    states: [
      "по умолчанию выбирает активную книгу",
      "пустая книга",
      "ошибка: русский текст",
      "блокирует кнопку на время запроса",
      "оформляет форму экспорта",
      "активные сегменты",
      "предпросмотр «Будет отправлен: …»",
      "паритет имени в предпросмотре и квитанции",
      "Markdown",
      "DOCX",
      "Telegram BackButton",
    ],
  },
  {
    name: "Черновики",
    components: [{ module: "screens/DraftsScreen.tsx", component: "DraftsScreen" }],
    tests: ["screens/DraftsScreen.test.tsx"],
    states: [
      "Загрузка черновиков",
      "список и статусы",
      "пустое состояние",
      "ошибка сети показывает русский текст и повтор",
      "опрос",
      "оформляет карточки черновиков",
      "серверный поиск",
      "Ничего не найдено",
      "ошибка поиска",
      "«Записать» пишет в целевую главу",
      "удалённой целью",
      "draft_saved",
      "блокирует кнопки элемента",
      "404 списка",
      "счётчик в меню",
      "ключ списка",
    ],
  },
  {
    name: "Просмотр черновика",
    components: [{ module: "screens/DraftSheet.tsx", component: "DraftSheet" }],
    tests: ["screens/DraftSheet.test.tsx"],
    states: [
      "открывается с бейджами",
      "раскрывает полный длинный текст",
      "переименовывает черновик",
      "400 при длинном названии",
      "404 переименования",
      "503 и сеть при переименовании",
      "переключает «Исходный»/«Отформатированный»",
      "недоступный «Отформатированный»",
      "передаёт вариант formatted",
      "выбирает книгу и главу",
      "удалённой/отсутствующей цели",
      "draft_saved",
      "409 format_not_ready",
      "удаляет с инлайн-подтверждением",
      "ошибки удаления 503 и сеть",
      "404 удаления",
    ],
  },
];

const TEST_TITLE = /^\s*(?:it|test)\(\s*"((?:[^"\\]|\\.)*)"/gmu;

interface ScreenTest {
  readonly title: string;
  /** Текст теста до начала следующего `it`/`test`: тело, а не одно название. */
  readonly body: string;
}

/** `it`/`test` файла компонентного теста вместе с телом. */
function testCases(source: string): ScreenTest[] {
  const matches = [...source.matchAll(TEST_TITLE)];
  return matches.map((match, index) => ({
    title: match[1] ?? "",
    body: source.slice(
      (match.index ?? 0) + match[0].length,
      matches[index + 1]?.index ?? source.length,
    ),
  }));
}

/** Названия `it`/`test` из файла компонентного теста. */
function testTitles(path: string): string[] {
  return testCases(readSource(path)).map((test) => test.title);
}

describe("семь экранов и шторок: компонентные тесты и состояния", () => {
  it("каждый экран объявлен и покрыт компонентным тестом", () => {
    expect(SCREENS).toHaveLength(7);
    expect(SCREENS.map((screen) => screen.name)).toEqual([
      "Глава",
      "Оглавление",
      "Диктовка",
      "Правка главы (с предпросмотром)",
      "Экспорт",
      "Черновики",
      "Просмотр черновика",
    ]);

    for (const screen of SCREENS) {
      for (const component of screen.components) {
        expect(readSource(component.module), component.module).toContain(
          `export function ${component.component}`,
        );
      }
      const titles = screen.tests.flatMap(testTitles);
      expect(titles.length, screen.name).toBeGreaterThanOrEqual(3);
    }
  });

  it("названия it закрепляют loading/empty/error/pending и русские тексты", () => {
    for (const screen of SCREENS) {
      const titles = screen.tests.flatMap(testTitles);
      for (const state of screen.states) {
        expect(
          titles.some((title) => title.includes(state)),
          `${screen.name}: нет it-теста «${state}»`,
        ).toBe(true);
      }
      // Интерфейс и названия сценариев — на русском, а не английские заглушки.
      expect(titles.join("\n"), screen.name).toMatch(/[А-Яа-яЁё]{4,}/u);
    }
  });

  it("«Экспорт» считает имя файла общим правилом и сверяет предпросмотр с квитанцией", () => {
    const screenSource = readSource("screens/ExportScreen.tsx");
    expect(screenSource).toMatch(/from "\.\.\/lib\/export-filename"/u);
    expect(screenSource).toMatch(/\bexportFileName\s*\(/u);
    expect(screenSource).not.toMatch(
      /\$\{previewTargetTitle\}\.\$\{FORMAT_EXTENSION/u,
    );
    const testSource = readSource("screens/ExportScreen.test.tsx");
    expect(testSource).toContain("serverExportFileName");
    expect(testSource).toContain(".export__preview-name");
    expect(testSource).toContain(".export__result-file");
  });

  it("названные it не пустые и не пропущены: в теле есть expect", () => {
    for (const screen of SCREENS) {
      for (const path of screen.tests) {
        const source = readSource(path);
        // Пропущенный `it.skip`/`it.todo`/`describe.skip` не закрывает состояние:
        // его заголовок не попал бы в проверку выше, а весь файл — в прогон.
        expect(source, path).not.toMatch(
          /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(/u,
        );
        for (const test of testCases(source)) {
          expect(test.title, `${path}: пустое название it`).not.toBe("");
          expect(test.body, `${path}: it «${test.title}» без expect`).toMatch(
            /expect\(/u,
          );
        }
      }
    }
  });
});

describe("initData не утекает в DOM и консоль", () => {
  const INIT_DATA_MARKER = "init-data-marker-7f3a-do-not-leak";
  const BOOK_ID = "11111111-1111-4111-8111-111111111111";
  const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";
  const EDIT_ID = "33333333-3333-4333-8333-333333333333";
  const DRAFT_ID = "44444444-4444-4444-8444-444444444444";

  const DRAFT_ITEM = {
    id: DRAFT_ID,
    title: null,
    state: "draft",
    formatStatus: "idle",
    preview: "Превью черновика",
    hasFormatted: false,
    target: null,
    createdAt: "2026-02-14T10:00:00.000Z",
    updatedAt: "2026-02-14T10:00:00.000Z",
  } as const;

  const DRAFT_DETAIL = {
    id: DRAFT_ID,
    title: null,
    state: "draft",
    formatStatus: "idle",
    rawText: "Полный текст черновика",
    formattedText: null,
    target: null,
    createdAt: "2026-02-14T10:00:00.000Z",
    updatedAt: "2026-02-14T10:00:00.000Z",
  } as const;

  /** Фейковый API: пустые книги и один черновик для открытия шторки. */
  function gateFetch(): typeof fetch {
    const impl = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const path = (raw.split("?")[0] ?? raw).replace(/^https?:\/\/[^/]+/u, "");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && path === "/api/books") {
        return jsonResponse({ books: [], activeBookId: null });
      }
      if (method === "GET" && path === "/api/dictation/texts") {
        return jsonResponse({ items: [DRAFT_ITEM] });
      }
      if (method === "GET" && path === `/api/dictation/texts/${DRAFT_ID}`) {
        return jsonResponse({ text: DRAFT_DETAIL });
      }
      return apiError(404, "not_found", "Не найдено.");
    }) as typeof fetch;
    return withTestSession(impl);
  }

  interface GateRoute {
    readonly name: string;
    readonly path: string;
    /** Что открыть после меню: шторка или существующая шторка маршрута. */
    readonly openSheet: (route: GateRoute) => Promise<void>;
  }

  const ROUTES: readonly GateRoute[] = [
    {
      name: "Глава (основной экран)",
      path: PATHS.home,
      openSheet: async () => undefined,
    },
    {
      name: "Оглавление",
      path: PATHS.toc,
      openSheet: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Новая книга" }));
        await screen.findByRole("dialog", { name: "Новая книга" });
      },
    },
    {
      name: "Старые книги (редирект)",
      path: "/books",
      openSheet: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Новая книга" }));
        await screen.findByRole("dialog", { name: "Новая книга" });
      },
    },
    {
      name: "Старые главы (редирект)",
      path: `/books/${BOOK_ID}/chapters`,
      openSheet: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Новая книга" }));
        await screen.findByRole("dialog", { name: "Новая книга" });
      },
    },
    { name: "Глава", path: PATHS.chapter(CHAPTER_ID), openSheet: async () => undefined },
    { name: "Диктовка", path: PATHS.dictation, openSheet: async () => undefined },
    {
      name: "Старый путь диктовки (редирект)",
      path: PATHS.dictate(CHAPTER_ID),
      openSheet: async () => undefined,
    },
    {
      name: "Правка",
      path: PATHS.edit(CHAPTER_ID),
      openSheet: async () => {
        await screen.findByRole("dialog", { name: "Правка главы" });
      },
    },
    {
      name: "Правка абзаца",
      path: PATHS.editParagraph(CHAPTER_ID, 0),
      openSheet: async () => {
        await screen.findByRole("dialog", { name: "Правка главы" });
      },
    },
    {
      name: "Предпросмотр",
      path: PATHS.editPreview(EDIT_ID),
      openSheet: async () => {
        await screen.findByRole("dialog", { name: "Предпросмотр правки" });
      },
    },
    { name: "Экспорт", path: PATHS.export, openSheet: async () => undefined },
    {
      name: "Черновики",
      path: PATHS.drafts,
      openSheet: async () => {
        fireEvent.click(await screen.findByRole("button", { name: "Открыть" }));
        await screen.findByRole("dialog", { name: "Просмотр черновика" });
      },
    },
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ни один экран, маршрут, открытое меню и шторка не выводят initData в разметку и консоль", async () => {
    const consoleSpies = (["log", "info", "warn", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );

    const expectNoMarkerInDom = (label: string): void => {
      const dom = document.documentElement.outerHTML;
      expect(dom, label).not.toContain(INIT_DATA_MARKER);
      expect(dom, label).not.toMatch(/query_id=|auth_date=|hash=[0-9a-f]/u);
    };

    for (const route of ROUTES) {
      const telegram = fakeTelegram(INIT_DATA_MARKER);
      const client = new ApiClient({
        getInitData: () => INIT_DATA_MARKER,
        fetchImpl: gateFetch(),
      });

      window.history.pushState({}, "", route.path);
      const view = render(<App telegram={telegram} client={client} />);

      // Экран отрисовался (заголовок есть), значит initData прошёл через
      // приложение: проверяем именно фактический DOM, а не исходники.
      await waitFor(() => {
        expect(document.querySelector("h1")).not.toBeNull();
      });
      expectNoMarkerInDom(route.name);

      // Меню-переплёт: открывается на каждом маршруте и тоже не раскрывает initData.
      const menuButton = screen.getByRole("button", {
        name: "Открыть меню блокнота",
      });
      fireEvent.click(menuButton);
      await screen.findByRole("dialog", { name: "Навигация по блокноту" });
      expectNoMarkerInDom(`${route.name}: меню`);
      fireEvent.click(screen.getByRole("button", { name: "Закрыть меню" }));
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Навигация по блокноту" }),
        ).toBeNull();
      });

      await route.openSheet(route);
      expectNoMarkerInDom(`${route.name}: шторка`);

      view.unmount();
    }

    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        expect(call.map(String).join(" ")).not.toContain(INIT_DATA_MARKER);
      }
    }
    expect(screen.queryByText(INIT_DATA_MARKER)).toBeNull();
  });
});
