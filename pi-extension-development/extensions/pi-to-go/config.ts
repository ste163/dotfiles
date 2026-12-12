/**
 * pi-to-go configuration: the shipped defaults, the five `PI_TO_GO_*` overrides,
 * the address rules, the api-hub argv and entry-path resolver, and the mode gate.
 *
 * Bridge and api-hub both import this file, so it imports no pi module and no
 * bridge module — only `wire.ts` (for the protocol tag) and `node:url` /
 * `node:path`, which read nothing. It is pure: hostname, network interfaces, home
 * directory, exec path, node major and the env map all arrive as parameters, so a
 * spec needs no environment, no network and no disk. An unparsable override leaves
 * the default standing rather than producing a config with a zero timeout in it.
 */

import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL } from "./wire.ts";

/** Footer slot this extension writes. */
export const STATUS_KEY = "pi-to-go";

/** Exit reason when no non-internal IPv4 exists: the hub refuses to bind `0.0.0.0`. */
export const NO_LAN_ADDRESS_REASON = "no lan address";

/** mDNS suffix the advertised name always ends with, so every URL on the rail is resolvable. */
export const LOCAL_SUFFIX = ".local";

/** Interfaces preferred by name before any scan of the map: the real NIC on a Mac. */
export const PREFERRED_INTERFACE_NAMES = ["en0", "en1"] as const;

/** Node majors that strip types without a flag. pi 1.8.0 requires >= 22.19.0. */
export const MIN_NODE_MAJOR = 22;

/** Major from which Node strips types with no flag; below it, pass the flag. */
export const TYPE_STRIP_FLAG_NODE_MAJOR = 24;

/** Flag asked of PATH when pi is not running as node (e.g. a compiled Bun binary). */
export const NODE_COMMAND = "node";

/** Flag that enables type stripping on Node majors that need it. */
export const TYPE_STRIP_FLAG = "--experimental-strip-types";

/** The shipped scalar defaults. Every one is the value the running system reports. */
export const DEFAULTS = {
  port: 4599,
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
  protocol: PROTOCOL,
} as const;

/** Runtime state directory, under the home directory. */
export const STATE_DIR = ".pi-to-go";
/** api-hub unix socket, relative to `STATE_DIR`. */
export const SOCKET_FILE = "api-hub.sock";
/** api-hub log, relative to a `logs` directory under `STATE_DIR`. */
export const LOG_DIR = "logs";
export const LOG_FILE = "api-hub.log";

/** One address of one interface, the shape `os.networkInterfaces()` reports. */
export interface NetworkAddress {
  address: string;
  family: "IPv4" | "IPv6";
  internal: boolean;
}

/**
 * `os.networkInterfaces()` as a parameter: its key order is unsorted, so
 * vmnet/utun can precede the real NIC, and a scan in map order alone picks a
 * virtual adapter.
 */
export type NetworkInterfaces = Readonly<Record<string, readonly NetworkAddress[] | undefined>>;

/** Fully resolved runtime configuration. */
export interface PiToGoConfig {
  /** Bind address, null meaning "no lan address" (the api-hub exits). */
  bindHost: string | null;
  advertiseHost: string;
  port: number;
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
  socketPath: string;
  logPath: string;
  protocol: string;
}

/** Everything config resolution reads, passed in by the caller. */
export interface ConfigInput {
  env: Record<string, string | undefined>;
  homeDir: string;
  hostname: string;
  interfaces: NetworkInterfaces;
}

/** First non-internal IPv4 of an interface list. */
function firstNonInternalIpv4(addresses: readonly NetworkAddress[] | undefined): string | null {
  if (addresses === undefined) return null;
  for (const address of addresses) {
    if (address.family === "IPv4" && !address.internal) return address.address;
  }
  return null;
}

/**
 * The bind address: en0/en1 by interface name, then the first non-internal
 * IPv4 in map order. null means "no lan address", and the api-hub exits on it
 * rather than binding every interface.
 */
export function resolveBindAddress(interfaces: NetworkInterfaces): string | null {
  for (const name of PREFERRED_INTERFACE_NAMES) {
    const preferred = firstNonInternalIpv4(interfaces[name]);
    if (preferred !== null) return preferred;
  }
  for (const addresses of Object.values(interfaces)) {
    const found = firstNonInternalIpv4(addresses);
    if (found !== null) return found;
  }
  return null;
}

/** Strip exactly one trailing `.local`, so the append cannot double it into `.local.local`. */
export function stripLocalSuffix(hostname: string): string {
  return hostname.endsWith(LOCAL_SUFFIX) ? hostname.slice(0, -LOCAL_SUFFIX.length) : hostname;
}

/** `os.hostname()` with the trailing `.local` strip, then `.local` appended. */
export function resolveAdvertiseName(hostname: string): string {
  return `${stripLocalSuffix(hostname)}${LOCAL_SUFFIX}`;
}

/** macOS answers a host's own `.local` name with 127.0.0.1, so loopback counts as reachable. */
export function isLoopback(address: string): boolean {
  return address === "127.0.0.1" || address === "::1";
}

/** Positive integer override; anything unparsable leaves the default standing. */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/** Non-empty string override; an empty value leaves the default standing. */
function overrideText(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  return trimmed === "" ? fallback : trimmed;
}

/** Default socket path: `~/.pi-to-go/api-hub.sock`. */
export function defaultSocketPath(homeDir: string): string {
  return join(homeDir, STATE_DIR, SOCKET_FILE);
}

/** Default log path: `~/.pi-to-go/logs/api-hub.log`. */
export function defaultLogPath(homeDir: string): string {
  return join(homeDir, STATE_DIR, LOG_DIR, LOG_FILE);
}

/**
 * Resolve config from injected inputs. Each of the five `PI_TO_GO_*` overrides
 * changes exactly the field it names and nothing else, so a scratch run cannot
 * inherit a stranger's port and a socket override cannot move the log.
 */
export function resolveConfig(input: ConfigInput): PiToGoConfig {
  const env = input.env;
  const envBindHost = env["PI_TO_GO_BIND_HOST"];
  const envAdvertiseHost = env["PI_TO_GO_ADVERTISE_HOST"];
  return {
    bindHost:
      envBindHost === undefined
        ? resolveBindAddress(input.interfaces)
        : overrideText(envBindHost, String(resolveBindAddress(input.interfaces))),
    advertiseHost:
      envAdvertiseHost === undefined
        ? resolveAdvertiseName(input.hostname)
        : overrideText(envAdvertiseHost, resolveAdvertiseName(input.hostname)),
    port: parsePositiveInt(env["PI_TO_GO_PORT"], DEFAULTS.port),
    batchMs: DEFAULTS.batchMs,
    keepaliveMs: DEFAULTS.keepaliveMs,
    spawnWaitMs: DEFAULTS.spawnWaitMs,
    retryMs: DEFAULTS.retryMs,
    backoffStartMs: DEFAULTS.backoffStartMs,
    backoffMaxMs: DEFAULTS.backoffMaxMs,
    graceMs: DEFAULTS.graceMs,
    requestTimeoutMs: DEFAULTS.requestTimeoutMs,
    sseQueueFrames: DEFAULTS.sseQueueFrames,
    historyTurns: DEFAULTS.historyTurns,
    viewTailChars: DEFAULTS.viewTailChars,
    socketPath: overrideText(env["PI_TO_GO_SOCKET"], defaultSocketPath(input.homeDir)),
    logPath: overrideText(env["PI_TO_GO_LOG"], defaultLogPath(input.homeDir)),
    protocol: DEFAULTS.protocol,
  };
}

/** pi's run modes, as a local literal union: this file is forbidden from importing pi, so the union is spelled here and checked where the two meet. */
export type RunMode = "tui" | "rpc" | "json" | "print";

/** The bridge is active in TUI and RPC runs only; a json/print pi never attaches, never spawns and never writes the footer slot. */
export function bridgeActive(mode: RunMode): boolean {
  return mode === "tui" || mode === "rpc";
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
