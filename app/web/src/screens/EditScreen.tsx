/**
 * Экран «Правка главы» (specs/003-tma/plan.md §5.1, US-4, T-015).
 *
 * Открывается по `/chapters/:chapterId/edit`, делает главу из URL активной
 * (сначала книгу, если она не активна, затем саму главу) и принимает
 * инструкцию двумя способами: голосом (`MediaRecorder` → `AudioUploader` →
 * `POST /api/edits/audio`) или текстом (`POST /api/edits/text`). Оба запроса
 * строят план для активной главы и идут под `Idempotency-Key` на попытку,
 * поэтому повтор после обрыва получает ту же правку, а не вторую.
 *
 * Пока идёт запрос, видно состояние обработки, а после ответа экран открывает
 * `/edits/:editId`: `summary` и затронутый фрагмент «до/после». Текст главы до
 * подтверждения не меняется — это делает экран предпросмотра.
 *
 * Ошибка ASR/LLM (`502`) и сетевая ошибка оставляют инструкцию или запись на
 * месте: «Повторить» отправляет их снова с тем же ключом. Запись и загрузчик
 * живут за портами, поэтому компонентный тест не использует ни микрофон, ни
 * сеть.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import type {
  ChapterTextResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import { useBooksApi, useChaptersApi, useEditsApi } from "../api/context";
import { EDITS_AUDIO_PATH } from "../api/edits";
import { queryKeys } from "../api/query";
import {
  audioUploader,
  type AudioUploader,
  type UploadRequestOptions,
  type UploadHandle,
} from "../api/upload";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Header,
  Loading,
  Screen,
  Toast,
} from "../components";
import { putActivatedBook } from "../lib/books-cache";
import { rememberEditChapter } from "../lib/edit-chapter";
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import {
  EDIT_INSTRUCTION_MAX_LENGTH,
  validateEditInstruction,
} from "../lib/validation";
import { wordsLabel } from "../lib/words";
import {
  createVoiceRecorder,
  formatRecordingTime,
  MAX_RECORDING_SEC,
  RecordingError,
  WARNING_RECORDING_SEC,
  type RecordedClip,
  type VoiceRecorder,
} from "../media/recorder";
import { PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";
const ACTIVATE_FAILED_MESSAGE = "Не удалось выбрать главу. Попробуйте ещё раз.";
const VOICE_FAILED_MESSAGE = "Не удалось отправить запись. Попробуйте ещё раз.";
const TEXT_FAILED_MESSAGE = "Не удалось отправить инструкцию. Попробуйте ещё раз.";
const BUSY_MESSAGE = "Дождитесь окончания обработки.";
const WARNING_MESSAGE = "До лимита 10 минут осталось 30 секунд.";
const LIMIT_MESSAGE = "Достигнут лимит записи — 10 минут. Запись остановлена.";
const RECORDING_CANCELLED_MESSAGE = "Запись отменена.";
const SENDING_MESSAGE = "Готовлю правку…";
const UNAVAILABLE_MESSAGE =
  "Запись голоса недоступна. Опишите правку текстом — так тоже работает.";

type EditMode = "voice" | "text";

type SendingKind = "audio" | "text";

/** Записанная инструкция вместе с измеренной длительностью для заголовка API. */
interface PendingClip {
  clip: RecordedClip;
  durationSec: number;
}

export interface EditScreenProps {
  /** Порт записи; по умолчанию — настоящий `MediaRecorder`. */
  recorder?: VoiceRecorder | undefined;
  /** Загрузчик аудио; по умолчанию — XHR с прогрессом и `abort`. */
  uploader?: AudioUploader | undefined;
}

export function EditScreen(props: EditScreenProps = {}): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  const recorder = useMemo(
    () => props.recorder ?? createVoiceRecorder(),
    [props.recorder],
  );
  const uploader = props.uploader ?? audioUploader;

  // Маршрут всегда содержит chapterId (`routes.tsx`), но без него экран
  // объясняет, откуда открыть правку, вместо запроса в никуда.
  if (!chapterId) {
    return (
      <Screen labelledBy="edit-title">
        <Header
          title="Правка главы"
          titleId="edit-title"
          backTo={PATHS.books}
          backLabel="Назад к книгам"
        />
        <EmptyState
          title="Глава не выбрана"
          description="Откройте главу из списка глав книги — правка изменит именно её."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Выбрать книгу
            </Link>
          }
        />
      </Screen>
    );
  }

  return <EditView chapterId={chapterId} recorder={recorder} uploader={uploader} />;
}

interface EditViewProps {
  chapterId: string;
  recorder: VoiceRecorder;
  uploader: AudioUploader;
}

/** Правка конкретной главы: активация, инструкция и переход к предпросмотру. */
function EditView({ chapterId, recorder, uploader }: EditViewProps): ReactNode {
  const booksApi = useBooksApi();
  const chaptersApi = useChaptersApi();
  const editsApi = useEditsApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [mode, setMode] = useState<EditMode>("voice");
  const [isRecording, setIsRecording] = useState(false);
  const [starting, setStarting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [sending, setSending] = useState<SendingKind | null>(null);
  const [progress, setProgress] = useState(0);
  const [text, setText] = useState("");
  const [textError, setTextError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryKind, setRetryKind] = useState<SendingKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [limitReached, setLimitReached] = useState(false);
  // Недоступную запись объясняем сразу: кнопка, которая гарантированно не
  // сработает, — худший вариант для автора.
  const [unavailable, setUnavailable] = useState<string | null>(() =>
    recorder.supported ? null : UNAVAILABLE_MESSAGE,
  );
  const [activationError, setActivationError] = useState<unknown>(null);
  const [activationLoading, setActivationLoading] = useState(false);
  const [activated, setActivated] = useState(false);

  const startedAtRef = useRef(0);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const busyRef = useRef(false);
  const clipRef = useRef<PendingClip | null>(null);
  const audioKeyRef = useRef<string | null>(null);
  const textKeyRef = useRef<string | null>(null);
  const uploadHandleRef = useRef<UploadHandle<unknown> | null>(null);
  const textAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const activationRequestedRef = useRef(false);
  const activationLoadingRef = useRef(false);
  const voiceTabRef = useRef<HTMLButtonElement | null>(null);
  const textTabRef = useRef<HTMLButtonElement | null>(null);

  const chapterQuery = useQuery({
    queryKey: queryKeys.chapter(chapterId),
    queryFn: ({ signal }) => chaptersApi.text(chapterId, { signal }),
  });

  /**
   * Активирует главу из URL: сначала книгу, если она не активна, затем саму
   * главу. Правка, как и диктовка, строится для активной главы, поэтому без
   * первого шага план относился бы к другой главе. Оба запроса идут после
   * успешного `GET`, так что чужой id не активируется.
   */
  const runActivation = useCallback(async (): Promise<void> => {
    const data = chapterQuery.data;
    if (!data || activationLoadingRef.current) {
      return;
    }
    activationLoadingRef.current = true;
    setActivationLoading(true);
    setActivationError(null);
    try {
      if (!data.book.isActive) {
        const activatedBook = await booksApi.activate(data.book.id);
        putActivatedBook(queryClient, activatedBook);
      }
      const response = await chaptersApi.activate(chapterId);
      queryClient.setQueryData(
        queryKeys.structure(response.structure.book.id),
        response.structure,
      );
      setActivated(true);
    } catch (failure) {
      setActivationError(failure);
    } finally {
      activationLoadingRef.current = false;
      setActivationLoading(false);
    }
  }, [chapterQuery.data, booksApi, chaptersApi, chapterId, queryClient]);

  // Главу из URL делаем активной один раз после чтения.
  useEffect(() => {
    if (!chapterQuery.isSuccess || activationRequestedRef.current) {
      return;
    }
    activationRequestedRef.current = true;
    void runActivation();
  }, [chapterQuery.isSuccess, runActivation]);

  // Уход с экрана не оставляет запись и загрузку: дорожки микрофона
  // освобождаются, XHR и текстовая инструкция обрываются (сервер не создаёт
  // правку, а поздний ответ не уводит на предпросмотр чужого экрана).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recorder.cancel();
      uploadHandleRef.current?.abort();
      uploadHandleRef.current = null;
      textAbortRef.current?.abort();
      textAbortRef.current = null;
    };
  }, [recorder]);

  // Таймер записи: `мм:сс` по фактическому времени, а не по числу тиков.
  useEffect(() => {
    if (!isRecording) {
      return;
    }
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAtRef.current) / 1000);
      setElapsedSec(Math.max(0, elapsed));
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [isRecording]);

  /**
   * Предпросмотр готов: запоминаем главу для кнопок решения и открываем
   * `/edits/:editId`. `apply` вернёт главу и сам, но `reject` её не отдаёт,
   * поэтому подсказка нужна и после перезагрузки страницы.
   */
  const openPreview = useCallback(
    (edit: { editId: string }): void => {
      rememberEditChapter(edit.editId, chapterId);
      navigate(PATHS.editPreview(edit.editId));
    },
    [chapterId, navigate],
  );

  const failRequest = useCallback((failure: unknown, kind: SendingKind): void => {
    // Уход с экрана: состояние уже некому показывать, а запрос оборван.
    if (!mountedRef.current) {
      return;
    }
    if (isAborted(failure)) {
      // «Отменить» во время загрузки: запись и ключ больше не нужны.
      clipRef.current = null;
      audioKeyRef.current = null;
      setError(null);
      setRetryKind(null);
      setNotice(RECORDING_CANCELLED_MESSAGE);
      return;
    }
    // Запись и ключ остаются: повтор отправит тот же фрагмент и не создаст
    // вторую правку (для текста ключ и поле тоже сохраняются).
    setError(describeEditError(failure, kind === "audio" ? VOICE_FAILED_MESSAGE : TEXT_FAILED_MESSAGE));
    setRetryKind(kind);
  }, []);

  const sendClip = useCallback(
    (pending: PendingClip): void => {
      if (busyRef.current) {
        return;
      }
      busyRef.current = true;
      const key = audioKeyRef.current ?? newIdempotencyKey();
      audioKeyRef.current = key;
      setSending("audio");
      setProgress(0);
      setError(null);
      setRetryKind(null);
      setNotice(null);

      const request: UploadRequestOptions = {
        path: EDITS_AUDIO_PATH,
        audio: pending.clip.blob,
        contentType: pending.clip.contentType,
        durationSec: pending.durationSec,
        idempotencyKey: key,
        onProgress: (next) => {
          setProgress(next.percent);
        },
      };
      const handle = uploader.upload<{ editId: string }>(request);
      uploadHandleRef.current = handle;

      handle.promise.then(
        (response) => {
          uploadHandleRef.current = null;
          busyRef.current = false;
          if (!mountedRef.current) {
            return;
          }
          setSending(null);
          setProgress(0);
          clipRef.current = null;
          audioKeyRef.current = null;
          openPreview(response);
        },
        (failure: unknown) => {
          uploadHandleRef.current = null;
          busyRef.current = false;
          if (!mountedRef.current) {
            return;
          }
          setSending(null);
          setProgress(0);
          failRequest(failure, "audio");
        },
      );
    },
    [uploader, openPreview, failRequest],
  );

  const stopRecording = useCallback(async (): Promise<void> => {
    if (stoppingRef.current) {
      return;
    }
    stoppingRef.current = true;
    const measured = Math.floor((Date.now() - startedAtRef.current) / 1000);
    // Сервер принимает 1…600 с: короткое нажатие не должно давать 400.
    const durationSec = Math.min(MAX_RECORDING_SEC, Math.max(1, measured));
    setIsRecording(false);
    setElapsedSec(0);

    let clip: RecordedClip;
    try {
      clip = await recorder.stop();
    } catch (failure) {
      setError(
        failure instanceof RecordingError
          ? failure.message
          : VOICE_FAILED_MESSAGE,
      );
      setRetryKind(null);
      return;
    }
    if (busyRef.current) {
      return;
    }
    const pending: PendingClip = { clip, durationSec };
    clipRef.current = pending;
    sendClip(pending);
  }, [recorder, sendClip]);

  const startRecording = useCallback(async (): Promise<void> => {
    // Синхронный guard: второй клик до перерисовки не должен просить микрофон.
    if (busyRef.current || startingRef.current) {
      return;
    }
    startingRef.current = true;
    stoppingRef.current = false;
    setError(null);
    setRetryKind(null);
    setNotice(null);
    setLimitReached(false);
    clipRef.current = null;
    audioKeyRef.current = null;
    setProgress(0);

    if (!recorder.supported) {
      startingRef.current = false;
      setUnavailable(UNAVAILABLE_MESSAGE);
      return;
    }

    setStarting(true);
    try {
      await recorder.start();
    } catch (failure) {
      setUnavailable(
        failure instanceof RecordingError ? failure.message : UNAVAILABLE_MESSAGE,
      );
      startingRef.current = false;
      setStarting(false);
      return;
    }
    startingRef.current = false;
    setStarting(false);
    setUnavailable(null);
    startedAtRef.current = Date.now();
    setElapsedSec(0);
    setIsRecording(true);
  }, [recorder]);

  // Предупреждение за 30 с и автоматическая остановка на 600 с: инструкция не
  // может быть длиннее лимита записи сервера.
  useEffect(() => {
    if (!isRecording) {
      return;
    }
    if (elapsedSec >= MAX_RECORDING_SEC) {
      setLimitReached(true);
      void stopRecording();
    }
  }, [isRecording, elapsedSec, stopRecording]);

  const cancelRecording = useCallback((): void => {
    recorder.cancel();
    setIsRecording(false);
    setElapsedSec(0);
    clipRef.current = null;
    audioKeyRef.current = null;
    setError(null);
    setRetryKind(null);
    setNotice(RECORDING_CANCELLED_MESSAGE);
  }, [recorder]);

  const submitText = useCallback(async (): Promise<void> => {
    if (busyRef.current) {
      return;
    }
    const validation = validateEditInstruction(text);
    if (!validation.ok) {
      setTextError(validation.error);
      return;
    }
    setTextError(null);
    busyRef.current = true;
    const key = textKeyRef.current ?? newIdempotencyKey();
    textKeyRef.current = key;
    const controller = new AbortController();
    textAbortRef.current = controller;
    setSending("text");
    setError(null);
    setRetryKind(null);
    setNotice(null);
    try {
      const response = await editsApi.proposeText(validation.value, key, {
        signal: controller.signal,
      });
      textKeyRef.current = null;
      // Поздний ответ не должен уводить на предпросмотр с уже закрытого экрана.
      if (mountedRef.current) {
        openPreview(response);
      }
    } catch (failure) {
      if (!mountedRef.current) {
        return;
      }
      // Текст остаётся в поле, ключ — в ref: повтор не создаст вторую правку.
      failRequest(failure, "text");
    } finally {
      if (textAbortRef.current === controller) {
        textAbortRef.current = null;
      }
      busyRef.current = false;
      if (mountedRef.current) {
        setSending(null);
      }
    }
  }, [text, editsApi, openPreview, failRequest]);

  const retry = useCallback((): void => {
    if (retryKind === "audio") {
      const pending = clipRef.current;
      if (pending) {
        sendClip(pending);
      }
      return;
    }
    if (retryKind === "text") {
      void submitText();
    }
  }, [retryKind, sendClip, submitText]);

  const data: ChapterTextResponse | undefined = chapterQuery.data;
  const notFound = chapterQuery.isError && isNotFound(chapterQuery.error);
  const activationNotFound =
    activationError !== null && isNotFound(activationError);
  const ready = data !== undefined && activated;
  const busy = sending !== null || starting || isRecording;
  const backTo = PATHS.chapter(chapterId);
  // «Повторить» появляется только когда есть что повторять: запись сохранена
  // либо текст остался в поле.
  const canRetry =
    error !== null &&
    (retryKind === "audio"
      ? clipRef.current !== null
      : retryKind === "text" && text.trim() !== "");

  // Переключение вкладки — не повтор прошлой попытки: ошибка и «Повторить»
  // относились к способу, которым отправляли инструкцию, и сбрасываются.
  const switchMode = useCallback((next: EditMode): void => {
    setMode(next);
    setError(null);
    setRetryKind(null);
  }, []);

  // Вкладки ARIA: стрелки (и Home/End) переводят фокус на соседнюю вкладку и
  // замыкаются по кругу, как рекомендует паттерн tabs.
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    let next: EditMode | null = null;
    if (event.key === "ArrowRight") {
      next = mode === "voice" ? "text" : "voice";
    } else if (event.key === "ArrowLeft") {
      next = mode === "text" ? "voice" : "text";
    } else if (event.key === "Home") {
      next = "voice";
    } else if (event.key === "End") {
      next = "text";
    }
    if (next === null) {
      return;
    }
    event.preventDefault();
    switchMode(next);
    (next === "voice" ? voiceTabRef : textTabRef).current?.focus();
  };

  const tabsDisabled = sending !== null || isRecording || starting;

  return (
    <Screen labelledBy="edit-title">
      <Header
        title="Правка главы"
        titleId="edit-title"
        subtitle={data?.book.title}
        backTo={backTo}
        backLabel="Назад к главе"
      />

      {chapterQuery.isPending ? <Loading label="Загрузка главы…" /> : null}

      {notFound ? (
        <ErrorState
          title="Не найдено."
          message="Глава не найдена среди ваших глав."
        />
      ) : null}

      {chapterQuery.isError && !notFound ? (
        <ErrorState
          message={describeError(chapterQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void chapterQuery.refetch();
          }}
        />
      ) : null}

      {chapterQuery.isSuccess && !activated && activationError === null ? (
        <Loading label="Выбираю главу…" />
      ) : null}

      {activationNotFound ? (
        <ErrorState
          title="Не найдено."
          message="Глава не найдена среди ваших глав."
        />
      ) : null}

      {activationError !== null && !activationNotFound ? (
        <ErrorState
          message={describeError(activationError, ACTIVATE_FAILED_MESSAGE)}
          onRetry={() => {
            void runActivation();
          }}
        />
      ) : null}

      {data && ready ? (
        <>
          <p className="edit__chapter">
            {`Глава: ${data.chapter.title} · ${wordsLabel(data.chapter.wordCount)}`}
          </p>

          <div className="edit__tabs" role="tablist" aria-label="Способ инструкции">
            <button
              type="button"
              role="tab"
              id="edit-voice-tab"
              aria-controls="edit-voice-panel"
              aria-selected={mode === "voice"}
              tabIndex={mode === "voice" ? 0 : -1}
              ref={voiceTabRef}
              className={
                mode === "voice" ? "edit__tab edit__tab--active" : "edit__tab"
              }
              disabled={tabsDisabled}
              onClick={() => {
                switchMode("voice");
              }}
              onKeyDown={handleTabKeyDown}
            >
              Голосом
            </button>
            <button
              type="button"
              role="tab"
              id="edit-text-tab"
              aria-controls="edit-text-panel"
              aria-selected={mode === "text"}
              tabIndex={mode === "text" ? 0 : -1}
              ref={textTabRef}
              className={
                mode === "text" ? "edit__tab edit__tab--active" : "edit__tab"
              }
              // Пока идёт запись, вкладку не переключаем: иначе запись
              // продолжилась бы невидимо, а текстовая отправка была бы заблокирована.
              disabled={tabsDisabled}
              onClick={() => {
                switchMode("text");
              }}
              onKeyDown={handleTabKeyDown}
            >
              Текстом
            </button>
          </div>

          <section
            className="edit__panel"
            role="tabpanel"
            id="edit-voice-panel"
            aria-labelledby="edit-voice-tab"
            hidden={mode !== "voice"}
          >
            <h2 className="edit__panel-title" id="edit-voice-title">
              Инструкция голосом
            </h2>
            <p className="edit__hint">
              Скажите, что изменить в главе: «сократи первый абзац»,
              «переставь финал в начало». План появится на следующем экране —
              текст изменится только после «Применить».
            </p>

            {unavailable ? (
              <p className="edit__hint" role="status">
                {unavailable}
              </p>
            ) : null}

            {isRecording ? (
              <p
                className="edit__timer"
                role="timer"
                aria-live="off"
                aria-label="Длительность записи"
              >
                {formatRecordingTime(elapsedSec)}
              </p>
            ) : null}

            {isRecording ? (
              <>
                <Button variant="primary" fullWidth onClick={() => void stopRecording()}>
                  Остановить и отправить
                </Button>
                <Button variant="secondary" fullWidth onClick={cancelRecording}>
                  Отменить запись
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                fullWidth
                loading={starting}
                disabled={busy || sending !== null || unavailable !== null}
                onClick={() => void startRecording()}
              >
                Начать запись
              </Button>
            )}

            {isRecording && elapsedSec >= WARNING_RECORDING_SEC ? (
              <p className="edit__hint" role="status">
                {WARNING_MESSAGE}
              </p>
            ) : null}
          </section>

          <section
            className="edit__panel"
            role="tabpanel"
            id="edit-text-panel"
            aria-labelledby="edit-text-tab"
            hidden={mode !== "text"}
          >
            <h2 className="edit__panel-title" id="edit-text-title">
              Инструкция текстом
            </h2>
            <Field
              label="Что изменить в главе"
              value={text}
              onChange={(value) => {
                setText(value);
                setTextError(null);
                // Инструкция изменилась — это новая попытка, а не повтор.
                textKeyRef.current = null;
              }}
              placeholder="Например: сократи первый абзац и переставь финал в начало."
              error={textError ?? undefined}
              multiline
              rows={5}
              maxLength={EDIT_INSTRUCTION_MAX_LENGTH}
              disabled={sending !== null}
            />
            <Button
              variant="primary"
              fullWidth
              loading={sending === "text"}
              disabled={busy || sending !== null}
              onClick={() => void submitText()}
            >
              Отправить инструкцию
            </Button>
          </section>

          {sending !== null ? (
            <div className="edit__sending">
              <Loading label={SENDING_MESSAGE} />
              {sending === "audio" && progress > 0 ? (
                <p className="edit__hint" role="status">
                  {`Загружено ${progress}%`}
                </p>
              ) : null}
            </div>
          ) : null}

          {error !== null ? (
            <ErrorState
              title="Не удалось построить правку"
              message={error}
              {...(canRetry ? { onRetry: retry, retryLabel: "Повторить" } : {})}
            />
          ) : null}

          {limitReached ? (
            <p className="edit__hint" role="status">
              {LIMIT_MESSAGE}
            </p>
          ) : null}

          <Toast
            message={error === null ? (notice ?? undefined) : undefined}
            onClose={() => {
              setNotice(null);
            }}
          />
        </>
      ) : null}
    </Screen>
  );
}

/** `409 busy` показывает «Дождитесь окончания»; остальное — русский текст API. */
function describeEditError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 409 && error.code === "busy") {
    return BUSY_MESSAGE;
  }
  return describeError(error, fallback);
}

function isAborted(error: unknown): boolean {
  return error instanceof ApiError && error.code === "aborted";
}
