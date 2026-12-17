/**
 * Журнал фрагментов и метрики диктовок в Postgres.
 *
 * Владение проверяется через `chapters` → `books.owner_id`: фрагмент чужой или
 * несуществующей главы не записывается (`null`), сервис отвечает так же, как на
 * «глава не найдена». `dictation_runs` принадлежат автору: `author_id` берётся
 * из проверенного профиля, а не из ввода.
 */
import { randomUUID } from "node:crypto";
import type {
  DictationRun,
  DictationStatus,
  Fragment,
  FragmentSource,
  NewDictationRun,
  NewFragment,
} from "../../domain/dictation.js";
import type {
  DictationRunRepository,
  FragmentRepository,
} from "../../ports/repositories.js";
import { toDate, toInteger, type Queryable } from "../query.js";

type FragmentRow = {
  id: string;
  chapter_id: string;
  source: string;
  text: string;
  asr_model: string | null;
  audio_file_id: string | null;
  created_at: Date | string;
};

type DictationRunRow = {
  id: string;
  author_id: string;
  audio_file_id: string | null;
  download_ms: number | string | null;
  asr_ms: number | string | null;
  llm_ms: number | string | null;
  total_ms: number | string;
  status: string;
  created_at: Date | string;
};

const FRAGMENT_COLUMNS =
  "id, chapter_id, source, text, asr_model, audio_file_id, created_at";

/** Статусы, которые приложение пишет в `dictation_runs` (проверка чтения). */
const DICTATION_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "unformatted",
  "asr-error",
  "llm-error",
  "no-active-chapter",
  "empty-result",
  "recognized",
]);

function toSource(value: string): FragmentSource {
  if (value !== "voice" && value !== "text") {
    throw new Error("неизвестный источник фрагмента");
  }
  return value;
}

function toStatus(value: string): DictationStatus {
  if (!DICTATION_STATUSES.has(value)) {
    throw new Error("неизвестный статус диктовки");
  }
  return value as DictationStatus;
}

function nullableInteger(value: number | string | null): number | null {
  return value === null ? null : toInteger(value);
}

function toFragment(row: FragmentRow): Fragment {
  return {
    id: row.id,
    chapterId: row.chapter_id,
    source: toSource(row.source),
    text: row.text,
    asrModel: row.asr_model,
    audioFileId: row.audio_file_id,
    createdAt: toDate(row.created_at),
  };
}

function toRun(row: DictationRunRow): DictationRun {
  return {
    id: row.id,
    authorId: row.author_id,
    audioFileId: row.audio_file_id,
    downloadMs: nullableInteger(row.download_ms),
    asrMs: nullableInteger(row.asr_ms),
    llmMs: nullableInteger(row.llm_ms),
    totalMs: toInteger(row.total_ms),
    status: toStatus(row.status),
    createdAt: toDate(row.created_at),
  };
}

export function createFragmentRepository(db: Queryable): FragmentRepository {
  async function chapterIsOwned(ownerId: string, chapterId: string): Promise<boolean> {
    const result = await db.query<{ one: number }>(
      `select 1 as one
       from chapters c join books b on b.id = c.book_id
       where c.id = $1 and b.owner_id = $2`,
      [chapterId, ownerId],
    );
    return result.rows.length > 0;
  }

  return {
    async create(ownerId: string, input: NewFragment): Promise<Fragment | null> {
      if (!(await chapterIsOwned(ownerId, input.chapterId))) {
        return null;
      }
      const result = await db.query<FragmentRow>(
        `insert into fragments
           (id, chapter_id, source, text, asr_model, audio_file_id)
         values ($1, $2, $3, $4, $5, $6)
         returning ${FRAGMENT_COLUMNS}`,
        [
          randomUUID(),
          input.chapterId,
          input.source,
          input.text,
          input.asrModel,
          input.audioFileId,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("фрагмент не сохранён: пустой результат insert");
      }
      return toFragment(row);
    },
  };
}

export function createDictationRunRepository(db: Queryable): DictationRunRepository {
  return {
    async create(authorId: string, input: NewDictationRun): Promise<DictationRun> {
      const result = await db.query<DictationRunRow>(
        `insert into dictation_runs
           (id, author_id, audio_file_id, download_ms, asr_ms, llm_ms, total_ms, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id, author_id, audio_file_id, download_ms, asr_ms, llm_ms, total_ms, status, created_at`,
        [
          randomUUID(),
          authorId,
          input.audioFileId,
          input.downloadMs,
          input.asrMs,
          input.llmMs,
          input.totalMs,
          input.status,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("метрики диктовки не сохранены: пустой результат insert");
      }
      return toRun(row);
    },
  };
}
