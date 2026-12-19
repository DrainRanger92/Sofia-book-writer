/**
 * UI-гейты мини-приложения (T-018).
 *
 * - шесть пользовательских экранов (у T-015 два маршрута — «Правка» и
 *   «Предпросмотр правки»; «Книги» и «Главы» объединены в «Оглавление»)
 *   объявлены и покрыты компонентными тестами;
 * - названия `it` в тестах экранов закрепляют состояния loading/empty/error/
 *   pending и русские тексты: поведение проверяется в самих компонентных
 *   тестах, а гейт не даёт потерять сценарий при переписывании файла и не
 *   принимает пустое `it("…", () => {})` или пропущенный `it.skip` за проверку;
 * - `initData` не попадает в DOM и консоль ни на одном маршруте.
 *
 * Запрет `innerHTML`/Telegram SDK, границы адаптера и сканирование сборки —
 * один источник истины `test/web-build.test.ts` (проект `node`). Тема,
 * safe-area, 44×44 px и mobile-first — `telegram/context.test.tsx` и
 * `styles/tokens.test.ts`, чтобы CSS-токены не дублировались в двух гейтах.
 *
 * Тесты не ходят в сеть: `fetch` подменён ответом `404`, сеть и Telegram не
 * используются.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { ApiClient } from "../api/client";
import { PATHS } from "../paths";
import { apiError, fakeTelegram } from "./fakes";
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
  /** У T-015 два модуля-маршрута, у остальных экранов — один. */
  readonly components: readonly ScreenComponent[];
  readonly tests: readonly string[];
  /**
   * Подстроки названий `it`, которые обязаны быть в тестах экрана: загрузка,
   * пустое состояние, ошибка или pending. Так гейт привязан к проверяемому
   * поведению, а не к регэкспам по исходнику теста.
   */
  readonly states: readonly string[];
}

/** Шесть экранов мини-приложения и их компонентные тесты. */
const SCREENS: readonly ScreenGate[] = [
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
    ],
  },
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
      "оформляет вкладки и панели диктовки",
      "audio → draft → format",
      "переходит на /drafts",
      "без активной главы",
      "не показывает промежуточную расшифровку",
      "повтор с тем же Idempotency-Key",
    ],
  },
  {
    name: "Правка (с предпросмотром)",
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
    ],
  },
  {
    name: "Черновики",
    components: [
      { module: "screens/DraftsScreen.tsx", component: "DraftsScreen" },
      { module: "screens/DraftSheet.tsx", component: "DraftSheet" },
    ],
    tests: [
      "screens/DraftsScreen.test.tsx",
      "screens/DraftSheet.test.tsx",
    ],
    states: [
      "Загрузка черновиков",
      "список и статусы",
      "раскрывает полный длинный текст",
      "выбирает книгу и главу",
      "блокирует кнопки элемента",
      "пустое состояние",
      "ошибка сети показывает русский текст и повтор",
      "опрос",
      "оформляет карточки черновиков",
      "серверный поиск",
      "Ничего не найдено",
      "ошибка поиска",
      "переименовывает",
      "400",
      "404",
      "draft_saved",
      "удаляет с инлайн-подтверждением",
      "счётчик в меню",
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

describe("шесть экранов: компонентные тесты и состояния", () => {
  it("каждый экран объявлен и покрыт компонентным тестом", () => {
    expect(SCREENS).toHaveLength(6);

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

  const ROUTES: ReadonlyArray<{ name: string; path: string }> = [
    { name: "Глава (основной экран)", path: PATHS.home },
    { name: "Оглавление", path: PATHS.toc },
    { name: "Старые книги (редирект)", path: "/books" },
    { name: "Старые главы (редирект)", path: `/books/${BOOK_ID}/chapters` },
    { name: "Глава", path: PATHS.chapter(CHAPTER_ID) },
    { name: "Диктовка", path: PATHS.dictation },
    { name: "Старый путь диктовки (редирект)", path: PATHS.dictate(CHAPTER_ID) },
    { name: "Правка", path: PATHS.edit(CHAPTER_ID) },
    { name: "Предпросмотр", path: PATHS.editPreview(EDIT_ID) },
    { name: "Экспорт", path: PATHS.export },
    { name: "Черновики", path: PATHS.drafts },
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ни один экран не выводит initData в разметку, атрибуты и консоль", async () => {
    const consoleSpies = (["log", "info", "warn", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );

    for (const route of ROUTES) {
      const telegram = fakeTelegram(INIT_DATA_MARKER);
      const client = new ApiClient({
        getInitData: () => INIT_DATA_MARKER,
        fetchImpl: withTestSession((async () =>
          apiError(404, "not_found", "Не найдено.")) as typeof fetch),
      });

      window.history.pushState({}, "", route.path);
      const view = render(<App telegram={telegram} client={client} />);

      // Экран отрисовался (заголовок есть), значит initData прошёл через
      // приложение: проверяем именно фактический DOM, а не исходники.
      await waitFor(() => {
        expect(document.querySelector("h1")).not.toBeNull();
      });
      const dom = document.documentElement.outerHTML;
      expect(dom, route.name).not.toContain(INIT_DATA_MARKER);
      expect(dom, route.name).not.toMatch(/query_id=|auth_date=|hash=[0-9a-f]/u);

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
