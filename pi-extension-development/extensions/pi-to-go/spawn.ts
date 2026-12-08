/**
 * The api-hub launcher: probe, spawn, failure report, backoff and respawn
 * (pi-to-go.md §2 "API-hub lifecycle" and "Spawning and failure reporting").
 *
 * The order §2 fixes, implemented exactly:
 *
 * 1. Probe first. A live hub is connected to and nothing is spawned, so a second
 *    api-hub never exists. On success the bridge notifies once per pi start.
 * 2. A dead hub is spawned detached with `stdio: "ignore"`, so it outlives a pi
 *    exit. The child handle is held until `register` arrives or `spawnWaitMs`
 *    elapses, then `unref()`: a hub that binds slower than `spawnWaitMs` must not
 *    be reported dead.
 * 3. Before any failure is reported, re-probe. If a hub is now up — a sibling
 *    bridge won the bind race — connect silently and show no error. This is the
 *    common case when the hub dies with several harnesses open.
 * 4. Otherwise read the post-spawn window of `logPath` for the reason — a
 *    persistent log must never quote a previous run's failure — and notify
 *    `pi-to-go: api-hub failed — <reason>`, once per distinct reason, never on
 *    every tick, and the notification state resets on recovery.
 * 5. Back off before the next attempt: `backoffStartMs`, doubling to
 *    `backoffMaxMs`, reset on a successful connect. Without it a crash-looping
 *    hub is respawned by every bridged pi every `retryMs`, forever.
 *
 * The advertised name is checked with one IPv4-family lookup per pi start.
 * macOS answers a host's own `.local` name with `127.0.0.1`, so loopback counts
 * as resolution success and only a hard non-resolution is reported (§2).
 *
 * The launcher never kills the api-hub — no `kill` call exists in this file
 * (§2, §6) — every boundary (spawn, probe, log read, notify, clock, timer,
 * lookup) is a `deps.ts` seam, and every entry — `start`, `retryTick`, `arm`,
 * `checkAdvertisedName` and each armed timer — is closed-guarded, so a call after
 * `close()` is inert. A spec drives the whole state machine with no process, no
 * socket, no disk and no wall-clock wait (§11).
 */

import { isLoopback } from "./config.ts";
import type { HubChild, PiToGoDeps } from "./deps.ts";

/** Prefix the hub writes on every line of its own failure log (§2). */
export const HUB_FAILURE_PREFIX = "api-hub failed — ";

/** Reported reason when a spawned hub wrote nothing to the log after the spawn (§2). */
export const NO_LOG_REASON = "api-hub wrote no log after spawn";

/** Toast text §2 fixes for a successful start. */
export function readyMessage(advertiseName: string, port: number): string {
  return `pi-to-go ready at http://${advertiseName}:${String(port)}`;
}

/** Toast text §2 fixes for a reported failure. */
export function failureMessage(reason: string): string {
  return `pi-to-go: api-hub failed — ${reason}`;
}

/**
 * Strip the hub's own log prefix so the bridge reports
 * `pi-to-go: api-hub failed — <reason>` and not the prefix twice.
 */
export function stripHubFailurePrefix(line: string): string {
  return line.startsWith(HUB_FAILURE_PREFIX) ? line.slice(HUB_FAILURE_PREFIX.length) : line;
}

/** Everything the launcher needs, resolved from config by the wiring (§10). */
export interface LauncherOptions {
  /** Interpreter for the detached hub: `process.execPath` when it is node (§10). */
  readonly command: string;
  /** argv after the interpreter, from `buildHubArgv` (§10). */
  readonly args: readonly string[];
  readonly socketPath: string;
  readonly logPath: string;
  /** The advertised name the ready toast prints and the lookup checks (§2). */
  readonly advertiseName: string;
  readonly port: number;
  /** How long the child handle is held before `unref()` (§2). */
  readonly spawnWaitMs: number;
  /** The tick a bridge that notices a dead hub respawns on (§2). */
  readonly retryMs: number;
  readonly backoffStartMs: number;
  readonly backoffMaxMs: number;
}

/** What the launcher asks the bridge to do. */
export interface LauncherHooks {
  /** Open the bridge connection: a probe success, a spawn, a respawn (§2). */
  connect(): void;
  /** True once `register` has been written on the current connection (§3). */
  isRegistered(): boolean;
}

/** The launcher handle. */
export interface HubLauncher {
  /** Startup: probe, then connect or spawn (§2). */
  start(): Promise<void>;
  /** `register` arrived: release the child handle and reset the backoff (§2). */
  onRegistered(): void;
  /**
   * The tick a bridge that noticed the hub died respawns on: re-probe, connect,
   * and only spawn when nothing is listening (§2).
   */
  retryTick(): Promise<void>;
  /**
   * Arm the spawn check timers after a spawn: the `spawnWaitMs` handle release and
   * the first backoff tick. The wiring calls it right after `start()` spawns.
   */
  arm(): void;
  /** One-shot IPv4-family check of the advertised name, notify only on non-resolution (§2). */
  checkAdvertisedName(): Promise<void>;
  /** The reason last reported, null when nothing is outstanding (§2). */
  readonly failureReason: string | null;
  /** Spawn count: the spawn-once rule is observable (§2). */
  readonly spawned: boolean;
  /** How many times this launcher has spawned the hub (§2). */
  readonly attempts: number;
  /** Current backoff delay, so the progression and its reset are observable (§2). */
  readonly backoffMs: number;
  /** True once the ready toast has fired for this pi start (§2). */
  readonly readyNotified: boolean;
  /** Detach: cancel timers. Never kills the hub (§2, §6). */
  close(): void;
}

/**
 * Build the launcher. Construction touches nothing: `start()` is the first call
 * that probes, and `spawn()` is the only call that spawns (§11).
 */
export function createLauncher(deps: PiToGoDeps, options: LauncherOptions, hooks: LauncherHooks) {
  let child: HubChild | null = null;
  let spawned = false;
  let attempts = 0;
  let backoffMs = options.backoffStartMs;
  let lastNotifiedReason: string | null = null;
  let failureReason: string | null = null;
  let readyNotified = false;
  let nameChecked = false;
  let spawnError: string | null = null;
  let logBaseline = 0;
  let closed = false;
  let waitTimer: { cancel(): void } | null = null;
  let backoffTimer: { cancel(): void } | null = null;
  let retryTimer: { cancel(): void } | null = null;

  /** Length of the log before this spawn: everything after it is this run's (§2). */
  const readLogBaseline = async (): Promise<number> => {
    try {
      return (await deps.readFile(options.logPath)).length;
    } catch {
      // No log file yet: the whole log a spawned hub writes is post-spawn.
      return 0;
    }
  };

  /** The reason from the post-spawn window only — never a previous run's line (§2). */
  const readFailureReason = async (): Promise<string> => {
    let text: string;
    try {
      text = await deps.readFile(options.logPath);
    } catch {
      return spawnError ?? NO_LOG_REASON;
    }
    const window = text.slice(logBaseline);
    const lines: string[] = [];
    for (const raw of window.split("\n")) {
      const line = raw.trim();
      if (line !== "") lines.push(line);
    }
    const last = lines[lines.length - 1];
    if (last === undefined) return spawnError ?? NO_LOG_REASON;
    return stripHubFailurePrefix(last);
  };

  const notifyReady = (): void => {
    if (readyNotified) return;
    readyNotified = true;
    deps.notify(readyMessage(options.advertiseName, options.port));
  };

  /** Recovery clears the reported reason and the toast latch (§2). */
  const recovered = (): void => {
    lastNotifiedReason = null;
    failureReason = null;
    backoffMs = options.backoffStartMs;
  };

  const releaseChild = (): void => {
    if (child === null) return;
    child.unref();
    child = null;
  };

  /** Notify once per distinct reason; the same reason never repeats a toast (§2). */
  const reportReason = (reason: string): void => {
    failureReason = reason;
    if (reason === lastNotifiedReason) return;
    lastNotifiedReason = reason;
    deps.notify(failureMessage(reason), "error");
  };

  /** The next backoff delay: the current one, then doubled to the cap (§2). */
  const takeBackoff = (): number => {
    const current = backoffMs;
    backoffMs = Math.min(backoffMs * 2, options.backoffMaxMs);
    return current;
  };

  const armBackoff = (): void => {
    if (closed || backoffTimer !== null) return;
    const delay = takeBackoff();
    backoffTimer = deps.setTimer(delay, () => {
      backoffTimer = null;
      void checkAfterSpawn();
    });
  };

  const spawnHub = async (): Promise<void> => {
    spawned = true;
    attempts += 1;
    logBaseline = await readLogBaseline();
    try {
      const handle = deps.spawn(options.command, options.args, { detached: true, stdio: "ignore" });
      child = handle;
      handle.onError((error: Error) => {
        spawnError = error.message;
      });
    } catch (error) {
      spawnError = String(error);
    }
  };

  /**
   * The failure report path, on a backoff tick: re-probe first, and only read the
   * log when nothing answered (§2 steps 1-2).
   */
  const checkAfterSpawn = async (): Promise<void> => {
    if (closed) return;
    if (hooks.isRegistered()) {
      releaseChild();
      recovered();
      notifyReady();
      return;
    }
    const probe = await deps.probeSocket(options.socketPath);
    if (probe.ok) {
      // A sibling bridge won the bind race: connect silently, report nothing (§2).
      releaseChild();
      recovered();
      hooks.connect();
      notifyReady();
      return;
    }
    reportReason(await readFailureReason());
    armBackoff();
  };

  const launcher: HubLauncher = {
    async start(): Promise<void> {
      // Closed-guarded like every other entry: after `close()` the wiring must
      // not be able to probe, spawn or arm anything (C4).
      if (closed) return;
      const probe = await deps.probeSocket(options.socketPath);
      if (probe.ok) {
        recovered();
        hooks.connect();
        notifyReady();
        return;
      }
      await spawnHub();
    },
    onRegistered(): void {
      // `register` arrived: the hub is live, so the child handle goes and the
      // backoff resets (§2).
      releaseChild();
      recovered();
      notifyReady();
    },
    async retryTick(): Promise<void> {
      if (closed) return;
      const probe = await deps.probeSocket(options.socketPath);
      if (probe.ok) {
        recovered();
        hooks.connect();
        return;
      }
      // Nothing is listening: respawn, then back off before checking again (§2).
      await spawnHub();
      armBackoff();
    },
    arm(): void {
      if (closed) return;
      // Hold the child handle for `spawnWaitMs`, then let the hub outlive pi (§2).
      if (waitTimer === null) {
        waitTimer = deps.setTimer(options.spawnWaitMs, () => {
          waitTimer = null;
          releaseChild();
        });
      }
      armBackoff();
    },
    async checkAdvertisedName(): Promise<void> {
      if (closed || nameChecked) return;
      nameChecked = true;
      try {
        const resolved = await deps.lookup(options.advertiseName);
        // Loopback counts as resolution success: macOS answers a host's own
        // `.local` name with 127.0.0.1, so the laptop itself never toasts (§2).
        if (isLoopback(resolved.address)) return;
      } catch {
        deps.notify(`pi-to-go: ${options.advertiseName} does not resolve`, "warning");
      }
    },
    get failureReason(): string | null {
      return failureReason;
    },
    get spawned(): boolean {
      return spawned;
    },
    get attempts(): number {
      return attempts;
    },
    get backoffMs(): number {
      return backoffMs;
    },
    get readyNotified(): boolean {
      return readyNotified;
    },
    close(): void {
      closed = true;
      // Timers only. The api-hub is never killed: no `kill` call exists in this
      // file, and the child handle is released with `unref()` alone (§2, §6).
      if (waitTimer !== null) {
        waitTimer.cancel();
        waitTimer = null;
      }
      if (backoffTimer !== null) {
        backoffTimer.cancel();
        backoffTimer = null;
      }
      if (retryTimer !== null) {
        retryTimer.cancel();
        retryTimer = null;
      }
    },
  };

  return launcher;
}
