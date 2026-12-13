import { beforeEach, describe, expect, it } from "vitest";
import {
  AUDIO_BITS_PER_SECOND,
  AUDIO_MIME_CANDIDATES,
  EMPTY_RECORDING_MESSAGE,
  MICROPHONE_DENIED_MESSAGE,
  MICROPHONE_UNAVAILABLE_MESSAGE,
  RECORDER_UNSUPPORTED_MESSAGE,
  RecordingError,
  WARNING_RECORDING_SEC,
  MAX_RECORDING_SEC,
  createVoiceRecorder,
  formatRecordingTime,
  pickAudioMimeType,
} from "./recorder";
import { createRecorderHarness, FakeMediaRecorder } from "../test/dictation-fakes";

/**
 * Порт записи (T-014): MIME по поддержке, битрейт 32 кбит/с, моно, лимит
 * 600 с и авто-стоп. `MediaRecorder` и `getUserMedia` — фейки, поэтому
 * микрофон, разрешения и браузер не нужны.
 */

beforeEach(() => {
  // Статический набор MIME общий для фейка: тесты не должны влиять друг на друга.
  FakeMediaRecorder.reset();
});

describe("MIME и время записи", () => {
  it("выбирает MIME по поддержке: webm+opus → webm → mp4", () => {
    const all = (mime: string): boolean =>
      (AUDIO_MIME_CANDIDATES as readonly string[]).includes(mime);

    expect(pickAudioMimeType(all)).toBe("audio/webm;codecs=opus");
    expect(
      pickAudioMimeType((mime) => mime === "audio/webm" || mime === "audio/mp4"),
    ).toBe("audio/webm");
    expect(pickAudioMimeType((mime) => mime === "audio/mp4")).toBe("audio/mp4");
    expect(pickAudioMimeType(() => false)).toBeNull();
  });

  it("форматирует таймер как мм:сс и знает лимиты", () => {
    expect(formatRecordingTime(0)).toBe("00:00");
    expect(formatRecordingTime(5)).toBe("00:05");
    expect(formatRecordingTime(59)).toBe("00:59");
    expect(formatRecordingTime(570)).toBe("09:30");
    expect(formatRecordingTime(WARNING_RECORDING_SEC)).toBe("09:30");
    expect(formatRecordingTime(MAX_RECORDING_SEC)).toBe("10:00");
    expect(formatRecordingTime(-3)).toBe("00:00");
  });
});

describe("порт записи", () => {
  it("запрашивает моно, битрейт 32 кбит/с и поддерживаемый MIME", async () => {
    const harness = createRecorderHarness();

    expect(harness.recorder.supported).toBe(true);
    await harness.recorder.start();

    expect(harness.constraints).toHaveLength(1);
    expect(harness.constraints[0]).toEqual({ audio: { channelCount: 1 } });
    const [recorder] = harness.instances();
    expect(recorder?.options).toEqual({
      mimeType: "audio/webm;codecs=opus",
      audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    });
    expect(AUDIO_BITS_PER_SECOND).toBe(32_000);
    expect(recorder?.state).toBe("recording");
  });

  it("отдаёт Blob с MIME и освобождает дорожки при остановке", async () => {
    const harness = createRecorderHarness();
    await harness.recorder.start();

    const clip = await harness.recorder.stop();

    expect(clip.contentType).toBe("audio/webm;codecs=opus");
    expect(clip.blob.size).toBeGreaterThan(0);
    expect(harness.streams[0]?.tracks[0]?.stopped).toBe(true);
  });

  it("пустая запись даёт понятную ошибку, а не пустой Blob", async () => {
    const harness = createRecorderHarness();
    await harness.recorder.start();
    const [recorder] = harness.instances();
    if (recorder) {
      recorder.payload = null;
    }

    await expect(harness.recorder.stop()).rejects.toThrow(
      EMPTY_RECORDING_MESSAGE,
    );
    expect(harness.streams[0]?.tracks[0]?.stopped).toBe(true);
  });

  it("отмена освобождает микрофон и не отдаёт запись", async () => {
    const harness = createRecorderHarness();
    await harness.recorder.start();

    harness.recorder.cancel();

    expect(harness.streams[0]?.tracks[0]?.stopped).toBe(true);
    expect(harness.instances()[0]?.state).toBe("inactive");
  });

  it("без MediaRecorder запись недоступна и не просит микрофон", async () => {
    const harness = createRecorderHarness({ withoutRecorder: true });

    expect(harness.recorder.supported).toBe(false);
    await expect(harness.recorder.start()).rejects.toThrow(
      RECORDER_UNSUPPORTED_MESSAGE,
    );
    expect(harness.constraints).toHaveLength(0);
  });

  it("без поддерживаемого MIME запись недоступна", async () => {
    const harness = createRecorderHarness({ supportedMimes: [] });

    expect(harness.recorder.supported).toBe(false);
    await expect(harness.recorder.start()).rejects.toThrow(
      RECORDER_UNSUPPORTED_MESSAGE,
    );
  });

  it("без getUserMedia сообщает о недоступном микрофоне", async () => {
    const recorder = createVoiceRecorder({
      mediaDevices: undefined,
      recorderCtor: FakeMediaRecorder,
      isTypeSupported: FakeMediaRecorder.isTypeSupported,
    });

    expect(recorder.supported).toBe(false);
    await expect(recorder.start()).rejects.toThrow(
      MICROPHONE_UNAVAILABLE_MESSAGE,
    );
  });

  it("запрещённый микрофон даёт русскую ошибку и не начинает запись", async () => {
    const harness = createRecorderHarness({ denyMicrophone: true });

    expect(harness.recorder.supported).toBe(true);
    const failure = await harness.recorder.start().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RecordingError);
    expect((failure as Error).message).toBe(MICROPHONE_DENIED_MESSAGE);
    expect(harness.instances()).toHaveLength(0);
  });
});
