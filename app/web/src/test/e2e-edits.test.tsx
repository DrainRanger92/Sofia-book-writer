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
import { buildEditPlan } from "../../../src/domain/edit-plan.js";
import { PATHS } from "../paths";
import {
  applyEditViaApi,
  chapterText,
  chapterTextBlock,
  dictateTextViaApi,
  expectApiFailure,
  occurrences,
  proposeEditViaApi,
  seedBookWithChapter,
} from "./e2e-helpers";
import {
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
  });
});
