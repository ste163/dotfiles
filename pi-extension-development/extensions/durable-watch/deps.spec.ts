import assert from "node:assert/strict";
import { test } from "node:test";
import type { SQLOutputValue } from "node:sqlite";
import { makeInterval, makeQueryJobs, openDatabase, toJobRow, type JobDatabase } from "./deps.ts";

/**
 * `toJobRow` is the boundary that turns a raw SQLite row into the watcher's
 * row shape. Malformed rows must disappear rather than reach the footer, so
 * every rejection case is spelled out here.
 */

const validRow = (overrides: Record<string, unknown> = {}) => ({
  record: JSON.stringify({ input: { jobId: "job-1", brief: "build the thing" } }),
  status: "running",
  step: 2,
  ...overrides,
});

test("a well-formed research row becomes a job row", () => {
  assert.deepEqual(toJobRow(validRow()), {
    jobId: "job-1",
    status: "running",
    brief: "build the thing",
    step: 2,
  });
});

test("a research row's topic stands in for the brief", () => {
  const row = validRow({
    record: JSON.stringify({ input: { jobId: "job-2", topic: "Qwen4 speed" } }),
  });

  assert.equal(toJobRow(row)?.brief, "Qwen4 speed");
});

test("a brief wins over a topic when both are present", () => {
  const row = validRow({
    record: JSON.stringify({ input: { jobId: "job-3", brief: "brief", topic: "topic" } }),
  });

  assert.equal(toJobRow(row)?.brief, "brief");
});

test("a row with no brief or topic gets an empty one", () => {
  const row = validRow({ record: JSON.stringify({ input: { jobId: "job-4" } }) });

  assert.equal(toJobRow(row)?.brief, "");
});

test("a non-string brief is dropped to an empty one", () => {
  const row = validRow({ record: JSON.stringify({ input: { jobId: "job-5", brief: 42 } }) });

  assert.equal(toJobRow(row)?.brief, "");
});

test("a row without a record, status, or step is skipped", () => {
  assert.equal(toJobRow(validRow({ record: 7 })), undefined);
  assert.equal(toJobRow(validRow({ status: null })), undefined);
  assert.equal(toJobRow(validRow({ step: "2" })), undefined);
});

test("a record that is not JSON is skipped", () => {
  assert.equal(toJobRow(validRow({ record: "{not json" })), undefined);
});

test("a record that is JSON null or not an object is skipped", () => {
  assert.equal(toJobRow(validRow({ record: "null" })), undefined);
  assert.equal(toJobRow(validRow({ record: "5" })), undefined);
});

test("a record without an input object is skipped", () => {
  assert.equal(toJobRow(validRow({ record: JSON.stringify({ id: 1 }) })), undefined);
});

test("a record without a usable job id is skipped", () => {
  assert.equal(toJobRow(validRow({ record: JSON.stringify({ input: {} }) })), undefined);
  assert.equal(toJobRow(validRow({ record: JSON.stringify({ input: { jobId: "" } }) })), undefined);
  assert.equal(toJobRow(validRow({ record: JSON.stringify({ input: { jobId: 9 } }) })), undefined);
});

/**
 * The interval seam: an unref'd repeating timer a test can start and stop.
 * Real timers are fine here — the seam touches no disk and no network — but
 * the assertion window stays short.
 */

test("makeInterval repeats until its stop function runs", async () => {
  let fires = 0;
  const stop = makeInterval(() => {
    fires += 1;
  }, 5);

  await new Promise((resolve) => setTimeout(resolve, 30));
  stop();
  const afterStop = fires;

  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(afterStop >= 1, `expected the timer to fire, saw ${afterStop}`);
  assert.equal(fires, afterStop);
});

/** An opener that fails, as a missing or unreadable database file does. */
const brokenOpen = (): JobDatabase => {
  throw new Error("SQLITE_CANTOPEN");
};

/**
 * The query seam: `makeQueryJobs` over a fake connection, so the SQL plumbing
 * (open, prepare, map, filter, close) is exercised without a real database.
 */
const fakeDatabase = (
  rows: Record<string, SQLOutputValue>[],
  closeable = { closed: 0 },
): JobDatabase => ({
  prepare: () => ({
    all: () => rows,
  }),
  close: () => {
    closeable.closed += 1;
  },
});

test("the query maps rows and keeps only the usable ones", () => {
  const closed = { closed: 0 };
  const db = fakeDatabase(
    [
      {
        record: JSON.stringify({ input: { jobId: "a", brief: "one" } }),
        status: "running",
        step: 1,
      },
      { record: "{broken", status: "running", step: 0 },
      {
        record: JSON.stringify({ input: { jobId: "b", topic: "two" } }),
        status: "terminal",
        step: 3,
      },
    ],
    closed,
  );

  const rows = makeQueryJobs(() => db)("/db/research.sqlite", "research.job");

  assert.deepEqual(rows, [
    { jobId: "a", status: "running", brief: "one", step: 1 },
    { jobId: "b", status: "terminal", brief: "two", step: 3 },
  ]);
});

test("the query passes the agent kind through and always closes the database", () => {
  const kinds: string[] = [];
  const closed = { closed: 0 };
  const db: JobDatabase = {
    prepare: () => ({
      all: (kind: string) => {
        kinds.push(kind);
        return [];
      },
    }),
    close: () => {
      closed.closed += 1;
    },
  };

  assert.deepEqual(makeQueryJobs(() => db)("/db/research.sqlite", "research.job"), []);
  assert.deepEqual(kinds, ["research.job"]);
  assert.equal(closed.closed, 1);
});

test("a database error still closes the connection", () => {
  const closed = { closed: 0 };
  const db: JobDatabase = {
    prepare: () => {
      throw new Error("no such table");
    },
    close: () => {
      closed.closed += 1;
    },
  };

  assert.throws(
    () => makeQueryJobs(() => db)("/db/research.sqlite", "research.job"),
    /no such table/,
  );
  assert.equal(closed.closed, 1);
});

test("an opener error propagates to the caller", () => {
  assert.throws(() => makeQueryJobs(brokenOpen)("/nope.sqlite", "research.job"), /SQLITE_CANTOPEN/);
});

test("the real opener reads sqlite in memory without touching a file", () => {
  const db = openDatabase(":memory:");

  assert.equal(typeof db.prepare, "function");
  assert.equal(typeof db.close, "function");
  db.close();
});
