/**
 * durable-watch — session-scoped watcher for durable deep-task jobs.
 *
 * A session that submits a deep-task job owns it: the `tool_result` of a
 * successful `task_submit` hands the job UUID to this extension, and from
 * then on the footer shows how many of the session's jobs are still running
 * (with the newest step number). A finished job is pushed to the session as
 * a custom message the moment the poll sees it: `pi.sendMessage` with
 * `deliverAs: "steer"` while a turn is active, and with `triggerTurn: true`
 * when the session is idle, so the agent wakes within one poll interval to
 * pull `task_status` and `task_report` and summarize the result. Every owned
 * job wakes the session exactly once. Nothing is persisted: ownership, alerts
 * and the footer all die with the session.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { AGENTS, POLL_MS, STATUS_KEY, reportToolName, type AgentDescriptor } from "./config.ts";
import { DEFAULT_DEPS, type DurableWatchDeps, type JobRow } from "./deps.ts";

/** tasks.status value that means the job is finished. */
const TERMINAL_STATUS = "terminal";

/**
 * True for a `task_submit` result, whether the session calls the tool
 * directly or through MCP, where the name carries an `mcp__<server>__`
 * prefix (e.g. `mcp__deep_task__task_submit`).
 */
export function isSubmitResult(toolName: string): boolean {
  return toolName === "task_submit" || toolName.endsWith("__task_submit");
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
  /** Non-terminal jobs, keyed by job UUID. */
  active: Map<string, JobRow>;
  /** Clears the poll timer, or undefined when not polling. */
  timer: (() => void) | undefined;
  /** Latest handler context: the only place the footer UI is reachable from. */
  ctx: ExtensionContext | undefined;
}

const createSessionState = (): WatchState => ({
  owned: new Set<string>(),
  announced: new Set<string>(),
  delivered: new Set<string>(),
  active: new Map<string, JobRow>,
  timer: undefined,
  ctx: undefined,
});

/** First job UUID in a tool result's text content, if any. */
const extractJobId = (content: (TextContent | ImageContent)[]): string | undefined => {
  const text = content.map((item) => (item.type === "text" ? item.text : "")).join("");
  const match = JOB_ID_PATTERN.exec(text);
  return match?.[0];
};

const alertText = (alert: Alert): string => {
  const report = reportToolName(alert.agent);
  const brief = alert.brief === "" ? "" : ` '${alert.brief}'`;
  return (
    `${alert.agent.label} job ${alert.jobId}${brief} finished. Pull its status and report with ` +
    `task_status('${alert.jobId}') and ${report}('${alert.jobId}'), then give a concise summary and stop.`
  );
};

/**
 * The only slice of the theme the footer needs: the color renderer. Passing
 * just this keeps the footer builder a pure seam a test can drive with an
 * identity theme.
 */
export type FooterTheme = Pick<Theme, "fg">;

/**
 * Footer rows in the repo's hooks/plan-mode format: accent label, two
 * spaces, colored state. Label and running count are accent, a done count is
 * dim; `error` stays reserved because this extension reports no failure
 * state. Pure: same counts in, same colored parts out.
 */
export function buildFooterParts(
  agents: readonly { readonly label: string }[],
  counts: { readonly running: number; readonly newestStep: number; readonly done: number },
  theme: FooterTheme,
): string[] {
  const parts: string[] = [];
  for (const agent of agents) {
    if (counts.running > 0) {
      const running = `${counts.running} running (step ${counts.newestStep})`;
      parts.push(` ${theme.fg("accent", agent.label)}  ${theme.fg("accent", running)}`);
    }
    if (counts.done > 0) {
      parts.push(` ${theme.fg("accent", agent.label)}  ${theme.fg("dim", `${counts.done} done`)}`);
    }
  }
  return parts;
}

/**
 * Refresh the footer. Ownership is tracked per session, not per agent, and
 * AGENTS holds the deep-task descriptor today, so the counts below belong to
 * the agent whose label is rendered.
 */
const renderFooter = (state: WatchState): void => {
  const ctx = state.ctx;
  if (ctx === undefined || !ctx.hasUI) return;

  let newestStep = 0;
  for (const row of state.active.values()) {
    if (row.step > newestStep) newestStep = row.step;
  }
  let done = 0;
  for (const jobId of state.announced) {
    if (!state.delivered.has(jobId)) done += 1;
  }
  const counts = { running: state.active.size, newestStep, done };

  const parts = buildFooterParts(AGENTS, counts, ctx.ui.theme);

  ctx.ui.setStatus(STATUS_KEY, parts.length === 0 ? undefined : parts.join("  "));
};

/** One agent's job rows; a failing database reads as no rows. */
const pollAgent = async (deps: DurableWatchDeps, agent: AgentDescriptor): Promise<JobRow[]> => {
  try {
    return await deps.queryJobs(agent.dbPath);
  } catch {
    return [];
  }
};

export const durableWatchExtension =
  (deps: DurableWatchDeps = DEFAULT_DEPS) =>
  (pi: ExtensionAPI): void => {
    const state = createSessionState();

    /** Read every agent database once, then refresh the footer. Never throws. */
    const poll = async (): Promise<void> => {
      try {
        const batches = await Promise.all(AGENTS.map((agent) => pollAgent(deps, agent)));
        for (const [index, rows] of batches.entries()) {
          const agent = AGENTS[index];
          if (agent === undefined) continue;
          for (const row of rows) {
            if (!state.owned.has(row.jobId)) continue;
            if (row.status === TERMINAL_STATUS) {
              state.active.delete(row.jobId);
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
              state.active.set(row.jobId, row);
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
      if (!isSubmitResult(event.toolName) || event.isError) return;
      const jobId = extractJobId(event.content);
      if (jobId === undefined) return;
      state.owned.add(jobId);
      void poll();
    });

    pi.on("session_start", (_event, ctx) => {
      state.ctx = ctx;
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
