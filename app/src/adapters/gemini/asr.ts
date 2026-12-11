/**
 * Gemini Transcribe 1: запрос расшифровки русского аудио (plan §5.2).
 *
 * Контракт запроса держится в одном модуле: `POST /v1beta/interactions` с
 * inline-аудио base64, `language_codes: ['ru-RU']` и режимом `verbatim`, чтобы
 * пунктуацию и абзацы делал отдельный LLM-шаг (T-008). Ключ уходит только в
 * заголовке `x-goog-api-key`: его нет ни в URL, ни в теле, ни в логах.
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

/** Модель по умолчанию; переопределяется `GEMINI_ASR_MODEL`. */
export const GEMINI_ASR_DEFAULT_MODEL = "gemini-transcribe-1";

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

/**
 * Достаёт текст из ответа Gemini. Форма ответа у провайдера может отличаться,
 * поэтому поддерживаются известные варианты (`output`, `output_text`,
 * `candidates[].content.parts[]`), а пустой/неизвестный ответ — сбой, а не
 * пустая расшифровка.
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

/** Одна попытка расшифровки в Gemini; повтор и fallback — в `adapters/asr.ts`. */
export async function requestGeminiAsr(
  input: TranscribeInput,
  deps: GeminiAsrDeps,
): Promise<AsrAttempt> {
  const body = JSON.stringify(geminiRequestBody(input, deps.model));
  const outcome = await fetchWithTimeout(
    deps.fetch,
    GEMINI_ASR_ENDPOINT,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": deps.apiKey,
      },
      body,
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
    return { kind: "fatal", status, reason: "empty-transcript" };
  }
  return { kind: "ok", text, model: deps.model };
}
