import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { AGENTS } from "./config.ts";
import type { DurableWatchDeps } from "./deps.ts";
import { type AgentCounts, type FooterTheme, buildFooterParts, durableWatchExtension, isSubmitResult } from "./index.ts";
import type { JobRow } from "./deps.ts";

type Factory = ReturnType<typeof durableWatchExtension>;
type Pi = Parameters<Factory>[0];

/** Identity theme: fg hands back its text, so footer output stays plain. */
const identityTheme: FooterTheme = {
  fg: (_color: ThemeColor, text: string) => text,
};

type HandlerName = "session_start" | "tool_result" | "session_shutdown";
type Handler = (event: never, ctx: never) => unknown;

interface FakePi {
  registered: string[];
  handlers: Record<HandlerName, Handler | undefined>;
  sent: { customType: string; content: string; display: boolean }[];
  sentOptions: { triggerTurn?: boolean; deliverAs?: string }[];
  statusCalls: { key: string; text: string | undefined }[];
  on(event: string, handler: Handler): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
  ui: { setStatus(key: string, text: string | undefined): void; theme: FooterTheme };
}

const createFakePi = (): FakePi => {
  const registered: string[] = [];
  const handlers: Record<HandlerName, Handler | undefined> = {
    session_start: undefined,
    tool_result: undefined,
    session_shutdown: undefined,
  };
  const sent: { customType: string; content: string; display: boolean }[] = [];
  const sentOptions: { triggerTurn?: boolean; deliverAs?: string }[] = [];
  const statusCalls: { key: string; text: string | undefined }[] = [];
  return {
    registered,
    handlers,
    sent,
    sentOptions,
    statusCalls,
    on(event, handler) {
      registered.push(event);
      (handlers as Record<string, Handler>)[event] = handler;
    },
    sendMessage(message, options) {
      sent.push(message);
      sentOptions.push(options);
    },
    ui: {
      setStatus(key, text) {
        statusCalls.push({ key, text });
      },
      theme: identityTheme,
    },
  };
};

/** The context the extension reads: UI availability and idle state. */
const createCtx = (opts: { hasUI?: boolean; idle?: boolean } = {}) => ({
  hasUI: opts.hasUI ?? true,
  isIdle: () => opts.idle ?? true,
  ui: {
    setStatus: (_key: string, _text: string | undefined) => undefined,
    theme: identityTheme,
  },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const JOB = "12345678-1234-1234-1234-1234567890ab";
const RESEARCH_DB = "/db/research.sqlite";
const TASK_DB = "/db/deep-task.sqlite";

/** Deps whose databases answer with fixed rows per agent. */
const rowDeps = (
  rows: Partial<Record<string, JobRow[]>>,
  opts: { throwOn?: string; intervalFires?: (fn: () => void) => void } = {},
): DurableWatchDeps => ({
  queryJobs: async (dbPath: string) => {
    if (opts.throwOn === dbPath) throw new Error("locked db");
    return rows[dbPath] ?? [];
  },
  makeInterval: (fn) => {
    if (opts.intervalFires !== undefined) opts.intervalFires(fn);
    return () => undefined;
  },
});

const row = (jobId: string, status: string, brief: string, step: number): JobRow => ({
  jobId,
  status,
  brief,
  step,
});

/** Start the extension and drive its first poll. */
const start = async (
  deps: DurableWatchDeps,
  pi: FakePi,
  ctx = createCtx(),
): Promise<void> => {
  durableWatchExtension(deps)(pi as unknown as Pi);
  await pi.handlers.session_start?.({} as never, ctx as never);
  await settle();
};

const createFakeDeps = (): DurableWatchDeps => ({
  queryJobs: async () => [],
  makeInterval: () => () => {},
});

test("deps query by kind, so each agent reads only its own jobs", () => {
  const kinds: string[] = [];
  const deps: DurableWatchDeps = {
    queryJobs: async (_dbPath: string, kind: string) => {
      kinds.push(kind);
      return [];
    },
    makeInterval: () => () => {},
  };
  const factory = durableWatchExtension(deps);
  assert.equal(typeof factory, "function");
  assert.deepEqual(
    AGENTS.map((agent) => agent.kind),
    ["deep-task", "research.job"],
  );
});

test("returns an extension factory", () => {
  const factory: Factory = durableWatchExtension(createFakeDeps());
  assert.equal(typeof factory, "function");
});

test("registers the three lifecycle handlers", () => {
  const pi = createFakePi();
  durableWatchExtension(createFakeDeps())(pi as unknown as Pi);
  assert.deepEqual(pi.registered.toSorted(), ["session_shutdown", "session_start", "tool_result"]);
});

test("fake pi exposes a void sendMessage", () => {
  const pi = createFakePi();
  durableWatchExtension(createFakeDeps())(pi as unknown as Pi);
  assert.equal(typeof pi.sendMessage, "function");
});

test("footer part counts running jobs with the newest step", () => {
  const counts: AgentCounts[] = [{ label: "durable-task", running: 2, newestStep: 7, done: 0 }];
  const parts = buildFooterParts(counts, identityTheme);
  assert.deepEqual(parts, [" durable-task: 2 running (step 7)"]);
});

test("footer part counts finished jobs", () => {
  const parts = buildFooterParts([{ label: "research", running: 0, newestStep: 0, done: 1 }], identityTheme);
  assert.deepEqual(parts, [" research: 1 done"]);
});

test("footer reports every watched agent the session has jobs on", () => {
  const parts = buildFooterParts(
    [
      { label: "durable-task", running: 1, newestStep: 4, done: 0 },
      { label: "research", running: 2, newestStep: 9, done: 1 },
    ],
    identityTheme,
  );
  assert.deepEqual(parts, [
    " durable-task: 1 running (step 4)",
    " research: 2 running (step 9)",
    " research: 1 done",
  ]);
});

test("footer is empty with no running and no finished jobs", () => {
  const parts = buildFooterParts(
    [
      { label: "durable-task", running: 0, newestStep: 0, done: 0 },
      { label: "research", running: 0, newestStep: 0, done: 0 },
    ],
    identityTheme,
  );
  assert.deepEqual(parts, []);
});

test("isSubmitResult accepts both agents' submit tools, bare and MCP-prefixed", () => {
  assert.equal(isSubmitResult("task_submit"), true);
  assert.equal(isSubmitResult("mcp__deep_task__task_submit"), true);
  assert.equal(isSubmitResult("research_submit"), true);
  assert.equal(isSubmitResult("mcp__researcher__research_submit"), true);
});

test("isSubmitResult ignores other tools", () => {
  assert.equal(isSubmitResult("read"), false);
  assert.equal(isSubmitResult("research_status"), false);
  assert.equal(isSubmitResult("mcp__researcher__research_report"), false);
  assert.equal(isSubmitResult("submit"), false);
});

// ---------------------------------------------------------------------------
// Session behaviour: ownership, wake-up, footer

test("an owned running job shows in the footer with its step", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "running", "Qwen4 speed", 3)] });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "mcp__researcher__research_submit", isError: false, content: [{ type: "text", text: `queued job ${JOB}` }] } as never,
    createCtx() as never,
  );
  await settle();

  const last = pi.statusCalls.at(-1);
  assert.equal(last?.text, " research: 1 running (step 3)");
  assert.deepEqual(pi.sent, []);
});

test("a finished owned job wakes an idle session with its agent's tools", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "terminal", "Qwen4 speed", 4)] });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: false, content: [{ type: "text", text: `job ${JOB} accepted` }] } as never,
    createCtx() as never,
  );
  await settle();

  assert.equal(pi.sent.length, 1);
  const text = pi.sent[0]?.content ?? "";
  assert.ok(text.includes(JOB));
  assert.ok(text.includes("research_status"));
  assert.ok(text.includes("research_report"));
  assert.ok(text.includes("Qwen4 speed"));
  assert.equal(pi.sentOptions[0]?.triggerTurn, true);
});

test("a finished owned job steers a running turn", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [TASK_DB]: [row(JOB, "terminal", "build the thing", 9)] });
  await start(deps, pi, createCtx({ idle: false }));
  await pi.handlers.tool_result?.(
    { toolName: "mcp__deep_task__task_submit", isError: false, content: [{ type: "text", text: JOB }] } as never,
    createCtx({ idle: false }) as never,
  );
  await settle();

  assert.equal(pi.sent.length, 1);
  assert.equal(pi.sentOptions[0]?.deliverAs, "steer");
  assert.equal(pi.sentOptions[0]?.triggerTurn, undefined);
  assert.ok((pi.sent[0]?.content ?? "").includes("task_report"));
});

test("each owned job wakes the session exactly once", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "terminal", "topic", 1)] });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: false, content: [{ type: "text", text: JOB }] } as never,
    createCtx() as never,
  );
  await settle();
  assert.equal(pi.sent.length, 1);

  // Later polls see the same terminal row and stay quiet.
  pi.handlers.session_start?.({} as never, createCtx() as never);
  await settle();
  assert.equal(pi.sent.length, 1);
});

test("jobs owned by other sessions never alert", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "terminal", "topic", 2)] });
  await start(deps, pi);
  await settle();
  assert.deepEqual(pi.sent, []);
  assert.equal(pi.statusCalls.at(-1)?.text, undefined);
});

test("an errored submit claims nothing", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "terminal", "topic", 2)] });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: true, content: [{ type: "text", text: JOB }] } as never,
    createCtx() as never,
  );
  await settle();
  assert.deepEqual(pi.sent, []);
});

test("a submit result with no job id claims nothing", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "terminal", "topic", 2)] });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: false, content: [{ type: "text", text: "no uuid here" }] } as never,
    createCtx() as never,
  );
  await settle();
  assert.deepEqual(pi.sent, []);
});

test("a broken agent database is skipped and the session hears nothing", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [TASK_DB]: [row(JOB, "running", "brief", 1)] }, { throwOn: RESEARCH_DB });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "task_submit", isError: false, content: [{ type: "text", text: JOB }] } as never,
    createCtx() as never,
  );
  await settle();
  assert.equal(pi.statusCalls.at(-1)?.text, " durable-task: 1 running (step 1)");
});

test("the poll timer is cancelled at shutdown", async () => {
  const pi = createFakePi();
  let cancelled = 0;
  const deps: DurableWatchDeps = {
    queryJobs: async () => [],
    makeInterval: () => {
      cancelled += 1;
      return () => undefined;
    },
  };
  await start(deps, pi);
  pi.handlers.session_shutdown?.({} as never, createCtx() as never);
  assert.equal(cancelled, 1);
});

test("the footer is untouched without UI", async () => {
  const pi = createFakePi();
  const deps = rowDeps({ [RESEARCH_DB]: [row(JOB, "running", "topic", 2)] });
  await start(deps, pi, createCtx({ hasUI: false }));
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: false, content: [{ type: "text", text: JOB }] } as never,
    createCtx({ hasUI: false }) as never,
  );
  await settle();
  assert.deepEqual(pi.statusCalls, []);
});

test("both agents report their own counts in one footer row set", async () => {
  const pi = createFakePi();
  const deps = rowDeps({
    [RESEARCH_DB]: [row(JOB, "running", "topic", 2)],
    [TASK_DB]: [row("87654321-4321-4321-4321-4321567890ab", "running", "brief", 7)],
  });
  await start(deps, pi);
  await pi.handlers.tool_result?.(
    { toolName: "research_submit", isError: false, content: [{ type: "text", text: JOB }] } as never,
    createCtx() as never,
  );
  await settle();
  await pi.handlers.tool_result?.(
    {
      toolName: "task_submit",
      isError: false,
      content: [{ type: "text", text: "87654321-4321-4321-4321-4321567890ab" }],
    } as never,
    createCtx() as never,
  );
  await settle();
  assert.equal(
    pi.statusCalls.at(-1)?.text,
    " durable-task: 1 running (step 7)  research: 1 running (step 2)",
  );
});
