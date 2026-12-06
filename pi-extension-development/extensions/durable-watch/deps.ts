/**
 * Injectable dependencies for durable-watch: the job query and the timer.
 * Both are injectable so the extension itself never touches the filesystem
 * or the clock in a test.
 */

import { type SQLOutputValue, DatabaseSync } from "node:sqlite";

/** One durable agent job row, flattened to what the watcher displays. */
export interface JobRow {
  /** tasks.record->>'$.input.jobId' — the UUID the tools speak, not tasks.id. */
  jobId: string;
  /** tasks.status: pending, running, waiting, sleeping, completing, terminal. */
  status: string;
  /** One-line job description: deep-task's brief, a research job's topic. */
  brief: string;
  /** Count of this task's done submissions — the worker's step number. */
  step: number;
}

/**
 * Read every job of one kind out of one agent database. Rejects on any error.
 * Sync reads are enough here (node:sqlite is synchronous), so the query is
 * plain; a test may inject an async fake through the same type.
 */
export type QueryJobs = (dbPath: string, kind: string) => JobRow[] | Promise<JobRow[]>;

/** Start a repeating timer; returns the function that stops it. */
export type MakeInterval = (fn: () => void, ms: number) => () => void;

/** Everything the extension reaches outside its own session state. */
export interface DurableWatchDeps {
  queryJobs: QueryJobs;
  makeInterval: MakeInterval;
}

// Verified against the live agent databases by the orchestrator: a job is a
// task whose kind is the agent's task name — stored JSON-encoded as "deep-task"
// and "research.job" in the column, so both the quoted and the plain form are
// matched. Its step count is the number of 'done' submissions on conversations
// owned by the task's conversation. Queued research jobs have no task row yet
// (they live in the researcher's own queue document), so they are not rows here.
const SELECT_JOBS = `
SELECT
  t.record AS record,
  t.status AS status,
  (
    SELECT COUNT(*)
    FROM submissions s
    JOIN conversations c ON s.conversation_id = c.id
    WHERE c.owner_task_id = t.conversation_id AND s.status = 'done'
  ) AS step
FROM tasks t
WHERE t.kind = ?1 OR json_extract(t.kind, '$') = ?1
`;

/** Shape of a job task's record: the task input JSON. */
interface TaskRecord {
  input?: { jobId?: string; brief?: string; topic?: string };
}

/**
 * Flatten one SQLite row. A row whose record is missing, unparseable, or has
 * no jobId is skipped: without the UUID the tools cannot speak to the job.
 */
export const toJobRow = (row: Record<string, SQLOutputValue>): JobRow | undefined => {
  const record = row["record"];
  const status = row["status"];
  const step = row["step"];
  if (typeof record !== "string" || typeof status !== "string" || typeof step !== "number") {
    return undefined;
  }

  let parsed: TaskRecord | null;
  try {
    parsed = JSON.parse(record) as TaskRecord | null;
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;

  const input = parsed.input ?? {};
  const jobId = input.jobId;
  if (typeof jobId !== "string" || jobId === "") return undefined;

  const brief = input.brief ?? input.topic ?? "";
  return { jobId, status, brief: typeof brief === "string" ? brief : "", step };
};

/** The subset of a prepared statement the query needs. */
export interface JobStatement {
  all(kind: string): Record<string, SQLOutputValue>[];
}

/** The subset of a SQLite connection the query needs. */
export interface JobDatabase {
  prepare(sql: string): JobStatement;
  close(): void;
}

/** Open one agent database. Injectable so the query needs no real file. */
export type OpenDatabase = (dbPath: string) => JobDatabase;

/** Open the agent database read-only through node:sqlite. */
export const openDatabase: OpenDatabase = (dbPath) =>
  // SAFETY: `DatabaseSync` exposes exactly `prepare`/`close`, and a prepared
  // statement's `all()` returns one record per row keyed by column name, which
  // is the shape `JobDatabase` names.
  new DatabaseSync(dbPath, { readOnly: true }) as unknown as JobDatabase;

/** Build the job query over an injectable database opener. */
export const makeQueryJobs =
  (open: OpenDatabase): QueryJobs =>
  (dbPath, kind) => {
    const db = open(dbPath);
    try {
      return db
        .prepare(SELECT_JOBS)
        .all(kind)
        .map(toJobRow)
        .filter((row): row is JobRow => row !== undefined);
    } finally {
      db.close();
    }
  };

/** Query the agent database read-only through node:sqlite. */
export const queryJobs: QueryJobs = makeQueryJobs(openDatabase);

/** setInterval with a clearer, unref'd so it never keeps the process alive. */
export const makeInterval: MakeInterval = (fn, ms) => {
  const handle = setInterval(fn, ms);
  handle.unref();
  return () => clearInterval(handle);
};

/** Deps the extension uses when nothing is injected. */
export const DEFAULT_DEPS: DurableWatchDeps = { queryJobs, makeInterval };
