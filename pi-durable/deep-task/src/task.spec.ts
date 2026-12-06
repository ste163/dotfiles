import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type {
  AgentChange,
  ConversationId,
  ConversationOwnership,
  ConversationQuery,
  ConversationHandle,
  RunningTask,
  TaskId,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";
import { EventEmitter } from "node:events";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ContainerDriver, ContainerInfo, RunPodman } from "./container.ts";
import {
  clampMaxSteps,
  createDeepTask,
  createWorker,
  decideNextStep,
  DeepTask,
  DEFAULT_WORKER_MODEL,
  FindingsDoc,
  JobsDoc,
  MAX_STEPS,
  makeProcessRun,
  ReportDoc,
  sanitizeName,
  stepPrompt,
  TASK_ID,
  WORKER_INSTRUCTIONS,
  workerAgent,
  type DeepTaskDeps,
  type DeepTaskInput,
  type DeepTaskResult,
  type DeepTaskState,
  type FindingsState,
  type JobsState,
  type ReportState,
  type Spawner,
} from "./task.ts";

const baseInput: DeepTaskInput = {
  jobId: "job-1",
  brief: "Investigate the flaky install script",
  repo: "/srv/repos/app",
  maxSteps: 40,
};

function clamped(maxSteps: number): number {
  return clampMaxSteps({ ...baseInput, maxSteps }).maxSteps;
}

const runningState: DeepTaskState = {
  phase: "run",
  step: 3,
  workerId: 42,
  containerId: "deep-task-job-1",
};

test("MAX_STEPS is the 100-step ceiling and TASK_ID names the task", () => {
  assert.equal(MAX_STEPS, 100);
  assert.equal(TASK_ID, "deep-task");
});

test("clampMaxSteps maps a ceiling below 1 to MAX_STEPS", () => {
  assert.equal(clamped(0), MAX_STEPS);
  assert.equal(clamped(-5), MAX_STEPS);
});

test("clampMaxSteps maps non-finite ceilings to MAX_STEPS", () => {
  assert.equal(clamped(Number.NaN), MAX_STEPS);
  assert.equal(clamped(Number.POSITIVE_INFINITY), MAX_STEPS);
  assert.equal(clamped(Number.NEGATIVE_INFINITY), MAX_STEPS);
});

test("clampMaxSteps maps a ceiling above MAX_STEPS to MAX_STEPS", () => {
  assert.equal(clamped(101), MAX_STEPS);
  assert.equal(clamped(1000), MAX_STEPS);
});

test("clampMaxSteps floors a fractional ceiling inside the range", () => {
  assert.equal(clamped(12.7), 12);
  assert.equal(clamped(1.2), 1);
  assert.equal(clamped(MAX_STEPS + 0.5), MAX_STEPS);
});

test("clampMaxSteps leaves in-range whole ceilings untouched", () => {
  assert.equal(clamped(1), 1);
  assert.equal(clamped(40), 40);
  assert.equal(clamped(MAX_STEPS), MAX_STEPS);
});

test("clampMaxSteps returns a new input with every other field preserved", () => {
  const input: DeepTaskInput = { ...baseInput, maxSteps: 500 };

  const result = clampMaxSteps(input);

  assert.deepEqual(result, { ...baseInput, maxSteps: MAX_STEPS });
  assert.notEqual(result, input);
  assert.equal(input.maxSteps, 500);
});

test("decideNextStep completes on a report even at the step ceiling", () => {
  const atCeiling: DeepTaskState = { ...runningState, step: MAX_STEPS };

  const decision = decideNextStep(atCeiling, "# Report\n\nfindings", MAX_STEPS);

  assert.deepEqual(decision, {
    status: "terminal",
    outcome: { status: "completed", report: "# Report\n\nfindings" },
  });
});

test("decideNextStep completes on a report below the step ceiling", () => {
  const decision = decideNextStep(runningState, "report body", MAX_STEPS);

  assert.deepEqual(decision, {
    status: "terminal",
    outcome: { status: "completed", report: "report body" },
  });
});

test("decideNextStep fails at the ceiling with no report", () => {
  const decision = decideNextStep({ ...runningState, step: 5 }, null, 5);

  assert.deepEqual(decision, {
    status: "terminal",
    outcome: { status: "failed", error: "no report after 5 steps" },
  });
});

test("decideNextStep fails when a step overshoots the ceiling", () => {
  const decision = decideNextStep({ ...runningState, step: 7 }, null, 5);

  assert.equal(decision.status, "terminal");
  if (decision.status !== "terminal") assert.fail("expected terminal");
  assert.deepEqual(decision.outcome, { status: "failed", error: "no report after 5 steps" });
});

test("decideNextStep advances the step and carries worker and container ids", () => {
  const decision = decideNextStep(runningState, null, MAX_STEPS);

  assert.deepEqual(decision, {
    status: "running",
    checkpoint: { phase: "run", step: 4, workerId: 42, containerId: "deep-task-job-1" },
  });
});

test("decideNextStep advances a fresh step with null ids", () => {
  const fresh: DeepTaskState = { phase: "run", step: 0, workerId: null, containerId: null };

  const decision = decideNextStep(fresh, null, 1);

  assert.deepEqual(decision, {
    status: "running",
    checkpoint: { phase: "run", step: 1, workerId: null, containerId: null },
  });
});

// ---------------------------------------------------------------------------
// Pure helpers: names, shell quoting, and the step prompt.

test("sanitizeName turns every non-alphanumeric character into a dash", () => {
  assert.equal(sanitizeName("job 1/x"), "job-1-x");
  assert.equal(sanitizeName('a"b-c_d.e'), "a-b-c_d-e");
  assert.equal(sanitizeName("job-1"), "job-1");
});

test("stepPrompt carries the brief, the step number, and the contract rules", () => {
  const prompt = stepPrompt("the brief", 3);
  assert.ok(prompt.includes("Task brief: the brief — this is step 3."));
  assert.ok(prompt.includes("Do the work, record findings"));
  assert.ok(prompt.includes("write the report with record_report"));
  assert.ok(prompt.includes("Follow the brief step by step"));
  assert.ok(prompt.includes("do not improvise"));
  assert.ok(prompt.includes("report when done"));
});

test("WORKER_INSTRUCTIONS names the executor contract and the record tools", () => {
  assert.ok(WORKER_INSTRUCTIONS.includes("record_report"));
  assert.ok(WORKER_INSTRUCTIONS.includes("record_findings"));
  assert.ok(WORKER_INSTRUCTIONS.includes("run_command"));
  assert.ok(WORKER_INSTRUCTIONS.includes("Do not improvise"));
  assert.ok(WORKER_INSTRUCTIONS.includes("Do not expand the scope"));
});

// ---------------------------------------------------------------------------
// Documents and task shape.

test("the documents start empty and checkpoint every commit", () => {
  assert.deepEqual(JobsDoc.definition.initial(), { jobs: {} });
  assert.deepEqual(FindingsDoc.definition.initial(), { jobId: "", findings: [] });
  assert.deepEqual(ReportDoc.definition.initial(), { jobId: "", markdown: "", writtenAt: "" });
  assert.equal(JobsDoc.definition.checkpointWhen({} as never, [] as never, {} as never), true);
  assert.equal(FindingsDoc.definition.checkpointWhen({} as never, [] as never, {} as never), true);
  assert.equal(ReportDoc.definition.checkpointWhen({} as never, [] as never, {} as never), true);
});

test("DeepTask is the deep-task definition with a null-id initial checkpoint", () => {
  assert.equal(DeepTask.definition.name, TASK_ID);
  assert.equal(DeepTask.definition.version, 1);
  assert.deepEqual(DeepTask.definition.initial(baseInput), {
    phase: "run",
    step: 0,
    workerId: null,
    containerId: null,
  });
});

test("createDeepTask wires defaults with no deps and injected deps alike", () => {
  const defaults = createDeepTask();
  assert.equal(defaults.definition.name, TASK_ID);
  assert.deepEqual(defaults.definition.initial(baseInput), {
    phase: "run",
    step: 0,
    workerId: null,
    containerId: null,
  });
  const injected = createDeepTask({
    driver: makeHarness().driver,
    image: "my-base:v2",
    workspace: "/srv/task",
    containerPrefix: "dt-",
    model: { provider: "faux", modelId: "faux-1" },
  });
  assert.equal(injected.definition.name, TASK_ID);
});

test("workerAgent wires the box model and instructions with no turn limit", () => {
  const harness = makeHarness();
  const change = workerAgent(
    WORKER_ID,
    "job-1",
    harness.runtime as never,
    BACKGROUND_CONTEXT,
    harness.deps,
    { name: CONTAINER, id: CONTAINER },
  );
  assert.deepEqual(change.model, DEFAULT_WORKER_MODEL);
  assert.equal(change.instructions, WORKER_INSTRUCTIONS);
  assert.equal(change.maxTurns, undefined);
});

// ---------------------------------------------------------------------------
// Phase handler: called directly with fake runtime, fake driver, fake worker.
// No harness, no model, no podman, no generations — pure unit tests.

const TASK_ID_NUMBER = 1 as unknown as TaskId<DeepTaskResult>;
const WORKER_ID = 9 as unknown as ConversationId;
const CONTAINER = "deep-task-job-1";
const COPY_COMMAND = "copy /srv/repos/app -> /work/repo";
const INSTALL_COMMAND = "cd /work/repo && if [ -f package.json ]; then npm install; fi";

const REPORT: ReportState = {
  jobId: "job-1",
  markdown: "# Report\n\ndone",
  writtenAt: "2026-12-01T00:00:00.000Z",
};

type Settled = { status: "done" } | { status: "unanswered" };

interface SpawnCall {
  name: string;
  image: string;
}

interface ExecCall {
  container: ContainerInfo;
  command: string;
  options?: { input?: string };
}

interface FakeCommit {
  status: string;
  checkpoint?: DeepTaskState;
  outcome?: {
    status: string;
    result?: { outcome: string; report: string | null; error: string | null };
    error?: { message: string };
  };
}

interface FakeTool {
  name: string;
  execute(args: unknown, api: never, context: Context): Promise<{ output: { text: string }[] }>;
}

interface FakeWorker {
  submitted: { content: string; requestId: string }[];
  settled: Settled;
  submit(
    draft: { type: string; content: string; requestId: string },
    context: Context,
  ): Promise<{ wait(context: Context): Promise<Settled> }>;
}

interface FakeTx {
  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor?: unknown,
  ): Promise<{ items: { id: number }[] }>;
  createConversation(options: { ownership: ConversationOwnership }): Promise<{ id: number }>;
  doc(
    token: unknown,
    ...rest: unknown[]
  ): Promise<Draft<FindingsState> | Draft<ReportState> | Draft<JobsState>>;
}

interface Harness {
  driver: ContainerDriver;
  spawns: SpawnCall[];
  execs: ExecCall[];
  teardowns: string[];
  owns: number[];
  creates: number[];
  agentChanges: AgentChange[];
  commits: FakeCommit[];
  jobsState: JobsState;
  findingsDoc: FindingsState;
  reportDoc: ReportState;
  worker: FakeWorker;
  runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;
  deps: DeepTaskDeps;
  setReport(state: ReportState | undefined): void;
  setSettled(settled: Settled): void;
  setTeardownFails(on: boolean): void;
  hideWorker(): void;
}

/** Full fake wiring for the `run` phase: driver, tx, runtime, worker. No podman, fs, net. */
function makeHarness(overrides?: JobsState): Harness {
  const spawns: SpawnCall[] = [];
  const execs: ExecCall[] = [];
  const teardowns: string[] = [];
  const owns: number[] = [];
  const creates: number[] = [];
  const agentChanges: AgentChange[] = [];
  const commits: FakeCommit[] = [];
  const jobsState: JobsState = overrides ?? { jobs: {} };
  const findingsDoc: FindingsState = { jobId: "", findings: [] };
  const reportDoc: ReportState = { jobId: "", markdown: "", writtenAt: "" };
  let report: ReportState | undefined;
  let settled: Settled = { status: "done" };
  let teardownFails = false;
  let workerVisible = true;

  const driver: ContainerDriver = {
    spawn: async (name: string, image: string) => {
      spawns.push({ name, image });
      return { name, id: "fake-container-id" };
    },
    exec: async (container: ContainerInfo, command: string, options?: { input?: string }) => {
      execs.push(options === undefined ? { container, command } : { container, command, options });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    execArgv: async (container: ContainerInfo, argv: string[]) => {
      execs.push({ container, command: argv.join(" ") });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    copyTree: async (container: ContainerInfo, hostPath: string, destPath: string) => {
      execs.push({ container, command: `copy ${hostPath} -> ${destPath}` });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    teardown: async (container: ContainerInfo) => {
      teardowns.push(container.name);
      if (teardownFails) throw new Error("container already gone");
    },
    listByPrefix: async () => [],
  };
  const worker: FakeWorker = {
    submitted: [],
    settled: { status: "done" },
    submit: async (draft) => {
      worker.submitted.push({ content: draft.content, requestId: draft.requestId });
      return { wait: async () => settled };
    },
  };
  const deps: DeepTaskDeps = {
    driver,
    image: "deep-task-base:latest",
    workspace: "/work/repo",
    containerPrefix: "deep-task-",
    model: DEFAULT_WORKER_MODEL,
    configureFn: async (_tx: Tx, conversationId: ConversationId, change: AgentChange) => {
      creates.push(Number(conversationId));
      agentChanges.push(change);
    },
  };
  const runtime = {
    commit: async (
      change: (
        tx: FakeTx,
        current: unknown,
      ) => FakeCommit | undefined | Promise<FakeCommit | undefined>,
    ) => {
      const tx: FakeTx = {
        scanConversations: async () => ({
          items: owns.length > 0 && workerVisible ? [{ id: Number(WORKER_ID) }] : [],
        }),
        createConversation: async () => ({ id: Number(WORKER_ID) }),
        doc: async (token: unknown) => {
          if (token === FindingsDoc) return findingsDoc as Draft<FindingsState>;
          if (token === ReportDoc) return reportDoc as Draft<ReportState>;
          return jobsState as Draft<JobsState>;
        },
      };
      const result = await change(tx, undefined);
      if (result !== undefined) commits.push(result);
    },
    snapshot: async (token: unknown) => {
      if (token === ReportDoc) return report;
      if (token === JobsDoc) return jobsState;
      return undefined;
    },
    conversation: async (id: ConversationId) => {
      if (!workerVisible && Number(id) === Number(WORKER_ID)) return undefined;
      return worker as unknown as ConversationHandle;
    },
  };
  return {
    driver,
    spawns,
    execs,
    teardowns,
    owns,
    creates,
    agentChanges,
    commits,
    jobsState,
    findingsDoc,
    reportDoc,
    worker,
    runtime: runtime as never,
    deps,
    setReport(state) {
      report = state;
    },
    setSettled(next) {
      settled = next;
    },
    setTeardownFails(on) {
      teardownFails = on;
    },
    hideWorker() {
      workerVisible = false;
    },
  };
}

const castRuntime = (
  runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>,
): TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object> =>
  runtime as unknown as TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

function castTask(
  checkpoint: DeepTaskState,
  input: DeepTaskInput,
): RunningTask<DeepTaskInput, DeepTaskState, DeepTaskResult> {
  return {
    id: TASK_ID_NUMBER,
    input,
    state: { status: "running", checkpoint },
    conversationId: 1,
  } as unknown as RunningTask<DeepTaskInput, DeepTaskState, DeepTaskResult>;
}

/** Run the `run` phase against the harness with the given checkpoint and input. */
async function runPhase(
  checkpoint: DeepTaskState,
  harness: Harness,
  input: DeepTaskInput,
): Promise<void> {
  const task = castTask(checkpoint, input);
  const definition = createDeepTask(harness.deps);
  await definition.definition.phases.run(
    task as never,
    castRuntime(harness.runtime),
    BACKGROUND_CONTEXT,
  );
}

const freshCheckpoint: DeepTaskState = {
  phase: "run",
  step: 0,
  workerId: null,
  containerId: null,
};

const preparedCheckpoint: DeepTaskState = {
  phase: "run",
  step: 0,
  workerId: Number(WORKER_ID),
  containerId: CONTAINER,
};

function toolList(change: AgentChange | undefined): FakeTool[] | undefined {
  const tools = change?.tools;
  if (tools === undefined || !Array.isArray(tools)) return undefined;
  return tools as FakeTool[];
}

/** Assert the five worker tools, in registration order. */
function assertToolNames(tools: readonly FakeTool[] | undefined): void {
  assert.deepEqual(
    tools?.map((tool) => tool.name),
    ["run_command", "read_file", "write_file", "record_findings", "record_report"],
  );
}

/** Run one worker tool by name and return its single text output item. */
async function callTool(tools: readonly FakeTool[], name: string, args: object): Promise<string> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool !== undefined, `missing tool: ${name}`);
  const execute = tool.execute as (
    args: unknown,
    api: never,
    context: Context,
  ) => Promise<{ output: { text: string }[] }>;
  const result = await execute(args, {} as never, BACKGROUND_CONTEXT);
  assert.equal(result.output.length, 1);
  const text = result.output[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`tool ${name} returned no text output`);
  }
  return text;
}

// ---------------------------------------------------------------------------
// Container lifecycle: spawn, copy, install, checkpoint.

test("fresh task spawns the container and runs copy and install exactly once each", async () => {
  const harness = makeHarness();
  await runPhase(freshCheckpoint, harness, baseInput);

  assert.deepEqual(harness.spawns, [{ name: CONTAINER, image: "deep-task-base:latest" }]);
  assert.equal(harness.execs.length, 2);
  assert.deepEqual(
    harness.execs.map((call) => call.command),
    [COPY_COMMAND, INSTALL_COMMAND],
  );
  assert.deepEqual(harness.execs[0]?.container, { name: CONTAINER, id: "fake-container-id" });
  assert.equal(harness.commits[0]?.status, "running");
  assert.deepEqual(harness.commits[0]?.checkpoint, {
    phase: "run",
    step: 0,
    workerId: null,
    containerId: CONTAINER,
  });
});

test("the container name sanitizes the job id", async () => {
  const harness = makeHarness();
  await runPhase(freshCheckpoint, harness, { ...baseInput, jobId: "job 3/x" });

  assert.deepEqual(harness.spawns, [{ name: "deep-task-job-3-x", image: "deep-task-base:latest" }]);
});

test("an existing container is reused: no second spawn, no copy, no install", async () => {
  const harness = makeHarness();
  await runPhase({ ...preparedCheckpoint, step: 2 }, harness, baseInput);

  assert.deepEqual(harness.spawns, []);
  assert.deepEqual(harness.execs, []);
  assert.deepEqual(harness.creates, []);
});

// ---------------------------------------------------------------------------
// Worker conversation: created once, task-owned, five tools, jobs ledger.

test("worker conversation is created once, task-owned, with the five tools and no turn limit", async () => {
  const harness = makeHarness({
    jobs: {
      "job-1": { taskId: 1, brief: "brief", repo: "repo", createdAt: 7, containerName: CONTAINER },
    },
  });
  await runPhase(freshCheckpoint, harness, baseInput);

  assert.deepEqual(harness.creates, [Number(WORKER_ID)]);
  assert.equal(harness.agentChanges.length, 1);
  const change = harness.agentChanges[0];
  assertToolNames(toolList(change));
  assert.deepEqual(change?.model, DEFAULT_WORKER_MODEL);
  assert.equal(change?.instructions, WORKER_INSTRUCTIONS);
  assert.equal(change?.maxTurns, undefined);
  assert.equal(harness.jobsState.jobs["job-1"]?.workerId, Number(WORKER_ID));
  assert.deepEqual(harness.commits[1]?.checkpoint, {
    phase: "run",
    step: 0,
    workerId: Number(WORKER_ID),
    containerId: CONTAINER,
  });
});

test("an owned worker conversation is reattached, not recreated", async () => {
  const harness = makeHarness();
  harness.owns.push(Number(WORKER_ID));
  await runPhase(freshCheckpoint, harness, baseInput);

  assert.deepEqual(harness.creates, []);
  assert.deepEqual(harness.agentChanges, []);
  assert.equal(harness.worker.submitted.length, 1);
  assert.deepEqual(harness.commits[1], undefined);
});

// ---------------------------------------------------------------------------
// Document sinks: record_findings / record_report write the durable docs.

test("record_findings checkpoints the synthesis into the findings doc", async () => {
  const harness = makeHarness();
  await runPhase(freshCheckpoint, harness, baseInput);
  const tools = toolList(harness.agentChanges[0]);
  assert.ok(tools !== undefined);

  const text = await callTool(tools, "record_findings", { text: "what I learned" });

  assert.equal(text, "recorded");
  assert.equal(harness.findingsDoc.jobId, "job-1");
  assert.equal(harness.findingsDoc.findings.length, 1);
  assert.equal(harness.findingsDoc.findings[0]?.text, "what I learned");
  assert.ok(harness.findingsDoc.findings[0]?.recordedAt.endsWith("Z"));
});

test("record_report commits the report markdown to the report doc", async () => {
  const harness = makeHarness();
  await runPhase(freshCheckpoint, harness, baseInput);
  const tools = toolList(harness.agentChanges[0]);
  assert.ok(tools !== undefined);

  const text = await callTool(tools, "record_report", { markdown: "# Deliverable" });

  assert.equal(text, "report written");
  assert.equal(harness.reportDoc.jobId, "job-1");
  assert.equal(harness.reportDoc.markdown, "# Deliverable");
  assert.ok(harness.reportDoc.writtenAt.endsWith("Z"));
});

test("the worker tools run their commands in the container via the driver", async () => {
  const harness = makeHarness();
  await runPhase(freshCheckpoint, harness, baseInput);
  const tools = toolList(harness.agentChanges[0]);
  assert.ok(tools !== undefined);
  const before = harness.execs.length;

  const text = await callTool(tools, "run_command", { command: "npm test" });

  assert.equal(text, "exit 0: ");
  assert.equal(harness.execs.length, before + 1);
  assert.equal(harness.execs[before]?.command, "npm test");
  assert.equal(harness.execs[before]?.container.name, CONTAINER);
});

// ---------------------------------------------------------------------------
// Step loop and termination.

test("a finished step without a report commits the incremented checkpoint", async () => {
  const harness = makeHarness();
  await runPhase({ ...preparedCheckpoint, step: 2 }, harness, baseInput);

  assert.equal(harness.worker.submitted.length, 1);
  assert.ok(harness.worker.submitted[0]?.content.includes("Task brief:"));
  assert.ok(harness.worker.submitted[0]?.content.includes("this is step 3"));
  assert.equal(harness.worker.submitted[0]?.requestId, "job:job-1:step:3");
  assert.deepEqual(harness.commits[0]?.checkpoint, {
    phase: "run",
    step: 3,
    workerId: Number(WORKER_ID),
    containerId: CONTAINER,
  });
  assert.deepEqual(harness.teardowns, []);
});

test("workerId and containerId survive step advances", async () => {
  const harness = makeHarness();
  await runPhase({ ...preparedCheckpoint, step: 6 }, harness, baseInput);

  assert.deepEqual(harness.commits[0]?.checkpoint, {
    phase: "run",
    step: 7,
    workerId: Number(WORKER_ID),
    containerId: CONTAINER,
  });
  assert.deepEqual(harness.spawns, []);
  assert.deepEqual(harness.creates, []);
});

test("a written report commits terminal completed and tears the container down", async () => {
  const harness = makeHarness();
  harness.setReport(REPORT);
  await runPhase(preparedCheckpoint, harness, baseInput);

  assert.deepEqual(harness.commits[0], {
    status: "terminal",
    outcome: {
      status: "completed",
      result: { outcome: "completed", report: "# Report\n\ndone", error: null },
    },
  });
  assert.deepEqual(harness.teardowns, [CONTAINER]);
});

test("teardown errors are swallowed and the completed outcome stands", async () => {
  const harness = makeHarness();
  harness.setReport(REPORT);
  harness.setTeardownFails(true);
  await runPhase(preparedCheckpoint, harness, baseInput);

  assert.deepEqual(harness.teardowns, [CONTAINER]);
  assert.equal(harness.commits[0]?.status, "terminal");
  assert.equal(harness.commits[0]?.outcome?.status, "completed");
});

test("the step ceiling commits terminal failed with the exact error and tears down", async () => {
  const harness = makeHarness();
  await runPhase({ ...preparedCheckpoint, step: 5 }, harness, { ...baseInput, maxSteps: 5 });

  assert.deepEqual(harness.commits[0], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: "no report after 5 steps" },
      result: { outcome: "failed", report: null, error: "no report after 5 steps" },
    },
  });
  assert.deepEqual(harness.teardowns, [CONTAINER]);
});

test("an unsettled step fails the job and tears the container down", async () => {
  const harness = makeHarness();
  harness.setSettled({ status: "unanswered" });
  await runPhase(preparedCheckpoint, harness, baseInput);

  assert.deepEqual(harness.commits[0], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: "step 1 failed: unanswered" },
      result: { outcome: "failed", report: null, error: "step 1 failed: unanswered" },
    },
  });
  assert.deepEqual(harness.teardowns, [CONTAINER]);
});

test("a missing worker conversation fails the job and tears the container down", async () => {
  const harness = makeHarness();
  harness.hideWorker();
  await runPhase(preparedCheckpoint, harness, baseInput);

  assert.deepEqual(harness.commits[0], {
    status: "terminal",
    outcome: {
      status: "failed",
      error: { message: "worker conversation 9 is missing" },
      result: { outcome: "failed", report: null, error: "worker conversation 9 is missing" },
    },
  });
  assert.deepEqual(harness.teardowns, [CONTAINER]);
});

test("a report written at the ceiling still wins completed", async () => {
  const harness = makeHarness();
  harness.setReport(REPORT);
  await runPhase({ ...preparedCheckpoint, step: 40 }, harness, baseInput);

  assert.equal(harness.commits[0]?.outcome?.status, "completed");
  assert.deepEqual(harness.teardowns, [CONTAINER]);
});

// ---------------------------------------------------------------------------
// Abort handler.

async function runAbort(checkpoint: DeepTaskState): Promise<{
  commits: FakeCommit[];
  teardowns: string[];
}> {
  const driver = makeHarness();
  const commits: FakeCommit[] = [];
  const runtime = {
    commit: async (change: (tx: FakeTx, current: unknown) => FakeCommit | undefined) => {
      const result = await change(
        {
          scanConversations: async () => ({ items: [] }),
          createConversation: async () => ({ id: Number(WORKER_ID) }),
          doc: async () => ({ jobs: {} }),
        } as never,
        undefined,
      );
      if (result !== undefined) commits.push(result);
    },
    snapshot: async () => undefined,
    conversation: async () => undefined,
  };
  const definition = createDeepTask({ ...driver.deps, driver: driver.driver });
  await definition.definition.abort?.(
    castTask(checkpoint, baseInput) as never,
    castRuntime(runtime as never),
    BACKGROUND_CONTEXT,
  );
  return { commits, teardowns: driver.teardowns };
}

test("abort tears the container down and commits the aborted outcome", async () => {
  const { commits, teardowns } = await runAbort({ ...preparedCheckpoint, step: 4 });
  assert.deepEqual(commits[0], { status: "terminal", outcome: { status: "aborted" } });
  assert.deepEqual(teardowns, [CONTAINER]);
});

test("abort with no container tears nothing down", async () => {
  const { commits, teardowns } = await runAbort(freshCheckpoint);
  assert.deepEqual(commits[0], { status: "terminal", outcome: { status: "aborted" } });
  assert.deepEqual(teardowns, []);
});

// ---------------------------------------------------------------------------
// createWorker unit branches (fake runtime), mirroring the researcher.

interface CreateWorkerRuntime {
  commit(
    change: (
      tx: FakeTx,
      current: unknown,
    ) => FakeCommit | undefined | Promise<FakeCommit | undefined>,
    context: Context,
  ): Promise<void>;
}

const castCreateRuntime = (
  runtime: CreateWorkerRuntime,
): TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object> =>
  runtime as unknown as TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

const containerInfo: ContainerInfo = { name: CONTAINER, id: CONTAINER };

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
        } as never,
        undefined,
      );
    },
  };
  const id = await createWorker(
    castCreateRuntime(runtime),
    TASK_ID_NUMBER,
    baseInput,
    BACKGROUND_CONTEXT,
    makeHarness().deps,
    containerInfo,
  );
  assert.equal(id as unknown as number, 42);
  assert.deepEqual(calls, ["commit"]);
});

test("createWorker creates, configures, and records a new conversation", async () => {
  const harness = makeHarness({
    jobs: {
      "job-1": { taskId: 1, brief: "brief", repo: "repo", createdAt: 7, containerName: CONTAINER },
    },
  });
  const runtime: CreateWorkerRuntime = {
    commit: async (change) => {
      const tx: FakeTx = {
        scanConversations: async () => ({ items: [] }),
        createConversation: async () => ({ id: 99 }),
        doc: async (token: unknown) => {
          if (token === JobsDoc) return harness.jobsState as Draft<JobsState>;
          return { jobs: {} } as Draft<JobsState>;
        },
      };
      await change(tx, undefined);
    },
  };
  const id = await createWorker(
    castCreateRuntime(runtime),
    TASK_ID_NUMBER,
    baseInput,
    BACKGROUND_CONTEXT,
    harness.deps,
    containerInfo,
  );
  assert.equal(id as unknown as number, 99);
  assert.equal(harness.jobsState.jobs["job-1"]?.workerId, 99);
  assert.deepEqual(harness.creates, [99]);
  assertToolNames(toolList(harness.agentChanges[0]));
});

test("createWorker throws when the commit never ran", async () => {
  const runtime: CreateWorkerRuntime = {
    commit: async () => {
      // never invokes the change callback: workerId stays unassigned
    },
  };
  await assert.rejects(
    () =>
      createWorker(
        castCreateRuntime(runtime),
        TASK_ID_NUMBER,
        baseInput,
        BACKGROUND_CONTEXT,
        makeHarness().deps,
        containerInfo,
      ),
    /worker creation did not commit/,
  );
});

// ---------------------------------------------------------------------------
// Production podman CLI seam: fake child processes, never a real spawn.

/** A child-process stand-in: a real EventEmitter with fresh streams and no stdin. */
function plainChild(): EventEmitter {
  const child = new EventEmitter();
  Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null });
  return child;
}

const plainSpawn: Spawner = () => plainChild() as never;

test("makeProcessRun streams podman output and reports the exit code", async () => {
  const child = plainChild();
  const spawned: { command: string; args: readonly string[] }[] = [];
  const fakeSpawn: Spawner = (command, args, _options) => {
    spawned.push({ command, args });
    return child as never;
  };
  const runPodman: RunPodman = makeProcessRun(fakeSpawn);
  const pending = runPodman(["ps", "-a", "--format", "{{.Names}}"]);
  const stdout = (child as unknown as { stdout: EventEmitter }).stdout;
  stdout.emit("data", Buffer.from("deep-task-1\n"));
  child.emit("exit", 0, null);
  const result = await pending;
  assert.deepEqual(result, { code: 0, stdout: "deep-task-1\n", stderr: "" });
  assert.deepEqual(spawned, [{ command: "podman", args: ["ps", "-a", "--format", "{{.Names}}"] }]);
});

test("makeProcessRun writes the input to stdin and ends it", async () => {
  const child = plainChild();
  const ends: string[] = [];
  const fakeSpawn: Spawner = () => {
    Object.assign(child, {
      stdin: {
        end: (data: string) => {
          ends.push(data);
        },
      },
    });
    return child as never;
  };
  const runPodman: RunPodman = makeProcessRun(fakeSpawn);
  const pending = runPodman(["exec", "-i", "c", "sh"], { input: "payload" });
  child.emit("exit", 3, null);
  const result = await pending;
  assert.deepEqual(result, { code: 3, stdout: "", stderr: "" });
  assert.deepEqual(ends, ["payload"]);
});

test("makeProcessRun reports a signalled process with a null exit code", async () => {
  const child = new EventEmitter();
  const runPodman: RunPodman = makeProcessRun(plainSpawn);
  const pending = runPodman(["run", "-d", "img"]);
  child.emit("exit", null, 9);
  assert.deepEqual(await pending, { code: null, stdout: "", stderr: "" });
});

test("makeProcessRun rejects when the process errors", async () => {
  const child = new EventEmitter();
  const runPodman: RunPodman = makeProcessRun(plainSpawn);
  const pending = runPodman(["rm", "-f", "c"]);
  const outcome = pending.then(
    () => "resolved",
    () => "rejected",
  );
  child.emit("error", new Error("ENOENT: podman"));
  assert.equal(await outcome, "rejected");
});
