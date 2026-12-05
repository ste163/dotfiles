/**
 * research.ts — the ResearchJob state machine, its documents, and the worker
 * conversation's tools.
 *
 * Flow: the worker researches in passes. One pass = one worker run that
 * searches, fetches only what it needs, records findings, and either writes
 * the report (record_report) or says what is still open. The decision is
 * enforced in code: report written -> terminal; otherwise the next pass runs,
 * up to MAX_PASSES. Research state lives in documents; the task state is the
 * pass number. The worker's context is compacted in the background; raw pages
 * never leave the worker.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  UsageDoc,
  type AgentChange,
  type ConversationId,
  type ModelRef,
  type TaskId,
  type TaskRuntime,
  type Tx,
  type UsageState,
} from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { MODEL_ID, PROVIDER_ID } from "./constants.ts";
import { contentSnippet, type WebApi } from "./web.ts";

// --------------------------------------------------------------------------
// Logging seam — production wires pi's MCP logging channel (see main.ts), so
// pass and tool timings stream to ~/.pi/agent/mcp.log in real time.

export type ResearchLogger = (message: string) => void;

let researchLogger: ResearchLogger | undefined;

/** Installs the logger; pass undefined to detach. Tests install a capture. */
export function setResearchLogger(logger: ResearchLogger | undefined): void {
  researchLogger = logger;
}

/** The single log entry point; no-op until a logger is installed. */
export function researchLog(message: string): void {
  researchLogger?.(message);
}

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

async function logPhaseUsage(
  runtime: TaskRuntime<ResearchJobInput, ResearchJobState, ResearchJobResult, object>,
  workerId: ConversationId,
  context: Context,
  jobId: string,
  phase: string,
  elapsedMs: number,
  extra = "",
): Promise<void> {
  const usage = await runtime.snapshot(UsageDoc, workerId, context);
  const totals = sumUsage(usage);
  const suffix = extra === "" ? "" : ` ${extra}`;
  researchLog(
    `job=${jobId} phase=${phase} elapsed_ms=${elapsedMs} tokens_in=${totals.input} tokens_out=${totals.output} reasoning=${totals.reasoning}${suffix}`,
  );
}

// ---------------------------------------------------------------------------
// State shapes (object-literal types: pi-durable documents require the
// JsonObject index signature, which interfaces do not satisfy implicitly)

export type SiteEntry = {
  title: string;
  url: string;
  dateAccessed: string;
  topic: string;
  synthesis: string;
};

export type FindingsState = {
  sites: SiteEntry[];
};

export type UnresolvedItem = {
  question: string;
  attempts: string;
};

export type ReportState = {
  topic: string;
  synthesis: string;
  unresolved: UnresolvedItem[];
  writtenAt: string;
};

export type JobEntry = {
  /** Underlying numeric task id; cast to TaskId when used. Absent while queued. */
  taskId?: number;
  topic: string;
  createdAt: number;
  mode: ResearchMode;
  /** Underlying numeric conversation id; cast to ConversationId when used. */
  workerId?: number;
};

/**
 * The single worker slot: the one job allowed on the model right now.
 * `pid` is the researcher process driving it. A lease whose pid is dead is
 * stale, so a crashed session cannot hold the slot forever.
 */
export type JobLease = {
  jobId: string;
  pid: number;
  leasedAt: number;
};

export type JobsState = {
  jobs: Record<string, JobEntry>;
  /** Job ids waiting for the slot, oldest first. One FIFO for every session. */
  queue: string[];
  /** The job on the model now; null when the slot is free. */
  lease: JobLease | null;
};

// ---------------------------------------------------------------------------
// Documents

export const JobsDoc = defineDoc<JobsState>({
  kind: "research.jobs",
  version: 2,
  scope: "session",
  initial: () => ({ jobs: {}, queue: [], lease: null }),
  // Version 1 stored no queue and no lease: an old database reads as an empty
  // queue and a free slot.
  migrate: (value) => {
    const state = value as Partial<JobsState>;
    return {
      jobs: state.jobs ?? {},
      queue: Array.isArray(state.queue) ? state.queue : [],
      lease: state.lease ?? null,
    };
  },
  checkpointWhen: () => true,
});

/**
 * Frees the worker slot when its job settles. Every terminal commit calls it,
 * so the queue driver can hand the slot to the next job.
 */
export async function clearLease(tx: Tx, jobId: string): Promise<void> {
  const jobs = await tx.doc(JobsDoc);
  if (jobs.lease?.jobId === jobId) jobs.lease = null;
}

export const FindingsDoc = defineDoc<FindingsState>({
  kind: "research.findings",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sites: [] }),
  checkpointWhen: () => true,
});

export const ReportDoc = defineDoc<ReportState>({
  kind: "research.report",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ topic: "", synthesis: "", unresolved: [], writtenAt: "" }),
  checkpointWhen: () => true,
});

// ---------------------------------------------------------------------------
// Worker instructions and prompts (pure, testable)

export const WORKER_INSTRUCTIONS = `You are a research worker inside a durable research agent.

Hard rules:
- Batch your searches: issue all the initial search_web calls as parallel tool calls in one turn, instead of deciding one search at a time.
- Search results (titles, URLs, snippets) drive what you fetch. Never load a page while deciding what to search next, never invent a source from memory.
- A fetched page ALWAYS gets its full synthesis written via record_findings in the same turn.
- Be pragmatic: stop as soon as the topic is answered. Do not chase extra angles or fetch pages that only confirm what you already have.
- When a pass cannot answer everything, say so with the missing points instead of guessing. The next pass continues from your findings.
- Never paste raw page text into your answers; synthesize into the record tools.`;

export const MAX_PASSES = 3;
/** Pass ceiling for light mode. */
export const LIGHT_MAX_PASSES = 2;

export const DEFAULT_WORKER_MODEL: ModelRef = {
  provider: PROVIDER_ID,
  modelId: MODEL_ID,
};

export function workerAgent(model: ModelRef = DEFAULT_WORKER_MODEL): AgentChange {
  return {
    model,
    instructions: WORKER_INSTRUCTIONS,
    // No tool-round ceiling: a durable research job runs until it answers. A
    // ceiling ends the run `unanswered` with reason `turn_limit`, and an
    // unsettled pass fails the whole job, stranding every recorded finding.
    maxTurns: null,
  };
}

export function passPrompt(
  topic: string,
  passNumber: number,
  lastPass: boolean,
  mode: ResearchMode,
): string {
  if (mode === "light") {
    const closing = lastPass
      ? "This is the final pass: write the report via record_report no matter what, listing unresolved questions honestly with what was tried."
      : 'If anything is still unanswered, stop here and answer "more needed" with a short list of what is missing.';
    return `Research topic: ${topic}

Quick lookup. Batch up to 2 searches as parallel tool calls, fetch at most 2 pages, and answer from the best legitimate source. Write a SHORT report with record_report and answer "report written". At most 2 passes; do not chase extra angles. Never invent sources or URLs. ${closing}`;
  }
  const closing = lastPass
    ? "This is the final pass: write the report via record_report no matter what, listing unresolved questions honestly with what was tried."
    : 'If anything is still unanswered, stop here and answer "more needed" with a short list of what is missing.';
  return `Research topic: ${topic}

Pass ${passNumber}. Research directly: batch your initial searches as parallel tool calls, fetch only the pages you need to answer the topic, and record each page's synthesis with record_findings. Be pragmatic: answer the topic, do not over-collect, and stop as soon as it is answered. Never invent sources or URLs. When the topic is answered, write the full report with record_report and answer "report written". ${closing}`;
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure, testable)

export function formatSearchResults(
  results: readonly { title: string; url: string; content: string }[],
): string {
  if (results.length === 0) return "(no results)";
  return results
    .map((result) => `- ${result.title}\n  ${result.url}\n  ${contentSnippet(result.content)}`)
    .join("\n");
}

/**
 * Builds a partial report from recorded findings when the last pass ends on a
 * turn_limit with no written report: the research stopped at its ceiling, so
 * the recorded sources are published honestly instead of being stranded.
 */
export function synthesizePartialReport(findings: FindingsState, maxPasses: number): string {
  const sites = findings.sites.map((site) => `## ${site.title}\n${site.url}\n\n${site.synthesis}`);
  const body =
    sites.length === 0
      ? "No findings were recorded before the pass limit was reached."
      : sites.join("\n\n");
  return [
    `PARTIAL REPORT: research stopped at the ${maxPasses}-pass limit without a written report.`,
    `Recorded sources (${findings.sites.length}):`,
    body,
    "Unresolved questions: the research hit its limits before synthesizing a full report.",
  ].join("\n\n");
}

// ---------------------------------------------------------------------------
// Worker tools

const searchTool = (web: WebApi) =>
  defineTool({
    name: "search_web",
    description:
      "Search the web via the local Ollama web search. Returns title, URL, and a snippet per result.",
    parameters: obj({ query: str({ description: "The search query" }) }),
    replay: "safe",
    async execute(args) {
      const started = Date.now();
      const results = await web.search(args.query);
      researchLog(
        `tool=search_web ms=${Date.now() - started} results=${results.length} query=${args.query}`,
      );
      return { output: [{ type: "text", text: formatSearchResults(results) }] };
    },
  });

const fetchTool = (web: WebApi) =>
  defineTool({
    name: "fetch_page",
    description:
      "Fetch one web page and return its extracted text. Always synthesize the page into record_findings afterwards.",
    parameters: obj({ url: str({ description: "Page URL to fetch" }) }),
    replay: "safe",
    async execute(args) {
      const started = Date.now();
      const page = await web.fetchPage(args.url);
      researchLog(
        `tool=fetch_page ms=${Date.now() - started} chars=${page.content.length} url=${args.url}`,
      );
      return { output: [{ type: "text", text: `# ${page.title}\n\n${page.content}` }] };
    },
  });

const recordFindingsTool = defineTool({
  name: "record_findings",
  description: "Append one researched site's synthesis to the findings.",
  parameters: obj({
    title: str(),
    url: str(),
    dateAccessed: str(),
    topic: str(),
    synthesis: str(),
  }),
  replay: "safe",
  async execute(args, api) {
    await api.commit(async (tx) => {
      const findings = await tx.doc(FindingsDoc, api.conversationId);
      findings.sites.push({
        title: args.title,
        url: args.url,
        dateAccessed: args.dateAccessed,
        topic: args.topic,
        synthesis: args.synthesis,
      });
    }, BACKGROUND_CONTEXT);
    return { output: [{ type: "text", text: `findings recorded: ${args.title}` }] };
  },
});

const recordReportTool = defineTool({
  name: "record_report",
  description:
    "Write the final research report: synthesis plus unresolved questions with attempts.",
  parameters: obj({
    topic: str(),
    synthesis: str(),
    unresolved: arr(obj({ question: str(), attempts: str() })),
  }),
  replay: "safe",
  async execute(args, api) {
    await api.commit(async (tx) => {
      const report = await tx.doc(ReportDoc, api.conversationId);
      report.topic = args.topic;
      report.synthesis = args.synthesis;
      report.unresolved = args.unresolved;
      report.writtenAt = new Date(api.now()).toISOString();
    }, BACKGROUND_CONTEXT);
    return { output: [{ type: "text", text: "report written" }] };
  },
});

export function researchExtension(web: WebApi) {
  return defineExtension({
    name: "research",
    tools: [searchTool(web), fetchTool(web), recordFindingsTool, recordReportTool],
    tasks: [ResearchJob],
  });
}

// ---------------------------------------------------------------------------
// ResearchJob task

export interface ResearchJobInput {
  jobId: string;
  topic: string;
  /** Model the worker conversation runs on; injectable for tests. */
  model: ModelRef;
  /** light = one fast bounded pass; deep = thorough multi-pass research. */
  mode: ResearchMode;
}

export type ResearchMode = "light" | "deep";

export type ResearchJobState = {
  phase: "run";
  pass: number;
  workerId?: ConversationId;
};

export type ResearchJobResult = string;

/** Creates or reattaches the worker conversation (task-owned) and records its id. */
export async function createWorker(
  runtime: TaskRuntime<ResearchJobInput, ResearchJobState, ResearchJobResult, object>,
  taskId: TaskId<ResearchJobResult>,
  input: ResearchJobInput,
  context: Context,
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
    await configure(tx, created.id, workerAgent(input.model));
    const jobs = await tx.doc(JobsDoc);
    const entry = jobs.jobs[input.jobId];
    if (entry !== undefined) entry.workerId = created.id;
    workerId = created.id;
    return { status: "running", checkpoint: { phase: "run", pass: 0, workerId: created.id } };
  }, context);
  if (workerId === undefined) {
    throw new Error("worker creation did not commit");
  }
  return workerId;
}

export const ResearchJob = defineTask<ResearchJobInput, ResearchJobState, ResearchJobResult>({
  name: "research.job",
  version: 1,
  initial: () => ({ phase: "run", pass: 0 }),
  phases: {
    async run(task, runtime, context) {
      const started = Date.now();
      const { pass } = task.state.checkpoint;
      let workerId = task.state.checkpoint.workerId;
      if (workerId === undefined) {
        workerId = await createWorker(runtime, task.id, task.input, context);
      }
      const maxPasses = task.input.mode === "light" ? LIGHT_MAX_PASSES : MAX_PASSES;
      const passNumber = pass + 1;
      const lastPass = passNumber >= maxPasses;
      const worker = (await runtime.conversation(workerId, context))!;
      const submission = await worker.submit(
        {
          type: "input",
          content: passPrompt(task.input.topic, passNumber, lastPass, task.input.mode),
          requestId: `job:${task.input.jobId}:pass:${passNumber}`,
        },
        context,
      );
      const settled = await submission.wait(context);
      const report = await runtime.snapshot(ReportDoc, workerId, context);
      if (report !== undefined && report.writtenAt !== "") {
        // A written report settles the job whatever the submission outcome:
        // a report recorded just before a turn_limit is a finished job.
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          `pass:${passNumber}`,
          Date.now() - started,
          `report_chars=${report.synthesis.length}`,
        );
        await runtime.commit(async (tx) => {
          await clearLease(tx, task.input.jobId);
          return {
            status: "terminal",
            outcome: { status: "completed", result: report.synthesis },
          };
        }, context);
        return;
      }
      if (settled.status !== "done" && settled.reason === "turn_limit") {
        if (lastPass) {
          // The research stopped at its ceiling with findings on record:
          // publish them as a partial report instead of failing and stranding
          // every recorded site.
          const findings = await runtime.snapshot(FindingsDoc, workerId, context);
          const synthesis = synthesizePartialReport(findings ?? { sites: [] }, maxPasses);
          await logPhaseUsage(
            runtime,
            workerId,
            context,
            task.input.jobId,
            `pass:${passNumber}`,
            Date.now() - started,
            `outcome=partial_report sites=${findings?.sites.length ?? 0}`,
          );
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ReportDoc, workerId);
            doc.topic = task.input.topic;
            doc.synthesis = synthesis;
            doc.unresolved = [];
            doc.writtenAt = new Date(runtime.now()).toISOString();
            await clearLease(tx, task.input.jobId);
            return {
              status: "terminal",
              outcome: { status: "completed", result: synthesis },
            };
          }, context);
          return;
        }
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          `pass:${passNumber}`,
          Date.now() - started,
          "outcome=turn_limit",
        );
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: { phase: "run", pass: passNumber, workerId },
          }),
          context,
        );
        return;
      }
      if (settled.status !== "done") {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          `pass:${passNumber}`,
          Date.now() - started,
          `outcome=failed reason=${settled.reason}`,
        );
        await runtime.commit(async (tx) => {
          await clearLease(tx, task.input.jobId);
          return {
            status: "terminal",
            outcome: {
              status: "failed",
              error: { message: `pass ${passNumber} failed: ${settled.reason}` },
            },
          };
        }, context);
        return;
      }
      if (lastPass) {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          `pass:${passNumber}`,
          Date.now() - started,
          "outcome=no_report",
        );
        await runtime.commit(async (tx) => {
          await clearLease(tx, task.input.jobId);
          return {
            status: "terminal",
            outcome: {
              status: "failed",
              error: { message: `no report after ${maxPasses} passes` },
            },
          };
        }, context);
        return;
      }
      await logPhaseUsage(
        runtime,
        workerId,
        context,
        task.input.jobId,
        `pass:${passNumber}`,
        Date.now() - started,
      );
      await runtime.commit(
        () => ({
          status: "running",
          checkpoint: { phase: "run", pass: passNumber, workerId },
        }),
        context,
      );
    },
  },

  async abort(task, runtime, context) {
    await runtime.commit(async (tx) => {
      await clearLease(tx, task.input.jobId);
      return { status: "terminal", outcome: { status: "aborted" } };
    }, context);
  },
});
