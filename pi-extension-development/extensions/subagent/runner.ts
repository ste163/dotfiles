/**
 * Spawns one fresh pi process per delegated task (JSON mode), pointed at
 * the box model with the bundled worker prompt. Returns a compact summary
 * so the orchestrator's context never carries file contents.
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ProbeResult, SubagentDeps } from "./deps.ts";

export interface UsageStats {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
}

export type RunStatus = "completed" | "failed" | "aborted";

export interface RunResult {
  status: RunStatus;
  exitCode: number | null;
  /** Final assistant text, truncated to the configured cap. */
  summary: string;
  usage: UsageStats;
  stderr: string;
  model?: string | undefined;
  stopReason?: string | undefined;
  errorMessage?: string | undefined;
}

const EMPTY_USAGE: UsageStats = {
  turns: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
};

/** Abort grace period before SIGKILL follows SIGTERM. */
const KILL_GRACE_MS = 5000;

function getFinalOutput(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    // Indices inside the loop bounds always hold a message. SAFETY: the loop
    // only runs while i >= 0, so messages[i] is defined.
    const message = messages[i] as Message;
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (typeof part !== "string" && part.type === "text") return part.text;
    }
  }
  return "";
}

function truncateToCap(text: string, cap: number): string {
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  let truncated = text.slice(0, cap);
  while (Buffer.byteLength(truncated, "utf8") > cap) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

function isMessageEvent(event: unknown): event is { type: "message_end"; message: Message } {
  if (typeof event !== "object" || event === null) return false;
  const candidate = event as { type?: unknown; message?: unknown };
  return (
    candidate.type === "message_end" &&
    typeof candidate.message === "object" &&
    candidate.message !== null
  );
}

function isRelevantRole(message: Message): boolean {
  return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

/** Human reason for a failed probe: failure text, then a fallback. */
function describeProbeFailure(result: ProbeResult): string {
  if (result.error !== undefined) return result.error;
  return "probe failed";
}

/**
 * Ask the box model host whether it accepts TCP connections. Returns the
 * failure message, or `null` when the run may proceed. A rejection counts
 * as unreachable, and an empty `probeHost` skips the probe entirely.
 */
async function probeModelEndpoint(deps: SubagentDeps): Promise<string | null> {
  const { probeHost, probePort, probeTimeoutMs } = deps.config;
  if (!probeHost) return null;

  let result: ProbeResult;
  try {
    result = await deps.probe(probeHost, probePort, probeTimeoutMs);
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (result.ok) return null;
  return `Subagent model unreachable at ${probeHost}:${probePort}: ${describeProbeFailure(result)}`;
}

interface MessageEndHandler {
  (message: Message): void;
}

function makeLineHandler(onMessageEnd: MessageEndHandler): (line: string) => void {
  return (line) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (isMessageEvent(parsed) && isRelevantRole(parsed.message)) {
      onMessageEnd(parsed.message);
    }
  };
}

function buildArgs(task: string, deps: SubagentDeps): string[] {
  return [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--model",
    deps.config.model,
    "--append-system-prompt",
    deps.workerPromptPath,
    `Task: ${task}`,
  ];
}

export async function runSubagent(
  task: string,
  deps: SubagentDeps,
  signal?: AbortSignal,
): Promise<RunResult> {
  if (signal?.aborted) {
    return {
      status: "aborted",
      exitCode: null,
      summary: "",
      usage: { ...EMPTY_USAGE },
      stderr: "",
      errorMessage: "Subagent was aborted before starting",
    };
  }

  const probeFailure = await probeModelEndpoint(deps);
  if (probeFailure !== null) {
    return {
      status: "failed",
      exitCode: null,
      summary: "",
      usage: { ...EMPTY_USAGE },
      stderr: "",
      errorMessage: probeFailure,
    };
  }

  const messages: Message[] = [];
  const usage: UsageStats = { ...EMPTY_USAGE };
  let model: string | undefined;
  let stopReason: string | undefined;
  let errorMessage: string | undefined;

  const processLine = makeLineHandler((message) => {
    messages.push(message);
    if (message.role === "assistant") {
      usage.turns++;
      usage.input += message.usage.input;
      usage.output += message.usage.output;
      usage.cacheRead += message.usage.cacheRead;
      usage.cacheWrite += message.usage.cacheWrite;
      usage.cost += message.usage.cost.total;
      usage.contextTokens = message.usage.totalTokens;
      model = message.model;
      stopReason = message.stopReason;
      errorMessage = message.errorMessage;
    }
  });

  return await new Promise<RunResult>((resolve) => {
    let settled = false;
    let exited = false;
    let wasAborted = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let buffer = "";
    let stderr = "";
    let child: ReturnType<SubagentDeps["spawnProcess"]>;

    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      signal?.removeEventListener("abort", abortProcess);
      resolve(result);
    };

    const abortProcess = () => {
      if (exited) return;
      if (!child.kill("SIGTERM")) return;
      wasAborted = true;
      killTimer = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
    };

    try {
      child = deps.spawnProcess("pi", buildArgs(task, deps), { cwd: deps.cwd });
    } catch (error) {
      finish({
        status: "failed",
        exitCode: null,
        summary: "",
        usage,
        stderr: "",
        errorMessage: `Failed to spawn subagent: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    child.onStdout((data) => {
      const lines = data.split("\n");
      lines[0] = buffer + lines[0];
      // SAFETY: split() always yields at least one element, so pop() is defined.
      buffer = lines.pop() as string;
      for (const line of lines) processLine(line);
    });
    child.onStderr((data) => {
      stderr += data;
    });
    child.onClose((code, terminationSignal) => {
      exited = true;
      if (buffer.trim()) processLine(buffer);
      const summary = truncateToCap(getFinalOutput(messages), deps.config.outputCap);

      if (wasAborted) {
        finish({
          status: "aborted",
          exitCode: code,
          summary,
          usage,
          stderr,
          model,
          stopReason,
          errorMessage: errorMessage ?? "Subagent was aborted",
        });
      } else if (timedOut) {
        finish({
          status: "failed",
          exitCode: code,
          summary,
          usage,
          stderr,
          model,
          stopReason,
          errorMessage: `Subagent timed out after ${deps.config.timeoutMs}ms`,
        });
      } else if (terminationSignal) {
        finish({
          status: "failed",
          exitCode: code,
          summary,
          usage,
          stderr,
          model,
          stopReason,
          errorMessage: `Subagent terminated by signal ${terminationSignal}`,
        });
      } else if (code !== 0) {
        finish({
          status: "failed",
          exitCode: code,
          summary,
          usage,
          stderr,
          model,
          stopReason,
          errorMessage: `Subagent exited with code ${code}`,
        });
      } else if (stopReason === "aborted") {
        finish({ status: "aborted", exitCode: code, summary, usage, stderr, model, stopReason });
      } else if (stopReason === "error") {
        finish({
          status: "failed",
          exitCode: code,
          summary,
          usage,
          stderr,
          model,
          stopReason,
          errorMessage: errorMessage ?? "Subagent stopped with error",
        });
      } else {
        finish({ status: "completed", exitCode: code, summary, usage, stderr, model, stopReason });
      }
    });
    child.onError((error) => {
      finish({
        status: "failed",
        exitCode: null,
        summary: "",
        usage,
        stderr,
        errorMessage: `Failed to spawn subagent: ${error.message}`,
      });
    });

    if (deps.config.timeoutMs > 0) {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, KILL_GRACE_MS);
      }, deps.config.timeoutMs);
    }

    if (signal) {
      if (signal.aborted) abortProcess();
      else signal.addEventListener("abort", abortProcess, { once: true });
    }
  });
}
