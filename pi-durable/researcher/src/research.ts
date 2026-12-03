/**
 * research.ts — the ResearchJob state machine, its documents, and the worker
 * conversation's tools.
 *
 * Flow: survey (snippet-only planning, queue via record_plan) -> per-site
 * loop (fetch + record_findings in the same turn) -> review (deeper passes on
 * open questions) -> final (record_report). All research state lives in
 * documents; the task state is the status. The worker's context is compacted
 * in the background by the harness; raw pages never leave the worker.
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
  type UsageState,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { MODEL_ID, PROVIDER_ID } from "./constants.ts";
import { contentSnippet, type WebApi } from "./web.ts";

// --------------------------------------------------------------------------
// Logging seam — production wires pi's MCP logging channel (see main.ts), so
// phase and tool timings stream to ~/.pi/agent/mcp.log in real time.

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

export type SiteRequest = {
  site: string;
  url?: string;
  question: string;
};

export type SiteEntry = {
  title: string;
  url: string;
  dateAccessed: string;
  topic: string;
  synthesis: string;
};

export type PlanState = {
  queue: SiteRequest[];
  openQuestions: string[];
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
  /** Underlying numeric task id; cast to TaskId when used. */
  taskId: number;
  topic: string;
  createdAt: number;
  /** Underlying numeric conversation id; cast to ConversationId when used. */
  workerId?: number;
};

export type JobsState = {
  jobs: Record<string, JobEntry>;
};

// ---------------------------------------------------------------------------
// Documents

export const JobsDoc = defineDoc<JobsState>({
  kind: "research.jobs",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

export const PlanDoc = defineDoc<PlanState>({
  kind: "research.plan",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ queue: [], openQuestions: [] }),
  checkpointWhen: () => true,
});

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
- Planning uses search results (titles, URLs, snippets) ONLY. Never load a page during planning, never invent a source from memory.
- A fetched page ALWAYS gets its full synthesis written via record_findings in the same turn. Never fetch for planning.
- Deeper passes happen only on open questions. Stop chasing a question when a new search adds no new sources; report it as unresolved with what was tried.
- Never paste raw page text into your answers; synthesize into the record tools.`;

export const MAX_WORKER_TURNS = 40;
export const MAX_PLAN_SITES = 6;
/** Cap on new entries a single review pass may add. */
export const MAX_REVIEW_ADDITIONS = 3;

export const DEFAULT_WORKER_MODEL: ModelRef = {
  provider: PROVIDER_ID,
  modelId: MODEL_ID,
};

export function workerAgent(model: ModelRef = DEFAULT_WORKER_MODEL): AgentChange {
  return {
    model,
    instructions: WORKER_INSTRUCTIONS,
    maxTurns: MAX_WORKER_TURNS,
  };
}

export function surveyPrompt(topic: string): string {
  return `Research topic: ${topic}

Phase: survey. Plan the research WITHOUT loading any pages.
Use search_web with several angles. From actual search results (title, URL, snippet) build the queue of sites to research, and call record_plan with it. Queue at most ${MAX_PLAN_SITES} sites: dedupe by domain, prefer primary sources, and only queue a site when the snippet alone does not answer its question. Never invent sources or URLs. Then answer "plan recorded".`;
}

export function sitePrompt(site: SiteRequest): string {
  const locate =
    site.url === undefined
      ? "Its URL was not known at planning time: run one narrow search to locate it first."
      : `URL: ${site.url}`;
  return `Research topic: ${site.question}

Phase: research one site. ${locate}
Fetch the page with fetch_page, then write the FULL synthesis via record_findings in this same turn: title, url, today's date (YYYY-MM-DD), the site's topic in one sentence, and the synthesized findings (important facts, gotchas, numbers). Never paste raw page text into your answer. Then answer "recorded".`;
}

export function reviewPrompt(topic: string): string {
  return `Research topic: ${topic}

Phase: review. Look at the findings and the open questions. If any open question still lacks an answer, run targeted search_web searches (snippets only, no page loads) for additional sources and call record_plan with at most ${MAX_REVIEW_ADDITIONS} NEW entries only, keeping any existing open questions that remain. If every open question is either answered or has had a pass that found nothing new, answer "complete" with nothing else.`;
}

export function finalPrompt(topic: string): string {
  return `Research topic: ${topic}

Phase: final. Synthesize the full report from the recorded findings and open questions: what to do, gotchas, key findings, and a section of unresolved questions with what was attempted for each. Write it via record_report, then answer "report written".`;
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
      researchLog(`tool=search_web ms=${Date.now() - started} results=${results.length}`);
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
      researchLog(`tool=fetch_page ms=${Date.now() - started} chars=${page.content.length}`);
      return { output: [{ type: "text", text: `# ${page.title}\n\n${page.content}` }] };
    },
  });

const recordPlanTool = defineTool({
  name: "record_plan",
  description: "Write the research plan queue and open questions. Replaces the previous plan.",
  parameters: obj({
    queue: arr(
      obj({
        site: str(),
        url: opt(str()),
        question: str(),
      }),
    ),
    openQuestions: opt(arr(str())),
  }),
  replay: "safe",
  async execute(args, api) {
    await api.commit(async (tx) => {
      const plan = await tx.doc(PlanDoc, api.conversationId);
      const queue = args.queue.slice(0, MAX_PLAN_SITES);
      plan.queue = queue;
      plan.openQuestions = args.openQuestions ?? [];
    }, BACKGROUND_CONTEXT);
    const recorded = Math.min(args.queue.length, MAX_PLAN_SITES);
    return { output: [{ type: "text", text: `plan recorded: ${recorded} sites` }] };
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
    tools: [searchTool(web), fetchTool(web), recordPlanTool, recordFindingsTool, recordReportTool],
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
}

export type ResearchJobState =
  | { phase: "survey"; workerId?: ConversationId }
  | { phase: "sites"; done: number; workerId: ConversationId }
  | { phase: "review"; seen: number; workerId: ConversationId }
  | { phase: "final"; workerId: ConversationId };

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
    return { status: "running", checkpoint: { phase: "survey", workerId: created.id } };
  }, context);
  if (workerId === undefined) {
    throw new Error("worker creation did not commit");
  }
  return workerId;
}

export const ResearchJob = defineTask<ResearchJobInput, ResearchJobState, ResearchJobResult>({
  name: "research.job",
  version: 1,
  initial: () => ({ phase: "survey" }),
  phases: {
    async survey(task, runtime, context) {
      const started = Date.now();
      const workerId = await createWorker(runtime, task.id, task.input, context);
      const worker = (await runtime.conversation(workerId, context))!;
      const surveySubmission = await worker.submit(
        {
          type: "input",
          content: surveyPrompt(task.input.topic),
          requestId: `job:${task.input.jobId}:survey`,
        },
        context,
      );
      const settled = await surveySubmission.wait(context);
      if (settled.status !== "done") {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          "survey",
          Date.now() - started,
          "outcome=failed",
        );
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "failed", error: { message: `survey failed: ${settled.status}` } },
          }),
          context,
        );
        return;
      }
      await logPhaseUsage(
        runtime,
        workerId,
        context,
        task.input.jobId,
        "survey",
        Date.now() - started,
      );
      await runtime.commit(
        () => ({ status: "running", checkpoint: { phase: "sites", done: 0, workerId } }),
        context,
      );
    },

    async sites(task, runtime, context) {
      const started = Date.now();
      const { workerId, done } = task.state.checkpoint;
      const worker = (await runtime.conversation(workerId, context))!;
      const plan = await runtime.snapshot(PlanDoc, workerId, context);
      const next = plan?.queue[done];
      if (next === undefined) {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          "sites",
          Date.now() - started,
          "queue_exhausted=true",
        );
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: { phase: "review", seen: plan?.queue.length ?? 0, workerId },
          }),
          context,
        );
        return;
      }
      const siteSubmission = await worker.submit(
        {
          type: "input",
          content: sitePrompt(next),
          requestId: `job:${task.input.jobId}:site:${done}`,
        },
        context,
      );
      const settled = await siteSubmission.wait(context);
      if (settled.status !== "done") {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          `site:${done}`,
          Date.now() - started,
          "outcome=failed",
        );
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "failed",
              error: { message: `site ${done} failed: ${settled.status}` },
            },
          }),
          context,
        );
        return;
      }
      await logPhaseUsage(
        runtime,
        workerId,
        context,
        task.input.jobId,
        `site:${done}`,
        Date.now() - started,
      );
      await runtime.commit(
        () => ({ status: "running", checkpoint: { phase: "sites", done: done + 1, workerId } }),
        context,
      );
    },

    async review(task, runtime, context) {
      const started = Date.now();
      const { workerId, seen } = task.state.checkpoint;
      const worker = (await runtime.conversation(workerId, context))!;
      const reviewSubmission = await worker.submit(
        {
          type: "input",
          content: reviewPrompt(task.input.topic),
          requestId: `job:${task.input.jobId}:review`,
        },
        context,
      );
      const settled = await reviewSubmission.wait(context);
      if (settled.status !== "done") {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          "review",
          Date.now() - started,
          "outcome=failed",
        );
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "failed", error: { message: `review failed: ${settled.status}` } },
          }),
          context,
        );
        return;
      }
      const plan = await runtime.snapshot(PlanDoc, workerId, context);
      const queueLength = plan?.queue.length ?? 0;
      if (queueLength > seen) {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          "review",
          Date.now() - started,
          `loopback=true seen=${seen}`,
        );
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "sites", done: seen, workerId } }),
          context,
        );
        return;
      }
      await logPhaseUsage(
        runtime,
        workerId,
        context,
        task.input.jobId,
        "review",
        Date.now() - started,
      );
      await runtime.commit(
        () => ({ status: "running", checkpoint: { phase: "final", workerId } }),
        context,
      );
    },

    async final(task, runtime, context) {
      const started = Date.now();
      const { workerId } = task.state.checkpoint;
      const worker = (await runtime.conversation(workerId, context))!;
      const finalSubmission = await worker.submit(
        {
          type: "input",
          content: finalPrompt(task.input.topic),
          requestId: `job:${task.input.jobId}:final`,
        },
        context,
      );
      const settled = await finalSubmission.wait(context);
      if (settled.status !== "done") {
        await logPhaseUsage(
          runtime,
          workerId,
          context,
          task.input.jobId,
          "final",
          Date.now() - started,
          "outcome=failed",
        );
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "failed", error: { message: `final failed: ${settled.status}` } },
          }),
          context,
        );
        return;
      }
      const report = await runtime.snapshot(ReportDoc, workerId, context);
      await logPhaseUsage(
        runtime,
        workerId,
        context,
        task.input.jobId,
        "final",
        Date.now() - started,
        `report_chars=${report?.synthesis.length ?? 0}`,
      );
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: report?.synthesis ?? "" },
        }),
        context,
      );
    },
  },

  async abort(_task, runtime, context) {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});
