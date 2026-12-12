/** Shapes of the pi-to-go wire: frames, message unions, bodies, error codes. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROTOCOL,
  frameTag,
  type AbortRequest,
  type BridgeReply,
  type BridgeToHub,
  type BridgeToHubType,
  type ChatMessage,
  type ChatRequestBody,
  type ChatType,
  type ClientsMessage,
  type CommandResult,
  type DeltaFrame,
  type ErrorCode,
  type Frame,
  type FrameType,
  type Harness,
  type HarnessesResponse,
  type HealthResponse,
  type HistoryRequest,
  type HistoryResponse,
  type HubToBridge,
  type KeepaliveFrame,
  type RegisterMessage,
  type ReplyFailed,
  type ReplyOk,
  type StateFrame,
  type StateMessage,
  type Stopped,
  type ToolFrame,
  type ToolRow,
  type ToolState,
  type Turn,
  type TurnEndFrame,
  type TurnStartFrame,
  type UserFrame,
  type UserMessage,
  type UserOrigin,
  type WelcomeMessage,
  isUserOrigin,
  userFrameOf,
} from "./wire.ts";

const harness: Harness = {
  id: "a1b2c3",
  cwd: "/repo/demo",
  model: { provider: "steambox", id: "swift-1.5-iq3_xxs" },
  thinking: "medium",
  idle: true,
  pending: false,
  blocked: false,
};

const tagOf = (frame: Frame): string => {
  switch (frame.type) {
    case "state": {
      const state: StateFrame = frame;
      return `state:${state.payload.id}`;
    }
    case "turn_start": {
      const start: TurnStartFrame = frame;
      return `turn_start:${String(start.at)}`;
    }
    case "delta": {
      const delta: DeltaFrame = frame;
      return `delta:${delta.text.length}`;
    }
    case "turn_end": {
      const end: TurnEndFrame = frame;
      return `turn_end:${end.id}`;
    }
    case "tool": {
      const tool: ToolFrame = frame;
      return `tool:${tool.toolCallId}`;
    }
    case "keepalive": {
      const keepalive: KeepaliveFrame = frame;
      return `keepalive:${String(keepalive.at)}`;
    }
    case "user": {
      const user: UserFrame = frame;
      return `user:${user.origin}:${user.text}`;
    }
    default: {
      const exhaustive: never = frame;
      return exhaustive;
    }
  }
};

const turn: Turn = {
  id: "0198c1e2-0000-7000-8000-000000000000",
  at: 1_700_000_000_000,
  userText: "hi",
  assistantText: "hello\nthere…",
  tools: [{ toolCallId: "tc-1", name: "read", state: "ok" }],
  stopped: null,
};

/**
 * A bridge `user` line with fields the hub cannot accept, built the way a parsed
 * JSONL line arrives: arbitrary JSON handed over as the line type the hub reads.
 * SAFETY: the cast is the spec-side seam for "the wire can carry anything"; the
 * validator's whole job is what to do with it (§8 rule 3, C11).
 */
const malformedUserLine = (over: Record<string, unknown>): UserFrame | null =>
  userFrameOf({ type: "user", at: 40, text: "t", origin: "bridge", ...over } as UserMessage);

test("protocol tag is the string §10 specifies", () => {
  // C11: the frame set changed — the `user` frame and `turn_end.stopped` — so the
  // tag every endpoint reports moves with it (§2, §10).
  assert.equal(PROTOCOL, "2");
});

test("the user frame's origin union is exactly bridge and local (C11 ruling 2)", () => {
  const origins: UserOrigin[] = ["bridge", "local"];
  assert.deepEqual(origins, ["bridge", "local"]);
  assert.equal(new Set(origins).size, 2);
  assert.equal(isUserOrigin("bridge"), true);
  assert.equal(isUserOrigin("local"), true);
  assert.equal(isUserOrigin("kind"), false, "ruling 2: a `user` frame carries no `kind`");
  assert.equal(isUserOrigin(undefined), false);
  assert.equal(isUserOrigin(7), false);
});

test("harness carries the §3 fields with nullable model and thinking", () => {
  assert.deepEqual(Object.keys(harness).toSorted(), [
    "blocked",
    "cwd",
    "id",
    "idle",
    "model",
    "pending",
    "thinking",
  ]);
  const bare: Harness = {
    id: "ffffff",
    cwd: "/tmp",
    model: null,
    thinking: null,
    idle: false,
    pending: true,
    blocked: true,
  };
  assert.equal(bare.model, null);
  assert.equal(bare.thinking, null);
});

test("turn rows carry tools and the four-way stopped outcome", () => {
  const stopped: Stopped[] = ["stop", "aborted", "error", null];
  assert.deepEqual(stopped, ["stop", "aborted", "error", null]);
  const tool: ToolRow = { toolCallId: "tc-2", name: "bash", state: "running" };
  const states: ToolState[] = ["running", "ok", "error"];
  assert.deepEqual(states, ["running", "ok", "error"]);
  assert.equal(new Set(states).size, 3);
  const toolTurn: Turn = { ...turn, tools: [tool], stopped: "aborted" };
  assert.equal(toolTurn.tools[0]?.state, "running");
  assert.equal(toolTurn.stopped, "aborted");
});

test("every frame carries at and a tag from the closed frame union", () => {
  const frames: Frame[] = [
    { type: "state", at: 10, payload: harness },
    { type: "turn_start", at: 11 },
    { type: "delta", at: 12, text: "cumulative text" },
    { type: "turn_end", at: 13, id: turn.id, stopped: "stop" },
    { type: "tool", at: 14, toolCallId: "tc-1", name: "read", state: "ok" },
    { type: "keepalive", at: 15 },
    { type: "user", at: 16, text: "Say hello", origin: "local" },
  ];
  const tags: FrameType[] = frames.map(frameTag);
  assert.deepEqual(tags, ["state", "turn_start", "delta", "turn_end", "tool", "keepalive", "user"]);
  assert.equal(new Set(tags).size, 7);
  for (const frame of frames) {
    assert.equal(typeof frame.at, "number");
  }
});

test("frame union is exhaustive over its seven tags", () => {
  assert.equal(tagOf({ type: "state", at: 1, payload: harness }), "state:a1b2c3");
  assert.equal(tagOf({ type: "tool", at: 1, toolCallId: "t", name: "n", state: "ok" }), "tool:t");
  assert.equal(tagOf({ type: "user", at: 1, text: "hi", origin: "bridge" }), "user:bridge:hi");
});

test("the user frame carries text, origin and an optional reqId, and no kind (C11)", () => {
  const desk: UserFrame = { type: "user", at: 20, text: "typed at the desk", origin: "local" };
  assert.equal("reqId" in desk, false, "a local message answers no Send");
  const sent: UserFrame = {
    type: "user",
    at: 21,
    text: "page send",
    origin: "bridge",
    reqId: "r7",
  };
  assert.equal(sent.reqId, "r7", "ruling 1: reqId rides a page-initiated send only");
  assert.equal("kind" in sent, false, "ruling 2: the frame carries no kind");
  const keys = Object.keys(sent).toSorted();
  assert.deepEqual(keys, ["at", "origin", "reqId", "text", "type"]);
});

test("turn_end carries stopped with the four-way outcome (C11 ruling 3)", () => {
  const ended: TurnEndFrame = { type: "turn_end", at: 30, id: turn.id, stopped: "aborted" };
  assert.equal(ended.stopped, "aborted");
  const settled: TurnEndFrame = { type: "turn_end", at: 31, id: turn.id, stopped: null };
  assert.equal(settled.stopped, null, "null is a value: a normal tool-use ending prints nothing");
  const stopped: Stopped[] = ["stop", "aborted", "error", null];
  assert.deepEqual(stopped, ["stop", "aborted", "error", null]);
});

test("userFrameOf validates the fields a hub forwards (§8 rule 3, C11)", () => {
  const bridgeLine: UserMessage = {
    type: "user",
    at: 40,
    text: "from the page",
    origin: "bridge",
    reqId: "r3",
  };
  assert.deepEqual(userFrameOf(bridgeLine), bridgeLine);
  const localLine: UserMessage = { type: "user", at: 41, text: "at the desk", origin: "local" };
  assert.deepEqual(userFrameOf(localLine), localLine);
  assert.equal("reqId" in (userFrameOf(localLine) ?? {}), false);
  // A frame the hub must not put on a client stream.
  assert.equal(malformedUserLine({ origin: "kind" }), null);
  assert.equal(malformedUserLine({ origin: undefined }), null);
  assert.equal(malformedUserLine({ at: "40" }), null);
  assert.equal(malformedUserLine({ at: Number.NaN }), null);
  assert.equal(malformedUserLine({ text: undefined }), null);
  assert.equal(malformedUserLine({ text: 7 }), null);
  assert.equal(malformedUserLine({ reqId: 7 }), null);
  assert.equal(malformedUserLine({ type: "delta" }), null);
  assert.equal(
    userFrameOf({ ...localLine, reqId: "r3" } as UserMessage),
    null,
    "local answers no Send",
  );
});

test("state frame payload is the harness object, delta carries cumulative text", () => {
  const state: StateFrame = { type: "state", at: 1, payload: harness };
  assert.equal(state.payload, harness);
  const delta: DeltaFrame = { type: "delta", at: 2, text: "whole text so far" };
  assert.equal(delta.text, "whole text so far");
});

test("bridge->hub lines all carry a type and the union tags match §3", () => {
  const replyOk: ReplyOk = {
    type: "reply",
    reqId: "r1",
    ok: true,
    data: { protocol: "1", turns: [] },
  };
  const replyFailed: ReplyFailed = { type: "reply", reqId: "r1", ok: false, error: "no session" };
  const userLine: UserMessage = { type: "user", at: 9, text: "hi", origin: "local" };
  const reply: BridgeReply = replyOk.ok ? replyOk : replyFailed;
  assert.equal(reply.reqId, "r1");
  const register: RegisterMessage = {
    type: "register",
    id: harness.id,
    pid: 4242,
    cwd: harness.cwd,
    protocol: PROTOCOL,
    harness,
    reqId: "r0",
  };
  const state: StateMessage = { type: "state", harness, drops: 3 };
  assert.equal(state.harness, harness);
  assert.equal(typeof state.drops, "number");
  const lines: BridgeToHub[] = [
    register,
    state,
    { type: "turn_start", at: 1 },
    { type: "delta", at: 2, text: "text" },
    { type: "tool", at: 3, toolCallId: "tc", name: "read", state: "ok" },
    { type: "turn_end", at: 4, id: turn.id, stopped: "stop" },
    userLine,
    replyOk,
    replyFailed,
  ];
  const tags: BridgeToHubType[] = lines.map((line) => line.type);
  assert.deepEqual(tags, [
    "register",
    "state",
    "turn_start",
    "delta",
    "tool",
    "turn_end",
    "user",
    "reply",
    "reply",
  ]);
  assert.equal(new Set(tags).size, 8);
});

test("register carries the protocol tag and the first harness object", () => {
  const register: RegisterMessage = {
    type: "register",
    id: harness.id,
    pid: 1,
    cwd: harness.cwd,
    protocol: PROTOCOL,
    harness,
    reqId: "r0",
  };
  assert.equal(register.protocol, PROTOCOL);
  assert.equal(register.harness, harness);
});

test("hub->bridge lines: welcome, history, chat, abort, clients", () => {
  const welcome: WelcomeMessage = {
    type: "welcome",
    protocol: PROTOCOL,
    bindAddress: "192.168.4.32",
    advertisedName: "sams-macbook-pro.local",
  };
  const history: HistoryRequest = { type: "history", reqId: "h1" };
  const chat: ChatMessage = { type: "chat", kind: "steer", reqId: "c1", message: "steer text" };
  const abort: AbortRequest = { type: "abort", reqId: "a1" };
  const clients: ClientsMessage = { type: "clients", count: 2 };
  const lines: HubToBridge[] = [welcome, history, chat, abort, clients];
  const tags = lines.map((line) => line.type);
  assert.deepEqual(tags, ["welcome", "history", "chat", "abort", "clients"]);
  assert.deepEqual([chat.kind] satisfies ChatType[], ["steer"]);
});

test("chat lines carry the tag chat and the delivery kind in kind", () => {
  const chatTypes: ChatType[] = ["auto", "steer", "followUp"];
  const lines: ChatMessage[] = chatTypes.map((kind, index) => ({
    type: "chat",
    kind,
    reqId: `r${String(index)}`,
    message: "text",
  }));
  assert.deepEqual(
    lines.map((line) => line.type),
    ["chat", "chat", "chat"],
  );
  assert.deepEqual(
    lines.map((line) => line.kind),
    chatTypes,
  );
  assert.deepEqual(
    lines.map((line) => line.reqId),
    ["r0", "r1", "r2"],
  );
});

test("chat body type is optional: absence defaults to auto, presence validates", () => {
  const absent: ChatRequestBody = { message: "continue" };
  const present: ChatRequestBody = { type: "followUp", message: "after the tools" };
  assert.equal("type" in absent, false);
  assert.deepEqual(absent, { message: "continue" });
  assert.equal(present.type, "followUp");
  const accepted: ChatType[] = ["auto", "steer", "followUp"];
  const bodies: ChatRequestBody[] = accepted.map((type) => ({ type, message: "text" }));
  assert.deepEqual(
    bodies.map((body) => body.type),
    accepted,
  );
});

test("request and reply bodies use the §3 shapes", () => {
  const body: ChatRequestBody = { type: "auto", message: "hello" };
  const ok: CommandResult = { ok: true };
  const failed: CommandResult = { ok: false, code: "not_found", error: "no such harness" };
  assert.deepEqual(body, { type: "auto", message: "hello" });
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(failed, { ok: false, code: "not_found", error: "no such harness" });
  const harnesses: HarnessesResponse = { protocol: PROTOCOL, harnesses: [harness] };
  const history: HistoryResponse = { protocol: PROTOCOL, turns: [turn] };
  const health: HealthResponse = {
    protocol: PROTOCOL,
    uptime: 12,
    bindAddress: "192.168.4.32",
    advertisedName: "sams-macbook-pro.local",
    bridges: 2,
    clients: 1,
    drops: 0,
  };
  assert.deepEqual(harnesses.harnesses, [harness]);
  assert.deepEqual(history.turns, [turn]);
  assert.equal(health.bridges, 2);
});

test("error codes are exactly the five §3 codes", () => {
  const codes: ErrorCode[] = ["not_found", "invalid_command", "busy", "bridge_error", "timeout"];
  assert.deepEqual(codes, ["not_found", "invalid_command", "busy", "bridge_error", "timeout"]);
  assert.equal(new Set(codes).size, 5);
});

test("a user line and a turn_end line survive a JSONL round trip (C11)", () => {
  const user: BridgeToHub = {
    type: "user",
    at: 5,
    text: "cumulative",
    origin: "bridge",
    reqId: "r2",
  };
  assert.deepEqual(JSON.parse(JSON.stringify(user)), user);
  const end: BridgeToHub = { type: "turn_end", at: 6, id: turn.id, stopped: "aborted" };
  assert.deepEqual(JSON.parse(JSON.stringify(end)), end);
  const fallback: BridgeToHub = { type: "turn_end", at: 7, id: "", stopped: null };
  assert.equal(JSON.parse(JSON.stringify(fallback)).stopped, null, "null survives the wire");
});

test("frames and messages survive a JSONL round trip", () => {
  const frame: Frame = { type: "delta", at: 5, text: "cumulative" };
  const line: BridgeToHub = { type: "delta", at: 5, text: "cumulative" };
  assert.deepEqual(JSON.parse(JSON.stringify(frame)), frame);
  assert.deepEqual(JSON.parse(JSON.stringify(line)), line);
  assert.equal(JSON.stringify(frame).split("\n").length, 1);
});
