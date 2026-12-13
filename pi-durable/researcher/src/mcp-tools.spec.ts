import type { Harness } from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  describePhase,
  describeTerminalOutcome,
  formatReport,
  MAX_REPORT_CHARS,
  registerResearchTools,
  reportPath,
  slugify,
  summarizeReport,
  type McpToolsDeps,
  type ReportFiles,
} from "./mcp-tools.ts";
import { JobsDoc, ReportDoc, ResearchJob, type JobEntry, type JobsState } from "./research.ts";
import { QUEUE_CAP } from "./queue.ts";

// ---------------------------------------------------------------------------
// Pure helpers

test("slugify normalizes topics into file-safe slugs", () => {
  assert.equal(slugify("Hue Bulbs on HA + Proxmox!"), "hue-bulbs-on-ha-proxmox");
  assert.equal(slugify("!!! "), "research");
  assert.equal(slugify("simple"), "simple");
});

test("slugify truncates long topics", () => {
  const long = "x".repeat(200);
  assert.equal(slugify(long).length, 80);
});

test("reportPath joins the reports dir with the slug", () => {
  assert.equal(
    reportPath("/home/x", "My Topic"),
    join("/home/x", ".pi", "agent", "durable", "reports", "my-topic.md"),
  );
});

test("describePhase covers pass states and terminal state", () => {
  assert.equal(describePhase("terminal", "run", 3), "done");
  assert.equal(describePhase("running", "run", 2), "researching: pass 2");
  assert.equal(describePhase("running", "run", undefined), "researching: pass 0");
  assert.equal(describePhase("running", "weird", undefined), "weird");
  assert.equal(describePhase("running", undefined, undefined), "unknown");
});

test("describeTerminalOutcome names every settled state", () => {
  assert.equal(describeTerminalOutcome({ status: "failed", error: { message: "boom" } }), "failed: boom");
  assert.equal(describeTerminalOutcome({ status: "failed" }), "failed: unknown error");
  assert.equal(describeTerminalOutcome({ status: "aborted" }), "aborted");
  assert.equal(describeTerminalOutcome({ status: "completed" }), "completed");
  assert.equal(describeTerminalOutcome({ status: "completing" }), "settling");
  assert.equal(describeTerminalOutcome(undefined), "settling");
});

test("formatReport renders synthesis and unresolved sections", () => {
  const empty = formatReport(
    { topic: "t", synthesis: "S", unresolved: [], writtenAt: "x" },
    "/path/report.md",
  );
  assert.ok(empty.includes("Report: /path/report.md"));
  assert.ok(empty.includes("S"));
  assert.ok(empty.includes("(none)"));
  const withOpen = formatReport(
    {
      topic: "t",
      synthesis: "S",
      unresolved: [{ question: "q1", attempts: "tried a" }],
      writtenAt: "x",
    },
    "/path/report.md",
  );
  assert.ok(withOpen.includes("- q1"));
  assert.ok(withOpen.includes("tried: tried a"));
});

test("summarizeReport truncates long reports with a pointer", () => {
  const report = {
    topic: "t",
    synthesis: "x".repeat(MAX_REPORT_CHARS + 500),
    unresolved: [],
    writtenAt: "x",
  };
  const short = summarizeReport(report, "/p", 1000000);
  assert.ok(!short.includes("(truncated"));
  const bounded = summarizeReport(report, "/p", MAX_REPORT_CHARS);
  assert.ok(bounded.includes("(truncated; full report: /p)"));
  assert.equal(bounded.length <= MAX_REPORT_CHARS + 60, true);
});

// ---------------------------------------------------------------------------
// Tool registration (fake harness + captured handlers)

interface FakeTx {
  createTask(task: unknown, input: unknown, options: unknown): Promise<number>;
  doc(token: unknown, ...rest: unknown[]): Promise<JobsState>;
}

/** The queue state the fake harness serves, mutated by the tools. */
function queueState(overrides: Partial<JobsState> = {}): JobsState {
  return { jobs: {}, queue: [], lease: null, ...overrides };
}

interface FakeHarnessLog {
  roots: number;
  resumes: number;
  created: { jobId: string; mode: string }[];
}

interface FakeHarness {
  commit(change: (tx: FakeTx) => unknown, context: unknown): Promise<unknown>;
  snapshot(token: unknown, ...rest: unknown[]): Promise<unknown>;
  getTask(id: number, context: unknown): Promise<unknown>;
  root(context: unknown): Promise<unknown>;
  resume?(): void;
}

interface CapturedTool {
  name: string;
  cb: (
    args: Record<string, unknown>,
    extra: { signal: AbortSignal },
  ) => Promise<{ content: { type: string; text: string }[] }>;
}

function captureServer() {
  const tools: CapturedTool[] = [];
  const server = {
    registerTool(
      name: string,
      _config: unknown,
      cb: (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<unknown>,
    ): void {
      tools.push({ name, cb: cb as CapturedTool["cb"] });
    },
  };
  return { server, tools };
}

const liveSignal = (): { signal: AbortSignal } => ({
  signal: new AbortController().signal,
});

/**
 * Fake harness over one JobsDoc state. The tx doc is the same object, so a
 * claim writes through to what the next call reads.
 */
function buildHarness(state: JobsState, log?: FakeHarnessLog): FakeHarness {
  return {
    commit: async (change) => {
      await change({
        createTask: async (task, input) => {
          assert.equal(task, ResearchJob);
          const parsed = input as { jobId: string; mode: string };
          log?.created.push({ jobId: parsed.jobId, mode: parsed.mode });
          return 7;
        },
        doc: async () => state,
      } as FakeTx);
    },
    snapshot: async (token) => {
      if (token === JobsDoc) return state;
      if (token === ReportDoc) return undefined;
      return undefined;
    },
    getTask: async () => undefined,
    root: async () => {
      if (log !== undefined) log.roots += 1;
    },
    resume: () => {
      if (log !== undefined) log.resumes += 1;
    },
  };
}

const noopLog = (): FakeHarnessLog => ({ roots: 0, resumes: 0, created: [] });

function buildDeps(harness: FakeHarness, files?: ReportFiles): McpToolsDeps {
  return {
    harness: harness as unknown as Harness,
    homeDir: "/home/x",
    model: { provider: "test-provider", modelId: "test-model" },
    ...(files !== undefined ? { files } : {}),
    now: () => 1700000000000,
    uuid: () => "job-uuid",
    selfPid: 4242,
    isAlive: () => true,
  };
}

const filesCapture = (): { files: ReportFiles; writes: { path: string; content: string }[]; mkdirs: string[] } => {
  const writes: { path: string; content: string }[] = [];
  const mkdirs: string[] = [];
  return {
    files: {
      writeFile: async (path, content) => {
        writes.push({ path, content });
      },
      mkdir: async (path) => {
        mkdirs.push(String(path));
      },
    },
    writes,
    mkdirs,
  };
};

const tool = (tools: CapturedTool[], name: string): CapturedTool => {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `tool ${name}`);
  return found;
};

// ---------------------------------------------------------------------------
// research_submit: queue and return, never block

test("research_submit queues a free job, arms it, and returns its id", async () => {
  const state = queueState();
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state, log)));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "My Topic", mode: "deep" }, liveSignal());
  const text = result.content[0]?.text ?? "";

  assert.ok(text.includes("job-uuid"));
  assert.ok(text.includes("on the model now"));
  assert.equal(state.queue.length, 0);
  assert.equal(state.jobs["job-uuid"]?.topic, "My Topic");
  assert.equal(state.jobs["job-uuid"]?.mode, "deep");
  assert.equal(state.jobs["job-uuid"]?.createdAt, 1700000000000);
  assert.equal(state.lease?.jobId, "job-uuid");
  assert.equal(state.lease?.pid, 4242);
  assert.deepEqual(log.created, [{ jobId: "job-uuid", mode: "deep" }]);
  assert.equal(log.resumes, 1);
});

test("research_submit defaults to light mode and creates the root conversation", async () => {
  const state = queueState();
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state, log)));

  const submit = tool(tools, "research_submit");
  await submit.cb({ topic: "topic" }, liveSignal());
  assert.deepEqual(log.created, [{ jobId: "job-uuid", mode: "light" }]);
  assert.equal(log.roots, 1);
});

test("research_submit queues behind a live job and says how far it is", async () => {
  const state = queueState({
    jobs: {
      ahead: { topic: "Ahead Topic", createdAt: 0, mode: "light", taskId: 7, workerId: 9 },
    },
    lease: { jobId: "ahead", pid: 4242, leasedAt: 0 },
  });
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state, log)));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "Second Topic" }, liveSignal());
  const text = result.content[0]?.text ?? "";

  assert.ok(text.includes("position 2"));
  assert.ok(text.includes("1 job(s) ahead"));
  assert.deepEqual(state.queue, ["job-uuid"]);
  assert.equal(state.lease?.jobId, "ahead");
  assert.equal(log.resumes, 0);
});

test("research_submit refuses when the queue is full", async () => {
  const jobs: Record<string, JobEntry> = {};
  for (let index = 0; index < QUEUE_CAP; index += 1) {
    jobs[`queued-${index}`] = { topic: `topic ${index}`, createdAt: 0, mode: "light" };
  }
  const state = queueState({
    jobs,
    queue: Object.keys(jobs),
    lease: { jobId: "running", pid: 4242, leasedAt: 0 },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "One Too Many" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("queue is full"));
  assert.equal(state.queue.length, QUEUE_CAP);
  assert.equal(state.jobs["job-uuid"], undefined);
});

test("research_submit refuses a topic already queued", async () => {
  const state = queueState({
    jobs: {
      ahead: { topic: "Qwen4 Speed", createdAt: 0, mode: "light" },
      held: { topic: "Other", createdAt: 0, mode: "light", taskId: 7 },
    },
    queue: ["ahead"],
    lease: { jobId: "held", pid: 4242, leasedAt: 0 },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "  qwen4   speed " }, liveSignal());
  assert.ok(result.content[0]?.text.includes('already queued as job ahead'));
  assert.equal(state.queue.length, 1);
});

test("research_submit queues a topic a running job is working on", async () => {
  // The cap and the dedupe cover the queue only: revisiting a topic that is on
  // the model now is a legitimate second question.
  const state = queueState({
    jobs: { running: { topic: "Same Topic", createdAt: 0, mode: "light", taskId: 7 } },
    lease: { jobId: "running", pid: 4242, leasedAt: 0 },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "Same Topic" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("accepted"));
  assert.deepEqual(state.queue, ["job-uuid"]);
});

test("research_submit still queues when the queue driver cannot claim", async () => {
  const state = queueState({
    jobs: { queued: { topic: "First", createdAt: 0, mode: "light" } },
    queue: ["queued"],
  });
  const harness = buildHarness(state);
  harness.commit = async (change) => {
    await change({
      createTask: async () => {
        throw new Error("claim conflict");
      },
      doc: async () => state,
    } as FakeTx);
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "Second" }, liveSignal());
  const text = result.content[0]?.text ?? "";
  assert.ok(text.includes("accepted"));
  assert.ok(text.includes("claim conflict"));
  assert.deepEqual(state.queue, ["queued", "job-uuid"]);
});

test("research_submit reports the queue position from an unreadable state", async () => {
  const state = queueState();
  const harness = buildHarness(state);
  harness.snapshot = async () => undefined;
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tool(tools, "research_submit");
  const result = await submit.cb({ topic: "topic" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("accepted"));
});

// ---------------------------------------------------------------------------
// research_status

test("research_status reports unknown jobs and live phases", async () => {
  const state = queueState({
    jobs: { known: { topic: "topic", createdAt: 0, mode: "light", taskId: 7, workerId: 9 } },
  });
  const harness = buildHarness(state);
  harness.getTask = async () => ({
    state: { status: "running", checkpoint: { phase: "run", pass: 2 } },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tool(tools, "research_status");
  const missing = await status.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("No research job"));

  const live = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(live.content[0]?.text.includes("researching: pass 2"));
});

test("research_status reports a queued job and who is ahead of it", async () => {
  const state = queueState({
    jobs: {
      running: { topic: "First", createdAt: 0, mode: "light", taskId: 7 },
      waiting: { topic: "Second", createdAt: 0, mode: "light" },
      later: { topic: "Third", createdAt: 0, mode: "light" },
    },
    queue: ["waiting", "later"],
    lease: { jobId: "running", pid: 4242, leasedAt: 0 },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const status = tool(tools, "research_status");
  const queued = await status.cb({ jobId: "waiting" }, liveSignal());
  assert.ok(queued.content[0]?.text.includes("queued at position 1"));
  assert.ok(queued.content[0]?.text.includes("1 job(s) ahead"));

  const second = await status.cb({ jobId: "later" }, liveSignal());
  assert.ok(second.content[0]?.text.includes("queued at position 2"));
});

test("research_status ticks the queue: a free slot starts the head", async () => {
  const state = queueState({
    jobs: { head: { topic: "Head Topic", createdAt: 0, mode: "light" } },
    queue: ["head"],
  });
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state, log)));

  const status = tool(tools, "research_status");
  const result = await status.cb({ jobId: "head" }, liveSignal());

  assert.equal(state.queue.length, 0);
  assert.equal(state.lease?.jobId, "head");
  assert.equal(log.resumes, 1);
  assert.ok(result.content[0]?.text.includes("researching: pass 0"));
});

test("research_status works without a worker", async () => {
  const state = queueState({
    jobs: { known: { topic: "topic", createdAt: 0, mode: "light", taskId: 7 } },
  });
  const harness = buildHarness(state);
  harness.getTask = async () => ({
    state: { status: "terminal", outcome: { status: "completed", result: "r" } },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tool(tools, "research_status");
  const result = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("done"));
});

test("research_status survives terminal, failed, and missing task states", async () => {
  // Regression: a terminal task state has outcome, no checkpoint, and
  // research_status crashed on state.checkpoint.phase. A failed terminal job
  // must surface its error instead.
  let state: unknown = { status: "terminal", outcome: { status: "completed", result: "r" } };
  const queue = queueState({
    jobs: { known: { topic: "topic", createdAt: 0, mode: "light", taskId: 7 } },
  });
  const harness = buildHarness(queue);
  harness.getTask = async () => (state === undefined ? undefined : { state });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tool(tools, "research_status");

  const terminal = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(terminal.content[0]?.text.includes("done"));

  state = { status: "terminal", outcome: { status: "failed", error: { message: "boom" } } };
  const failed = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(failed.content[0]?.text.includes("failed: boom"));

  state = undefined;
  const missing = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("running"));
});

// ---------------------------------------------------------------------------
// research_report

test("research_report covers missing jobs, missing workers, and missing reports", async () => {
  const state = queueState();
  let report: unknown = undefined;
  const harness = buildHarness(state);
  harness.snapshot = async (token) => {
    if (token === JobsDoc) return state;
    if (token === ReportDoc) return report;
    return undefined;
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const reportTool = tool(tools, "research_report");

  const missingJob = await reportTool.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missingJob.content[0]?.text.includes("No research job"));

  state.jobs["known"] = { topic: "topic", createdAt: 0, mode: "light", taskId: 7 };
  const noWorker = await reportTool.cb({ jobId: "known" }, liveSignal());
  assert.ok(noWorker.content[0]?.text.includes("has not started its worker"));

  state.jobs["known"] = { topic: "topic", createdAt: 0, mode: "light", taskId: 7, workerId: 9 };
  const notReady = await reportTool.cb({ jobId: "known" }, liveSignal());
  assert.ok(notReady.content[0]?.text.includes("no report yet"));
});

test("research_report writes the full report file and returns the bounded summary", async () => {
  const capture = filesCapture();
  const state = queueState({
    jobs: { known: { topic: "My Topic", createdAt: 0, mode: "light", taskId: 7, workerId: 9 } },
  });
  const harness = buildHarness(state);
  const report = {
    topic: "My Topic",
    synthesis: "SYNTH",
    unresolved: [{ question: "q1", attempts: "tried a" }],
    writtenAt: "2026-12-01T00:00:00.000Z",
  };
  harness.snapshot = async (token) => {
    if (token === JobsDoc) return state;
    if (token === ReportDoc) return report;
    return undefined;
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness, capture.files));

  const reportTool = tool(tools, "research_report");
  const result = await reportTool.cb({ jobId: "known" }, liveSignal());

  const expectedPath = reportPath("/home/x", "My Topic");
  assert.equal(capture.writes.length, 1);
  assert.equal(capture.writes[0]?.path, expectedPath);
  assert.ok(capture.writes[0]?.content.includes("SYNTH"));
  assert.equal(capture.mkdirs.length, 1);
  assert.equal(capture.mkdirs[0], join(expectedPath, ".."));
  assert.ok(result.content[0]?.text.includes("SYNTH"));
  assert.ok(result.content[0]?.text.includes("- q1"));
});

// ---------------------------------------------------------------------------
// research_resume

test("research_resume is a restart path for a paused job and reports missing jobs", async () => {
  const state = queueState({
    jobs: { known: { topic: "t", createdAt: 0, mode: "light", taskId: 7 } },
  });
  const harness = buildHarness(state);
  harness.getTask = async () => ({ state: { status: "sleeping", checkpoint: { phase: "run", pass: 1 } } });
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(
    server as unknown as McpServer,
    buildDeps({ ...harness, resume: () => { log.resumes += 1; } } as FakeHarness),
  );

  const resume = tool(tools, "research_resume");

  const missing = await resume.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("No research job"));
  assert.deepEqual(log.resumes, 0);

  const resumed = await resume.cb({ jobId: "known" }, liveSignal());
  assert.ok(resumed.content[0]?.text.includes("resumed"));
  assert.deepEqual(log.resumes, 1);
});

test("research_resume on a terminal job reports the outcome and does not wake", async () => {
  const state = queueState({
    jobs: { known: { topic: "t", createdAt: 0, mode: "light", taskId: 7 } },
  });
  const harness = buildHarness(state);
  harness.getTask = async () => ({
    state: { status: "terminal", outcome: { status: "failed", error: { message: "boom" } } },
  });
  const log = noopLog();
  const { server, tools } = captureServer();
  registerResearchTools(
    server as unknown as McpServer,
    buildDeps({
      ...harness,
      resume: () => {
        log.resumes += 1;
      },
    } as FakeHarness),
  );

  const resume = tool(tools, "research_resume");
  const result = await resume.cb({ jobId: "known" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("boom"));
  assert.ok(result.content[0]?.text.includes("terminal"));
  assert.deepEqual(log.resumes, 0);
});

test("research_resume on a queued job says the queue owns it", async () => {
  const state = queueState({
    jobs: { waiting: { topic: "t", createdAt: 0, mode: "light" } },
    queue: ["waiting"],
    lease: { jobId: "running", pid: 4242, leasedAt: 0 },
  });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const resume = tool(tools, "research_resume");
  const result = await resume.cb({ jobId: "waiting" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("queued at position 1"));
});

test("research_resume on a queued job with no slot says queued", async () => {
  const state = queueState({ jobs: { waiting: { topic: "t", createdAt: 0, mode: "light" } } });
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(buildHarness(state)));

  const resume = tool(tools, "research_resume");
  const result = await resume.cb({ jobId: "waiting" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("is queued"));
});

test("registerResearchTools registers all four tools", () => {
  const { server, tools } = captureServer();
  registerResearchTools(
    server as unknown as McpServer,
    buildDeps(buildHarness(queueState(), noopLog())),
  );
  const names = tools.map((name) => name.name).toSorted();
  assert.deepEqual(names, [
    "research_report",
    "research_resume",
    "research_status",
    "research_submit",
  ]);
});
