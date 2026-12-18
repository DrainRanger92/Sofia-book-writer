/**
 * Промпты и схема ответа LLM для обеих операций (specs/002-mvp/plan.md §5.3).
 *
 * Модуль провайдер-нейтральный: его используют и Gemini (`gemini/llm.ts`), и
 * opencode-go (`opencode/llm.ts`). Промпты на русском и требуют сохранять
 * авторский смысл: форматирование расставляет пунктуацию и абзацы, но не
 * придумывает факты, а план правки состоит только из проверяемых операций.
 * Схема ответа — OpenAPI-подмножество, которое понимает `responseSchema`
 * Gemini; строгую проверку всё равно делает `zod` в `domain/edit-plan.ts`.
 */
import { splitParagraphs } from "../domain/edit-plan.js";

export const FORMAT_TRANSCRIPT_SYSTEM_PROMPT = [
  "Ты — литературный редактор русской книги. Автор надиктовал текст, и его нужно",
  "привести к читаемому виду.",
  "",
  "Правила:",
  "1. Расставь знаки препинания и заглавные буквы, разбей текст на абзацы.",
  "2. Сохрани авторский смысл и порядок мыслей; не добавляй новых фактов,",
  "   имён, чисел и подробностей.",
  "3. Убери слова-заполнители и оговорки («ну», «э-э», «как бы», «вот»,",
  "   «значит», «типа»), повторы и слова-паразиты, если они не несут смысла.",
  "4. Не пересказывай и не сокращай содержание, не меняй лицо и стиль автора.",
  "5. Верни только готовый текст без комментариев, заголовков и markdown.",
  "6. Между абзацами — одна пустая строка.",
].join("\n");

export function formatTranscriptUserPrompt(rawText: string): string {
  return [
    "Ниже расшифровка диктовки. Приведи её к тексту с пунктуацией и абзацами.",
    "",
    rawText,
  ].join("\n");
}

export const PLAN_EDIT_SYSTEM_PROMPT = [
  "Ты — редактор русской книги. Автор даёт команду, как изменить главу.",
  "Построй план правки, который можно применить детерминированно.",
  "",
  "Каждая операция — плоский JSON-объект с обязательным полем \"type\". В поле",
  "\"type\" одно из значений: \"shorten_paragraph\", \"move_block\", \"delete_last\",",
  "\"replace_text\". Не оборачивай операцию в {\"<тип>\": { … }} — поле \"type\"",
  "всегда стоит внутри самой операции.",
  "",
  "Формы операций:",
  "- {\"type\":\"shorten_paragraph\",\"paragraphIndex\":…,\"text\":…} — заменить абзац",
  "  номером paragraphIndex (нумерация с 0) его сокращённой версией; text — новый",
  "  текст абзаца, без добавления фактов;",
  "- {\"type\":\"move_block\",\"from\":…,\"to\":…} — переставить абзац from на место",
  "  to (нумерация с 0);",
  "- {\"type\":\"delete_last\"} — удалить последний абзац;",
  "- {\"type\":\"replace_text\",\"find\":…,\"replace\":…} — заменить первое",
  "  вхождение строки find на replace; find должен быть дословно в главе.",
  "",
  "Правила:",
  "1. Выполняй именно команду автора; не переписывай главу целиком.",
  "2. Не добавляй новых фактов, имён, чисел и сцен; сохраняй смысл и стиль.",
  "3. Абзацы разделены пустой строкой, индексы — с 0, как в пронумерованном тексте.",
  "4. Операции применяются по порядку; каждая видит результат предыдущих.",
  "5. Не оставляй главу пустой: хотя бы один абзац должен остаться.",
  "6. summary — короткое описание правки на русском, до 200 символов.",
  "7. Верни только JSON по схеме:",
  "   { \"summary\": string, \"operations\": [ { \"type\": \"…\", … } ] }.",
].join("\n");

/**
 * Нумерует абзацы для промпта: модели проще ссылаться на `paragraphIndex`,
 * а индексы совпадают с теми, что проверяет `domain/edit-plan.ts`.
 */
export function numberedChapterText(chapterText: string): string {
  return splitParagraphs(chapterText)
    .map((paragraph, index) => `[${index}] ${paragraph}`)
    .join("\n\n");
}

export function planEditUserPrompt(input: {
  instruction: string;
  chapterText: string;
  paragraphIndex?: number;
}): string {
  const lines = [
    "Команда автора:",
    input.instruction,
    "",
  ];
  if (input.paragraphIndex !== undefined) {
    const index = input.paragraphIndex;
    lines.push(
      `Ограничение области правки: правка только абзаца [${index}] (нумерация с 0, как в нумерованном тексте).`,
      `Разрешены только операции внутри абзаца [${index}]:`,
      `- shorten_paragraph с paragraphIndex = ${index} (text — один непустой абзац);`,
      `- replace_text, первое вхождение find которого целиком внутри абзаца [${index}] и не меняет число абзацев.`,
      `Запрещены move_block, delete_last, shorten_paragraph с другим paragraphIndex и replace_text вне абзаца [${index}].`,
      "",
    );
  }
  lines.push(
    "Текст главы (абзацы пронумерованы с 0):",
    numberedChapterText(input.chapterText),
  );
  return lines.join("\n");
}

/**
 * `responseSchema` для Gemini: structured output плана правки. `zod`
 * дополнительно проверяет дискриминированный union операций и их применимость.
 */
export const EDIT_PLAN_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: {
      type: "STRING",
      description: "Короткое описание правки на русском, до 200 символов",
    },
    operations: {
      type: "ARRAY",
      description: "Проверяемые операции в порядке применения",
      items: {
        type: "OBJECT",
        properties: {
          type: {
            type: "STRING",
            enum: [
              "shorten_paragraph",
              "move_block",
              "delete_last",
              "replace_text",
            ],
          },
          paragraphIndex: {
            type: "INTEGER",
            description: "Номер абзаца с 0 для shorten_paragraph",
          },
          text: {
            type: "STRING",
            description: "Новый текст абзаца для shorten_paragraph",
          },
          from: { type: "INTEGER", description: "Откуда переставить абзац" },
          to: { type: "INTEGER", description: "Куда переставить абзац" },
          find: { type: "STRING", description: "Что заменить дословно" },
          replace: { type: "STRING", description: "На что заменить" },
        },
        required: ["type"],
      },
    },
  },
  required: ["summary", "operations"],
} as const;
