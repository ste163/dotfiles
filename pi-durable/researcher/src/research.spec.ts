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
  DEFAULT_WORKER_MODEL,
  finalPrompt,
  formatSearchResults,
  MAX_PLAN_SITES,
  MAX_WORKER_TURNS,
  PlanDoc,
  ReportDoc,
  ResearchJob,
  researchExtension,
  reviewPrompt,
  setResearchLogger,
  sitePrompt,
  surveyPrompt,
  workerAgent,
  WORKER_INSTRUCTIONS,
  createWorker,
  type ResearchJobInput,
  type ResearchJobResult,
  type ResearchJobState,
  type SiteRequest,
} from "./research.ts";
import type { WebApi } from "./web.ts";

const fakeWeb: WebApi = {
  search: async () => [],
  fetchPage: async () => ({ title: "", content: "" }),
};

// ---------------------------------------------------------------------------
// Pure units

test("prompts carry the topic and phase rules", () => {
  assert.ok(surveyPrompt("topic").includes("topic"));
  assert.ok(surveyPrompt("topic").includes("record_plan"));
  assert.ok(surveyPrompt("topic").includes("at most 6 sites"));
  assert.ok(surveyPrompt("topic").includes("dedupe"));
  assert.ok(surveyPrompt("topic").includes("snippet alone"));
  assert.ok(sitePrompt({ site: "S", url: "https://x", question: "q?" }).includes("https://x"));
  assert.ok(sitePrompt({ site: "S", question: "q?" }).includes("one narrow search"));
  assert.ok(reviewPrompt("topic").includes("open questions"));
  assert.ok(reviewPrompt("topic").includes("at most 3 NEW entries"));
  assert.ok(finalPrompt("topic").includes("record_report"));
});

test("workerAgent uses the default steambox model and honors overrides", () => {
  const agent = workerAgent();
  assert.deepEqual(agent.model, DEFAULT_WORKER_MODEL);
  assert.equal(agent.instructions, WORKER_INSTRUCTIONS);
  assert.equal(agent.maxTurns, MAX_WORKER_TURNS);
  const custom = workerAgent({ provider: "faux", modelId: "faux-1" });
  assert.deepEqual(custom.model, { provider: "faux", modelId: "faux-1" });
});

test("WORKER_INSTRUCTIONS names the hard research rules", () => {
  assert.ok(WORKER_INSTRUCTIONS.includes("record_findings"));
  assert.ok(WORKER_INSTRUCTIONS.includes("Never load a page during planning"));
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

test("researchExtension installs the five worker tools and the job task", () => {
  const extension = researchExtension(fakeWeb);
  const names = extension.tools?.map((tool) => tool.name).toSorted();
  assert.deepEqual(names, [
    "fetch_page",
    "record_findings",
    "record_plan",
    "record_report",
    "search_web",
  ]);
  assert.deepEqual(extension.tasks, [ResearchJob]);
});

test("record_plan clamps the queue to MAX_PLAN_SITES", async () => {
  const plan = { queue: [] as unknown[], openQuestions: [] as string[] };
  const api = {
    conversationId: 1,
    commit: async (change: (tx: never) => unknown) => {
      await change({ doc: async () => plan } as never);
    },
  };
  const extension = researchExtension(fakeWeb);
  const tool = extension.tools?.find((candidate) => candidate.name === "record_plan");
  assert.ok(tool !== undefined);
  const queue = Array.from({ length: 8 }, (_, index) => ({
    site: `S${index}`,
    question: "q",
  }));
  const execute = tool.execute as (args: unknown, api: never, context: Context) => Promise<unknown>;
  await execute({ queue, openQuestions: ["o"] }, api as never, BACKGROUND_CONTEXT);
  assert.equal(plan.queue.length, MAX_PLAN_SITES);
  assert.deepEqual(plan.openQuestions, ["o"]);
});

// ---------------------------------------------------------------------------
// Phase handlers: called directly with fake runtime and fake worker.
// No harness, no model, no generations — pure unit tests.

const TASK_ID = 1 as unknown as TaskId<ResearchJobResult>;
const WORKER_ID = 9 as unknown as ConversationId;
const INPUT: ResearchJobInput = { jobId: "job", topic: "topic", model: DEFAULT_WORKER_MODEL };
const SITE: SiteRequest = { site: "Example", url: "https://example.com", question: "q?" };

type Settled = { status: "done" | "unanswered" };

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

interface FakeRuntime {
  commits: unknown[];
  plan: unknown;
  report: unknown;
  settled: Settled;
  worker: FakeWorker;
  conversations: number[];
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

/** Binds the phase handlers to a fake runtime: commit, conversation, snapshot. */
const emptyJobsTx = (): FakeTx => ({
  scanConversations: async () => ({ items: [] }),
  createConversation: async () => ({ id: WORKER_ID }),
  doc: async () => ({ jobs: {} }),
});

/** Runs a phase with fakes wired the way the phase expects. */
async function runPhase(
  phase: "survey" | "sites" | "review" | "final",
  checkpoint: ResearchJobState,
  plan: unknown,
  report: unknown,
  settled: Settled,
): Promise<{ commits: unknown[]; worker: FakeWorker; logs: string[] }> {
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
    const runtime = {
      commits,
      plan,
      report,
      settled,
      worker,
      conversations: [] as number[],
    } as FakeRuntime;

    const fakeRuntime = {
      conversation: async (id: number) => {
        runtime.conversations.push(id);
        return worker as unknown as Conversation;
      },
      snapshot: async (token: unknown, ..._rest: unknown[]) => {
        if (token === PlanDoc) return runtime.plan;
        if (token === ReportDoc) return runtime.report;
        if (token === UsageDoc)
          return { models: { "steambox/swift-1.5-iq3_xxs": { input: 10, output: 5 } }, tools: {} };
        return undefined;
      },
      commit: async (change: (tx: FakeTx, current: unknown) => unknown) => {
        commits.push(await change(emptyJobsTx(), undefined));
      },
    };

    const phases = ResearchJob.definition.phases;
    const task = castTask(checkpoint);
    await phases[phase](
      task as never,
      fakeRuntime as never as TaskRuntime<
        ResearchJobInput,
        ResearchJobState,
        ResearchJobResult,
        object
      >,
      BACKGROUND_CONTEXT,
    );
    return { commits, worker, logs };
  } finally {
    setResearchLogger(undefined);
  }
}

const PLAN = { queue: [SITE], openQuestions: ["open q"] };

test("phases log timing and token metrics", async () => {
  const result = await runPhase("survey", { phase: "survey" }, PLAN, undefined, { status: "done" });
  const line = result.logs.find((entry) => entry.includes("phase=survey"));
  assert.ok(line !== undefined);
  assert.ok(line.includes("job=job"));
  assert.ok(/elapsed_ms=\d+/.test(line));
  assert.ok(line.includes("tokens_in=10"));
  assert.ok(line.includes("tokens_out=5"));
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

    assert.ok(logs.some((line) => /tool=search_web ms=\d+ results=\d+/.test(line)));
    assert.ok(logs.some((line) => /tool=fetch_page ms=\d+ chars=\d+/.test(line)));
  } finally {
    setResearchLogger(undefined);
  }
});

test("survey phase creates the worker, submits the survey prompt, and advances to sites", async () => {
  const result = await runPhase("survey", { phase: "survey" }, PLAN, undefined, { status: "done" });

  assert.equal(result.worker.submitted.length, 1);
  assert.ok(result.worker.submitted[0]?.content.includes("topic"));
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:survey");

  // First commit: createWorker checkpoint. Second: sites advance.
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "survey", workerId: WORKER_ID },
  });
  assert.deepEqual(result.commits[1], {
    status: "running",
    checkpoint: { phase: "sites", done: 0, workerId: WORKER_ID },
  });
});

test("survey phase fails the job when the worker run does not settle done", async () => {
  const result = await runPhase("survey", { phase: "survey" }, PLAN, undefined, {
    status: "unanswered",
  });
  assert.deepEqual(result.commits[1], {
    status: "terminal",
    outcome: { status: "failed", error: { message: "survey failed: unanswered" } },
  });
});

test("sites phase researches the next queued site and advances the counter", async () => {
  const result = await runPhase(
    "sites",
    { phase: "sites", done: 0, workerId: WORKER_ID },
    PLAN,
    undefined,
    { status: "done" },
  );

  assert.equal(result.worker.submitted.length, 1);
  assert.ok(result.worker.submitted[0]?.content.includes("https://example.com"));
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:site:0");
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "sites", done: 1, workerId: WORKER_ID },
  });
});

test("sites phase moves to review when the queue is exhausted", async () => {
  const result = await runPhase(
    "sites",
    { phase: "sites", done: 1, workerId: WORKER_ID },
    PLAN,
    undefined,
    { status: "done" },
  );
  assert.equal(result.worker.submitted.length, 0);
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "review", seen: 1, workerId: WORKER_ID },
  });
});

test("sites phase moves to review with zero seen when the plan is missing", async () => {
  const result = await runPhase(
    "sites",
    { phase: "sites", done: 0, workerId: WORKER_ID },
    undefined,
    undefined,
    { status: "done" },
  );
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "review", seen: 0, workerId: WORKER_ID },
  });
});

test("sites phase fails the job when the site run does not settle done", async () => {
  const result = await runPhase(
    "sites",
    { phase: "sites", done: 0, workerId: WORKER_ID },
    PLAN,
    undefined,
    { status: "unanswered" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "failed", error: { message: "site 0 failed: unanswered" } },
  });
});

test("review phase loops back to sites when a deeper pass added entries", async () => {
  const grownPlan = { queue: [SITE, SITE], openQuestions: [] };
  const result = await runPhase(
    "review",
    { phase: "review", seen: 1, workerId: WORKER_ID },
    grownPlan,
    undefined,
    { status: "done" },
  );
  assert.equal(result.worker.submitted.length, 1);
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:review");
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "sites", done: 1, workerId: WORKER_ID },
  });
});

test("review phase advances to final when no new entries were added", async () => {
  const result = await runPhase(
    "review",
    { phase: "review", seen: 1, workerId: WORKER_ID },
    PLAN,
    undefined,
    { status: "done" },
  );
  assert.deepEqual(result.commits[0], {
    status: "running",
    checkpoint: { phase: "final", workerId: WORKER_ID },
  });
});

test("review phase fails the job when the review run does not settle done", async () => {
  const result = await runPhase(
    "review",
    { phase: "review", seen: 0, workerId: WORKER_ID },
    PLAN,
    undefined,
    { status: "unanswered" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "failed", error: { message: "review failed: unanswered" } },
  });
});

test("final phase completes with the recorded synthesis", async () => {
  const report = { topic: "topic", synthesis: "SYNTH", unresolved: [], writtenAt: "x" };
  const result = await runPhase(
    "final",
    { phase: "final", workerId: WORKER_ID },
    undefined,
    report,
    { status: "done" },
  );
  assert.equal(result.worker.submitted.length, 1);
  assert.equal(result.worker.submitted[0]?.requestId, "job:job:final");
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "completed", result: "SYNTH" },
  });
});

test("final phase completes with an empty result when no report was written", async () => {
  const result = await runPhase(
    "final",
    { phase: "final", workerId: WORKER_ID },
    undefined,
    undefined,
    { status: "done" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "completed", result: "" },
  });
});

test("final phase fails the job when the final run does not settle done", async () => {
  const result = await runPhase(
    "final",
    { phase: "final", workerId: WORKER_ID },
    undefined,
    undefined,
    { status: "unanswered" },
  );
  assert.deepEqual(result.commits[0], {
    status: "terminal",
    outcome: { status: "failed", error: { message: "final failed: unanswered" } },
  });
});

test("abort handler settles the job as aborted", async () => {
  const commits: unknown[] = [];
  const fakeRuntime = {
    commit: async (change: (tx: FakeTx, current: unknown) => unknown) => {
      commits.push(await change(emptyJobsTx(), undefined));
    },
  };
  await ResearchJob.definition.abort(
    castTask({ phase: "final", workerId: WORKER_ID }) as never,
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
