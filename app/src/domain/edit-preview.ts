/**
 * Предпросмотр правки: затронутый абзац главы (specs/003-tma/plan.md §4, T-011).
 *
 * Автору в TMA показывается только один фрагмент — «абзац N: было … стало …», а
 * не весь план и не полная рукопись. Фрагмент вычисляется детерминированно из
 * текста главы и операций плана, поэтому `GET /api/edits/:editId` после
 * перезагрузки страницы (и новый процесс) получает ровно тот же фрагмент, что и
 * `POST`: ничего не кэшируется и не зависит от модели.
 *
 * Правило одно для всех операций: сравниваются абзацы главы до и после
 * применения плана, и берётся первый отличающийся. Поэтому:
 * - `shorten_paragraph` показывает заменяемый абзац и его новую версию;
 * - `move_block` — абзац, который встал на место `to` (и что было на этом месте);
 * - `delete_last` — удалённый абзац и пустое «стало» (текст не теряется);
 * - `replace_text` — абзац, внутри которого произошла замена.
 *
 * Если затронутого абзаца нет (план ничего не меняет визуально или не применим к
 * тексту), возвращается безопасный фрагмент: первый абзац главы без изменений
 * либо пустые строки для пустой главы. Он не бросает, не обрезает данные и не
 * превращает отсутствие изменения в потерю текста.
 */
import { z } from "zod";
import {
  EditPlanApplicationError,
  applyEditOperations,
  splitParagraphs,
} from "./edit-plan.js";
import type { EditOperation } from "./types.js";

/**
 * Затронутый абзац: `paragraphIndex` — 0-based позиция в главе, `before` и
 * `after` — текст абзаца до и после плана. Пустая строка означает, что абзаца
 * на этой позиции нет (например, он удалён или заменён на несколько абзацев).
 */
export const editPreviewFragmentSchema = z.object({
  paragraphIndex: z.number().int().nonnegative(),
  before: z.string(),
  after: z.string(),
});

export type EditPreviewFragment = z.output<typeof editPreviewFragmentSchema>;

/**
 * Детерминированный фрагмент для плана правки. План применяется тем же
 * `applyEditOperations`, что и при подтверждении, поэтому предпросмотр не может
 * разойтись с результатом: он показывает реальное изменение текста.
 */
export function computeEditPreview(
  chapterText: string,
  operations: readonly EditOperation[],
): EditPreviewFragment {
  const before = splitParagraphs(chapterText);

  let after: string[];
  try {
    after = splitParagraphs(applyEditOperations(chapterText, operations));
  } catch (error) {
    // Неприменимый план отклоняется сервисом до вызова предпросмотра. Сюда
    // попадает только повреждённый сохранённый план: показываем безопасный
    // фрагмент, а не роняем чтение правки.
    if (error instanceof EditPlanApplicationError) {
      return safeFragment(before);
    }
    throw error;
  }

  const index = firstChangedParagraph(before, after);
  if (index === null) {
    // План ничего не меняет (например, `move_block` с одинаковыми индексами):
    // показываем главу без изменений, а не пустой фрагмент.
    return safeFragment(before);
  }

  return {
    paragraphIndex: index,
    before: before[index] ?? "",
    after: after[index] ?? "",
  };
}

/**
 * Первая позиция, где абзацы до и после различаются. `null` — различий нет
 * (в том числе когда глава пустая). Если один список — префикс другого, первой
 * различающейся позицией считается конец короткого списка: так `delete_last`
 * показывает удалённый абзац и пустое «стало».
 */
function firstChangedParagraph(
  before: readonly string[],
  after: readonly string[],
): number | null {
  const shared = Math.min(before.length, after.length);
  for (let index = 0; index < shared; index += 1) {
    if (before[index] !== after[index]) {
      return index;
    }
  }
  return before.length === after.length ? null : shared;
}

/**
 * Безопасный фрагмент без потери данных: первый абзац главы, одинаковый до и
 * после. Для пустой главы — две пустые строки с индексом 0.
 */
function safeFragment(paragraphs: readonly string[]): EditPreviewFragment {
  const first = paragraphs[0] ?? "";
  return { paragraphIndex: 0, before: first, after: first };
}
