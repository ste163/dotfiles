/**
 * Injectable seams for the bridge — bridge only; the api-hub has its own seams.
 *
 * Every external boundary the bridge touches — process spawn, unix-socket probe
 * and connect, name lookup, clock, toast, directory creation, file read, env, and
 * the host facts the wiring renders — arrives as a function or an injected
 * record, so a spec injects a fake and never spawns, binds, resolves, writes,
 * notifies, reads the environment or asks the OS anything for real. No spec that
 * drives these seams touches disk, the network, a temp directory or the clock.
 *
 * Every default is a closure, so nothing happens until a seam is called. The one
 * member `defaultDeps()` fills eagerly is `host`: the six host facts, read once
 * at construction. Reading them touches no file, no socket and no process —
 * `os.homedir`, `os.hostname` and `os.networkInterfaces` are facts the OS answers
 * from memory, and `process.execPath`, the node major and the pid come off the
 * process record. `index.ts` reads none of them itself: a wiring test supplies
 * every host fact, so a spec run cannot bind a real machine's addresses.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { mkdir as fsMkdir, readFile as fsReadFile } from "node:fs/promises";
import { spawn as childSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { homedir, hostname as osHostname, networkInterfaces } from "node:os";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import type { NetworkInterfaces } from "./config.ts";

/** Child-process handle the bridge holds while it waits for `register`. */
export interface HubChild {
  /** Let the hub outlive the pi process: unref is the only release, and killing a hub is never the bridge's move. */
  unref(): void;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  onError(listener: (error: Error) => void): void;
}

/** Spawn the api-hub detached. */
export type SpawnHub = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: "ignore" },
) => HubChild;

/** Outcome of one socket probe: live hub, or the reason it is not. */
export type ProbeOutcome = { ok: true } | { ok: false; error: string };

/** Probe the api-hub unix socket once; the decision to spawn depends on it, so a probe that lies spawns a second hub onto a taken socket. */
export type ProbeSocket = (socketPath: string) => Promise<ProbeOutcome>;

/** JSONL connection to the api-hub, one per harness. */
export interface BridgeSocket {
  /**
   * Hand one line to the socket. The return value is the socket's own verdict,
   * exactly as `net.Socket#write` reports it: `false` past the high-water mark,
   * which is the bridge's cue to stop writing and let the queue absorb the rest.
   * The caller keeps the lines it must not lose — the seam loses none, so a
   * bridge that ignores the verdict is dropping lines at the seam's discretion.
   */
  write(chunk: string): boolean;
  /** Bind the socket's `drain` event: the cue that writing may resume, and the only cue. */
  onDrain(listener: () => void): void;
  onData(listener: (chunk: Buffer) => void): void;
  onConnect(listener: () => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: Error) => void): void;
  setTimeout(ms: number, callback?: () => void): void;
  unref(): void;
  destroy(): void;
}

/** Open the connection; a successful connect cancels any grace window, so a hub on grace is a hub that is about to be used. */
export type ConnectSocket = (socketPath: string) => BridgeSocket;

/** Monotonic-enough clock for timers, backoff and frame `at` values. */
export type Clock = () => number;

/** Handle on one armed timer. */
export interface TimerHandle {
  cancel(): void;
}

/**
 * Timer seam. The bridge arms four kinds of timer — the delta batch window
 * (`batchMs`), the reconnect tick (`retryMs`), the spawn hold (`spawnWaitMs`)
 * and the respawn backoff — and a spec must observe each of them, including one
 * that fires after its handle has been replaced, without waiting on wall time.
 */
export type SetTimer = (ms: number, callback: () => void) => TimerHandle;

/** Toast level, matching pi's `ctx.ui.notify` levels. */
export type NotifyLevel = "info" | "warning" | "error";

/** Desk-side notification. Bound to `ctx.ui.notify` at wiring time. */
export type Notify = (message: string, level?: NotifyLevel) => void;

/** One resolved address. */
export interface ResolvedAddress {
  address: string;
  family: number;
}

/** One-shot IPv4-family lookup of the advertised name: the probe that proves the rail URL resolves. */
export type LookupHost = (hostname: string) => Promise<ResolvedAddress>;

/** Create the runtime state directory, mode 0700, lazily: it holds a socket other users must not reach. */
export type MakeDir = (path: string, mode: number) => Promise<void>;

/** Read a whole UTF-8 file — the api-hub log window of a failed spawn, so the bridge can report why a hub died. */
export type ReadTextFile = (path: string) => Promise<string>;

/** Environment reader; the `PI_TO_GO_*` overrides come through it, so a spec runs with an env it names. */
export type ReadEnv = () => Record<string, string | undefined>;

/**
 * The host facts config resolution and the bridge need, injected.
 *
 * `homeDir` and `interfaces` feed `resolveConfig`'s path and address rules,
 * `execPath` and `nodeMajor` feed the api-hub interpreter selection, `hostname`
 * feeds the advertised-name strip rule, and `pid` rides the `register` line. A
 * spec passes its own record, so `index.spec.ts` needs no environment, no network
 * and no process facts — and a spec run never reports the machine it ran on.
 */
export interface HostFacts {
  readonly homeDir: string;
  readonly hostname: string;
  readonly interfaces: NetworkInterfaces;
  readonly execPath: string;
  readonly nodeMajor: number;
  readonly pid: number;
}

/** Everything the bridge reaches outside its own process. */
export interface PiToGoDeps {
  spawn: SpawnHub;
  probeSocket: ProbeSocket;
  connectSocket: ConnectSocket;
  now: Clock;
  setTimer: SetTimer;
  notify: Notify;
  lookup: LookupHost;
  mkdir: MakeDir;
  readFile: ReadTextFile;
  env: ReadEnv;
  /** Host facts, filled once by `defaultDeps()` and injected by every spec. */
  host: HostFacts;
}

/** Probe budget for one attempt; a wedged hub must answer as a failure, not a hang. */
export const PROBE_TIMEOUT_MS = 1000;

/** Mode of the runtime state directory and of the socket and log inside it: same-uid only, because the socket is a control channel. */
export const STATE_DIR_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;

function wrapChild(child: ChildProcess): HubChild {
  return {
    unref: () => {
      child.unref();
    },
    kill: (signal) => child.kill(signal),
    onExit: (listener) => {
      child.on("exit", listener);
    },
    onError: (listener) => {
      child.on("error", listener);
    },
  };
}

function wrapSocket(socket: Socket): BridgeSocket {
  return {
    write: (chunk) => socket.write(chunk),
    onDrain: (listener) => {
      socket.on("drain", listener);
    },
    onData: (listener) => {
      socket.on("data", listener);
    },
    onConnect: (listener) => {
      socket.on("connect", listener);
    },
    onClose: (listener) => {
      socket.on("close", listener);
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
    setTimeout: (ms, callback) => {
      socket.setTimeout(ms, callback);
    },
    unref: () => {
      socket.unref();
    },
    destroy: () => {
      socket.destroy();
    },
  };
}

/** Settle a socket attempt exactly once, then tear it down. */
function probeSocket(socketPath: string): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    const settle = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => {
      settle({ ok: false, error: "probe timeout" });
    });
    socket.on("connect", () => {
      settle({ ok: true });
    });
    socket.on("error", (error: Error) => {
      settle({ ok: false, error: error.message });
    });
    socket.on("close", () => {
      settle({ ok: false, error: "socket closed" });
    });
  });
}

/** Wiring binds the real toast; until then a bridge notifies nobody. */
const noopNotify: Notify = () => {};

/** The `process.versions.node` major the interpreter selection asserts before a spawn, so a child is never launched under an interpreter that cannot strip types. */
function nodeMajor(): number {
  return Number(process.versions.node.split(".")[0]);
}

/**
 * The default seams, bound to the node built-ins. Every seam is a closure over a
 * built-in, called only when used; `host` is the one member filled at
 * construction, from the six host facts.
 */
export function defaultDeps(): PiToGoDeps {
  return {
    spawn: (command, args, options) => wrapChild(childSpawn(command, [...args], options)),
    probeSocket,
    connectSocket: (socketPath) => wrapSocket(createConnection({ path: socketPath })),
    now: () => Date.now(),
    setTimer: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return {
        cancel() {
          clearTimeout(timer);
        },
      };
    },
    notify: noopNotify,
    lookup: (hostname) => dnsLookup(hostname, { family: 4 }),
    mkdir: async (path, mode) => {
      await fsMkdir(path, { recursive: true, mode });
    },
    readFile: (path) => fsReadFile(path, { encoding: "utf8" }),
    env: () => process.env,
    host: {
      homeDir: homedir(),
      hostname: osHostname(),
      interfaces: networkInterfaces(),
      execPath: process.execPath,
      nodeMajor: nodeMajor(),
      pid: process.pid,
    },
  };
}
