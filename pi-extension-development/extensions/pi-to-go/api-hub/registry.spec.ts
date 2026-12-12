/**
 * The bridge table: publish-after-registration, protocol refusal, prune on
 * socket close, the per-harness `clients` push, frame fan-out, and the answering
 * bridge id a `reply` line is forwarded with (pi-to-go.md §3 The bridge channel,
 * §5).
 *
 * Every bridge is a fake `HubSocket` — nothing binds, connects or writes to a
 * file, and every hub-side effect lands in a log array a test reads back (§11,
 * repo AGENTS.md).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL, type BridgeReply, type BridgeToHub, type Frame, type Harness } from "../wire.ts";
import type { HubSocket } from "./deps.ts";
import { createRegistry, type FrameSink } from "./registry.ts";

/** A `HubSocket` a test drives by hand: emit lines, close it, watch what it got. */
interface TestSocket extends HubSocket {
  written: string[];
  destroyed: number;
  emit: (chunk: string) => void;
  close: () => void;
  fail: (message: string) => void;
}

function testSocket(): TestSocket {
  const data: ((chunk: string) => void)[] = [];
  const closes: (() => void)[] = [];
  const errors: ((error: Error) => void)[] = [];
  const socket: TestSocket = {
    written: [],
    destroyed: 0,
    write: (chunk) => {
      socket.written.push(chunk);
    },
    onData: (listener) => {
      data.push(listener);
    },
    onClose: (listener) => {
      closes.push(listener);
    },
    onError: (listener) => {
      errors.push(listener);
    },
    end: () => {
      socket.written.push("«end»");
    },
    destroy: () => {
      socket.destroyed += 1;
    },
    emit: (chunk) => {
      for (const listener of data) listener(chunk);
    },
    close: () => {
      for (const listener of closes) listener();
    },
    fail: (message) => {
      for (const listener of errors) listener(new Error(message));
    },
  };
  return socket;
}

/** Everything the registry says to the hub around it. */
interface Spy {
  logs: string[];
  gone: string[];
  connections: number;
  /** Each forwarded `reply` line with the bridge id the registry reported with it. */
  replies: { reply: BridgeReply; bridgeId: string }[];
}

function spy(): Spy {
  return { logs: [], gone: [], connections: 0, replies: [] };
}

const harness: Harness = {
  id: "a1b2c3",
  cwd: "/repo/demo",
  model: { provider: "steambox", id: "swift-1.5-iq3_xxs" },
  thinking: "medium",
  idle: true,
  pending: false,
  blocked: false,
};

const otherHarness: Harness = { ...harness, id: "d4e5f6", cwd: "/repo/other", idle: false };

const registerLine = (over?: { id?: string; protocol?: string }): string =>
  JSON.stringify({
    type: "register",
    id: over?.id ?? harness.id,
    pid: 4242,
    cwd: harness.cwd,
    protocol: over?.protocol ?? PROTOCOL,
    harness,
    reqId: "r0",
  });

/** Registry wired to a spy, on the hub's protocol tag. */
function registry(withSpy: Spy, nowValues = [1_700_000_000_000]) {
  let tick = 0;
  return createRegistry({
    protocol: PROTOCOL,
    bindAddress: "192.168.4.32",
    advertisedName: "sams-macbook-pro.local",
    now: () => nowValues[tick++ % nowValues.length] ?? 0,
    log: (line) => {
      withSpy.logs.push(line);
    },
    onBridgeGone: (id) => {
      withSpy.gone.push(id);
    },
    onConnection: () => {
      withSpy.connections += 1;
    },
    onReply: (reply, bridgeId) => {
      withSpy.replies.push({ reply, bridgeId });
    },
  });
}

/** The `clients` counts a socket was told about, in order. */
function clientCounts(socket: TestSocket): number[] {
  return socket.written
    .map((line) => JSON.parse(line) as { type?: string; count?: number })
    .filter((message) => message.type === "clients")
    .map((message) => message.count ?? -1);
}

const framesInto =
  (frames: Frame[]): FrameSink =>
  (frame: Frame): void => {
    frames.push(frame);
  };

/** Two sinks that subscribe nothing to themselves: plain client streams. */
const sinkA: FrameSink = () => {};
const sinkB: FrameSink = () => {};

/** A bridge `reply` line answering one `reqId`. */
function bridgeReplyLine(reqId: string): string {
  return `${JSON.stringify({ type: "reply", reqId, ok: true, data: null })}\n`;
}

test("a bridge is published only after its register line has been processed", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  assert.deepEqual(registryUnderTest.harnesses(), []);
  assert.equal(registryUnderTest.bridges(), 0);
  // Frames from a socket that has not registered publish nothing (§3).
  socket.emit(`${JSON.stringify({ type: "delta", at: 1, text: "early" })}\n`);
  assert.deepEqual(registryUnderTest.harnesses(), []);
  assert.equal(watch.logs[0], "ignored delta from an unregistered bridge socket");
  socket.emit(`${registerLine()}\n`);
  assert.equal(registryUnderTest.bridges(), 1);
  assert.deepEqual(registryUnderTest.harnesses(), [harness]);
});

test("registration answers welcome with the bound addresses, then the client count", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const messages = socket.written.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(messages, [
    {
      type: "welcome",
      protocol: PROTOCOL,
      bindAddress: "192.168.4.32",
      advertisedName: "sams-macbook-pro.local",
    },
    { type: "clients", count: 0 },
  ]);
});

test("a protocol mismatch is refused, logged, and the socket is destroyed", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine({ protocol: "99" })}\n`);
  assert.deepEqual(registryUnderTest.harnesses(), []);
  assert.equal(registryUnderTest.bridges(), 0);
  assert.equal(socket.destroyed, 1);
  assert.deepEqual(socket.written, []);
  assert.equal(watch.logs.length, 1);
  assert.match(watch.logs[0] ?? "", /protocol mismatch.*registration refused/);
  assert.match(watch.logs[0] ?? "", /reported 99/);
});

test('the pre-C11 protocol tag "1" is refused on the "2" hub and never published (C11 ruling 4)', () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  assert.equal(PROTOCOL, "2", "the hub's own tag moved with the frame set (§2, §10)");
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine({ protocol: "1", id: "oldh01" })}\n`);
  assert.deepEqual(registryUnderTest.harnesses(), []);
  assert.equal(registryUnderTest.bridges(), 0);
  assert.equal(registryUnderTest.harness("oldh01"), null, "the harness never appears in discovery");
  assert.equal(socket.destroyed, 1, "the socket is closed, not kept");
  assert.deepEqual(socket.written, [], "no welcome is written to a refused bridge");
  assert.match(watch.logs[0] ?? "", /reported 1, hub protocol is 2 — registration refused/);
  // The same hub publishes a "2" bridge on the very next socket.
  const current = testSocket();
  registryUnderTest.attach(current);
  current.emit(`${registerLine({ id: "newh02" })}\n`);
  assert.equal(registryUnderTest.bridges(), 1);
  assert.deepEqual(registryUnderTest.harness("newh02"), harness, "published at register (§3)");
  assert.deepEqual(
    registryUnderTest.harnesses().map((row) => row.cwd),
    [harness.cwd],
    "the refused bridge contributes no row",
  );
});

test("a socket close prunes its row and reports the id that left the table", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  assert.equal(registryUnderTest.bridges(), 1);
  socket.close();
  assert.deepEqual(registryUnderTest.harnesses(), []);
  assert.equal(registryUnderTest.bridges(), 0);
  assert.deepEqual(watch.gone, [harness.id]);
  // Closing a socket the table does not know prunes nothing.
  const stranger = testSocket();
  assert.deepEqual(registryUnderTest.prune(stranger), []);
  assert.deepEqual(registryUnderTest.prune(socket), []);
});

test("clients push on registration and on every subscribe and unsubscribe", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  assert.deepEqual(clientCounts(socket), [0]);
  const first: FrameSink = sinkA;
  const second: FrameSink = sinkB;
  assert.equal(registryUnderTest.subscribe(harness.id, first), true);
  assert.deepEqual(clientCounts(socket), [0, 1]);
  assert.equal(registryUnderTest.subscribe(harness.id, second), true);
  assert.deepEqual(clientCounts(socket), [0, 1, 2]);
  assert.equal(registryUnderTest.clients(), 2);
  registryUnderTest.unsubscribe(harness.id, first);
  assert.deepEqual(clientCounts(socket), [0, 1, 2, 1]);
  registryUnderTest.unsubscribe(harness.id, second);
  assert.deepEqual(clientCounts(socket), [0, 1, 2, 1, 0]);
  assert.equal(registryUnderTest.clients(), 0);
  // Unsubscribing a sink that is not subscribed pushes nothing new.
  registryUnderTest.unsubscribe(harness.id, first);
  registryUnderTest.unsubscribe("zzzzzz", second);
  assert.equal(clientCounts(socket).length, 5);
});

test("subscribing to a harness that is not published is refused", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  assert.equal(
    registryUnderTest.subscribe("zzzzzz", () => {}),
    false,
  );
  assert.equal(watch.connections, 0);
});

test("a state line replaces the row's harness and carries its drop count", () => {
  const watch = spy();
  const registryUnderTest = registry(watch, [11, 12]);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(
    `${JSON.stringify({ type: "state", harness: { ...harness, idle: false }, drops: 7 })}\n`,
  );
  assert.deepEqual(registryUnderTest.harness(harness.id), { ...harness, idle: false });
  assert.equal(registryUnderTest.bridgeDrops(), 7);
  assert.deepEqual(frames, [{ type: "state", at: 11, payload: { ...harness, idle: false } }]);
});

test("bridge frames fan out to that harness's subscribers only", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socketA = testSocket();
  const socketB = testSocket();
  registryUnderTest.attach(socketA);
  registryUnderTest.attach(socketB);
  socketA.emit(`${registerLine()}\n`);
  socketB.emit(`${registerLine({ id: otherHarness.id, protocol: PROTOCOL })}\n`);
  socketB.emit(`${JSON.stringify({ type: "state", harness: otherHarness, drops: 0 })}\n`);
  const framesA: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(framesA));
  socketB.emit(`${JSON.stringify({ type: "delta", at: 5, text: "for B only" })}\n`);
  assert.deepEqual(framesA, []);
  socketA.emit(
    `${JSON.stringify({ type: "turn_start", at: 1 })}\n${JSON.stringify({ type: "delta", at: 2, text: "cumulative" })}\n${JSON.stringify({ type: "tool", at: 3, toolCallId: "tc-1", name: "read", state: "ok" })}\n${JSON.stringify({ type: "turn_end", at: 4, id: "turn-1", stopped: "stop" })}\n`,
  );
  assert.deepEqual(framesA, [
    { type: "turn_start", at: 1 },
    { type: "delta", at: 2, text: "cumulative" },
    { type: "tool", at: 3, toolCallId: "tc-1", name: "read", state: "ok" },
    { type: "turn_end", at: 4, id: "turn-1", stopped: "stop" },
  ]);
});

test("a user line fans out as a user frame carrying origin and reqId, unchanged (§3, C11)", () => {
  const watch = spy();
  const registryUnderTest = registry(watch, [21]);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(
    `${JSON.stringify({ type: "user", at: 21, text: "page send", origin: "bridge", reqId: "r5" })}\n`,
  );
  socket.emit(`${JSON.stringify({ type: "user", at: 21, text: "desk type", origin: "local" })}\n`);
  assert.deepEqual(frames, [
    { type: "user", at: 21, text: "page send", origin: "bridge", reqId: "r5" },
    { type: "user", at: 21, text: "desk type", origin: "local" },
  ]);
  assert.deepEqual(watch.logs, [], "a valid user line says nothing: it is forwarded");
});

test("user lines are never coalesced and never reordered: their order reaches every subscriber (C11)", () => {
  const watch = spy();
  const registryUnderTest = registry(watch, [1]);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  const other: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  registryUnderTest.subscribe(harness.id, framesInto(other));
  socket.emit(
    [
      { type: "user", at: 1, text: "first", origin: "bridge", reqId: "r1" },
      { type: "delta", at: 2, text: "assistant text" },
      { type: "user", at: 3, text: "second", origin: "bridge", reqId: "r2" },
      { type: "delta", at: 4, text: "assistant text more" },
      { type: "user", at: 5, text: "third", origin: "local" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
  const types = frames.map((frame) => frame.type);
  assert.deepEqual(types, ["user", "delta", "user", "delta", "user"]);
  assert.equal(
    frames.filter((frame) => frame.type === "user").length,
    3,
    "three user lines in, three user frames out: nothing merged",
  );
  assert.deepEqual(
    other.map((frame) => frame.type),
    types,
    "both subscribers see the same order",
  );
});

test("a malformed user line is logged and never reaches a client stream (C11 wire validation)", () => {
  const watch = spy();
  const registryUnderTest = registry(watch, [30]);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(`${JSON.stringify({ type: "user", at: 30, text: "no origin" })}\n`);
  socket.emit(`${JSON.stringify({ type: "user", at: "30", text: "bad at", origin: "local" })}\n`);
  socket.emit(`${JSON.stringify({ type: "user", at: 30, origin: "local" })}\n`);
  socket.emit(
    `${JSON.stringify({ type: "user", at: 30, text: "local with reqId", origin: "local", reqId: "r9" })}\n`,
  );
  assert.deepEqual(frames, []);
  assert.equal(watch.logs.length, 4);
  assert.match(watch.logs[0] ?? "", /malformed user frame .*a1b2c3/);
});

test("the hub's keepalive ticker is the only source: a bridge-sent keepalive is ignored", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(`${JSON.stringify({ type: "keepalive", at: 9 })}\n`);
  assert.deepEqual(frames, []);
  assert.deepEqual(watch.logs, ["ignored an unknown bridge line type keepalive"]);
});

test("a reply line goes to the router with the answering bridge id, and never to a client stream", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(`${JSON.stringify({ type: "reply", reqId: "r1", ok: true, data: { turns: [] } })}\n`);
  assert.deepEqual(watch.replies, [
    { reply: { type: "reply", reqId: "r1", ok: true, data: { turns: [] } }, bridgeId: harness.id },
  ]);
  // The identity is a hub-side argument: the line the bridge sent is forwarded
  // unchanged, so no wire field carries a bridge id (§3).
  const line = watch.replies[0]?.reply as unknown as Record<string, unknown>;
  assert.deepEqual(Object.keys(line).toSorted(), ["data", "ok", "reqId", "type"]);
  assert.deepEqual(frames, []);
});

test("the answering bridge id is the id of the socket that sent the reply line", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socketA = testSocket();
  const socketB = testSocket();
  registryUnderTest.attach(socketA);
  registryUnderTest.attach(socketB);
  socketA.emit(`${registerLine()}\n`);
  socketB.emit(`${registerLine({ id: otherHarness.id, protocol: PROTOCOL })}\n`);
  socketB.emit(bridgeReplyLine("r1"));
  socketA.emit(bridgeReplyLine("r1"));
  // The same `reqId` on two bridges: each reply is reported with its own bridge.
  assert.deepEqual(watch.replies, [
    { reply: { type: "reply", reqId: "r1", ok: true, data: null }, bridgeId: otherHarness.id },
    { reply: { type: "reply", reqId: "r1", ok: true, data: null }, bridgeId: harness.id },
  ]);
});

test("a bridge socket is line-framed: a partial line waits for its newline", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  const line = registerLine();
  const half = Math.floor(line.length / 2);
  // Half a line with no newline is held: nothing is published from it.
  socket.emit(line.slice(0, half));
  assert.equal(registryUnderTest.bridges(), 0);
  socket.emit(`${line.slice(half)}\n`);
  assert.equal(registryUnderTest.bridges(), 1);
  // A line with no trailing newline is held, not processed.
  socket.emit(`${JSON.stringify({ type: "turn_end", at: 1, id: "x" })}`);
  assert.deepEqual(watch.logs, []);
});

test("lines that are not JSON, and lines with no type, are logged and ignored", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit("not json\n\n   \n");
  socket.emit(`${JSON.stringify({ noType: 1 })}\n`);
  assert.equal(registryUnderTest.bridges(), 0);
  assert.deepEqual(watch.logs, [
    "ignored a bridge line that is not JSON",
    "ignored a bridge line with no type",
  ]);
  assert.equal(watch.connections, 1);
});

test("re-registration after an api-hub restart keeps the streams already open", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  socket.emit(`${registerLine()}\n`);
  assert.equal(registryUnderTest.bridges(), 1);
  assert.deepEqual(clientCounts(socket).slice(-2), [1, 1]);
  socket.emit(`${JSON.stringify({ type: "delta", at: 6, text: "after re-register" })}\n`);
  assert.deepEqual(frames, [{ type: "delta", at: 6, text: "after re-register" }]);
});

test("the same id on a second socket re-registers, and the old socket's late close leaves the live row published", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const stale = testSocket();
  registryUnderTest.attach(stale);
  stale.emit(`${registerLine()}\n`);
  const frames: Frame[] = [];
  registryUnderTest.subscribe(harness.id, framesInto(frames));
  assert.equal(registryUnderTest.clients(), 1);

  // The hub restarts under a bridge: the same id arrives on a second socket, and
  // the streams already open on this harness stay open (§2: a bridge re-registers,
  // clients stay), so the live socket answers for the id.
  const live = testSocket();
  registryUnderTest.attach(live);
  live.emit(`${registerLine()}\n`);
  assert.equal(registryUnderTest.bridges(), 1, "one row per harness id");
  assert.equal(registryUnderTest.socketFor(harness.id), live, "the live socket answers for the id");
  assert.equal(registryUnderTest.clients(), 1, "the re-register keeps the stream subscribed");
  live.emit(`${JSON.stringify({ type: "delta", at: 7, text: "on the live socket" })}\n`);
  assert.deepEqual(
    frames.at(-1),
    { type: "delta", at: 7, text: "on the live socket" },
    "the stream fans out on the live socket",
  );

  // The old socket's close arrives late, after the re-registration. It owns
  // nothing: the live row stays published, its streams stay open, and the harness
  // is never reported gone, so the router never closes them (§5).
  stale.close();
  assert.equal(registryUnderTest.bridges(), 1, "the live row stays published");
  assert.deepEqual(watch.gone, [], "a stale socket's close never reports the harness as gone (§5)");
  assert.equal(registryUnderTest.clients(), 1, "the live row's streams are untouched");
  assert.equal(
    watch.logs.length,
    0,
    "a socket that owns nothing says nothing about the live harness",
  );
  frames.length = 0;
  live.emit(`${JSON.stringify({ type: "delta", at: 8, text: "still live" })}\n`);
  assert.deepEqual(frames, [{ type: "delta", at: 8, text: "still live" }], "the streams stay open");

  // The socket that owns the row still prunes it on its own close.
  live.close();
  assert.equal(registryUnderTest.bridges(), 0, "the owning socket's close prunes the row");
  assert.deepEqual(watch.gone, [harness.id]);
});

test("close detaches every bridge", () => {
  const watch = spy();
  const registryUnderTest = registry(watch);
  const socket = testSocket();
  registryUnderTest.attach(socket);
  socket.emit(`${registerLine()}\n`);
  const accepted: BridgeToHub = { type: "turn_start", at: 1 };
  registryUnderTest.accept(accepted, socket);
  registryUnderTest.close();
  assert.equal(registryUnderTest.bridges(), 0);
  assert.equal(socket.destroyed, 1);
  assert.deepEqual(registryUnderTest.socketFor(harness.id), null);
});
