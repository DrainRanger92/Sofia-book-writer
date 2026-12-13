/**
 * Запись голоса в мини-приложении (specs/003-tma/plan.md §5.1, T-014).
 *
 * `MediaRecorder` — браузерный API, а не сетевой адаптер: здесь живёт выбор
 * MIME по фактической поддержке (`audio/webm;codecs=opus` → `audio/webm` →
 * `audio/mp4`), битрейт 32 кбит/с и моно (ограничение `channelCount` у
 * `getUserMedia`). Настройки совпадают с лимитами сервера: 600 с и 20 МБ,
 * поэтому запись 10 минут при 32 кбит/с укладывается в лимит с запасом.
 *
 * Экран получает порт `VoiceRecorder`, а конструктор `MediaRecorder`, поток и
 * `isTypeSupported` инъектируются: компонентный тест подменяет их фейками и
 * не требует браузера, микрофона и разрешений.
 */

/** Жёсткий лимит записи: те же 600 с, что у сервера и голосового в боте. */
export const MAX_RECORDING_SEC = 600;

/** Предупреждение за 30 с до лимита. */
export const WARNING_RECORDING_SEC = 570;

/** Битрейт записи: 32 кбит/с — голос разборчив, 10 минут ≈ 2,4 МБ. */
export const AUDIO_BITS_PER_SECOND = 32_000;

/**
 * Кандидаты MIME в порядке предпочтения. `audio/webm;codecs=opus` даёт лучший
 * размер, `audio/mp4` — запасной контейнер для WebView без WebM.
 */
export const AUDIO_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
] as const;

export type AudioMimeType = (typeof AUDIO_MIME_CANDIDATES)[number];

export const RECORDER_UNSUPPORTED_MESSAGE =
  "Запись голоса недоступна: этот браузер не поддерживает MediaRecorder.";
export const MICROPHONE_UNAVAILABLE_MESSAGE =
  "Микрофон недоступен. Проверьте, что устройство его поддерживает.";
export const MICROPHONE_DENIED_MESSAGE =
  "Доступ к микрофону запрещён. Разрешите его в настройках или отправьте голосовое в чат бота.";
export const RECORDING_FAILED_MESSAGE =
  "Не удалось записать голос. Попробуйте ещё раз.";
export const EMPTY_RECORDING_MESSAGE = "Запись пустая. Попробуйте ещё раз.";

/** Понятная автору ошибка записи: экран показывает её текст как есть. */
export class RecordingError extends Error {
  override readonly name = "RecordingError";
}

/** Записанный фрагмент: сам Blob и MIME, который надо отправить на сервер. */
export interface RecordedClip {
  blob: Blob;
  contentType: string;
}

/** Порт записи: экран не знает ни про `MediaRecorder`, ни про разрешения. */
export interface VoiceRecorder {
  /** Есть ли в среде `MediaRecorder` и устройство ввода: кнопка записи. */
  readonly supported: boolean;
  /** Запрашивает микрофон и начинает запись; ошибка — `RecordingError`. */
  start(): Promise<void>;
  /** Останавливает запись и отдаёт Blob с MIME; пустая запись — ошибка. */
  stop(): Promise<RecordedClip>;
  /** Прерывает запись без Blob: «Отменить» до отправки не ходит в API. */
  cancel(): void;
}

/** Минимальные структурные типы: настоящий `MediaStream` им соответствует. */
export interface MediaStreamTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaStreamTrackLike[];
}

export interface MediaRecorderEventLike {
  data?: Blob | null;
}

export interface MediaRecorderLike {
  readonly mimeType: string;
  readonly state: string;
  ondataavailable: ((event: MediaRecorderEventLike) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
}

export interface MediaRecorderConstructorLike {
  new (
    stream: MediaStreamLike,
    options: { mimeType: string; audioBitsPerSecond: number },
  ): MediaRecorderLike;
  isTypeSupported?: (mimeType: string) => boolean;
}

export interface MediaDevicesLike {
  getUserMedia(constraints: {
    audio: { channelCount: number };
  }): Promise<MediaStreamLike>;
}

export interface VoiceRecorderOptions {
  /** `navigator.mediaDevices`; в тестах — фейк без разрешений. */
  mediaDevices?: MediaDevicesLike | undefined;
  /** Конструктор `MediaRecorder`; в тестах — фейк с `isTypeSupported`. */
  recorderCtor?: MediaRecorderConstructorLike | undefined;
  /** `MediaRecorder.isTypeSupported`; по умолчанию — у конструктора. */
  isTypeSupported?: ((mimeType: string) => boolean) | undefined;
}

function defaultMediaDevices(): MediaDevicesLike | undefined {
  const navigatorLike = globalThis.navigator as unknown as
    | { mediaDevices?: MediaDevicesLike }
    | undefined;
  const devices = navigatorLike?.mediaDevices;
  return typeof devices?.getUserMedia === "function" ? devices : undefined;
}

function defaultRecorderConstructor(): MediaRecorderConstructorLike | undefined {
  const ctor = (
    globalThis as unknown as { MediaRecorder?: MediaRecorderConstructorLike }
  ).MediaRecorder;
  return typeof ctor === "function" ? ctor : undefined;
}

/**
 * Первый поддерживаемый MIME в порядке предпочтения. `null` — ни один не
 * подходит, тогда запись недоступна и экран предлагает голосовое в боте.
 */
export function pickAudioMimeType(
  isTypeSupported: (mimeType: string) => boolean,
): AudioMimeType | null {
  for (const candidate of AUDIO_MIME_CANDIDATES) {
    if (isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** `мм:сс` по числу секунд: 0 → `00:00`, 600 → `10:00`. */
export function formatRecordingTime(totalSec: number): string {
  const safe = Number.isFinite(totalSec) ? Math.max(0, Math.floor(totalSec)) : 0;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

interface RecorderState {
  stream: MediaStreamLike | undefined;
  recorder: MediaRecorderLike | undefined;
  chunks: Blob[];
  discard: boolean;
}

/**
 * Создаёт порт записи поверх `MediaRecorder`. Все браузерные зависимости
 * инъектируются, поэтому модуль проверяется в jsdom без микрофона.
 */
export function createVoiceRecorder(
  options: VoiceRecorderOptions = {},
): VoiceRecorder {
  const mediaDevices = options.mediaDevices ?? defaultMediaDevices();
  const recorderCtor = options.recorderCtor ?? defaultRecorderConstructor();
  const isTypeSupported =
    options.isTypeSupported ??
    (recorderCtor?.isTypeSupported
      ? (mimeType: string) => recorderCtor.isTypeSupported?.(mimeType) === true
      : undefined);

  // Без `isTypeSupported` (старый WebView) берём первый кандидат: сервер
  // принимает webm, mp4 и ogg, поэтому запись не блокируется.
  const mimeType: string | null =
    recorderCtor === undefined
      ? null
      : isTypeSupported
        ? pickAudioMimeType(isTypeSupported)
        : AUDIO_MIME_CANDIDATES[0];

  const supported =
    recorderCtor !== undefined &&
    mimeType !== null &&
    mediaDevices !== undefined &&
    typeof mediaDevices.getUserMedia === "function";

  const state: RecorderState = {
    stream: undefined,
    recorder: undefined,
    chunks: [],
    discard: false,
  };

  const releaseStream = (): void => {
    const stream = state.stream;
    state.stream = undefined;
    if (!stream) {
      return;
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Остановка дорожки не должна мешать отдать запись.
      }
    }
  };

  return {
    supported,

    async start(): Promise<void> {
      if (recorderCtor === undefined || mimeType === null) {
        throw new RecordingError(RECORDER_UNSUPPORTED_MESSAGE);
      }
      if (mediaDevices === undefined) {
        throw new RecordingError(MICROPHONE_UNAVAILABLE_MESSAGE);
      }

      let stream: MediaStreamLike;
      try {
        // Моно: голос не требует стерео, а сервер ограничивает размер записи.
        stream = await mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      } catch {
        throw new RecordingError(MICROPHONE_DENIED_MESSAGE);
      }

      state.stream = stream;
      state.chunks = [];
      state.discard = false;

      let recorder: MediaRecorderLike;
      try {
        recorder = new recorderCtor(stream, {
          mimeType,
          audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
        });
      } catch {
        releaseStream();
        throw new RecordingError(RECORDING_FAILED_MESSAGE);
      }

      recorder.ondataavailable = (event) => {
        if (event?.data && event.data.size > 0) {
          state.chunks.push(event.data);
        }
      };
      recorder.onerror = () => undefined;
      try {
        recorder.start();
      } catch {
        releaseStream();
        throw new RecordingError(RECORDING_FAILED_MESSAGE);
      }
      state.recorder = recorder;
    },

    stop(): Promise<RecordedClip> {
      return new Promise<RecordedClip>((resolve, reject) => {
        const recorder = state.recorder;
        if (!recorder) {
          reject(new RecordingError(RECORDING_FAILED_MESSAGE));
          return;
        }
        const contentType = mimeType ?? recorder.mimeType;

        const finish = (failed: boolean): void => {
          const chunks = state.chunks;
          state.chunks = [];
          state.recorder = undefined;
          releaseStream();

          if (state.discard) {
            state.discard = false;
            reject(new RecordingError(EMPTY_RECORDING_MESSAGE));
            return;
          }
          if (failed) {
            reject(new RecordingError(RECORDING_FAILED_MESSAGE));
            return;
          }
          const blob = new Blob(chunks, { type: contentType });
          if (blob.size === 0) {
            reject(new RecordingError(EMPTY_RECORDING_MESSAGE));
            return;
          }
          resolve({ blob, contentType });
        };

        recorder.ondataavailable = (event) => {
          if (event?.data && event.data.size > 0) {
            state.chunks.push(event.data);
          }
        };
        recorder.onstop = () => {
          finish(false);
        };
        recorder.onerror = () => {
          finish(true);
        };

        if (recorder.state === "inactive") {
          finish(false);
          return;
        }
        try {
          recorder.stop();
        } catch {
          finish(false);
        }
      });
    },

    cancel(): void {
      state.discard = true;
      const recorder = state.recorder;
      state.recorder = undefined;
      state.chunks = [];
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Запись уже остановлена — отменять нечего.
        }
      }
      releaseStream();
    },
  };
}
