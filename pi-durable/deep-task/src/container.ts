/**
 * container.ts — the throwaway-container boundary for the deep-task engine.
 *
 * The engine runs experiments inside podman containers on the Mac: spawn from
 * the base image, copy a host working tree in, exec full-shell commands, always
 * attempt teardown, and sweep orphaned containers by name prefix. The podman CLI
 * itself stays behind the injectable `runPodman` function, and the host-to-container
 * byte stream behind the injectable `runPipe` function, so unit tests never start
 * a process, touch a socket, or reach the network.
 */

import { Buffer } from "node:buffer";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { DEFAULT_COPY_EXCLUDES } from "./constants.ts";

/** Identifies a live container: the podman name we chose and the id podman reports. */
export interface ContainerInfo {
  name: string;
  id: string;
}

/** Outcome of one `podman exec`, with stdout/stderr already capped. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * The podman CLI seam. Resolves with the exit code (null when the process was
 * killed by a signal) and the captured streams; `input` is written to stdin.
 * Injectable so specs drive every code path with recorded calls.
 */
export type RunPodman = (
  args: string[],
  options?: { input?: string },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * The host-to-container pipe seam. Runs the host process `source` and pipes its
 * raw stdout into the stdin of `podman <targetArgs>`; resolves with the exit code
 * (null when the process was killed by a signal) and the captured text streams.
 * A binary stream (a tar archive) cannot travel through `RunPodman`'s string
 * `input`, so the pipe is its own injectable seam: specs drive it with recorded
 * calls and production wires it over real child processes.
 */
export type RunPipe = (
  source: { command: string; args: string[] },
  targetArgs: string[],
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** Minimal `spawn` shape the tar pipe uses, injectable so specs never spawn. */
export type PipeSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions & { stdio: ("pipe" | "ignore" | "inherit")[] },
) => ChildProcess;

/** Exit code a pipe failure settles with when no child reported one. */
const TAR_PIPE_FAILURE_EXIT_CODE = 1;

/**
 * The production `RunPipe`: spawn the host source, spawn `podman <targetArgs>`,
 * pipe the source's stdout into its stdin, and collect both streams' text.
 * A host-side failure (a non-zero, non-null source exit) wins over the target's
 * exit code, so a tar that never produced a stream is never reported as success.
 *
 * The pipe settles exactly once and never rejects. A copy is two child processes
 * and five streams, and every one of them can die at any moment: the writer's
 * stdin taking an EPIPE once its `podman exec` is gone, a source that never
 * spawned, a stream error after the result is already fixed. A rejection handed
 * to a promise whose settlement is already decided (or an error event with no
 * listener) is an uncaught exception on the event loop, and that is what took the
 * MCP server down. So every failure settles the pipe with a non-zero code, and
 * every event after the settle is ignored.
 */
export function makeTarPipe(spawnFn: PipeSpawner = spawn): RunPipe {
  return (source, targetArgs) =>
    new Promise((resolve) => {
      const reader = spawnFn(source.command, source.args, { stdio: ["ignore", "pipe", "pipe"] });
      const writer = spawnFn("podman", targetArgs, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let sourceCode: number | null = null;
      let settled = false;
      const settle = (code: number | null): void => {
        if (settled) return;
        settled = true;
        resolve({
          code: sourceCode !== null && sourceCode !== 0 ? sourceCode : code,
          stdout,
          stderr,
        });
      };
      // One handler for every stream: before the settle it records the failure and
      // settles with it; after the settle the same handler swallows the error.
      const streamFailure =
        (label: string) =>
        (error: Error): void => {
          stderr += `${label}: ${error instanceof Error ? error.message : String(error)}\n`;
          settle(TAR_PIPE_FAILURE_EXIT_CODE);
        };
      reader.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      writer.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      writer.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      reader.stdout?.on("error", streamFailure("tar stdout"));
      reader.stderr?.on("error", streamFailure("tar stderr"));
      writer.stdin?.on("error", streamFailure("podman stdin"));
      writer.stdout?.on("error", streamFailure("podman stdout"));
      writer.stderr?.on("error", streamFailure("podman stderr"));
      reader.on("error", streamFailure("tar"));
      writer.on("error", streamFailure("podman"));
      const endWriterStdin = (): void => {
        const stdin = writer.stdin;
        if (stdin === null || stdin === undefined || stdin.destroyed || stdin.writableEnded) {
          return;
        }
        try {
          stdin.end();
        } catch {
          // The stdin is already gone; the settle carries the outcome.
        }
      };
      // `pipe`, not a manual data fan-out: the stream machinery applies
      // back-pressure, ends the destination when the source ends, and delivers
      // the write failures to the handlers above instead of into a write callback.
      if (reader.stdout !== null && writer.stdin !== null) {
        reader.stdout.pipe(writer.stdin);
      }
      reader.on("exit", (code: number | null) => {
        sourceCode = code;
        endWriterStdin();
        // A host-side failure fixes the outcome at once: the writer never gets
        // the archive, so waiting for its exit adds nothing.
        if (code !== null && code !== 0) settle(null);
      });
      writer.on("exit", (code: number | null) => {
        settle(code);
      });
    });
}

/**
 * Wrap `value` as one shell word: the single-quoted form with every embedded
 * quote re-escaped (`'` -> `'"'"'`). Used for the fixed workspace path the copy
 * writes to, so no path can break out of the word it is placed in.
 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Container lifecycle used by the task engine and the worker tools. */
export interface ContainerDriver {
  /** Start a detached container from `image` under `name`. */
  spawn(name: string, image: string): Promise<ContainerInfo>;
  /**
   * Run `command` through `sh -c` inside the container. `options.input`, when
   * given, is written to the command's stdin (the exec runs attached).
   */
  exec(
    container: ContainerInfo,
    command: string,
    options?: { input?: string },
  ): Promise<ExecResult>;
  /**
   * Run `argv` directly inside the container — no shell, no quoting. Needed for
   * remote podman, where a shell string is re-parsed (and mangled) on the way in.
   */
  execArgv(container: ContainerInfo, argv: string[]): Promise<ExecResult>;
  /**
   * Copy the host working tree at `hostPath` into `destPath` inside the container
   * (tar-pipe: host tar -> container tar, DEFAULT_COPY_EXCLUDES excluded, `.git`
   * kept). The host tree is never mutated.
   */
  copyTree(container: ContainerInfo, hostPath: string, destPath: string): Promise<ExecResult>;
  /** Force-remove the container; failures are swallowed, teardown is always attempted. */
  teardown(container: ContainerInfo): Promise<void>;
  /** Names of all containers (running or not) that start with `prefix`. */
  listByPrefix(prefix: string): Promise<string[]>;
}

/** Output caps, in bytes, applied to each stream of an `exec`. */
export interface PodmanDriverCaps {
  stdoutMaxBytes?: number;
  stderrMaxBytes?: number;
}

/** Default per-stream cap; a chatty command cannot balloon the worker's context. */
export const DEFAULT_OUTPUT_CAP_BYTES = 100000;

/** Exit code reported when podman reports no code (the process was signalled). */
export const DEFAULT_EXEC_EXIT_CODE = 1;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return Buffer.from(value, "utf8").subarray(0, Math.max(0, maxBytes)).toString("utf8");
}

/** ContainerDriver over the podman CLI, with the CLI injected. */
export class PodmanDriver implements ContainerDriver {
  private readonly runPodman: RunPodman;
  private readonly runPipe: RunPipe;
  private readonly stdoutMaxBytes: number;
  private readonly stderrMaxBytes: number;

  constructor(runPodman: RunPodman, caps: PodmanDriverCaps = {}, runPipe: RunPipe = makeTarPipe()) {
    this.runPodman = runPodman;
    this.runPipe = runPipe;
    this.stdoutMaxBytes = caps.stdoutMaxBytes ?? DEFAULT_OUTPUT_CAP_BYTES;
    this.stderrMaxBytes = caps.stderrMaxBytes ?? DEFAULT_OUTPUT_CAP_BYTES;
  }

  async spawn(name: string, image: string): Promise<ContainerInfo> {
    const result = await this.runPodman(["run", "-d", "--name", name, image, "sleep", "infinity"]);
    return { name, id: result.stdout.trim() };
  }

  async exec(
    container: ContainerInfo,
    command: string,
    options?: { input?: string },
  ): Promise<ExecResult> {
    const input = options?.input;
    const args =
      input === undefined
        ? ["exec", container.name, "sh", "-c", command]
        : ["exec", "-i", container.name, "sh", "-c", command];
    const result = await this.runPodman(args, input === undefined ? undefined : { input });
    return {
      exitCode: result.code ?? DEFAULT_EXEC_EXIT_CODE,
      stdout: truncateUtf8(result.stdout, this.stdoutMaxBytes),
      stderr: truncateUtf8(result.stderr, this.stderrMaxBytes),
    };
  }

  async execArgv(container: ContainerInfo, argv: string[]): Promise<ExecResult> {
    const result = await this.runPodman(["exec", container.name, ...argv]);
    return {
      exitCode: result.code ?? DEFAULT_EXEC_EXIT_CODE,
      stdout: truncateUtf8(result.stdout, this.stdoutMaxBytes),
      stderr: truncateUtf8(result.stderr, this.stderrMaxBytes),
    };
  }

  async copyTree(
    container: ContainerInfo,
    hostPath: string,
    destPath: string,
  ): Promise<ExecResult> {
    // The host side stays pure argv: `tar` runs with no shell and no quoting. The
    // container side runs through `sh -c`, because `tar -xf - -C <dest>` fails on
    // a destination that does not exist yet — the shell creates it first, in the
    // same exec, so a single copy call lands a tree at a path the image never
    // created. `destPath` is deep-task's own workspace constant (WORKSPACE /
    // DEFAULT_WORKSPACE, never tool input) and enters the shell string as one
    // single-quoted word.
    const dest = shellQuote(destPath);
    const result = await this.runPipe(
      {
        command: "tar",
        args: [
          "-C",
          hostPath,
          ...DEFAULT_COPY_EXCLUDES.flatMap((exclude) => ["--exclude", exclude]),
          "-cf",
          "-",
          ".",
        ],
      },
      ["exec", "-i", container.name, "sh", "-c", `mkdir -p ${dest} && tar -xf - -C ${dest}`],
    );
    return {
      exitCode: result.code ?? DEFAULT_EXEC_EXIT_CODE,
      stdout: truncateUtf8(result.stdout, this.stdoutMaxBytes),
      stderr: truncateUtf8(result.stderr, this.stderrMaxBytes),
    };
  }

  async teardown(container: ContainerInfo): Promise<void> {
    try {
      await this.runPodman(["rm", "-f", container.name]);
    } catch {
      // Teardown is best-effort: a container that is already gone (or a podman
      // that refuses) never turns into a task failure.
    }
  }

  async listByPrefix(prefix: string): Promise<string[]> {
    const result = await this.runPodman(["ps", "-a", "--format", "{{.Names}}"]);
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((name) => name !== "" && name.startsWith(prefix));
  }
}

/**
 * Sweep orphaned containers left by a crashed run: tear down every container
 * whose name starts with `prefix` and report the names removed. Teardown
 * swallows its errors, so the sweep is never fatal.
 */
export async function cleanupOrphans(driver: ContainerDriver, prefix: string): Promise<string[]> {
  const names = await driver.listByPrefix(prefix);
  await Promise.all(names.map((name) => driver.teardown({ name, id: "" })));
  return names;
}

/** Verdict on one prefix-matching container: true when the boot sweep may remove it. */
export type SweepVerdict = (name: string) => Promise<boolean>;

/** What the boot sweep did: containers removed, containers left alone. */
export interface SweepCounts {
  removed: number;
  kept: number;
}

/**
 * Boot-time orphan sweep: the prefix containers of a previous process, filtered
 * per container by `isRemovable`. Unlike `cleanupOrphans` — the unconditional
 * prefix teardown — this never removes a container whose job is still running,
 * so a job that resumes after a restart keeps the container it works in.
 *
 * A verdict that rejects answers "keep": the sweep removes nothing it could not
 * prove is finished. `teardown` swallows its own failures, so the sweep always
 * settles with counts; only a `listByPrefix` failure rejects, to the caller that
 * logs it.
 */
export async function sweepBootOrphans(
  driver: ContainerDriver,
  prefix: string,
  isRemovable: SweepVerdict,
): Promise<SweepCounts> {
  const names = await driver.listByPrefix(prefix);
  const verdicts = await Promise.all(
    names.map(async (name): Promise<{ name: string; removable: boolean }> => {
      try {
        return { name, removable: await isRemovable(name) };
      } catch {
        return { name, removable: false };
      }
    }),
  );
  const removable = verdicts.filter((verdict) => verdict.removable);
  await Promise.all(removable.map((verdict) => driver.teardown({ name: verdict.name, id: "" })));
  return { removed: removable.length, kept: verdicts.length - removable.length };
}
