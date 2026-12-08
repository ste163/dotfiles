/**
 * The api-hub launcher: probe-first, spawn-once, reuse with no spawn, the
 * `spawnWaitMs` handle release, the failure reason read from the post-spawn
 * window of `logPath`, one toast per distinct reason with recovery resetting it,
 * the backoff progression from `backoffStartMs` doubling to `backoffMaxMs` and
 * its reset on a connect, the re-probe before any report, the advertised-name
 * check, and a shutdown that kills nothing (pi-to-go.md §2, §6, §11).
 *
 * Every boundary — spawn, probe, connect, log read, name lookup, clock, timer and
 * toast — arrives through the `deps.ts` seams, and `hooks` arrive as injected
 * functions, so the whole state machine is driven with no process, no socket, no
 * disk and no wall-clock wait (§11). Timers are records a spec fires by hand;
 * `setImmediate` only drains the microtasks a fired callback queued, so no spec
 * waits on time.
 *
 * Stale sockets: removing a stale socket file is the api-hub's job — the hub
 * unlinks its own socket before it binds, and the bridge has no `unlink` seam to
 * do it with. That absence is what this spec asserts, together with the fact
 * that `close()` spawns nothing and kills nothing.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveConfig } from "./config.ts";
import { defaultDeps, type BridgeSocket, type HubChild, type PiToGoDeps } from "./deps.ts";
import {
  NO_LOG_REASON,
  createLauncher,
  failureMessage,
  readyMessage,
  stripHubFailurePrefix,
  type HubLauncher,
  type LauncherHooks,
  type LauncherOptions,
} from "./spawn.ts";

const baseConfig = resolveConfig({
  env: {},
  homeDir: "/Users/sam",
  hostname: "mac",
  interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
});

const SOCKET = baseConfig.socketPath;
const LOG = baseConfig.logPath;
const HOST = baseConfig.advertiseHost;
const COMMAND = "/usr/local/bin/node";
const ARGV = ["--experimental-strip-types", "/repo/dotfiles/extensions/pi-to-go/api-hub/index.ts"];

/** The §2 ready toast, spelled out so a change in the launcher's text is a red spec. */
const READY = "pi-to-go ready at http://mac.local:4599";

/** `deps.ts`'s seam set: the whole surface the bridge may reach through. */
const SEAMS = [
  "connectSocket",
  "env",
  "host",
  "lookup",
  "mkdir",
  "notify",
  "now",
  "probeSocket",
  "readFile",
  "setTimer",
  "spawn",
];

/** A socket the launcher never touches: present only to satisfy the seam type. */
const deadSocket: BridgeSocket = {
  write: () => true,
  onDrain: () => {},
  onData: () => {},
  onConnect: () => {},
  onClose: () => {},
  onError: () => {},
  setTimeout: () => {},
  unref: () => {},
  destroy: () => {},
};

/** One armed timer, fired by the spec rather than by the clock. */
interface TimerRecord {
  ms: number;
  fire: () => void;
  cancelled: boolean;
}

/** Everything the launcher touched, in the order it touched it. */
interface Recorder {
  events: string[];
  spawns: { command: string; args: readonly string[]; detached: boolean; stdio: string }[];
  probes: string[];
  reads: string[];
  connects: string[];
  socketPaths: string[];
  lookups: string[];
  notifies: { message: string; level: string }[];
  childOps: string[];
  timers: TimerRecord[];
}

const recorder = (): Recorder => ({
  events: [],
  spawns: [],
  probes: [],
  reads: [],
  connects: [],
  socketPaths: [],
  lookups: [],
  notifies: [],
  childOps: [],
  timers: [],
});

/** The knobs a spec turns between launcher calls. */
interface World {
  probeOk: boolean;
  /** Contents of the hub log; null means the file is not there and the read rejects. */
  logText: string | null;
  /** Resolved address of the advertised name; null means a hard non-resolution. */
  lookupAddress: string | null;
  /** Message of the error a throwing spawn raises; null means the spawn succeeds. */
  spawnThrows: string | null;
  registered: boolean;
}

interface Fixture {
  launcher: HubLauncher;
  h: Recorder;
  world: World;
  deps: PiToGoDeps;
  fireChildError(message: string): void;
}

/** The launcher's options, taken from the resolved §10 defaults. */
const launcherOptions = (overrides: Partial<LauncherOptions> = {}): LauncherOptions => ({
  command: COMMAND,
  args: ARGV,
  socketPath: SOCKET,
  logPath: LOG,
  advertiseName: HOST,
  port: 4599,
  spawnWaitMs: 3000,
  retryMs: 2000,
  backoffStartMs: 5000,
  backoffMaxMs: 60_000,
  ...overrides,
});

/** A launcher over recording seams: a dead hub by default, with every knob reachable. */
const setup = (overrides: Partial<LauncherOptions> = {}): Fixture => {
  const h = recorder();
  const world: World = {
    probeOk: false,
    logText: "",
    lookupAddress: "127.0.0.1",
    spawnThrows: null,
    registered: false,
  };
  const errorListeners: ((error: Error) => void)[] = [];
  const child: HubChild = {
    unref: () => {
      h.events.push("unref");
      h.childOps.push("unref");
    },
    kill: (signal) => {
      h.childOps.push(`kill:${signal ?? "none"}`);
      h.events.push(`kill:${signal ?? "none"}`);
      return true;
    },
    onExit: () => {},
    onError: (listener) => {
      errorListeners.push(listener);
    },
  };
  const deps: PiToGoDeps = {
    spawn: (command, args, options) => {
      h.events.push(`spawn:${command}`);
      h.spawns.push({ command, args, detached: options.detached, stdio: options.stdio });
      if (world.spawnThrows !== null) throw new Error(world.spawnThrows);
      return child;
    },
    probeSocket: async (socketPath) => {
      h.events.push("probe");
      h.probes.push(socketPath);
      return world.probeOk ? { ok: true } : { ok: false, error: "ECONNREFUSED" };
    },
    connectSocket: (socketPath) => {
      h.events.push(`connectSocket:${socketPath}`);
      h.socketPaths.push(socketPath);
      return deadSocket;
    },
    now: () => 1_700_000_000_000,
    setTimer: (ms, callback) => {
      h.events.push(`setTimer:${String(ms)}`);
      const record: TimerRecord = { ms, fire: callback, cancelled: false };
      h.timers.push(record);
      return {
        cancel() {
          h.events.push(`cancel:${String(ms)}`);
          record.cancelled = true;
        },
      };
    },
    notify: (message, level) => {
      h.events.push(`notify:${message}`);
      h.notifies.push({ message, level: level ?? "info" });
    },
    lookup: async (hostname) => {
      h.events.push(`lookup:${hostname}`);
      h.lookups.push(hostname);
      if (world.lookupAddress === null) throw new Error("ENOTFOUND");
      return { address: world.lookupAddress, family: 4 };
    },
    mkdir: async () => {},
    readFile: async (path) => {
      h.events.push(`read:${path}`);
      h.reads.push(path);
      if (world.logText === null) throw new Error("ENOENT");
      return world.logText;
    },
    env: () => ({}),
    host: {
      homeDir: "/Users/sam",
      hostname: "mac",
      interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
      execPath: COMMAND,
      nodeMajor: 24,
      pid: 4242,
    },
  };
  const hooks: LauncherHooks = {
    connect: () => {
      h.events.push("connect");
      h.connects.push("connect");
    },
    isRegistered: () => world.registered,
  };
  return {
    launcher: createLauncher(deps, launcherOptions(overrides), hooks),
    h,
    world,
    deps,
    fireChildError: (message) => {
      for (const listener of errorListeners) listener(new Error(message));
    },
  };
};

/** Drain the microtasks a fired async callback queued, without waiting on a clock. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Fire one armed timer by index and let its async continuation finish. */
const fire = async (f: Fixture, index: number): Promise<void> => {
  const timer = f.h.timers[index];
  assert.ok(timer, `timer ${String(index)} is armed`);
  timer.fire();
  await settle();
};

/** Fire the most recently armed timer. */
const fireLast = async (f: Fixture): Promise<void> => {
  await fire(f, f.h.timers.length - 1);
};

/** What a spawned hub writes after its own spawn, as one hub would. */
const setPostSpawnLog = (f: Fixture, reason: string): void => {
  f.world.logText = `api-hub failed — ${reason}\n`;
};

const failures = (f: Fixture): string[] =>
  f.h.notifies.filter((note) => note.level === "error").map((note) => note.message);

const messages = (f: Fixture): string[] => f.h.notifies.map((note) => note.message);

test("construction touches no seam: no probe, no spawn, no connect, no notify, no timer (§2, §11)", () => {
  const f = setup();
  assert.deepEqual(f.h.events, []);
  assert.deepEqual(f.h.spawns, []);
  assert.deepEqual(f.h.notifies, []);
  assert.deepEqual(f.h.timers, []);
});

test("the spec's seams are `deps.ts`'s seam set exactly, with no unlink and no kill (§9, §11)", () => {
  const f = setup();
  assert.deepEqual(Object.keys(f.deps).toSorted(), SEAMS);
  assert.deepEqual(Object.keys(defaultDeps()).toSorted(), SEAMS);
  assert.equal(Object.hasOwn(defaultDeps(), "unlink"), false, "no unlink seam exists");
  assert.equal(Object.hasOwn(defaultDeps(), "kill"), false, "no kill seam exists");
});

test("a live hub is probed first and reused: connect with no spawn, ready toast once (§2 step 1)", async () => {
  const f = setup();
  f.world.probeOk = true;
  await f.launcher.start();
  assert.deepEqual(f.h.events, ["probe", "connect", `notify:${READY}`]);
  assert.deepEqual(f.h.probes, [SOCKET], "the probe is the first thing the launcher does");
  assert.deepEqual(f.h.spawns, [], "a live hub is never spawned");
  assert.deepEqual(f.h.socketPaths, [], "the launcher opens no socket: the bridge connects");
  assert.equal(f.launcher.readyNotified, true);
  await f.launcher.retryTick();
  assert.deepEqual(f.h.spawns, [], "a tick reuses the live hub too");
  assert.equal(f.h.connects.length, 2, "the tick reconnected to the same hub");
  assert.deepEqual(messages(f), [READY], "one ready toast per pi start");
  assert.equal(f.launcher.spawned, false);
  assert.equal(f.launcher.attempts, 0);
});

test("a dead hub is spawned once, detached with stdio ignore, and shows no toast (§2 step 2)", async () => {
  const f = setup();
  await f.launcher.start();
  assert.deepEqual(f.h.events, ["probe", `read:${LOG}`, `spawn:${COMMAND}`]);
  assert.deepEqual(f.h.spawns, [{ command: COMMAND, args: ARGV, detached: true, stdio: "ignore" }]);
  assert.equal(f.launcher.spawned, true);
  assert.equal(f.launcher.attempts, 1);
  assert.deepEqual(f.h.notifies, [], "no ready toast for a hub nobody has talked to");
  assert.deepEqual(
    f.h.childOps,
    [],
    "the handle is held until register arrives or spawnWaitMs elapses",
  );
});

test("the backoff ticks re-check and never re-spawn: spawn-once holds through the report path (§2 steps 2-5)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  setPostSpawnLog(f, "boom");
  await fire(f, 1);
  await fireLast(f);
  assert.equal(f.h.spawns.length, 1, "the spawn happened once, at start");
  assert.equal(f.launcher.attempts, 1);
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — boom"]);
});

test("a tick with nothing listening respawns; a tick with a live hub only re-connects (§2 step 1)", async () => {
  const f = setup();
  await f.launcher.retryTick();
  assert.equal(f.h.spawns.length, 1, "the tick spawned the dead hub");
  assert.deepEqual(
    f.h.timers.map((timer) => timer.ms),
    [5000],
    "a respawn arms the backoff, not a spawn hold",
  );
  f.world.probeOk = true;
  await f.launcher.retryTick();
  assert.equal(f.h.spawns.length, 1, "a live hub is never spawned again");
  assert.equal(f.h.connects.length, 1, "the live hub is reached through the bridge's connect");
  assert.equal(f.launcher.attempts, 1);
});

test("the child handle is held for spawnWaitMs and then released with unref alone (§2 step 2)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  assert.deepEqual(
    f.h.timers.map((timer) => timer.ms),
    [3000, 5000],
    "the spawn hold first, then the first backoff tick",
  );
  const heldOps = f.h.childOps.filter((op) => op.startsWith("kill"));
  assert.deepEqual(
    heldOps,
    [],
    "the handle is held while the hold timer is armed, and never killed",
  );
  await fire(f, 0);
  const releaseOps = f.h.childOps.filter((op) => op.startsWith("kill"));
  assert.deepEqual(releaseOps, [], "no kill in the release path");
  assert.deepEqual(f.h.childOps, ["unref"], "released with unref, never killed");
});

test("register arriving releases the handle with unref and resets the backoff (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  f.world.registered = true;
  f.launcher.onRegistered();
  assert.deepEqual(f.h.childOps, ["unref"]);
  assert.equal(f.launcher.backoffMs, 5000, "the backoff is reset to backoffStartMs");
  assert.deepEqual(messages(f), [READY]);
});

test("the reason is read from the post-spawn window of logPath, never a previous run's line (§2 step 4)", async () => {
  const f = setup();
  f.world.logText = "api-hub failed — previous run\n";
  await f.launcher.start();
  f.launcher.arm();
  f.world.logText = "api-hub failed — previous run\napi-hub failed — listen EADDRINUSE 4599\n";
  await fire(f, 1);
  assert.equal(
    f.launcher.failureReason,
    "listen EADDRINUSE 4599",
    "only the post-spawn line is quoted",
  );
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — listen EADDRINUSE 4599"]);
  assert.deepEqual(f.h.reads, [LOG, LOG], "the baseline read, then the window read");
});

test("the last non-empty post-spawn line wins, and the hub's own prefix is never doubled (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  f.world.logText = "api-hub failed — first\n\napi-hub failed — listen EADDRINUSE\n\n";
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, "listen EADDRINUSE");
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — listen EADDRINUSE"]);
  setPostSpawnLog(f, "second");
  await fireLast(f);
  assert.deepEqual(failures(f), [
    "pi-to-go: api-hub failed — listen EADDRINUSE",
    "pi-to-go: api-hub failed — second",
  ]);
});

test("a log line with no hub prefix is reported verbatim as the reason (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  f.world.logText = "node: bootstrap failed\n";
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, "node: bootstrap failed");
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — node: bootstrap failed"]);
});

test("a spawned hub that wrote nothing reports the fixed no-log reason (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, NO_LOG_REASON);
  assert.deepEqual(failures(f), [`pi-to-go: api-hub failed — ${NO_LOG_REASON}`]);
});

test("an absent log file reports the fixed no-log reason, not a read error (§2 step 4)", async () => {
  const f = setup();
  f.world.logText = null;
  await f.launcher.start();
  f.launcher.arm();
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, NO_LOG_REASON);
  assert.deepEqual(f.h.reads, [LOG, LOG]);
});

test("a spawn that throws reports the spawn error, with String(error)'s Error: prefix (§2 step 4, r14 ruling)", async () => {
  const f = setup();
  f.world.spawnThrows = "spawn EACCES";
  await f.launcher.start();
  f.launcher.arm();
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, "Error: spawn EACCES");
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — Error: spawn EACCES"]);
});

test("the child's own error becomes the reason when the log window stays empty (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  f.fireChildError("child died on exec");
  await fire(f, 1);
  assert.equal(f.launcher.failureReason, "child died on exec");
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — child died on exec"]);
});

test("one toast per distinct reason: the same reason never repeats, a new reason toasts again (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  setPostSpawnLog(f, "EADDRINUSE");
  await fire(f, 1);
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — EADDRINUSE"]);
  await fireLast(f);
  assert.deepEqual(
    failures(f),
    ["pi-to-go: api-hub failed — EADDRINUSE"],
    "no toast on every tick",
  );
  setPostSpawnLog(f, "EACCES");
  await fireLast(f);
  assert.deepEqual(failures(f), [
    "pi-to-go: api-hub failed — EADDRINUSE",
    "pi-to-go: api-hub failed — EACCES",
  ]);
});

test("recovery resets the failure state, so a returning reason toasts again (§2 step 4)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  setPostSpawnLog(f, "boom");
  await fire(f, 1);
  assert.deepEqual(failures(f), ["pi-to-go: api-hub failed — boom"]);
  f.world.registered = true;
  f.launcher.onRegistered();
  assert.equal(f.launcher.failureReason, null, "recovery clears the reported reason");
  assert.deepEqual(messages(f), ["pi-to-go: api-hub failed — boom", READY]);
  f.world.registered = false;
  await fireLast(f);
  assert.deepEqual(failures(f), [
    "pi-to-go: api-hub failed — boom",
    "pi-to-go: api-hub failed — boom",
  ]);
  assert.equal(f.launcher.failureReason, "boom");
});

test("backoff starts at backoffStartMs, doubles to backoffMaxMs and caps there (§2 step 5)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  setPostSpawnLog(f, "boom");
  await fire(f, 1);
  await fire(f, 2);
  await fire(f, 3);
  await fire(f, 4);
  await fire(f, 5);
  assert.deepEqual(
    f.h.timers.map((timer) => timer.ms),
    [3000, 5000, 10000, 20000, 40000, 60_000, 60_000],
    "the hold timer, then the doubling progression capped at backoffMaxMs",
  );
  assert.equal(f.launcher.backoffMs, 60_000, "the progression never runs past the cap");
  assert.deepEqual(
    failures(f),
    ["pi-to-go: api-hub failed — boom"],
    "one toast across the whole ladder",
  );
});

test("a successful connect resets the backoff to backoffStartMs (§2 step 5)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  setPostSpawnLog(f, "boom");
  await fire(f, 1);
  assert.equal(f.launcher.backoffMs, 20000, "the ladder has advanced past backoffStartMs");
  f.world.probeOk = true;
  await fire(f, 2);
  assert.equal(f.launcher.backoffMs, 5000, "a connect restarts the progression");
  assert.equal(f.launcher.failureReason, null);
});

test("the tick re-probes before reporting: a bind-race winner is connected silently (§2 step 3)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  f.world.probeOk = true;
  await fire(f, 1);
  assert.deepEqual(failures(f), [], "the loser reports nothing about a hub that came up");
  assert.equal(f.launcher.failureReason, null);
  assert.deepEqual(f.h.childOps, ["unref"], "the child it spawned is released, never killed");
  assert.deepEqual(f.h.events, [
    "probe",
    `read:${LOG}`,
    `spawn:${COMMAND}`,
    "setTimer:3000",
    "setTimer:5000",
    "probe",
    "unref",
    "connect",
    `notify:${READY}`,
  ]);
});

test("the advertised name is looked up once per pi start and loopback counts as success (§2)", async () => {
  const f = setup();
  f.world.lookupAddress = "127.0.0.1";
  await f.launcher.checkAdvertisedName();
  await f.launcher.checkAdvertisedName();
  assert.deepEqual(f.h.lookups, [HOST], "one IPv4 lookup per pi start");
  assert.deepEqual(
    f.h.notifies,
    [],
    "a host answering its own name with loopback is not a failure",
  );
});

test("an IPv6 loopback address counts as success too (§2)", async () => {
  const f = setup();
  f.world.lookupAddress = "::1";
  await f.launcher.checkAdvertisedName();
  assert.deepEqual(f.h.notifies, []);
});

test("a real non-loopback address toasts nothing: only a hard non-resolution is reported (§2)", async () => {
  const f = setup();
  f.world.lookupAddress = "192.168.4.49";
  await f.launcher.checkAdvertisedName();
  assert.deepEqual(f.h.notifies, []);
});

test("a hard non-resolution toasts a warning, once (§2)", async () => {
  const f = setup();
  f.world.lookupAddress = null;
  await f.launcher.checkAdvertisedName();
  await f.launcher.checkAdvertisedName();
  assert.deepEqual(f.h.lookups, [HOST], "the check is one-shot");
  assert.deepEqual(f.h.notifies, [
    { message: "pi-to-go: mac.local does not resolve", level: "warning" },
  ]);
});

test("close cancels the armed timers and kills nothing: the hub outlives pi (§2, §6)", async () => {
  const f = setup();
  await f.launcher.start();
  f.launcher.arm();
  const spawns = f.h.spawns.length;
  const probes = f.h.probes.length;
  const timers = f.h.timers.length;
  f.launcher.close();
  assert.deepEqual(
    f.h.timers.filter((timer) => timer.cancelled).map((timer) => timer.ms),
    [3000, 5000],
    "both armed timers are cancelled",
  );
  await f.launcher.retryTick();
  f.launcher.arm();
  await f.launcher.checkAdvertisedName();
  await fireLast(f);
  assert.equal(f.h.spawns.length, spawns, "a closed launcher spawns nothing");
  assert.equal(f.h.probes.length, probes, "a closed launcher probes nothing");
  assert.equal(f.h.timers.length, timers, "a closed launcher arms nothing");
  assert.deepEqual(f.h.lookups, [], "a closed launcher looks nothing up");
  const killOps = f.h.childOps.filter((op) => op.startsWith("kill"));
  assert.deepEqual(killOps, [], "no kill call, ever");
  assert.deepEqual(f.h.childOps, [], "close never unrefs and never kills");
});

test("start() is closed-guarded like every other entry: a start after close is inert (§2, C4)", async () => {
  const f = setup();
  f.world.probeOk = true;
  await f.launcher.start();
  const probes = f.h.probes.length;
  assert.equal(probes, 1, "a live launcher probes on start");
  f.launcher.close();
  await f.launcher.start();
  assert.equal(f.h.probes.length, probes, "a closed launcher probes nothing on start");
  assert.deepEqual(f.h.spawns, [], "a closed launcher spawns nothing on start");
  assert.deepEqual(f.h.connects, ["connect"], "a closed launcher opens no connection");
  assert.deepEqual(
    f.h.timers.map((timer) => timer.ms),
    [],
    "a closed launcher arms nothing",
  );
  assert.equal(f.launcher.spawned, false, "the spawn count never moves");
});

test("the exported text helpers build the §2 toast and strip the hub prefix exactly once", () => {
  assert.equal(readyMessage("mac.local", 4599), "pi-to-go ready at http://mac.local:4599");
  assert.equal(failureMessage("boom"), "pi-to-go: api-hub failed — boom");
  assert.equal(stripHubFailurePrefix("api-hub failed — boom"), "boom");
  assert.equal(stripHubFailurePrefix("no prefix here"), "no prefix here");
});
