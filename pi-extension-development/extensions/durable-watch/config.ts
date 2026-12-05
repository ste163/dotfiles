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
  /** tasks.kind of this agent's job rows (the plain name; the column stores it JSON-encoded). */
  kind: string;
  /** Tool a session calls to queue a job; its result carries the job UUID. */
  submitTool: string;
  /** Tools the alert tells the session to call for a finished job. */
  statusTool: string;
  reportTool: string;
}

/** deep-task's job database, overridable per machine with DEEP_TASK_DB. */
const deepTaskDbPath = (): string =>
  process.env["DEEP_TASK_DB"] ?? join(homedir(), ".pi", "agent", "durable", "deep-task.sqlite");

/** The researcher's job database, overridable per machine with RESEARCH_DB. */
const researchDbPath = (): string =>
  process.env["RESEARCH_DB"] ?? join(homedir(), ".pi", "agent", "durable", "research.sqlite");

/** The agents the watcher polls, in footer order. */
export const AGENTS: readonly AgentDescriptor[] = [
  {
    id: "durable-task",
    label: "durable-task",
    dbPath: deepTaskDbPath(),
    kind: "deep-task",
    submitTool: "task_submit",
    statusTool: "task_status",
    reportTool: "task_report",
  },
  {
    id: "researcher",
    label: "research",
    dbPath: researchDbPath(),
    kind: "research.job",
    submitTool: "research_submit",
    statusTool: "research_status",
    reportTool: "research_report",
  },
];

/** Interval between job polls, in milliseconds. */
export const POLL_MS = 5000;

/** Key this extension owns in the footer status slot. */
export const STATUS_KEY = "durable-watch";

/**
 * Tool a session calls to pull the full report of a job on this agent.
 * Declared on the descriptor; the helper keeps call sites stable.
 */
export const reportToolName = (agent: AgentDescriptor): string => agent.reportTool;

/** True when a tool result is this agent's submit tool, bare or MCP-prefixed. */
export const isSubmitTool = (agent: AgentDescriptor, toolName: string): boolean =>
  toolName === agent.submitTool || toolName.endsWith(`__${agent.submitTool}`);
