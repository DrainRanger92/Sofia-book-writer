/**
 * e2e TMA (T-020): правка главы голосом и текстом.
 *
 * Инструкция уходит в реальный `/api/edits/audio|text`, предпросмотр читается
 * из `GET /api/edits/:id`, решение — `apply`/`reject`/`undo`. Проверяется, что
 * до решения текст не меняется, «Применить» меняет его, «Отменить» — нет,
 * `/undo` восстанавливает `before_text`, а устаревший план и повторное решение
 * обрабатываются сервером и показываются в TMA.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import {
  EDIT_PARAGRAPH_NOT_FOUND_MESSAGE,
  EDIT_SCOPE_VIOLATION_MESSAGE,
} from "../../../src/api/contracts.js";
import { buildEditPlan } from "../../../src/domain/edit-plan.js";
import { PATHS } from "../paths";
import {
  applyEditViaApi,
  chapterText,
  chapterTextBlock,
  dictateTextViaApi,
  expectApiFailure,
  expectCleanLogs,
  occurrences,
  proposeEditViaApi,
  seedBookWithChapter,
} from "./e2e-helpers";
import {
  ALICE_FIRST_NAME,
  ALICE_TELEGRAM_ID,
  ALICE_USERNAME,
  openTma,
  useTmaFixture,
  type TmaE2EFixture,
} from "./e2e-harness";

const CHAPTER_TEXT = "Первый абзац.\n\nВторой абзац длинный.\n\nТретий абзац.";
const SECOND_PARAGRAPH = "Второй абзац длинный.";
const EDITED_PARAGRAPH = "Второй абзац короткий.";
const EDIT_SUMMARY = "Сокращает второй абзац.";
const EDIT_INSTRUCTION = "Сократи второй абзац";
const ADDITION = "Дописано после правки.";
const INVALID_PARAGRAPH_INSTRUCTION = "Сократи несуществующий абзац";
const SCOPE_INSTRUCTION = "Сократи только второй абзац";
const STALE_INSTRUCTION = "Сократи второй абзац после дополнения";

const fixture = useTmaFixture();

async function seedChapter(f: TmaE2EFixture): Promise<string> {
  const { chapterId } = await seedBookWithChapter(
    f.aliceClient,
    "Повесть",
    "Глава первая",
  );
  // Текст задаётся через тот же API диктовки: LLM-форматирование в фейке
  // возвращает текст как есть, поэтому абзацы и переводы строк сохраняются.
  await dictateTextViaApi(f.aliceClient, CHAPTER_TEXT);
  return chapterId;
}

function shortenPlan(f: TmaE2EFixture, text = EDITED_PARAGRAPH): void {
  f.script.plan = async (input) =>
    buildEditPlan({
      summary: EDIT_SUMMARY,
      operations: [{ type: "shorten_paragraph", paragraphIndex: 1, text }],
      chapterText: input.chapterText,
    });
}

describe("e2e TMA: правка главы", () => {
  it("голосовая правка показывает summary и фрагмент, «Применить» меняет текст, /undo возвращает before_text", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const chapterId = await seedChapter(f);
    shortenPlan(f);
    f.script.transcripts.push(EDIT_INSTRUCTION);
    const before = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(before).toBe(CHAPTER_TEXT);

    openTma({ fixture: f, initialEntries: [PATHS.edit(chapterId)] });
    expect(
      await screen.findByRole("dialog", { name: "Правка главы" }),
    ).toBeInTheDocument();
    // Инструкция голосом: фейковая запись → реальный `/api/edits/audio`.
    await user.click(await screen.findByRole("button", { name: "Начать запись" }));
    await user.click(
      await screen.findByRole("button", { name: "Остановить и отправить" }),
    );

    const preview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    expect(await within(preview).findByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect(within(preview).getByText("ДО")).toBeInTheDocument();
    expect(within(preview).getByText(SECOND_PARAGRAPH)).toBeInTheDocument();
    expect(within(preview).getByText("ПОСЛЕ")).toBeInTheDocument();
    expect(within(preview).getByText(EDITED_PARAGRAPH)).toBeInTheDocument();
    // До решения текст главы не изменился.
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(before);

    await user.click(screen.getByRole("button", { name: "Применить" }));
    const afterApply = `${"Первый абзац."}\n\n${EDITED_PARAGRAPH}\n\nТретий абзац.`;
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(afterApply);
    });
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterApply,
    );

    // Отмена последней правки: сервер возвращает ровно `before_text`.
    await user.click(
      await screen.findByRole("button", { name: "Отменить последнюю правку" }),
    );
    await waitFor(() => {
      expect(chapterTextBlock().textContent).toBe(CHAPTER_TEXT);
    });
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );
    expect(f.uploader.requests).toHaveLength(1);
    expect(f.asr.calls).toHaveLength(1);
    expectCleanLogs(
      f,
      [
        CHAPTER_TEXT,
        SECOND_PARAGRAPH,
        EDITED_PARAGRAPH,
        EDIT_SUMMARY,
        EDIT_INSTRUCTION,
        "Повесть",
        "Глава первая",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("«Отменить» не меняет текст, устаревший план и повторное решение обрабатываются", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const chapterId = await seedChapter(f);
    shortenPlan(f);
    const view = openTma({ fixture: f, initialEntries: [PATHS.chapter(chapterId)] });
    await screen.findByRole("heading", { level: 2, name: "Глава первая" });

    // «Отменить» на предпросмотре: отказ, текст не меняется.
    const rejected = await proposeEditViaApi(f.aliceClient, EDIT_INSTRUCTION);
    await view.router.navigate(PATHS.editPreview(rejected.editId));
    expect(
      await screen.findByRole("dialog", { name: "Предпросмотр правки" }),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Назад" }));
    await waitFor(() => {
      expect(view.router.state.location.pathname).not.toBe(
        PATHS.editPreview(rejected.editId),
      );
    });
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );

    // Устаревший план: после предложения глава изменилась, `base_hash` не
    // совпадает, сервер отвечает `409 edit_stale`, TMA объясняет следующий шаг.
    const stale = await proposeEditViaApi(f.aliceClient, EDIT_INSTRUCTION);
    await dictateTextViaApi(f.aliceClient, ADDITION);
    const staleText = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(occurrences(staleText, ADDITION)).toBe(1);
    await view.router.navigate(PATHS.editPreview(stale.editId));
    const stalePreview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    await within(stalePreview).findByText(EDIT_SUMMARY);
    // Фрагмент сохранённого плана не теряется и у устаревшей правки.
    expect(within(stalePreview).getByText("ДО")).toBeInTheDocument();
    expect(within(stalePreview).getByText(SECOND_PARAGRAPH)).toBeInTheDocument();
    expect(within(stalePreview).getByText(EDITED_PARAGRAPH)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Применить" }));
    expect(
      await screen.findByText(
        "Глава изменилась после предпросмотра. Постройте правку заново.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      staleText,
    );

    // Повторное решение: правка уже применена сервером, повтор — `409`.
    const decided = await proposeEditViaApi(f.aliceClient, EDIT_INSTRUCTION);
    const applied = await applyEditViaApi(f.aliceClient, decided.editId);
    expect(applied.kind).toBe("applied");
    const afterDecision = applied.chapter.text;
    await expectApiFailure(
      applyEditViaApi(f.aliceClient, decided.editId),
      409,
      "edit_already_decided",
    );
    await view.router.navigate(PATHS.editPreview(decided.editId));
    await screen.findByText(EDIT_SUMMARY);
    await user.click(await screen.findByRole("button", { name: "Применить" }));
    expect(
      await screen.findByText("Решение по правке уже принято."),
    ).toBeInTheDocument();
    expect(screen.getByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      afterDecision,
    );

    // «Применить» меняет текст ровно один раз: без задвоения абзаца.
    expect(occurrences(afterDecision, EDITED_PARAGRAPH)).toBe(1);
    expectCleanLogs(
      f,
      [
        CHAPTER_TEXT,
        SECOND_PARAGRAPH,
        EDITED_PARAGRAPH,
        EDIT_SUMMARY,
        EDIT_INSTRUCTION,
        ADDITION,
        "Повесть",
        "Глава первая",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("тап по абзацу открывает шторку с областью, перезагрузка /edits/:id сохраняет предпросмотр, «Назад» возвращает к инструкции с областью", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const chapterId = await seedChapter(f);
    shortenPlan(f);

    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.home],
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Глава" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Глава первая" }),
    ).toBeInTheDocument();
    expect(chapterTextBlock().textContent).toBe(CHAPTER_TEXT);

    // Абзацы основного экрана «Глава» доступны как кнопки; тап по второму
    // открывает шторку правки с областью `?paragraph=1`.
    const paragraphs = Array.from(
      document.querySelectorAll<HTMLElement>(".chapter-view__paragraph"),
    );
    expect(paragraphs).toHaveLength(3);
    await user.click(paragraphs[1]!);
    await waitFor(() => {
      expect(view.router.state.location.pathname).toBe(
        `/chapters/${chapterId}/edit`,
      );
      expect(view.router.state.location.search).toBe("?paragraph=1");
    });
    const sheet = await screen.findByRole("dialog", { name: "Правка главы" });
    expect(
      await within(sheet).findByText("Правка абзаца 2"),
    ).toBeInTheDocument();

    await user.click(within(sheet).getByRole("tab", { name: "Текстом" }));
    await user.type(
      within(sheet).getByRole("textbox", { name: "Что изменить в главе" }),
      SCOPE_INSTRUCTION,
    );
    await user.click(
      within(sheet).getByRole("button", { name: "Составить план" }),
    );

    const preview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    expect(await within(preview).findByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect(
      within(preview).getByText("Абзац 2 · глава «Глава первая»"),
    ).toBeInTheDocument();
    expect(within(preview).getByText(SECOND_PARAGRAPH)).toBeInTheDocument();
    expect(within(preview).getByText(EDITED_PARAGRAPH)).toBeInTheDocument();
    const editId = view.router.state.location.pathname.split("/").pop() ?? "";
    expect(editId).not.toBe("");
    // До решения текст главы не изменился.
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );

    // «Перезагрузка» /edits/:id: новый экран восстанавливает предпросмотр из API.
    view.unmount();
    const reloaded = openTma({
      fixture: f,
      initialEntries: [PATHS.editPreview(editId)],
    });
    const restored = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    expect(await within(restored).findByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect(
      within(restored).getByText("Абзац 2 · глава «Глава первая»"),
    ).toBeInTheDocument();
    expect(within(restored).getByText(EDITED_PARAGRAPH)).toBeInTheDocument();

    // «Назад» — отказ без изменения текста; возврат к шагу инструкции с
    // сохранённой областью из подсказки сессии.
    await user.click(
      within(restored).getByRole("button", { name: "Назад" }),
    );
    await waitFor(() => {
      expect(reloaded.router.state.location.pathname).toBe(
        `/chapters/${chapterId}/edit`,
      );
      expect(reloaded.router.state.location.search).toBe("?paragraph=1");
    });
    const instructionSheet = await screen.findByRole("dialog", {
      name: "Правка главы",
    });
    expect(
      await within(instructionSheet).findByText("Правка абзаца 2"),
    ).toBeInTheDocument();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );

    expectCleanLogs(
      f,
      [
        CHAPTER_TEXT,
        SECOND_PARAGRAPH,
        EDITED_PARAGRAPH,
        EDIT_SUMMARY,
        SCOPE_INSTRUCTION,
        "Глава первая",
        "Повесть",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("400 invalid_paragraph и 422 scope_violation показываются в шторке, сохраняют инструкцию и не меняют главу", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const chapterId = await seedChapter(f);
    const view = openTma({
      fixture: f,
      initialEntries: [PATHS.editParagraph(chapterId, 99)],
    });
    const invalidSheet = await screen.findByRole("dialog", {
      name: "Правка главы",
    });
    expect(
      await within(invalidSheet).findByText("Правка абзаца 100"),
    ).toBeInTheDocument();

    await user.click(within(invalidSheet).getByRole("tab", { name: "Текстом" }));
    const invalidInput = within(invalidSheet).getByRole("textbox", {
      name: "Что изменить в главе",
    });
    await user.type(invalidInput, INVALID_PARAGRAPH_INSTRUCTION);
    await user.click(
      within(invalidSheet).getByRole("button", { name: "Составить план" }),
    );
    expect(
      await within(invalidSheet).findByText(EDIT_PARAGRAPH_NOT_FOUND_MESSAGE),
    ).toBeInTheDocument();
    expect(invalidInput).toHaveValue(INVALID_PARAGRAPH_INSTRUCTION);
    expect(f.llm.plans).toHaveLength(0);
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );

    // Валидный номер абзаца, но план пытается изменить другой абзац: 422.
    f.script.plan = async (input) =>
      buildEditPlan({
        summary: EDIT_SUMMARY,
        operations: [
          { type: "shorten_paragraph", paragraphIndex: 0, text: "Первый абзац." },
        ],
        chapterText: input.chapterText,
      });
    await view.router.navigate(PATHS.editParagraph(chapterId, 1));
    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Правка главы" }),
      ).toHaveTextContent("Правка абзаца 2");
    });
    const scopeSheet = screen.getByRole("dialog", { name: "Правка главы" });
    await user.click(within(scopeSheet).getByRole("tab", { name: "Текстом" }));
    const scopeInput = within(scopeSheet).getByRole("textbox", {
      name: "Что изменить в главе",
    });
    await user.type(scopeInput, SCOPE_INSTRUCTION);
    await user.click(
      within(scopeSheet).getByRole("button", { name: "Составить план" }),
    );
    expect(
      await within(scopeSheet).findByText(EDIT_SCOPE_VIOLATION_MESSAGE),
    ).toBeInTheDocument();
    expect(scopeInput).toHaveValue(SCOPE_INSTRUCTION);
    expect(
      screen.queryByRole("dialog", { name: "Предпросмотр правки" }),
    ).toBeNull();
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      CHAPTER_TEXT,
    );

    expectCleanLogs(
      f,
      [
        CHAPTER_TEXT,
        SECOND_PARAGRAPH,
        EDIT_SUMMARY,
        INVALID_PARAGRAPH_INSTRUCTION,
        SCOPE_INSTRUCTION,
        "Глава первая",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });

  it("409 edit_stale сохраняет предпросмотр и позволяет построить правку заново с областью, затем применить", async () => {
    const f = fixture();
    const user = userEvent.setup();
    const chapterId = await seedChapter(f);
    openTma({
      fixture: f,
      initialEntries: [PATHS.editParagraph(chapterId, 1)],
    });
    const sheet = await screen.findByRole("dialog", { name: "Правка главы" });
    await within(sheet).findByText("Правка абзаца 2");
    await user.click(within(sheet).getByRole("tab", { name: "Текстом" }));
    await user.type(
      within(sheet).getByRole("textbox", { name: "Что изменить в главе" }),
      EDIT_INSTRUCTION,
    );
    shortenPlan(f);
    await user.click(
      within(sheet).getByRole("button", { name: "Составить план" }),
    );
    const preview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    await within(preview).findByText(EDIT_SUMMARY);
    // Глава меняется после предпросмотра: применение даёт 409 edit_stale.
    await dictateTextViaApi(f.aliceClient, ADDITION);
    const staleText = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    await user.click(within(preview).getByRole("button", { name: "Применить" }));
    expect(
      await within(preview).findByText(
        "Глава изменилась после предпросмотра. Постройте правку заново.",
      ),
    ).toBeInTheDocument();
    expect(within(preview).getByText(EDIT_SUMMARY)).toBeInTheDocument();
    expect(
      within(preview).getByRole("link", { name: "Построить правку заново" }),
    ).toHaveAttribute(
      "href",
      `/chapters/${chapterId}/edit?paragraph=1`,
    );
    expect((await chapterText(f.aliceClient, chapterId)).chapter.text).toBe(
      staleText,
    );

    // Повтор: новая правка после изменения главы с той же областью абзаца.
    await user.click(
      within(preview).getByRole("link", { name: "Построить правку заново" }),
    );
    const rebuild = await screen.findByRole("dialog", { name: "Правка главы" });
    await within(rebuild).findByText("Правка абзаца 2");
    await user.click(within(rebuild).getByRole("tab", { name: "Текстом" }));
    await user.type(
      within(rebuild).getByRole("textbox", { name: "Что изменить в главе" }),
      STALE_INSTRUCTION,
    );
    shortenPlan(f);
    await user.click(
      within(rebuild).getByRole("button", { name: "Составить план" }),
    );
    const retriedPreview = await screen.findByRole("dialog", {
      name: "Предпросмотр правки",
    });
    await within(retriedPreview).findByText(EDIT_SUMMARY);
    await user.click(
      within(retriedPreview).getByRole("button", { name: "Применить" }),
    );
    const expected = `Первый абзац.\n\n${EDITED_PARAGRAPH}\n\nТретий абзац.\n\n${ADDITION}`;
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(chapterTextBlock().textContent).toBe(expected);
    });
    const finalText = (await chapterText(f.aliceClient, chapterId)).chapter.text;
    expect(finalText).toBe(expected);
    expect(occurrences(finalText, EDITED_PARAGRAPH)).toBe(1);
    expect(occurrences(finalText, ADDITION)).toBe(1);

    expectCleanLogs(
      f,
      [
        CHAPTER_TEXT,
        SECOND_PARAGRAPH,
        EDITED_PARAGRAPH,
        EDIT_SUMMARY,
        EDIT_INSTRUCTION,
        STALE_INSTRUCTION,
        ADDITION,
        "Глава первая",
        ALICE_FIRST_NAME,
        ALICE_USERNAME,
        String(ALICE_TELEGRAM_ID),
      ],
      [f.aliceInitData],
    );
  });
});
