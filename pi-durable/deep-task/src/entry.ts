/**
 * entry.ts — production entrypoint spawned by pi via mcp.json.
 *
 * Not imported by tests (V8 coverage only measures loaded files), so the real
 * filesystem and network wiring lives here. Boot deliberately never resumes:
 * a job interrupted by process death stays frozen at its checkpoint until a
 * tool call arms the scheduler, so nothing touches the model on start.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type TaskId, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { type ContainerDriver, sweepBootOrphans } from "./container.ts";
import { readConstants } from "./constants.ts";
import { buildPodmanDriver, deepTaskDbPath, durableDirPath, openHarness } from "./harness.ts";
import { deepTaskToolsDefaults, registerDeepTaskTools } from "./mcp-tools.ts";
import { JobsDoc, logSnippet, setTaskLogger, taskLog, type DeepTaskResult } from "./task.ts";

/**
 * The production MCP server. Declares the logging capability so
 * sendLoggingMessage notifications reach pi and land in mcp.log even when the
 * client does not negotiate logging itself.
 */
export function createDeepTaskServer(): McpServer {
  return new McpServer({ name: "deep-task", version: "0.1.0" }, { capabilities: { logging: {} } });
}

/** Open the durable harness on Node SQLite, wiring harness.ts's opener seam. */
export async function buildProductionHarness(dbPath: string): Promise<Harness> {
  const storage = await openNodeSqliteStorage(dbPath);
  return openHarness({
    storage,
    opener: (store, options, context) => Harness.open(store, options as never, context),
  });
}

/**
 * Hard bound on a graceful shutdown: a `harness.close()` blocked behind a task
 * that never settles must not keep the process alive.
 */
const SHUTDOWN_DEADLINE_MS = 3000;

/** Hard bound on the fatal path's best-effort close. */
const FATAL_CLOSE_DEADLINE_MS = 3000;

/** One log-safe line out of an unknown error. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return logSnippet(message === "" ? "unknown error" : message);
}

/**
 * Emit one metric line through task.ts's logger seam without letting the log
 * channel kill the process. The seam sends over the MCP transport, and a
 * transport pi has already closed answers with a rejection: the `void` in front
 * of that promise is a voided rejection, which arrives as an unhandled rejection
 * and takes the server (and the durable job running in it) down. The send is
 * caught, and the call itself is wrapped, so a log line that cannot travel is
 * simply dropped.
 */
function taskLogQuiet(message: string): void {
  try {
    taskLog(message);
  } catch {
    // The log channel is gone; a metric with nowhere to go is dropped.
  }
}

/**
 * Process-level guards. Every async path in this server ends up handing its
 * failure to a transport pi can close at any moment: an EPIPE on the MCP stdio,
 * a `sendLoggingMessage` whose peer is already gone, an SDK keepalive that
 * rejects after the socket closed. Node's default answer to those is an uncaught
 * exception that kills the process mid-job, with no checkpoint commit and no
 * teardown. Both events are answered here the same way: one log line, the
 * best-effort close, exit 1. Neither handler rethrows, and neither can be
 * wedged: the unref'd deadline fires when the close never settles.
 */
function installProcessGuards(close: () => Promise<void>): void {
  let exiting = false;
  const bail = (label: string, error: unknown): void => {
    if (exiting) return;
    exiting = true;
    taskLogQuiet(`phase=fatal source=${label} error=${errorText(error)}`);
    const deadline = setTimeout(() => process.exit(1), FATAL_CLOSE_DEADLINE_MS);
    deadline.unref();
    void close()
      .catch(() => undefined)
      .finally(() => process.exit(1));
  };
  process.on("uncaughtException", (error: Error) => {
    bail("uncaught_exception", error);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    bail("unhandled_rejection", reason);
  });
}

/** The only durable task state the boot sweep reads: the status string. */
type SweepTaskState = { status?: string };

/**
 * Boot-time reclaim of containers a previous process left behind, run exactly
 * once before the server answers a single request.
 *
 * The ledger in `JobsDoc` is the authority on which container belongs to which
 * job: a prefix container no ledger entry claims (a job-less leftover, e.g. a
 * spawn whose submit was interrupted) is removed, and one whose job's task is
 * terminal is removed. Every other container is kept — a job the engine can
 * resume works in the container it already has, so a running job's container is
 * never touched.
 *
 * Never fatal: a missing podman, a refused `ps`, a durable read that fails all
 * end as one log line, and boot serves anyway. The sweep is read-only on the
 * durable state.
 */
export async function runBootSweep(harness: Harness, driver: ContainerDriver): Promise<void> {
  const prefix = readConstants().containerPrefix;
  try {
    const jobs = await harness.snapshot(JobsDoc, BACKGROUND_CONTEXT);
    // Container name -> task id. `containerName` is the "" placeholder until
    // the worker records the spawned container, so placeholders claim nothing.
    const taskIds = new Map<string, number>();
    for (const entry of Object.values(jobs?.jobs ?? {})) {
      if (entry.containerName !== "") taskIds.set(entry.containerName, entry.taskId);
    }
    const counts = await sweepBootOrphans(driver, prefix, async (name) => {
      const taskId = taskIds.get(name);
      if (taskId === undefined) return true;
      // SAFETY: the ledger persists the task id as a plain number minted by
      // tx.createTask for DeepTask; TaskId is a brand over that same value.
      const record = await harness.getTask(
        taskId as unknown as TaskId<DeepTaskResult>,
        BACKGROUND_CONTEXT,
      );
      return (record?.state as SweepTaskState | undefined)?.status === "terminal";
    });
    taskLogQuiet(`phase=sweep removed=${counts.removed} kept=${counts.kept}`);
  } catch (error: unknown) {
    // A sweep that cannot enumerate containers removed nothing, and boot
    // continues: containers outlive the process that left them, by design.
    taskLogQuiet(`phase=sweep ok=false error=${errorText(error)}`);
  }
}

export async function main(): Promise<void> {
  const homeDir = homedir();
  mkdirSync(durableDirPath(homeDir), { recursive: true });
  const harness = await buildProductionHarness(deepTaskDbPath(homeDir));
  // No auto-resume: work interrupted by process death stays at its checkpoint,
  // and no model call happens before a tool asks for progress.
  const server = createDeepTaskServer();
  registerDeepTaskTools(server, deepTaskToolsDefaults(harness));

  // Stream job/phase/tool metrics to pi's MCP log channel (mcp.log) in real time.
  setTaskLogger((message: string) => {
    try {
      server
        .sendLoggingMessage({ level: "info", logger: "deep-task", data: message })
        .catch(() => undefined);
    } catch {
      // A closed transport cannot take the log call down with it.
    }
  });

  // One boot sweep, before the transport: the prefix containers of a previous
  // process are reclaimed here, never while a client is watching, and never by
  // a path that can refuse to boot.
  await runBootSweep(harness, buildPodmanDriver());

  // Guards before the transport: the first failure the process sees is answered
  // here, not by Node's default of dying on the spot.
  const closeBestEffort = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
  };
  installProcessGuards(closeBestEffort);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // pi closing sends SIGTERM / closes stdin: close the harness gracefully so
  // every checkpoint is durable and the job resumes from it next session.
  let closing = false;
  const shutdown = async (): Promise<void> => {
    // Idempotent: SIGTERM and the stdin close both fire, and a fatal bail can
    // arrive while this is running.
    if (closing) return;
    closing = true;
    setTaskLogger(undefined);
    // Unref'd deadline: a clean shutdown exits well before it can fire, so it
    // only ever answers a close that never settles.
    const deadline = setTimeout(() => process.exit(0), SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    // Every awaited call answers on its own: a server that refuses to close is
    // not a reason to skip the harness checkpoint close, and neither is a
    // harness that never settles.
    await server.close().catch(() => undefined);
    await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    process.exit(0);
  };

  process.stdin.on("close", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
