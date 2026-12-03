/**
 * container.ts — the throwaway-container boundary for the deep-task engine.
 *
 * The engine runs experiments inside podman containers on the Mac: spawn from
 * the base image, exec full-shell commands, always attempt teardown, and sweep
 * orphaned containers by name prefix. The podman CLI itself stays behind the
 * injectable `runPodman` function, so unit tests never start a process, touch
 * a socket, or reach the network.
 */

import { Buffer } from "node:buffer";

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
  private readonly stdoutMaxBytes: number;
  private readonly stderrMaxBytes: number;

  constructor(runPodman: RunPodman, caps: PodmanDriverCaps = {}) {
    this.runPodman = runPodman;
    this.stdoutMaxBytes = caps.stdoutMaxBytes ?? DEFAULT_OUTPUT_CAP_BYTES;
    this.stderrMaxBytes = caps.stderrMaxBytes ?? DEFAULT_OUTPUT_CAP_BYTES;
  }

  async spawn(name: string, image: string): Promise<ContainerInfo> {
    const result = await this.runPodman(["run", "-d", "--name", name, image]);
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
