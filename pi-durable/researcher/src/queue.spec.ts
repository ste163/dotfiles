import type { Harness, ModelRef } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { JobsDoc, ResearchJob, type JobsState, type ResearchMode } from "./research.ts";
import {
  describeAcceptedJob,
  liveLease,
  normalizeTopic,
  planSubmit,
  pumpQueue,
  pumpQuietly,
  QUEUE_CAP,
  queuePosition,
  type PumpDeps,
} from "./queue.ts";

// ---------------------------------------------------------------------------
// Fakes

interface FakeLog {
  roots: number;
  resumes: number;
  created: { jobId: string; mode: ResearchMode; model: ModelRef }[];
  commits: number;
}

const noopLog = (): FakeLog => ({ roots: 0, resumes: 0, created: [], commits: 0 });

const queueState = (overrides: Partial<JobsState> = {}): JobsState => ({
  jobs: {},
  queue: [],
  lease: null,
  ...overrides,
});

const queued = (ids: string[]): JobsState => ({
  jobs: Object.fromEntries(ids.map((id) => [id, { topic: `topic ${id}`, createdAt: 0, mode: "light" as const }])),
  queue: [...ids],
  lease: null,
});

function fakeHarness(
  state: JobsState,
  log: FakeLog = noopLog(),
  taskState: unknown = { status: "running", checkpoint: { phase: "run", pass: 0 } },
): Harness {
  return {
    snapshot: async (token: unknown) => (token === JobsDoc ? state : undefined),
    root: async () => {
      log.roots += 1;
    },
    commit: async (change: (tx: never) => unknown) => {
      log.commits += 1;
      await change({
        createTask: async (task: unknown, input: unknown) => {
          assert.equal(task, ResearchJob);
          const parsed = input as { jobId: string; mode: ResearchMode; model: ModelRef };
          log.created.push({ jobId: parsed.jobId, mode: parsed.mode, model: parsed.model });
          return 7;
        },
        doc: async () => state,
      } as never);
    },
    getTask: async () => (taskState === undefined ? undefined : { state: taskState }),
    resume: () => {
      log.resumes += 1;
    },
  } as unknown as Harness;
}

const pumpDeps = (
  harness: Harness,
  overrides: Partial<Pick<PumpDeps, "selfPid" | "probe">> = {},
): PumpDeps => ({
  harness,
  selfPid: 4242,
  probe: { now: () => 1700000000000, isAlive: () => true },
  model: { provider: "test-provider", modelId: "test-model" },
  ...overrides,
});

// ---------------------------------------------------------------------------
// liveLease

test("liveLease reads a free slot as no lease", async () => {
  const lease = await liveLease(fakeHarness(queueState()), queueState(), pumpDeps(fakeHarness(queueState())).probe);
  assert.equal(lease, undefined);
});

test("liveLease holds the slot while the holder lives and the job runs", async () => {
  const state = queued(["a"]);
  state.jobs["a"] = { topic: "a", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "a", pid: 11, leasedAt: 0 };
  const lease = await liveLease(fakeHarness(state), state, { now: () => 0, isAlive: () => true });
  assert.deepEqual(lease, { jobId: "a", pid: 11, leasedAt: 0 });
});

test("liveLease covers every state that keeps a job on the model", async () => {
  const states = ["pending", "running", "waiting", "sleeping", "completing", "starting"];
  const held = await Promise.all(
    states.map(async (status) => {
      const state = queued(["a"]);
      state.jobs["a"] = { topic: "a", createdAt: 0, mode: "light", taskId: 7 };
      state.lease = { jobId: "a", pid: 11, leasedAt: 0 };
      const harness = fakeHarness(state, noopLog(), { status, checkpoint: { phase: "run", pass: 1 } });
      const lease = await liveLease(harness, state, { now: () => 0, isAlive: () => true });
      return { status, jobId: lease?.jobId };
    }),
  );
  for (const { status, jobId } of held) assert.equal(jobId, "a", status);
});

test("liveLease releases the slot when the task settled", async () => {
  const state = queued(["a"]);
  state.jobs["a"] = { topic: "a", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "a", pid: 11, leasedAt: 0 };
  const harness = fakeHarness(state, noopLog(), { status: "terminal", outcome: { status: "completed" } });
  const lease = await liveLease(harness, state, { now: () => 0, isAlive: () => true });
  assert.equal(lease, undefined);
});

test("liveLease releases the slot when the holder process is dead", async () => {
  // A session killed mid-job must not hold the single worker slot forever.
  const state = queued(["a"]);
  state.jobs["a"] = { topic: "a", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "a", pid: 11, leasedAt: 0 };
  const lease = await liveLease(fakeHarness(state), state, { now: () => 0, isAlive: () => false });
  assert.equal(lease, undefined);
});

test("liveLease releases the slot when the leased job record is gone", async () => {
  const state = queued(["a"]);
  state.lease = { jobId: "gone", pid: 11, leasedAt: 0 };
  const lease = await liveLease(fakeHarness(state), state, { now: () => 0, isAlive: () => true });
  assert.equal(lease, undefined);
});

test("liveLease trusts a claimed job whose task row is not readable yet", async () => {
  const state = queued(["a"]);
  state.jobs["a"] = { topic: "a", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "a", pid: 11, leasedAt: 0 };
  const harness = fakeHarness(state, noopLog(), undefined);
  const lease = await liveLease(harness, state, { now: () => 0, isAlive: () => true });
  assert.equal(lease?.jobId, "a");
});

// ---------------------------------------------------------------------------
// pumpQueue

test("pumpQueue idles with an empty queue and a free slot", async () => {
  const log = noopLog();
  const outcome = await pumpQueue(pumpDeps(fakeHarness(queueState(), log)));
  assert.deepEqual(outcome, { kind: "idle" });
  assert.equal(log.commits, 0);
  assert.equal(log.resumes, 0);
});

test("pumpQueue claims the head: task, lease, queue pop, arm", async () => {
  const state = queued(["first", "second"]);
  const log = noopLog();
  const outcome = await pumpQueue(pumpDeps(fakeHarness(state, log)));

  assert.deepEqual(outcome, { kind: "started", jobId: "first" });
  assert.equal(state.queue.length, 1);
  assert.equal(state.lease?.jobId, "first");
  assert.equal(state.lease?.pid, 4242);
  assert.equal(state.lease?.leasedAt, 1700000000000);
  assert.equal(state.jobs["first"]?.taskId, 7);
  assert.deepEqual(log.created, [
    { jobId: "first", mode: "light", model: { provider: "test-provider", modelId: "test-model" } },
  ]);
  assert.equal(log.roots, 1);
  assert.equal(log.resumes, 1);
});

test("pumpQueue refuses to start a second job while the slot is held", async () => {
  const state = queued(["next"]);
  state.jobs["current"] = { topic: "current", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "current", pid: 4242, leasedAt: 0 };
  const log = noopLog();
  const outcome = await pumpQueue(pumpDeps(fakeHarness(state, log)));

  assert.deepEqual(outcome, { kind: "busy", jobId: "current" });
  assert.deepEqual(state.queue, ["next"]);
  assert.equal(state.lease?.jobId, "current");
  assert.equal(log.resumes, 0);
});

test("pumpQueue takes over a lease whose holder died", async () => {
  const state = queued(["next"]);
  state.jobs["dead"] = { topic: "dead", createdAt: 0, mode: "light", taskId: 7 };
  state.lease = { jobId: "dead", pid: 11, leasedAt: 0 };
  const log = noopLog();
  const outcome = await pumpQueue(
    pumpDeps(fakeHarness(state, log), { probe: { now: () => 1, isAlive: () => false } }),
  );

  assert.deepEqual(outcome, { kind: "started", jobId: "next" });
  assert.equal(state.lease?.jobId, "next");
});

test("pumpQueue loses the claim when another process took the head", async () => {
  // The CAS check: the commit re-reads the doc, and a head that is no longer
  // first, or a slot someone else leased, ends the claim with no task created.
  const state = queued(["first"]);
  const log = noopLog();
  const harness = {
    snapshot: async () => state,
    root: async () => {
      log.roots += 1;
    },
    commit: async (change: (tx: never) => unknown) => {
      log.commits += 1;
      await change({
        createTask: async () => {
          throw new Error("the claim must not create a task");
        },
        doc: async () => queued(["other"]) as JobsState,
      } as never);
    },
    getTask: async () => ({ state: { status: "running" } }),
    resume: () => {
      log.resumes += 1;
    },
  } as unknown as Harness;

  const outcome = await pumpQueue(pumpDeps(harness));
  assert.deepEqual(outcome, { kind: "busy", jobId: "first" });
  assert.equal(log.resumes, 0);
});

test("pumpQueue loses the claim when the slot was leased inside the commit", async () => {
  const state = queued(["first"]);
  const log = noopLog();
  const harness = {
    snapshot: async () => state,
    root: async () => undefined,
    commit: async (change: (tx: never) => unknown) => {
      const raced = queued(["first"]);
      raced.lease = { jobId: "first", pid: 999, leasedAt: 0 };
      await change({
        createTask: async () => {
          throw new Error("the claim must not create a task");
        },
        doc: async () => raced as JobsState,
      } as never);
    },
    getTask: async () => ({ state: { status: "running" } }),
    resume: () => {
      log.resumes += 1;
    },
  } as unknown as Harness;

  const outcome = await pumpQueue(pumpDeps(harness));
  assert.deepEqual(outcome, { kind: "busy", jobId: "first" });
  assert.equal(log.resumes, 0);
});

test("pumpQueue drops a queued id whose job record is missing", async () => {
  const state = queueState({ queue: ["ghost", "real"], jobs: { real: { topic: "r", createdAt: 0, mode: "light" } } });
  const log = noopLog();
  const outcome = await pumpQueue(pumpDeps(fakeHarness(state, log)));

  assert.deepEqual(outcome, { kind: "busy", jobId: "ghost" });
  assert.deepEqual(state.queue, ["real"]);
  assert.equal(log.resumes, 0);
});

test("pumpQueue reports a failed claim without losing the queue", async () => {
  const state = queued(["first"]);
  const harness = {
    snapshot: async () => state,
    root: async () => undefined,
    commit: async () => {
      throw new Error("write-conflict");
    },
    getTask: async () => ({ state: { status: "running" } }),
    resume: () => undefined,
  } as unknown as Harness;

  const outcome = await pumpQueue(pumpDeps(harness));
  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.ok(outcome.reason.includes("write-conflict"));
  assert.deepEqual(state.queue, ["first"]);
  assert.equal(state.lease, null);
});

test("pumpQueue reports an unreadable research state", async () => {
  const harness = {
    snapshot: async () => {
      throw new Error("locked db");
    },
  } as unknown as Harness;
  const outcome = await pumpQueue(pumpDeps(harness));
  assert.equal(outcome.kind, "failed");
});

test("pumpQueue idles when the state doc has no rows yet", async () => {
  const harness = { snapshot: async () => undefined } as unknown as Harness;
  const outcome = await pumpQueue(pumpDeps(harness));
  assert.deepEqual(outcome, { kind: "idle" });
});

test("pumpQuietly swallows a driver failure", async () => {
  const harness = {
    snapshot: async () => {
      throw new Error("locked db");
    },
  } as unknown as Harness;
  await pumpQuietly(pumpDeps(harness));
});

test("pumpQuietly runs a started tick", async () => {
  const state = queued(["first"]);
  const log = noopLog();
  await pumpQuietly(pumpDeps(fakeHarness(state, log)));
  assert.equal(log.resumes, 1);
});

// ---------------------------------------------------------------------------
// Admission and display

test("planSubmit admits a job and reports its queue position", () => {
  const decision = planSubmit({ state: queued(["a", "b"]), topic: "new", mode: "light", jobId: "c" });
  assert.deepEqual(decision, { ok: true, position: 3 });
});

test("planSubmit admits the first job on a fresh state", () => {
  const decision = planSubmit({ state: undefined, topic: "new", mode: "light", jobId: "c" });
  assert.deepEqual(decision, { ok: true, position: 1 });
});

test("planSubmit refuses over the queue cap", () => {
  const state = queued(Array.from({ length: QUEUE_CAP }, (_, index) => `job-${index}`));
  const decision = planSubmit({ state, topic: "one too many", mode: "light", jobId: "extra" });
  assert.equal(decision.ok, false);
  if (!decision.ok) assert.ok(decision.text.includes(`queue is full (${QUEUE_CAP} waiting)`));
});

test("planSubmit refuses a queued topic that differs only in spacing", () => {
  const state = queueState({
    jobs: { a: { topic: "Qwen4  Speed", createdAt: 0, mode: "light" } },
    queue: ["a"],
  });
  const decision = planSubmit({ state, topic: "  qwen4 speed ", mode: "light", jobId: "b" });
  assert.equal(decision.ok, false);
  if (!decision.ok) assert.ok(decision.text.includes("already queued as job a"));
});

test("planSubmit ignores a topic held by the running job", () => {
  const state = queueState({
    jobs: { running: { topic: "Same", createdAt: 0, mode: "light", taskId: 7 } },
    lease: { jobId: "running", pid: 1, leasedAt: 0 },
  });
  const decision = planSubmit({ state, topic: "same", mode: "light", jobId: "b" });
  assert.deepEqual(decision, { ok: true, position: 1 });
});

test("normalizeTopic folds case, spacing, and edges", () => {
  assert.equal(normalizeTopic("  Qwen4   SPEED "), "qwen4 speed");
});

test("queuePosition reports a job's place in the FIFO", () => {
  const state = queued(["a", "b"]);
  assert.equal(queuePosition(state, "a"), 1);
  assert.equal(queuePosition(state, "b"), 2);
  assert.equal(queuePosition(state, "gone"), 0);
  assert.equal(queuePosition(undefined, "a"), 0);
});

test("describeAcceptedJob tells a started job it is on the model", () => {
  const text = describeAcceptedJob("abc", "Topic", 1, { kind: "started", jobId: "abc" });
  assert.ok(text.includes("abc"));
  assert.ok(text.includes("on the model now"));
});

test("describeAcceptedJob counts the jobs ahead of a queued one", () => {
  const text = describeAcceptedJob("abc", "Topic", 3, { kind: "busy", jobId: "other" });
  assert.ok(text.includes("position 3"));
  assert.ok(text.includes("2 job(s) ahead"));
});

test("describeAcceptedJob reports a driver failure without losing the job", () => {
  const text = describeAcceptedJob("abc", "Topic", 2, { kind: "failed", reason: "write conflict" });
  assert.ok(text.includes("write conflict"));
  const idle = describeAcceptedJob("abc", "Topic", 1, { kind: "idle" });
  assert.ok(idle.includes("position 1"));
});
