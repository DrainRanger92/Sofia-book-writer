/**
 * План правки: схема ответа модели и детерминированное применение операций
 * (specs/002-mvp/plan.md §5.3).
 *
 * Модель присылает только `summary` и список проверяемых операций. Приложение
 * само считает `previewText` (результат применения) и `baseHash` (SHA-256
 * исходной главы), поэтому невалидный или неприменимый план не может изменить
 * рукопись: он либо отклоняется, либо применяется ровно так, как показан автору.
 *
 * Абзацы разделены пустой строкой; операции применяются по порядку и каждая
 * видит результат предыдущих. Индексы — 0-based.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { EditOperation, EditPlan } from "./types.js";

/** Максимум операций в одном плане: правка остаётся обозримой для автора. */
export const MAX_EDIT_OPERATIONS = 20;

export const editOperationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("shorten_paragraph"),
    paragraphIndex: z.number().int().min(0),
    text: z.string().min(1),
  }),
  z.object({
    type: z.literal("move_block"),
    from: z.number().int().min(0),
    to: z.number().int().min(0),
  }),
  z.object({ type: z.literal("delete_last") }),
  z.object({
    type: z.literal("replace_text"),
    find: z.string().min(1),
    replace: z.string(),
  }),
]);

/**
 * Схема ответа модели: только то, что она имеет право предлагать. Неизвестные
 * поля отбрасываются, поэтому `baseHash`/`previewText` от модели не принимаются
 * и не могут подменить расчёт приложения.
 */
export const modelEditPlanSchema = z.object({
  summary: z.string().trim().min(1).max(500),
  operations: z.array(editOperationSchema).min(1).max(MAX_EDIT_OPERATIONS),
});

export type ModelEditPlan = z.output<typeof modelEditPlanSchema>;

/**
 * План, сохранённый в `edits.plan`: к операциям модели приложение добавило
 * `previewText` и `baseHash`. Нужен для чтения из БД: подделанная или
 * повреждённая запись не должна превращаться в план, который можно применить.
 */
export const storedEditPlanSchema = modelEditPlanSchema.extend({
  previewText: z.string().min(1),
  baseHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export type StoredEditPlan = z.output<typeof storedEditPlanSchema>;

/** Разбирает сохранённый план; `null` — запись не соответствует контракту. */
export function parseStoredEditPlan(value: unknown): StoredEditPlan | null {
  const payload = typeof value === "string" ? safeJsonParse(value) : value;
  if (payload === undefined) {
    return null;
  }
  const parsed = storedEditPlanSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export type ParsedModelEditPlan =
  | { kind: "ok"; plan: ModelEditPlan }
  | { kind: "empty" }
  | { kind: "invalid-json" }
  | { kind: "invalid-schema" };

/** Причина, по которой синтаксически верный план нельзя применить к главе. */
export type EditPlanApplicationFailure =
  | "paragraph-out-of-range"
  | "block-out-of-range"
  | "empty-paragraph"
  | "not-found"
  | "empty-result"
  | "scope-violation";

/**
 * План не применяется к текущему тексту главы. Это не ошибка модели «в JSON»,
 * а несоответствие плана рукописи: сервис правок превращает её в
 * `PlanningError("inapplicable-plan")` и главу не меняет.
 */
export class EditPlanApplicationError extends Error {
  override readonly name = "EditPlanApplicationError";

  constructor(readonly reason: EditPlanApplicationFailure) {
    super("план правки не применим к тексту главы");
  }
}

/**
 * Снимает markdown-ограждение ```json … ```, если модель всё же его добавила:
 * structured output иногда оборачивают в fence, а валидный JSON внутри него
 * терять не нужно.
 */
export function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

const EDIT_OPERATION_TYPES = [
  "shorten_paragraph",
  "move_block",
  "delete_last",
  "replace_text",
] as const;

const EDIT_OPERATION_TYPE_SET = new Set<string>(EDIT_OPERATION_TYPES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Однозначная обёртка операции `{"<тип>": {…}}` → `{"type":"<тип>", …поля}`.
 * Нормализуются только элементы без собственного `type`, с единственным ключом
 * известного типа, объектным значением без вложенных `type`/имён операций;
 * всё остальное возвращается как есть и отклоняется строгой схемой. Исходный
 * объект не мутируется.
 */
function normalizeModelOperation(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "type")) {
    return value;
  }

  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return value;
  }
  const operationType = keys[0];
  if (operationType === undefined || !EDIT_OPERATION_TYPE_SET.has(operationType)) {
    return value;
  }

  const fields = value[operationType];
  if (!isPlainObject(fields)) {
    return value;
  }
  for (const fieldName of Object.keys(fields)) {
    if (fieldName === "type" || EDIT_OPERATION_TYPE_SET.has(fieldName)) {
      return value;
    }
  }

  return { type: operationType, ...fields };
}

/** Нормализует только `operations` верхнего уровня; прочие поля не трогает. */
function normalizeModelEditPlanPayload(payload: unknown): unknown {
  if (!isPlainObject(payload) || !Array.isArray(payload.operations)) {
    return payload;
  }
  return {
    ...payload,
    operations: payload.operations.map(normalizeModelOperation),
  };
}

/** Разбор ответа модели: пустой ответ, невалидный JSON и неверная схема различны. */
export function parseModelEditPlan(raw: string): ParsedModelEditPlan {
  const text = stripMarkdownFence(raw);
  if (text === "") {
    return { kind: "empty" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return { kind: "invalid-json" };
  }

  const parsed = modelEditPlanSchema.safeParse(normalizeModelEditPlanPayload(payload));
  if (!parsed.success) {
    return { kind: "invalid-schema" };
  }
  return { kind: "ok", plan: parsed.data };
}

/**
 * Абзацы главы: непустые блоки, разделённые пустой строкой. Пустые блоки
 * отбрасываются, чтобы индексы в плане совпадали с тем, что видит автор.
 */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
}

/**
 * Применяет операции плана к тексту главы и возвращает предпросмотр. Любая
 * неприменимая операция — `EditPlanApplicationError`: частично применённый
 * план не показывается и не сохраняется.
 */
export function applyEditOperations(
  chapterText: string,
  operations: readonly EditOperation[],
): string {
  let paragraphs = splitParagraphs(chapterText);
  const currentText = (): string => paragraphs.join("\n\n");

  for (const operation of operations) {
    switch (operation.type) {
      case "shorten_paragraph": {
        if (
          !Number.isInteger(operation.paragraphIndex) ||
          operation.paragraphIndex < 0 ||
          operation.paragraphIndex >= paragraphs.length
        ) {
          throw new EditPlanApplicationError("paragraph-out-of-range");
        }
        // Замена может содержать несколько абзацев: раскладываем её по массиву,
        // чтобы индексы следующих операций совпадали с итоговым текстом.
        const replacement = splitParagraphs(operation.text);
        if (replacement.length === 0) {
          throw new EditPlanApplicationError("empty-paragraph");
        }
        paragraphs.splice(operation.paragraphIndex, 1, ...replacement);
        break;
      }
      case "move_block": {
        if (
          !Number.isInteger(operation.from) ||
          !Number.isInteger(operation.to) ||
          operation.from < 0 ||
          operation.to < 0 ||
          operation.from >= paragraphs.length ||
          operation.to >= paragraphs.length
        ) {
          throw new EditPlanApplicationError("block-out-of-range");
        }
        const [block] = paragraphs.splice(operation.from, 1);
        if (block !== undefined) {
          paragraphs.splice(operation.to, 0, block);
        }
        break;
      }
      case "delete_last": {
        if (paragraphs.length === 0) {
          throw new EditPlanApplicationError("empty-result");
        }
        paragraphs.pop();
        break;
      }
      case "replace_text": {
        const text = currentText();
        if (!text.includes(operation.find)) {
          throw new EditPlanApplicationError("not-found");
        }
        paragraphs = splitParagraphs(text.replace(operation.find, operation.replace));
        break;
      }
    }
  }

  const result = currentText();
  if (result === "") {
    throw new EditPlanApplicationError("empty-result");
  }
  return result;
}

/** SHA-256 текста главы: привязка плана к версии, которую видел автор. */
export function chapterHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Чистая проверка области правки: план обязан менять только выбранный абзац
 * `paragraphIndex` (0-based по `splitParagraphs`) и не менять структуру главы.
 *
 * Операции моделируются по порядку на массиве абзацев, как в
 * `applyEditOperations`: `shorten_paragraph` допустим только для выбранного
 * абзаца и только с заменой из одного непустого абзаца; `replace_text` — когда
 * первое вхождение `find` целиком внутри выбранного абзаца, а число абзацев не
 * меняется. `move_block`, `delete_last`, чужие индексы и замены вне абзаца
 * дают `scope-violation`; отсутствие вхождения — прежнюю `not-found`.
 */
export function validateEditParagraphScope(
  chapterText: string,
  operations: readonly EditOperation[],
  paragraphIndex: number,
): void {
  let paragraphs = splitParagraphs(chapterText);
  if (
    !Number.isInteger(paragraphIndex) ||
    paragraphIndex < 0 ||
    paragraphIndex >= paragraphs.length
  ) {
    throw new EditPlanApplicationError("scope-violation");
  }

  for (const operation of operations) {
    switch (operation.type) {
      case "shorten_paragraph": {
        if (operation.paragraphIndex !== paragraphIndex) {
          throw new EditPlanApplicationError("scope-violation");
        }
        const replacement = splitParagraphs(operation.text);
        if (replacement.length !== 1) {
          throw new EditPlanApplicationError("scope-violation");
        }
        paragraphs = [...paragraphs];
        paragraphs[paragraphIndex] = replacement[0]!;
        break;
      }
      case "move_block":
      case "delete_last": {
        throw new EditPlanApplicationError("scope-violation");
      }
      case "replace_text": {
        const text = paragraphs.join("\n\n");
        const occurrenceStart = text.indexOf(operation.find);
        if (occurrenceStart === -1) {
          throw new EditPlanApplicationError("not-found");
        }
        const paragraphStart = paragraphs
          .slice(0, paragraphIndex)
          .reduce((offset, paragraph) => offset + paragraph.length + 2, 0);
        const paragraphEnd =
          paragraphStart + (paragraphs[paragraphIndex]?.length ?? 0);
        const occurrenceEnd = occurrenceStart + operation.find.length;
        if (occurrenceStart < paragraphStart || occurrenceEnd > paragraphEnd) {
          throw new EditPlanApplicationError("scope-violation");
        }
        const replaced =
          text.slice(0, occurrenceStart) +
          operation.replace +
          text.slice(occurrenceEnd);
        const nextParagraphs = splitParagraphs(replaced);
        if (nextParagraphs.length !== paragraphs.length) {
          throw new EditPlanApplicationError("scope-violation");
        }
        paragraphs = nextParagraphs;
        break;
      }
    }
  }
}

/**
 * Собирает `EditPlan` из ответа модели: считает предпросмотр и хеш исходной
 * главы. При заданном `paragraphIndex` сначала проверяет область правки
 * (`validateEditParagraphScope`). `EditPlanApplicationError` пробрасывается —
 * вызывающий переводит её в `PlanningError` и не сохраняет правку.
 */
export function buildEditPlan(input: {
  summary: string;
  operations: readonly EditOperation[];
  chapterText: string;
  paragraphIndex?: number;
}): EditPlan {
  if (input.paragraphIndex !== undefined) {
    validateEditParagraphScope(
      input.chapterText,
      input.operations,
      input.paragraphIndex,
    );
  }
  const previewText = applyEditOperations(input.chapterText, input.operations);
  return {
    summary: input.summary,
    operations: [...input.operations],
    previewText,
    baseHash: chapterHash(input.chapterText),
  };
}
