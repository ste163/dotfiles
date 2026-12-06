/**
 * task.ts — the deep-task definition: task identity, the input/state/result
 * shapes, the durable documents, and the `run` phase that runs the machine.
 *
 * One deep task = one durable background task with a single phase `run`. Each
 * step is one worker run inside a throwaway container: the first invocation
 * spawns the container, copies the repo's working tree in from the host, installs
 * what the repo pins, and creates the worker conversation. The five worker tools
 * come from the deep-task extension in the registry, and each call resolves the
 * job's container from the durable jobs ledger. Each step submits one
 * prompt; the worker checkpoints findings and, when done, writes the report.
 * A written report is terminal `completed` (even at the ceiling); no report at
 * `maxSteps` is terminal `failed`. Teardown is always attempted, and its
 * errors are swallowed. `clampMaxSteps` keeps a submitted ceiling inside
 * 1..MAX_STEPS, and `decideNextStep` turns a finished step plus the report
 * snapshot into the commit decision.
 *
 * No exit code is ever ignored: the copy and install execs are checked, and a
 * non-zero exit commits the job terminal `failed` with the code and the first
 * 500 stderr chars. No setup phase is ever open-ended either: the spawn, the
 * copy-in and the install each run under the hard `SETUP_PHASE_TIMEOUT_MS`
 * bound, so a rejection, a synchronous throw at the call site, and the bound
 * expiring all take the same route — a `phase=<name> ok=false
 * reason=<error|timeout>` log, best-effort teardown, and the terminal `failed`
 * commit through the run phase's own commit helper. A worker step is never
 * bounded by length: flowing work runs as long as it makes progress, and only
 * silence ends it — the stall watchdog follows the worker's `pi.live`
 * (generation partials and tool slots, kept fresh by the worker tools' heartbeat
 * while a call runs) and, after `STALL_TIMEOUT_MS` with no activity on either
 * channel, logs the stall and aborts the worker conversation, which settles the
 * generation unanswered so the step takes the failure path it already has. Its
 * watch and timers are unref'd and cleared when the submission settles.
 * Every lifecycle event (spawn, copy, install, step usage,
 * teardown) and every MCP tool call and worker tool execution streams through
 * the module-level logger seam (`setTaskLogger`/`taskLog`, the researcher's
 * pattern), so mcp.log is the debugger for a job.
 *
 * Repo acquisition is copy-in, never clone: the host working tree (`.git`
 * included, `node_modules` excluded) is tar-piped into the container, so a
 * private repo needs no credentials inside it and the host tree is never mutated.
 *
 * Determinism: nothing in this module touches podman, the filesystem, or the
 * network. The container boundary is the injected `ContainerDriver` and the
 * durable writes go through the runtime, so the whole phase is testable with
 * fakes. `createDeepTask` is the constructor seam: defaults wire the podman
 * driver and the env constants; specs inject a fake driver and fakes for all
 * the rest.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  LiveDoc,
  UsageDoc,
  type AgentChange,
  type ConversationId,
  type DocumentWatch,
  type LiveState,
  type ModelRef,
  type RunningTask,
  type SettledSubmissionRecord,
  type Task,
  type TaskId,
  type TaskRuntime,
  type ToolExecutionApi,
  type Tx,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { ContainerDriver, ContainerInfo, RunPodman } from "./container.ts";
import { PodmanDriver } from "./container.ts";
import {
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER_ID,
  PROGRESS_POLL_MS,
  SETUP_PHASE_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  readConstants,
} from "./constants.ts";
import { buildWorkerTools } from "./worker-tools.ts";

// ---------------------------------------------------------------------------
// Logging seam — production wires pi's MCP logging channel (see entry.ts), so
// every job/phase/tool event streams to ~/.pi/agent/mcp.log in real time. This
// is the engine's ONLY seam: mcp-tools.ts and worker-tools.ts log through it.

export type TaskLogger = (message: string) => void;

let taskLogger: TaskLogger | undefined;

/** Installs the logger; pass undefined to detach. Tests install a capture. */
export function setTaskLogger(logger: TaskLogger | undefined): void {
  taskLogger = logger;
}

/** The single log entry point; no-op until a logger is installed. */
export function taskLog(message: string): void {
  taskLogger?.(message);
}

/** First 500 chars of a stream with newlines flattened: one event, one log line. */
export function logSnippet(value: string): string {
  return value.slice(0, 500).replace(/\r?\n/g, " ");
}

// ---------------------------------------------------------------------------
// Usage reading (the researcher's pattern: sum the worker's UsageDoc buckets)

type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
};

function sumUsage(state: UsageState | undefined): UsageTotals {
  const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  for (const bucket of [state?.models, state?.tools]) {
    for (const usage of Object.values(bucket ?? {})) {
      totals.input += usage.input;
      totals.output += usage.output;
      totals.cacheRead += usage.cacheRead ?? 0;
      totals.cacheWrite += usage.cacheWrite ?? 0;
      totals.reasoning += typeof usage.reasoning === "number" ? usage.reasoning : 0;
    }
  }
  return totals;
}

/** Log one finished worker step: elapsed time plus the worker's token totals. */
async function logStepUsage(
  runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>,
  workerId: ConversationId,
  context: Context,
  jobId: string,
  stepNumber: number,
  elapsedMs: number,
  extra = "",
): Promise<void> {
  const usage = await runtime.snapshot(UsageDoc, workerId, context);
  const totals = sumUsage(usage);
  const suffix = extra === "" ? "" : ` ${extra}`;
  taskLog(
    `job=${jobId} phase=step:${stepNumber} elapsed_ms=${elapsedMs} tokens_in=${totals.input} tokens_out=${totals.output} reasoning=${totals.reasoning}${suffix}`,
  );
}

/** Hard ceiling on worker steps: an unbounded loop is never reachable. */
export const MAX_STEPS = 100;

/** Stable id of the deep task in the durable registry. */
export const TASK_ID = "deep-task";

export const DEFAULT_WORKER_MODEL: ModelRef = {
  provider: DEFAULT_PROVIDER_ID,
  modelId: DEFAULT_MODEL_ID,
};

export interface DeepTaskInput {
  jobId: string;
  brief: string;
  repo: string;
  maxSteps: number;
}

/**
 * Force a submitted ceiling into 1..MAX_STEPS. Anything non-finite, below 1,
 * or above MAX_STEPS becomes MAX_STEPS; a fractional value in range is floored
 * to a whole number; an in-range whole number passes through untouched.
 */
export function clampMaxSteps(input: DeepTaskInput): DeepTaskInput {
  const raw = input.maxSteps;
  const floored = Number.isFinite(raw) ? Math.floor(raw) : MAX_STEPS;
  const clamped = floored < 1 || floored > MAX_STEPS ? MAX_STEPS : floored;
  return { ...input, maxSteps: clamped };
}

export interface DeepTaskState {
  phase: "run";
  /** Steps completed so far; the first step runs at step 0. */
  step: number;
  /** Worker conversation id, recorded when the worker is created. */
  workerId: number | null;
  /** Container name/id of the task's throwaway container. */
  containerId: string | null;
}

export interface DeepTaskResult {
  outcome: "completed" | "failed";
  report: string | null;
  error: string | null;
}

/** Commit decision for one finished step. */
export type StepDecision =
  | { status: "running"; checkpoint: DeepTaskState }
  | { status: "terminal"; outcome: { status: "completed"; report: string } }
  | { status: "terminal"; outcome: { status: "failed"; error: string } };

/**
 * Decide the next commit from a finished step and the report snapshot:
 * a report always wins (terminal `completed`, even at the ceiling); no report
 * at the ceiling is terminal `failed`; otherwise the next step runs.
 */
export function decideNextStep(
  state: DeepTaskState,
  report: string | null,
  maxSteps: number,
): StepDecision {
  if (report !== null) {
    return { status: "terminal", outcome: { status: "completed", report } };
  }
  if (state.step >= maxSteps) {
    return {
      status: "terminal",
      outcome: { status: "failed", error: `no report after ${maxSteps} steps` },
    };
  }
  return {
    status: "running",
    checkpoint: {
      phase: "run",
      step: state.step + 1,
      workerId: state.workerId,
      containerId: state.containerId,
    },
  };
}

// ---------------------------------------------------------------------------
// Durable documents (the researcher's pattern: conversation-scoped latest
// docs, one job per worker conversation; the report IS the deliverable).

export type FindingEntry = {
  text: string;
  recordedAt: string;
};

export type FindingsState = {
  jobId: string;
  findings: FindingEntry[];
};

export type ReportState = {
  jobId: string;
  markdown: string;
  /** Empty until `record_report` writes the deliverable. */
  writtenAt: string;
};

export type JobEntry = {
  /** Underlying numeric task id; cast to TaskId when used. */
  taskId: number;
  brief: string;
  repo: string;
  createdAt: number;
  /** Underlying numeric conversation id; cast to ConversationId when used. */
  workerId?: number;
  /** Container name of the job's throwaway container; "" until the worker is created. */
  containerName: string;
};

export type JobsState = {
  jobs: Record<string, JobEntry>;
};

export const JobsDoc = defineDoc<JobsState>({
  kind: "deep-task.jobs",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

export const FindingsDoc = defineDoc<FindingsState>({
  kind: "deep-task.findings",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ jobId: "", findings: [] }),
  checkpointWhen: () => true,
});

export const ReportDoc = defineDoc<ReportState>({
  kind: "deep-task.report",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ jobId: "", markdown: "", writtenAt: "" }),
  checkpointWhen: () => true,
});

// ---------------------------------------------------------------------------
// Worker instructions and prompts (pure, testable)

export const WORKER_INSTRUCTIONS = `You are a deep-task worker running inside a throwaway container.

Hard rules:
- You receive a task brief and a step number. Follow the brief step by step. Do not improvise. Do not expand the scope.
- Every command runs in the container through run_command. read_file and write_file stay workspace-relative.
- Checkpoint what you learn with record_findings as you go, in your own words; never dump raw command output.
- The report's shape is fixed by "Report format" below and is not negotiable: at most the two sections it allows, and never anything from its FORBIDDEN list.
- When the brief is done, write the full report markdown with record_report and answer "report written". The report is the deliverable.
- Write one report, at the end. Never invent results: report exactly what you did and what you saw, and report failures honestly.
- If the step cannot finish everything, say what is still open and end the step. The next step continues from your findings.

Report format:
- The report is the deliverable and nothing else: the code you produced, or the answer you found. It carries no history and no process.
- The report has AT MOST two sections, and no others: "Changed files" and a findings summary. Never add any other heading.
- "Changed files" is REQUIRED whenever the task created or modified any file. For each file give its path, a one-line description of what changed, and that file's full final contents inline in a fenced code block. Cap each file at about 20KB of contents; past the cap, give the path, the note "contents exceed the 20KB cap", and stop that file's block.
- Findings summary: the result in one to three sentences. Use it for a task that only investigated (what you found, where, what it means), and use it as the only section when no file changed.
- FORBIDDEN in the report, always, unless the brief explicitly asks for it: git history; branch listings; commit hashes; commit narration; merge details; remote refs, remote names, and ref listings; "Supporting evidence" sections; "Tool quirk observed" notes; step-by-step process journals; environment narration (container, image, tool names, versions, working paths). The report answers the brief; it never recounts how you got there.
- If a git command's output is what the brief asks for, state the ANSWER in one sentence and nothing more: no logs, no listings, no ref names, no raw command output.`;

/** One worker step's prompt: the brief, the step number, and the contract rules. */
export function stepPrompt(brief: string, stepNumber: number): string {
  return `Task brief: ${brief} — this is step ${stepNumber}. Do the work, record findings, and when finished write the report with record_report. Follow the brief step by step, do not improvise, do not expand the scope, and report when done.`;
}

/** Container-name-safe form of a job id: every non-alphanumeric becomes "-". */
export function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The worker's agent change: its model and instructions. The worker has no
 * turn limit: maxTurns is deliberately omitted, and an unset maxTurns means
 * unlimited in pi-durable. Silence is governed by the stall watchdog, which is
 * the only governance on a worker step. The five worker tools come from the
 * deep-task extension installed in the registry, and each call resolves its
 * own container from the durable jobs ledger, so nothing job-specific is
 * baked into the conversation's agent.
 */
export function workerAgent(
  _conversationId: ConversationId,
  _jobId: string,
  _runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>,
  _context: Context,
  deps: DeepTaskDeps,
  _container: ContainerInfo,
): AgentChange {
  return {
    model: deps.model,
    instructions: WORKER_INSTRUCTIONS,
  };
}

/**
 * Create or reattach the worker conversation (task-owned), record it and its
 * container on the jobs ledger, and checkpoint the worker id. Mirrors
 * the researcher's `createWorker`.
 */
export async function createWorker(
  runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>,
  taskId: TaskId<DeepTaskResult>,
  input: DeepTaskInput,
  context: Context,
  deps: DeepTaskDeps,
  container: ContainerInfo,
): Promise<ConversationId> {
  let workerId: ConversationId | undefined;
  await runtime.commit(async (tx) => {
    const existing = (await tx.scanConversations({ ownerTaskId: taskId }, 1)).items[0];
    if (existing !== undefined) {
      workerId = existing.id;
      return undefined;
    }
    const created = await tx.createConversation({
      ownership: { kind: "task", taskId },
    });
    await (deps.configureFn ?? configure)(
      tx,
      created.id,
      workerAgent(created.id, input.jobId, runtime, context, deps, container),
    );
    const jobs = await tx.doc(JobsDoc);
    const entry = jobs.jobs[input.jobId];
    if (entry !== undefined) {
      entry.workerId = created.id;
      entry.containerName = container.name;
    }
    workerId = created.id;
    return {
      status: "running",
      checkpoint: { phase: "run", step: 0, workerId: created.id, containerId: container.name },
    };
  }, context);
  if (workerId === undefined) {
    throw new Error("worker creation did not commit");
  }
  return workerId;
}

// ---------------------------------------------------------------------------
// The run phase

/** Commit a terminal `completed`: the report is the deliverable. */
function completedCommit(report: string) {
  return () => ({
    status: "terminal" as const,
    outcome: {
      status: "completed" as const,
      result: { outcome: "completed" as const, report, error: null },
    },
  });
}

/** Commit a terminal `failed` with a job-visible error. */
function failedCommit(error: string, report: string | null) {
  return () => ({
    status: "terminal" as const,
    outcome: {
      status: "failed" as const,
      error: { message: error },
      result: { outcome: "failed" as const, report, error },
    },
  });
}

/** Teardown is always attempted, and a container that refuses is not a failure. */
async function teardownBestEffort(
  driver: ContainerDriver,
  containerName: string | null,
  jobId: string,
): Promise<void> {
  if (containerName === null) return;
  const started = Date.now();
  try {
    await driver.teardown({ name: containerName, id: containerName });
  } catch {
    // Best-effort: a container that is already gone never turns into a task failure.
  }
  taskLog(`job=${jobId} phase=teardown container=${containerName} ms=${Date.now() - started}`);
}

type DeepTaskRuntime = TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

// ---------------------------------------------------------------------------
// Setup-phase bound (a container setup call is never an open-ended await)

/** A container setup call of a fresh container, in run order. */
type SetupPhase = "spawn" | "copy" | "install";

/** A setup phase that ran past `SETUP_PHASE_TIMEOUT_MS`. */
class SetupTimeoutError extends Error {
  constructor(ms: number) {
    super(`setup phase timed out after ${ms} ms`);
    this.name = "SetupTimeoutError";
  }
}

/**
 * Await `work` under a hard wall-clock bound. The timer is cleared the moment
 * `work` settles, so no handle is left behind, and `work`'s handlers attach
 * immediately, so a value or a rejection arriving after the bound is observed
 * and never becomes an unhandled rejection. `work` is a thunk, so a synchronous
 * throw at the call site rejects exactly like an async one does.
 */
async function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new SetupTimeoutError(ms)), ms);
      timer.unref();
      work().then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
  }
}

/** One log-safe reason for a setup failure: the bound, or the rejection's message. */
function failureReason(error: unknown): string {
  if (error instanceof SetupTimeoutError) return "timeout";
  const message = error instanceof Error ? error.message : String(error);
  return logSnippet(message === "" ? "unknown error" : message);
}

/** The rejection's stderr, when the failure carries one; "" when it does not. */
function failureStderr(error: unknown): string {
  if (typeof error === "object" && error !== null && "stderr" in error) {
    const stderr = error.stderr;
    return typeof stderr === "string" && stderr !== "" ? logSnippet(stderr) : "";
  }
  return "";
}

/** What the setup runner of one run invocation needs: the job, its container, its seams. */
interface SetupPhaseEnv {
  jobId: string;
  containerName: string;
  driver: ContainerDriver;
  runtime: DeepTaskRuntime;
  context: Context;
}

/** Run one named setup call under the bound, reporting `undefined` when the job was settled. */
type SetupPhaseCall = <T>(name: SetupPhase, work: () => Promise<T>) => Promise<T | undefined>;

/**
 * Build the setup-phase runner of one fresh container: every container setup
 * call of the run phase goes through it, so no failure mode of the setup block
 * can leave the invocation awaiting with no log line and the job stuck at
 * step 0. `work` runs under `SETUP_PHASE_TIMEOUT_MS`, and whatever stops it
 * from finishing — a rejection, a synchronous throw at the call site, or the
 * bound expiring — takes the one route: a `phase=<name> ok=false
 * reason=<error|timeout>` log (with the stderr snippet when the failure
 * carries one), best-effort teardown, and the terminal `failed` commit through
 * the run phase's own commit helper, which settles the task from the
 * invocation context. The teardown is bounded too: a podman that stopped
 * answering must never be able to block the commit the job settles with.
 *
 * Returns `work`'s value, or `undefined` when the job was settled above and the
 * caller must return.
 */
function setupRunner(env: SetupPhaseEnv): SetupPhaseCall {
  return async <T>(name: SetupPhase, work: () => Promise<T>): Promise<T | undefined> => {
    const started = Date.now();
    try {
      return await withTimeout(work, SETUP_PHASE_TIMEOUT_MS);
    } catch (error) {
      const timedOut = error instanceof SetupTimeoutError;
      const reason = failureReason(error);
      const stderr = failureStderr(error);
      taskLog(
        `job=${env.jobId} phase=${name} ok=false reason=${reason} ms=${Date.now() - started}${stderr === "" ? "" : ` stderr=${stderr}`}`,
      );
      await withTimeout(
        () => teardownBestEffort(env.driver, env.containerName, env.jobId),
        SETUP_PHASE_TIMEOUT_MS,
      ).catch(() => undefined);
      const errorText = timedOut
        ? `${name} timed out after ${SETUP_PHASE_TIMEOUT_MS / 60000} minutes`
        : `${name} failed: ${reason}`;
      await env.runtime.commit(failedCommit(errorText, null), env.context);
      return undefined;
    }
  };
}

/** Typed view of the deep-task definition. */
type DeepTaskDefinition = Task<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

/**
 * Wait out one placed submission with the step's stall watchdog armed, and
 * disarm the watchdog on every route the wait takes: the settlement, a
 * rejection, and the abort the watchdog itself fires.
 */
async function waitForSubmission(
  submission: { wait(context: Context): Promise<SettledSubmissionRecord> },
  context: Context,
  stopWatchdog: () => void,
): Promise<SettledSubmissionRecord> {
  try {
    return await submission.wait(context);
  } finally {
    stopWatchdog();
  }
}

/** Run one worker step and commit the decision the report snapshot gives. */
async function runStep(
  task: RunningTask<DeepTaskInput, DeepTaskState, DeepTaskResult>,
  runtime: DeepTaskRuntime,
  context: Context,
  deps: DeepTaskDeps,
  workerId: ConversationId,
  checkpoint: DeepTaskState,
): Promise<void> {
  const stepNumber = checkpoint.step + 1;
  const started = Date.now();
  const worker = await runtime.conversation(workerId, context);
  if (worker === undefined) {
    await teardownBestEffort(deps.driver, checkpoint.containerId, task.input.jobId);
    await runtime.commit(failedCommit(`worker conversation ${workerId} is missing`, null), context);
    return;
  }
  const submission = await worker.submit(
    {
      type: "input",
      content: stepPrompt(task.input.brief, stepNumber),
      requestId: `job:${task.input.jobId}:step:${stepNumber}`,
    },
    context,
  );
  // Armed on the placed submission: from here the step is bounded by silence
  // alone, and disarmed the moment the submission settles.
  const stopWatchdog = armStallWatchdog({
    jobId: task.input.jobId,
    stepNumber,
    runtime,
    workerId,
    context,
  });
  const settled = await waitForSubmission(submission, context, stopWatchdog);
  await logStepUsage(
    runtime,
    workerId,
    context,
    task.input.jobId,
    stepNumber,
    Date.now() - started,
  );
  if (settled.status !== "done") {
    await teardownBestEffort(deps.driver, checkpoint.containerId, task.input.jobId);
    await runtime.commit(
      failedCommit(`step ${stepNumber} failed: ${settled.status}`, null),
      context,
    );
    return;
  }
  const report = await runtime.snapshot(ReportDoc, workerId, context);
  const reportMarkdown = report === undefined || report.writtenAt === "" ? null : report.markdown;
  const decision = decideNextStep(checkpoint, reportMarkdown, task.input.maxSteps);
  if (decision.status === "running") {
    await runtime.commit(() => ({ status: "running", checkpoint: decision.checkpoint }), context);
    return;
  }
  await teardownBestEffort(deps.driver, checkpoint.containerId, task.input.jobId);
  if (decision.outcome.status === "completed") {
    await runtime.commit(completedCommit(decision.outcome.report), context);
    return;
  }
  await runtime.commit(failedCommit(decision.outcome.error, null), context);
}

// ---------------------------------------------------------------------------
// Stall watchdog (silence is the wedge; flowing work is never bounded)

/** What the watchdog of one submitted step acts on: the job, the step, its seams. */
interface StallWatchdogEnv {
  jobId: string;
  stepNumber: number;
  runtime: DeepTaskRuntime;
  workerId: ConversationId;
  context: Context;
}

/**
 * The liveness signature of one `pi.live` snapshot: the two channels a working
 * step moves. A streaming model answer changes `generation.message`; the tool
 * round of the current answer changes `tools` — and the worker tools' heartbeat
 * refreshes their slot's `details` while a call runs, so a long container exec
 * moves the channel too. Two snapshots with the same signature are silence.
 */
function livenessSignature(live: LiveState | undefined): string {
  if (live === undefined) return "";
  return JSON.stringify([live.generation?.message ?? null, live.tools ?? null]);
}

/**
 * Arm the stall watchdog of one submitted step; returns its disarm function.
 *
 * The bound is on silence, never on length: a step that streams partials, or
 * whose tool calls run, runs as long as it takes. The watchdog follows the
 * worker conversation's `pi.live` through the invocation-bound
 * `runtime.watchDoc` watch, and every change on either channel resets the
 * window. `PROGRESS_POLL_MS` is how often it compares the silence against
 * `STALL_TIMEOUT_MS`, so a wedge is caught within seconds of crossing the
 * boundary rather than one window later.
 *
 * On the boundary it logs the stall and aborts the worker conversation
 * unawaited: `Conversation.abort()` resolves only once the scope is idle, which
 * is the wedged work itself, so awaiting it here would be the same wedge. The
 * abort is admitted on the invocation-bound handle, so its walk goes down from
 * the worker conversation and never enters the deep task's own invocation, and
 * `{ background: true }` is what lets it mark the worker's background run task.
 * The generation then settles unanswered and the step takes the failure path it
 * already has.
 *
 * Every handle is unref'd, so a watchdog never keeps the process alive; every
 * watchdog failure (a missing `watchDoc` on an injected runtime, a watch that
 * fails, an abort that rejects) is logged and swallowed, never thrown at the
 * step. The watch and the timer are closed by the disarm function when the
 * submission settles normally.
 */
function armStallWatchdog(env: StallWatchdogEnv): () => void {
  let stopped = false;
  let lastActivityMs = env.runtime.now();
  let signature = "";
  let watch: DocumentWatch<LiveState> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const closeWatch = (): void => {
    const handle = watch;
    watch = undefined;
    if (handle === undefined) return;
    // `stop()` is idempotent; a watch that refuses to close is not the step's problem.
    handle.stop().catch(() => undefined);
  };

  const fireStall = (): void => {
    taskLog(
      `job=${env.jobId} phase=step:${env.stepNumber} stall=true reason="no model or tool activity for ${String(STALL_TIMEOUT_MS / 60000)} minutes"`,
    );
    void env.runtime
      .conversation(env.workerId, env.context)
      .then((worker) => worker?.abort(env.context, { background: true }))
      .catch(() => undefined);
  };

  const check = (): void => {
    if (stopped) return;
    if (env.runtime.now() - lastActivityMs >= STALL_TIMEOUT_MS) {
      // Fires once: the step is on its way out through the abort's failure path.
      stopped = true;
      closeWatch();
      fireStall();
      return;
    }
    timer = setTimeout(check, PROGRESS_POLL_MS);
    timer.unref();
  };

  timer = setTimeout(check, PROGRESS_POLL_MS);
  timer.unref();

  void (async () => {
    try {
      const handle = await env.runtime.watchDoc(LiveDoc, env.workerId, env.context);
      if (stopped) {
        if (handle !== undefined) handle.stop().catch(() => undefined);
        return;
      }
      watch = handle;
      signature = livenessSignature(handle?.value);
      handle?.start(async (call) => {
        // A listener that throws ends the watch, so nothing here may escape.
        try {
          if (stopped || call.kind !== "value") return;
          const next = livenessSignature(call.value);
          if (next === signature) return;
          signature = next;
          lastActivityMs = env.runtime.now();
        } catch {
          // A snapshot that cannot be read is not a reason to end the watchdog.
        }
      });
    } catch (error) {
      // No liveness channel: the watchdog still bounds pure silence from arming,
      // and a missing watch is never a reason to fail the step.
      taskLog(
        `job=${env.jobId} phase=step:${env.stepNumber} watchdog=false reason=${failureReason(error)}`,
      );
    }
  })();

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    closeWatch();
  };
}

// ---------------------------------------------------------------------------
// Task construction (the constructor seam)

/** Everything `createDeepTask` wires: the container driver, layout, and model. */
export interface DeepTaskDeps {
  driver: ContainerDriver;
  /** Container image every task spawns from. */
  image: string;
  /** Workspace directory inside the container the repo's working tree is copied into. */
  workspace: string;
  /** Name prefix for the job's throwaway container. */
  containerPrefix: string;
  /** Model the worker conversation runs on. */
  model: ModelRef;
  /** Agent-configuration seam applied to the worker conversation; defaults to `configure`. */
  configureFn?: (tx: Tx, conversationId: ConversationId, change: AgentChange) => Promise<void>;
}

/**
 * Build the deep task over injected deps. Defaults wire the podman driver and
 * the env constants, so production needs no wiring; specs inject a fake
 * driver and fake layout. Nothing here runs podman, fs, or network.
 */
export function createDeepTask(deps: Partial<DeepTaskDeps> = {}): DeepTaskDefinition {
  const constants = readConstants();
  const wired: DeepTaskDeps = {
    driver: deps.driver ?? new PodmanDriver(makeProcessRun()),
    image: deps.image ?? constants.taskImage,
    workspace: deps.workspace ?? constants.workspace,
    containerPrefix: deps.containerPrefix ?? constants.containerPrefix,
    model: deps.model ?? DEFAULT_WORKER_MODEL,
  };
  return defineTask<DeepTaskInput, DeepTaskState, DeepTaskResult>({
    name: TASK_ID,
    version: 1,
    initial: () => ({ phase: "run", step: 0, workerId: null, containerId: null }),
    phases: {
      async run(task, runtime, context) {
        const jobId = task.input.jobId;
        let checkpoint = task.state.checkpoint;
        let container: ContainerInfo;
        if (checkpoint.containerId === null) {
          const containerName = `${wired.containerPrefix}${sanitizeName(jobId)}`;
          const setup = setupRunner({
            jobId,
            containerName,
            driver: wired.driver,
            runtime,
            context,
          });

          const spawnStart = Date.now();
          const spawned = await setup("spawn", () =>
            wired.driver.spawn(containerName, wired.image),
          );
          if (spawned === undefined) return;
          container = spawned;
          taskLog(
            `job=${jobId} phase=spawn container=${container.name} ms=${Date.now() - spawnStart}`,
          );

          const copyStart = Date.now();
          const copy = await setup("copy", () =>
            wired.driver.copyTree(container, task.input.repo, wired.workspace),
          );
          if (copy === undefined) return;
          if (copy.exitCode !== 0) {
            const stderr = logSnippet(copy.stderr);
            taskLog(`job=${jobId} phase=copy ok=false exit=${copy.exitCode} stderr=${stderr}`);
            await teardownBestEffort(wired.driver, containerName, jobId);
            await runtime.commit(
              failedCommit(`copy failed: exit ${copy.exitCode}: ${stderr}`, null),
              context,
            );
            return;
          }
          taskLog(`job=${jobId} phase=copy ok=true ms=${Date.now() - copyStart}`);

          const installStart = Date.now();
          const install = await setup("install", () =>
            wired.driver.exec(
              container,
              `cd ${wired.workspace} && if [ -f package.json ]; then npm install; fi`,
            ),
          );
          if (install === undefined) return;
          if (install.exitCode !== 0) {
            const stderr = logSnippet(install.stderr);
            taskLog(
              `job=${jobId} phase=install ok=false exit=${install.exitCode} stderr=${stderr}`,
            );
            await teardownBestEffort(wired.driver, containerName, jobId);
            await runtime.commit(
              failedCommit(`install failed: exit ${install.exitCode}: ${stderr}`, null),
              context,
            );
            return;
          }
          taskLog(`job=${jobId} phase=install ok=true ms=${Date.now() - installStart}`);

          await runtime.commit(
            () => ({
              status: "running" as const,
              checkpoint: { ...checkpoint, containerId: containerName },
            }),
            context,
          );
          checkpoint = { ...checkpoint, containerId: containerName };
        } else {
          container = { name: checkpoint.containerId, id: checkpoint.containerId };
        }
        const workerId: ConversationId =
          checkpoint.workerId === null
            ? await createWorker(runtime, task.id, task.input, context, wired, container)
            : castConversationId(checkpoint.workerId);
        await runStep(task, runtime, context, wired, workerId, checkpoint);
      },
    },

    async abort(task, runtime, context) {
      await teardownBestEffort(wired.driver, task.state.checkpoint.containerId, task.input.jobId);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

// ---------------------------------------------------------------------------
// Production podman CLI seam (process I/O only; the phase never touches it).

/** Minimal `spawn` shape the podman CLI runner uses, injectable for specs. */
export type Spawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions & { stdio: ["ignore", "pipe", "pipe"] },
) => ChildProcess;

/** Session-ids are plain numbers in stored state; the cast is the researcher's pattern. */
function castConversationId(id: number): ConversationId {
  // SAFETY: durable state stores the conversation id as a plain number minted by
  // tx.createConversation; ConversationId is an opaque branded number over that same value.
  return id as unknown as ConversationId;
}

/** The podman CLI over real child processes; the driver's `RunPodman`. */
export function makeProcessRun(spawnFn: Spawner = spawn): RunPodman {
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawnFn("podman", args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code: number | null) => {
        resolve({ code, stdout, stderr });
      });
      const input = options?.input;
      if (input !== undefined && child.stdin !== null && child.stdin !== undefined) {
        child.stdin.end(input);
      }
    });
}

// ---------------------------------------------------------------------------
// The extension the harness installs (the researcher's pattern: one named
// extension bundling the durable pieces, installed into the registry so the
// engine can resolve the task by name).

/**
 * The ledger record of the job one worker conversation runs, as `[jobId, entry]`:
 * the jobs ledger keys entries by job id, and the worker conversation is the
 * only handle a registry-level tool has on its own job.
 */
async function jobRecordFor(api: ToolExecutionApi): Promise<[string, JobEntry] | undefined> {
  const jobs = await api.snapshot(JobsDoc, BACKGROUND_CONTEXT);
  if (jobs === undefined) return undefined;
  const entries: [string, JobEntry][] = Object.entries(jobs.jobs);
  return entries.find(([, entry]) => entry.workerId === api.conversationId);
}

/**
 * The deep-task extension: the task definition plus the five worker tools,
 * installed into the registry so the engine resolves the task by name and the
 * worker conversation loads the tools from the registry. The durable documents
 * are module-level `defineDoc` constants read and written through the
 * transaction runtime, so they need no registry registration (the researcher's
 * pattern). The tools are registry-level, so they bind no job at construction:
 * each call finds its own job in the ledger by the calling worker conversation
 * and runs in that job's container, and the two record tools commit through the
 * execution api, so the checkpoints are durable even if the container dies.
 */
export function deepTaskExtension(deps: { driver: ContainerDriver }) {
  const constants = readConstants();
  return defineExtension({
    name: "deep-task",
    tools: buildWorkerTools({
      driver: deps.driver,
      workspace: constants.workspace,
      resolveContainer: async (api) => {
        const record = await jobRecordFor(api);
        if (record === undefined) {
          throw new Error(`no deep-task job for worker conversation ${String(api.conversationId)}`);
        }
        const containerName = record[1].containerName;
        return { name: containerName, id: containerName };
      },
      writeFindings: async (api, text) => {
        const record = await jobRecordFor(api);
        await api.commit(async (tx) => {
          const findings = await tx.doc(FindingsDoc, api.conversationId);
          if (record !== undefined) findings.jobId = record[0];
          findings.findings.push({ text, recordedAt: new Date(api.now()).toISOString() });
        }, BACKGROUND_CONTEXT);
      },
      writeReport: async (api, markdown) => {
        const record = await jobRecordFor(api);
        await api.commit(async (tx) => {
          const report = await tx.doc(ReportDoc, api.conversationId);
          if (record !== undefined) report.jobId = record[0];
          report.markdown = markdown;
          report.writtenAt = new Date(api.now()).toISOString();
        }, BACKGROUND_CONTEXT);
      },
    }),
    tasks: [DeepTask],
  });
}

/** The default deep task: production wiring via `createDeepTask` defaults. */
export const DeepTask = createDeepTask();
