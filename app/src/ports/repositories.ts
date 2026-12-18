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
import type {
  DictationText,
  DictationTextConfirmation,
  NewDictationText,
} from "../domain/dictation-texts.js";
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
  /**
   * Создаёт книгу владельца. `executor` — соединение транзакции: `BookService`
   * создаёт книгу и делает её активной одной транзакцией, поэтому оба insert
   * идут через один `SqlExecutor` и сбой второго откатывает первый.
   */
  create(ownerId: string, input: NewBook, executor?: SqlExecutor): Promise<Book>;
  /** Книги автора в порядке создания; пустой массив — валидное состояние. */
  list(ownerId: string): Promise<Book[]>;
  findById(ownerId: string, bookId: string, executor?: SqlExecutor): Promise<Book | null>;
  /**
   * Меняет название книги владельца и её `updated_at`. `null` — книга чужая
   * или не найдена: чужие данные не читаются и не меняются.
   */
  updateTitle(ownerId: string, bookId: string, title: string): Promise<Book | null>;
  /** `true` — книга удалена; `false` — не найдена или чужая. */
  delete(ownerId: string, bookId: string): Promise<boolean>;
  /** Активная книга автора из `author_settings`; `null` — выбор не сделан. */
  getActiveBookId(ownerId: string): Promise<string | null>;
  /**
   * Сохраняет активную книгу (или сбрасывает выбор при `null`). `false` —
   * книга не принадлежит автору. `executor` — соединение транзакции, в которой
   * создаётся книга: проверка владельца и upsert видят одну и ту же запись.
   */
  setActiveBookId(
    ownerId: string,
    bookId: string | null,
    executor?: SqlExecutor,
  ): Promise<boolean>;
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

/**
 * Позиция главы уже занята: `create` упёрся в уникальный индекс
 * `chapters_book_position_uidx` (две главы одной книги не могут стоять на одной
 * позиции). Репозиторий сообщает об этом отдельным типом, чтобы сервис повторил
 * операцию в новой транзакции и пересчитал позицию, а не показывал автору
 * ошибку базы. На живом Postgres до этого не доходит: `create` считает позицию
 * под `select ... for update` по строке книги.
 */
export class ChapterPositionTakenError extends Error {
  override readonly name = "ChapterPositionTakenError";

  constructor() {
    super("позиция главы уже занята: повторите добавление");
  }
}

/**
 * Параметры `reorder`: вызывающий уже взял блокировку строки книги в этой же
 * транзакции (`moveChapter`), поэтому повторный `select ... for update` не нужен.
 */
export interface ReorderOptions {
  /** `true` — блокировка книги уже взята вызывающим в этой транзакции. */
  bookLocked?: boolean;
}

export interface ChapterRepository {
  /**
   * Добавляет главу в конец книги (позиция = max + 1) и возвращает её. Позиция
   * считается под блокировкой строки книги (`select ... for update`), поэтому
   * параллельные создания не получают одну и ту же: `executor` — соединение
   * транзакции, в которой взята блокировка. `null` — книга не принадлежит
   * автору. `ChapterPositionTakenError` — позицию занял другой insert, хотя
   * блокировки не хватило (например, `pg-mem` не держит `for update`): сервис
   * повторяет операцию и пересчитывает позицию.
   */
  create(
    ownerId: string,
    bookId: string,
    input: NewChapter,
    executor: SqlExecutor,
  ): Promise<Chapter | null>;
  /** Главы книги в порядке `position`, с текстом; чужая книга даёт `[]`. */
  listByBook(ownerId: string, bookId: string, executor?: SqlExecutor): Promise<Chapter[]>;
  findById(
    ownerId: string,
    chapterId: string,
    executor?: SqlExecutor,
  ): Promise<Chapter | null>;
  /** `null` — глава не найдена или чужая. */
  rename(ownerId: string, chapterId: string, title: string): Promise<Chapter | null>;
  /**
   * Дописывает фрагмент в конец главы, отделяя его пустой строкой, и возвращает
   * главу с новым текстом. Новый текст вычисляется из актуальной строки:
   * запись идёт compare-and-set по прочитанному тексту, поэтому если главу
   * изменили между чтением и записью (подтверждение/отмена правки, соседняя
   * диктовка), операция перечитывает главу и дописывает фрагмент к новому
   * тексту, а не затирает его. `null` — глава не найдена, удалена или чужая:
   * данные не меняются. Пустой/пробельный фрагмент тоже ничего не меняет и не
   * двигает `updated_at`. `ChapterBusyError` — глава меняется так часто, что
   * фрагмент не удалось дописать за отведённое число попыток: текст главы не
   * перезаписан, вызывающий код обязан сохранить фрагмент (диктовка — в
   * `pending_dictations`). Склейку задаёт `domain/dictation.ts`, а не SQL.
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
   * Блокирует строку книги на время транзакции (`select ... for update`):
   * `create`, `reorder` и `delete` главы сериализуются по одной книге, поэтому
   * позиции `0…N-1` не дублируются и не пропускают шаг посреди перестановки.
   * `false` — книга чужая или её нет: данные не меняются.
   */
  lockBook(ownerId: string, bookId: string, executor: SqlExecutor): Promise<boolean>;
  /**
   * Переписывает позиции глав в заданном порядке (0…n-1) под блокировкой книги.
   * Запись двухфазная: сначала все позиции уводятся в отрицательные, затем
   * выдаются итоговые 0…n-1, поэтому обмен соседних глав не падает на
   * промежуточном совпадении с уникальным индексом `(book_id, position)`.
   * `options.bookLocked` — блокировка книги уже взята вызывающим в этой же
   * транзакции: повторный `for update` не выполняется.
   * `null` — набор id не совпадает с главами книги (устаревший список в UI) или
   * книга чужая; данные не меняются.
   */
  reorder(
    ownerId: string,
    bookId: string,
    orderedChapterIds: readonly string[],
    executor: SqlExecutor,
    options?: ReorderOptions,
  ): Promise<Chapter[] | null>;
  /**
   * Удаляет главу и переписывает позиции оставшихся в `0…n-1`, чтобы порядок не
   * терял непрерывность. `executor` — соединение транзакции, в которой взята
   * блокировка книги. `false` — глава не найдена или чужая.
   */
  delete(ownerId: string, chapterId: string, executor: SqlExecutor): Promise<boolean>;
  /** Активная глава книги из `book_settings`; `null` — выбор не сделан. */
  getActiveChapterId(ownerId: string, bookId: string): Promise<string | null>;
  /**
   * Сохраняет активную главу книги (или сбрасывает выбор при `null`). `false` —
   * глава не принадлежит книге/автору. `executor` — соединение транзакции, в
   * которой создаётся глава: `addChapter` пишет главу и активную главу одной
   * транзакцией.
   */
  setActiveChapterId(
    ownerId: string,
    bookId: string,
    chapterId: string | null,
    executor?: SqlExecutor,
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

/**
 * Не подтверждённые голосовые тексты и черновики (`dictation_texts`).
 * Владелец — `ownerId` первым аргументом каждого метода: чужая запись не
 * читается и не изменяется, а чтения «по одному id» без владельца в контракте
 * нет. Подтверждённые и удалённые записи остаются tombstone-строками, но в
 * `listActive` не попадают.
 *
 * Условные `update ... where` не дают двум параллельным запросам дважды
 * захватить задачу форматирования (`queued -> running`) или подтверждение
 * (`confirmed_at is null`), а завершение форматирования не перезаписывает
 * удалённую или подтверждённую запись.
 */
export interface DictationTextRepository {
  /** Создаёт не подтверждённый текст в состоянии `unconfirmed`/`idle`. */
  create(ownerId: string, input: NewDictationText): Promise<DictationText>;
  /** Активные (не подтверждённые и не удалённые) записи владельца, новые первыми. */
  listActive(ownerId: string): Promise<DictationText[]>;
  /**
   * Запись владельца, включая подтверждённые и удалённые tombstone-строки.
   * `null` — записи нет или она чужая, без раскрытия деталей.
   */
  findById(ownerId: string, textId: string): Promise<DictationText | null>;
  /**
   * Переименовывает активную запись владельца (`deleted_at is null and
   * confirmed_at is null`) и обновляет `updated_at`. `null` — записи нет, она
   * чужая, подтверждена или удалена: данные не меняются.
   */
  renameTitle(
    ownerId: string,
    textId: string,
    title: string | null,
    updatedAt: Date,
  ): Promise<DictationText | null>;
  /**
   * Активные (не подтверждённые и не удалённые) записи владельца, у которых
   * название или сырой текст содержит запрос без учёта регистра; новые первыми
   * (`created_at desc, id desc`).
   */
  searchActive(ownerId: string, query: string): Promise<DictationText[]>;
  /**
   * Переводит активную запись в `draft`, не сбрасывая `formatted_text` и этап
   * форматирования. `null` — записи нет, она чужая, подтверждена или удалена.
   */
  markDraft(
    ownerId: string,
    textId: string,
    updatedAt: Date,
  ): Promise<DictationText | null>;
  /**
   * Идемпотентно ставит форматирование: `idle|failed|ready -> queued`.
   * Повтор для `queued`/`running` возвращает текущую запись без второй задачи;
   * `null` — запись не активна или чужая. `raw_text` не меняется.
   */
  requestFormat(
    ownerId: string,
    textId: string,
    requestedAt: Date,
  ): Promise<DictationText | null>;
  /**
   * Захватывает задачу форматирования `queued -> running` с увеличением
   * `format_attempts` и записью `format_started_at`. `null` — задача уже
   * захвачена другим тиком/вызовом, запись не активна или чужая.
   */
  claimFormatTask(
    ownerId: string,
    textId: string,
    startedAt: Date,
  ): Promise<DictationText | null>;
  /** Завершает захваченную задачу `running -> ready`, сохраняя `formatted_text`. */
  finishFormatReady(
    ownerId: string,
    textId: string,
    formattedText: string,
    finishedAt: Date,
  ): Promise<DictationText | null>;
  /** Завершает захваченную задачу `running -> failed`; сырой текст сохраняется. */
  finishFormatFailed(
    ownerId: string,
    textId: string,
    finishedAt: Date,
  ): Promise<DictationText | null>;
  /**
   * Возвращает захваченную, но не завершённую задачу `running -> queued`
   * (например, после перезапуска или истечения аренды). `null` — запись не
   * была в `running` или уже не активна.
   */
  requeueFormatTask(
    ownerId: string,
    textId: string,
    updatedAt: Date,
  ): Promise<DictationText | null>;
  /**
   * Атомарно захватывает активную запись для подтверждения (`confirmed_at`
   * становится отметкой захвата). `null` — запись чужая, удалена, уже
   * подтверждена или захвачена параллельным запросом.
   */
  claimConfirmation(
    ownerId: string,
    textId: string,
    claimedAt: Date,
    executor?: SqlExecutor,
  ): Promise<DictationText | null>;
  /**
   * Освобождает захват подтверждения после сбоя записи в главу (например,
   * `ChapterBusyError`): текст и активность записи сохраняются, повтор возможен.
   */
  releaseConfirmation(
    ownerId: string,
    textId: string,
    claimedAt: Date,
    releasedAt: Date,
  ): Promise<boolean>;
  /**
   * Фиксирует успешное подтверждение: сохраняет `confirmed_at`,
   * `confirmed_chapter_id`, `confirmed_variant`, `confirmed_added_words` и
   * очищает оба текста. Условие по `claimedAt` не даёт двум запросам записать
   * результат дважды. `null` — захват потерян или запись удалена.
   */
  completeConfirmation(
    ownerId: string,
    textId: string,
    claimedAt: Date,
    result: DictationTextConfirmation,
    executor?: SqlExecutor,
  ): Promise<DictationText | null>;
  /**
   * Мягко удаляет запись владельца, очищая `raw_text` и `formatted_text`.
   * `true` — своя запись удалена или уже была удалена (повтор безопасен);
   * `false` — записи нет или она чужая.
   */
  softDelete(
    ownerId: string,
    textId: string,
    deletedAt: Date,
  ): Promise<boolean>;
}

/**
 * Системная очередь форматирования. Как и retention-репозитории, работает без
 * `ownerId`: воркер в процессе обслуживает задачи всех авторов сразу, а
 * возврат `running` в `queued` нужен после перезапуска приложения.
 */
export interface DictationTextQueueRepository {
  /** Задачи в статусе `queued` в порядке постановки (не больше `limit`). */
  listQueued(limit?: number): Promise<DictationText[]>;
  /**
   * Возвращает зависшие задачи `running -> queued`. Без `staleBefore` —
   * все активные `running` (старт приложения); с ним — только начатые не
   * позже `staleBefore` (истёкшая аренда). Возвращает число строк.
   */
  requeueRunning(now: Date, staleBefore?: Date): Promise<number>;
}
