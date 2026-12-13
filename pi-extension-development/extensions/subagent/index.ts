/**
 * Delegate tool — routes file-editing tasks to a box-model subagent.
 *
 * One fresh pi process per call, isolated context, compact summary back.
 * The orchestrator calls this only when the user explicitly says to
 * delegate; reads stay local. Not for pi-durable-style background jobs.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { makeDefaultDeps, type SubagentDeps } from "./deps.ts";
import { runSubagent, type RunResult } from "./runner.ts";

export interface DelegateDetails extends RunResult {
  task: string;
}

function failureText(result: RunResult): string {
  return result.errorMessage ?? `Subagent ${result.status} with no output.`;
}

export function createDelegateTool(deps: SubagentDeps | (() => SubagentDeps)) {
  // Deps may be given directly (tests) or as a resolver: pi forbids action
  // methods such as getSettings() while the extension factory runs, so the
  // production path resolves its config on the first tool call instead.
  const resolveDeps = typeof deps === "function" ? deps : () => deps;
  return {
    name: "delegate",
    label: "Delegate",
    description:
      "Route a file-editing task to the box-model subagent (isolated pi process). Use ONLY when the user explicitly says to delegate this task and not write directly. All edit/write work for the task goes to the subagent; reads stay local. Returns the subagent's summary.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "The edit/write task to delegate, with the paths involved",
        },
      },
      required: ["task"],
    } as const satisfies ToolDefinition["parameters"],
    async execute(
      _toolCallId: string,
      params: { task: string },
      signal: AbortSignal,
    ): Promise<{ content: { type: "text"; text: string }[]; details: DelegateDetails }> {
      const resolved = resolveDeps();
      const result = await runSubagent(params.task, resolved, signal);
      const text =
        result.status === "completed"
          ? result.summary || "(subagent completed with no output)"
          : failureText(result);
      return { content: [{ type: "text", text }], details: { task: params.task, ...result } };
    },
  };
}

export default function (pi: ExtensionAPI): void {
  // Settings are resolved on the first tool call: pi's runtime rejects action
  // methods like getSettings() during extension loading. A bad or absent
  // namespace still fails loudly, as the tool call's error, and is not retried
  // with guessed values.
  let deps: SubagentDeps | undefined;
  pi.registerTool(
    createDelegateTool(() => {
      deps ??= makeDefaultDeps(pi.getSettings(), process.cwd());
      return deps;
    }),
  );
}
