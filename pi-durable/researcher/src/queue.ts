/**
 * queue.ts — the single worker slot and the FIFO ahead of it.
 *
 * The research passes run inside the researcher process, so a machine with one
 * local model gets exactly one running job. The slot is a lease on JobsDoc,
 * not a process lock: any number of researcher processes connect (pi spawns
 * one per session), and each of them claims the head of the queue in a single
 * commit that also creates the task. A lease whose holder pid is dead is stale,
 * so a session that died mid-job cannot hold the slot forever.
 *
 * Nothing here blocks. A process pumps the queue when it starts, on a timer,
 * and whenever a session asks for a status, so the FIFO drains while any
 * researcher is alive; when none is, the queue simply waits with the durable
 * state it was written in.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Harness, type ModelRef, type TaskId } from "@earendil-works/pi-durable";
import {
  JobsDoc,
  ResearchJob,
  researchLog,
  type JobLease,
  type JobsState,
  type ResearchJobResult,
  type ResearchMode,
} from "./research.ts";

/** Jobs one session may have waiting on the queue at once. */
export const QUEUE_CAP = 8;

/** Task states that still occupy the worker slot. */
const OPEN_STATES = new Set([
  "pending",
  "running",
  "waiting",
  "sleeping",
  "completing",
  "starting",
]);

/** How the queue reads the world: the clock and process liveness. */
export interface SlotProbe {
  now: () => number;
  isAlive: (pid: number) => boolean;
}

export interface PumpDeps {
  harness: Harness;
  selfPid: number;
  probe: SlotProbe;
  /** Worker model claimed jobs run on; comes from the loaded config. */
  model: ModelRef;
}

export type PumpOutcome =
  | { kind: "idle" }
  | { kind: "busy"; jobId: string }
  | { kind: "started"; jobId: string }
  | { kind: "failed"; reason: string };

/**
 * The lease that still holds the slot: its pid alive and its task unfinished.
 * A lease with no live pid, a settled task, or a job record that no longer
 * exists is stale and reads as a free slot.
 */
export async function liveLease(
  harness: Harness,
  state: JobsState,
  probe: SlotProbe,
): Promise<JobLease | undefined> {
  const lease = state.lease;
  if (lease === null || lease === undefined) return undefined;

  const entry = state.jobs[lease.jobId];
  if (entry === undefined) return undefined;
  if (!probe.isAlive(lease.pid)) return undefined;
  if (entry.taskId === undefined) return lease;

  // SAFETY: JobsDoc stores the task id as the plain number tx.createTask minted
  // for ResearchJob; cast back to the branded id getTask takes.
  const record = await harness.getTask(
    entry.taskId as unknown as TaskId<ResearchJobResult>,
    BACKGROUND_CONTEXT,
  );
  const status = (record?.state as { status?: string } | undefined)?.status;
  if (status === undefined) return lease;
  return OPEN_STATES.has(status) ? lease : undefined;
}

/**
 * Hand the slot to the head of the queue when it is free.
 *
 * The claim is one commit: re-read the doc inside it, and bail when another
 * process already took the head or wrote a lease. That is the CAS that keeps a
 * machine with several researcher processes down to one running job.
 * Never throws: a driver tick that fails reports why and waits for the next.
 */
export async function pumpQueue(deps: PumpDeps): Promise<PumpOutcome> {
  let state: JobsState | undefined;
  try {
    state = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
  } catch {
    return { kind: "failed", reason: "the research state is unreadable" };
  }
  if (state === undefined) return { kind: "idle" };

  const holder = await liveLease(deps.harness, state, deps.probe);
  if (holder !== undefined) return { kind: "busy", jobId: holder.jobId };

  const head = state.queue[0];
  if (head === undefined) return { kind: "idle" };

  let started = false;
  try {
    // The task is owned by the root conversation: make sure it exists, so a
    // fresh database does not reject the claim.
    await deps.harness.root(BACKGROUND_CONTEXT);
    await deps.harness.commit(
      async (tx) => {
        const doc = await tx.doc(JobsDoc);
        if (doc.queue[0] !== head || doc.lease !== null) return;
        const entry = doc.jobs[head];
        if (entry === undefined) {
          doc.queue.shift();
          return;
        }
        const created = await tx.createTask(
          ResearchJob,
          { jobId: head, topic: entry.topic, model: deps.model, mode: entry.mode },
          {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          },
        );
        entry.taskId = created;
        doc.lease = { jobId: head, pid: deps.selfPid, leasedAt: deps.probe.now() };
        doc.queue.shift();
        started = true;
      },
      BACKGROUND_CONTEXT,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : "the claim commit failed";
    researchLog(`queue=claim_failed job=${head} reason=${reason}`);
    return { kind: "failed", reason };
  }

  if (!started) return { kind: "busy", jobId: head };

  // Arm the job that was just created: a background task stays pending until
  // resume() wakes it, and nothing else is waiting to be armed.
  deps.harness.resume();
  researchLog(`queue=started job=${head} remaining=${state.queue.length - 1}`);
  return { kind: "started", jobId: head };
}

/** Best-effort driver tick: the outcome is for logging, never for the caller. */
export async function pumpQuietly(deps: PumpDeps): Promise<void> {
  const outcome = await pumpQueue(deps);
  if (outcome.kind === "failed") return;
  if (outcome.kind === "started") return;
}

export interface SubmitPlan {
  state: JobsState | undefined;
  topic: string;
  mode: ResearchMode;
  jobId: string;
}

export type SubmitDecision = { ok: true; position: number } | { ok: false; text: string };

/**
 * Queue admission, decided from the state before the write: the queue cap and
 * one topic per queued job. A topic already on the model is not checked here;
 * research is allowed to revisit a topic a running job is working on.
 */
export function planSubmit(plan: SubmitPlan): SubmitDecision {
  const state = plan.state;
  if (state === undefined) return { ok: true, position: 1 };

  if (state.queue.length >= QUEUE_CAP) {
    return {
      ok: false,
      text: `The research queue is full (${state.queue.length} waiting). research_status for a running job, or research_report for a finished one.`,
    };
  }

  const queuedTopic = normalizeTopic(plan.topic);
  for (const jobId of state.queue) {
    const entry = state.jobs[jobId];
    if (entry !== undefined && normalizeTopic(entry.topic) === queuedTopic) {
      return {
        ok: false,
        text: `Topic already queued as job ${jobId} ("${entry.topic}"). research_status('${jobId}') for its progress.`,
      };
    }
  }

  return { ok: true, position: state.queue.length + 1 };
}

/** Queue identity: two topics differing only in case or spacing are the same. */
export function normalizeTopic(topic: string): string {
  return topic.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Where a job sits in the FIFO, 1-based; 0 when it is no longer queued. */
export function queuePosition(state: JobsState | undefined, jobId: string): number {
  if (state === undefined) return 0;
  const index = state.queue.indexOf(jobId);
  return index === -1 ? 0 : index + 1;
}

/** What research_submit answers with: the job id and how far it is from the model. */
export function describeAcceptedJob(
  jobId: string,
  topic: string,
  position: number,
  outcome: PumpOutcome,
): string {
  const head = `Research job ${jobId} accepted: "${topic}".`;
  if (outcome.kind === "started") {
    return `${head} It is on the model now. research_report('${jobId}') when it lands; durable-watch wakes this session when it finishes.`;
  }
  if (outcome.kind === "busy") {
    const ahead = Math.max(position - 1, 1);
    return `${head} Queued at position ${position}: ${ahead} job(s) ahead on the single worker slot. research_status('${jobId}') for its place, research_report('${jobId}') when it finishes.`;
  }
  return `${head} Queued at position ${position}. The queue driver reported: ${
    outcome.kind === "failed" ? outcome.reason : "the slot is idle and the claim is pending"
  }. research_status('${jobId}') advances it.`;
}
