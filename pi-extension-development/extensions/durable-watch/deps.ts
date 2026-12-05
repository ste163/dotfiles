/**
 * Injectable dependencies for durable-watch: the job query and the timer.
 * Both are injectable so the extension itself never touches the filesystem
 * or the clock in a test.
 */

import { type SQLOutputValue, DatabaseSync } from "node:sqlite";

/** One deep-task job row, flattened to what the watcher displays. */
export interface JobRow {
  /** tasks.record->>'$.input.jobId' — the UUID the tools speak, not tasks.id. */
  jobId: string;
  /** tasks.status: pending, running, waiting, sleeping, completing, terminal. */
  status: string;
  /** tasks.record->>'$.input.brief', the one-line job description. */
  brief: string;
  /** Count of this task's done submissions — the worker's step number. */
  step: number;
}

/** Read every deep-task job out of one agent database. Rejects on any error. */
export type QueryJobs = (dbPath: string) => Promise<JobRow[]>;

/** Start a repeating timer; returns the function that stops it. */
export type MakeInterval = (fn: () => void, ms: number) => () => void;

/** Everything the extension reaches outside its own session state. */
export interface DurableWatchDeps {
  queryJobs: QueryJobs;
  makeInterval: MakeInterval;
}

// Verified against the live deep-task database by the orchestrator: jobs are
// tasks whose kind is 'deep-task' — stored JSON-encoded as "deep-task" in the
// column, so both the quoted and the plain form are matched. Their step count
// is the number of 'done' submissions on conversations owned by the task's
// conversation.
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
WHERE (t.kind = 'deep-task' OR json_extract(t.kind, '$') = 'deep-task')
`;

/** Shape of tasks.record for a deep-task job: the task input JSON. */
interface TaskRecord {
  input?: { jobId?: string; brief?: string };
}

/**
 * Flatten one SQLite row. A row whose record is missing, unparseable, or has
 * no jobId is skipped: without the UUID the tools cannot speak to the job.
 */
const toJobRow = (row: Record<string, SQLOutputValue>): JobRow | undefined => {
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

  const brief = input.brief ?? "";
  return { jobId, status, brief: typeof brief === "string" ? brief : "", step };
};

/** Query the agent database read-only through node:sqlite. */
export const queryJobs: QueryJobs = async (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(SELECT_JOBS)
      .all()
      .map(toJobRow)
      .filter((row): row is JobRow => row !== undefined);
  } finally {
    db.close();
  }
};

/** setInterval with a clearer, unref'd so it never keeps the process alive. */
export const makeInterval: MakeInterval = (fn, ms) => {
  const handle = setInterval(fn, ms);
  handle.unref();
  return () => clearInterval(handle);
};

/** Deps the extension uses when nothing is injected. */
export const DEFAULT_DEPS: DurableWatchDeps = { queryJobs, makeInterval };
