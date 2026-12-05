/**
 * mcp-tools.ts — the MCP tools pi calls: task_submit, task_status,
 * task_report, task_abort. task_submit fires a background DeepTask and returns
 * its job id immediately; the engine churns in its throwaway container while pi
 * keeps working, and the other three tools read the job back across sessions.
 *
 * Non-blocking by design (unlike the researcher's blocking submit): a submit
 * only proves the model endpoint answers, checks the repo path is a real local
 * directory, records the job, and arms the scheduler. Nothing here touches
 * podman or the network beyond the TCP liveness probe, which is injected; the
 * filesystem use is the read-only `statSync` repo-path check and the injected
 * force-settle seam of task_abort (force-settle.ts), the one durable write the
 * tools make. Every tool call logs one line through the task.ts logger seam
 * (`taskLog`), so mcp.log records each job.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { DEFAULT_ABORT_GRACE_MS, readConstants } from "./constants.ts";
import { deepTaskDbPath, ensureRootConversation, makeProbe, type ProbeFn } from "./harness.ts";
import {
  ABORT_FORCE_REASON,
  makeForceSettle,
  openNodeSettleDb,
  type ForceSettleTask,
} from "./force-settle.ts";
import {
  clampMaxSteps,
  DeepTask,
  JobsDoc,
  ReportDoc,
  taskLog,
  type DeepTaskResult,
} from "./task.ts";

// ---------------------------------------------------------------------------
// Deps (injected so specs drive every path; defaults wire the real probe)

export interface DeepTaskToolsDeps {
  harness: Harness;
  /** Model-endpoint liveness probe; production is the TCP probe from harness.ts. */
  probe: ProbeFn;
  uuid: () => string;
  now: () => number;
  /**
   * Bound on each await inside task_abort: `abortTask()` joins the task's
   * active run invocation and `Conversation.abort()` resolves only once the
   * whole scope is idle, so a wedged run blocks behind both. The abort bounds
   * them and settles the job itself.
   */
  abortGraceMs: number;
  /** Settle one task id terminal in the durable database; see force-settle.ts. */
  forceSettle: ForceSettleTask;
}

/** Production defaults: real TCP probe, randomUUID, Date.now, force-settle on the durable DB. */
export function deepTaskToolsDefaults(
  harness: Harness,
  dbPath: string = deepTaskDbPath(homedir()),
): DeepTaskToolsDeps {
  return {
    harness,
    probe: makeProbe(),
    uuid: () => randomUUID(),
    now: () => Date.now(),
    abortGraceMs: DEFAULT_ABORT_GRACE_MS,
    forceSettle: makeForceSettle({
      dbPath,
      reason: ABORT_FORCE_REASON,
      now: () => Date.now(),
      open: openNodeSettleDb,
    }),
  };
}

// ---------------------------------------------------------------------------
// Status wording (pure, testable)

/** The stored task state, read as plain JSON: the researcher's cast pattern. */
type TaskStateView = {
  status: string;
  checkpoint?: { step?: number; workerId?: number | null; containerId?: string | null };
  outcome?: { status: string; error?: { message?: string }; reason?: string };
};

type OutcomeView = NonNullable<TaskStateView["outcome"]>;

/** One MCP tool result carrying `text` as its only content item. */
function toolText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/**
 * True when `path` exists on this machine and is a directory. A path the host
 * cannot stat (missing, unreadable parent) counts as absent: a missing
 * directory is exactly what submit refuses.
 */
function isLocalDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Live-state wording: the step count of the last checkpoint. */
export function describePhase(status: string, step: number | undefined): string {
  if (status === "terminal") return "done";
  return `running: step ${step ?? 0}`;
}

/** Terminal wording: done, `failed: <reason>`, or aborted. */
export function describeOutcome(outcome: OutcomeView | undefined): string {
  switch (outcome?.status) {
    case "completed":
      return "done";
    case "failed":
      return `failed: ${outcome?.error?.message ?? "unknown error"}`;
    case "aborted":
      return outcome?.reason === undefined ? "aborted" : `aborted: ${outcome.reason}`;
    default:
      return `failed: ${outcome?.reason ?? outcome?.status ?? "unknown error"}`;
  }
}

// ---------------------------------------------------------------------------
// Bounded await (task_abort never blocks on wedged engine work)

/** Outcome of the bounded worker-conversation abort. */
type WorkerAbortPhase = "none" | "missing" | "requested" | "grace_expired";

/**
 * Resolve with `work`'s value, or with `timeoutValue` once `graceMs` passes.
 * Handlers attach to `work` immediately, so a value arriving after the grace,
 * or a rejection of work the abort already settled, is observed and never
 * becomes an unhandled rejection of the process.
 */
export function withGrace<T>(work: Promise<T>, graceMs: number, timeoutValue: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(timeoutValue), graceMs);
    // Symmetric with task.ts's `withTimeout`: the grace timer is unref'd, so a
    // bounded await never holds the event loop open, and it is cleared on every
    // settlement below.
    timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// The tools

export function registerDeepTaskTools(server: McpServer, deps: DeepTaskToolsDeps): void {
  const now = deps.now;
  const uuid = deps.uuid;

  server.registerTool(
    "task_submit",
    {
      title: "Start deep task",
      description:
        "Start a durable background deep task on a brief in a local repo path and return its job id immediately. Nothing blocks: the worker runs step by step in its own container (the local working tree is copied into it) while pi keeps working. Poll with task_status and collect the deliverable with task_report.",
      inputSchema: {
        brief: z.string().describe("What to build or investigate"),
        repo: z
          .string()
          .describe(
            "Absolute path to a local directory on the machine running this server; copied into the throwaway container (node_modules excluded, .git kept)",
          ),
        maxSteps: z
          .number()
          .int()
          .min(1)
          .default(100)
          .describe("Ceiling on worker steps; the job fails without a report at the ceiling"),
      },
    },
    async ({ brief, repo, maxSteps }) => {
      const constants = readConstants();
      const jobId = uuid();
      // A dead model endpoint fails the submit before any job exists: no task,
      // no container, nothing to clean up.
      const probeStart = now();
      const probe = await deps.probe(
        constants.probeHost,
        constants.probePort,
        constants.probeTimeoutMs,
      );
      const probeMs = now() - probeStart;
      if (!probe.ok) {
        taskLog(
          `job=${jobId} phase=submit ok=false probe_ms=${probeMs} host=${constants.probeHost} port=${constants.probePort} error=${probe.error ?? "probe failed"}`,
        );
        return toolText(
          `deep task model unreachable at ${constants.probeHost}:${constants.probePort}: ${probe.error ?? "probe failed"}`,
        );
      }
      const input = clampMaxSteps({ jobId, brief, repo, maxSteps });
      // The container is filled by copying this host directory, so it has to be
      // one: refuse before any task, job record, or container exists.
      if (!isLocalDirectory(repo)) {
        taskLog(`job=${jobId} phase=submit ok=false reason=bad_repo`);
        return toolText(`repo path does not exist or is not a directory: ${repo}`);
      }
      let taskId = 0;
      // The task is owned by the root conversation; ensure it exists so a
      // fresh database does not reject the submit.
      await ensureRootConversation(deps.harness);
      await deps.harness.commit(async (tx) => {
        const created = await tx.createTask(DeepTask, input, {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        });
        taskId = created;
        const jobs = await tx.doc(JobsDoc);
        // containerName is the "" placeholder: createWorker records the spawned
        // container's name on the entry when the worker conversation is created.
        jobs.jobs[jobId] = { taskId: created, brief, repo, createdAt: now(), containerName: "" };
      }, BACKGROUND_CONTEXT);

      // Arm the scheduler: a newly created background task stays pending until
      // resume() wakes it. Boot deliberately never resumes (see entry.ts).
      deps.harness.resume();
      taskLog(
        `job=${jobId} phase=submit ok=true probe_ms=${probeMs} task_id=${taskId} max_steps=${input.maxSteps}`,
      );
      return toolText(`Job ${jobId} started: ${brief} (max ${input.maxSteps} steps)`);
    },
  );

  server.registerTool(
    "task_status",
    {
      title: "Deep task status",
      description: "Report the step and progress of a deep task job by its id.",
      inputSchema: { jobId: z.string().describe("Job id from task_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        taskLog(`job=${jobId} phase=status ok=false reason=unknown_job`);
        return toolText(`no job ${jobId}`);
      }
      // SAFETY: JobsDoc stores the task id as a plain number for JSON storage;
      // it was minted by tx.createTask for DeepTask in task_submit.
      const record = await deps.harness.getTask(
        entry.taskId as unknown as TaskId<DeepTaskResult>,
        BACKGROUND_CONTEXT,
      );
      const state = record?.state as TaskStateView | undefined;
      // Terminal states carry an outcome, not a checkpoint; surface failures.
      const phase =
        state?.status === "terminal"
          ? describeOutcome(state.outcome)
          : describePhase(state?.status ?? "unknown", state?.checkpoint?.step);
      taskLog(`job=${jobId} phase=status status=${state?.status ?? "unknown"}`);
      return toolText(`Job ${jobId} on "${entry.brief}": ${phase}`);
    },
  );

  server.registerTool(
    "task_report",
    {
      title: "Deep task report",
      description:
        "Return the report markdown a finished deep task committed to the durable database. The report IS the deliverable: it survives container and process death.",
      inputSchema: { jobId: z.string().describe("Job id from task_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        taskLog(`job=${jobId} phase=report ok=false reason=unknown_job`);
        return toolText(`no job ${jobId}`);
      }
      const report =
        entry.workerId === undefined
          ? undefined
          : await deps.harness.snapshot(
              ReportDoc,
              entry.workerId as ConversationId,
              BACKGROUND_CONTEXT,
            );
      if (report === undefined || report.writtenAt === "") {
        taskLog(`job=${jobId} phase=report ok=false reason=no_report`);
        return toolText(`no report yet for job ${jobId}`);
      }
      taskLog(`job=${jobId} phase=report ok=true chars=${report.markdown.length}`);
      return toolText(report.markdown);
    },
  );

  server.registerTool(
    "task_abort",
    {
      title: "Abort deep task",
      description:
        "Stop a deep task job fully: abort the worker conversation, tear its container down, and settle the job as aborted. The only way a job stops by request; the report of a step already written stays readable. Answers promptly even when a step is wedged: the job is settled terminal whatever the engine is blocked on.",
      inputSchema: { jobId: z.string().describe("Job id from task_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        taskLog(`job=${jobId} phase=abort ok=false reason=unknown_job`);
        return toolText(`no job ${jobId}`);
      }
      // SAFETY: minted by tx.createTask for DeepTask in task_submit.
      const taskRef = entry.taskId as unknown as TaskId<DeepTaskResult>;
      const record = await deps.harness.getTask(taskRef, BACKGROUND_CONTEXT);
      const state = record?.state as TaskStateView | undefined;
      if (state?.status === "terminal") {
        taskLog(`job=${jobId} phase=abort ok=false reason=already_terminal`);
        return toolText(
          `Job ${jobId} on "${entry.brief}" is already ${describeOutcome(state.outcome)}.`,
        );
      }
      // Abort always wins. `abortTask()` commits the mark and then joins the
      // task's active run invocation, and `Conversation.abort()` resolves only
      // once every task it reached is terminal and the conversation is idle: a
      // run blocked on a submission that never settles blocks both, so each
      // await is bounded here and the job is settled below, in the durable
      // database. The probe is deliberately not used on this path.
      const marked = await withGrace(
        deps.harness.abortTask(taskRef, BACKGROUND_CONTEXT),
        deps.abortGraceMs,
        "grace_expired",
      );
      let workerPhase: WorkerAbortPhase = "none";
      if (entry.workerId !== undefined) {
        const worker = await deps.harness.conversation(
          entry.workerId as ConversationId,
          BACKGROUND_CONTEXT,
        );
        // background:true reaches the background task; its abort handler
        // tears the container down and marks it terminal.
        workerPhase =
          worker === undefined
            ? "missing"
            : await withGrace(
                worker
                  .abort(BACKGROUND_CONTEXT, { background: true })
                  .then(() => "requested" as const),
                deps.abortGraceMs,
                "grace_expired",
              );
      }
      const forced = deps.forceSettle(entry.taskId);
      taskLog(
        `job=${jobId} phase=abort ok=true force_terminal=true forced=${forced} marked=${marked} worker=${entry.workerId ?? "none"} worker_abort=${workerPhase}`,
      );
      return toolText(
        `Job ${jobId} on "${entry.brief}": aborted. The worker is stopped, its container is torn down, and the job is settled as aborted.`,
      );
    },
  );
}
