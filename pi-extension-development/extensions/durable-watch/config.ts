/**
 * durable-watch configuration: the agents it follows, the polling knobs, and
 * the agent-specific tool names the alerts quote.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** One durable agent whose jobs this session can watch. */
export interface AgentDescriptor {
  /** Stable id; the switch key for agent-specific names. */
  id: string;
  /** Label shown in the footer and in alerts. */
  label: string;
  /** Path of the agent's SQLite job database. */
  dbPath: string;
}

/** deep-task's job database, overridable per machine with DEEP_TASK_DB. */
const deepTaskDbPath = (): string =>
  process.env["DEEP_TASK_DB"] ?? join(homedir(), ".pi", "agent", "durable", "deep-task.sqlite");

/** The agents the watcher polls, in footer order. */
export const AGENTS: readonly AgentDescriptor[] = [
  {
    id: "durable-task",
    label: "durable-task",
    dbPath: deepTaskDbPath(),
  },
];

/** Interval between job polls, in milliseconds. */
export const POLL_MS = 5000;

/** Key this extension owns in the footer status slot. */
export const STATUS_KEY = "durable-watch";

/**
 * Tool a session calls to pull the full report of a job on this agent.
 * New agents get their own case; the default keeps the deep-task name.
 */
export const reportToolName = (agent: AgentDescriptor): string => {
  switch (agent.id) {
    case "durable-task":
      return "task_report";
    default:
      return "task_report";
  }
};
