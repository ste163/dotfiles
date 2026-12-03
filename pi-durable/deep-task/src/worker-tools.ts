/**
 * worker-tools.ts — the five tools the deep-task worker is given.
 *
 * The worker runs its experiments with a full shell in its throwaway container
 * and checkpoints through two durable document sinks. Nothing here touches
 * podman, the filesystem, or the network directly: the container boundary is
 * the injected `ContainerDriver` (stdin forwarding lives in the driver), and
 * the findings/report documents arrive as injected callbacks. File tools stay
 * inside the task workspace — a path with a ".." segment, or an absolute path,
 * is refused before any command runs.
 */

import { Buffer } from "node:buffer";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { ContainerDriver, ContainerInfo } from "./container.ts";

/** Everything the worker tools act on, injected so specs drive every path. */
export interface WorkerToolDeps {
  driver: ContainerDriver;
  container: ContainerInfo;
  /** Workspace directory inside the container the file tools are bound to. */
  workspace: string;
  /** Checkpoint one synthesis of findings to the durable document. */
  writeFindings(text: string): Promise<void>;
  /** Commit the deliverable (the report markdown) to the durable document. */
  writeReport(markdown: string): Promise<void>;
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

const runCommandTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "run_command",
    description:
      "Run a full shell command inside the task's throwaway container. Returns the exit code with stdout, and stderr when the command wrote any.",
    parameters: obj({ command: str({ description: "Shell command to run in the container" }) }),
    async execute(args) {
      const result = await deps.driver.exec(deps.container, args.command);
      const parts = [`exit ${result.exitCode}: ${result.stdout}`];
      if (result.stderr !== "") parts.push(`stderr: ${result.stderr}`);
      return textResult(parts.join("\n"));
    },
  });

const readFileTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "read_file",
    description: "Read one file from the task workspace. Paths are workspace-relative only.",
    parameters: obj({ path: str({ description: "Workspace-relative file path to read" }) }),
    async execute(args) {
      const rejection = pathSafetyError(args.path);
      if (rejection !== null) return textResult(rejection);
      const result = await deps.driver.exec(deps.container, `cat ${deps.workspace}/${args.path}`);
      if (result.exitCode !== 0) {
        return textResult(`read failed: exit ${result.exitCode}: ${result.stderr}`);
      }
      return textResult(result.stdout);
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
    async execute(args) {
      const rejection = pathSafetyError(args.path);
      if (rejection !== null) return textResult(rejection);
      const result = await deps.driver.exec(
        deps.container,
        `sh -c 'cat > ${deps.workspace}/${args.path}'`,
        { input: args.content },
      );
      if (result.exitCode !== 0) {
        return textResult(`write failed: exit ${result.exitCode}: ${result.stderr}`);
      }
      const bytes = Buffer.byteLength(args.content, "utf8");
      return textResult(`written ${args.path} (${bytes} bytes)`);
    },
  });

const recordFindingsTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "record_findings",
    description: "Checkpoint one synthesis of findings to the durable findings document.",
    parameters: obj({ text: str({ description: "Synthesis of what was learned" }) }),
    async execute(args) {
      await deps.writeFindings(args.text);
      return textResult("recorded");
    },
  });

const recordReportTool = (deps: WorkerToolDeps) =>
  defineTool({
    name: "record_report",
    description:
      "Write the deliverable: the report markdown, committed to the durable report document.",
    parameters: obj({ markdown: str({ description: "Full report markdown" }) }),
    async execute(args) {
      await deps.writeReport(args.markdown);
      return textResult("report written");
    },
  });

/**
 * Build the worker's five tools: `run_command`, `read_file`, `write_file`,
 * `record_findings`, `record_report`. Pure against the injected deps — the
 * driver owns podman, the sinks own the documents.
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
