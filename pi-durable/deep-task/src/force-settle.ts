/**
 * force-settle.ts — the durable force-settle seam behind `task_abort`.
 *
 * Why the direct write is needed. pi-durable settles a task through its own
 * runtime, and every public settle path blocks behind the very invocation the
 * wedge is made of:
 *
 * - `Harness.abortTask(id, context)` — "Commit the abort mark, signal and join
 *   an active run invocation, and schedule the abort invocation." The join is
 *   `await marked.run.done` (`scheduler.js`), so an invocation blocked on a
 *   submission that never settles blocks `abortTask` with it.
 * - `Conversation.abort(context, { background: true })` — "resolves once the
 *   scope is idle": `abortConversation` awaits `waitForTask` for every task it
 *   reached, then `waitForIdle`, so it blocks on the same wedged work.
 * - `Harness.abortSubmission(id, ...)` — settles only a `queued` submission; a
 *   placed one answers `"already_placed"` and writes nothing
 *   (`submissions.js`), which is exactly the wedged state.
 * - `tx.setTask(record)` is documented "Internal: replace one task record.
 *   Tasks change their own state through their runtime." and is not on the
 *   public `Tx` interface at all.
 *
 * So no public pi-durable API settles a wedged task, and `task_abort` writes
 * the terminal record itself. Durable reads come from the `record` JSON column
 * of the `tasks` table (`storage.js` returns `parseJson(row.record)`), so the
 * write replaces that record's state with the terminal `aborted` outcome
 * `TaskState` defines and moves the `status` column to match, in one UPDATE
 * guarded on a live status: a task that already settled is never rewritten.
 * `entry.taskId` from the jobs ledger is the exact row id, so the write is
 * keyed by id, not by a record pattern match.
 *
 * Scope of the write: the scheduler keeps a live task's record in memory
 * (`CachedStorage` keeps live tasks until they end), so a reader in the same
 * process keeps seeing the wedged record until that invocation ends, and the
 * scheduler's own terminal commit later replaces this one with the real
 * outcome. Every durable reader, and every read after a restart, sees the job
 * terminal from this write, which is what a wedged job needs.
 *
 * The database is reached through an injected connector, so specs drive every
 * path with no filesystem access.
 */

import { DatabaseSync } from "node:sqlite";

/** One bound on the busy timeout: a competing writer in the harness's own connection is waited for. */
const DB_BUSY_TIMEOUT_MS = 5000;

/** Outcome recorded by a force-settle, and nothing else. */
export const ABORT_FORCE_REASON = "aborted by task_abort";

/** Result of one force-settle attempt. */
export type ForceSettleOutcome = "settled" | "already_terminal" | "not_found" | "failed";

/** Parameters the helper binds; the shapes `node:sqlite` accepts for the columns it writes. */
type SqlParam = string | number;

/** The `node:sqlite` surface the helper uses, in miniature; injected so specs never touch disk. */
export interface SettleConnection {
  get<T extends object>(sql: string, params: readonly SqlParam[]): T | undefined;
  run(sql: string, params: readonly SqlParam[]): void;
  close(): void;
}

/** Opens one connection on the durable database. */
export type OpenSettleDb = (path: string) => SettleConnection;

/**
 * One durable task row as the sqlite `record` column stores it: a
 * `TaskRecord`, read as plain JSON. Only `state`, `memos` and `endedAt` are
 * touched; every other field is carried through untouched.
 */
type StoredTaskRecord = {
  state?: { status?: string } & Record<string, unknown>;
  memos?: Record<string, unknown>;
  endedAt?: number;
} & Record<string, unknown>;

/**
 * `tasks` is the durable schema's default table name: deep-task's database is
 * opened by entry.ts with `openNodeSqliteStorage(path)` and no table prefix, so
 * the schema's identifiers are unprefixed. The row's `record` column carries
 * the JSON the durable reads return, and `status` mirrors `record.state.status`
 * (`commit.js` writes `write.value.state.status` into it).
 */
const SELECT_RECORD = "SELECT record FROM tasks WHERE id = ?";
const FORCE_TERMINAL =
  "UPDATE tasks SET status = 'terminal', record = ? WHERE id = ? AND status <> 'terminal'";

/**
 * Replace one live task's record with the terminal `aborted` outcome, directly
 * in the durable database. Never throws: every failure is an outcome the
 * caller logs, because an abort that cannot settle still has to answer.
 */
export function forceSettleTask(taskId: number, deps: ForceSettleDeps): ForceSettleOutcome {
  let db: SettleConnection;
  try {
    db = deps.open(deps.dbPath);
  } catch {
    return "failed";
  }
  try {
    const row = db.get<{ record: string }>(SELECT_RECORD, [taskId]);
    if (row === undefined) return "not_found";
    const record = JSON.parse(row.record) as StoredTaskRecord;
    if (record.state?.status === "terminal") return "already_terminal";
    const settled: StoredTaskRecord = {
      ...record,
      state: { status: "terminal", outcome: { status: "aborted", reason: deps.reason } },
      endedAt: deps.now(),
    };
    // A terminal `TaskRecord` carries no memos, and the checkpoint lives inside
    // `state`, so replacing `state` drops it.
    delete settled.memos;
    db.run(FORCE_TERMINAL, [JSON.stringify(settled), taskId]);
    return "settled";
  } catch {
    return "failed";
  } finally {
    // `close()` is its own guarded call: every path out of this helper — the
    // three returns above, the read failure, the write failure — has to reach
    // the caller with its outcome, so a connection that refuses to close after
    // the durable write already landed must not replace that outcome with a
    // throw. "Never throws" means the close too.
    try {
      db.close();
    } catch {
      // The outcome is already decided; a wedged connection is not the caller's problem.
    }
  }
}

/** Everything the seam wires: which database, the recorded reason, its clock, and its connector. */
export interface ForceSettleDeps {
  /** Path of deep-task's durable SQLite database. */
  dbPath: string;
  /** Reason stored in the terminal `aborted` outcome. */
  reason: string;
  /** Clock for `endedAt`, on the same clock the harness records times with. */
  now: () => number;
  /** Connection seam; production is `openNodeSettleDb`. */
  open: OpenSettleDb;
}

/** The seam `task_abort` calls: settle one task id, report what happened. */
export type ForceSettleTask = (taskId: number) => ForceSettleOutcome;

/** Build the seam over injected deps, so specs drive it with a fake connection. */
export function makeForceSettle(deps: ForceSettleDeps): ForceSettleTask {
  return (taskId) => forceSettleTask(taskId, deps);
}

/** Production connector: one read-write `node:sqlite` connection with a busy timeout. */
export function openNodeSettleDb(path: string): SettleConnection {
  const db = new DatabaseSync(path, { timeout: DB_BUSY_TIMEOUT_MS });
  return {
    get<T extends object>(sql: string, params: readonly SqlParam[]): T | undefined {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    run(sql: string, params: readonly SqlParam[]): void {
      db.prepare(sql).run(...params);
    },
    close(): void {
      db.close();
    },
  };
}
