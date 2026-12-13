/**
 * durable-watch — session-scoped watcher for durable agent jobs.
 *
 * A session that submits a job owns it: the `tool_result` of a successful
 * submit (`research_submit`) hands the job UUID to this extension, and from
 * then on the footer shows how
 * many of the session's jobs are still running, per agent, each with its
 * newest step number. A finished job is pushed to the session as a custom
 * message the moment the poll sees it: `pi.sendMessage` with `deliverAs:
 * "steer"` while a turn is active, and with `triggerTurn: true` when the
 * session is idle, so the agent wakes within one poll interval to pull its
 * status and report and summarize the result. Every owned job wakes the
 * session exactly once. Nothing is persisted: ownership, alerts and the
 * footer all die with the session.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  agentsFor,
  isSubmitTool,
  POLL_MS,
  readConfig,
  reportToolName,
  STATUS_KEY,
  type AgentDescriptor,
} from "./config.ts";
import { DEFAULT_DEPS, type DurableWatchDeps, type JobRow } from "./deps.ts";

/** tasks.status value that means the job is finished. */
const TERMINAL_STATUS = "terminal";

/**
 * True when a tool result comes from any watched agent's submit tool, whether
 * the session calls it directly or through MCP, where the name carries an
 * `mcp__<server>__` prefix (e.g. `mcp__researcher__research_submit`).
 */
export function isSubmitResult(toolName: string, agents: readonly AgentDescriptor[]): boolean {
  return agents.some((agent) => isSubmitTool(agent, toolName));
}

/** Custom message type of a delivered alert. */
const ALERT_CUSTOM_TYPE = "durable-watch-alert";

const JOB_ID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Alert content input: the finished job and the agent that owns it. */
interface Alert {
  agent: AgentDescriptor;
  jobId: string;
  brief: string;
}

/** State of one session; created per extension factory call, never persisted. */
interface WatchState {
  /** Job UUIDs this session submitted. */
  owned: Set<string>;
  /** Job UUIDs whose alert has already been sent to the session. */
  announced: Set<string>;
  /** Job UUIDs whose alert has entered the session. */
  delivered: Set<string>;
  /** Which agent each owned job belongs to, by job UUID. */
  agentOf: Map<string, AgentDescriptor>;
  /** Non-terminal jobs, keyed by agent id then job UUID. */
  active: Map<string, Map<string, JobRow>>;
  /** Clears the poll timer, or undefined when not polling. */
  timer: (() => void) | undefined;
  /** Latest handler context: the only place the footer UI is reachable from. */
  ctx: ExtensionContext | undefined;
  /**
   * Agents this session watches. Empty until session_start, because pi forbids
   * action methods such as getSettings() while the extension factory runs.
   */
  agents: readonly AgentDescriptor[];
}

const createSessionState = (): WatchState => ({
  owned: new Set<string>(),
  announced: new Set<string>(),
  delivered: new Set<string>(),
  agentOf: new Map<string, AgentDescriptor>(),
  active: new Map<string, Map<string, JobRow>>(),
  timer: undefined,
  ctx: undefined,
  agents: [],
});

/** First job UUID in a tool result's text content, if any. */
const extractJobId = (content: (TextContent | ImageContent)[]): string | undefined => {
  const text = content.map((item) => (item.type === "text" ? item.text : "")).join("");
  const match = JOB_ID_PATTERN.exec(text);
  return match?.[0];
};

const alertText = (alert: Alert): string => {
  const report = reportToolName(alert.agent);
  const status = alert.agent.statusTool;
  const brief = alert.brief === "" ? "" : ` '${alert.brief}'`;
  return (
    `${alert.agent.label} job ${alert.jobId}${brief} finished. Pull its status and report with ` +
    `${status}('${alert.jobId}') and ${report}('${alert.jobId}'), then give a concise summary and stop.`
  );
};

/**
 * The only slice of the theme the footer needs: the color renderer. Passing
 * just this keeps the footer builder a pure seam a test can drive with an
 * identity theme.
 */
export type FooterTheme = Pick<Theme, "fg">;

/** One agent's footer counts. */
export interface AgentCounts {
  readonly label: string;
  readonly running: number;
  readonly newestStep: number;
  readonly done: number;
}

/**
 * Footer rows in the repo's hooks format: accent label, colon,
 * colored state. Label and running count are accent, a done count is
 * dim; `error` stays reserved because this extension reports no failure
 * state. Pure: same counts in, same colored parts out.
 */
export function buildFooterParts(counts: readonly AgentCounts[], theme: FooterTheme): string[] {
  const parts: string[] = [];
  for (const agent of counts) {
    // The colon rides inside the themed label span: an uncolored separator
    // between label and state reads as a rendering glitch in the footer.
    if (agent.running > 0) {
      const running = `${agent.running} running (step ${agent.newestStep})`;
      parts.push(` ${theme.fg("accent", `${agent.label}:`)} ${theme.fg("accent", running)}`);
    }
    if (agent.done > 0) {
      parts.push(
        ` ${theme.fg("accent", `${agent.label}:`)} ${theme.fg("dim", `${agent.done} done`)}`,
      );
    }
  }
  return parts;
}

/**
 * Refresh the footer. Ownership is tracked per session, not per agent: each
 * watched agent reports its own running and finished counts from the jobs this
 * session submitted to it.
 */
const renderFooter = (state: WatchState): void => {
  const ctx = state.ctx;
  if (ctx === undefined || !ctx.hasUI) return;

  const counts: AgentCounts[] = state.agents.map((agent) => {
    const rows = state.active.get(agent.id);
    let newestStep = 0;
    for (const row of rows?.values() ?? []) {
      if (row.step > newestStep) newestStep = row.step;
    }
    let done = 0;
    for (const jobId of state.announced) {
      if (state.agentOf.get(jobId) === agent && !state.delivered.has(jobId)) done += 1;
    }
    return { label: agent.label, running: rows?.size ?? 0, newestStep, done };
  });

  const parts = buildFooterParts(counts, ctx.ui.theme);

  ctx.ui.setStatus(STATUS_KEY, parts.length === 0 ? undefined : parts.join("  "));
};

/** One agent's job rows; a failing database reads as no rows. */
const pollAgent = async (deps: DurableWatchDeps, agent: AgentDescriptor): Promise<JobRow[]> => {
  try {
    return await deps.queryJobs(agent.dbPath, agent.kind);
  } catch {
    return [];
  }
};

export const durableWatchExtension =
  (deps: DurableWatchDeps = DEFAULT_DEPS) =>
  (pi: ExtensionAPI): void => {
    const state = createSessionState();

    /**
     * Resolve config once the runtime exists. pi rejects action methods such as
     * getSettings() during extension loading, so this runs in session_start,
     * before the first poll: a bad or absent namespace throws there and pi
     * reports it, instead of the watcher polling a database nobody configured.
     */
    const configure = (): void => {
      if (state.agents.length > 0) return;
      state.agents = agentsFor(readConfig(pi.getSettings()));
    };

    /** Read every agent database once, then refresh the footer. Never throws. */
    const poll = async (): Promise<void> => {
      try {
        const batches = await Promise.all(state.agents.map((agent) => pollAgent(deps, agent)));
        for (const [index, rows] of batches.entries()) {
          const agent = state.agents[index];
          if (agent === undefined) continue;
          for (const row of rows) {
            if (!state.owned.has(row.jobId)) continue;
            state.agentOf.set(row.jobId, agent);
            if (row.status === TERMINAL_STATUS) {
              state.active.get(agent.id)?.delete(row.jobId);
              if (state.announced.has(row.jobId)) continue;

              // Mark the job delivered before sending: if the send throws,
              // the announced check blocks a retry storm on the next poll.
              state.announced.add(row.jobId);
              state.delivered.add(row.jobId);
              const content = alertText({ agent, jobId: row.jobId, brief: row.brief });
              const ctx = state.ctx;
              if (ctx !== undefined && !ctx.isIdle()) {
                // A turn is running: steer the alert into the session.
                pi.sendMessage(
                  { customType: ALERT_CUSTOM_TYPE, content, display: true },
                  { deliverAs: "steer" },
                );
              } else {
                // Idle: the send itself triggers the wake turn.
                pi.sendMessage(
                  { customType: ALERT_CUSTOM_TYPE, content, display: true },
                  { triggerTurn: true },
                );
              }
            } else {
              const active = state.active.get(agent.id) ?? new Map<string, JobRow>();
              active.set(row.jobId, row);
              state.active.set(agent.id, active);
            }
          }
        }
        renderFooter(state);
      } catch {
        // The poll is best-effort: a broken database, UI or timer never
        // reaches the session.
      }
    };

    pi.on("tool_result", (event, ctx) => {
      state.ctx = ctx;
      if (!isSubmitResult(event.toolName, state.agents) || event.isError) return;
      const jobId = extractJobId(event.content);
      if (jobId === undefined) return;
      state.owned.add(jobId);
      void poll();
    });

    pi.on("session_start", (_event, ctx) => {
      state.ctx = ctx;
      configure();
      state.timer = deps.makeInterval(() => void poll(), POLL_MS);
      void poll();
    });

    pi.on("session_shutdown", () => {
      const stop = state.timer;
      state.timer = undefined;
      if (stop !== undefined) stop();
    });
  };

export default durableWatchExtension();
