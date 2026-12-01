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
}

interface CapturedTool {
  name: string;
  cb: (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>;
}

function captureServer() {
  const tools: CapturedTool[] = [];
  const server = {
    registerTool(name: string, _config: unknown, cb: CapturedTool["cb"]): void {
      tools.push({ name, cb });
    },
  };
  return { server, tools };
}

function buildDeps(harness: FakeHarness, files?: ReportFiles): McpToolsDeps {
  return {
    harness: harness as unknown as Harness,
    homeDir: "/home/x",
    ...(files !== undefined ? { files } : {}),
    now: () => 1700000000000,
    uuid: () => "job-uuid",
  };
}

test("research_submit creates a background job and records it", async () => {
  const jobsState: Record<string, JobEntry> = {};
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
    snapshot: async () => undefined,
    getTask: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const submit = tools.find((tool) => tool.name === "research_submit");
  assert.ok(submit !== undefined);
  const result = await submit.cb({ topic: "topic" });
  assert.equal(jobsState["job-uuid"]?.taskId, 7);
  assert.equal(jobsState["job-uuid"]?.topic, "topic");
  assert.equal(jobsState["job-uuid"]?.createdAt, 1700000000000);
  assert.ok(result.content[0]?.text.includes("job-uuid"));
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
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tools.find((tool) => tool.name === "research_status");
  assert.ok(status !== undefined);
  const missing = await status.cb({ jobId: "nope" });
  assert.ok(missing.content[0]?.text.includes("No research job"));

  const live = await status.cb({ jobId: "known" });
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
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const status = tools.find((tool) => tool.name === "research_status");
  assert.ok(status !== undefined);
  const result = await status.cb({ jobId: "known" });
  assert.ok(result.content[0]?.text.includes("done"));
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
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));

  const reportTool = tools.find((tool) => tool.name === "research_report");
  assert.ok(reportTool !== undefined);

  const missingJob = await reportTool.cb({ jobId: "nope" });
  assert.ok(missingJob.content[0]?.text.includes("No research job"));

  jobs = { known: { taskId: 7, topic: "topic", createdAt: 0 } };
  const noWorker = await reportTool.cb({ jobId: "known" });
  assert.ok(noWorker.content[0]?.text.includes("has not started its worker"));

  // worker exists but no report yet
  jobs = { known: { taskId: 7, topic: "topic", createdAt: 0, workerId: 9 } };
  const notReady = await reportTool.cb({ jobId: "known" });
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
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness, files));

  const reportTool = tools.find((tool) => tool.name === "research_report");
  assert.ok(reportTool !== undefined);
  const result = await reportTool.cb({ jobId: "known" });

  const expectedPath = reportPath("/home/x", "My Topic");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, expectedPath);
  assert.ok(writes[0]?.content.includes("SYNTH"));
  assert.equal(mkdirs.length, 1);
  assert.equal(mkdirs[0], join(expectedPath, ".."));
  assert.ok(result.content[0]?.text.includes("SYNTH"));
  assert.ok(result.content[0]?.text.includes("- q1"));
});

test("registerResearchTools registers all three tools", () => {
  const harness: FakeHarness = {
    commit: async () => undefined,
    snapshot: async () => undefined,
    getTask: async () => undefined,
  };
  const { server, tools } = captureServer();
  registerResearchTools(server as unknown as McpServer, buildDeps(harness));
  const names = tools.map((tool) => tool.name).toSorted();
  assert.deepEqual(names, ["research_report", "research_status", "research_submit"]);
});
