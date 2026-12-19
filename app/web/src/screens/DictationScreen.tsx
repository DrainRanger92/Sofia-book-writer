/**
 * Экран «Диктовка» (specs/003-tma/plan.md §5.1, US-3, T-014;
 * specs/007-dictation-drafts/plan.md §7.2, 007/T-005;
 * specs/009-tma-prototype-redesign/plan.md §7.5, 009/T-014).
 *
 * Открывается по `/dictation` и берёт активную главу и книгу из сессии
 * (`GET /api/session`): название главы показывается в шапке экрана или
 * «Глава не выбрана». Голос доступен и без активной главы — сервер сохраняет
 * распознанный текст с целью `null`, а черновик можно подтвердить позже.
 *
 * Две вкладки `SegmentedTabs` «Голос»/«Текст»; неактивная панель остаётся в
 * DOM с `hidden` и скрывается правилом `.dictation__panel[hidden]`, поэтому
 * введённый текст, запись и ошибки не теряются при переключении.
 *
 * Голос: «Начать запись» → таймер (`--font-display`, `tabular-nums`), волна
 * `Waveform`, предупреждение за 30 секунд и автостоп на 10 минутах. По
 * остановке («Остановить и сохранить») выполняются
 * `POST /api/dictation/audio` (ASR, `Idempotency-Key`) →
 * `POST /api/dictation/texts/:textId/draft` →
 * `POST /api/dictation/texts/:textId/format` (ключи идемпотентности) и переход
 * на `/drafts` с инвалидацией кэшей черновиков и сессии. Промежуточной
 * расшифровки и четырёх действий на экране нет: в главу текст попадает только
 * после явного подтверждения в «Черновиках». Сбой ASR/сети/загрузки сохраняет
 * запись и даёт «Повторить» с тем же ключом без дубля; сбой перевода в
 * черновик сохраняет распознанный текст; сбой постановки форматирования не
 * теряет черновик — переход на `/drafts` всё равно происходит.
 *
 * Текстовая вкладка сохраняет прежнее поведение: `POST /api/dictation/text` с
 * `Idempotency-Key` в активную главу (или `pending` по правилам сервера),
 * результат, отложенный текст и ошибки с повтором; черновик из текстовой
 * вкладки не создаётся.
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
import { Link, useNavigate } from "react-router-dom";
import type {
  ApiChapterText,
  ChapterStructure,
  ChapterTextResponse,
  DictationAudioResponse,
  DictationResponse,
} from "@contracts";
import { ApiError } from "../api/client";
import {
  useChaptersApi,
  useDictationApi,
  useSessionApi,
} from "../api/context";
import { dictationTextsQueryKey } from "../api/dictation-texts";
import { queryKeys } from "../api/query";
import {
  audioUploader,
  type AudioUploader,
  type UploadRequestOptions,
} from "../api/upload";
import {
  Button,
  ErrorState,
  Field,
  Header,
  Loading,
  Screen,
  SegmentedTabs,
  TabsPanel,
  Toast,
  Waveform,
} from "../components";
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import { wordsLabel } from "../lib/words";
import {
  createVoiceRecorder,
  formatRecordingTime,
  MAX_RECORDING_SEC,
  MICROPHONE_UNAVAILABLE_MESSAGE,
  RecordingError,
  WARNING_RECORDING_SEC,
  type RecordedClip,
  type VoiceRecorder,
} from "../media/recorder";
import { PATHS } from "../paths";

const LOAD_FAILED_MESSAGE = "Не удалось загрузить главу. Попробуйте ещё раз.";
const SEND_FAILED_MESSAGE = "Не удалось отправить диктовку. Попробуйте ещё раз.";
const TEXT_FAILED_MESSAGE = "Не удалось отправить текст. Попробуйте ещё раз.";
const DRAFT_FAILED_MESSAGE =
  "Не удалось сохранить текст в черновик. Попробуйте ещё раз.";
const RECORD_FAILED_MESSAGE = "Не удалось получить запись. Попробуйте ещё раз.";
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
const CHAPTER_NOT_SELECTED = "Глава не выбрана";
const RECORD_HINT = "До 10 минут · сначала попадёт в черновик";
const NOT_FOUND_MESSAGE = "Глава не найдена среди ваших глав.";

const STATUS_IDLE = "Готово к записи";
const STATUS_STARTING = "Запускаю запись…";
const STATUS_RECORDING = "Идёт запись…";
const STATUS_UPLOADING = "Отправляю запись…";
const STATUS_DRAFTING = "Сохраняю черновик…";
const STATUS_FORMATTING = "Готовлю форматирование…";
const STATUS_AUDIO_ERROR = "Запись не отправлена";
const STATUS_DRAFT_ERROR = "Черновик не сохранён";

/** Записанный фрагмент вместе с измеренной длительностью для заголовка API. */
interface PendingClip {
  clip: RecordedClip;
  durationSec: number;
}

interface SendResult {
  addedText: string;
  addedWords: number;
  wordCount: number;
  chapterTitle: string;
  chapterId: string;
}

type DictationMode = "voice" | "text";
type SendingKind = "audio" | "draft" | "format" | "text";
type ErrorKind = "audio" | "draft" | "text";

interface UnavailableState {
  message: string;
  retryable: boolean;
}

export interface DictationScreenProps {
  /** Порт записи; по умолчанию — настоящий `MediaRecorder`. */
  recorder?: VoiceRecorder | undefined;
  /** Загрузчик аудио; по умолчанию — XHR с прогрессом и `abort`. */
  uploader?: AudioUploader | undefined;
}

export function DictationScreen(props: DictationScreenProps = {}): ReactNode {
  const recorder = useMemo(
    () => props.recorder ?? createVoiceRecorder(),
    [props.recorder],
  );
  const uploader = props.uploader ?? audioUploader;

  return <DictationView recorder={recorder} uploader={uploader} />;
}

interface DictationViewProps {
  recorder: VoiceRecorder;
  uploader: AudioUploader;
}

/** Диктовка активной главы из сессии: запросы, запись и обновление кэша. */
function DictationView({ recorder, uploader }: DictationViewProps): ReactNode {
  const chaptersApi = useChaptersApi();
  const dictationApi = useDictationApi();
  const sessionApi = useSessionApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [mode, setMode] = useState<DictationMode>("voice");
  const [starting, setStarting] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [sendingKind, setSendingKind] = useState<SendingKind | null>(null);
  const [progress, setProgress] = useState(0);
  const [limitReached, setLimitReached] = useState(false);
  const [text, setText] = useState("");
  const [textError, setTextError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<ErrorKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [formattingNotice, setFormattingNotice] = useState<string | null>(null);
  const [result, setResult] = useState<SendResult | null>(null);
  const [pendingTarget, setPendingTarget] = useState("");
  const [pendingError, setPendingError] = useState<string | null>(null);
  // Недоступную запись объясняем сразу, не дожидаясь нажатия: кнопка, которая
  // гарантированно не сработает, — худший вариант для автора.
  const [unavailable, setUnavailable] = useState<UnavailableState | null>(() =>
    recorder.supported
      ? null
      : { message: UNAVAILABLE_SUPPORT_MESSAGE, retryable: false },
  );

  const startedAtRef = useRef(0);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const clipRef = useRef<PendingClip | null>(null);
  const audioKeyRef = useRef<string | null>(null);
  const recognizedIdRef = useRef<string | null>(null);
  const draftKeyRef = useRef<string | null>(null);
  const formatKeyRef = useRef<string | null>(null);
  const textKeyRef = useRef<string | null>(null);
  const beforeTextRef = useRef("");
  const uploadHandleRef = useRef<{ abort(): void } | null>(null);

  const sessionQuery = useQuery({
    queryKey: queryKeys.session,
    queryFn: ({ signal }) => sessionApi.info({ signal }),
  });
  const activeBook = sessionQuery.data?.activeBook ?? null;
  const activeChapter = sessionQuery.data?.activeChapter ?? null;
  const activeChapterId = activeChapter?.id ?? null;

  // Текст активной главы нужен, чтобы показать добавленный фрагмент и объём
  // после текстовой диктовки; название главы при этом берётся из сессии.
  const chapterQuery = useQuery({
    queryKey:
      activeChapterId === null
        ? (["chapter", "none"] as const)
        : queryKeys.chapter(activeChapterId),
    queryFn: ({ signal }) => {
      if (activeChapterId === null) {
        throw new Error("Нет активной главы");
      }
      return chaptersApi.text(activeChapterId, { signal });
    },
    enabled: activeChapterId !== null,
  });

  // Главы активной книги для выбора цели отложенного текста. Ошибка структуры
  // не блокирует диктовку: остаётся активная глава из сессии или подсказка.
  const structureQuery = useQuery({
    queryKey:
      activeBook === null
        ? (["structure", "none"] as const)
        : queryKeys.structure(activeBook.id),
    queryFn: ({ signal }) => {
      if (activeBook === null) {
        throw new Error("Нет активной книги");
      }
      return chaptersApi.structure(activeBook.id, { signal });
    },
    enabled: activeBook !== null,
  });

  // Отложенный текст из `pending_dictations` — независимые данные: сбой
  // запроса не мешает диктовке, он лишь скрывает блок выбора главы.
  const pendingQuery = useQuery({
    queryKey: queryKeys.pending,
    queryFn: ({ signal }) => dictationApi.pending({ signal }),
    enabled: sessionQuery.isSuccess,
  });

  const bookId = activeBook?.id;

  // Уход с экрана не оставляет запись и загрузку: дорожки микрофона
  // освобождаются, а XHR обрывается (сервер не создаёт `audio_files`).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recorder.cancel();
      uploadHandleRef.current?.abort();
      uploadHandleRef.current = null;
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

  const goToDrafts = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: dictationTextsQueryKey });
    void queryClient.invalidateQueries({ queryKey: queryKeys.session });
    navigate(PATHS.drafts);
  }, [queryClient, navigate]);

  /**
   * Постановка фонового форматирования. Ошибка не отменяет переход: черновик
   * уже сохранён, а «Отформатировать»/«Повторить форматирование» доступны в
   * шторке черновика.
   */
  const runFormat = useCallback(
    async (textId: string): Promise<void> => {
      if (!mountedRef.current) {
        busyRef.current = false;
        return;
      }
      setSendingKind("format");
      const key = formatKeyRef.current ?? newIdempotencyKey();
      formatKeyRef.current = key;
      try {
        await dictationApi.formatText(textId, key);
      } catch {
        // Черновик сохранён; форматирование можно повторить в «Черновиках».
      }
      recognizedIdRef.current = null;
      draftKeyRef.current = null;
      formatKeyRef.current = null;
      busyRef.current = false;
      if (!mountedRef.current) {
        return;
      }
      setSendingKind(null);
      goToDrafts();
    },
    [dictationApi, goToDrafts],
  );

  /** Перевод распознанного текста в черновик с ключом на попытку. */
  const runDraft = useCallback(
    async (textId: string): Promise<void> => {
      if (!mountedRef.current) {
        busyRef.current = false;
        return;
      }
      setSendingKind("draft");
      setError(null);
      setErrorKind(null);
      const key = draftKeyRef.current ?? newIdempotencyKey();
      draftKeyRef.current = key;
      try {
        await dictationApi.saveDraft(textId, key);
      } catch (failure) {
        busyRef.current = false;
        if (!mountedRef.current) {
          return;
        }
        setSendingKind(null);
        setError(describeDictationError(failure, DRAFT_FAILED_MESSAGE));
        setErrorKind("draft");
        return;
      }
      draftKeyRef.current = null;
      await runFormat(textId);
    },
    [dictationApi, runFormat],
  );

  /**
   * Загрузка записи (`POST /api/dictation/audio`) → черновик → форматирование.
   * Ключ загрузки и сам Blob сохраняются при сбое: повтор идёт с тем же
   * ключом и не создаёт второй распознанный текст.
   */
  const uploadAndSave = useCallback(
    (pending: PendingClip): void => {
      if (busyRef.current) {
        return;
      }
      busyRef.current = true;
      const key = audioKeyRef.current ?? newIdempotencyKey();
      audioKeyRef.current = key;
      setSendingKind("audio");
      setProgress(0);
      setError(null);
      setErrorKind(null);
      setResult(null);
      setNotice(null);
      setFormattingNotice(null);

      const request: UploadRequestOptions = {
        audio: pending.clip.blob,
        contentType: pending.clip.contentType,
        durationSec: pending.durationSec,
        idempotencyKey: key,
        onProgress: (next) => {
          if (mountedRef.current) {
            setProgress(next.percent);
          }
        },
      };
      const handle = uploader.upload<DictationAudioResponse>(request);
      uploadHandleRef.current = handle;

      handle.promise.then(
        (response) => {
          uploadHandleRef.current = null;
          if (!mountedRef.current) {
            busyRef.current = false;
            return;
          }
          setProgress(0);
          clipRef.current = null;
          audioKeyRef.current = null;
          recognizedIdRef.current = response.text.id;
          draftKeyRef.current = null;
          formatKeyRef.current = null;
          void runDraft(response.text.id);
        },
        (failure: unknown) => {
          uploadHandleRef.current = null;
          busyRef.current = false;
          if (!mountedRef.current) {
            return;
          }
          setProgress(0);
          if (isAborted(failure)) {
            // «Отменить» во время загрузки: Blob и ключ больше не нужны.
            clipRef.current = null;
            audioKeyRef.current = null;
            setSendingKind(null);
            setError(null);
            setErrorKind(null);
            setNotice(CANCELLED_MESSAGE);
            return;
          }
          // Blob и ключ остаются: повтор отправит тот же фрагмент и не создаст
          // второй записи текста.
          setSendingKind(null);
          setError(describeDictationError(failure, SEND_FAILED_MESSAGE));
          setErrorKind("audio");
        },
      );
    },
    [uploader, runDraft],
  );

  const stopRecording = useCallback(async (): Promise<void> => {
    if (stoppingRef.current || busyRef.current) {
      return;
    }
    stoppingRef.current = true;
    const measured = Math.floor((Date.now() - startedAtRef.current) / 1000);
    // Сервер принимает 1…600 с: короткое нажатие не должно давать 400.
    const durationSec = Math.min(MAX_RECORDING_SEC, Math.max(1, measured));
    setIsRecording(false);
    setElapsedSec(durationSec);

    let clip: RecordedClip;
    try {
      clip = await recorder.stop();
    } catch (failure) {
      stoppingRef.current = false;
      if (!mountedRef.current) {
        return;
      }
      setError(
        failure instanceof RecordingError
          ? failure.message
          : RECORD_FAILED_MESSAGE,
      );
      setErrorKind(null);
      return;
    }
    stoppingRef.current = false;
    if (!mountedRef.current) {
      return;
    }
    const pending: PendingClip = { clip, durationSec };
    clipRef.current = pending;
    uploadAndSave(pending);
  }, [recorder, uploadAndSave]);

  const startRecording = useCallback(async (): Promise<void> => {
    // Синхронный guard: второй клик до перерисовки не должен просить микрофон.
    if (busyRef.current || startingRef.current || stoppingRef.current) {
      return;
    }
    startingRef.current = true;
    setError(null);
    setErrorKind(null);
    setNotice(null);
    setFormattingNotice(null);
    setLimitReached(false);
    setResult(null);
    setProgress(0);
    setElapsedSec(0);
    clipRef.current = null;
    audioKeyRef.current = null;
    recognizedIdRef.current = null;
    draftKeyRef.current = null;
    formatKeyRef.current = null;

    if (!recorder.supported) {
      startingRef.current = false;
      setUnavailable({ message: UNAVAILABLE_SUPPORT_MESSAGE, retryable: false });
      return;
    }

    setStarting(true);
    try {
      await recorder.start();
    } catch (failure) {
      startingRef.current = false;
      if (!mountedRef.current) {
        return;
      }
      setUnavailable({
        message:
          failure instanceof RecordingError
            ? failure.message
            : MICROPHONE_UNAVAILABLE_MESSAGE,
        retryable: true,
      });
      setStarting(false);
      return;
    }
    startingRef.current = false;
    if (!mountedRef.current) {
      recorder.cancel();
      return;
    }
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
    startingRef.current = false;
    stoppingRef.current = false;
    setIsRecording(false);
    setStarting(false);
    setElapsedSec(0);
    clipRef.current = null;
    audioKeyRef.current = null;
    recognizedIdRef.current = null;
    draftKeyRef.current = null;
    formatKeyRef.current = null;
    setError(null);
    setErrorKind(null);
    setNotice(RECORDING_CANCELLED_MESSAGE);
  }, [recorder]);

  const cancelSending = useCallback((): void => {
    uploadHandleRef.current?.abort();
  }, []);

  const retryVoice = useCallback((): void => {
    if (busyRef.current) {
      return;
    }
    if (errorKind === "audio") {
      const pending = clipRef.current;
      if (pending) {
        uploadAndSave(pending);
      }
      return;
    }
    if (errorKind === "draft") {
      const textId = recognizedIdRef.current;
      if (textId) {
        busyRef.current = true;
        void runDraft(textId);
      }
    }
  }, [errorKind, uploadAndSave, runDraft]);

  const discardVoiceError = useCallback((): void => {
    clipRef.current = null;
    audioKeyRef.current = null;
    recognizedIdRef.current = null;
    draftKeyRef.current = null;
    formatKeyRef.current = null;
    uploadHandleRef.current = null;
    setError(null);
    setErrorKind(null);
    setProgress(0);
    setElapsedSec(0);
    setLimitReached(false);
  }, []);

  const discardTextError = useCallback((): void => {
    textKeyRef.current = null;
    setError(null);
    setErrorKind(null);
    setProgress(0);
  }, []);

  const applyDictationResponse = useCallback(
    (response: DictationResponse, kind: "text"): void => {
      if (response.status === "pending") {
        queryClient.setQueryData(queryKeys.pending, {
          kind: "active",
          expiresAt: response.pending?.expiresAt ?? null,
        });
        setNotice(PENDING_SAVED_MESSAGE);
        setFormattingNotice(response.notice);
        setResult(null);
        textKeyRef.current = null;
        return;
      }

      const chapter = response.chapter;
      if (!chapter) {
        return;
      }
      updateChapterCache(queryClient, chapter.id, bookId, chapter, response.addedWords);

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
        chapterId: chapter.id,
      });
      setError(null);
      setErrorKind(null);
      setNotice(null);
      setFormattingNotice(response.notice);
      textKeyRef.current = null;
      if (kind === "text") {
        setText("");
      }
    },
    [queryClient, bookId],
  );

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
    setSendingKind("text");
    setError(null);
    setErrorKind(null);
    setResult(null);
    setNotice(null);
    setFormattingNotice(null);
    try {
      const response = await dictationApi.text(value, key);
      if (!mountedRef.current) {
        return;
      }
      applyDictationResponse(response, "text");
    } catch (failure) {
      if (!mountedRef.current) {
        return;
      }
      // Текст остаётся в поле, ключ — в ref: повтор не добавит его дважды.
      setError(describeDictationError(failure, TEXT_FAILED_MESSAGE));
      setErrorKind("text");
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setSendingKind(null);
      }
    }
  }, [text, dictationApi, applyDictationResponse, chapterQuery.data]);

  const applyPendingMutation = useMutation({
    mutationFn: (target: string) => dictationApi.applyPending(target),
  });

  const chapterOptions = useMemo<ReadonlyArray<{ id: string; title: string }>>(
    () => {
      if (structureQuery.data) {
        return structureQuery.data.chapters.map((chapter) => ({
          id: chapter.id,
          title: chapter.title,
        }));
      }
      return activeChapter
        ? [{ id: activeChapter.id, title: activeChapter.title }]
        : [];
    },
    [structureQuery.data, activeChapter],
  );

  const preferredPendingTarget =
    activeChapter && chapterOptions.some((chapter) => chapter.id === activeChapter.id)
      ? activeChapter.id
      : (chapterOptions[0]?.id ?? "");
  const selectedPendingTarget = chapterOptions.some(
    (chapter) => chapter.id === pendingTarget,
  )
    ? pendingTarget
    : preferredPendingTarget;

  const applyPending = useCallback((): void => {
    if (selectedPendingTarget === "") {
      return;
    }
    setPendingError(null);
    applyPendingMutation.mutate(selectedPendingTarget, {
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
            chapterId: response.chapter.id,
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
  }, [applyPendingMutation, selectedPendingTarget, queryClient, bookId]);

  const chapterData: ChapterTextResponse | undefined = chapterQuery.data;
  const sessionPending = sessionQuery.isPending;
  const sessionFailed = sessionQuery.isError;
  const sessionNotFound = sessionFailed && isNotFound(sessionQuery.error);
  const chapterPending =
    activeChapter !== null && chapterQuery.isPending && !chapterQuery.isError;
  const chapterError =
    activeChapter !== null && chapterQuery.isError ? chapterQuery.error : null;
  const chapterNotFound = chapterError !== null && isNotFound(chapterError);

  const pendingKind = pendingQuery.data?.kind ?? "none";
  const sendingVoice =
    sendingKind === "audio" ||
    sendingKind === "draft" ||
    sendingKind === "format";
  const busy =
    starting ||
    isRecording ||
    sendingKind !== null ||
    applyPendingMutation.isPending;

  const chapterTitle = activeChapter?.title ?? CHAPTER_NOT_SELECTED;
  const chapterLine =
    activeChapter === null
      ? CHAPTER_NOT_SELECTED
      : chapterData !== undefined
        ? `Глава: ${chapterTitle} · ${wordsLabel(chapterData.chapter.wordCount)}`
        : `Глава: ${chapterTitle}`;

  const voiceStatus = voiceStatusText({
    starting,
    isRecording,
    sendingKind,
    errorKind,
  });

  const backTo = PATHS.home;

  return (
    <Screen labelledBy="dictation-title">
      <Header
        title="Диктовка"
        titleId="dictation-title"
        subtitle={activeBook?.title}
        backTo={backTo}
        backLabel="Назад к главе"
        action={
          <Link className="button button--secondary" to={PATHS.drafts}>
            Черновики
          </Link>
        }
      />

      {sessionPending ? <Loading label="Загрузка главы…" /> : null}

      {sessionNotFound ? (
        <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
      ) : null}

      {sessionFailed && !sessionNotFound ? (
        <ErrorState
          message={describeError(sessionQuery.error, LOAD_FAILED_MESSAGE)}
          onRetry={() => {
            void sessionQuery.refetch();
          }}
        />
      ) : null}

      {sessionQuery.isSuccess && chapterPending ? (
        <Loading label="Загрузка главы…" />
      ) : null}

      {sessionQuery.isSuccess && !chapterPending ? (
        <>
          <p className="dictation__chapter">{chapterLine}</p>

          {chapterNotFound ? (
            <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
          ) : null}

          {chapterError !== null && !chapterNotFound ? (
            <ErrorState
              message={describeError(chapterError, LOAD_FAILED_MESSAGE)}
              onRetry={() => {
                void chapterQuery.refetch();
              }}
            />
          ) : null}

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
                    value={selectedPendingTarget}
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

          <SegmentedTabs
            items={[
              { id: "voice", label: "Голос", disabled: busy },
              { id: "text", label: "Текст", disabled: busy },
            ]}
            value={mode}
            onChange={(next) => {
              setMode(next === "text" ? "text" : "voice");
            }}
            ariaLabel="Способ диктовки"
          >
            <TabsPanel tabId="voice" className="dictation__panel">
              {unavailable ? (
                <div className="dictation__fallback" role="status">
                  <p className="dictation__fallback-title">{UNAVAILABLE_TITLE}</p>
                  <p className="state__text">{unavailable.message}</p>
                  <p className="dictation__hint">{UNAVAILABLE_HINT}</p>
                  {unavailable.retryable ? (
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
                  ) : null}
                </div>
              ) : (
                <div className="dictation__recorder">
                  <Waveform
                    active={isRecording}
                    className="dictation__waveform"
                  />
                  <p
                    className="dictation__status"
                    role="status"
                    aria-live="polite"
                  >
                    {voiceStatus}
                  </p>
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
                          Остановить и сохранить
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
                  <p className="dictation__hint">{RECORD_HINT}</p>
                </div>
              )}
            </TabsPanel>

            <TabsPanel tabId="text" className="dictation__panel">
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
                  loading={sendingKind === "text"}
                  disabled={busy}
                >
                  Отправить текст
                </Button>
              </form>
              <p className="dictation__hint">
                Текст нормализуется моделью и дописывается в конец главы.
              </p>
            </TabsPanel>
          </SegmentedTabs>

          <Toast message={notice ?? undefined} />

          {sendingKind !== null ? (
            <div className="dictation__sending">
              <Loading label={sendingLabel(sendingKind)} />
              {sendingKind === "audio" ? (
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
              <p className="state__title">
                {errorKind === "draft"
                  ? "Не удалось сохранить в черновик"
                  : "Не удалось отправить диктовку"}
              </p>
              <p className="state__text">{error}</p>
              <div className="dictation__actions">
                {errorKind === "audio" || errorKind === "draft" ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={retryVoice}
                  >
                    Повторить
                  </Button>
                ) : null}
                {errorKind === "text" ? (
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
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (errorKind === "text") {
                      discardTextError();
                    } else {
                      discardVoiceError();
                    }
                  }}
                >
                  Отменить
                </Button>
              </div>
            </div>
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
              <Link
                className="button button--secondary"
                to={PATHS.chapter(result.chapterId)}
              >
                Открыть главу
              </Link>
            </section>
          ) : null}
        </>
      ) : null}
    </Screen>
  );
}

/** Подпись состояния отправки для голоса и текста. */
function voiceStatusText(input: {
  starting: boolean;
  isRecording: boolean;
  sendingKind: SendingKind | null;
  errorKind: ErrorKind | null;
}): string {
  if (input.starting) {
    return STATUS_STARTING;
  }
  if (input.isRecording) {
    return STATUS_RECORDING;
  }
  switch (input.sendingKind) {
    case "audio":
      return STATUS_UPLOADING;
    case "draft":
      return STATUS_DRAFTING;
    case "format":
      return STATUS_FORMATTING;
    case null:
      break;
    default:
      break;
  }
  if (input.errorKind === "audio") {
    return STATUS_AUDIO_ERROR;
  }
  if (input.errorKind === "draft") {
    return STATUS_DRAFT_ERROR;
  }
  return STATUS_IDLE;
}

/** Подпись этапа отправки для `Loading`. */
function sendingLabel(kind: SendingKind): string {
  switch (kind) {
    case "audio":
      return "Расшифровываю…";
    case "draft":
      return "Сохраняю в черновики…";
    case "format":
      return "Запускаю форматирование…";
    case "text":
      return "Сохраняю текст…";
  }
}

/** `409 busy` показывает «Дождитесь окончания» независимо от текста конверта. */
function describeDictationError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 409 && error.code === "busy") {
    return BUSY_MESSAGE;
  }
  if (error instanceof ApiError && error.status === 404) {
    return error.message === "" ? "Не найдено." : error.message;
  }
  return describeError(error, fallback);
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
