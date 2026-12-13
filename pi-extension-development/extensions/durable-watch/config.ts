/**
 * durable-watch configuration: the agent it follows, the polling knobs, and
 * the agent-specific tool names the alerts quote.
 *
 * The database path is the one thing that varies by machine, so it lives in
 * the `durable-watch` settings namespace and is required: there is no default
 * and no environment variable, and a missing or misspelled namespace throws a
 * ConfigError naming the key instead of silently watching nothing. Polling
 * interval, status key, and tool names are product constants, not config.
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

/** The settings namespace this extension reads. */
export const SETTINGS_KEY = "durable-watch";

/** Machine-local wiring for the watcher. */
export interface DurableWatchConfig {
  /** Path of the researcher's SQLite job database. A leading `~/` expands. */
  dbPath: string;
}

const KNOWN_KEYS: readonly string[] = ["dbPath"];

/** A bad setting, named so the reader knows which key to fix. */
export class ConfigError extends Error {
  readonly key: string | undefined;
  readonly path: string | undefined;

  constructor(message: string, key?: string, path?: string) {
    super(message);
    this.name = "ConfigError";
    this.key = key;
    this.path = path;
  }
}

/** Expand a leading `~/` against the home directory; anything else is literal. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/**
 * Read and validate the `durable-watch` namespace. Absent is an error, never a
 * default path: watching the wrong database is silent, so it must not happen.
 */
export function readConfig(settings: unknown): DurableWatchConfig {
  if (settings === null || typeof settings !== "object") {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  // SAFETY: `pi.getSettings()` returns the parsed settings object, and
  // settings.json allows top-level keys beyond the typed `Settings` schema
  // (which has no `durable-watch` member). The value read here is validated
  // below before any field is used.
  const namespace = (settings as Record<string, unknown>)[SETTINGS_KEY];
  if (namespace === undefined) {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  if (namespace === null || typeof namespace !== "object" || Array.isArray(namespace)) {
    throw new ConfigError(`settings.json "${SETTINGS_KEY}" must be an object`, SETTINGS_KEY);
  }
  const source = namespace as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!KNOWN_KEYS.includes(key)) {
      throw new ConfigError(`unknown ${SETTINGS_KEY} setting "${key}"`, key);
    }
  }
  const raw = source["dbPath"];
  if (raw === undefined) {
    throw new ConfigError(`settings.json is missing ${SETTINGS_KEY}.dbPath`, "dbPath");
  }
  if (typeof raw !== "string") {
    throw new ConfigError(`${SETTINGS_KEY}.dbPath must be a string`, "dbPath");
  }
  const dbPath = expandHome(raw.trim());
  if (dbPath === "") {
    throw new ConfigError(`${SETTINGS_KEY}.dbPath must not be empty`, "dbPath");
  }
  return { dbPath };
}

/** The agents the watcher polls, built per load from config. */
export function agentsFor(config: DurableWatchConfig): readonly AgentDescriptor[] {
  return [
    {
      id: "researcher",
      label: "research",
      dbPath: config.dbPath,
      kind: "research.job",
      submitTool: "research_submit",
      statusTool: "research_status",
      reportTool: "research_report",
    },
  ];
}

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
