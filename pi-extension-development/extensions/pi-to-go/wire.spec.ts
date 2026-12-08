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
  type WelcomeMessage,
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

test("protocol tag is the string §10 specifies", () => {
  assert.equal(PROTOCOL, "1");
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
    { type: "turn_end", at: 13, id: turn.id },
    { type: "tool", at: 14, toolCallId: "tc-1", name: "read", state: "ok" },
    { type: "keepalive", at: 15 },
  ];
  const tags: FrameType[] = frames.map(frameTag);
  assert.deepEqual(tags, ["state", "turn_start", "delta", "turn_end", "tool", "keepalive"]);
  assert.equal(new Set(tags).size, 6);
  for (const frame of frames) {
    assert.equal(typeof frame.at, "number");
  }
});

test("frame union is exhaustive over its six tags", () => {
  assert.equal(tagOf({ type: "state", at: 1, payload: harness }), "state:a1b2c3");
  assert.equal(tagOf({ type: "tool", at: 1, toolCallId: "t", name: "n", state: "ok" }), "tool:t");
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
    { type: "turn_end", at: 4, id: turn.id },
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
    "reply",
    "reply",
  ]);
  assert.equal(new Set(tags).size, 7);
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

test("frames and messages survive a JSONL round trip", () => {
  const frame: Frame = { type: "delta", at: 5, text: "cumulative" };
  const line: BridgeToHub = { type: "delta", at: 5, text: "cumulative" };
  assert.deepEqual(JSON.parse(JSON.stringify(frame)), frame);
  assert.deepEqual(JSON.parse(JSON.stringify(line)), line);
  assert.equal(JSON.stringify(frame).split("\n").length, 1);
});
