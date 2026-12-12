/**
 * Порты репозиториев: доменные сервисы работают только через этот контракт,
 * поэтому не импортируют `pg` и тестируются на `pg-mem`.
 *
 * Правила изоляции по владельцу:
 * - у книг, глав и аудио `ownerId` — первый аргумент каждого метода, включая
 *   чтение по id; метода «получить объект по одному id» в контракте нет;
 * - чужой или несуществующий объект даёт `null`/`false`, чтобы сервис отдал
 *   одинаковый `NotFoundError` и не раскрыл чужие данные;
 * - у автора владелец — он сам: методы принимают `telegramId` из обновления
 *   Telegram, а не произвольный id, поэтому прочитать автора «по id» нельзя.
 */

import type { AudioFile } from "../domain/audio.js";
import type {
  DictationRun,
  Fragment,
  NewDictationRun,
  NewFragment,
  NewPendingDictation,
  PendingDictation,
} from "../domain/dictation.js";
import type { Author, AuthorProfile, Book, Chapter, Edit, EditPlan } from "../domain/types.js";
import type { SqlExecutor } from "./transaction.js";

export interface AuthorRepository {
  /** Идемпотентный upsert по `telegram_id`: создаёт автора или обновляет профиль. */
  ensureByTelegramId(profile: AuthorProfile): Promise<Author>;
  /** Автор по telegram id из обновления; `null` — автора ещё нет. */
  findByTelegramId(telegramId: number): Promise<Author | null>;
}

export interface NewBook {
  title: string;
}

export interface BookRepository {
  create(ownerId: string, input: NewBook): Promise<Book>;
  /** Книги автора в порядке создания; пустой массив — валидное состояние. */
  list(ownerId: string): Promise<Book[]>;
  findById(ownerId: string, bookId: string): Promise<Book | null>;
  /** `true` — книга удалена; `false` — не найдена или чужая. */
  delete(ownerId: string, bookId: string): Promise<boolean>;
  /** Активная книга автора из `author_settings`; `null` — выбор не сделан. */
  getActiveBookId(ownerId: string): Promise<string | null>;
  /**
   * Сохраняет активную книгу (или сбрасывает выбор при `null`). `false` —
   * книга не принадлежит автору.
   */
  setActiveBookId(ownerId: string, bookId: string | null): Promise<boolean>;
}

export interface NewAudioFile {
  telegramFileId: string | null;
  path: string;
  mimeType: string | null;
  durationSec: number;
  sizeBytes: number | null;
  /** Момент получения файла — база для TTL. */
  createdAt: Date;
  /** `createdAt + AUDIO_TTL_HOURS`. */
  expiresAt: Date;
}

export interface AudioFileRepository {
  /** Регистрирует сохранённый файл; путь уже указывает на скачанное аудио. */
  create(ownerId: string, input: NewAudioFile): Promise<AudioFile>;
  /** Аудио автора по id; `null` — файла нет или он чужой, без раскрытия деталей. */
  findById(ownerId: string, audioFileId: string): Promise<AudioFile | null>;
}

/**
 * Системный репозиторий очистки аудио по TTL (retention). В отличие от
 * пользовательских репозиториев, работает без `ownerId`: очистка обслуживает
 * всех авторов сразу, а не действует от имени одного из них.
 */
export interface RetentionRepository {
  /** Записи с истёкшим `expires_at`, ещё не помеченные `deleted_at`, по сроку. */
  listExpired(now: Date): Promise<AudioFile[]>;
  /**
   * Помечает файл удалённым. `false` — запись уже помечена или её нет:
   * повторный запуск очистки не перезаписывает `deleted_at`.
   */
  markDeleted(audioFileId: string, deletedAt: Date): Promise<boolean>;
}

export interface NewChapter {
  title: string;
  text?: string;
}

export interface ChapterRepository {
  /**
   * Добавляет главу в конец книги (позиция = max + 1). `null` — книга не
   * принадлежит автору.
   */
  create(ownerId: string, bookId: string, input: NewChapter): Promise<Chapter | null>;
  /** Главы книги в порядке `position`, с текстом; чужая книга даёт `[]`. */
  listByBook(ownerId: string, bookId: string): Promise<Chapter[]>;
  findById(ownerId: string, chapterId: string): Promise<Chapter | null>;
  /** `null` — глава не найдена или чужая. */
  rename(ownerId: string, chapterId: string, title: string): Promise<Chapter | null>;
  /**
   * Дописывает фрагмент в конец главы, отделяя его пустой строкой, и возвращает
   * главу с новым текстом. `null` — глава не найдена или чужая: данные не
   * меняются. Склейку задаёт `domain/dictation.ts`, а не SQL.
   */
  appendText(ownerId: string, chapterId: string, addition: string): Promise<Chapter | null>;
  /**
   * Заменяет текст главы, только если он всё ещё равен `expectedText`
   * (применение и отмена правки). `null` — глава не найдена, чужая или уже
   * содержит другой текст: более новый текст не перезаписывается. `executor` —
   * соединение транзакции, в которой глава уже заблокирована через
   * `lockActiveChapter`.
   */
  replaceTextIfCurrent(
    ownerId: string,
    chapterId: string,
    expectedText: string,
    nextText: string,
    executor: SqlExecutor,
  ): Promise<Chapter | null>;
  /**
   * Активная глава автора с блокировкой строки (`select ... for update`) на
   * время транзакции. `null` — активной книги/главы нет или они чужие.
   * Блокировка сериализует подтверждение и отмену правки: пока одна операция
   * не завершилась, вторая ждёт и видит актуальный статус и текст.
   */
  lockActiveChapter(ownerId: string, executor: SqlExecutor): Promise<Chapter | null>;
  /**
   * Переписывает позиции глав в заданном порядке (0…n-1). `null` — набор id не
   * совпадает с главами книги (устаревший список в UI) или книга чужая.
   */
  reorder(
    ownerId: string,
    bookId: string,
    orderedChapterIds: readonly string[],
  ): Promise<Chapter[] | null>;
  /** `true` — глава удалена; `false` — не найдена или чужая. */
  delete(ownerId: string, chapterId: string): Promise<boolean>;
  /** Активная глава книги из `book_settings`; `null` — выбор не сделан. */
  getActiveChapterId(ownerId: string, bookId: string): Promise<string | null>;
  /**
   * Сохраняет активную главу книги (или сбрасывает выбор при `null`). `false` —
   * глава не принадлежит книге/автору.
   */
  setActiveChapterId(
    ownerId: string,
    bookId: string,
    chapterId: string | null,
  ): Promise<boolean>;
}

export interface FragmentRepository {
  /**
   * Записывает фрагмент главы владельца. `null` — глава не найдена или чужая:
   * журнал не пополняется, данные автора не меняются.
   */
  create(ownerId: string, input: NewFragment): Promise<Fragment | null>;
}

/** Запись об идемпотентном запросе: резервирование или готовый ответ. */
export interface ApiRequestRecord {
  authorId: string;
  requestId: string;
  /** Шаблон маршрута, на котором использован ключ (`/api/books`). */
  route: string;
  /** `0` — операция выполняется; иначе сохранённый HTTP-статус ответа. */
  status: number;
  /** Сохранённый ответ без `initData`, токенов и аудио; у резервирования `null`. */
  response: unknown;
  /** Момент резервирования: по нему вычисляется 120-секундный «зависший» порог. */
  createdAt: Date;
  expiresAt: Date;
}

export interface NewApiRequest {
  requestId: string;
  route: string;
  createdAt: Date;
  /** `createdAt + 24 ч`. */
  expiresAt: Date;
}

/**
 * Ключи идемпотентности HTTP API. Владелец — `authorId` первым аргументом
 * каждого метода: ключ одного автора не виден и не блокирует другого, а
 * «прочитать запрос по одному `requestId` без владельца» метода нет.
 *
 * `reserve` — атомарная вставка: `true` — ключ зарезервирован этим запросом;
 * `false` — строка уже есть (параллельный дубль). `find` читает резервирование
 * или готовый ответ. `complete`/`release` меняют только своё резервирование:
 * `createdAt` защищает от того, что перехвативший зависшую строку запрос будет
 * завершён или освобождён «старым» процессом. `takeOverStale` перехватывает
 * зависшее резервирование того же маршрута, `takeOverExpired` — истёкшую по TTL
 * строку (маршрут уже не важен). `deleteExpired` удаляет истёкшую строку
 * владельца для часовой очистки.
 */
export interface ApiRequestRepository {
  reserve(authorId: string, input: NewApiRequest): Promise<boolean>;
  find(authorId: string, requestId: string): Promise<ApiRequestRecord | null>;
  complete(
    authorId: string,
    requestId: string,
    route: string,
    reservedAt: Date,
    status: number,
    response: unknown,
    expiresAt: Date,
  ): Promise<boolean>;
  release(authorId: string, requestId: string, reservedAt: Date): Promise<boolean>;
  takeOverStale(
    authorId: string,
    requestId: string,
    route: string,
    createdAt: Date,
    expiresAt: Date,
    staleBefore: Date,
  ): Promise<boolean>;
  takeOverExpired(
    authorId: string,
    requestId: string,
    route: string,
    createdAt: Date,
    expiresAt: Date,
    expiredBefore: Date,
  ): Promise<boolean>;
  deleteExpired(authorId: string, requestId: string, now: Date): Promise<boolean>;
}

/**
 * Системная очистка ключей идемпотентности. Как и `RetentionRepository`, метод
 * работает без `ownerId`: часовой проход обслуживает всех авторов сразу.
 */
export interface ApiRequestRetentionRepository {
  /** Истёкшие строки всех авторов, начиная с самых старых. */
  listExpired(now: Date, limit?: number): Promise<ApiRequestRecord[]>;
}

export interface NewEdit {
  chapterId: string;
  /** Инструкция автора; хранится для истории правок. */
  instruction: string;
  /** План с предпросмотром и хешем версии главы. */
  plan: EditPlan;
  /** Текст главы до правки: снимок для отказа, отмены (T-011) и аудита. */
  beforeText: string;
  /** SHA-256 `beforeText`: подтверждение проверяет, что глава не изменилась. */
  baseHash: string;
}

/**
 * Правки глав. Владелец — `ownerId` первым аргументом: правка находится только
 * через `chapters.book_id` своей книги, поэтому чужой `editId` неотличим от
 * несуществующего. Статус меняют только методы `markApplied`/`markUndone`, и
 * только из ожидаемого статуса: повторное нажатие не перезаписывает решение.
 *
 * Методы с `executor` вызываются внутри транзакции, где глава уже заблокирована
 * `lockActiveChapter`: чтение статуса и его смена видят одно и то же состояние.
 */
export interface EditRepository {
  /** Создаёт правку в статусе `proposed`; `null` — глава чужая или исчезла. */
  create(ownerId: string, input: NewEdit): Promise<Edit | null>;
  /** Правка владельца; `null` — не найдена или чужая, без деталей. */
  findById(ownerId: string, editId: string, executor?: SqlExecutor): Promise<Edit | null>;
  /**
   * Последняя применённая правка главы, которую ещё не отменяли. Более ранние
   * правки после отмены не возвращаются: повторная отмена не откатывает
   * предыдущую (отмена не раньше `applied_at` исключает правку из выбора).
   * `null` — отменять нечего.
   */
  findUndoable(
    ownerId: string,
    chapterId: string,
    executor: SqlExecutor,
  ): Promise<Edit | null>;
  /**
   * Переводит `proposed` → `applied`, сохраняя итоговый текст и время. `null` —
   * правка не найдена, чужая или уже решена: повторное подтверждение не меняет
   * данные.
   */
  markApplied(
    ownerId: string,
    editId: string,
    afterText: string,
    appliedAt: Date,
    executor?: SqlExecutor,
  ): Promise<Edit | null>;
  /**
   * Переводит `applied` → `undone`, сохраняя время отмены. `null` — правка не
   * найдена, чужая или уже отменена: повторная отмена ничего не меняет.
   */
  markUndone(
    ownerId: string,
    editId: string,
    undoneAt: Date,
    executor: SqlExecutor,
  ): Promise<Edit | null>;
  /** Переводит `proposed` → `rejected`; `null` — уже решена или чужая. */
  markRejected(ownerId: string, editId: string): Promise<Edit | null>;
}

export interface DictationRunRepository {
  /** Фиксирует метрики прогона диктовки: статус, шаги ASR/LLM и общее время. */
  create(authorId: string, input: NewDictationRun): Promise<DictationRun>;
}

/**
 * Отложенные расшифровки. Владелец — `authorId` из проверенного профиля:
 * чужой автор не видит и не может применить текст. Истёкшая, но ещё не
 * помеченная `consumed_at` запись остаётся читаемой, чтобы UI сообщил об
 * истечении, а не молча потерял текст.
 */
export interface PendingDictationRepository {
  /** Сохраняет отформатированный текст с TTL, пока автор выбирает главу. */
  create(ownerId: string, input: NewPendingDictation): Promise<PendingDictation>;
  /**
   * Последняя неприменённая расшифровка автора, включая истёкшую: сервис сам
   * решает, применить её или сообщить об истечении. Просроченную запись сервис
   * закрывает сразу после сообщения (`deleteExpired`), чтобы `PENDING_EXPIRED`
   * не повторялся при каждом выборе книги или главы.
   */
  findLatestUnconsumed(ownerId: string): Promise<PendingDictation | null>;
  /**
   * Атомарно помечает расшифровку применённой. `false` — она уже применена,
   * истекла к `consumedAt` или чужая: повторный выбор не добавляет текст
   * дважды.
   */
  consume(ownerId: string, pendingId: string, consumedAt: Date): Promise<boolean>;
  /**
   * Дописывает текст к ожидающей записи и продлевает TTL: вторая диктовка без
   * активной главы не создаёт вторую запись, которую позже можно случайно
   * применить к другой главе. `null` — запись уже применена или чужая.
   */
  appendText(
    ownerId: string,
    pendingId: string,
    text: string,
    expiresAt: Date,
  ): Promise<PendingDictation | null>;
  /**
   * Снимает отметку применения после сбоя записи в главу: текст снова ждёт
   * выбора, а не считается потерянным. Освобождается только та отметка, которую
   * поставил сам сервис (`consumedAt`). `false` — запись уже применена иначе.
   */
  release(ownerId: string, pendingId: string, consumedAt: Date): Promise<boolean>;
  /**
   * Удаляет неприменённые просроченные записи автора и возвращает их число.
   * Вызывается один раз после сообщения об истечении: текст больше не ждёт
   * выбора, и повторять уведомление не нужно.
   */
  deleteExpired(ownerId: string, now: Date): Promise<number>;
}
