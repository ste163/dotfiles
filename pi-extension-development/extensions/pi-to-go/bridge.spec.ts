/**
 * Bridge: the JSONL unix-socket client — register carrying the first harness,
 * hub-supplied addresses, the outbound queue cap with drop-oldest and its counter
 * in every `state` line, the `kind` -> `deliverAs` mapping, abort, history,
 * reconnect on the retry tick, and shutdown that never kills the api-hub
 * (§3 The bridge channel, §4 Delivery semantics, §6, §11).
 *
 * The socket, clock, timer, spawn and log seams all come from `deps.ts`, pi and
 * ctx arrive as injected handles, and session entries arrive as an injected
 * array, so every behaviour is asserted with no socket, no process, no disk and
 * no wall-clock wait (§11).
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveConfig, type PiToGoConfig } from "./config.ts";
import type { BridgeSocket, HubChild, PiToGoDeps } from "./deps.ts";
import {
  DELIVER_AS,
  REGISTER_REQ_ID,
  chatHandleFromApi,
  createBridge,
  deliverAsFor,
  type Bridge,
  type BridgeAddresses,
  type BridgeOptions,
  type DeliverAs,
  type PiChatHandle,
} from "./bridge.ts";
import type { ExtensionAPI, SessionEntry } from "./pi.ts";
import { PROTOCOL, type Harness } from "./wire.ts";

const usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Config resolved from injected inputs, with scratch overrides (§10). */
const config = (overrides: Partial<PiToGoConfig> = {}): PiToGoConfig => ({
  ...resolveConfig({
    env: { PI_TO_GO_PORT: "4700", PI_TO_GO_ADVERTISE_HOST: "desk.local" },
    homeDir: "/Users/sam",
    hostname: "mac",
    interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
  }),
  ...overrides,
});

/** The config's own advertised-name guess, which the hub's `welcome` must beat. */
const LOCAL_GUESS_HOST = "desk.local";

const firstHarness: Harness = {
  id: "a3f91c",
  cwd: "/repo/app",
  model: { provider: "anthropic", id: "claude-opus-4-5" },
  thinking: "high",
  idle: true,
  pending: false,
  blocked: false,
};

/** A `type: "message"` assistant entry, the kind history reads (§6 step 1). */
const assistantEntry = (id: string): SessionEntry => ({
  type: "message",
  id,
  parentId: null,
  timestamp: "2023-01-01T00:00:00.000Z",
  message: {
    role: "assistant",
    content: [{ type: "text", text: `reply ${id}` }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-5",
    usage,
    stopReason: "stop",
    timestamp: 1_672_531_200_000,
  },
});

/** One bridge->hub line, parsed back off the socket (§3 JSONL). */
interface WrittenLine {
  type?: string;
  id?: string;
  pid?: number;
  cwd?: string;
  protocol?: string;
  harness?: Harness;
  reqId?: string;
  ok?: boolean;
  error?: string;
  data?: unknown;
  drops?: number;
  at?: number;
  text?: string;
  toolCallId?: string;
  name?: string;
  state?: string;
  origin?: string;
  stopped?: string | null;
}

/** A socket seam whose listeners a spec fires by hand. */
interface FakeSocket {
  socket: BridgeSocket;
  writes: string[];
  /** Times `attach` bound the seam's `drain` listener (§5). */
  drainBindings: number;
  fireConnect(): void;
  fireData(chunk: Buffer): void;
  fireClose(): void;
  fireError(): void;
  /** The socket's buffer emptied: `write` accepts `accepts` lines again (§5). */
  fireDrain(): void;
  /** Open a stalled window: every `write` answers `false` until the next `fireDrain` (§5). */
  stall(): void;
}

/**
 * A socket seam that answers `write` with the socket's own verdict: the first
 * `accepts` writes answer `true` and every write after them answers `false`, the
 * way `net.Socket#write` does past the high-water mark (§5). `fireDrain()` empties
 * the buffer, so the next `accepts` writes answer `true` again.
 */
const fakeSocket = (accepts = Number.POSITIVE_INFINITY): FakeSocket => {
  const writes: string[] = [];
  const data: ((chunk: Buffer) => void)[] = [];
  const connect: (() => void)[] = [];
  const close: (() => void)[] = [];
  const error: ((err: Error) => void)[] = [];
  const drain: (() => void)[] = [];
  let accepted = 0;
  /** The spec's own stalled window: refused writes count for nothing, as Node's do. */
  let stalled = false;
  const socket: BridgeSocket = {
    write: (chunk) => {
      writes.push(chunk);
      if (stalled) return false;
      accepted += 1;
      return accepted <= accepts;
    },
    onDrain: (listener) => {
      drain.push(listener);
    },
    onData: (listener) => {
      data.push(listener);
    },
    onConnect: (listener) => {
      connect.push(listener);
    },
    onClose: (listener) => {
      close.push(listener);
    },
    onError: (listener) => {
      error.push(listener);
    },
    setTimeout: () => {},
    unref: () => {},
    destroy: () => {
      writes.push("destroy");
    },
  };
  return {
    socket,
    writes,
    get drainBindings(): number {
      return drain.length;
    },
    fireConnect: () => {
      for (const listener of connect) listener();
    },
    fireData: (chunk) => {
      for (const listener of data) listener(chunk);
    },
    fireClose: () => {
      for (const listener of close) listener();
    },
    fireError: () => {
      for (const listener of error) listener(new Error("connection reset"));
    },
    fireDrain: () => {
      accepted = 0;
      stalled = false;
      for (const listener of drain) listener();
    },
    stall: () => {
      stalled = true;
    },
  };
};

/** Recorded bridge deps: every seam observed, nothing real touched. */
interface Harness5 {
  deps: PiToGoDeps;
  connects: string[];
  childOps: string[];
  notifies: string[];
  timers: { ms: number; fire: () => void; cancelled: boolean }[];
  sockets: FakeSocket[];
  sent: { content: string; deliverAs: DeliverAs }[];
  aborts: string[];
  /** Every injection the bridge noted at a chat handoff: text plus the forwarded reqId (C11). */
  injections: { text: string; reqId: string | undefined }[];
}

const emptyHarness5 = (): Harness5 => ({
  deps: {} as PiToGoDeps,
  connects: [],
  childOps: [],
  notifies: [],
  timers: [],
  sockets: [],
  sent: [],
  aborts: [],
  injections: [],
});

const recordDeps = (h5: Harness5, accepts = Number.POSITIVE_INFINITY): void => {
  const child: HubChild = {
    unref: () => {
      h5.childOps.push("unref");
    },
    kill: (signal) => {
      h5.childOps.push(`kill:${signal ?? "none"}`);
      return true;
    },
    onExit: () => {},
    onError: () => {},
  };
  h5.deps = {
    spawn: () => child,
    probeSocket: async () => ({ ok: true }),
    connectSocket: (socketPath) => {
      h5.connects.push(socketPath);
      const fake = fakeSocket(accepts);
      h5.sockets.push(fake);
      return fake.socket;
    },
    now: () => 1_700_000_000_000,
    setTimer: (ms, callback) => {
      const record = { ms, fire: callback, cancelled: false };
      h5.timers.push(record);
      return {
        cancel() {
          record.cancelled = true;
        },
      };
    },
    notify: (message) => {
      h5.notifies.push(message);
    },
    lookup: async () => ({ address: "127.0.0.1", family: 4 }),
    mkdir: async () => {},
    readFile: async () => "",
    env: () => ({}),
    host: {
      homeDir: "/Users/sam",
      hostname: "mac",
      interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
      execPath: "/usr/local/bin/node",
      nodeMajor: 24,
      pid: 4242,
    },
  };
};

/** A bridge over recording seams, connected on demand (§11). */
const setup = (
  overrides: Partial<PiToGoConfig> = {},
  entries: () => readonly SessionEntry[] = () => [],
  chat?: PiChatHandle,
  accepts = Number.POSITIVE_INFINITY,
): { bridge: Bridge; h5: Harness5 } => {
  const h5 = emptyHarness5();
  recordDeps(h5, accepts);
  const chatHandle: PiChatHandle = chat ?? {
    sendUserMessage: (content, options) => {
      h5.sent.push({ content, deliverAs: options.deliverAs });
    },
  };
  const options: BridgeOptions = {
    config: config(overrides),
    id: "a3f91c",
    pid: 4242,
    harness: firstHarness,
    chat: chatHandle,
    abort: {
      abort: () => {
        h5.aborts.push("abort");
      },
    },
    entries,
    readHarness: () => ({ ...firstHarness, idle: false, pending: true, blocked: true }),
    // The wiring's injection bookkeeping, recorded by the spec so the handoff path is
    // observable: this is where a `user` frame's origin and reqId come from (C11).
    noteInjection: (text, reqId) => {
      h5.injections.push({ text, reqId });
    },
  };
  return { bridge: createBridge(h5.deps, options), h5 };
};

/** Lines written on one connection, parsed back into bridge messages. */
const written = (h5: Harness5, connection = 0): WrittenLine[] => {
  const socket = h5.sockets[connection];
  if (socket === undefined) return [];
  const parsed: WrittenLine[] = [];
  for (const chunk of socket.writes) {
    if (chunk === "destroy") continue;
    parsed.push(JSON.parse(chunk) as WrittenLine);
  }
  return parsed;
};

/**
 * Raw chunks on one connection. `writeLine` writes only on a live socket —
 * `connected` is set by the socket's `connect` listener — so every spec that
 * asserts an outbound line fires `fireConnect()` first, and a spec that asserts
 * queuing deliberately does not (§3, bridge.ts writeLine).
 */
const rawWrites = (h5: Harness5, connection = 0): string[] => h5.sockets[connection]?.writes ?? [];

const feedLine = (bridge: Bridge, line: Record<string, unknown>): void => {
  bridge.feed(`${JSON.stringify(line)}\n`);
};

const replies = (h5: Harness5, connection = 0): WrittenLine[] =>
  written(h5, connection).filter((line) => line.type === "reply");

test("connect opens the configured socket and register carries the first harness (§3, §6)", () => {
  const { bridge, h5 } = setup();
  assert.deepEqual(h5.connects, [], "construction touches no socket");
  bridge.connect();
  assert.deepEqual(h5.connects, ["/Users/sam/.pi-to-go/api-hub.sock"]);
  assert.equal(bridge.registered, false, "nothing is registered before the connect lands");
  h5.sockets[0]?.fireConnect();
  assert.equal(bridge.registered, true);
  assert.deepEqual(written(h5)[0], {
    type: "register",
    id: "a3f91c",
    pid: 4242,
    cwd: "/repo/app",
    protocol: PROTOCOL,
    harness: firstHarness,
    reqId: REGISTER_REQ_ID,
  });
});

test("welcome addresses beat every local config guess (§3)", () => {
  const { bridge } = setup();
  bridge.connect();
  const before: BridgeAddresses | null = bridge.addresses;
  assert.equal(before, null, "no address is rendered before welcome arrives");
  feedLine(bridge, {
    type: "welcome",
    protocol: PROTOCOL,
    bindAddress: "10.0.0.7:4700",
    advertisedName: "hub.local",
  });
  const addresses: BridgeAddresses | null = bridge.addresses;
  assert.deepEqual(addresses, {
    bindAddress: "10.0.0.7:4700",
    advertisedName: "hub.local",
    url: "http://hub.local:4700",
  });
  assert.notEqual(addresses?.url, `http://${LOCAL_GUESS_HOST}:4700`);
});

test("clients lines carry the per-harness count the hub pushed (§6)", () => {
  const { bridge } = setup();
  bridge.connect();
  assert.equal(bridge.clients, 0);
  feedLine(bridge, { type: "clients", count: 3 });
  assert.equal(bridge.clients, 3);
  feedLine(bridge, { type: "clients", count: 0 });
  assert.equal(bridge.clients, 0);
});

test("chat kind maps to deliverAs: auto steer, steer steer, followUp followUp (§4)", () => {
  assert.equal(deliverAsFor("auto"), "steer");
  assert.equal(deliverAsFor("steer"), "steer");
  assert.equal(deliverAsFor("followUp"), "followUp");
  assert.deepEqual(DELIVER_AS, { auto: "steer", steer: "steer", followUp: "followUp" });

  const { bridge, h5 } = setup();
  bridge.connect();
  feedLine(bridge, { type: "chat", reqId: "r1", kind: "auto", message: "continue" });
  feedLine(bridge, { type: "chat", reqId: "r2", kind: "steer", message: "use sqlite" });
  feedLine(bridge, { type: "chat", reqId: "r3", kind: "followUp", message: "stop that" });
  assert.deepEqual(h5.sent, [
    { content: "continue", deliverAs: "steer" },
    { content: "use sqlite", deliverAs: "steer" },
    { content: "stop that", deliverAs: "followUp" },
  ]);
});

test("every accepted chat answers ok true: a handoff, never a delivery report (§4)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r7", kind: "auto", message: "hello" });
  assert.deepEqual(replies(h5), [{ type: "reply", reqId: "r7", ok: true, data: { ok: true } }]);
});

test("chat behind a blocked dialog is delivered as steer and answers the same handoff (§4)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  // The chat path never inspects `blocked`: §4 queues it as steer and the reply
  // is the same handoff, so a blocked harness is not a refusal path.
  feedLine(bridge, {
    type: "chat",
    reqId: "r8",
    kind: "auto",
    message: "queued behind the dialog",
  });
  assert.deepEqual(h5.sent, [{ content: "queued behind the dialog", deliverAs: "steer" }]);
  assert.deepEqual(replies(h5), [{ type: "reply", reqId: "r8", ok: true, data: { ok: true } }]);
});

test("a bridge that cannot serve answers reqId ok false with a plain string (§3, C2.1)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r9", kind: "auto", message: 42 });
  const reply = written(h5).find((line) => line.reqId === "r9");
  assert.deepEqual(reply, {
    type: "reply",
    reqId: "r9",
    ok: false,
    error: "chat message must be a string",
  });
  assert.equal(typeof reply?.error, "string", "the error is a plain string, never an object");
  assert.equal(h5.sent.length, 0, "nothing was handed to pi");
});

test("a refused handoff is reported as an explicit refusal with the pi text (§3)", () => {
  const failing: PiChatHandle = {
    sendUserMessage: () => {
      throw new Error("no model selected");
    },
  };
  const { bridge, h5 } = setup({}, () => [], failing);
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r10", kind: "steer", message: "x" });
  assert.deepEqual(
    written(h5).find((line) => line.reqId === "r10"),
    {
      type: "reply",
      reqId: "r10",
      ok: false,
      error: "sendUserMessage refused the handoff: Error: no model selected",
    },
  );
  assert.equal(replies(h5).length, 1, "the refusal is the answer, not an extra frame");
});

test("abort calls ctx.abort and answers ok true, echoing the reqId (§3, §6)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "abort", reqId: "r11" });
  assert.deepEqual(h5.aborts, ["abort"]);
  assert.deepEqual(replies(h5), [{ type: "reply", reqId: "r11", ok: true, data: { ok: true } }]);
});

test("every reply echoes the reqId the hub forwarded, on the answering connection (§3, C2.2)", () => {
  const { bridge, h5 } = setup({}, () => [assistantEntry("a1")]);
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r20", kind: "auto", message: "hi" });
  feedLine(bridge, { type: "abort", reqId: "r21" });
  feedLine(bridge, { type: "history", reqId: "r22" });
  assert.deepEqual(
    replies(h5).map((line) => line.reqId),
    ["r20", "r21", "r22"],
  );
  assert.equal(h5.sockets.length, 1, "all three answers go out on the connection they arrived on");
});

test("history answers with a turns array built from the injected entries (§3, §6)", () => {
  const { bridge, h5 } = setup({}, () => [assistantEntry("a1"), assistantEntry("a2")]);
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "history", reqId: "r12" });
  const reply = written(h5).find((line) => line.reqId === "r12");
  assert.equal(reply?.ok, true);
  const data = reply?.data as { protocol: string; turns: { id: string; assistantText: string }[] };
  assert.equal(data.protocol, PROTOCOL);
  assert.deepEqual(
    data.turns.map((turn) => turn.id),
    ["a1", "a2"],
  );
  assert.deepEqual(
    data.turns.map((turn) => turn.assistantText),
    ["reply a1", "reply a2"],
  );
});

test("history caps at historyTurns, newest last (§6 step 5)", () => {
  const { bridge, h5 } = setup({ historyTurns: 1 }, () => [
    assistantEntry("a1"),
    assistantEntry("a2"),
    assistantEntry("a3"),
  ]);
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "history", reqId: "r13" });
  const data = written(h5).find((line) => line.reqId === "r13")?.data as {
    turns: { id: string }[];
  };
  assert.deepEqual(
    data.turns.map((turn) => turn.id),
    ["a3"],
  );
});

test("a failed history read is an explicit refusal with a plain string, never a missing turns array (§3)", () => {
  const { bridge, h5 } = setup({}, () => {
    throw new Error("session file is gone");
  });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "history", reqId: "r14" });
  assert.deepEqual(
    written(h5).find((line) => line.reqId === "r14"),
    {
      type: "reply",
      reqId: "r14",
      ok: false,
      error: "history read failed: Error: session file is gone",
    },
  );
});

test("the outbound queue caps at sseQueueFrames and drops the oldest frames (§3, §5)", () => {
  const { bridge, h5 } = setup({ sseQueueFrames: 3 });
  bridge.connect();
  for (let index = 2; index < 7; index += 1) {
    bridge.sendFrame({ type: "turn_start", at: index });
  }
  assert.equal(bridge.queued, 3, "the queue is capped");
  assert.equal(bridge.drops, 2, "the two oldest frames were dropped");
  assert.deepEqual(rawWrites(h5), [], "nothing was written without a live socket");
  h5.sockets[0]?.fireConnect();
  const chunks = rawWrites(h5);
  assert.equal(chunks[0]?.includes(REGISTER_REQ_ID), true, "register goes first");
  const queued = chunks.slice(1);
  assert.equal(queued.length, 3, "the three newest queued frames survive");
  assert.deepEqual(
    queued.map((chunk) => (JSON.parse(chunk) as WrittenLine).at),
    [4, 5, 6],
    "drop-oldest kept the newest",
  );
  assert.equal(bridge.queued, 0, "the queue drained on connect");
});

test("the drop counter rides every state line (§3)", () => {
  const { bridge, h5 } = setup({ sseQueueFrames: 2 });
  bridge.connect();
  bridge.sendFrame({ type: "delta", at: 1, text: "one" });
  bridge.sendFrame({ type: "delta", at: 2, text: "two" });
  bridge.sendFrame({ type: "delta", at: 3, text: "three" });
  assert.equal(bridge.drops, 1);
  h5.sockets[0]?.fireConnect();
  bridge.sendState();
  assert.deepEqual(
    written(h5).find((line) => line.type === "state"),
    {
      type: "state",
      harness: {
        id: "a3f91c",
        cwd: "/repo/app",
        model: { provider: "anthropic", id: "claude-opus-4-5" },
        thinking: "high",
        idle: false,
        pending: true,
        blocked: true,
      },
      drops: 1,
    },
  );
});

/**
 * Backpressure on the connected path: `write` answers `false` past the socket's
 * high-water mark and the `drain` listener says when writing may resume (§5).
 */
const stalledBridge = (
  accepts: number,
  overrides: Partial<PiToGoConfig> = {},
): { bridge: Bridge; h5: Harness5 } => setup(overrides, () => [], undefined, accepts);

/** The `at` values of the frames a bridge handed to its socket, register excluded. */
const writtenAts = (h5: Harness5, connection = 0): number[] =>
  written(h5, connection)
    .filter((line) => line.type === "delta")
    .map((line) => line.at ?? -1);

test("a stalled socket is written to until it answers false, and nothing after that (§5)", () => {
  const { bridge, h5 } = stalledBridge(3, { sseQueueFrames: 10 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  for (let index = 1; index < 6; index += 1) {
    bridge.sendFrame({ type: "delta", at: index, text: String(index) });
  }
  assert.deepEqual(
    writtenAts(h5),
    [1, 2, 3],
    "register plus three deltas: the socket's false ends the writes",
  );
  assert.equal(bridge.queued, 2, "the lines past the stall point stay in the queue");
  assert.equal(bridge.drops, 0, "a queue under the cap drops nothing");
  assert.equal(h5.sockets[0]?.drainBindings, 1, "attach binds the drain listener");
});

test("overflow while the socket is stalled drops oldest and counts them (§3, §5)", () => {
  const { bridge, h5 } = stalledBridge(2, { sseQueueFrames: 3 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  for (let index = 1; index < 8; index += 1) {
    bridge.sendFrame({ type: "delta", at: index, text: String(index) });
  }
  assert.equal(rawWrites(h5).length, 3, "register plus two deltas: stalled at the third");
  assert.equal(bridge.queued, 3, "the queue is held at the cap");
  assert.equal(bridge.drops, 2, "the two oldest queued frames were dropped");
  h5.sockets[0]?.fireDrain();
  assert.deepEqual(
    writtenAts(h5),
    [1, 2, 5, 6, 7],
    "resuming writes the newest three; drop-oldest kept them",
  );
  assert.equal(bridge.queued, 0, "the queue drains once the socket accepts again");
});

test("the drain listener resumes the queue in order to empty, and writes resume (§5)", () => {
  const { bridge, h5 } = stalledBridge(2, { sseQueueFrames: 10 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  for (let index = 1; index < 6; index += 1) {
    bridge.sendFrame({ type: "delta", at: index, text: String(index) });
  }
  assert.deepEqual(writtenAts(h5), [1, 2], "the stall lands after delta 2");
  assert.equal(bridge.queued, 3, "three lines wait for the drain");
  h5.sockets[0]?.fireDrain();
  assert.deepEqual(
    writtenAts(h5),
    [1, 2, 3, 4, 5],
    "the resume hands the queue over in order: two accepted, the last one on the `false` that stalls again",
  );
  assert.equal(bridge.queued, 0, "the queue is empty once the socket accepts again");
  bridge.sendFrame({ type: "delta", at: 6, text: "6" });
  assert.equal(bridge.queued, 1, "a frame arriving while stalled stays queued");
  h5.sockets[0]?.fireDrain();
  assert.deepEqual(writtenAts(h5).at(-1), 6, "writing resumes on the next drain");
  assert.equal(bridge.queued, 0);
});

test("a register the socket refuses goes back to the front of the queue, ahead of every later line (§3, §5)", () => {
  const { bridge, h5 } = setup({ sseQueueFrames: 10 });
  bridge.connect();
  // The socket is already past its high-water mark when `connect` lands, so the
  // register write is the refused one (§5).
  h5.sockets[0]?.stall();
  h5.sockets[0]?.fireConnect();
  assert.equal(
    bridge.registered,
    false,
    "the refused write delivered no register: registered reflects delivery, not intent (§3)",
  );
  assert.equal(rawWrites(h5).length, 1, "the refused register is the socket's one write");
  assert.equal(bridge.queued, 1, "the refused register re-queues at the front of the queue (§3)");
  bridge.sendFrame({ type: "delta", at: 1, text: "one" });
  bridge.sendFrame({ type: "delta", at: 2, text: "two" });
  assert.equal(bridge.queued, 3, "register stays ahead of the two frames that followed it");
  h5.sockets[0]?.fireDrain();
  assert.deepEqual(
    written(h5).map((line) => line.type),
    ["register", "register", "delta", "delta"],
    "the hub is handed register again before any other line on the connection",
  );
  assert.equal(bridge.queued, 0, "the backlog goes out behind it once the socket accepts");
  assert.equal(bridge.registered, true, "the accepted resume delivered the register (§3)");
});

test("a reconnect behind a stalled backlog re-registers ahead of it on the new socket (§3, §6)", () => {
  const { bridge, h5 } = setup({ sseQueueFrames: 10, retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  h5.sockets[0]?.stall();
  bridge.sendFrame({ type: "delta", at: 1, text: "one" });
  bridge.sendFrame({ type: "delta", at: 2, text: "two" });
  assert.equal(bridge.queued, 1, "the frame past the stall point waits for the drain");
  h5.sockets[0]?.fireClose();
  h5.timers[0]?.fire();
  assert.equal(h5.connects.length, 2, "the retry tick re-dials after an api-hub restart");
  h5.sockets[1]?.stall();
  h5.sockets[1]?.fireConnect();
  assert.equal(
    bridge.registered,
    false,
    "the refused re-register is not delivered on the new connection yet (§3)",
  );
  assert.equal(
    rawWrites(h5, 1).length,
    1,
    "the refused re-register is the new socket's only write",
  );
  assert.equal(
    bridge.queued,
    2,
    "the re-register heads the queue with the old backlog behind it (§3)",
  );
  h5.sockets[1]?.fireDrain();
  assert.deepEqual(
    written(h5, 1).map((line) => line.type),
    ["register", "register", "delta"],
    "on the new connection the hub sees register before the backlog it inherited",
  );
  assert.equal(bridge.queued, 0);
  assert.equal(bridge.registered, true, "the accepted resume delivers the re-register (§3)");
});

test("a state frame carries the live harness read and the drop count (§3, §6)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  bridge.sendFrame({
    type: "state",
    at: 1,
    payload: { ...firstHarness, blocked: true, model: null, thinking: null },
  });
  const state = written(h5).find((line) => line.type === "state");
  assert.deepEqual(state?.harness, {
    id: "a3f91c",
    cwd: "/repo/app",
    model: null,
    thinking: null,
    idle: true,
    pending: false,
    blocked: true,
  });
  assert.equal(state?.drops, 0);
});

test("stream frames become bridge lines, and keepalive never goes out (§3)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  bridge.sendFrame({ type: "turn_start", at: 10 });
  bridge.sendFrame({ type: "delta", at: 11, text: "cumulative" });
  bridge.sendFrame({ type: "tool", at: 12, toolCallId: "c1", name: "read", state: "running" });
  bridge.sendFrame({ type: "turn_end", at: 13, id: "a1", stopped: "aborted" });
  bridge.sendFrame({ type: "keepalive", at: 14 });
  assert.deepEqual(
    written(h5).map((line) => line.type),
    ["register", "turn_start", "delta", "tool", "turn_end"],
  );
  assert.equal(written(h5)[4]?.stopped, "aborted", "turn_end carries stopped on the wire (C11)");
});

test("a user frame becomes a user line with its text, origin and reqId (§3, C11)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  bridge.sendFrame({ type: "user", at: 20, text: "page send", origin: "bridge", reqId: "r4" });
  bridge.sendFrame({ type: "user", at: 21, text: "desk type", origin: "local" });
  assert.deepEqual(
    written(h5).filter((line) => line.type === "user"),
    [
      { type: "user", at: 20, text: "page send", origin: "bridge", reqId: "r4" },
      { type: "user", at: 21, text: "desk type", origin: "local" },
    ],
  );
});

test("an accepted chat notes the injection with the reqId the hub forwarded (C11 ruling 1)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r8", kind: "steer", message: "use the sqlite file" });
  feedLine(bridge, { type: "chat", reqId: "r9", kind: "auto", message: "and then the tests" });
  assert.deepEqual(h5.injections, [
    { text: "use the sqlite file", reqId: "r8" },
    { text: "and then the tests", reqId: "r9" },
  ]);
  assert.deepEqual(
    h5.sent.map((send) => send.content),
    ["use the sqlite file", "and then the tests"],
  );
});

test("a chat the bridge cannot hand off notes no injection (§4, C11)", () => {
  const refusing: PiChatHandle = {
    sendUserMessage: () => {
      throw new Error("no model selected");
    },
  };
  const { bridge, h5 } = setup({}, () => [], refusing);
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  feedLine(bridge, { type: "chat", reqId: "r10", kind: "auto", message: "refused text" });
  assert.deepEqual(h5.injections, [], "nothing was handed to pi, so nothing is outstanding");
  assert.equal(replies(h5)[0]?.ok, false, "the refusal is the C2.1 answer, unchanged (§3)");
});

test("a bridge socket close reconnects on the retry tick and re-registers (§2, §6)", () => {
  const { bridge, h5 } = setup({ retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  assert.equal(bridge.registered, true);
  h5.sockets[0]?.fireClose();
  assert.equal(bridge.connected, false);
  assert.equal(bridge.registered, false, "an unregistered connection publishes nothing");
  assert.deepEqual(
    h5.timers.map((timer) => timer.ms),
    [2000],
    "one retry tick",
  );
  h5.timers[0]?.fire();
  assert.equal(h5.connects.length, 2);
  h5.sockets[1]?.fireConnect();
  assert.equal(bridge.registered, true, "the bridge re-registers after an api-hub restart");
  assert.deepEqual(written(h5, 1)[0]?.type, "register");
});

test("a socket error reconnects on the same retry tick, once (§2)", () => {
  const { bridge, h5 } = setup({ retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireError();
  h5.sockets[0]?.fireClose();
  assert.equal(h5.timers.length, 1, "no pile of retry timers for one connection");
  h5.timers[0]?.fire();
  assert.equal(h5.connects.length, 2);
});

test("a reconnect destroys the socket it replaces before dialing a new one (§2, §6)", () => {
  const { bridge, h5 } = setup({ retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  assert.deepEqual(
    rawWrites(h5).filter((chunk) => chunk === "destroy"),
    [],
    "a current socket is not destroyed while it is live",
  );
  h5.sockets[0]?.fireClose();
  h5.timers[0]?.fire();
  assert.equal(h5.connects.length, 2, "the retry tick dials a new socket");
  assert.deepEqual(
    rawWrites(h5).filter((chunk) => chunk === "destroy"),
    ["destroy"],
    "the socket it replaces is destroyed on the new dial (§2)",
  );
  h5.sockets[1]?.fireConnect();
  assert.equal(bridge.registered, true, "the new connection re-registers");
});

test("a stale socket's close and error never mark a live connection disconnected, arm a retry, or dial a third socket (§2, §6)", () => {
  const { bridge, h5 } = setup({ retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  assert.equal(bridge.connected, true);
  assert.equal(bridge.registered, true);
  h5.sockets[0]?.fireClose();
  h5.timers[0]?.fire();
  assert.equal(h5.connects.length, 2, "the retry tick dials the new socket");
  h5.sockets[1]?.fireConnect();
  assert.equal(bridge.connected, true, "the new socket is the live connection");
  assert.equal(bridge.registered, true, "and it is registered");
  assert.equal(h5.timers.length, 1, "no retry timer beyond the one that re-dialled");

  // The old socket's late close and late error arrive while the new socket is
  // live: they belong to a connection that is already gone, so they are inert.
  h5.sockets[0]?.fireClose();
  assert.equal(
    bridge.connected,
    true,
    "a stale close does not mark the live connection disconnected",
  );
  assert.equal(bridge.registered, true, "a stale close does not un-register the live connection");
  h5.sockets[0]?.fireError();
  assert.equal(
    bridge.connected,
    true,
    "a stale error does not mark the live connection disconnected",
  );
  assert.equal(h5.timers.length, 1, "a stale socket arms no retry");
  assert.equal(h5.connects.length, 2, "and dials no third socket");
  assert.deepEqual(
    rawWrites(h5, 1).filter((chunk) => chunk === "destroy"),
    [],
    "the live socket is untouched",
  );
});

test("session_shutdown closes the connection, cancels the retry, and kills nothing (§2, §6)", () => {
  const { bridge, h5 } = setup({ retryMs: 2000 });
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  bridge.close();
  assert.deepEqual(
    rawWrites(h5).filter((chunk) => chunk === "destroy"),
    ["destroy"],
  );
  h5.sockets[0]?.fireClose();
  assert.deepEqual(h5.timers, [], "no retry is armed after shutdown");
  assert.deepEqual(h5.childOps, [], "the bridge never touches a child process");
  assert.equal(bridge.registered, false);
});

test("a malformed line is ignored and never answered (§8 rule 3)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  bridge.feed("not json\n");
  bridge.feed("\n");
  bridge.feed('{"noType":1}\n');
  assert.deepEqual(rawWrites(h5), [], "no reply, no crash");
});

test("received lines are cut from partial chunks at the newline boundary (§3)", () => {
  const { bridge, h5 } = setup();
  bridge.connect();
  h5.sockets[0]?.fireConnect();
  h5.sockets[0]?.fireData(Buffer.from('{"type":"clients","count":2}\n{"type":"clients","co'));
  assert.equal(bridge.clients, 2);
  h5.sockets[0]?.fireData(Buffer.from('unt":5}\n'));
  assert.equal(bridge.clients, 5);
});

test("the chat seam is bound to pi's own API type (§8 rules 1 and 2)", () => {
  const conformance: (api: ExtensionAPI) => PiChatHandle = chatHandleFromApi;
  assert.equal(typeof conformance, "function");
});
