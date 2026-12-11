import { randomUUID } from "node:crypto";
import { parseStoredEditPlan } from "../../domain/edit-plan.js";
import type { Edit, EditStatus } from "../../domain/types.js";
import type { EditRepository } from "../../ports/repositories.js";
import type { SqlExecutor } from "../../ports/transaction.js";
import { toDate, type Queryable } from "../query.js";

type EditRow = {
  id: string;
  chapter_id: string;
  author_id: string;
  instruction: string;
  plan: unknown;
  status: string;
  before_text: string;
  after_text: string | null;
  base_hash: string;
  created_at: Date | string;
  applied_at: Date | string | null;
  undone_at: Date | string | null;
};

const EDIT_COLUMNS =
  "e.id, e.chapter_id, e.author_id, e.instruction, e.plan, e.status, e.before_text, " +
  "e.after_text, e.base_hash, e.created_at, e.applied_at, e.undone_at";

const EDIT_STATUSES: readonly EditStatus[] = [
  "proposed",
  "applied",
  "rejected",
  "undone",
];

function toEditStatus(value: string): EditStatus {
  const status = EDIT_STATUSES.find((candidate) => candidate === value);
  if (status === undefined) {
    throw new Error("неизвестный статус правки в хранилище");
  }
  return status;
}

/**
 * Правки в Postgres. Владелец всегда передаётся первым аргументом, а чтение по
 * `editId` идёт через `chapters`/`books`: без совпадения `books.owner_id` строка
 * не находится, поэтому чужой id неотличим от несуществующего.
 *
 * Смена статуса — условный `update ... where status = ...`: повторное
 * подтверждение или отмена не перезаписывает уже принятое решение. Методы с
 * `executor` работают на соединении транзакции, где глава заблокирована
 * `lockActiveChapter`, поэтому статус и текст меняются как одно целое.
 */
export function createEditRepository(db: Queryable): EditRepository {
  const executorOf = (executor?: SqlExecutor): SqlExecutor => executor ?? db;

  function toEdit(row: EditRow): Edit {
    const plan = parseStoredEditPlan(row.plan);
    if (plan === null) {
      // План — недоверенные данные из БД: применять его нельзя.
      throw new Error("план правки в хранилище не соответствует контракту");
    }
    return {
      id: row.id,
      chapterId: row.chapter_id,
      authorId: row.author_id,
      instruction: row.instruction,
      plan,
      status: toEditStatus(row.status),
      beforeText: row.before_text,
      afterText: row.after_text,
      baseHash: row.base_hash,
      createdAt: toDate(row.created_at),
      appliedAt: row.applied_at === null ? null : toDate(row.applied_at),
      undoneAt: row.undone_at === null ? null : toDate(row.undone_at),
    };
  }

  async function findById(
    ownerId: string,
    editId: string,
    executor?: SqlExecutor,
  ): Promise<Edit | null> {
    const result = await executorOf(executor).query<EditRow>(
      `select ${EDIT_COLUMNS}
       from edits e
       join chapters c on c.id = e.chapter_id
       join books b on b.id = c.book_id
       where e.id = $1 and b.owner_id = $2`,
      [editId, ownerId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toEdit(row);
  }

  return {
    async create(ownerId, input) {
      // `insert ... select` связывает правку с главой владельца одним запросом:
      // чужой chapterId не создаёт строку.
      const result = await db.query<EditRow>(
        `insert into edits (id, chapter_id, author_id, instruction, plan, status, before_text, base_hash)
         select $1, c.id, $2, $3, $4::jsonb, 'proposed', $5, $6
         from chapters c
         join books b on b.id = c.book_id
         where c.id = $7 and b.owner_id = $2
         returning id, chapter_id, author_id, instruction, plan, status, before_text,
                   after_text, base_hash, created_at, applied_at, undone_at`,
        [
          randomUUID(),
          ownerId,
          input.instruction,
          JSON.stringify(input.plan),
          input.beforeText,
          input.baseHash,
          input.chapterId,
        ],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEdit(row);
    },

    findById,

    async markApplied(ownerId, editId, afterText, appliedAt, executor) {
      const edit = await findById(ownerId, editId, executor);
      if (edit === null) {
        return null;
      }
      const result = await executorOf(executor).query<EditRow>(
        `update edits
         set status = 'applied', after_text = $2, applied_at = $3
         where id = $1 and status = 'proposed'
         returning id, chapter_id, author_id, instruction, plan, status, before_text,
                   after_text, base_hash, created_at, applied_at, undone_at`,
        [edit.id, afterText, appliedAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEdit(row);
    },

    async findUndoable(ownerId, chapterId, executor) {
      // Последняя применённая правка, после которой не было отмены. `left join`
      // отсекает те правки, которые перекрыты более поздней отменой: повторная
      // отмена не возвращается к предыдущей. Сравнение `created_at` разрешает
      // совпадение времени, не открывая путь к откату ранней правки (лучше
      // сказать «нечего отменять», чем потерять более новый текст).
      const result = await executor.query<EditRow>(
        `select ${EDIT_COLUMNS}
         from edits e
         join chapters c on c.id = e.chapter_id
         join books b on b.id = c.book_id
         left join edits u
           on u.chapter_id = e.chapter_id
          and u.id <> e.id
          and u.status = 'undone'
          and u.undone_at is not null
          and u.undone_at >= e.applied_at
          and u.created_at >= e.created_at
         where b.owner_id = $1
           and e.chapter_id = $2
           and e.status = 'applied'
           and e.after_text is not null
           and u.id is null
         order by e.applied_at desc nulls last, e.created_at desc
         limit 1`,
        [ownerId, chapterId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEdit(row);
    },

    async markUndone(ownerId, editId, undoneAt, executor) {
      const edit = await findById(ownerId, editId, executor);
      if (edit === null) {
        return null;
      }
      const result = await executor.query<EditRow>(
        `update edits
         set status = 'undone', undone_at = $2
         where id = $1 and status = 'applied'
         returning id, chapter_id, author_id, instruction, plan, status, before_text,
                   after_text, base_hash, created_at, applied_at, undone_at`,
        [edit.id, undoneAt],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEdit(row);
    },

    async markRejected(ownerId, editId) {
      const edit = await findById(ownerId, editId);
      if (edit === null) {
        return null;
      }
      const result = await db.query<EditRow>(
        `update edits
         set status = 'rejected'
         where id = $1 and status = 'proposed'
         returning id, chapter_id, author_id, instruction, plan, status, before_text,
                   after_text, base_hash, created_at, applied_at, undone_at`,
        [edit.id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEdit(row);
    },
  };
}
