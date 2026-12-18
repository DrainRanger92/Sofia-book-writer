/**
 * Экран «Диктовка» (specs/003-tma/plan.md §5.1, US-3, T-014;
 * specs/007-dictation-drafts/plan.md §7.2, 007/T-005).
 *
 * Открывается по `/chapters/:chapterId/dictate` и сразу делает главу из URL
 * активной (`POST /api/chapters/:chapterId/activate`), чтобы целевая глава
 * диктовки была именно эта. Два способа: голос (`MediaRecorder` →
 * `AudioUploader` → `POST /api/dictation/audio` с прогрессом и `abort`) и
 * текст (`POST /api/dictation/text`).
 *
 * Голос TMA выполняет только ASR: сервер сохраняет распознанный текст как
 * не подтверждённый и возвращает его; глава не меняется. Экран показывает
 * полный ASR-текст с прокруткой и действия «Записать в главу» (`variant: "raw"`
 * или выбранный после форматирования), «Отформатировать» (фоновая задача:
 * «В очереди на форматирование»/«Форматируется…», затем выбор варианта или
 * русское сообщение с повтором при ошибке), «Сохранить в черновик» и
 * «Удалить/отклонить». Запись выбранного варианта в главу обновляет кэш главы и
 * структуры из ответа; остальные действия главу не меняют. Новая диктовка не
 * блокируется ожиданием форматирования или не подтверждённым текстом.
 *
 * Текстовая диктовка сохраняет прежний контракт: обновлённая глава с полным
 * текстом и объёмом либо отложенный текст, повтор с тем же `Idempotency-Key`,
 * `409 busy` — «Дождитесь окончания обработки», при квоте LLM `200` с
 * `formatted: false` и `notice`. Отложенный текст из `pending_dictations`
 * показывается с выбором главы и применяется один раз.
 *
 * Если запись недоступна (нет `MediaRecorder` или запрещён микрофон), экран
 * объясняет это по-русски и предлагает текстовую вкладку; ссылки на бота и
 * запроса `GET /api/session` нет.
 *
 * Записанный Blob и загрузчик живут за портами: тест подменяет `VoiceRecorder`
 * и `AudioUploader` и не использует ни микрофон, ни сеть.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import type {
  ApiChapterText,
  ChapterActivatedResponse,
  ChapterStructure,
  ChapterTextResponse,
  DictationAudioResponse,
  DictationResponse,
  ApiDictationTextVariant,
  DictationTextDetail,
} from "@contracts";
import { ApiError } from "../api/client";
import { useBooksApi, useChaptersApi, useDictationApi } from "../api/context";
import {
  audioUploader,
  type AudioUploader,
  type UploadRequestOptions,
} from "../api/upload";
import { queryKeys } from "../api/query";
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
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import { wordsLabel } from "../lib/words";
import { PATHS } from "../paths";
import {
  createVoiceRecorder,
  formatRecordingTime,
  MAX_RECORDING_SEC,
  RecordingError,
  MICROPHONE_UNAVAILABLE_MESSAGE,
  WARNING_RECORDING_SEC,
  type RecordedClip,
  type VoiceRecorder,
} from "../media/recorder";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";
const ACTIVATE_FAILED_MESSAGE = "Не удалось выбрать главу. Попробуйте ещё раз.";
const SEND_FAILED_MESSAGE = "Не удалось отправить диктовку. Попробуйте ещё раз.";
const TEXT_FAILED_MESSAGE = "Не удалось отправить текст. Попробуйте ещё раз.";
const APPLY_FAILED_MESSAGE = "Не удалось применить отложенный текст. Попробуйте ещё раз.";
const BUSY_MESSAGE = "Дождитесь окончания обработки.";
const TEXT_REQUIRED_MESSAGE = "Введите текст.";
const WARNING_MESSAGE = "До лимита 10 минут осталось 30 секунд.";
const LIMIT_MESSAGE = "Достигнут лимит записи — 10 минут. Запись остановлена.";
const CANCELLED_MESSAGE = "Отправка отменена.";
const RECORDING_CANCELLED_MESSAGE = "Запись отменена.";
const PENDING_SAVED_MESSAGE =
  "Текст сохранён и будет добавлен, когда появится активная глава.";
const PENDING_EXPIRED_MESSAGE = "Отложенный текст устарел и не был добавлен.";
const PENDING_NONE_MESSAGE = "Отложенный текст уже применён.";
const UNAVAILABLE_TITLE = "Запись голоса недоступна";
const UNAVAILABLE_SUPPORT_MESSAGE =
  "Это приложение не умеет записывать голос. Текст можно отправить во вкладке «Текст».";
const UNAVAILABLE_HINT =
  "Проверьте разрешение на микрофон или воспользуйтесь вкладкой «Текст».";
const FORMAT_FAILED_MESSAGE =
  "Не удалось отформатировать текст. Попробуйте ещё раз.";
const FORMAT_NOT_READY_MESSAGE = "Отформатированный текст ещё не готов.";
const FORMAT_REQUEST_FAILED_MESSAGE =
  "Не удалось запустить форматирование. Попробуйте ещё раз.";
const CONFIRM_FAILED_MESSAGE =
  "Не удалось записать текст в главу. Попробуйте ещё раз.";
const DRAFT_FAILED_MESSAGE =
  "Не удалось сохранить текст в черновик. Попробуйте ещё раз.";
const DELETE_FAILED_MESSAGE = "Не удалось удалить текст. Попробуйте ещё раз.";
const DRAFT_SAVED_NOTICE = "Текст сохранён в черновик.";
const TEXT_DELETED_NOTICE = "Текст удалён.";
const DRAFT_LABEL = "Черновик";
const UNCONFIRMED_LABEL = "Не подтверждено";
const FORMAT_QUEUED_LABEL = "В очереди на форматирование";
const FORMAT_RUNNING_LABEL = "Форматируется…";
const FORMAT_READY_LABEL = "Готово: выберите вариант";
const FORMAT_FAILED_LABEL = "Ошибка форматирования";

/**
 * Интервал опроса статуса фонового форматирования. Первая проверка идёт сразу
 * после ответа `202`, следующая — через этот интервал, пока статус `queued`
 * или `running`; при `ready`/`failed` таймер снимается.
 */
export const FORMAT_POLL_INTERVAL_MS = 1_000;

/** Текст и действия экрана при недоступной записи. */
interface UnavailableState {
  message: string;
}

interface SendResult {
  addedText: string;
  addedWords: number;
  wordCount: number;
  chapterTitle: string;
}

/** Записанный фрагмент вместе с измеренной длительностью для заголовка API. */
interface PendingClip {
  clip: RecordedClip;
  durationSec: number;
}

type SendingKind = "audio" | "text";

type RecognizedAction = "confirm" | "format" | "draft" | "delete";

type DictationMode = "voice" | "text";

export interface DictationScreenProps {
  /** Порт записи; по умолчанию — настоящий `MediaRecorder`. */
  recorder?: VoiceRecorder | undefined;
  /** Загрузчик аудио; по умолчанию — XHR с прогрессом и `abort`. */
  uploader?: AudioUploader | undefined;
}

export function DictationScreen(props: DictationScreenProps = {}): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  const recorder = useMemo(
    () => props.recorder ?? createVoiceRecorder(),
    [props.recorder],
  );
  const uploader = props.uploader ?? audioUploader;

  // Маршрут всегда содержит chapterId (`routes.tsx`), но экран объясняет, что
  // делать без главы, вместо пустого экрана с запросом в никуда.
  if (!chapterId) {
    return (
      <Screen labelledBy="dictation-title">
        <Header
          title="Диктовка"
          titleId="dictation-title"
          backTo={PATHS.books}
          backLabel="Назад к книгам"
          action={
            <Link className="button button--secondary" to={PATHS.drafts}>
              Черновики
            </Link>
          }
        />
        <EmptyState
          title="Глава не выбрана"
          description="Откройте главу из списка глав книги — диктовка добавит текст в неё."
          action={
            <Link className="button button--secondary" to={PATHS.books}>
              Выбрать книгу
            </Link>
          }
        />
      </Screen>
    );
  }

  return (
    <DictationView
      chapterId={chapterId}
      recorder={recorder}
      uploader={uploader}
    />
  );
}

interface DictationViewProps {
  chapterId: string;
  recorder: VoiceRecorder;
  uploader: AudioUploader;
}

/** Диктовка в конкретную главу: запросы, запись и обновление кэша. */
function DictationView({
  chapterId,
  recorder,
  uploader,
}: DictationViewProps): ReactNode {
  const booksApi = useBooksApi();
  const chaptersApi = useChaptersApi();
  const dictationApi = useDictationApi();
  const queryClient = useQueryClient();

  const [mode, setMode] = useState<DictationMode>("voice");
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
  const [formattingNotice, setFormattingNotice] = useState<string | null>(null);
  const [limitReached, setLimitReached] = useState(false);
  // Недоступную запись объясняем сразу, не дожидаясь нажатия: кнопка, которая
  // гарантированно не сработает, — худший вариант для автора.
  const [unavailable, setUnavailable] = useState<UnavailableState | null>(() =>
    recorder.supported ? null : { message: UNAVAILABLE_SUPPORT_MESSAGE },
  );
  const [result, setResult] = useState<SendResult | null>(null);
  // Распознанный голос TMA: не подтверждённый текст из `dictation_texts`.
  const [recognized, setRecognized] = useState<DictationTextDetail | null>(null);
  const [variant, setVariant] = useState<ApiDictationTextVariant>("raw");
  const [recognizedError, setRecognizedError] = useState<string | null>(null);
  const [recognizedAction, setRecognizedAction] = useState<RecognizedAction | null>(
    null,
  );
  const [pendingTarget, setPendingTarget] = useState(chapterId);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [activation, setActivation] = useState<ChapterActivatedResponse | null>(
    null,
  );
  const [activationError, setActivationError] = useState<unknown>(null);
  const [activationLoading, setActivationLoading] = useState(false);

  const startedAtRef = useRef(0);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const busyRef = useRef(false);
  const clipRef = useRef<PendingClip | null>(null);
  const audioKeyRef = useRef<string | null>(null);
  const textKeyRef = useRef<string | null>(null);
  const actionKeyRef = useRef<{ action: string; key: string } | null>(null);
  const beforeTextRef = useRef("");
  const uploadHandleRef = useRef<{ abort(): void } | null>(null);
  const activationRequestedRef = useRef(false);
  const activationLoadingRef = useRef(false);

  const chapterQuery = useQuery({
    queryKey: queryKeys.chapter(chapterId),
    queryFn: ({ signal }) => chaptersApi.text(chapterId, { signal }),
  });

  // Отложенный текст из `pending_dictations` — независимые данные: сбой
  // запроса не мешает диктовке, он лишь скрывает блок выбора главы.
  const pendingQuery = useQuery({
    queryKey: queryKeys.pending,
    queryFn: ({ signal }) => dictationApi.pending({ signal }),
    // Чужой или несуществующий id не должен тянуть лишние запросы: экран уже
    // показывает «Не найдено.».
    enabled: chapterQuery.isSuccess,
  });

  /**
   * Активирует главу из URL: сначала книгу главы, если она не активна, затем
   * саму главу. Без первого шага диктовка ушла бы в главу активной книги, а не
   * в ту, что открыта: `DictationService` пишет в активную главу активной
   * книги. Оба запроса идут после успешного `GET`, поэтому чужой id не
   * активируется. Структура из ответа сразу в кэш — экран «Главы» не делает
   * второй запрос.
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
      setActivation(response);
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

  const bookId = activation?.structure.book.id ?? chapterQuery.data?.book.id;

  // Актуальный «до» — текст главы перед отправкой: по нему считается
  // добавленный фрагмент, а не весь текст главы целиком.
  useEffect(() => {
    beforeTextRef.current = chapterQuery.data?.chapter.text ?? "";
  }, [chapterQuery.data]);

  // Уход с экрана не оставляет запись и загрузку: дорожки микрофона
  // освобождаются, а XHR обрывается (сервер не создаёт `audio_files`).
  useEffect(
    () => () => {
      recorder.cancel();
      uploadHandleRef.current?.abort();
      uploadHandleRef.current = null;
    },
    [recorder],
  );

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

  const applyDictationResponse = useCallback(
    (response: DictationResponse, kind: SendingKind): void => {
      if (response.status === "pending") {
        queryClient.setQueryData(queryKeys.pending, {
          kind: "active",
          expiresAt: response.pending?.expiresAt ?? null,
        });
        setNotice(PENDING_SAVED_MESSAGE);
        setFormattingNotice(response.notice);
        setResult(null);
        clipRef.current = null;
        audioKeyRef.current = null;
        textKeyRef.current = null;
        return;
      }

      const chapter = response.chapter;
      if (!chapter) {
        return;
      }
      updateChapterCache(queryClient, chapterId, bookId, chapter, response.addedWords);

      const before = beforeTextRef.current;
      const added =
        before !== "" && chapter.text.startsWith(before)
          ? chapter.text.slice(before.length)
          : chapter.text;
      setResult({
        addedText: added.trim(),
        addedWords: response.addedWords,
        wordCount: chapter.wordCount,
        chapterTitle: chapter.title,
      });
      setError(null);
      setRetryKind(null);
      setNotice(null);
      setFormattingNotice(response.notice);
      clipRef.current = null;
      audioKeyRef.current = null;
      textKeyRef.current = null;
      if (kind === "text") {
        setText("");
      }
    },
    [queryClient, chapterId, bookId],
  );

  /**
   * Ответ голоса TMA — только ASR-текст: глава не меняется, экран показывает
   * полный распознанный текст и действия автора.
   */
  const applyAudioResponse = useCallback((response: DictationAudioResponse): void => {
    actionKeyRef.current = null;
    setRecognized(response.text);
    setVariant("raw");
    setRecognizedError(null);
    setError(null);
    setRetryKind(null);
    setNotice(null);
    setFormattingNotice(null);
    setResult(null);
    clipRef.current = null;
    audioKeyRef.current = null;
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
      setResult(null);
      setNotice(null);
      setFormattingNotice(null);

      const request: UploadRequestOptions = {
        audio: pending.clip.blob,
        contentType: pending.clip.contentType,
        durationSec: pending.durationSec,
        idempotencyKey: key,
        onProgress: (next) => {
          setProgress(next.percent);
        },
      };
      const handle = uploader.upload<DictationAudioResponse>(request);
      uploadHandleRef.current = handle;

      handle.promise.then(
        (response) => {
          uploadHandleRef.current = null;
          busyRef.current = false;
          setSending(null);
          setProgress(0);
          applyAudioResponse(response);
        },
        (failure: unknown) => {
          uploadHandleRef.current = null;
          busyRef.current = false;
          setSending(null);
          setProgress(0);
          if (isAborted(failure)) {
            // «Отменить» во время загрузки: Blob и ключ больше не нужны.
            clipRef.current = null;
            audioKeyRef.current = null;
            setError(null);
            setRetryKind(null);
            setNotice(CANCELLED_MESSAGE);
            return;
          }
          // Blob и ключ остаются: повтор отправит тот же фрагмент и не создаст
          // второй записи текста.
          setError(describeDictationError(failure, SEND_FAILED_MESSAGE));
          setRetryKind("audio");
        },
      );
    },
    [uploader, applyAudioResponse],
  );

  /** Ключ идемпотентности действия: один на попытку, новый после успеха. */
  const actionKeyFor = useCallback((action: string): string => {
    if (actionKeyRef.current?.action === action) {
      return actionKeyRef.current.key;
    }
    const key = newIdempotencyKey();
    actionKeyRef.current = { action, key };
    return key;
  }, []);

  const confirmRecognized = useCallback(async (): Promise<void> => {
    if (recognized === null || recognizedAction !== null) {
      return;
    }
    const action = `confirm:${recognized.id}:${variant}`;
    const key = actionKeyFor(action);
    setRecognizedAction("confirm");
    setRecognizedError(null);
    setNotice(null);
    try {
      const response = await dictationApi.confirmText(
        recognized.id,
        { variant },
        key,
      );
      if (response.kind === "appended") {
        actionKeyRef.current = null;
        const before = beforeTextRef.current;
        const chapter = response.chapter;
        updateChapterCache(
          queryClient,
          chapter.id,
          bookId,
          chapter,
          response.addedWords,
        );
        const chosen =
          variant === "formatted"
            ? (recognized.formattedText ?? "")
            : recognized.rawText;
        const added =
          before !== "" && chapter.text.startsWith(before)
            ? chapter.text.slice(before.length)
            : chosen;
        setResult({
          addedText: added.trim(),
          addedWords: response.addedWords,
          wordCount: chapter.wordCount,
          chapterTitle: chapter.title,
        });
        setRecognized(null);
        setVariant("raw");
        setRecognizedError(null);
        return;
      }
      actionKeyRef.current = null;
      setRecognized(response.text);
      setVariant("raw");
      setNotice(response.message);
    } catch (failure) {
      setRecognizedError(describeRecognizedError(failure, CONFIRM_FAILED_MESSAGE));
    } finally {
      setRecognizedAction(null);
    }
  }, [
    recognized,
    recognizedAction,
    variant,
    actionKeyFor,
    dictationApi,
    queryClient,
    bookId,
  ]);

  const formatRecognized = useCallback(async (): Promise<void> => {
    if (recognized === null || recognizedAction !== null) {
      return;
    }
    const action = `format:${recognized.id}:${recognized.formatStatus}`;
    const key = actionKeyFor(action);
    setRecognizedAction("format");
    setRecognizedError(null);
    setNotice(null);
    try {
      const response = await dictationApi.formatText(recognized.id, key);
      actionKeyRef.current = null;
      setRecognized(response.text);
      setVariant("raw");
    } catch (failure) {
      setRecognizedError(
        describeRecognizedError(failure, FORMAT_REQUEST_FAILED_MESSAGE),
      );
    } finally {
      setRecognizedAction(null);
    }
  }, [recognized, recognizedAction, actionKeyFor, dictationApi]);

  const draftRecognized = useCallback(async (): Promise<void> => {
    if (recognized === null || recognizedAction !== null) {
      return;
    }
    const key = actionKeyFor(`draft:${recognized.id}`);
    setRecognizedAction("draft");
    setRecognizedError(null);
    setNotice(null);
    try {
      const response = await dictationApi.saveDraft(recognized.id, key);
      actionKeyRef.current = null;
      setRecognized(response.text);
      setNotice(DRAFT_SAVED_NOTICE);
    } catch (failure) {
      setRecognizedError(describeRecognizedError(failure, DRAFT_FAILED_MESSAGE));
    } finally {
      setRecognizedAction(null);
    }
  }, [recognized, recognizedAction, actionKeyFor, dictationApi]);

  const deleteRecognized = useCallback(async (): Promise<void> => {
    if (recognized === null || recognizedAction !== null) {
      return;
    }
    // `DELETE` идемпотентен сам по себе и не принимает `Idempotency-Key`.
    setRecognizedAction("delete");
    setRecognizedError(null);
    setNotice(null);
    try {
      await dictationApi.deleteText(recognized.id);
      actionKeyRef.current = null;
      setRecognized(null);
      setVariant("raw");
      setRecognizedError(null);
      setNotice(TEXT_DELETED_NOTICE);
    } catch (failure) {
      setRecognizedError(describeRecognizedError(failure, DELETE_FAILED_MESSAGE));
    } finally {
      setRecognizedAction(null);
    }
  }, [recognized, recognizedAction, dictationApi]);

  // Фоновое форматирование не блокирует экран: статус проверяется сразу после
  // постановки и далее раз в интервал, пока задача `queued`/`running`; при
  // `ready`/`failed` или уходе с экрана таймер снимается.
  const recognizedId = recognized?.id;
  const recognizedFormatStatus = recognized?.formatStatus;
  useEffect(() => {
    if (recognizedId === undefined) {
      return;
    }
    if (
      recognizedFormatStatus !== "queued" &&
      recognizedFormatStatus !== "running"
    ) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async (): Promise<void> => {
      try {
        const response = await dictationApi.textDetail(recognizedId);
        if (cancelled) {
          return;
        }
        setRecognized((previous) =>
          previous !== null && previous.id === response.text.id
            ? response.text
            : previous,
        );
        if (
          response.text.formatStatus === "queued" ||
          response.text.formatStatus === "running"
        ) {
          timer = setTimeout(() => {
            void check();
          }, FORMAT_POLL_INTERVAL_MS);
        }
      } catch {
        if (cancelled) {
          return;
        }
        timer = setTimeout(() => {
          void check();
        }, FORMAT_POLL_INTERVAL_MS);
      }
    };
    void check();
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [recognizedId, recognizedFormatStatus, dictationApi]);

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
          : "Не удалось получить запись. Попробуйте ещё раз.",
      );
      setRetryKind(null);
      return;
    }
    if (busyRef.current) {
      return;
    }
    beforeTextRef.current = chapterQuery.data?.chapter.text ?? "";
    const pending: PendingClip = { clip, durationSec };
    clipRef.current = pending;
    sendClip(pending);
  }, [recorder, sendClip, chapterQuery.data]);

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
    setFormattingNotice(null);
    setLimitReached(false);
    setResult(null);
    clipRef.current = null;
    audioKeyRef.current = null;
    setProgress(0);

    if (!recorder.supported) {
      startingRef.current = false;
      setUnavailable({ message: UNAVAILABLE_SUPPORT_MESSAGE });
      return;
    }

    setStarting(true);
    try {
      await recorder.start();
    } catch (failure) {
      setUnavailable({
        message:
          failure instanceof RecordingError
            ? failure.message
            : MICROPHONE_UNAVAILABLE_MESSAGE,
      });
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

  // Предупреждение за 30 с и автоматическая остановка на 600 с: запись
  // отправляется сразу, таймер не выходит за лимит сервера.
  useEffect(() => {
    if (!isRecording) {
      return;
    }
    if (elapsedSec >= MAX_RECORDING_SEC) {
      // Сообщение о лимите живёт отдельно от `notice`: отправка очищает
      // уведомления, а причина остановки должна остаться на экране.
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

  const cancelSending = useCallback((): void => {
    uploadHandleRef.current?.abort();
  }, []);

  const retrySend = useCallback((): void => {
    const pending = clipRef.current;
    if (retryKind === "audio" && pending) {
      sendClip(pending);
    }
  }, [retryKind, sendClip]);

  const discardFailed = useCallback((): void => {
    clipRef.current = null;
    audioKeyRef.current = null;
    textKeyRef.current = null;
    setError(null);
    setRetryKind(null);
    setFormattingNotice(null);
    setProgress(0);
  }, []);

  const submitText = useCallback(async (): Promise<void> => {
    if (busyRef.current) {
      return;
    }
    const value = text.trim();
    if (value === "") {
      setTextError(TEXT_REQUIRED_MESSAGE);
      return;
    }
    setTextError(null);
    busyRef.current = true;
    const key = textKeyRef.current ?? newIdempotencyKey();
    textKeyRef.current = key;
    beforeTextRef.current = chapterQuery.data?.chapter.text ?? "";
    setSending("text");
    setError(null);
    setRetryKind(null);
    setResult(null);
    setNotice(null);
    setFormattingNotice(null);
    try {
      const response = await dictationApi.text(value, key);
      applyDictationResponse(response, "text");
    } catch (failure) {
      // Текст остаётся в поле, ключ — в ref: повтор не добавит его дважды.
      setError(describeDictationError(failure, TEXT_FAILED_MESSAGE));
      setRetryKind("text");
    } finally {
      busyRef.current = false;
      setSending(null);
    }
  }, [text, dictationApi, applyDictationResponse, chapterQuery.data]);

  const applyPendingMutation = useMutation({
    mutationFn: (target: string) => dictationApi.applyPending(target),
  });

  const applyPending = useCallback((): void => {
    setPendingError(null);
    applyPendingMutation.mutate(pendingTarget, {
      onSuccess: (response) => {
        queryClient.setQueryData(queryKeys.pending, {
          kind: "none",
          expiresAt: null,
        });
        if (response.kind === "applied" && response.chapter) {
          updateChapterCache(
            queryClient,
            response.chapter.id,
            bookId,
            response.chapter,
            response.addedWords,
          );
          setFormattingNotice(null);
          setResult({
            addedText: "",
            addedWords: response.addedWords,
            wordCount: response.chapter.wordCount,
            chapterTitle: response.chapter.title,
          });
          setNotice(`Текст добавлен в главу «${response.chapter.title}».`);
          return;
        }
        setNotice(
          response.kind === "expired" ? PENDING_EXPIRED_MESSAGE : PENDING_NONE_MESSAGE,
        );
      },
      onError: (failure: unknown) => {
        setPendingError(describeError(failure, APPLY_FAILED_MESSAGE));
      },
    });
  }, [applyPendingMutation, pendingTarget, queryClient, bookId]);

  const chapterData: ChapterTextResponse | undefined = chapterQuery.data;
  const notFound =
    chapterQuery.isError && isNotFound(chapterQuery.error);
  const activationNotFound =
    activationError !== null && isNotFound(activationError);
  const pendingKind = pendingQuery.data?.kind ?? "none";
  const busy = sending !== null || applyPendingMutation.isPending;
  const actionPending = recognizedAction !== null;
  const chapterOptions = useMemo<ReadonlyArray<{ id: string; title: string }>>(
    () =>
      activation?.structure.chapters ??
      (chapterData ? [chapterData.chapter] : []),
    [activation, chapterData],
  );

  const backTo = PATHS.chapter(chapterId);

  return (
    <Screen labelledBy="dictation-title">
      <Header
        title="Диктовка"
        titleId="dictation-title"
        subtitle={chapterData?.book.title}
        backTo={backTo}
        backLabel="Назад к главе"
        action={
          <Link className="button button--secondary" to={PATHS.drafts}>
            Черновики
          </Link>
        }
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

      {chapterQuery.isSuccess && activation === null && !activationError ? (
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

      {chapterData && activation ? (
        <>
          <p className="dictation__chapter">
            {`Глава: ${chapterData.chapter.title} · ${wordsLabel(chapterData.chapter.wordCount)}`}
          </p>

          {formattingNotice ? (
            <p className="dictation__warning" role="status">
              {formattingNotice}
            </p>
          ) : null}

          {pendingKind === "active" ? (
            <section
              className="dictation__pending"
              aria-labelledby="dictation-pending-title"
            >
              <h2 className="dictation__pending-title" id="dictation-pending-title">
                Есть отложенный текст
              </h2>
              <p className="dictation__hint">
                Текст, отправленный в бот без активной главы, ещё не добавлен.
                Выберите главу — он применится один раз.
              </p>
              {chapterOptions.length > 0 ? (
                <>
                  <label className="field__label" htmlFor="dictation-pending-chapter">
                    Глава
                  </label>
                  <select
                    className="field__control"
                    id="dictation-pending-chapter"
                    value={pendingTarget}
                    disabled={busy}
                    onChange={(event: ChangeEvent<HTMLSelectElement>) => {
                      setPendingTarget(event.target.value);
                    }}
                  >
                    {chapterOptions.map((chapter) => (
                      <option key={chapter.id} value={chapter.id}>
                        {chapter.title}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="secondary"
                    fullWidth
                    loading={applyPendingMutation.isPending}
                    disabled={busy}
                    onClick={applyPending}
                  >
                    Применить текст
                  </Button>
                </>
              ) : (
                <p className="dictation__hint">
                  В книге пока нет глав: создайте главу, и текст применится к ней.
                </p>
              )}
              {pendingError ? (
                <p className="field__error" role="alert">
                  {pendingError}
                </p>
              ) : null}
            </section>
          ) : null}

          {pendingKind === "expired" ? (
            <p className="dictation__hint" role="status">
              {PENDING_EXPIRED_MESSAGE}
            </p>
          ) : null}

          <div
            className="dictation__tabs"
            role="tablist"
            aria-label="Способ диктовки"
          >
            <button
              type="button"
              role="tab"
              id="dictation-tab-voice"
              className="dictation__tab"
              aria-selected={mode === "voice"}
              aria-controls="dictation-panel-voice"
              // Пока идёт запись или отправка, вкладку не переключаем: иначе
              // запись/запрос продолжились бы в скрытой панели, а введённый
              // текст или ошибка остались бы вне видимой формы.
              disabled={isRecording || starting || busy}
              onClick={() => {
                setMode("voice");
              }}
            >
              Голос
            </button>
            <button
              type="button"
              role="tab"
              id="dictation-tab-text"
              className="dictation__tab"
              aria-selected={mode === "text"}
              aria-controls="dictation-panel-text"
              disabled={isRecording || starting || busy}
              onClick={() => {
                setMode("text");
              }}
            >
              Текст
            </button>
          </div>

          <section
            className="dictation__panel"
            role="tabpanel"
            id="dictation-panel-voice"
            aria-labelledby="dictation-tab-voice"
            hidden={mode !== "voice"}
          >
            {unavailable ? (
              <div className="dictation__fallback" role="status">
                <p className="dictation__fallback-title">{UNAVAILABLE_TITLE}</p>
                <p className="state__text">{unavailable.message}</p>
                <p className="dictation__hint">{UNAVAILABLE_HINT}</p>
                <div className="dictation__actions">
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setUnavailable(null);
                    }}
                  >
                    Попробовать снова
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <p className="dictation__timer" role="timer" aria-live="off">
                  {formatRecordingTime(elapsedSec)}
                </p>
                {isRecording &&
                elapsedSec >= WARNING_RECORDING_SEC &&
                elapsedSec < MAX_RECORDING_SEC ? (
                  <p className="dictation__warning" role="status">
                    {WARNING_MESSAGE}
                  </p>
                ) : null}
                {limitReached ? (
                  <p className="dictation__warning" role="status">
                    {LIMIT_MESSAGE}
                  </p>
                ) : null}
                <div className="dictation__actions">
                  {isRecording ? (
                    <>
                      <Button
                        onClick={() => {
                          void stopRecording();
                        }}
                      >
                        Остановить
                      </Button>
                      <Button variant="secondary" onClick={cancelRecording}>
                        Отменить
                      </Button>
                    </>
                  ) : (
                    <Button
                      fullWidth
                      loading={starting}
                      disabled={busy}
                      onClick={() => {
                        void startRecording();
                      }}
                    >
                      Начать запись
                    </Button>
                  )}
                </div>
                <p className="dictation__hint">
                  Запись до 10 минут. После остановки текст расшифруется — вы
                  сами решите, записать ли его в главу.
                </p>
              </>
            )}
          </section>

          <section
            className="dictation__panel"
            role="tabpanel"
            id="dictation-panel-text"
            aria-labelledby="dictation-tab-text"
            hidden={mode !== "text"}
          >
            <form
              className="dictation__form"
              onSubmit={(event) => {
                event.preventDefault();
                void submitText();
              }}
            >
              <Field
                label="Текст диктовки"
                value={text}
                multiline
                rows={6}
                placeholder="Наговорите или введите текст — он попадёт в конец главы"
                error={textError ?? undefined}
                disabled={busy}
                onChange={(value) => {
                  // Новый текст — новая попытка: ключ идемпотентности сбрасывается.
                  textKeyRef.current = null;
                  setText(value);
                  setTextError(null);
                }}
              />
              <Button
                type="submit"
                fullWidth
                loading={sending === "text"}
                disabled={busy}
              >
                Отправить текст
              </Button>
            </form>
            <p className="dictation__hint">
              Текст нормализуется моделью и дописывается в конец главы.
            </p>
          </section>

          <Toast message={notice ?? undefined} />

          {sending !== null ? (
            <div className="dictation__sending">
              <Loading
                label={sending === "audio" ? "Расшифровываю…" : "Сохраняю текст…"}
              />
              {sending === "audio" ? (
                <>
                  <div
                    className="dictation__progress"
                    role="progressbar"
                    aria-label="Загрузка записи"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress}
                  >
                    <span
                      className="dictation__progress-value"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                  <p className="dictation__progress-label">
                    {`Загрузка записи… ${progress}%`}
                  </p>
                  <Button variant="secondary" onClick={cancelSending}>
                    Отменить
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div className="state state--error" role="alert">
              <p className="state__title">Не удалось отправить диктовку</p>
              <p className="state__text">{error}</p>
              <div className="dictation__actions">
                {retryKind === "audio" ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={retrySend}
                  >
                    Повторить отправку
                  </Button>
                ) : null}
                {retryKind === "text" ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      void submitText();
                    }}
                  >
                    Повторить отправку
                  </Button>
                ) : null}
                <Button variant="ghost" disabled={busy} onClick={discardFailed}>
                  Отменить
                </Button>
              </div>
            </div>
          ) : null}

          {recognized ? (
            <section
              className="dictation__result"
              aria-live="polite"
              aria-labelledby="dictation-recognized-title"
            >
              <h2
                className="dictation__result-title"
                id="dictation-recognized-title"
              >
                Распознанный текст
              </h2>
              <p className="dictation__result-meta" role="status">
                {recognizedStatusText(recognized)}
              </p>
              {recognized.formatStatus === "ready" ? (
                <p className="dictation__result-meta">Исходный текст</p>
              ) : null}
              <p
                className="dictation__added edit-preview__fragment-text"
                aria-label="Распознанный текст"
              >
                {recognized.rawText}
              </p>
              {recognized.formatStatus === "ready" &&
              recognized.formattedText !== null &&
              recognized.formattedText.trim() !== "" ? (
                <>
                  <p className="dictation__result-meta">
                    Отформатированный текст
                  </p>
                  <p className="dictation__added edit-preview__fragment-text">
                    {recognized.formattedText}
                  </p>
                </>
              ) : null}
              {recognized.formatStatus === "ready" ? (
                <fieldset className="dictation__actions dictation__variants">
                  <legend className="field__label">
                    Вариант для записи в главу
                  </legend>
                  <label className="dictation__variant">
                    <input
                      type="radio"
                      name="dictation-variant"
                      value="raw"
                      checked={variant === "raw"}
                      disabled={actionPending}
                      onChange={() => {
                        actionKeyRef.current = null;
                        setVariant("raw");
                      }}
                    />
                    {" "}Исходный
                  </label>
                  <label className="dictation__variant">
                    <input
                      type="radio"
                      name="dictation-variant"
                      value="formatted"
                      checked={variant === "formatted"}
                      disabled={actionPending}
                      onChange={() => {
                        actionKeyRef.current = null;
                        setVariant("formatted");
                      }}
                    />
                    {" "}Отформатированный
                  </label>
                </fieldset>
              ) : null}
              {recognized.formatStatus === "failed" ? (
                <p className="dictation__warning" role="status">
                  {FORMAT_FAILED_MESSAGE}
                </p>
              ) : null}
              <div className="dictation__actions">
                <Button
                  loading={recognizedAction === "confirm"}
                  disabled={
                    actionPending ||
                    (variant === "formatted" &&
                      recognized.formatStatus !== "ready")
                  }
                  onClick={() => {
                    void confirmRecognized();
                  }}
                >
                  Записать в главу
                </Button>
                {recognized.formatStatus !== "queued" &&
                recognized.formatStatus !== "running" ? (
                  <Button
                    variant="secondary"
                    loading={recognizedAction === "format"}
                    disabled={actionPending}
                    onClick={() => {
                      void formatRecognized();
                    }}
                  >
                    {recognized.formatStatus === "failed"
                      ? "Повторить форматирование"
                      : "Отформатировать"}
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  loading={recognizedAction === "draft"}
                  disabled={actionPending || recognized.state === "draft"}
                  onClick={() => {
                    void draftRecognized();
                  }}
                >
                  Сохранить в черновик
                </Button>
                <Button
                  variant="ghost"
                  loading={recognizedAction === "delete"}
                  disabled={actionPending}
                  onClick={() => {
                    void deleteRecognized();
                  }}
                >
                  Удалить/отклонить
                </Button>
              </div>
              {recognizedError ? (
                <p className="field__error" role="alert">
                  {recognizedError}
                </p>
              ) : null}
            </section>
          ) : null}

          {result ? (
            <section
              className="dictation__result"
              aria-live="polite"
              aria-labelledby="dictation-result-title"
            >
              <h2 className="dictation__result-title" id="dictation-result-title">
                {`Текст в главе «${result.chapterTitle}»`}
              </h2>
              {result.addedText !== "" ? (
                <p className="dictation__added">{result.addedText}</p>
              ) : null}
              <p className="dictation__result-meta">
                {`Добавлено: ${wordsLabel(result.addedWords)}`}
              </p>
              <p className="dictation__result-meta">
                {`Объём главы: ${wordsLabel(result.wordCount)}`}
              </p>
              <Link className="button button--secondary" to={backTo}>
                Открыть главу
              </Link>
            </section>
          ) : null}
        </>
      ) : null}
    </Screen>
  );
}

/** `409 busy` показывает «Дождитесь окончания» независимо от текста конверта. */
function describeDictationError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 409 && error.code === "busy") {
    return BUSY_MESSAGE;
  }
  return describeError(error, fallback);
}

/** Ошибки действий с распознанным текстом: русский текст без кодов провайдера. */
function describeRecognizedError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 409) {
    if (error.code === "format_not_ready") {
      return FORMAT_NOT_READY_MESSAGE;
    }
    if (error.code === "chapter_busy" || error.code === "busy") {
      return BUSY_MESSAGE;
    }
  }
  return describeError(error, fallback);
}

/**
 * Подпись состояния записи `dictation_texts` по таблице §4.1 плана: этап
 * фонового форматирования показывается рядом с состоянием «Черновик» или
 * «Не подтверждено».
 */
function recognizedStatusText(text: DictationTextDetail): string {
  const stage =
    text.formatStatus === "queued"
      ? FORMAT_QUEUED_LABEL
      : text.formatStatus === "running"
        ? FORMAT_RUNNING_LABEL
        : text.formatStatus === "ready"
          ? FORMAT_READY_LABEL
          : text.formatStatus === "failed"
            ? FORMAT_FAILED_LABEL
            : null;
  const base = text.state === "draft" ? DRAFT_LABEL : UNCONFIRMED_LABEL;
  return stage === null ? base : `${base} · ${stage}`;
}

function isAborted(error: unknown): boolean {
  return error instanceof ApiError && error.code === "aborted";
}

/**
 * Кладёт обновлённую главу и объём в кэш TanStack Query: экран «Глава» и
 * структура книги показывают новый текст и число слов без повторного `GET`.
 */
function updateChapterCache(
  queryClient: QueryClient,
  chapterId: string,
  bookId: string | undefined,
  chapter: ApiChapterText,
  addedWords: number,
): void {
  queryClient.setQueryData<ChapterTextResponse>(
    queryKeys.chapter(chapterId),
    (previous) => (previous ? { ...previous, chapter } : previous),
  );

  if (!bookId) {
    return;
  }
  const structure = queryClient.getQueryData<ChapterStructure>(
    queryKeys.structure(bookId),
  );
  if (!structure) {
    return;
  }
  queryClient.setQueryData<ChapterStructure>(queryKeys.structure(bookId), {
    ...structure,
    chapters: structure.chapters.map((entry) =>
      entry.id === chapter.id ? { ...entry, wordCount: chapter.wordCount } : entry,
    ),
    totalWords: Math.max(0, structure.totalWords + addedWords),
  });
}
