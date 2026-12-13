/**
 * pi-to-go configuration: one required config file per working directory, the
 * product tuning constants, the api-hub argv and entry-path resolver, and the mode
 * gate.
 *
 * There are no environment variables and no built-in environment values. The
 * environment — port, socket, log, bind address, advertised name — comes from
 * `.pi/extensions/pi-to-go/config.json` under the pi session's working directory,
 * and a missing or invalid file is a refusal, never a fallback: a bridge or hub that
 * silently invented a port would bind somewhere unpredictable and fight the next
 * process that did the same.
 *
 * Bridge and api-hub both import this file, so it imports no pi module and no bridge
 * module — only `wire.ts` (for the protocol tag) and `node:path`/`node:url`, which
 * read nothing. The file read arrives as a parameter, so a spec needs no disk.
 */

import { join } from "node:path";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL } from "./wire.ts";

/** Footer slot this extension writes. */
export const STATUS_KEY = "pi-to-go";

/** Node majors that strip types without a flag. pi 1.8.0 requires >= 22.19.0. */
export const MIN_NODE_MAJOR = 22;

/** Major from which Node strips types with no flag; below it, pass the flag. */
export const TYPE_STRIP_FLAG_NODE_MAJOR = 24;

/** Flag asked of PATH when pi is not running as node (e.g. a compiled Bun binary). */
export const NODE_COMMAND = "node";

/** Flag that enables type stripping on Node majors that need it. */
export const TYPE_STRIP_FLAG = "--experimental-strip-types";

/**
 * The config file's location, relative to the working directory of the pi session
 * (or of the api-hub process). The same expression therefore names the file a user
 * writes for a repo and the file a test run writes for its own scratch directory.
 */
export const CONFIG_RELATIVE_PATH = ".pi/extensions/pi-to-go/config.json";

/** The five keys the file must carry, in the order the refusal messages list them. */
export const ENVIRONMENT_KEYS = ["port", "socket", "log", "bind", "advertise"] as const;

/** One required key of the config file. */
export type EnvironmentKey = (typeof ENVIRONMENT_KEYS)[number];

/**
 * The environment: everything a specific machine decides. No value here is derived,
 * defaulted or guessed — each is spelled in the config file.
 */
export interface Environment {
  /** TCP port the api-hub binds and advertises. */
  port: number;
  /** api-hub unix socket, absolute. */
  socketPath: string;
  /** api-hub log file, absolute. */
  logPath: string;
  /** Interface address the hub binds; never `0.0.0.0`. */
  bindHost: string;
  /** Address the hub advertises: what the page prints and what a client dials. */
  advertiseHost: string;
}

/**
 * Product tuning: behaviour constants that are the same on every machine, so they
 * are not part of the environment and are not configurable.
 */
export const TUNING = {
  batchMs: 200,
  keepaliveMs: 15000,
  spawnWaitMs: 3000,
  retryMs: 2000,
  backoffStartMs: 5000,
  backoffMaxMs: 60000,
  graceMs: 5000,
  requestTimeoutMs: 5000,
  sseQueueFrames: 1000,
  historyTurns: 40,
  viewTailChars: 800,
} as const;

/** Fully resolved runtime configuration: the environment plus the tuning constants. */
export interface PiToGoConfig extends Environment {
  batchMs: number;
  keepaliveMs: number;
  spawnWaitMs: number;
  retryMs: number;
  backoffStartMs: number;
  backoffMaxMs: number;
  graceMs: number;
  requestTimeoutMs: number;
  sseQueueFrames: number;
  historyTurns: number;
  viewTailChars: number;
  protocol: string;
}

/** A config refusal: the file is absent, unreadable, unparsable, or wrong in a key. */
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

/** Absolute path of the config file for a working directory. */
export function configPath(cwd: string): string {
  return join(cwd, CONFIG_RELATIVE_PATH);
}

/** Read a whole UTF-8 file; the seam a spec replaces so no spec touches disk. */
export type ReadConfigFile = (path: string) => string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validate one parsed object into an `Environment`.
 *
 * Every key is required and every unknown key is refused: a typo that silently did
 * nothing would leave a hub on a port nobody expected, which is the failure this
 * strictness exists to prevent.
 */
function validateEnvironment(path: string, parsed: unknown): Environment {
  if (!isRecord(parsed)) {
    throw new ConfigError(`config at ${path} is not a JSON object`, undefined, path);
  }
  for (const key of Object.keys(parsed)) {
    if (!(ENVIRONMENT_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`config at ${path} has unknown key ${JSON.stringify(key)}`, key, path);
    }
  }
  for (const key of ENVIRONMENT_KEYS) {
    if (!(key in parsed)) {
      throw new ConfigError(`config at ${path} is missing ${JSON.stringify(key)}`, key, path);
    }
  }
  const rawPort = parsed["port"];
  if (
    typeof rawPort !== "number" ||
    !Number.isInteger(rawPort) ||
    rawPort <= 0 ||
    rawPort > 65535
  ) {
    throw new ConfigError(
      `config at ${path} has port ${JSON.stringify(rawPort)}: expected 1-65535`,
      "port",
      path,
    );
  }
  const text = (key: Exclude<EnvironmentKey, "port">): string => {
    const value = parsed[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new ConfigError(
        `config at ${path} has ${key} ${JSON.stringify(value)}: expected a non-empty string`,
        key,
        path,
      );
    }
    return value;
  };
  return {
    port: rawPort,
    socketPath: text("socket"),
    logPath: text("log"),
    bindHost: text("bind"),
    advertiseHost: text("advertise"),
  };
}

/**
 * Resolve the runtime configuration for a working directory.
 *
 * The file is required. There is no default port, no socket path derived from a
 * home directory, and no address sniffed from the machine's interfaces: those are
 * exactly the values a process must not guess.
 */
export function loadConfig(cwd: string, readFile: ReadConfigFile): PiToGoConfig {
  const path = configPath(cwd);
  let text: string;
  try {
    text = readFile(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(
      `no config at ${path}: create it with ${ENVIRONMENT_KEYS.join(", ")} (${reason})`,
      undefined,
      path,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`config at ${path} is not valid JSON: ${reason}`, undefined, path);
  }
  return { ...validateEnvironment(path, parsed), ...TUNING, protocol: PROTOCOL };
}

/** pi's run modes, as a local literal union: this file is forbidden from importing pi. */
export type RunMode = "tui" | "rpc" | "json" | "print";

/** The bridge is active in TUI and RPC runs only; a json/print pi never attaches, never spawns and never writes the footer slot. */
export function bridgeActive(mode: RunMode): boolean {
  return mode === "tui" || mode === "rpc";
}

/** Loopback counts as reachable: a name that resolves to this machine is still this machine. */
export function isLoopback(address: string): boolean {
  return address === "127.0.0.1" || address === "::1";
}

/** The interpreter the spawned api-hub runs under. */
export interface HubInterpreter {
  command: string;
  major: number;
}

/** True when `process.execPath` is a node binary rather than a compiled pi. */
export function isNodeExecPath(execPath: string): boolean {
  const name = basename(execPath).toLowerCase();
  return name === "node" || name === "node.exe";
}

/**
 * `process.execPath` when it is node; otherwise plain `node` from PATH, whose
 * major is asserted before spawn, because a PATH node older than the type
 * stripper cannot run the hub at all.
 */
export function selectHubInterpreter(execPath: string, nodeMajor: number): HubInterpreter {
  return { command: isNodeExecPath(execPath) ? execPath : NODE_COMMAND, major: nodeMajor };
}

/** True when this Node major still needs the type-stripping flag. */
export function needsTypeStripFlag(major: number): boolean {
  return major < TYPE_STRIP_FLAG_NODE_MAJOR;
}

/**
 * The argv the detached api-hub is spawned with: interpreter, the
 * type-stripping flag only where the running major needs it, then the entry
 * path. The major is asserted here, before any spawn, so an unusable interpreter
 * fails with a message naming it instead of leaving a child that dies silently.
 */
export function buildHubArgv(interpreter: HubInterpreter, entryPath: string): string[] {
  if (interpreter.major < MIN_NODE_MAJOR) {
    throw new Error(
      `api-hub needs node >= ${String(MIN_NODE_MAJOR)}, got major ${String(interpreter.major)} ` +
        `(interpreter: ${interpreter.command})`,
    );
  }
  const argv = [interpreter.command];
  if (needsTypeStripFlag(interpreter.major)) argv.push(TYPE_STRIP_FLAG);
  argv.push(entryPath);
  return argv;
}

/**
 * Absolute path of the api-hub entry, resolved from this module's own URL:
 * `__dirname` does not exist in type-stripped ESM, and the extension is loaded
 * through a symlink that jiti may wrap differently, so any other resolution
 * points the spawn at a path that is not the hub.
 */
export function hubEntryPath(): string {
  return fileURLToPath(new URL("api-hub/index.ts", import.meta.url));
}
