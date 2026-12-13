/**
 * Injectable dependencies. Unit tests never spawn real processes or open
 * real sockets, so the subprocess and TCP boundaries live behind functions.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { readConfig, type SubagentConfig } from "./config.ts";

export interface SpawnedProcess {
  onStdout(callback: (chunk: string) => void): void;
  onStderr(callback: (chunk: string) => void): void;
  onClose(callback: (code: number | null, signal: string | null) => void): void;
  onError(callback: (error: Error) => void): void;
  kill(signal: NodeJS.Signals): boolean;
}

export type SpawnFn = (command: string, args: string[], options: { cwd: string }) => SpawnedProcess;

/**
 * The shape of `child_process.spawn` the wrapper needs. Injectable so the
 * wrapper itself is unit-testable without ever starting a process.
 */
export type NodeSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/** Outcome of a model-endpoint liveness probe. */
export interface ProbeResult {
  ok: boolean;
  /** Failure text, present when the connection itself failed. */
  error?: string;
}

/**
 * Attempts one IPv4 TCP connection and reports the outcome exactly once via
 * `onOutcome`. The returned handle tears the attempt down (used when the
 * surrounding probe is settled from the outside).
 */
export type TcpConnect = (
  host: string,
  port: number,
  timeoutMs: number,
  onOutcome: (outcome: { ok: true } | { ok: false; error: string }) => void,
) => { destroy(): void };

/** Probes a model host by TCP connect, resolving (never rejecting) with the outcome. */
export type ProbeFn = (host: string, port: number, timeoutMs: number) => Promise<ProbeResult>;

/**
 * The subset of `net.createConnection` the connector needs. Injectable so the
 * connector itself is unit-testable without opening a real socket.
 */
export type ConnectSocket = (options: { host: string; port: number; family: 4 }) => {
  setTimeout(ms: number): void;
  on(event: "connect" | "timeout", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  removeAllListeners(): void;
  destroy(): void;
};

// SAFETY: `net.createConnection` returns a `Socket` whose methods return
// `this`; every member of this structural subset is present with compatible
// parameters, and a `this`-returning method satisfies a `void` return type.
const DEFAULT_CONNECT = createConnection as unknown as ConnectSocket;

export function defaultTcpConnect(connect: ConnectSocket = DEFAULT_CONNECT): TcpConnect {
  return (host, port, timeoutMs, onOutcome) => {
    const socket = connect({ host, port, family: 4 });
    let settled = false;
    const settle = (outcome: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      onOutcome(outcome);
    };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => settle({ ok: true }));
    socket.on("error", (error: Error) => settle({ ok: false, error: error.message }));
    socket.on("timeout", () => settle({ ok: false, error: "probe timeout" }));
    return {
      destroy() {
        settle({ ok: false, error: "probe aborted" });
      },
    };
  };
}

/**
 * Build a probe over an injectable TCP connector. A refusal or timeout
 * answers in about `timeoutMs`, so an unreachable box fails fast instead of
 * leaving the delegate tool hanging.
 */
export function makeProbe(connect: TcpConnect = defaultTcpConnect()): ProbeFn {
  return async (host, port, timeoutMs) =>
    new Promise<ProbeResult>((resolve) => {
      connect(host, port, timeoutMs, (outcome) => {
        resolve(outcome.ok ? { ok: true } : { ok: false, error: outcome.error });
      });
    });
}

export function wrapNodeSpawn(spawnImpl: NodeSpawn = spawn): SpawnFn {
  return (command, args, options) => {
    const child = spawnImpl(command, args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      onStdout(callback) {
        child.stdout?.on("data", (data) => callback(data.toString()));
      },
      onStderr(callback) {
        child.stderr?.on("data", (data) => callback(data.toString()));
      },
      onClose(callback) {
        child.on("close", callback);
      },
      onError(callback) {
        child.on("error", callback);
      },
      kill(signal) {
        return child.kill(signal);
      },
    };
  };
}

export interface SubagentDeps {
  spawnProcess: SpawnFn;
  probe: ProbeFn;
  cwd: string;
  workerPromptPath: string;
  config: SubagentConfig;
}

/**
 * Production deps for one extension load. Config comes from the settings
 * namespace the extension already read, and `cwd` is resolved per load rather
 * than frozen at module import, so a session that changes directory is honored.
 * Throws ConfigError on a bad namespace, which stops the extension loading.
 */
export function makeDefaultDeps(settingsValue: unknown, cwd: string): SubagentDeps {
  return {
    spawnProcess: wrapNodeSpawn(),
    probe: makeProbe(),
    cwd,
    workerPromptPath: fileURLToPath(new URL("./worker.md", import.meta.url)),
    config: readConfig(settingsValue),
  };
}
