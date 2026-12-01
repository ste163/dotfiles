/**
 * mcp-tools.ts — the MCP tools pi calls: research_submit, research_status,
 * research_report. research_submit fires a background ResearchJob and returns
 * a job id; the engine churns while pi is idle.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_WORKER_MODEL,
  JobsDoc,
  PlanDoc,
  ReportDoc,
  ResearchJob,
  type ReportState,
  type ResearchJobResult,
} from "./research.ts";
import { reportsDirPath } from "./harness.ts";

export const MAX_REPORT_CHARS = 8000;

export interface ReportFiles {
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string): Promise<unknown>;
}

export interface McpToolsDeps {
  harness: Harness;
  homeDir: string;
  files?: ReportFiles;
  now?: () => number;
  uuid?: () => string;
}

const defaultFiles: ReportFiles = {
  writeFile: (path: string, content: string) => writeFile(path, content),
  mkdir: (path: string) => mkdir(path, { recursive: true }),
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
  done: number | undefined,
): string {
  if (status === "terminal") return "done";
  switch (phase) {
    case "survey":
      return "survey: building the site queue from search snippets";
    case "sites":
      return `researching: ${done ?? 0} sites done`;
    case "review":
      return "review: chasing open questions";
    case "final":
      return "final: writing the report";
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

function toolText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function registerResearchTools(server: McpServer, deps: McpToolsDeps): void {
  const files = deps.files ?? defaultFiles;
  const now = deps.now ?? (() => Date.now());
  const uuid = deps.uuid ?? (() => randomUUID());

  server.registerTool(
    "research_submit",
    {
      title: "Start research",
      description:
        "Start a durable background research job on the given topic and return its job id. The job researches across web sources by itself. Poll research_status; read the finished synthesis with research_report.",
      inputSchema: { topic: z.string().describe("The research topic") },
    },
    async ({ topic }) => {
      const jobId = uuid();
      await deps.harness.commit(async (tx) => {
        const created = await tx.createTask(
          ResearchJob,
          { jobId, topic, model: DEFAULT_WORKER_MODEL },
          {
            ownership: { kind: "conversation" },
            conversationId: ROOT_CONVERSATION_ID,
            background: true,
          },
        );
        const jobs = await tx.doc(JobsDoc);
        jobs.jobs[jobId] = { taskId: created, topic, createdAt: now() };
      }, BACKGROUND_CONTEXT);
      return toolText(
        `Research job ${jobId} started on "${topic}". It runs in the background while pi is idle. Use research_status to follow it and research_report to read the synthesis.`,
      );
    },
  );

  server.registerTool(
    "research_status",
    {
      title: "Research status",
      description: "Report the phase and progress of a research job by its id.",
      inputSchema: { jobId: z.string().describe("Job id from research_submit") },
    },
    async ({ jobId }) => {
      const jobs = await deps.harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
      const entry = jobs?.jobs[jobId];
      if (entry === undefined) {
        return toolText(`No research job with id ${jobId}.`);
      }
      // SAFETY: JobsDoc stores the task id as a plain number for JSON storage;
      // it was minted by tx.createTask for ResearchJob in research_submit.
      const record = await deps.harness.getTask(
        entry.taskId as unknown as TaskId<ResearchJobResult>,
        BACKGROUND_CONTEXT,
      );
      const state = record?.state as
        | { status: string; checkpoint: { phase?: string; done?: number } }
        | undefined;
      const phase = describePhase(
        state?.status ?? "unknown",
        state?.checkpoint.phase,
        state?.checkpoint.done,
      );
      let planLine = "";
      if (entry.workerId !== undefined) {
        const plan = await deps.harness.snapshot(
          PlanDoc,
          entry.workerId as ConversationId,
          BACKGROUND_CONTEXT,
        );
        planLine =
          plan === undefined
            ? ""
            : `\nQueue: ${plan.queue.length} sites, ${plan.openQuestions.length} open questions`;
      }
      return toolText(`Job ${jobId} on "${entry.topic}": ${phase}${planLine}`);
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
