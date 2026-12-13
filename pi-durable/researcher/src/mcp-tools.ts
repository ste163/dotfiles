/**
 * mcp-tools.ts — the MCP tools pi calls: research_submit, research_status,
 * research_report, research_resume.
 *
 * Nothing here blocks. research_submit writes the job onto the FIFO and
 * returns its id in the same call; the queue (queue.ts) puts one job at a time
 * on the model, and durable-watch wakes the submitting session when it lands.
 * research_status reports a job's place in the queue and its phase, and every
 * status call ticks the queue driver, so asking about a job also advances it.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, type Harness, type ModelRef, type TaskId } from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  JobsDoc,
  ReportDoc,
  type JobsState,
  type ReportState,
  type ResearchJobResult,
} from "./research.ts";
import { reportsDirPath } from "./harness.ts";
import {
  describeAcceptedJob,
  planSubmit,
  pumpQueue,
  pumpQuietly,
  queuePosition,
  type PumpOutcome,
} from "./queue.ts";

export const MAX_REPORT_CHARS = 8000;

export interface ReportFiles {
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string): Promise<unknown>;
}

export interface McpToolsDeps {
  harness: Harness;
  homeDir: string;
  /** Worker model claimed jobs run on; comes from the loaded config. */
  model: ModelRef;
  files?: ReportFiles;
  now?: () => number;
  uuid?: () => string;
  /** Pid of this researcher process; the id the worker-slot lease is written under. */
  selfPid?: number;
  /** Liveness probe for a lease holder; a dead pid frees the slot. */
  isAlive?: (pid: number) => boolean;
}

const defaultFiles: ReportFiles = {
  writeFile: (path: string, content: string) => writeFile(path, content),
  mkdir: (path: string) => mkdir(path, { recursive: true }),
};

/** Process liveness through signal 0: exists, and we may signal it. */
const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function slugify(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug === "" ? "research" : slug;
}

export function reportPath(homeDir: string, topic: string): string {
  return join(reportsDirPath(homeDir), `${slugify(topic)}.md`);
}

export function describePhase(
  status: string,
  phase: string | undefined,
  pass: number | undefined,
): string {
  if (status === "terminal") return "done";
  switch (phase) {
    case "run":
      return `researching: pass ${pass ?? 0}`;
    default:
      return phase ?? "unknown";
  }
}

export function formatReport(report: Readonly<ReportState>, path: string): string {
  const unresolved =
    report.unresolved.length === 0
      ? "(none)"
      : report.unresolved.map((item) => `- ${item.question}\n  tried: ${item.attempts}`).join("\n");
  return `Report: ${path}

${report.synthesis}

Unresolved questions:
${unresolved}`;
}

/** Bounded version of the report for pi's context. */
export function summarizeReport(
  report: Readonly<ReportState>,
  path: string,
  maxChars: number,
): string {
  const full = formatReport(report, path);
  return full.length <= maxChars
    ? full
    : `${full.slice(0, maxChars).trimEnd()}\n\n(truncated; full report: ${path})`;
}

/** Outcome text for a terminal/completing task in research_resume. */
export function describeTerminalOutcome(
  outcome: { status: string; error?: { message?: string } } | undefined,
): string {
  if (outcome?.status === "failed") return `failed: ${outcome.error?.message ?? "unknown error"}`;
  if (outcome?.status === "aborted") return "aborted";
  if (outcome?.status === "completed") return "completed";
  return "settling";
}

function toolText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** The task state row of a job, read from its JobsDoc task id. */
async function jobTaskState(
  harness: Harness,
  taskId: number,
): Promise<
  | {
      status: string;
      checkpoint?: { phase?: string; pass?: number };
      outcome?: { status: string; error?: { message?: string } };
    }
  | undefined
> {
  // SAFETY: JobsDoc stores the task id as the plain number tx.createTask minted
  // for ResearchJob; cast back to the branded id getTask takes.
  const record = await harness.getTask(taskId as unknown as TaskId<ResearchJobResult>, BACKGROUND_CONTEXT);
  return record?.state as
    | {
        status: string;
        checkpoint?: { phase?: string; pass?: number };
        outcome?: { status: string; error?: { message?: string } };
      }
    | undefined;
}

export function registerResearchTools(server: McpServer, deps: McpToolsDeps): void {
  const files = deps.files ?? defaultFiles;
  const now = deps.now ?? (() => Date.now());
  const uuid = deps.uuid ?? (() => randomUUID());
  const selfPid = deps.selfPid ?? process.pid;
  const isAlive = deps.isAlive ?? processAlive;
  const pumpDeps = { harness: deps.harness, selfPid, probe: { now, isAlive }, model: deps.model };

  /** Tick the queue driver without letting a failure reach the session. */
  const tick = async (): Promise<void> => {
    await pumpQuietly(pumpDeps);
  };

  server.registerTool(
    "research_submit",
    {
      title: "Queue research",
      description:
        "Queue a durable background research job on the topic and return its job id immediately. The box runs one research job at a time on its single model: a job that cannot start yet waits its turn in the queue, oldest first, and wakes this session when it finishes. Returns in milliseconds; never blocks the chat.",
      inputSchema: {
        topic: z.string().describe("The research topic"),
        mode: z
          .enum(["light", "deep"])
          .default("light")
          .describe("light = one fast bounded pass; deep = thorough multi-pass research"),
      },
    },
    async ({ topic, mode }) => {
      const jobId = uuid();
      let state: JobsState | undefined;
      try {
        state = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      } catch {
        // An unreadable queue state admits the job at the front: the write
        // below carries its own failure, and the queue driver re-reads state.
        state = undefined;
      }
      const decision = planSubmit({ state, topic, mode: mode ?? "light", jobId });
      if (!decision.ok) return toolText(decision.text);

      const position = decision.position;
      await deps.harness.root(BACKGROUND_CONTEXT);
      await deps.harness.commit(
        async (tx) => {
          const jobs = await tx.doc(JobsDoc);
          jobs.jobs[jobId] = { topic, createdAt: now(), mode: mode ?? "light" };
          jobs.queue.push(jobId);
        },
        BACKGROUND_CONTEXT,
      );

      const outcome: PumpOutcome = await pumpQueue(pumpDeps);
      return toolText(describeAcceptedJob(jobId, topic, position, outcome));
    },
  );

  server.registerTool(
    "research_resume",
    {
      title: "Resume research",
      description:
        "Wake a paused research job from its last checkpoint and tick the queue. The manual restart path for a job that is frozen mid-pass; terminal jobs cannot be revived.",
      inputSchema: { jobId: z.string().describe("Job id from research_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        return toolText(`No research job with id ${jobId}.`);
      }
      if (entry.taskId === undefined) {
        const position = queuePosition(jobs as JobsState, jobId);
        await tick();
        return toolText(
          position === 0
            ? `Research job ${jobId} is queued; resume does not move it up the queue.`
            : `Research job ${jobId} is queued at position ${position}; resume does not move it up the queue.`,
        );
      }
      const state = await jobTaskState(deps.harness, entry.taskId);
      // A terminal task is permanently settled: resume() cannot revive it.
      // Report the real outcome instead of claiming a resume.
      if (state?.status === "terminal" || state?.status === "completing") {
        const detail = describeTerminalOutcome(state.outcome);
        return toolText(`Research job ${jobId} is ${detail}; resume does not revive terminal jobs.`);
      }
      deps.harness.resume();
      await tick();
      return toolText(`Research job ${jobId} resumed from its last checkpoint.`);
    },
  );

  server.registerTool(
    "research_status",
    {
      title: "Research status",
      description:
        "Report a research job's place in the queue, its phase, and the job on the model now. Also ticks the queue, so asking about a job advances the FIFO.",
      inputSchema: { jobId: z.string().describe("Job id from research_submit") },
    },
    async ({ jobId }) => {
      await tick();
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        return toolText(`No research job with id ${jobId}.`);
      }
      if (entry.taskId === undefined) {
        const position = queuePosition(jobs as JobsState, jobId);
        const onModel = jobs?.lease?.jobId;
        const ahead = onModel === undefined ? position - 1 : position;
        return toolText(
          `Job ${jobId} on "${entry.topic}": queued at position ${position}${
            ahead > 0 ? `, ${ahead} job(s) ahead` : ""
          }.`,
        );
      }
      const state = await jobTaskState(deps.harness, entry.taskId);
      // Terminal states have an outcome, not a checkpoint; surface failures.
      let phase: string;
      if (state?.status === "terminal") {
        phase =
          state.outcome?.status === "failed"
            ? `failed: ${state.outcome.error?.message ?? "unknown error"}`
            : "done";
      } else {
        phase = describePhase(
          state?.status ?? "unknown",
          state?.checkpoint?.phase,
          state?.checkpoint?.pass,
        );
      }
      return toolText(`Job ${jobId} on "${entry.topic}": ${phase}`);
    },
  );

  server.registerTool(
    "research_report",
    {
      title: "Research report",
      description:
        "Return the synthesis of a finished research job. Also writes the full report to a markdown file.",
      inputSchema: { jobId: z.string().describe("Job id from research_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        return toolText(`No research job with id ${jobId}.`);
      }
      if (entry.workerId === undefined) {
        return toolText(`Job ${jobId} has not started its worker yet; try research_status.`);
      }
      const report = await deps.harness.snapshot(
        ReportDoc,
        entry.workerId as ConversationId,
        BACKGROUND_CONTEXT,
      );
      if (report === undefined || report.writtenAt === "") {
        return toolText(
          `Job ${jobId} has no report yet; it is still running. Try research_status.`,
        );
      }
      const path = reportPath(deps.homeDir, report.topic);
      await files.mkdir(join(path, ".."));
      await files.writeFile(path, formatReport(report, path));
      return toolText(summarizeReport(report, path, MAX_REPORT_CHARS));
    },
  );
}
