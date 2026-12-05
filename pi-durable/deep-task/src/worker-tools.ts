/**
 * worker-tools.ts — the five tools the deep-task worker is given.
 *
 * The worker runs its experiments with a full shell in its throwaway container
 * and checkpoints through two durable document sinks. Nothing here touches
 * podman, the filesystem, or the network directly: the container boundary is
 * the injected `ContainerDriver` (stdin forwarding lives in the driver), and
 * the findings/report documents arrive as injected callbacks. The tools are
 * registry-level, so nothing is bound to one job at construction: every call
 * resolves its container from the durable ledger through the execution api, and
 * the durable writes go through that same api. File tools stay inside the task
 * workspace — a path with a ".." segment, or an absolute path, is refused
 * before any command runs.
 */

import { Buffer } from "node:buffer";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { ContainerDriver, ContainerInfo } from "./container.ts";
import { TOOL_HEARTBEAT_MS } from "./constants.ts";
import { taskLog } from "./task.ts";

/** Everything the worker tools act on, injected so specs drive every path. */
export interface WorkerToolDeps {
  driver: ContainerDriver;
  /** Workspace directory inside the container the file tools are bound to. */
  workspace: string;
  /** Resolve the calling worker conversation's container from the durable ledger. */
  resolveContainer(api: ToolExecutionApi): Promise<ContainerInfo>;
  /** Checkpoint one synthesis of findings to the durable document. */
  writeFindings(api: ToolExecutionApi, text: string): Promise<void>;
  /** Commit the deliverable (the report markdown) to the durable document. */
  writeReport(api: ToolExecutionApi, markdown: string): Promise<void>;
}

/** One tool result carrying `text` as its only output item. */
function textResult(text: string) {
  return { output: [{ type: "text" as const, text }] };
}

/**
 * Refuse paths that leave the workspace: an absolute path, or any path with a
 * ".." segment. Returns the worker-facing error text, or null when the path is
 * workspace-relative.
 */
function pathSafetyError(path: string): string | null {
  if (path.startsWith("/")) {
    return `invalid path: ${path} (absolute paths are not allowed; use a workspace-relative path)`;
  }
  if (path.split("/").includes("..")) {
    return `invalid path: ${path} (".." segments are not allowed; use a workspace-relative path)`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Liveness heartbeat

/**
 * Arm the call's liveness heartbeat: every `TOOL_HEARTBEAT_MS` while the call
 * executes, publish `"running: <ms> elapsed"` through `api.details()`, which
 * refreshes the call's `pi.live` tool slot. A running tool call is activity for
 * the stall watchdog in task.ts, and a container exec that streams nothing would
 * otherwise leave the step looking wedged.
 *
 * Returns the stop function: the call clears the timer in its `finally`, so no
 * handle outlives it. The timer is unref'd, so a heartbeat never keeps the
 * process alive. Every heartbeat failure is swallowed — a details commit that
 * rejects, throws, or is absent on an injected api never breaks the call whose
 * liveness it reports.
 */
function startHeartbeat(api: ToolExecutionApi, context: Context): () => void {
  const started = Date.now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const beat = (): void => {
    if (stopped) return;
    publishHeartbeat(api, context, `running: ${String(Date.now() - started)} elapsed`);
    timer = setTimeout(beat, TOOL_HEARTBEAT_MS);
    timer.unref();
  };
  timer = setTimeout(beat, TOOL_HEARTBEAT_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** One heartbeat publication, failures ignored on every channel they can fail on. */
function publishHeartbeat(api: ToolExecutionApi, context: Context, text: string): void {
  try {
    const published = api.details(text, context);
    if (published !== undefined) published.catch(() => undefined);
  } catch {
    // Liveness is advisory: a heartbeat that cannot publish never reaches the call it reports.
  }
}

const runCommandTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "run_command",
    description:
      "Run a full shell command inside the task's throwaway container. Returns the exit code with stdout, and stderr when the command wrote any.",
    parameters: obj({ command: str({ description: "Shell command to run in the container" }) }),
    async execute(args, api, context) {
      const stopHeartbeat = startHeartbeat(api, context);
      const started = Date.now();
      try {
        const container = await deps.resolveContainer(api);
        const result = await deps.driver.exec(container, args.command);
        taskLog(
          `tool=run_command ms=${Date.now() - started} exit=${result.exitCode} chars=${result.stdout.length + result.stderr.length}`,
        );
        const parts = [`exit ${result.exitCode}: ${result.stdout}`];
        if (result.stderr !== "") parts.push(`stderr: ${result.stderr}`);
        return textResult(parts.join("\n"));
      } finally {
        stopHeartbeat();
      }
    },
  });

const readFileTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "read_file",
    description: "Read one file from the task workspace. Paths are workspace-relative only.",
    parameters: obj({ path: str({ description: "Workspace-relative file path to read" }) }),
    async execute(args, api, context) {
      const rejection = pathSafetyError(args.path);
      if (rejection !== null) return textResult(rejection);
      const stopHeartbeat = startHeartbeat(api, context);
      const started = Date.now();
      try {
        const container = await deps.resolveContainer(api);
        const result = await deps.driver.exec(container, `cat ${deps.workspace}/${args.path}`);
        taskLog(`tool=read_file ms=${Date.now() - started} exit=${result.exitCode}`);
        if (result.exitCode !== 0) {
          return textResult(`read failed: exit ${result.exitCode}: ${result.stderr}`);
        }
        return textResult(result.stdout);
      } finally {
        stopHeartbeat();
      }
    },
  });

const writeFileTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "write_file",
    description:
      "Write one file in the task workspace; the content is streamed to the container on stdin. Paths are workspace-relative only.",
    parameters: obj({
      path: str({ description: "Workspace-relative file path to write" }),
      content: str({ description: "Full file content" }),
    }),
    async execute(args, api, context) {
      const rejection = pathSafetyError(args.path);
      if (rejection !== null) return textResult(rejection);
      const stopHeartbeat = startHeartbeat(api, context);
      const started = Date.now();
      try {
        const container = await deps.resolveContainer(api);
        const result = await deps.driver.exec(
          container,
          `sh -c 'cat > ${deps.workspace}/${args.path}'`,
          { input: args.content },
        );
        taskLog(`tool=write_file ms=${Date.now() - started} exit=${result.exitCode}`);
        if (result.exitCode !== 0) {
          return textResult(`write failed: exit ${result.exitCode}: ${result.stderr}`);
        }
        const bytes = Buffer.byteLength(args.content, "utf8");
        return textResult(`written ${args.path} (${bytes} bytes)`);
      } finally {
        stopHeartbeat();
      }
    },
  });

const recordFindingsTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "record_findings",
    description: "Checkpoint one synthesis of findings to the durable findings document.",
    parameters: obj({ text: str({ description: "Synthesis of what was learned" }) }),
    async execute(args, api) {
      const started = Date.now();
      await deps.writeFindings(api, args.text);
      taskLog(`tool=record_findings ms=${Date.now() - started}`);
      return textResult("recorded");
    },
  });

const recordReportTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "record_report",
    description:
      "Write the deliverable: the report markdown, committed to the durable report document.",
    parameters: obj({ markdown: str({ description: "Full report markdown" }) }),
    async execute(args, api) {
      const started = Date.now();
      await deps.writeReport(api, args.markdown);
      taskLog(`tool=record_report ms=${Date.now() - started}`);
      return textResult("report written");
    },
  });

/**
 * Build the worker's five tools: `run_command`, `read_file`, `write_file`,
 * `record_findings`, `record_report`. Pure against the injected deps — the
 * driver owns podman, the sinks own the documents, and the ledger owns the
 * container each call runs in.
 */
export function buildWorkerTools(deps: WorkerToolDeps) {
  return [
    runCommandTool(deps),
    readFileTool(deps),
    writeFileTool(deps),
    recordFindingsTool(deps),
    recordReportTool(deps),
  ];
}
