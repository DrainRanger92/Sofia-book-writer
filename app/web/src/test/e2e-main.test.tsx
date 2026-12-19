/**
 * Сквозной e2e TMA (T-020): US-1…US-7 на моках Telegram WebApp и API.
 *
 * Один тестовый файл проходит путь автора как в браузере: реальный HTTP API на
 * `pg-mem` (initData, Origin, идемпотентность, лимиты), настоящие React-экраны
 * `web/src/routes.tsx` и фейковые внешние порты (ASR/LLM/Telegram/микрофон).
 * Сеть наружу, токены, `.env` и живой Postgres не используются; сервер, пул,
 * временные каталоги, QueryClient и таймеры закрываются в `afterEach`.
 *
 * Детали подмены (loopback-`fetch`, фейковый загрузчик, инъекция портов записи)
 * — в `e2e-harness.tsx`.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  render,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BooksResponse, ChapterStructure } from "@contracts";
import { DOCX_MIME_TYPE } from "../../../src/adapters/export/docx.js";
import { MARKDOWN_MIME_TYPE } from "../../../src/adapters/export/markdown.js";
import { buildEditPlan } from "../../../src/domain/edit-plan.js";
import { buildSignedInitData } from "../../../test/helpers/init-data.js";
import { PATHS } from "../paths";
import { App } from "../App";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  createAuthorClient,
  openTma,
  screenMain,
  useTmaFixture,
  type TmaE2EFixture,
} from "./e2e-harness";
import { chapterText, chapterTextBlock, expectCleanLogs } from "./e2e-helpers";
import { fakeTelegram } from "./fakes";

const BOOK_TITLE = "Роман о Софии";
const EMPTY_BOOK_TITLE = "Пустая книга";
const CHAPTER_TITLES = ["Начало", "Середина", "Финал"] as const;

const VOICE_RAW = "сырая голосовая диктовка";
const TEXT_RAW = "текст автора в мини-приложении";
const TEXT_FORMATTED = "Вторая часть рукописи.";
const EDITED_PARAGRAPH = "Короткий второй абзац.";
const EDIT_SUMMARY = "Сокращает второй абзац.";
const EDIT_INSTRUCTION = "Сократи второй абзац";
/** Та же дата, что у сервера экспорта в e2e-harness: имя файла детерминировано. */
const EXPORTED_AT = new Date("2026-02-14T23:30:00.000Z");
/** Telegram id подделанной подписи: сервер не должен создать такого автора. */
const FORGED_TELEGRAM_ID = 919_999;

const fixture = useTmaFixture();

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Подменяет только `new Date()` без аргументов (часы предпросмотра TMA),
 * оставляя `Date.now()` настоящим: подпись `initData` проверяется по реальному
 * времени сервера, а имя файла в квитанции — по фиксированной дате harness.
 */
function stubPreviewDate(date: Date): void {
  const RealDate = globalThis.Date;
  const ProxyDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      const nextArgs = args.length === 0 ? [date.getTime()] : args;
      return Reflect.construct(target, nextArgs, newTarget);
    },
  });
  vi.stubGlobal("Date", ProxyDate);
}

function requireFixture(): TmaE2EFixture {
  return fixture();
}

describe("e2e TMA: открытие мини-приложения и initData", () => {
  it("App открывается с валидным initData и не пускает с поддельным", async () => {
    const { server, aliceClient, aliceInitData } = requireFixture();

    const valid = renderAppHook(aliceClient, fakeTelegram(aliceInitData));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("У вас пока нет книг"),
    ).toBeInTheDocument();
    valid.unmount();

    const forgedInitData = buildSignedInitData({
      userId: FORGED_TELEGRAM_ID,
      firstName: "Подделка",
      username: "forged",
      hash: "00".repeat(32),
    });
    const forged = renderAppHook(
      createAuthorClient({ server }, forgedInitData),
      fakeTelegram(forgedInitData),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Откройте из бота" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("У вас пока нет книг")).toBeNull();
    forged.unmount();

    // Сервер не создал автора по подделанной подписи.
    expect(
      await requireFixture().app.repositories.authors.findByTelegramId(
        FORGED_TELEGRAM_ID,
      ),
    ).toBeNull();
  });
});

/** Рендер настоящего `<App>`: валидный/поддельный initData без подмены экранов. */
function renderAppHook(
  client: TmaE2EFixture["aliceClient"],
  telegram: ReturnType<typeof fakeTelegram>,
): RenderResult {
  // Основной экран `/` теперь «Глава»; сценарий открывает TMA со списка книг.
  window.history.replaceState({}, "", "/toc");
  return render(<App telegram={telegram} client={client} />);
}

describe("e2e TMA: основной путь автора через шесть экранов", () => {
  it("создаёт книгу и главы, диктует голосом и текстом, правит, отменяет и экспортирует", async () => {
    const f = requireFixture();
    const user = userEvent.setup();
    const view = openTma({ fixture: f });

    // --- Единое «Оглавление»: TMA открывается с валидным initData.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Оглавление" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("У вас пока нет книг")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Новая книга" }));
    const newBookDialog = await screen.findByRole("dialog", {
      name: "Новая книга",
    });
    await user.type(
      within(newBookDialog).getByLabelText("Название книги"),
      BOOK_TITLE,
    );
    await user.click(
      within(newBookDialog).getByRole("button", { name: "Создать" }),
    );
    const bookRow = await screenMain().findByText(BOOK_TITLE);
    const bookCard = bookRow.closest("li") as HTMLElement;
    expect(bookCard.querySelector(".book__badge")).toHaveTextContent("Активная");

    // --- Главы книги в карточке: три главы, активной становится последняя.
    for (const title of CHAPTER_TITLES) {
      await user.click(
        await within(bookCard).findByRole("button", {
          name: /^Добавить главу/u,
        }),
      );
      const chapterDialog = await screen.findByRole("dialog", {
        name: "Добавить главу",
      });
      await user.type(
        within(chapterDialog).getByLabelText("Название главы"),
        title,
      );
      await user.click(
        within(chapterDialog).getByRole("button", { name: "Добавить главу" }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      await screenMain().findByText(title);
    }
    expect(
      await within(bookCard).findByText("Глав: 3 · Всего: 0 слов"),
    ).toBeInTheDocument();
    const finaleRow = screenMain().getByText("Финал").closest("li") as HTMLElement;
    expect(within(finaleRow).getByText("Активная")).toBeInTheDocument();

    // Переключение активной главы: активной становится «Начало».
    const firstRow = screenMain().getByText("Начало").closest("li") as HTMLElement;
    await user.click(
      within(firstRow).getByRole("button", { name: /^Сделать активной/u }),
    );
    await waitFor(() => {
      expect(within(firstRow).getByText("Активная")).toBeInTheDocument();
    });
    expect(within(finaleRow).queryByText("Активная")).toBeNull();

    const books = await f.aliceClient.get<BooksResponse>("/api/books");
    const bookId = books.books.find((book) => book.title === BOOK_TITLE)?.id ?? "";
    const structure = await f.aliceClient.get<ChapterStructure>(
      `/api/books/${bookId}/chapters`,
    );
    const startChapterId =
      structure.chapters.find((chapter) => chapter.title === "Начало")?.id ?? "";

    // --- Экран «Глава»: полный текст и действия.
    await user.click(within(firstRow).getByRole("button", { name: /^Открыть/u }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Глава" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Начало" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Глава пока пустая")).toBeInTheDocument();

    // --- Экран «Диктовка»: голос через фейковую запись и настоящий HTTP API.
    f.script.transcripts.push(VOICE_RAW);
    await user.click(screen.getByRole("link", { name: "Диктовать" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Глава: Начало/u)).toBeInTheDocument();
    expect(screen.getByText("До 10 минут · сначала попадёт в черновик")).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(
      await screen.findByRole("button", { name: "Остановить и сохранить" }),
    );
    // Стоп записи сразу ведёт в «Черновики»: текст сохранён черновиком, глава
    // пуста до явного подтверждения.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Черновики" }),
    ).toBeInTheDocument();
    const voicePreview = await screen.findByText(VOICE_RAW);
    expect(screen.queryByText("Текст в главе «Начало»")).toBeNull();
    expect(f.uploader.requests).toHaveLength(1);
    expect(f.uploader.requests[0]?.contentType).toContain("audio/webm");
    // Байты записи дошли до сервера и до фейкового ASR.
    expect(f.asr.calls).toHaveLength(1);
    expect(f.asr.calls[0]?.mimeType).toContain("audio/webm");
    expect((f.asr.calls[0]?.data.length ?? 0)).toBeGreaterThan(0);
    expect(f.messaging.documents).toHaveLength(0);
    expect((await chapterText(f.aliceClient, startChapterId)).chapter.text).toBe("");

    // «Записать» в карточке черновика — явное подтверждение записи в главу.
    const voiceCard = voicePreview.closest("article") as HTMLElement;
    await user.click(within(voiceCard).getByRole("button", { name: "Записать" }));
    expect(
      await screen.findByText("Текст записан в главу «Начало»."),
    ).toBeInTheDocument();
    await waitFor(async () => {
      expect(
        (await chapterText(f.aliceClient, startChapterId)).chapter.text,
      ).toBe(VOICE_RAW);
    });
    expect(f.script.formats.get(VOICE_RAW)).toBeUndefined();

    // --- Текстовая диктовка в ту же активную главу.
    await view.router.navigate(PATHS.dictation);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Диктовка" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Глава: Начало/u)).toBeInTheDocument();
    f.script.formats.set(TEXT_RAW, TEXT_FORMATTED);
    await user.click(await screen.findByRole("tab", { name: "Текст" }));
    await user.type(screen.getByLabelText("Текст диктовки"), TEXT_RAW);
    await user.click(screen.getByRole("button", { name: "Отправить текст" }));
    await waitFor(() => {
      expect(screen.getAllByText(TEXT_FORMATTED).length).toBeGreaterThan(0);
    });

    // Возврат в главу: оба фрагмента на месте, объём пересчитан.
    await user.click(screen.getByRole("link", { name: "Открыть главу" }));
    const fullText = `${VOICE_RAW}\n\n${TEXT_FORMATTED}`;
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(fullText);
    });
    expect(screen.getByText("Позиция 1 · 6 слов")).toBeInTheDocument();

    // --- Экран «Правка главы»: текстовая инструкция → предпросмотр.
    f.script.plan = async (input) =>
      buildEditPlan({
        summary: EDIT_SUMMARY,
        operations: [
          { type: "shorten_paragraph", paragraphIndex: 1, text: EDITED_PARAGRAPH },
        ],
        chapterText: input.chapterText,
      });
    await user.click(screen.getByRole("link", { name: "Правка главы" }));
    expect(
      await screen.findByRole("dialog", { name: "Правка главы" }),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("tab", { name: "Текстом" }));
    await user.type(
      screen.getByRole("textbox", { name: "Что изменить в главе" }),
      EDIT_INSTRUCTION,
    );
    await user.click(screen.getByRole("button", { name: "Составить план" }));

    // --- Шторка «Правка главы», шаг предпросмотра: summary и «ДО»/«ПОСЛЕ».
    const preview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    expect(await within(preview).findByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect(within(preview).getByText("ДО")).toBeInTheDocument();
    expect(within(preview).getByText(TEXT_FORMATTED)).toBeInTheDocument();
    expect(within(preview).getByText("ПОСЛЕ")).toBeInTheDocument();
    expect(within(preview).getByText(EDITED_PARAGRAPH)).toBeInTheDocument();

    // «Применить» меняет текст главы.
    await user.click(screen.getByRole("button", { name: "Применить" }));
    const afterEdit = `${VOICE_RAW}\n\n${EDITED_PARAGRAPH}`;
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(afterEdit);
    });

    // --- «Отменить последнюю правку» восстанавливает `before_text`.
    await user.click(
      screen.getByRole("button", { name: "Отменить последнюю правку" }),
    );
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(fullText);
    });
    expect(
      screen.getByText(/Правка отменена\. В главе снова 6 слов/u),
    ).toBeInTheDocument();

    // --- Экран «Экспорт»: Markdown отправлен в чат бота, TMA показывает успех.
    // Дата предпросмотра совпадает с фиксированной датой сервера в harness.
    stubPreviewDate(EXPORTED_AT);
    await user.click(screen.getByRole("link", { name: "Экспорт" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Экспорт" }),
    ).toBeInTheDocument();
    // Ссылка из главы открывает экспорт с предвыбором книги и главы.
    expect(await screen.findByRole("radio", { name: "Глава" })).toBeChecked();
    expect((screen.getByLabelText("Книга") as HTMLSelectElement).value).not.toBe("");
    const previewName = (): string =>
      document.querySelector(".export__preview-name")?.textContent ?? "";
    const receiptName = (): string =>
      document.querySelector(".export__result-file")?.textContent ?? "";
    // Экспортируем всю книгу: оба файла — в чат автора.
    await user.click(screen.getByRole("radio", { name: "Вся книга" }));
    await user.click(await screen.findByRole("radio", { name: "Markdown" }));
    // Предпросмотр — серверное имя: слаг, дата UTC и расширение.
    const markdownPreview = previewName();
    expect(markdownPreview).toMatch(
      /^Будет отправлен: roman-o-sofii-\d{4}-\d{2}-\d{2}\.md$/u,
    );
    const markdownFilename = markdownPreview.replace("Будет отправлен: ", "");
    await user.click(screen.getByRole("button", { name: "Отправить файл в чат" }));
    expect(await screen.findByText("Файл отправлен в чат бота")).toBeInTheDocument();
    // Квитанция совпадает с предпросмотром и с именем файла в чате.
    const markdownReceipt = receiptName();
    expect(markdownReceipt).toBe(markdownFilename);
    expect(markdownReceipt).toMatch(/^roman-o-sofii-\d{4}-\d{2}-\d{2}\.md$/u);

    expect(f.messaging.documents).toHaveLength(1);
    const markdown = f.messaging.documents[0];
    expect(markdown?.chatId).toBe(ALICE_TELEGRAM_ID);
    expect(markdown?.document.mimeType).toBe(MARKDOWN_MIME_TYPE);
    expect(markdown?.document.filename).toBe(markdownReceipt);
    expect(new TextDecoder().decode(markdown?.document.data)).toBe(
      `# ${BOOK_TITLE}\n\n## Начало\n\n${fullText}\n\n## Середина\n\n## Финал\n`,
    );

    // DOCX — второй файл в тот же чат, тоже сверяется с предпросмотром.
    await user.click(screen.getByRole("radio", { name: "DOCX" }));
    const docxPreview = previewName();
    expect(docxPreview).toMatch(
      /^Будет отправлен: roman-o-sofii-\d{4}-\d{2}-\d{2}\.docx$/u,
    );
    const docxFilename = docxPreview.replace("Будет отправлен: ", "");
    await user.click(screen.getByRole("button", { name: "Отправить файл в чат" }));
    await waitFor(() => {
      expect(f.messaging.documents).toHaveLength(2);
      expect(receiptName()).toBe(docxFilename);
    });
    expect(receiptName()).toMatch(/^roman-o-sofii-\d{4}-\d{2}-\d{2}\.docx$/u);
    const docx = f.messaging.documents[1];
    expect(docx?.chatId).toBe(ALICE_TELEGRAM_ID);
    expect(docx?.document.mimeType).toBe(DOCX_MIME_TYPE);
    expect(docx?.document.filename).toBe(receiptName());
    expect(docx?.document.data.byteLength).toBeGreaterThan(0);

    // Пустая книга: файл не создаётся, TMA показывает сообщение.
    await view.router.navigate(PATHS.books);
    await user.click(await screen.findByRole("button", { name: "Новая книга" }));
    const emptyBookDialog = await screen.findByRole("dialog", {
      name: "Новая книга",
    });
    await user.type(
      within(emptyBookDialog).getByLabelText("Название книги"),
      EMPTY_BOOK_TITLE,
    );
    await user.click(
      within(emptyBookDialog).getByRole("button", { name: "Создать" }),
    );
    expect(await screenMain().findByText(EMPTY_BOOK_TITLE)).toBeInTheDocument();
    await view.router.navigate(PATHS.export);
    await user.click(await screen.findByRole("radio", { name: "Markdown" }));
    await user.click(screen.getByRole("button", { name: "Отправить файл в чат" }));
    expect(await screen.findByText("Экспортировать нечего")).toBeInTheDocument();
    expect(f.messaging.documents).toHaveLength(2);

    // Переключение активной книги возвращает выбор на «Роман о Софии».
    await view.router.navigate(PATHS.books);
    await screen.findByRole("heading", { level: 1, name: "Оглавление" });
    const firstBookRow = (await screenMain().findByText(BOOK_TITLE)).closest(
      "li",
    ) as HTMLElement;
    await user.click(
      within(firstBookRow).getByRole("button", { name: /^Выбрать/u }),
    );
    await waitFor(() => {
      expect(firstBookRow.querySelector(".book__badge")).not.toBeNull();
    });
    const booksAfterSwitch = await f.aliceClient.get<BooksResponse>("/api/books");
    expect(
      booksAfterSwitch.books.find((book) => book.title === BOOK_TITLE)?.isActive,
    ).toBe(true);
    expect(
      booksAfterSwitch.books.find((book) => book.title === EMPTY_BOOK_TITLE)
        ?.isActive,
    ).toBe(false);

    // Временные каталоги: `.part`-файлов нет, файлов экспорта не осталось.
    expect(await readdir(join(f.audioDir, "incoming"))).toEqual([]);
    expect(await readdir(f.exportDir)).toEqual([]);

    // Логи сервера и сервисов не содержат текста рукописи и данных автора.
    expect(f.logs.entries.length).toBeGreaterThan(0);
    expect(f.server.logs.length).toBeGreaterThan(0);
    const logText = JSON.stringify([...f.logs.entries, ...f.server.logs]);
    for (const marker of [
      BOOK_TITLE,
      EMPTY_BOOK_TITLE,
      TEXT_FORMATTED,
      EDITED_PARAGRAPH,
      VOICE_RAW,
      TEXT_RAW,
      ALICE_USERNAME,
      ALICE_FIRST_NAME,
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
        BOOK_TITLE,
        EMPTY_BOOK_TITLE,
        CHAPTER_TITLES[0],
        CHAPTER_TITLES[1],
        CHAPTER_TITLES[2],
        TEXT_FORMATTED,
        EDITED_PARAGRAPH,
        VOICE_RAW,
        TEXT_RAW,
        EDIT_INSTRUCTION,
        EDIT_SUMMARY,
        ALICE_USERNAME,
        ALICE_FIRST_NAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
