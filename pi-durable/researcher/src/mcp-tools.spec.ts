import type { Harness } from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  describePhase,
  formatReport,
  MAX_REPORT_CHARS,
  registerResearchTools,
  reportPath,
  slugify,
  summarizeReport,
  type McpToolsDeps,
  type ReportFiles,
} from "./mcp-tools.ts";
import { JobsDoc, PlanDoc, ReportDoc, ResearchJob, type JobEntry } from "./research.ts";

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

test("describePhase covers every phase and terminal state", () => {
  assert.equal(describePhase("terminal", "final", 3), "done");
  assert.equal(
    describePhase("running", "survey", undefined),
    "survey: building the site queue from search snippets",
  );
  assert.equal(describePhase("running", "sites", 3), "researching: 3 sites done");
  assert.equal(describePhase("running", "sites", undefined), "researching: 0 sites done");
  assert.equal(describePhase("running", "review", undefined), "review: chasing open questions");
  assert.equal(describePhase("running", "final", undefined), "final: writing the report");
  assert.equal(describePhase("running", "weird", undefined), "weird");
  assert.equal(describePhase("running", undefined, undefined), "unknown");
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
  doc(token: unknown, ...rest: unknown[]): Promise<{ jobs: Record<string, JobEntry> }>;
}

interface FakeHarness {
  commit(change: (tx: FakeTx) => unknown, context: unknown): Promise<unknown>;
  snapshot(token: unknown, ...rest: unknown[]): Promise<unknown>;
  getTask(id: number, context: unknown): Promise<unknown>;
  root(context: unknown): Promise<unknown>;
  resume?(): void;
  conversation?(
    id: number,
    context: unknown,
  ): Promise<{ abort(context: unknown, options?: unknown): Promise<unknown> } | undefined>;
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

function buildDeps(harness: FakeHarness, files?: ReportFiles): McpToolsDeps {
  return {
    harness: harness as unknown as Harness,
    homeDir: "/home/x",
    ...(files !== undefined ? { files } : {}),
    now: () => 1700000000000,
    uuid: () => "job-uuid",
    sleep: async () => undefined,
    pollMs: 1,
  };
}

test("research_submit blocks until the job completes and returns the report", async () => {
  const jobsState: Record<string, JobEntry> = {};
  const writes: { path: string; content: string }[] = [];
  const mkdirs: string[] = [];
  const sleeps: number[] = [];
  const report = {
    topic: "My Topic",
    synthesis: "SYNTH",
    unresolved: [],
    writtenAt: "2026-12-01T00:00:00.000Z",
  };
  const harness: FakeHarness = {
    commit: async (change) => {
      await change({
        createTask: async (task, input) => {
          assert.equal(task, ResearchJob);
          const parsed = input as { jobId: string; topic: string };
          assert.equal(parsed.jobId, "job-uuid");
          assert.equal(parsed.topic, "topic");
          return 7;
        },
        doc: async () => ({ jobs: jobsState }),
      } as FakeTx);
    },
    snapshot: async (token) => {
      if (token === JobsDoc)
        return {
          jobs: { "job-uuid": { taskId: 7, topic: "My Topic", createdAt: 0, workerId: 9 } },
        };
      if (token === ReportDoc) return report;
      return undefined;
    },
    getTask: async () => ({
      state: { status: "terminal", outcome: { status: "completed", result: "SYNTH" } },
    }),
    root: async () => undefined,
  };
  const files: ReportFiles = {
    writeFile: async (path, content) => {
      writes.push({ path, content });
    },
    mkdir: async (path) => {
      mkdirs.push(String(path));
    },
  };
  const { server, tools } = captureServer();
  const deps = buildDeps(harness, files);
  deps.sleep = async (ms) => {
    sleeps.push(ms);
  };
  registerResearchTools(server as unknown as McpServer, deps);

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  const result = await submit.cb({ topic: "topic" }, liveSignal());
  assert.equal(jobsState["job-uuid"]?.taskId, 7);
  assert.equal(jobsState["job-uuid"]?.createdAt, 1700000000000);
  assert.deepEqual(sleeps, [1]);
  const expectedPath = reportPath("/home/x", "My Topic");
  assert.equal(writes[0]?.path, expectedPath);
  assert.ok(writes[0]?.content.includes("SYNTH"));
  assert.equal(mkdirs[0], join(expectedPath, ".."));
  assert.ok(result.content[0]?.text.includes("SYNTH"));
});

test("research_submit waits through pending states before returning", async () => {
  const polled: unknown[] = [];
  const sleeps: number[] = [];
  const harness: FakeHarness = {
    commit: async (change) => {
      await change({
        createTask: async () => 7,
        doc: async () => ({ jobs: {} }),
      } as FakeTx);
    },
    snapshot: async (token) => {
      if (token === JobsDoc)
        return { jobs: { "job-uuid": { taskId: 7, topic: "t", createdAt: 0, workerId: 9 } } };
      if (token === ReportDoc)
        return { topic: "t", synthesis: "S", unresolved: [], writtenAt: "x" };
      return undefined;
    },
    getTask: async () => {
      polled.push(1);
      const state =
        polled.length < 3
          ? { status: "running", checkpoint: { phase: "sites", done: 0 } }
          : { status: "terminal", outcome: { status: "completed", result: "S" } };
      return { state };
    },
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  const files: ReportFiles = {
    writeFile: async () => undefined,
    mkdir: async () => undefined,
  };
  const deps = buildDeps(harness, files);
  deps.sleep = async (ms) => {
    sleeps.push(ms);
  };
  registerResearchTools(server as unknown as McpServer, deps);

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  const result = await submit.cb({ topic: "topic" }, liveSignal());
  assert.equal(polled.length, 3);
  assert.deepEqual(sleeps, [1, 1, 1]);
  assert.ok(result.content[0]?.text.includes("S"));
});

test("research_submit surfaces a failed job instead of hanging", async () => {
  const harness: FakeHarness = {
    commit: async (change) => {
      await change({
        createTask: async () => 7,
        doc: async () => ({ jobs: {} }),
      } as FakeTx);
    },
    snapshot: async () => undefined,
    getTask: async () => ({
      state: {
        status: "terminal",
        outcome: { status: "failed", error: { message: "survey failed: boom" } },
      },
    }),
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  const result = await submit.cb({ topic: "topic" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("failed: survey failed: boom"));
});

test("research_status reports unknown jobs and live phases", async () => {
  const entry: JobEntry = { taskId: 7, topic: "topic", createdAt: 0, workerId: 9 };
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc) return { jobs: { known: entry } };
      if (token === PlanDoc) return { queue: [{ site: "S", question: "q" }], openQuestions: ["o"] };
      return undefined;
    },
    getTask: async () => ({
      state: { status: "running", checkpoint: { phase: "sites", done: 2 } },
    }),
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tools.find((tool) => tool.name === "research_status");
  assert.ok(status !== undefined);
  const missing = await status.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("No research job"));

  const live = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(live.content[0]?.text.includes("researching: 2 sites done"));
  assert.ok(live.content[0]?.text.includes("Queue: 1 sites, 1 open questions"));
});

test("research_status works without a worker or plan", async () => {
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc)
        return { jobs: { known: { taskId: 7, topic: "topic", createdAt: 0 } } };
      return undefined;
    },
    getTask: async () => ({ state: { status: "terminal", checkpoint: { phase: "final" } } }),
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tools.find((tool) => tool.name === "research_status");
  assert.ok(status !== undefined);
  const result = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(result.content[0]?.text.includes("done"));
});

test("research_status survives terminal, failed, and missing task states", async () => {
  // Regression: a terminal task state has outcome, no checkpoint, and
  // research_status crashed on state.checkpoint.phase. A failed terminal job
  // must surface its error instead.
  let state: unknown = { status: "terminal", outcome: { status: "completed", result: "r" } };
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc)
        return { jobs: { known: { taskId: 7, topic: "topic", createdAt: 0 } } };
      return undefined;
    },
    getTask: async () => (state === undefined ? undefined : { state }),
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tools.find((tool) => tool.name === "research_status");
  assert.ok(status !== undefined);

  const terminal = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(terminal.content[0]?.text.includes("done"));

  state = { status: "terminal", outcome: { status: "failed", error: { message: "boom" } } };
  const failed = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(failed.content[0]?.text.includes("failed: boom"));

  state = undefined;
  const missing = await status.cb({ jobId: "known" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("unknown"));
});

test("research_report covers missing jobs, missing workers, and missing reports", async () => {
  let jobs: Record<string, JobEntry> = {};
  let report: unknown = undefined;
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc) return { jobs };
      if (token === ReportDoc) return report;
      return undefined;
    },
    getTask: async () => undefined,
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const reportTool = tools.find((tool) => tool.name === "research_report");
  assert.ok(reportTool !== undefined);

  const missingJob = await reportTool.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missingJob.content[0]?.text.includes("No research job"));

  jobs = { known: { taskId: 7, topic: "topic", createdAt: 0 } };
  const noWorker = await reportTool.cb({ jobId: "known" }, liveSignal());
  assert.ok(noWorker.content[0]?.text.includes("has not started its worker"));

  // worker exists but no report yet
  jobs = { known: { taskId: 7, topic: "topic", createdAt: 0, workerId: 9 } };
  const notReady = await reportTool.cb({ jobId: "known" }, liveSignal());
  assert.ok(notReady.content[0]?.text.includes("no report yet"));
});

test("research_report writes the full report file and returns the bounded summary", async () => {
  const writes: { path: string; content: string }[] = [];
  const mkdirs: string[] = [];
  const files: ReportFiles = {
    writeFile: async (path, content) => {
      writes.push({ path, content });
    },
    mkdir: async (path) => {
      mkdirs.push(String(path));
    },
  };
  const report = {
    topic: "My Topic",
    synthesis: "SYNTH",
    unresolved: [{ question: "q1", attempts: "tried a" }],
    writtenAt: "2026-12-01T00:00:00.000Z",
  };
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc) {
        return { jobs: { known: { taskId: 7, topic: "My Topic", createdAt: 0, workerId: 9 } } };
      }
      if (token === ReportDoc) return report;
      return undefined;
    },
    getTask: async () => undefined,
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness, files));

  const reportTool = tools.find((tool) => tool.name === "research_report");
  assert.ok(reportTool !== undefined);
  const result = await reportTool.cb({ jobId: "known" }, liveSignal());

  const expectedPath = reportPath("/home/x", "My Topic");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, expectedPath);
  assert.ok(writes[0]?.content.includes("SYNTH"));
  assert.equal(mkdirs.length, 1);
  assert.equal(mkdirs[0], join(expectedPath, ".."));
  assert.ok(result.content[0]?.text.includes("SYNTH"));
  assert.ok(result.content[0]?.text.includes("- q1"));
});

test("registerResearchTools registers all four tools", () => {
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async () => undefined,
    getTask: async () => undefined,
    root: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));
  const names = tools.map((tool) => tool.name).toSorted();
  assert.deepEqual(names, [
    "research_report",
    "research_resume",
    "research_status",
    "research_submit",
  ]);
});

test("research_resume is the only restart path and reports missing jobs", async () => {
  const resumes: number[] = [];
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async (token) => {
      if (token === JobsDoc) return { jobs: { known: { taskId: 7, topic: "t", createdAt: 0 } } };
      return undefined;
    },
    getTask: async () => undefined,
    root: async () => undefined,
    resume: () => {
      resumes.push(1);
    },
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const resume = tools.find((tool) => tool.name === "research_resume");
  assert.ok(resume !== undefined);

  const missing = await resume.cb({ jobId: "nope" }, liveSignal());
  assert.ok(missing.content[0]?.text.includes("No research job"));
  assert.deepEqual(resumes, []);

  const resumed = await resume.cb({ jobId: "known" }, liveSignal());
  assert.ok(resumed.content[0]?.text.includes("resumed"));
  assert.deepEqual(resumes, [1]);
});

test("research_submit aborts the worker when the request is cancelled", async () => {
  const aborts: number[] = [];
  const controller = new AbortController();
  controller.abort();
  const harness: FakeHarness = {
    commit: async (change) => {
      await change({
        createTask: async () => 7,
        doc: async () => ({ jobs: {} }),
      } as FakeTx);
    },
    snapshot: async (token) => {
      if (token === JobsDoc)
        return { jobs: { "job-uuid": { taskId: 7, topic: "t", createdAt: 0, workerId: 9 } } };
      return undefined;
    },
    getTask: async () => ({ state: { status: "running", checkpoint: { phase: "sites" } } }),
    root: async () => undefined,
    conversation: async () => ({
      abort: async () => {
        aborts.push(1);
      },
    }),
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  const result = await submit.cb({ topic: "topic" }, { signal: controller.signal });
  assert.ok(result.content[0]?.text.includes("aborted"));
  assert.deepEqual(aborts, [1]);
});

test("research_submit ensures the root conversation exists before creating the task", async () => {
  // Regression: research_submit attached tasks to ROOT_CONVERSATION_ID without
  // creating it, so a fresh database rejected the submit with
  // "Conversation 1 does not exist".
  const events: string[] = [];
  const harness: FakeHarness = {
    commit: async (change) => {
      events.push("commit");
      await change({
        createTask: async () => 7,
        doc: async () => ({ jobs: {} }),
      } as FakeTx);
    },
    snapshot: async () => undefined,
    getTask: async () => ({
      state: {
        status: "terminal",
        outcome: { status: "failed", error: { message: "test ends here" } },
      },
    }),
    root: async () => {
      events.push("root");
    },
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  await submit.cb({ topic: "topic" }, liveSignal());
  assert.deepEqual(events, ["root", "commit"]);
});
