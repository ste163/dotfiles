import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type {
  Conversation,
  ConversationId,
  RunningTask,
  TaskId,
  TaskRuntime,
} from "@earendil-works/pi-durable";
import { UsageDoc } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  FindingsDoc,
  formatSearchResults,
  JobsDoc,
  MAX_PASSES,
  passPrompt,
  ReportDoc,
  ResearchJob,
  researchExtension,
  setResearchLogger,
  synthesizePartialReport,
  workerAgent,
  WORKER_INSTRUCTIONS,
  createWorker,
  type FindingsState,
  type JobsState,
  type ResearchJobInput,
  type ResearchJobResult,
  type ResearchJobState,
} from "./research.ts";
import type { WebApi } from "./web.ts";

const fakeWeb: WebApi = {
  search: async () => [],
  fetchPage: async () => ({ title: "", content: "" }),
};

// ---------------------------------------------------------------------------
// Pure units

test("passPrompt carries the topic, pass number, and stop rules", () => {
  const prompt = passPrompt("topic", 1, false, "deep");
  assert.ok(prompt.includes("topic"));
  assert.ok(prompt.includes("Pass 1"));
  assert.ok(prompt.includes("record_report"));
  assert.ok(prompt.includes("record_findings"));
  assert.ok(prompt.includes("parallel tool calls"));
  assert.ok(prompt.includes("pragmatic"));
  assert.ok(prompt.includes("more needed"));
  const final = passPrompt("topic", 6, true, "deep");
  assert.ok(final.includes("final pass"));
  assert.ok(final.includes("write the report via record_report no matter what"));
});

test("light passPrompt bounds the lookup and allows a second pass", () => {
  const prompt = passPrompt("topic", 1, false, "light");
  assert.ok(prompt.includes("Quick lookup"));
  assert.ok(prompt.includes("up to 2 searches"));
  assert.ok(prompt.includes("at most 2 pages"));
  assert.ok(prompt.includes("SHORT report"));
  assert.ok(prompt.includes("At most 2 passes"));
  assert.ok(prompt.includes("more needed"));
  const final = passPrompt("topic", 2, true, "light");
  assert.ok(final.includes("final pass"));
  assert.ok(final.includes("write the report via record_report no matter what"));
});

test("workerAgent uses the given model and honors overrides", () => {
  const agent = workerAgent(MODEL);
  assert.deepEqual(agent.model, MODEL);
  assert.equal(agent.instructions, WORKER_INSTRUCTIONS);
  // A durable research run is unbounded: a tool-round ceiling ends the run
  // `unanswered` with reason `turn_limit`, which fails the whole job.
  assert.equal(agent.maxTurns, null);
  const custom = workerAgent({ provider: "faux", modelId: "faux-1" });
  assert.deepEqual(custom.model, { provider: "faux", modelId: "faux-1" });
});

test("WORKER_INSTRUCTIONS names the hard research rules", () => {
  assert.ok(WORKER_INSTRUCTIONS.includes("record_findings"));
  assert.ok(WORKER_INSTRUCTIONS.includes("never invent a source"));
  assert.ok(WORKER_INSTRUCTIONS.includes("Batch your searches"));
  assert.ok(WORKER_INSTRUCTIONS.includes("Be pragmatic"));
});

test("formatSearchResults handles empty and multiple results", () => {
  assert.equal(formatSearchResults([]), "(no results)");
  const text = formatSearchResults([
    { title: "One", url: "https://one", content: "content one" },
    { title: "Two", url: "https://two", content: "content two" },
  ]);
  assert.ok(text.includes("- One"));
  assert.ok(text.includes("https://one"));
  assert.ok(text.includes("content one"));
  assert.ok(text.includes("- Two"));
  assert.ok(text.includes("https://two"));
});

test("researchExtension installs the four worker tools and the job task", () => {
  const extension = researchExtension(fakeWeb);
  const names = extension.tools?.map((tool) => tool.name).toSorted();
  assert.deepEqual(names, ["fetch_page", "record_findings", "record_report", "search_web"]);
  assert.deepEqual(extension.tasks, [ResearchJob]);
});

test("search_web and fetch_page tools log their timing", async () => {
  const logs: string[] = [];
  setResearchLogger((message) => logs.push(message));
  try {
    const extension = researchExtension(fakeWeb);
    const search = extension.tools?.find((tool) => tool.name === "search_web");
    assert.ok(search !== undefined);
    const executeSearch = search.execute as (
      args: unknown,
      api: never,
      context: Context,
    ) => Promise<unknown>;
    await executeSearch({ query: "q" }, {} as never, BACKGROUND_CONTEXT);

    const fetch = extension.tools?.find((tool) => tool.name === "fetch_page");
    assert.ok(fetch !== undefined);
    const executeFetch = fetch.execute as (
      args: unknown,
      api: never,
      context: Context,
    ) => Promise<unknown>;
    await executeFetch({ url: "https://x" }, {} as never, BACKGROUND_CONTEXT);

    assert.ok(logs.some((line) => /tool=search_web ms=\d+ results=\d+ query=q/.test(line)));
    assert.ok(logs.some((line) => /tool=fetch_page ms=\d+ chars=\d+ url=https:\/\/x/.test(line)));
  } finally {
    setResearchLogger(undefined);
  }
});

// ---------------------------------------------------------------------------
// Phase handler: called directly with fake runtime and fake worker.
// No harness, no model, no generations — pure unit tests.

const TASK_ID = 1 as unknown as TaskId<ResearchJobResult>;
const WORKER_ID = 9 as unknown as ConversationId;
const MODEL = { provider: "test-provider", modelId: "test-model" };
const INPUT: ResearchJobInput = {
  jobId: "job",
  topic: "topic",
  model: MODEL,
  mode: "deep",
};

type Settled = { status: "done" } | { status: "unanswered"; reason: string };

interface FakeWorker {
  submitted: { content: string; requestId: string }[];
  settled: Settled;
  submit(
    draft: { type: string; content: string; requestId: string },
    context: Context,
  ): Promise<{
    wait(context: Context): Promise<Settled>;
  }>;
}

interface FakeTx {
  scanConversations(
    query: { ownerTaskId: TaskId<ResearchJobResult> },
    limit: number,
  ): Promise<{
    items: { id: number }[];
  }>;
  createConversation(options: { ownership: unknown }): Promise<{ id: number }>;
  doc(token: unknown, ...rest: unknown[]): Promise<{ jobs: Record<string, { workerId?: number }> }>;
}

const castTask = (
  checkpoint: ResearchJobState,
): RunningTask<ResearchJobInput, ResearchJobState, ResearchJobResult> =>
  ({
    id: TASK_ID,
    input: INPUT,
    state: { status: "running", checkpoint },
    conversationId: 1,
  }) as unknown as RunningTask<ResearchJobInput, ResearchJobState, ResearchJobResult>;

const emptyJobsTx = (): FakeTx => ({
  scanConversations: async () => ({ items: [] }),
  createConversation: async () => ({ id: WORKER_ID }),
  doc: async () => ({ jobs: {} }),
});

const REPORT = {
  topic: "topic",
  synthesis: "SYNTH",
  unresolved: [],
  writtenAt: "2026-12-01T00:00:00.000Z",
};

const NO_FINDINGS: FindingsState = { sites: [] };

/** A JobsDoc state with the slot leased to the job under test. */
function leasedQueueState(jobId = "job"): JobsState {
  return {
    jobs: { [jobId]: { topic: "topic", createdAt: 0, mode: "deep", taskId: 1 } },
    queue: ["next"],
    lease: { jobId, pid: 4242, leasedAt: 0 },
  };
}

/** A JobsDoc state with a free slot and one job waiting. */
function idleQueueState(): JobsState {
  return {
    jobs: { job: { topic: "topic", createdAt: 0, mode: "deep" }, next: { topic: "n", createdAt: 0, mode: "light" } },
    queue: ["next"],
    lease: null,
  };
}

interface ReportDocState {
  topic: string;
  synthesis: string;
  unresolved: unknown[];
  writtenAt: string;
}

/** Runs the pass phase with fakes wired the way the phase expects. */
async function runPhase(
  checkpoint: ResearchJobState,
  report: unknown,
  settled: Settled,
  input: ResearchJobInput = INPUT,
  findings: FindingsState = NO_FINDINGS,
  jobsState: JobsState = idleQueueState(),
): Promise<{
  commits: unknown[];
  worker: FakeWorker;
  logs: string[];
  reportDoc: ReportDocState;
  jobsState: JobsState;
}> {
  const logs: string[] = [];
  setResearchLogger((message) => logs.push(message));
  try {
    const worker: FakeWorker = {
      submitted: [],
      settled,
      submit: async (draft) => {
        worker.submitted.push({ content: draft.content, requestId: draft.requestId });
        return { wait: async () => settled };
      },
    };
    const commits: unknown[] = [];
    const conversations: number[] = [];
    const reportDoc: ReportDocState = { topic: "", synthesis: "", unresolved: [], writtenAt: "" };

    const fakeTx: FakeTx = {
      scanConversations: async () => ({ items: [] }),
      createConversation: async () => ({ id: WORKER_ID }),
      doc: async (token: unknown) => {
        if (token === ReportDoc) return reportDoc as never;
        if (token === FindingsDoc) return findings as never;
        return jobsState as never;
      },
    };

    const fakeRuntime = {
      conversation: async (id: number) => {
        conversations.push(id);
        return worker as unknown as Conversation;
      },
      snapshot: async (token: unknown, ..._rest: unknown[]) => {
        if (token === ReportDoc) return report;
        if (token === FindingsDoc) return findings;
        if (token === UsageDoc)
          return {
            models: { "steambox/swift-1.5-iq3_xxs": { input: 10, output: 5 } },
            tools: {},
          };
        return undefined;
      },
      now: () => 1700000000000,
      commit: async (change: (tx: FakeTx, current: unknown) => unknown) => {
        commits.push(await change(fakeTx, undefined));
      },
    };

    const phases = ResearchJob.definition.phases;
    const task = {
      id: TASK_ID,
      input,
      state: { status: "running", checkpoint },
      conversationId: 1,
    } as unknown as RunningTask<ResearchJobInput, ResearchJobState, ResearchJobResult>;
    await phases.run(
      task as never,
      fakeRuntime as never as TaskRuntime<
        ResearchJobInput,
        ResearchJobState,
        ResearchJobResult,
        object
      >,
      BACKGROUND_CONTEXT,
    );
    assert.equal(conversations[0], WORKER_ID);
    return { commits, worker, logs, reportDoc, jobsState };
  } finally {
    setResearchLogger(undefined);
  }
}

test("first pass creates the worker, submits the pass prompt, and completes on a report", async () => {
  const result = await runPhase({ phase: "run", pass: 0 }, REPORT, { status: "done" });

  assert.equal(result.worker.submitted.length, 1);
  assert.ok(result.worker.submitted[0]?.content.includes("Pass 1"));
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:pass:1");

  // First commit: createWorker checkpoint. Second: terminal completed.
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "run", pass: 0, workerId: WORKER_ID },
  });
  assert.deepEqual(result.commits[1], {
    status: "terminal",
    outcome: { status: "completed", result: "SYNTH" },
  });
});

test("a pass without a report advances to the next pass", async () => {
  const result = await runPhase({ phase: "run", pass: 1, workerId: WORKER_ID }, undefined, {
    status: "done",
  });
  assert.equal(result.worker.submitted.length, 1);
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:pass:2");
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "run", pass: 2, workerId: WORKER_ID },
  });
});

test("the last pass without a report fails the job", async () => {
  const result = await runPhase(
    { phase: "run", pass: MAX_PASSES - 1, workerId: WORKER_ID },
    undefined,
    { status: "done" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: `no report after ${MAX_PASSES} passes` },
    },
  });
});

test("light mode fails after its second pass without a report", async () => {
  const lightInput: ResearchJobInput = { ...INPUT, mode: "light" };
  const result = await runPhase(
    { phase: "run", pass: 1, workerId: WORKER_ID },
    undefined,
    { status: "done" },
    lightInput,
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: "no report after 2 passes" },
    },
  });
});

test("an unsettled non-turn_limit pass fails the job with the reason", async () => {
  const result = await runPhase({ phase: "run", pass: 0 }, undefined, {
    status: "unanswered",
    reason: "model_error",
  });
  assert.deepEqual(result.commits[1], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: "pass 1 failed: model_error" },
    },
  });
  const line = result.logs.find((entry) => entry.includes("phase=pass:1"));
  assert.ok(line !== undefined && line.includes("reason=model_error"));
});

test("turn_limit on a non-last pass advances the checkpoint", async () => {
  const result = await runPhase({ phase: "run", pass: 1, workerId: WORKER_ID }, undefined, {
    status: "unanswered",
    reason: "turn_limit",
  });
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "run", pass: 2, workerId: WORKER_ID },
  });
  const line = result.logs.find((entry) => entry.includes("phase=pass:2"));
  assert.ok(line !== undefined && line.includes("outcome=turn_limit"));
});

test("turn_limit on the last pass synthesizes a partial report from findings", async () => {
  const findings: FindingsState = {
    sites: [
      {
        title: "Alpha Site",
        url: "https://alpha",
        dateAccessed: "2026-12-01",
        topic: "topic",
        synthesis: "alpha synthesis text",
      },
    ],
  };
  const result = await runPhase(
    { phase: "run", pass: MAX_PASSES - 1, workerId: WORKER_ID },
    undefined,
    { status: "unanswered", reason: "turn_limit" },
    INPUT,
    findings,
  );
  const commit = result.commits[0] as {
    status: string;
    outcome: { status: string; result: string };
  };
  assert.equal(commit.status, "terminal");
  assert.equal(commit.outcome.status, "completed");
  assert.ok(commit.outcome.result.includes("PARTIAL"));
  assert.ok(commit.outcome.result.includes("Alpha Site"));
  assert.ok(result.reportDoc.synthesis.includes("alpha synthesis text"));
  assert.equal(result.reportDoc.topic, "topic");
  assert.notEqual(result.reportDoc.writtenAt, "");
});

test("a report written before a turn_limit settle completes the job", async () => {
  const result = await runPhase(
    { phase: "run", pass: MAX_PASSES - 1, workerId: WORKER_ID },
    REPORT,
    { status: "unanswered", reason: "turn_limit" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "completed", result: "SYNTH" },
  });
});

test("synthesizePartialReport marks partiality and renders every site", () => {
  const text = synthesizePartialReport(
    {
      sites: [
        {
          title: "One",
          url: "https://one",
          dateAccessed: "d",
          topic: "t",
          synthesis: "one synthesis",
        },
        {
          title: "Two",
          url: "https://two",
          dateAccessed: "d",
          topic: "t",
          synthesis: "two synthesis",
        },
      ],
    },
    3,
  );
  assert.ok(text.includes("PARTIAL"));
  assert.ok(text.includes("3-pass"));
  assert.ok(text.includes("One"));
  assert.ok(text.includes("https://two"));
  assert.ok(text.includes("two synthesis"));
  const empty = synthesizePartialReport({ sites: [] }, 2);
  assert.ok(empty.includes("PARTIAL"));
  assert.ok(empty.includes("No findings"));
});

test("passes log timing and token metrics", async () => {
  const result = await runPhase({ phase: "run", pass: 0 }, REPORT, { status: "done" });
  const line = result.logs.find((entry) => entry.includes("phase=pass:1"));
  assert.ok(line !== undefined);
  assert.ok(line.includes("job=job"));
  assert.ok(/elapsed_ms=\d+/.test(line));
  assert.ok(line.includes("tokens_in=10"));
  assert.ok(line.includes("tokens_out=5"));
  assert.ok(line.includes("report_chars=5"));
});

test("abort handler settles the job as aborted", async () => {
  const commits: unknown[] = [];
  const fakeRuntime = {
    commit: async (change: (tx: FakeTx, current: unknown) => unknown) => {
      commits.push(await change(emptyJobsTx(), undefined));
    },
  };
  await ResearchJob.definition.abort(
    castTask({ phase: "run", pass: 0, workerId: WORKER_ID }) as never,
    fakeRuntime as never as TaskRuntime<
      ResearchJobInput,
      ResearchJobState,
      ResearchJobResult,
      object
    >,
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(commits[0], { status: "terminal", outcome: { status: "aborted" } });
});

// ---------------------------------------------------------------------------
// createWorker unit branches (fake runtime)

interface CreateWorkerTx {
  scanConversations(
    query: { ownerTaskId: TaskId<ResearchJobResult> },
    limit: number,
  ): Promise<{
    items: { id: number }[];
  }>;
  createConversation(options: { ownership: unknown }): Promise<{ id: number }>;
  doc(token: unknown, ...rest: unknown[]): Promise<{ jobs: Record<string, { workerId?: number }> }>;
}

interface CreateWorkerRuntime {
  commit: (
    change: (tx: CreateWorkerTx, current: unknown) => unknown,
    context: Context,
  ) => Promise<void>;
}

const castCreateRuntime = (
  runtime: CreateWorkerRuntime,
): TaskRuntime<ResearchJobInput, ResearchJobState, ResearchJobResult, object> =>
  runtime as unknown as TaskRuntime<ResearchJobInput, ResearchJobState, ResearchJobResult, object>;

test("createWorker reattaches an existing owned conversation", async () => {
  const calls: string[] = [];
  const runtime: CreateWorkerRuntime = {
    commit: async (change) => {
      calls.push("commit");
      await change(
        {
          scanConversations: async () => ({ items: [{ id: 42 }] }),
          createConversation: async () => ({ id: 99 }),
          doc: async () => ({ jobs: {} }),
        } as CreateWorkerTx,
        undefined,
      );
    },
  };
  const id = await createWorker(castCreateRuntime(runtime), TASK_ID, INPUT, BACKGROUND_CONTEXT);
  assert.equal(id, 42);
  assert.deepEqual(calls, ["commit"]);
});

test("createWorker creates and records a new conversation when none exists", async () => {
  const jobsState: Record<string, { workerId?: number }> = { job: {} };
  const runtime: CreateWorkerRuntime = {
    commit: async (change) => {
      await change(
        {
          scanConversations: async () => ({ items: [] }),
          createConversation: async () => ({ id: 99 }),
          doc: async () => ({ jobs: jobsState }),
        } as CreateWorkerTx,
        undefined,
      );
    },
  };
  const id = await createWorker(castCreateRuntime(runtime), TASK_ID, INPUT, BACKGROUND_CONTEXT);
  assert.equal(id, 99);
  assert.equal(jobsState["job"]?.workerId, 99);
});

test("createWorker throws when the commit never ran", async () => {
  const runtime: CreateWorkerRuntime = {
    commit: async () => {
      // never invokes the change callback: workerId stays unassigned
    },
  };
  await assert.rejects(
    () => createWorker(castCreateRuntime(runtime), TASK_ID, INPUT, BACKGROUND_CONTEXT),
    /worker creation did not commit/,
  );
});

// ---------------------------------------------------------------------------
// The worker-slot lease: one job on the model at a time.

test("a completed pass frees the worker slot for the queued job", async () => {
  const state = leasedQueueState("job");
  await runPhase({ phase: "run", pass: 0, workerId: WORKER_ID }, REPORT, { status: "done" }, INPUT, NO_FINDINGS, state);
  assert.equal(state.lease, null);
  assert.deepEqual(state.queue, ["next"]);
});

test("a failed pass frees the worker slot", async () => {
  const state = leasedQueueState("job");
  await runPhase(
    { phase: "run", pass: 0, workerId: WORKER_ID },
    undefined,
    { status: "unanswered", reason: "model_error" },
    INPUT,
    NO_FINDINGS,
    state,
  );
  assert.equal(state.lease, null);
});

test("the last pass without a report frees the worker slot", async () => {
  const state = leasedQueueState("job");
  await runPhase(
    { phase: "run", pass: MAX_PASSES - 1, workerId: WORKER_ID },
    undefined,
    { status: "done" },
    INPUT,
    NO_FINDINGS,
    state,
  );
  assert.equal(state.lease, null);
});

test("a partial report frees the worker slot", async () => {
  const state = leasedQueueState("job");
  await runPhase(
    { phase: "run", pass: MAX_PASSES - 1, workerId: WORKER_ID },
    undefined,
    { status: "unanswered", reason: "turn_limit" },
    INPUT,
    { sites: [] },
    state,
  );
  assert.equal(state.lease, null);
});

test("a pass that continues keeps the slot leased", async () => {
  // A next pass is still this job's work: the slot stays taken so no second
  // job can start on the model beside it.
  const state = leasedQueueState("job");
  await runPhase(
    { phase: "run", pass: 0, workerId: WORKER_ID },
    undefined,
    { status: "done" },
    INPUT,
    NO_FINDINGS,
    state,
  );
  assert.equal(state.lease?.jobId, "job");
});

test("abort frees the worker slot", async () => {
  const state = leasedQueueState("job");
  const runtime: CreateWorkerRuntime = {
    commit: async (change) => {
      await change(
        {
          scanConversations: async () => ({ items: [] }),
          createConversation: async () => ({ id: WORKER_ID }),
          doc: async () => state,
        } as unknown as CreateWorkerTx,
        undefined,
      );
    },
  };
  await ResearchJob.definition.abort(
    castTask({ phase: "run", pass: 0, workerId: WORKER_ID }) as never,
    castCreateRuntime(runtime) as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(state.lease, null);
});

test("JobsDoc migrates a version 1 state onto the queue and slot", () => {
  const migrate = JobsDoc.definition.migrate;
  assert.ok(migrate !== undefined);
  const state = migrate({ jobs: { a: { topic: "t", createdAt: 0, mode: "light" } } }, 1) as JobsState;
  assert.deepEqual(state.queue, []);
  assert.equal(state.lease, null);
  assert.equal(state.jobs["a"]?.topic, "t");
});

test("JobsDoc initial state has an empty queue and a free slot", () => {
  assert.deepEqual(JobsDoc.definition.initial(), { jobs: {}, queue: [], lease: null });
});
