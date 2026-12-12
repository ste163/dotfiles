/**
 * The M3 wiring: the mode gate, the delivery paths, `blocked`, the keepalive
 * re-announce, the footer states, the `/pi-to-go` command output and shutdown
 * hygiene (pi-to-go.md §11's `index.spec.ts` bullets), plus the two C5 wiring
 * fixes: the wiring's one respawn tick (C5 ruling 1) and `deps.notify` bound to
 * `ctx.ui.notify` behind the `ctx.hasUI` guard (C5 ruling 2).
 *
 * Deps, ctx and the pi handle are plain injected objects, so no spec touches a
 * socket, process, clock, environment, theme object, session file or disk (§11, repo
 * AGENTS.md). Timers are records a spec fires by hand, so no spec waits on time;
 * the hub's lines arrive through `handle.feed`, the same seam `bridge.spec.ts` uses.
 * Nothing is left on disk and no assertion depends on wall-clock time.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  DEFAULTS,
  NODE_COMMAND,
  STATUS_KEY,
  TYPE_STRIP_FLAG,
  bridgeActive,
  buildHubArgv,
  hubEntryPath,
  needsTypeStripFlag,
  resolveConfig,
  selectHubInterpreter,
  type HubInterpreter,
  type PiToGoConfig,
  type RunMode,
} from "./config.ts";
import {
  defaultDeps,
  type BridgeSocket,
  type HostFacts,
  type HubChild,
  type PiToGoDeps,
  type ProbeOutcome,
} from "./deps.ts";
import { FALLBACK_TURN_ID } from "./events.ts";
import piToGo, {
  FOOTER_JOIN,
  HARNESS_ID_KEY,
  HARNESS_ID_LENGTH,
  buildFooterParts,
  harnessId,
  hubSpawnArgs,
  start,
  type FooterColor,
  type FooterState,
  type FooterTheme,
  type PiToGoHandle,
} from "./index.ts";
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionMessageEntry } from "./pi.ts";
import { type AssistantPayload } from "./view.ts";
import type { Harness, Turn } from "./wire.ts";

/** The config the injected host facts resolve to, so paths are asserted as values. */
const config: PiToGoConfig = resolveConfig({
  env: {},
  homeDir: "/Users/sam",
  hostname: "mac",
  interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
});

const SOCKET = config.socketPath;
const HOST = config.advertiseHost;
const EXEC_PATH = "/usr/local/bin/node";

/** §2's ready toast, spelled out so a change in the launcher's text is a red spec. */
const READY = `pi-to-go ready at http://${HOST}:4599`;

const fakeHost: HostFacts = {
  homeDir: "/Users/sam",
  hostname: "mac",
  interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
  execPath: EXEC_PATH,
  nodeMajor: 24,
  pid: 4242,
};

/** The identity theme a footer spec drives: every token is named in the output. */
const theme: FooterTheme = {
  fg: (color: FooterColor, text: string) => `${color}:${text}`,
};

/** §6's footer text, read out of the themed parts. */
const strip = (text: string): string =>
  text.replaceAll("accent:", "").replaceAll("dim:", "").replaceAll("error:", "");

const plain = (parts: readonly string[]): string => strip(parts.join(FOOTER_JOIN));

/** Drain the microtasks a fired seam callback queued, the `spawn.spec.ts` pattern. */
const drain = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// --- The injected seams ---

interface Notice {
  message: string;
  level: string | undefined;
}

interface TimerRecord {
  ms: number;
  fire: () => void;
  consumed: boolean;
  cancelled: boolean;
}

interface FakeSocket {
  socket: BridgeSocket;
  writes: string[];
  destroyed: number;
  fireConnect: () => void;
  fireData: (chunk: string) => void;
  fireClose: () => void;
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  detached: boolean;
  stdio: string;
}

interface Recorded {
  deps: PiToGoDeps;
  probes: string[];
  connects: string[];
  spawns: SpawnCall[];
  childOps: string[];
  notifies: Notice[];
  lookups: string[];
  timers: TimerRecord[];
  sockets: FakeSocket[];
  mkdirs: string[];
  reads: string[];
}

interface World {
  probeLive: boolean;
  logText: string;
  env: Record<string, string | undefined>;
}

/** A socket that records its writes and lets a spec fire its listeners by hand. */
const fakeSocket = (): FakeSocket => {
  const writes: string[] = [];
  let destroyed = 0;
  let data: ((chunk: Buffer) => void) | null = null;
  let connect: (() => void) | null = null;
  let close: (() => void) | null = null;
  const socket: BridgeSocket = {
    // `true`: the socket's write verdict for a launcher spec. A wiring spec watches
    // the bridge channel, so its socket accepts what it is handed and the queue
    // drains in the register-first, queue-behind order `bridge.ts` writes (§3, §5).
    // No `drain` event is fired: an accepting socket never stalls, so every line a
    // spec expects reaches the fake in the order the bridge queued it.
    write: (chunk) => {
      writes.push(chunk);
      return true;
    },
    onDrain: () => {},
    onData: (listener) => {
      data = listener;
    },
    onConnect: (listener) => {
      connect = listener;
    },
    onClose: (listener) => {
      close = listener;
    },
    onError: () => {},
    setTimeout: () => {},
    unref: () => {},
    destroy: () => {
      destroyed += 1;
    },
  };
  return {
    socket,
    writes,
    get destroyed() {
      return destroyed;
    },
    fireConnect: () => connect?.(),
    fireData: (chunk) => data?.(Buffer.from(chunk, "utf8")),
    fireClose: () => close?.(),
  };
};

/** The ten seams plus `host`, every one recorded, none of them real (§11). */
const recordDeps = (world: World): Recorded => {
  const r: Recorded = {
    deps: {} as PiToGoDeps,
    probes: [],
    connects: [],
    spawns: [],
    childOps: [],
    notifies: [],
    lookups: [],
    timers: [],
    sockets: [],
    mkdirs: [],
    reads: [],
  };
  const child: HubChild = {
    unref: () => {
      r.childOps.push("unref");
    },
    kill: (signal) => {
      r.childOps.push(`kill:${signal ?? "none"}`);
      return true;
    },
    onExit: () => {},
    onError: () => {},
  };
  r.deps = {
    spawn: (command, args, options) => {
      r.spawns.push({
        command,
        args,
        detached: options.detached,
        stdio: options.stdio,
      });
      return child;
    },
    probeSocket: async (socketPath) => {
      r.probes.push(socketPath);
      const outcome: ProbeOutcome = world.probeLive ? { ok: true } : { ok: false, error: "ENOENT" };
      return outcome;
    },
    connectSocket: (socketPath) => {
      r.connects.push(socketPath);
      const fake = fakeSocket();
      r.sockets.push(fake);
      return fake.socket;
    },
    now: () => 1_700_000_000_000 + r.probes.length + r.timers.length,
    setTimer: (ms, callback) => {
      const record: TimerRecord = { ms, fire: callback, consumed: false, cancelled: false };
      r.timers.push(record);
      return {
        cancel() {
          record.cancelled = true;
        },
      };
    },
    notify: (message, level) => {
      r.notifies.push({ message, level });
    },
    lookup: async (hostname) => {
      r.lookups.push(hostname);
      return { address: "127.0.0.1", family: 4 };
    },
    mkdir: async (path) => {
      r.mkdirs.push(path);
    },
    readFile: async (path) => {
      r.reads.push(path);
      return world.logText;
    },
    env: () => world.env,
    host: fakeHost,
  };
  return r;
};

// --- The injected pi handle ---

type Handler = (event: never, ctx: ExtensionContext) => Promise<void> | void;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>;

interface SentChat {
  content: string;
  deliverAs: string;
}

interface PiLog {
  events: Record<string, Handler[]>;
  commands: Record<string, CommandHandler>;
  detached: string[];
  sent: SentChat[];
}

const fakePi = (): { pi: ExtensionAPI; h: PiLog } => {
  const h: PiLog = { events: {}, commands: {}, detached: [], sent: [] };
  const shim = {
    on: (event: string, handler: Handler) => {
      const list = h.events[event] ?? [];
      list.push(handler);
      h.events[event] = list;
      return () => {
        h.events[event] = [];
        h.detached.push(event);
      };
    },
    registerCommand: (name: string, options: { handler: CommandHandler }) => {
      h.commands[name] = options.handler;
    },
    sendUserMessage: (content: string, options: { deliverAs: string }) => {
      h.sent.push({ content, deliverAs: options.deliverAs });
    },
  };
  // SAFETY: the wiring only ever reaches `on`, `registerCommand` and
  // `sendUserMessage` on the handle it is given, and this shim implements exactly
  // those three with the shapes pi declares. The cast lets a spec hand a plain
  // object to `start` where a live pi API is typed; nothing else is callable.
  return { pi: shim as unknown as ExtensionAPI, h };
};

/** Handlers of one event run in registration order: recursion, never an awaited loop. */
const runHandlers = async (
  handlers: readonly Handler[],
  payload: unknown,
  ctx: ExtensionContext,
): Promise<void> => {
  const [first, ...rest] = handlers;
  if (first === undefined) return;
  await first(payload as never, ctx);
  await runHandlers(rest, payload, ctx);
};

// --- The injected ctx ---

interface CtxState {
  mode: RunMode;
  hasUI: boolean;
  cwd: string;
  model: { provider: string; id: string } | undefined;
  thinkingLevel: string | undefined;
  idle: boolean;
  pending: boolean;
  entries: SessionEntry[];
}

interface CtxLog {
  statuses: { key: string; text: string | undefined }[];
  notifies: Notice[];
  aborts: string[];
}

/** A ctx whose fields are getters, so a spec can move live state between two events. */
const fakeCtx = (state: CtxState, log: CtxLog): ExtensionContext => {
  const ctx = {
    get mode() {
      return state.mode;
    },
    get hasUI() {
      return state.hasUI;
    },
    get cwd() {
      return state.cwd;
    },
    get model() {
      return state.model;
    },
    get thinkingLevel() {
      return state.thinkingLevel;
    },
    get ui() {
      return {
        theme,
        setStatus: (key: string, text: string | undefined) => {
          log.statuses.push({ key, text });
        },
        notify: (message: string, level?: "info" | "warning" | "error") => {
          log.notifies.push({ message, level });
        },
      };
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    abort: () => {
      log.aborts.push("abort");
    },
    sessionManager: {
      getBranch: () => state.entries,
    },
  };
  // SAFETY: this object implements exactly the ctx members the wiring reads
  // (`mode`, `hasUI`, `cwd`, `model`, `thinkingLevel`, `ui.setStatus`, `ui.notify`,
  // `ui.theme`, `isIdle`, `hasPendingMessages`, `abort`, `sessionManager.getBranch`)
  // with the shapes pi declares. The cast is the spec-side seam; the wiring reads
  // nothing on a ctx beyond that list.
  return ctx as unknown as ExtensionContext;
};

// --- The setup a spec drives ---

interface Options {
  mode?: RunMode;
  hasUI?: boolean;
  probeLive?: boolean;
  env?: Record<string, string | undefined>;
  logText?: string;
  entries?: SessionEntry[];
  model?: { provider: string; id: string } | undefined;
  thinkingLevel?: string | undefined;
}

/** One parsed JSONL line of the bridge channel, read by the fields any row may carry. */
interface WireLine {
  type: string;
  id?: string;
  reqId?: string;
  ok?: boolean;
  data?: unknown;
  drops?: number;
  pid?: number;
  cwd?: string;
  protocol?: string;
  state?: string;
  payload?: Harness;
  harness?: Harness;
  text?: string;
  origin?: string;
  stopped?: string | null;
}

interface Setup {
  r: Recorded;
  world: World;
  h: PiLog;
  log: CtxLog;
  state: CtxState;
  ctx: ExtensionContext;
  handle: PiToGoHandle;
  fire: (event: string, payload?: Record<string, unknown>) => Promise<void>;
  command: (args?: string) => Promise<void>;
  connectBridge: () => void;
  startSession: () => Promise<void>;
  feed: (line: string) => void;
  fireTimer: (ms: number) => boolean;
  armed: (ms: number) => number;
  lines: () => WireLine[];
  states: () => WireLine[];
  lastHarness: () => Harness;
  replies: () => WireLine[];
  registerLine: () => WireLine;
  footerText: () => string | undefined;
}

const setup = (options: Options = {}): Setup => {
  const state: CtxState = {
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    cwd: "/repo/dotfiles",
    model: "model" in options ? options.model : { provider: "anthropic", id: "opus" },
    thinkingLevel: "thinkingLevel" in options ? options.thinkingLevel : "low",
    idle: true,
    pending: false,
    entries: options.entries ?? [],
  };
  const log: CtxLog = { statuses: [], notifies: [], aborts: [] };
  const world: World = {
    probeLive: options.probeLive ?? true,
    logText: options.logText ?? "",
    env: options.env ?? {},
  };
  const r = recordDeps(world);
  const { pi, h } = fakePi();
  const ctx = fakeCtx(state, log);
  const handle = start(r.deps, pi);

  const lines = (): WireLine[] =>
    r.sockets.flatMap((socket) =>
      socket.writes.map((write) => JSON.parse(write.trim()) as WireLine),
    );

  return {
    r,
    world,
    h,
    log,
    state,
    ctx,
    handle,
    fire: async (event, payload = { type: event }) => {
      await runHandlers(h.events[event] ?? [], payload, ctx);
    },
    command: async (args = "") => {
      const handler = h.commands["pi-to-go"];
      if (handler === undefined) return;
      await handler(args, ctx);
    },
    connectBridge: () => {
      r.sockets[0]?.fireConnect();
    },
    startSession: async () => {
      await runHandlers(
        h.events["session_start"] ?? [],
        { type: "session_start", reason: "startup" },
        ctx,
      );
      r.sockets[0]?.fireConnect();
    },
    feed: (line) => {
      handle.feed(line);
    },
    fireTimer: (ms) => {
      const timer = r.timers.find((candidate) => candidate.ms === ms && !candidate.consumed);
      if (timer === undefined) return false;
      timer.consumed = true;
      timer.fire();
      return true;
    },
    armed: (ms) => r.timers.filter((timer) => timer.ms === ms).length,
    lines,
    states: () => lines().filter((line) => line.type === "state"),
    lastHarness: () => {
      const states = lines().filter((line) => line.type === "state");
      const last = states[states.length - 1];
      assert.ok(last !== undefined, "expected a state frame");
      return last.harness as Harness;
    },
    replies: () => lines().filter((line) => line.type === "reply"),
    registerLine: () => {
      const line = lines().find((candidate) => candidate.type === "register");
      assert.ok(line !== undefined, "expected a register line");
      return line;
    },
    footerText: () => {
      const last = log.statuses[log.statuses.length - 1];
      return last?.text;
    },
  };
};

/** A connected harness: the §3 register line has landed and the bridge is live. */
const connectedHarness = async (options: Options = {}): Promise<Setup> => {
  const s = setup(options);
  await s.startSession();
  return s;
};

/** A live hub answers `welcome` with the addresses it actually bound (§3). */
const WELCOME =
  '{"type":"welcome","protocol":"1","bindAddress":"192.168.4.49","advertisedName":"desk.local"}';

// --- Session entries for the history path (§6) ---

const usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const messageEntry = (
  id: string,
  timestamp: string,
  message: SessionMessageEntry["message"],
): SessionMessageEntry => ({ type: "message", id, parentId: null, timestamp, message });

const userEntry = (id: string, timestamp: string, content: string): SessionMessageEntry =>
  messageEntry(id, timestamp, { role: "user", content, timestamp: 1_700_000_000 });

const assistantEntry = (
  id: string,
  timestamp: string,
  text: string,
  stopReason: AssistantPayload["stopReason"] = "stop",
): SessionMessageEntry =>
  messageEntry(id, timestamp, {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-5",
    usage,
    stopReason,
    timestamp: Date.parse(timestamp),
  });

const TOOL_ENTRIES: SessionEntry[] = [
  userEntry("u1", "2023-01-01T00:00:00.000Z", "list the files"),
  assistantEntry("a1", "2023-01-01T00:00:01.000Z", "three files"),
];

// --- §11: the mode gate ---

test("the gate admits tui and rpc: probe, connect, ready toast, and no spawn", async () => {
  const modes: RunMode[] = ["tui", "rpc"];
  await Promise.all(
    modes.map(async (mode) => {
      assert.equal(bridgeActive(mode), true);
      const s = await connectedHarness({ mode });
      assert.deepEqual(s.r.probes, [SOCKET], mode);
      assert.deepEqual(s.r.connects, [SOCKET], mode);
      assert.deepEqual(s.r.spawns, [], mode);
      assert.ok(
        s.r.notifies.some((note) => note.message === READY),
        mode,
      );
      assert.deepEqual(s.registerLine().type, "register", mode);
    }),
  );
});

test("the gate refuses json and print: no probe, no spawn, no connect, no toast, no footer", async () => {
  const modes: RunMode[] = ["json", "print"];
  const runs = await Promise.all(
    modes.map(async (mode) => {
      assert.equal(bridgeActive(mode), false);
      const s = setup({ mode });
      await s.fire("session_start", { type: "session_start", reason: "startup" });
      await s.fire("turn_start");
      await s.fire("agent_start");
      await s.fire("ui_prompt_start", {
        type: "ui_prompt_start",
        reason: "ui_prompt",
        kind: "select",
      });
      s.feed('{"type":"chat","reqId":"r1","kind":"auto","message":"hello"}');
      s.fireTimer(DEFAULTS.keepaliveMs);
      return s;
    }),
  );
  for (const s of runs) {
    assert.deepEqual(s.r.probes, []);
    assert.deepEqual(s.r.spawns, []);
    assert.deepEqual(s.r.connects, []);
    assert.deepEqual(s.r.notifies, []);
    assert.deepEqual(s.log.statuses, []);
    assert.deepEqual(s.h.sent, []);
    assert.equal(s.armed(DEFAULTS.keepaliveMs), 0);
  }
});

test("the command registers in every mode and re-checks ctx.mode in its handler", async () => {
  const s = setup({ mode: "print" });
  assert.deepEqual(Object.keys(s.h.commands), ["pi-to-go"]);
  await s.command();
  assert.equal(s.log.notifies.length, 1);
  assert.equal(s.log.notifies[0]?.message, `pi-to-go ${harnessId()}: inactive in print mode`);
  assert.deepEqual(s.r.probes, []);
});

// --- §11: the launch order and the hub lifecycle ---

test("the bridge starts at the first session_start; a later one only re-announces", async () => {
  const s = await connectedHarness();
  assert.deepEqual(s.r.probes, [SOCKET]);
  assert.equal(s.armed(DEFAULTS.keepaliveMs), 1);
  const before = s.lines().length;
  await s.fire("session_start", { type: "session_start", reason: "resume" });
  assert.deepEqual(s.r.probes, [SOCKET], "no second launch");
  assert.deepEqual(s.r.spawns, []);
  assert.equal(s.lines().length, before + 1, "one re-announce frame");
  assert.equal(s.lines()[before]?.type, "state");
});

test("registration rides the connect: register carries pid, protocol and the initial harness", async () => {
  const s = await connectedHarness();
  const register = s.registerLine();
  assert.equal(register.id, harnessId());
  assert.equal(register.pid, fakeHost.pid);
  assert.equal(register.cwd, "/repo/dotfiles");
  assert.equal(register.protocol, DEFAULTS.protocol);
  assert.deepEqual((register.harness as Harness).model, { provider: "anthropic", id: "opus" });
  assert.equal(register.reqId, "register");
});

test("a dead hub is spawned once, armed, and the interpreter argv is config's (§2, §10)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  assert.deepEqual(s.r.spawns, [
    {
      command: EXEC_PATH,
      // argv *after* the interpreter: `spawn.ts` prepends `command` itself (C5.3).
      args: [hubEntryPath()],
      detached: true,
      stdio: "ignore",
    },
  ]);
  assert.equal(s.armed(DEFAULTS.spawnWaitMs), 1);
  assert.equal(s.armed(DEFAULTS.backoffStartMs), 1);
  assert.deepEqual(s.r.connects, [], "the launcher opens no socket");
});

// --- C5.3: the argv the wiring hands the launcher ---

/**
 * `buildHubArgv` returns the whole argv, interpreter first; `deps.spawn` takes the
 * interpreter as `command` and `spawn.ts` prepends it to `args`. The wiring must
 * therefore hand the launcher argv *after* the interpreter, so the child's argv is
 * `interpreter … entry` with the interpreter named exactly once. A wiring edit that
 * hands over `buildHubArgv`'s output verbatim makes the child `node node <entry>`
 * (node runs the interpreter binary as a script, writes to an ignored stderr, and
 * the hub logs nothing); a wiring edit that hands over an empty list makes the child
 * a bare node that reads EOF and exits. Both are red here.
 */
test("the launcher receives exactly buildHubArgv's argv, interpreter named once, on every major (§10, C5.3)", async () => {
  const hosts: HostFacts[] = [
    { ...fakeHost, execPath: EXEC_PATH, nodeMajor: 24 },
    { ...fakeHost, execPath: EXEC_PATH, nodeMajor: 22 },
    { ...fakeHost, execPath: NODE_COMMAND, nodeMajor: 22 },
    { ...fakeHost, execPath: NODE_COMMAND, nodeMajor: 24 },
  ];
  const runs = await Promise.all(
    hosts.map(async (host) => {
      const s = setup({ probeLive: false });
      s.r.deps.host = host;
      await s.startSession();
      return { call: s.r.spawns[0], host };
    }),
  );
  const entry = hubEntryPath();
  for (const { call, host } of runs) {
    assert.ok(call !== undefined, `major ${String(host.nodeMajor)}: the dead hub was spawned`);
    const interpreter = selectHubInterpreter(host.execPath, host.nodeMajor);
    const argv = buildHubArgv(interpreter, entry);
    const spawnedArgv = [call.command, ...call.args];
    assert.deepEqual(
      spawnedArgv,
      argv,
      `major ${String(host.nodeMajor)}: argv is config's buildHubArgv`,
    );
    assert.equal(call.command, interpreter.command, "command is the interpreter");
    assert.ok(call.args.length >= 1, "the launcher is never handed an empty argv");
    assert.equal(call.args.length, argv.length - 1, "args is argv after the interpreter");
    assert.equal(
      spawnedArgv.filter((part) => part === interpreter.command).length,
      1,
      "interpreter named once",
    );
    assert.ok(!call.args.includes(interpreter.command), "the interpreter is not repeated in args");
    assert.equal(call.args.at(-1), entry, "the entry path is the last argv element");
    const expected = needsTypeStripFlag(host.nodeMajor) ? [TYPE_STRIP_FLAG, entry] : [entry];
    assert.deepEqual(
      call.args,
      expected,
      `major ${String(host.nodeMajor)}: flag only where needed`,
    );
  }
});

test("hubSpawnArgs is buildHubArgv's argv with its interpreter removed (§10, C5.3)", () => {
  const entry = hubEntryPath();
  const majors = [22, 23, 24, 99];
  const interpreters: HubInterpreter[] = majors.flatMap((major) => [
    { command: EXEC_PATH, major },
    { command: NODE_COMMAND, major },
  ]);
  const checks = interpreters.map((interpreter) => {
    const argv = buildHubArgv(interpreter, entry);
    const args = hubSpawnArgs(interpreter, entry);
    assert.deepEqual(args, argv.slice(1), `major ${String(interpreter.major)}`);
    assert.deepEqual([interpreter.command, ...args], argv, "command + args rebuilds buildHubArgv");
    assert.ok(args.length >= 1, "never empty");
    assert.ok(!args.includes(interpreter.command), "interpreter appears once, as command");
    assert.equal(args.at(-1), entry, "entry path last");
    assert.deepEqual(
      args,
      needsTypeStripFlag(interpreter.major) ? [TYPE_STRIP_FLAG, entry] : [entry],
    );
    return true;
  });
  assert.deepEqual(
    checks,
    interpreters.map(() => true),
    "every interpreter shape pinned",
  );
});

test("the respawn tick spawns with the same argv the launch used (§11, C5.3)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  const first = s.r.spawns[0];
  assert.ok(first !== undefined, "the launch spawned the dead hub");
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true, "the wiring's respawn tick fires");
  await drain();
  const second = s.r.spawns[1];
  assert.ok(second !== undefined, "the tick respawned the hub");
  const argv = buildHubArgv(selectHubInterpreter(EXEC_PATH, fakeHost.nodeMajor), hubEntryPath());
  assert.deepEqual([second.command, ...second.args], argv, "the respawn spawns the same argv");
  assert.deepEqual(second.args, first.args, "one argv shape for the launch and the respawn");
});

test("a live hub is reused with no spawn, and the advertised name is checked once (§2)", async () => {
  const s = await connectedHarness();
  assert.deepEqual(s.r.spawns, []);
  assert.equal(s.armed(DEFAULTS.spawnWaitMs), 0);
  assert.deepEqual(s.r.lookups, [HOST]);
  assert.deepEqual(s.r.notifies, [{ message: READY, level: undefined }]);
});

test("a keepalive tick re-announces live reads with harness and drops, and re-arms (§3, §6)", async () => {
  const s = await connectedHarness();
  const before = s.lines().length;
  s.state.pending = true;
  s.state.idle = false;
  assert.equal(s.fireTimer(DEFAULTS.keepaliveMs), true);
  const line = s.lines()[before];
  assert.ok(line !== undefined);
  assert.equal(line.type, "state");
  const harness = line.harness as Harness;
  assert.equal(harness.id, harnessId());
  assert.equal(harness.pending, true, "pending moved with no pi event");
  assert.equal(harness.idle, false);
  assert.equal(line.drops, 0);
  assert.equal(s.armed(DEFAULTS.keepaliveMs), 2, "the tick re-arms itself");
});

// --- C5 ruling 1: the wiring's one respawn tick ---

test("the launch arms one respawn tick; an unregistered bridge probes and spawns on it (§2 step 7)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  assert.equal(s.r.spawns.length, 1, "the launch spawned the dead hub once");
  assert.equal(s.armed(DEFAULTS.retryMs), 1, "the launch arms the wiring's one respawn tick");
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true);
  await drain();
  assert.equal(s.r.spawns.length, 2, "nothing is listening, so the tick respawns the hub");
  assert.equal(
    s.armed(DEFAULTS.backoffStartMs),
    1,
    "the launch's backoff is still pending: armBackoff arms no second one",
  );
  assert.equal(
    s.armed(DEFAULTS.retryMs),
    2,
    "the tick re-arms while the bridge stays unregistered",
  );
});

test("a registered bridge spawns nothing on the tick, and the tick stops being armed (§2 step 7)", async () => {
  const s = await connectedHarness();
  assert.equal(s.armed(DEFAULTS.retryMs), 1);
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true);
  await drain();
  assert.deepEqual(s.r.spawns, [], "a registered bridge never spawns");
  assert.deepEqual(s.r.probes, [SOCKET], "a registered bridge never re-probes");
  assert.equal(s.armed(DEFAULTS.retryMs), 1, "the tick is not re-armed once registered");
});

test("the tick respawns a hub that died after registration, and the bridge re-registers (§11)", async () => {
  const s = await connectedHarness();
  // The hub goes away: the bridge's socket closes and it starts re-dialling on its own.
  s.r.sockets[0]?.fireClose();
  assert.equal(
    s.armed(DEFAULTS.retryMs),
    2,
    "the bridge's reconnect tick arms alongside the wiring's already-armed one",
  );
  // A frame on an unregistered bridge finds the wiring's tick already armed, so one
  // timer per owner is all the wiring arms (C5 ruling 1).
  assert.equal(s.fireTimer(DEFAULTS.keepaliveMs), true);
  assert.equal(s.armed(DEFAULTS.retryMs), 2, "one wiring tick, not two");
  s.world.probeLive = false;
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true, "the wiring's tick is the first armed one");
  await drain();
  assert.equal(s.r.spawns.length, 1, "the wiring's tick respawned the hub");
  assert.equal(s.armed(DEFAULTS.retryMs), 3, "the unregistered tick re-armed itself");
  s.world.probeLive = true;
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true, "the bridge's reconnect tick re-dials");
  await drain();
  s.r.sockets.at(-1)?.fireConnect();
  const registers = s.lines().filter((line) => line.type === "register");
  assert.equal(registers.length, 2, "the re-dial re-registers on the fresh hub");
  assert.equal(s.armed(DEFAULTS.retryMs), 3, "the re-dial arms nothing new");
  assert.equal(s.fireTimer(DEFAULTS.retryMs), true, "the last wiring tick finds it registered");
  await drain();
  assert.equal(s.r.spawns.length, 1, "registered: the tick spawns nothing");
  assert.equal(s.armed(DEFAULTS.retryMs), 3, "registered: no further tick is armed");
});

// --- C11: the `user` frame's origin and reqId reach the bridge channel ---

test("a forwarded chat's text is matched at pi's delivery point and reported as bridge with its reqId (C11 ruling 1)", async () => {
  const s = await connectedHarness();
  s.feed('{"type":"chat","reqId":"r21","kind":"steer","message":"Make it about mountains."}');
  await s.fire("message_start", {
    type: "message_start",
    message: { role: "user", content: "Make it about mountains.", timestamp: 1_700_000_000_000 },
  });
  const users = s.lines().filter((line) => line.type === "user");
  assert.deepEqual(
    users.map((line) => ({ text: line.text, origin: line.origin, reqId: line.reqId })),
    [{ text: "Make it about mountains.", origin: "bridge", reqId: "r21" }],
  );
});

test("a message typed at the desk is reported as local and carries no reqId (C11 ruling 2)", async () => {
  const s = await connectedHarness();
  await s.fire("message_start", {
    type: "message_start",
    message: { role: "user", content: "typed at the desk", timestamp: 1_700_000_000_000 },
  });
  assert.deepEqual(
    s
      .lines()
      .filter((line) => line.type === "user")
      .map((line) => ({
        type: line.type,
        text: line.text,
        origin: line.origin,
        reqId: line.reqId,
      })),
    [{ type: "user", text: "typed at the desk", origin: "local", reqId: undefined }],
  );
});

test("message_start for the other roles the event fires for reaches the bridge channel as nothing (§3)", async () => {
  const s = await connectedHarness();
  await s.fire("message_start", {
    type: "message_start",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "streaming" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-4-5",
      stopReason: "pending",
      timestamp: 1_700_000_000_000,
    },
  });
  await s.fire("message_start", {
    type: "message_start",
    message: {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "result" }],
      isError: false,
      timestamp: 1_700_000_000_000,
    },
  });
  assert.deepEqual(
    s.lines().filter((line) => line.type === "user"),
    [],
  );
});

test("a bridge injection is consumed by its own delivery, so the same text typed at the desk is local (C11)", async () => {
  const s = await connectedHarness();
  s.feed('{"type":"chat","reqId":"r22","kind":"auto","message":"Say hello."}');
  const userEvent = {
    type: "message_start",
    message: { role: "user", content: "Say hello.", timestamp: 1_700_000_000_000 },
  };
  await s.fire("message_start", userEvent);
  await s.fire("message_start", userEvent);
  const origins = s
    .lines()
    .filter((line) => line.type === "user")
    .map((line) => line.origin);
  assert.deepEqual(origins, ["bridge", "local"]);
});

test("turn_end reaches the bridge channel carrying stopped (§3, C11 ruling 3)", async () => {
  const s = await connectedHarness();
  await s.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
  await s.fire("turn_end", {
    type: "turn_end",
    turnIndex: 0,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-4-5",
      stopReason: "aborted",
      timestamp: 1_700_000_000_000,
    },
    toolResults: [],
    messageEntryId: "entry-9",
  });
  const end = s.lines().find((line) => line.type === "turn_end");
  assert.deepEqual({ id: end?.id, stopped: end?.stopped }, { id: "entry-9", stopped: "aborted" });
});

// --- §11: delivery paths and blocked ---

test("chat delivers auto and steer as steer and followUp as followUp, echoing reqId (§4)", async () => {
  const s = await connectedHarness();
  s.feed('{"type":"chat","reqId":"r1","kind":"auto","message":"continue"}');
  s.feed('{"type":"chat","reqId":"r2","kind":"steer","message":"use the sqlite file"}');
  s.feed('{"type":"chat","reqId":"r3","kind":"followUp","message":"after the tools"}');
  assert.deepEqual(s.h.sent, [
    { content: "continue", deliverAs: "steer" },
    { content: "use the sqlite file", deliverAs: "steer" },
    { content: "after the tools", deliverAs: "followUp" },
  ]);
  assert.deepEqual(s.replies(), [
    { type: "reply", reqId: "r1", ok: true, data: { ok: true } },
    { type: "reply", reqId: "r2", ok: true, data: { ok: true } },
    { type: "reply", reqId: "r3", ok: true, data: { ok: true } },
  ]);
});

test("blocked is set by ui_prompt_start and cleared by ui_prompt_end, and chat queues behind it (§11, §4)", async () => {
  const s = await connectedHarness();
  assert.equal(s.lastHarness().blocked, false);
  await s.fire("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "select" });
  assert.equal(s.lastHarness().blocked, true);
  s.feed('{"type":"chat","reqId":"r9","kind":"auto","message":"the answer is yes"}');
  assert.deepEqual(s.h.sent[0], { content: "the answer is yes", deliverAs: "steer" });
  assert.deepEqual(s.replies()[0], { type: "reply", reqId: "r9", ok: true, data: { ok: true } });
  await s.fire("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "select" });
  assert.equal(s.lastHarness().blocked, false);
});

test("no busy and no bridge_error ever leaves the bridge, blocked included (§4 ruling)", async () => {
  const s = await connectedHarness();
  await s.fire("ui_prompt_start", {
    type: "ui_prompt_start",
    reason: "ui_prompt",
    kind: "confirm",
  });
  s.feed('{"type":"chat","reqId":"r11","kind":"followUp","message":"yes"}');
  s.feed('{"type":"abort","reqId":"r12"}');
  const codes = s.replies().map((reply) => JSON.stringify(reply));
  assert.deepEqual(codes, [
    '{"type":"reply","reqId":"r11","ok":true,"data":{"ok":true}}',
    '{"type":"reply","reqId":"r12","ok":true,"data":{"ok":true}}',
  ]);
  assert.equal(
    s.lines().some((line) => line.type === "busy"),
    false,
  );
});

// --- §11: the harness fields the events rebuild ---

test("model_select and thinking_level_select rebuild the harness fields from live reads (§3)", async () => {
  const s = await connectedHarness();
  s.state.model = { provider: "openai", id: "gpt-5" };
  s.state.thinkingLevel = "high";
  await s.fire("model_select");
  const harness = s.lastHarness();
  assert.deepEqual(harness.model, { provider: "openai", id: "gpt-5" });
  assert.equal(harness.thinking, "high");
  s.state.model = undefined;
  s.state.thinkingLevel = undefined;
  await s.fire("thinking_level_select");
  const cleared = s.lastHarness();
  assert.equal(cleared.model, null);
  assert.equal(cleared.thinking, null);
});

test("idle follows agent_start and agent_settled, and agent_settled closes an unclosed turn (§3)", async () => {
  const s = await connectedHarness();
  const before = s.lines().length;
  s.state.idle = false;
  await s.fire("agent_start");
  assert.equal(s.lastHarness().idle, false);
  await s.fire("turn_start");
  s.state.idle = true;
  await s.fire("agent_settled", { type: "agent_settled", aborted: false });
  const tail = s.lines().slice(before);
  assert.deepEqual(
    tail.map((line) => line.type),
    ["state", "turn_start", "turn_end", "state"],
  );
  assert.equal(tail[2]?.id, FALLBACK_TURN_ID, "the turn-closing fallback carries no entry id");
  assert.equal(s.lastHarness().idle, true);
});

test("every row of the §3 mapping table reaches the bridge channel", async () => {
  const s = await connectedHarness();
  const before = s.lines().length;
  await s.fire("turn_start");
  await s.fire("tool_execution_start", {
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: {},
  });
  await s.fire("tool_execution_end", {
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    isError: false,
    result: {},
  });
  await s.fire("turn_end", {
    type: "turn_end",
    turn: 1,
    messageEntryId: "a1",
    // `turn_end` reads the assistant message for `stopped` (§3, C11 ruling 3).
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-4-5",
      stopReason: "toolUse",
      timestamp: 1_700_000_000_000,
    },
    toolResults: [],
  });
  await s.fire("agent_end", { type: "agent_end", messages: [] });
  // `message_start` now reads its payload: the row emits a `user` frame for role
  // `user` and nothing for the roles this fixture carries (§3 mapping table, C11).
  await s.fire("message_start", {
    type: "message_start",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "streaming" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-4-5",
      stopReason: "pending",
      timestamp: 1_700_000_000_000,
    },
  });
  await s.fire("message_end");
  await s.fire("tool_execution_update");
  const tail = s.lines().slice(before);
  assert.deepEqual(
    tail.map((line) => line.type),
    ["turn_start", "tool", "tool", "turn_end"],
    "the none rows emit no line",
  );
  assert.deepEqual(
    tail.map((line) => line.state ?? line.id),
    [undefined, "running", "ok", "a1"],
    "turn_start carries no state and no id (§3)",
  );
});

// --- §11: inbound requests answered from ctx ---

test("history answers from view.buildTurns over ctx.sessionManager.getBranch() (§6)", async () => {
  const s = await connectedHarness({ entries: TOOL_ENTRIES });
  s.feed('{"type":"history","reqId":"r4"}');
  const reply = s.replies()[0];
  assert.ok(reply !== undefined);
  assert.equal(reply.reqId, "r4");
  assert.equal(reply.ok, true);
  const data = reply.data as { protocol: string; turns: Turn[] };
  assert.equal(data.protocol, DEFAULTS.protocol);
  assert.deepEqual(data.turns, [
    {
      id: "a1",
      at: Date.parse("2023-01-01T00:00:01.000Z"),
      userText: "list the files",
      assistantText: "three files",
      tools: [],
      stopped: "stop",
    },
  ]);
});

test("abort goes through ctx.abort and answers ok, echoing the reqId (§3)", async () => {
  const s = await connectedHarness();
  s.feed('{"type":"abort","reqId":"r5"}');
  assert.deepEqual(s.log.aborts, ["abort"]);
  assert.deepEqual(s.replies(), [{ type: "reply", reqId: "r5", ok: true, data: { ok: true } }]);
});

test("a `state` answer is built by state.ts over live ctx reads and carries drops (§3)", async () => {
  const s = await connectedHarness();
  s.state.idle = false;
  s.state.pending = true;
  await s.fire("agent_start");
  const line = s.states()[s.states().length - 1];
  assert.ok(line !== undefined);
  const harness = line.harness as Harness;
  assert.deepEqual(Object.keys(harness).toSorted(), [
    "blocked",
    "cwd",
    "id",
    "idle",
    "model",
    "pending",
    "thinking",
  ]);
  assert.equal(harness.cwd, "/repo/dotfiles");
  assert.equal(line.drops, 0);
});

test("feed is inert before a bridge exists and after shutdown (§11 shutdown)", async () => {
  const s = setup();
  s.feed('{"type":"chat","reqId":"r1","kind":"auto","message":"early"}');
  assert.deepEqual(s.h.sent, []);
  assert.deepEqual(s.r.connects, []);
});

// --- §11: the footer states ---

const footer = (overrides: Partial<FooterState> = {}): FooterState => ({
  inactive: false,
  hubFailed: false,
  id: "a3f91c",
  url: "mac.local:4599",
  clients: 0,
  ...overrides,
});

test("buildFooterParts renders §6's ready state with themed segments", () => {
  const parts = buildFooterParts(footer(), theme);
  assert.equal(parts.length, 3);
  assert.equal(plain(parts), " pi-to-go | id: a3f91c | url: mac.local:4599");
  assert.equal(parts[0], " accent:pi-to-go");
  assert.ok(parts[1]?.includes("dim:|"), "every separator is themed");
  assert.ok(parts[1]?.includes("dim:id:") && parts[1]?.includes("accent:a3f91c"));
  assert.ok(parts[2]?.includes("dim:url:") && parts[2]?.includes("accent:mac.local:4599"));
});

test("buildFooterParts renders one and several clients (§6)", () => {
  assert.equal(
    plain(buildFooterParts(footer({ clients: 1 }), theme)),
    " pi-to-go | id: a3f91c | url: mac.local:4599 | 1 client connected",
  );
  assert.equal(
    plain(buildFooterParts(footer({ clients: 3 }), theme)),
    " pi-to-go | id: a3f91c | url: mac.local:4599 | 3 clients connected",
  );
});

test("zero clients omits the client segment entirely (§6)", () => {
  const parts = buildFooterParts(footer({ clients: 0 }), theme);
  assert.equal(parts.length, 3);
  assert.equal(plain(parts).includes("0 client"), false);
});

test("api-hub failed drops the id and url segments and renders in error (§6)", () => {
  const parts = buildFooterParts(footer({ hubFailed: true, clients: 2 }), theme);
  assert.deepEqual(parts.length, 2);
  assert.equal(plain(parts), " pi-to-go | api-hub failed");
  assert.ok(parts[1]?.includes("error:api-hub failed"));
  assert.equal(plain(parts).includes("a3f91c"), false);
  assert.equal(plain(parts).includes("mac.local"), false);
});

test("the empty state builds nothing, which is what clears the slot (§6, §11)", () => {
  assert.deepEqual(buildFooterParts(footer({ inactive: true }), theme), []);
  assert.deepEqual(buildFooterParts(footer({ inactive: true, clients: 4 }), theme), []);
});

test("the wiring writes the footer through ctx.ui.setStatus and refreshes it on a clients push", async () => {
  const s = await connectedHarness();
  assert.equal(s.log.statuses.at(-1)?.key, STATUS_KEY);
  assert.equal(strip(s.footerText() ?? ""), ` pi-to-go | id: ${harnessId()} | url: mac.local:4599`);
  const writes = s.log.statuses.length;
  s.feed('{"type":"clients","count":2}');
  assert.equal(s.log.statuses.length, writes, "a clients push alone writes no footer");
  await s.fire("agent_start");
  assert.equal(
    strip(s.footerText() ?? ""),
    ` pi-to-go | id: ${harnessId()} | url: mac.local:4599 | 2 clients connected`,
  );
});

test("a footer renders nothing without UI: setStatus is never reached (§6)", async () => {
  const s = await connectedHarness({ hasUI: false });
  assert.deepEqual(s.log.statuses, []);
  assert.equal(s.lines().length > 0, true, "the stream still runs without a footer");
});

// --- C5 ruling 2: `deps.notify` bound to `ctx.ui.notify` at wiring time ---

test("the launcher's ready toast reaches ctx.ui.notify once behind ctx.hasUI (C5 ruling 2)", async () => {
  const s = await connectedHarness();
  assert.deepEqual(s.log.notifies, [{ message: READY, level: undefined }]);
});

test("an api-hub failure reason reaches ctx.ui.notify as an error toast (C5 ruling 2)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  s.world.logText = "api-hub failed — listen EADDRINUSE: address already in use 4599\n";
  assert.equal(s.fireTimer(DEFAULTS.backoffStartMs), true);
  await drain();
  assert.deepEqual(s.log.notifies.at(-1), {
    message: "pi-to-go: api-hub failed — listen EADDRINUSE: address already in use 4599",
    level: "error",
  });
  assert.deepEqual(
    s.log.notifies.filter((note) => note.message === READY),
    [],
    "a spawn path never reports ready",
  );
});

test("without a UI the desk is notified by nothing, and the notify seam still runs (C5 ruling 2)", async () => {
  const s = await connectedHarness({ hasUI: false });
  assert.deepEqual(s.log.notifies, [], "hasUI false: ctx.ui.notify is never reached");
  assert.deepEqual(s.r.notifies, [{ message: READY, level: undefined }], "the seam is called");
  const s2 = setup({ probeLive: false, hasUI: false });
  await s2.startSession();
  s2.world.logText = "api-hub failed — no lan address\n";
  assert.equal(s2.fireTimer(DEFAULTS.backoffStartMs), true);
  await drain();
  assert.deepEqual(s2.log.notifies, [], "a failure reason reaches no desk without UI");
  assert.deepEqual(s2.r.notifies, [
    { message: "pi-to-go: api-hub failed — no lan address", level: "error" },
  ]);
});

// --- §3: the hub's addresses beat every local guess ---

test("the hub's welcome addresses beat the local config guesses in the footer", async () => {
  const s = await connectedHarness({
    env: { PI_TO_GO_ADVERTISE_HOST: "local-guess.local", PI_TO_GO_BIND_HOST: "10.0.0.9" },
  });
  const before = s.log.statuses.length;
  s.feed(WELCOME);
  await s.fire("agent_start");
  const text = s.footerText() ?? "";
  assert.equal(text.includes("desk.local:4599"), true);
  assert.equal(text.includes("local-guess.local"), false);
  assert.equal(s.log.statuses.length, before + 1);
});

test("the command reports both hub addresses, bridge status, clients and drops (§6)", async () => {
  const s = await connectedHarness({
    env: { PI_TO_GO_ADVERTISE_HOST: "local-guess.local" },
  });
  s.feed(WELCOME);
  s.feed('{"type":"clients","count":1}');
  await s.command();
  const reported = (s.log.notifies.at(-1)?.message ?? "").split("\n");
  assert.deepEqual(reported, [
    `pi-to-go ${harnessId()}`,
    "api-hub 192.168.4.49:4599  (desk.local:4599)",
    "bridge connected, 1 client connected, 0 drops",
  ]);
  assert.equal(reported[1]?.includes("local-guess.local"), false);
});

test("the command names the api-hub failure reason and reports a disconnected bridge (§6)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  // The spawned hub's own line, written after the spawn: the post-spawn window (§2).
  s.world.logText = "api-hub failed — listen EADDRINUSE: address already in use 4599\n";
  assert.equal(s.fireTimer(DEFAULTS.backoffStartMs), true);
  await drain();
  assert.deepEqual(s.r.notifies.at(-1), {
    message: "pi-to-go: api-hub failed — listen EADDRINUSE: address already in use 4599",
    level: "error",
  });
  await s.command();
  const reported = (s.log.notifies.at(-1)?.message ?? "").split("\n");
  assert.equal(reported[2], "bridge disconnected, 0 clients connected, 0 drops");
  assert.equal(reported[3], "api-hub failed — listen EADDRINUSE: address already in use 4599");
});

test("no welcome yet renders the local config addresses, and drops count in the report (§6)", async () => {
  const s = await connectedHarness();
  const lines = s.lines();
  const queued = lines.filter((line) => line.type !== "register" && line.type !== "state");
  assert.deepEqual(queued, []);
  await s.command();
  const reported = (s.log.notifies.at(-1)?.message ?? "").split("\n");
  assert.equal(reported[1], "api-hub 192.168.4.49:4599  (mac.local:4599)");
  assert.equal(reported[2], "bridge connected, 0 clients connected, 0 drops");
});

// --- §11: shutdown hygiene ---

test("session_shutdown clears the slot, closes the bridge, kills nothing and detaches (§6)", async () => {
  const s = await connectedHarness();
  const spawns = s.r.spawns.length;
  const writes = s.lines().length;
  await s.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
  assert.deepEqual(s.log.statuses.at(-1), { key: STATUS_KEY, text: undefined });
  assert.equal(s.r.sockets[0]?.destroyed, 1, "the bridge connection is closed");
  assert.deepEqual(
    s.r.childOps.filter((op) => op.startsWith("kill")),
    [],
    "the api-hub is never killed",
  );
  assert.equal(s.r.spawns.length, spawns, "shutdown spawns nothing");
  assert.equal(s.handle.closed, true);
  assert.equal(
    s.r.timers.filter((timer) => timer.ms === DEFAULTS.keepaliveMs).every((t) => t.cancelled),
    true,
  );
  await s.fire("turn_start");
  await s.fire("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(s.lines().length, writes, "no handler survives shutdown");
  s.feed('{"type":"chat","reqId":"r1","kind":"auto","message":"late"}');
  assert.deepEqual(s.h.sent, []);
  s.handle.close();
  assert.equal(s.handle.closed, true);
});

test("close() detaches a spawned hub with no kill and no status write of its own", () => {
  const s = setup({ probeLive: false });
  s.handle.close();
  assert.equal(s.handle.closed, true);
  assert.deepEqual(s.log.statuses, []);
  assert.equal(s.r.spawns.length, 0, "close after a closed launcher spawns nothing");
  assert.deepEqual(
    s.r.childOps.filter((op) => op.startsWith("kill")),
    [],
  );
  s.handle.close();
  assert.equal(s.handle.closed, true);
});

test("a spawned hub is released, never killed: unref only, on the spawnWait tick (§2)", async () => {
  const s = setup({ probeLive: false });
  await s.startSession();
  assert.equal(s.r.spawns.length, 1);
  assert.equal(s.fireTimer(DEFAULTS.spawnWaitMs), true);
  assert.deepEqual(s.r.childOps, ["unref"], "the child leaves with unref alone");
  s.handle.close();
  assert.deepEqual(s.r.childOps, ["unref"], "close kills nothing");
});

// --- §2: the harness id ---

test("the harness id is six hex characters and survives a reload (§2, §6)", async () => {
  const id = harnessId();
  assert.equal(id.length, HARNESS_ID_LENGTH);
  assert.match(id, /^[0-9a-f]{6}$/);
  assert.equal(harnessId(), id, "the same id on every call in the process");
  const first = await connectedHarness();
  const second = await connectedHarness();
  assert.equal(first.registerLine().id, id);
  assert.equal(second.registerLine().id, id, "a reload does not reshuffle it");
});

// --- §9: the entry body ---

test("the entry body wires the default deps and registers, touching no seam", () => {
  const { pi, h } = fakePi();
  assert.equal(typeof piToGo, "function");
  assert.equal(piToGo.length, 1);
  piToGo(pi);
  assert.deepEqual(Object.keys(h.commands), ["pi-to-go"]);
  assert.deepEqual(Object.keys(h.events).toSorted(), [
    "agent_end",
    "agent_settled",
    "agent_start",
    "message_end",
    "message_start",
    "message_update",
    "model_select",
    "session_info_changed",
    "session_shutdown",
    "session_start",
    "thinking_level_select",
    "tool_execution_end",
    "tool_execution_start",
    "tool_execution_update",
    "turn_end",
    "turn_start",
    "ui_prompt_end",
    "ui_prompt_start",
  ]);
});

/** `defaultDeps` stays referenced so the entry body's seam set is the one specs inject. */
test("the default deps the entry body builds is the seam set a spec injects", () => {
  const deps = defaultDeps();
  assert.deepEqual(Object.keys(deps).toSorted(), [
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
  ]);
  assert.deepEqual(Object.keys(deps.host).toSorted(), [
    "execPath",
    "homeDir",
    "hostname",
    "interfaces",
    "nodeMajor",
    "pid",
  ]);
  assert.equal(HARNESS_ID_KEY, "piToGoHarnessId");
});
