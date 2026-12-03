/**
 * task.ts — the deep-task definition: task identity, the input/state/result
 * shapes, the durable documents, and the `run` phase that runs the machine.
 *
 * One deep task = one durable background task with a single phase `run`. Each
 * step is one worker run inside a throwaway container: the first invocation
 * spawns the container, clones the repo, installs what the repo pins, and
 * creates the worker conversation with its five tools. Each step submits one
 * prompt; the worker checkpoints findings and, when done, writes the report.
 * A written report is terminal `completed` (even at the ceiling); no report at
 * `maxSteps` is terminal `failed`. Teardown is always attempted, and its
 * errors are swallowed. `clampMaxSteps` keeps a submitted ceiling inside
 * 1..MAX_STEPS, and `decideNextStep` turns a finished step plus the report
 * snapshot into the commit decision.
 *
 * Determinism: nothing in this module touches podman, the filesystem, or the
 * network. The container boundary is the injected `ContainerDriver` and the
 * durable writes go through the runtime, so the whole phase is testable with
 * fakes. `createDeepTask` is the constructor seam: defaults wire the podman
 * driver and the env constants; specs inject a fake driver and fakes for all
 * the rest.
 */

import { type Context } from "@earendil-works/chord/context";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  configure,
  defineDoc,
  defineTask,
  type AgentChange,
  type ConversationId,
  type ModelRef,
  type RunningTask,
  type Task,
  type TaskId,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import type { ContainerDriver, ContainerInfo, RunPodman } from "./container.ts";
import { PodmanDriver } from "./container.ts";
import { DEFAULT_MODEL_ID, DEFAULT_PROVIDER_ID, readConstants } from "./constants.ts";
import { buildWorkerTools, type WorkerToolDeps } from "./worker-tools.ts";

/** Hard ceiling on worker steps: an unbounded loop is never reachable. */
export const MAX_STEPS = 100;

/** Stable id of the deep task in the durable registry. */
export const TASK_ID = "deep-task";

/** Tool rounds one worker step takes at most. */
export const MAX_WORKER_TURNS = 40;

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
  /** Container name of the job's throwaway container. */
  containerId?: string;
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
- When the brief is done, write the full report markdown with record_report and answer "report written". The report is the deliverable.
- If the step cannot finish everything, say what is still open and end the step. The next step continues from your findings.`;

/** One worker step's prompt: the brief, the step number, and the contract rules. */
export function stepPrompt(brief: string, stepNumber: number): string {
  return `Task brief: ${brief} — this is step ${stepNumber}. Do the work, record findings, and when finished write the report with record_report. Follow the brief step by step, do not improvise, do not expand the scope, and report when done.`;
}

/** Container-name-safe form of a job id: every non-alphanumeric becomes "-". */
export function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Wrap a value in single quotes for the shell, escaping any inner quote. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\\''")}`;
}

/**
 * The worker's agent change: its model, instructions, turn bound, and the
 * five tools bound to the job's container. The two document sinks write the
 * findings/report docs for this conversation through the runtime, so the
 * checkpoints are durable even if the container (or the host) dies.
 */
export function workerAgent(
  conversationId: ConversationId,
  jobId: string,
  runtime: TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>,
  context: Context,
  deps: DeepTaskDeps,
  container: ContainerInfo,
): AgentChange {
  const toolDeps: WorkerToolDeps = {
    driver: deps.driver,
    container,
    workspace: deps.workspace,
    writeFindings: async (text: string) => {
      await runtime.commit(async (tx) => {
        const findings = await tx.doc(FindingsDoc, conversationId);
        findings.jobId = jobId;
        findings.findings.push({ text, recordedAt: new Date(runtime.now()).toISOString() });
      }, context);
    },
    writeReport: async (markdown: string) => {
      await runtime.commit(async (tx) => {
        const report = await tx.doc(ReportDoc, conversationId);
        report.jobId = jobId;
        report.markdown = markdown;
        report.writtenAt = new Date(runtime.now()).toISOString();
      }, context);
    },
  };
  return {
    model: deps.model,
    instructions: WORKER_INSTRUCTIONS,
    maxTurns: MAX_WORKER_TURNS,
    tools: buildWorkerTools(toolDeps),
  };
}

/**
 * Create or reattach the worker conversation (task-owned), register its five
 * tools, record it on the jobs ledger, and checkpoint the worker id. Mirrors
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
    await (
      deps.configureFn ?? configure
    )(tx, created.id, workerAgent(created.id, input.jobId, runtime, context, deps, container));
    const jobs = await tx.doc(JobsDoc);
    const entry = jobs.jobs[input.jobId];
    if (entry !== undefined) entry.workerId = created.id;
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
): Promise<void> {
  if (containerName === null) return;
  try {
    await driver.teardown({ name: containerName, id: containerName });
  } catch {
    // Best-effort: a container that is already gone never turns into a task failure.
  }
}

type DeepTaskRuntime = TaskRuntime<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

/** Typed view of the deep-task definition. */
type DeepTaskDefinition = Task<DeepTaskInput, DeepTaskState, DeepTaskResult, object>;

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
  const worker = await runtime.conversation(workerId, context);
  if (worker === undefined) {
    await teardownBestEffort(deps.driver, checkpoint.containerId);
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
  const settled = await submission.wait(context);
  if (settled.status !== "done") {
    await teardownBestEffort(deps.driver, checkpoint.containerId);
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
  await teardownBestEffort(deps.driver, checkpoint.containerId);
  if (decision.outcome.status === "completed") {
    await runtime.commit(completedCommit(decision.outcome.report), context);
    return;
  }
  await runtime.commit(failedCommit(decision.outcome.error, null), context);
}

// ---------------------------------------------------------------------------
// Task construction (the constructor seam)

/** Everything `createDeepTask` wires: the container driver, layout, and model. */
export interface DeepTaskDeps {
  driver: ContainerDriver;
  /** Container image every task spawns from. */
  image: string;
  /** Workspace directory inside the container the repo is cloned into. */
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
        let checkpoint = task.state.checkpoint;
        let container: ContainerInfo;
        if (checkpoint.containerId === null) {
          const containerName = `${wired.containerPrefix}${sanitizeName(task.input.jobId)}`;
          container = await wired.driver.spawn(containerName, wired.image);
          await wired.driver.exec(
            container,
            `git clone ${shellQuote(task.input.repo)} ${wired.workspace}`,
          );
          await wired.driver.exec(
            container,
            `cd ${wired.workspace} && if [ -f package.json ]; then npm install; fi`,
          );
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
      await teardownBestEffort(wired.driver, task.state.checkpoint.containerId);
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

/** The default deep task: production wiring via `createDeepTask` defaults. */
export const DeepTask = createDeepTask();
