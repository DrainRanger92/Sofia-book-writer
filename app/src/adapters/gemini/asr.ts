/**
 * Gemini Transcribe 1: запрос расшифровки русского аудио (plan §5.2).
 *
 * Основной контракт — `POST /v1beta/interactions` с inline-аудио base64,
 * `language_codes: ['ru-RU']` и режимом `verbatim`, чтобы пунктуацию и абзацы
 * делал отдельный LLM-шаг (T-008). Если `HTTP 200` не разобран ни одной
 * известной формой, адаптер делает одну резервную попытку
 * `POST /v1beta/models/{model}:generateContent` с `inlineData` и
 * `transcriptionConfig` (T-020): тот же ключ и модель, `AsrPort` не меняется.
 *
 * Формы ответа — наблюдаемые, а не обещанный контракт: провайдер отвечал и
 * `output[]`, и `output_text`, и `steps[]` (интеракции), и `candidates[]`
 * (`generateContent`). Неизвестный или пустой ответ — сбой, а не пустая
 * расшифровка.
 *
 * Ключ уходит только в заголовке `x-goog-api-key`: его нет ни в URL, ни в теле,
 * ни в логах.
 *
 * Если провайдер изменит форму запроса, правится только этот файл — `AsrPort`
 * и сценарии диктовки остаются прежними (риск в plan §10).
 */
import {
  ASR_LANGUAGE,
  type TranscribeInput,
} from "../../ports/asr.js";
import {
  failureForStatus,
  fetchWithTimeout,
  isRecord,
  readJsonBody,
  transcriptText,
  type AsrAttempt,
  type FetchLike,
} from "../asr-http.js";

/** REST-эндпоинт Gemini для расшифровки; ключ в него не добавляется. */
export const GEMINI_ASR_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/interactions";

/** База резервной формы `generateContent`; ключ в URL не попадает. */
export const GEMINI_ASR_GENERATE_CONTENT_ENDPOINT_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";

/** Модель по умолчанию; переопределяется `GEMINI_ASR_MODEL`. */
export const GEMINI_ASR_DEFAULT_MODEL = "gemini-transcribe-1";

/** Причина сбоя: `HTTP 200`, но ни одна известная форма текста не дала. */
export const GEMINI_UNPARSED_RESPONSE_REASON = "empty-transcript";

export interface GeminiAsrDeps {
  fetch: FetchLike;
  /** `GEMINI_API_KEY`; в заголовке, а не в query. */
  apiKey: string;
  /** `GEMINI_ASR_MODEL`, по умолчанию `gemini-transcribe-1`. */
  model: string;
  /** `ASR_TIMEOUT_MS` (40 000 мс по умолчанию). */
  timeoutMs: number;
}

/** Тело запроса Gemini: модель, inline-аудио и параметры расшифровки. */
export function geminiRequestBody(
  input: TranscribeInput,
  model: string,
): Record<string, unknown> {
  return {
    model,
    input: [
      {
        type: "audio",
        mime_type: input.mimeType,
        data: Buffer.from(input.data).toString("base64"),
      },
    ],
    generation_config: {
      transcription_config: {
        language_codes: [input.language ?? ASR_LANGUAGE],
        mode: "verbatim",
      },
    },
  };
}

/** URL резервной формы: модель кодируется, ключ в URL не попадает. */
export function geminiGenerateContentEndpoint(model: string): string {
  return `${GEMINI_ASR_GENERATE_CONTENT_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent`;
}

/** Тело резервной формы: `inlineData` (аудио и MIME) и `transcriptionConfig`. */
export function geminiGenerateContentBody(
  input: TranscribeInput,
): Record<string, unknown> {
  return {
    contents: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: Buffer.from(input.data).toString("base64"),
            },
          },
        ],
      },
    ],
    generationConfig: {
      transcriptionConfig: {
        languageCodes: [input.language ?? ASR_LANGUAGE],
        mode: "verbatim",
      },
    },
  };
}

/**
 * Достаёт текст из ответа Gemini. Формы ответа у провайдера могут отличаться,
 * поэтому поддерживаются известные варианты (`output`, `output_text`,
 * `steps[].content[].text` — наблюдаемая форма `interactions`,
 * `candidates[].content.parts[]` — `generateContent`), а пустой/неизвестный
 * ответ — сбой, а не пустая расшифровка.
 */
export function extractGeminiTranscript(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }

  const outputText = transcriptText(payload.output_text);
  if (outputText !== null) {
    return outputText;
  }

  const fromOutput = textFromOutput(payload.output);
  if (fromOutput !== null) {
    return fromOutput;
  }

  const fromSteps = textFromSteps(payload.steps);
  if (fromSteps !== null) {
    return fromSteps;
  }

  const candidates = payload.candidates;
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.content)) {
        continue;
      }
      const fromParts = textFromParts(candidate.content.parts);
      if (fromParts !== null) {
        return fromParts;
      }
    }
  }

  return null;
}

/** `output` — массив частей ответа: `{text}` или `{content: [{text}]}`. */
function textFromOutput(output: unknown): string | null {
  if (!Array.isArray(output)) {
    return null;
  }
  const texts: string[] = [];
  for (const item of output) {
    if (typeof item === "string") {
      const text = transcriptText(item);
      if (text !== null) {
        texts.push(text);
      }
      continue;
    }
    if (!isRecord(item)) {
      continue;
    }
    const direct = transcriptText(item.text);
    if (direct !== null) {
      texts.push(direct);
      continue;
    }
    const fromParts = textFromParts(item.content);
    if (fromParts !== null) {
      texts.push(fromParts);
    }
  }
  return texts.length === 0 ? null : texts.join("\n");
}

/**
 * Наблюдаемая форма ответа `interactions`: текстовые части лежат в
 * `steps[].content[]` (у шага `type: "model_output"`), встречается и вложенный
 * `steps[].content[].content[].text`. Непустые тексты склеиваются, служебные
 * части (`thought`, `user_input`) в расшифровку не попадают.
 */
function textFromSteps(steps: unknown): string | null {
  if (!Array.isArray(steps)) {
    return null;
  }
  const texts: string[] = [];
  for (const step of steps) {
    if (!isModelOutputStep(step)) {
      continue;
    }
    collectStepTexts(step.content, texts, 0);
  }
  return texts.length === 0 ? null : texts.join("\n");
}

/** Шаг ответа модели; отсутствие `type` трактуется как вывод модели. */
function isModelOutputStep(step: unknown): step is Record<string, unknown> {
  if (!isRecord(step)) {
    return false;
  }
  return (
    step.type === undefined || step.type === null || step.type === "model_output"
  );
}

/**
 * Текстовые части `content`: `{type: "text", text}` и вложенные
 * `content[]` (`steps[].content[].content[].text`). Глубина ограничена, чтобы
 * неожиданная вложенность ответа не превратилась в бесконечный спуск.
 */
function collectStepTexts(content: unknown, texts: string[], depth: number): void {
  if (depth > 3) {
    return;
  }
  if (typeof content === "string") {
    const text = transcriptText(content);
    if (text !== null) {
      texts.push(text);
    }
    return;
  }
  if (!Array.isArray(content)) {
    return;
  }
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    const typedAsText =
      part.type === undefined || part.type === null || part.type === "text";
    if (typedAsText) {
      const text = transcriptText(part.text);
      if (text !== null) {
        texts.push(text);
        continue;
      }
    }
    collectStepTexts(part.content, texts, depth + 1);
  }
}

/** Части ответа `content`/`parts`: склеиваются текстовые блоки. */
function textFromParts(content: unknown): string | null {
  if (typeof content === "string") {
    return transcriptText(content);
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const texts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) {
      continue;
    }
    const text = transcriptText(part.text);
    if (text !== null) {
      texts.push(text);
    }
  }
  return texts.length === 0 ? null : texts.join("\n");
}

/**
 * Одна попытка к Gemini: общий контракт для обеих форм. Ключ — только в
 * заголовке, исход классифицируется одинаково, пустой ответ — сбой.
 */
async function requestGeminiEndpoint(
  url: string,
  body: Record<string, unknown>,
  deps: GeminiAsrDeps,
): Promise<AsrAttempt> {
  const outcome = await fetchWithTimeout(
    deps.fetch,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": deps.apiKey,
      },
      body: JSON.stringify(body),
    },
    deps.timeoutMs,
  );

  if (outcome.kind === "timeout") {
    return { kind: "timeout" };
  }
  if (outcome.kind === "network-error") {
    return { kind: "fatal", status: null, reason: outcome.reason };
  }

  const status = outcome.response.status;
  const failure = failureForStatus(status);
  if (failure !== null) {
    return failure;
  }

  const parsed = await readJsonBody(outcome.response, status);
  if (parsed.kind === "invalid") {
    return parsed.attempt;
  }
  const text = extractGeminiTranscript(parsed.payload);
  if (text === null) {
    return { kind: "fatal", status, reason: GEMINI_UNPARSED_RESPONSE_REASON };
  }
  return { kind: "ok", text, model: deps.model };
}

/** Одна попытка `/v1beta/interactions`; повтор и fallback — в `adapters/asr.ts`. */
export async function requestGeminiAsr(
  input: TranscribeInput,
  deps: GeminiAsrDeps,
): Promise<AsrAttempt> {
  return requestGeminiEndpoint(
    GEMINI_ASR_ENDPOINT,
    geminiRequestBody(input, deps.model),
    deps,
  );
}

/**
 * Резервная форма `models/{model}:generateContent`: вызывается только когда
 * `interactions` ответил `HTTP 200` без текста в известных формах. Повтор
 * 429/5xx и fallback Groq остаются в `adapters/asr.ts`.
 */
export async function requestGeminiGenerateContent(
  input: TranscribeInput,
  deps: GeminiAsrDeps,
): Promise<AsrAttempt> {
  return requestGeminiEndpoint(
    geminiGenerateContentEndpoint(deps.model),
    geminiGenerateContentBody(input),
    deps,
  );
}
