/**
 * Groq Whisper: основной ASR-провайдер по умолчанию (`ASR_PROVIDER` пусто или
 * `groq`); Gemini вызывается только явным `ASR_PROVIDER=gemini`
 * (specs/005-phone-stand/plan.md §2.2).
 *
 * Запрос — OpenAI-совместимый `POST /openai/v1/audio/transcriptions` с
 * multipart-файлом (OGG/Opus из Telegram), моделью `whisper-large-v3-turbo` и
 * языком `ru`. Ключ уходит только в заголовке `Authorization`: ни в URL, ни в
 * логах его нет.
 */
import { audioExtension } from "../../domain/audio.js";
import { ASR_LANGUAGE, type TranscribeInput } from "../../ports/asr.js";
import {
  failureForStatus,
  fetchWithTimeout,
  isRecord,
  readJsonBody,
  transcriptText,
  type AsrAttempt,
  type FetchLike,
} from "../asr-http.js";

/** OpenAI-совместимый эндпоинт Groq для расшифровки аудио. */
export const GROQ_ASR_ENDPOINT =
  "https://api.groq.com/openai/v1/audio/transcriptions";

/** Модель ASR Groq по умолчанию: multilingual, файл до 25 МБ. */
export const GROQ_ASR_MODEL = "whisper-large-v3-turbo";

export interface GroqAsrDeps {
  fetch: FetchLike;
  /** `GROQ_API_KEY`; без ключа запрос не отправляется и адаптер не вызывается. */
  apiKey: string;
  /** `ASR_TIMEOUT_MS`: тот же бюджет на попытку, что и у Gemini. */
  timeoutMs: number;
  /** Переопределение модели (тесты/пилот); по умолчанию `whisper-large-v3-turbo`. */
  model?: string;
}

/** Язык Groq — ISO-639-1 (`ru`), а не `ru-RU` как у Gemini. */
export function groqLanguage(language: string): string {
  return language.split("-")[0] ?? language;
}

/**
 * multipart-тело запроса: файл, модель, язык и JSON-ответ. Имя файла —
 * `voice.<расширение по MIME>`, содержимое — исходное аудио без изменений.
 */
export function groqFormData(
  input: TranscribeInput,
  model: string,
): FormData {
  const form = new FormData();
  const bytes = new Uint8Array(input.data);
  const filename = `voice.${audioExtension(input.mimeType)}`;
  form.append("file", new Blob([bytes], { type: input.mimeType }), filename);
  form.append("model", model);
  form.append("language", groqLanguage(input.language ?? ASR_LANGUAGE));
  form.append("response_format", "json");
  return form;
}

/** Текст из ответа Groq: `{ text }`; пустой ответ — сбой, а не пустая строка. */
export function extractGroqTranscript(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  return transcriptText(payload.text);
}

/**
 * Одна попытка расшифровки в Groq; повтор 429/5xx и бюджет p95 решает
 * `adapters/asr.ts`, чтобы у Groq был не больше одного повтора на операцию.
 */
export async function requestGroqAsr(
  input: TranscribeInput,
  deps: GroqAsrDeps,
): Promise<AsrAttempt> {
  const model = deps.model ?? GROQ_ASR_MODEL;
  const outcome = await fetchWithTimeout(
    deps.fetch,
    GROQ_ASR_ENDPOINT,
    {
      method: "POST",
      headers: { authorization: `Bearer ${deps.apiKey}` },
      body: groqFormData(input, model),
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
  const text = extractGroqTranscript(parsed.payload);
  if (text === null) {
    return { kind: "fatal", status, reason: "empty-transcript" };
  }
  return { kind: "ok", text, model };
}
