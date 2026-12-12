/**
 * Events: the §3 pi event -> frame mapping row by row, delta coalescing at
 * `batchMs` and verbatim at `0`, the flush ordering before control frames, the
 * cumulative recomputation from `assistantMessageEvent.partial`, and the
 * turn-closing fallback (§3 rules 1-3, §11).
 *
 * Events are literals typed by pi's own event unions (§8 rule 4) — the in-flight
 * assistant message is typed from `assistantMessageEvent.partial` itself, so the
 * fixtures cannot drift from pi's shape. The clock, timer, frame sink and harness
 * read are injected, so the whole table is asserted with no pi runtime and no
 * wall-clock wait (§11).
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type {
  AgentSettledEvent,
  AgentStartEvent,
  MessageStartEvent,
  MessageUpdateEvent,
  SessionInfoChangedEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  TurnEndEvent,
  TurnStartEvent,
  UIPromptEndEvent,
  UIPromptStartEvent,
} from "./pi.ts";
import {
  FALLBACK_TURN_ID,
  cumulativeText,
  createTranslator,
  toolStateOf,
  type EventTranslator,
} from "./events.ts";
import type { Frame, Harness, StateFrame, UserFrame } from "./wire.ts";

/** pi's in-flight assistant message, taken from the stream event that carries it. */
type StreamMessage = Extract<
  MessageUpdateEvent["assistantMessageEvent"],
  { type: "text_delta" }
>["partial"];

const usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const text = (value: string): StreamMessage["content"][number] => ({ type: "text", text: value });

/** An assistant message whose content blocks are given verbatim (§3 delta rule). */
const streamMessage = (content: StreamMessage["content"]): StreamMessage => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-opus-4-5",
  usage,
  stopReason: "pending",
  timestamp: 1_700_000_000_000,
});

/** A `text_delta` update whose partial carries the cumulative text so far (§3). */
const update = (chunks: string[], chunk: string): MessageUpdateEvent => {
  const partial = streamMessage(chunks.map((value) => text(value)));
  return {
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: chunks.length - 1,
      delta: chunk,
      partial,
    },
  };
};

const harness = (overrides: Partial<Harness> = {}): Harness => ({
  id: "a3f91c",
  cwd: "/repo/app",
  model: { provider: "anthropic", id: "claude-opus-4-5" },
  thinking: "high",
  idle: true,
  pending: false,
  blocked: false,
  ...overrides,
});

/** One armed timer, observed by firing it by hand. */
interface TimerRecord {
  ms: number;
  fire: () => void;
  cancelled: boolean;
}

/** What a translator emitted and armed, with the live harness it reads. */
interface Recorder {
  frames: Frame[];
  timers: TimerRecord[];
  current: Harness;
}

const recorder = (): Recorder => ({ frames: [], timers: [], current: harness() });

/** A translator over a recording sink, with a clock that advances one step per read. */
const make = (rec: Recorder, batchMs: number): EventTranslator => {
  let step = 0;
  return createTranslator({
    batchMs,
    keepaliveMs: 15_000,
    now: () => {
      step += 1;
      return step;
    },
    setTimer: (ms, callback) => {
      const record: TimerRecord = { ms, fire: callback, cancelled: false };
      rec.timers.push(record);
      return {
        cancel() {
          record.cancelled = true;
        },
      };
    },
    emit: (frame) => {
      rec.frames.push(frame);
    },
    readHarness: () => rec.current,
  });
};

const types = (rec: Recorder): Frame["type"][] => rec.frames.map((frame) => frame.type);

const states = (rec: Recorder): Harness[] =>
  rec.frames
    .filter((frame): frame is StateFrame => frame.type === "state")
    .map((frame) => frame.payload);

const deltas = (rec: Recorder): string[] =>
  rec.frames
    .filter((frame): frame is Extract<Frame, { type: "delta" }> => frame.type === "delta")
    .map((frame) => frame.text);

const turnEndIds = (rec: Recorder): string[] =>
  rec.frames
    .filter((frame): frame is Extract<Frame, { type: "turn_end" }> => frame.type === "turn_end")
    .map((frame) => frame.id);

const turnEndStops = (rec: Recorder): (UserFrame["text"] | null)[] =>
  rec.frames
    .filter((frame): frame is Extract<Frame, { type: "turn_end" }> => frame.type === "turn_end")
    .map((frame) => frame.stopped);

const userFrames = (rec: Recorder): UserFrame[] =>
  rec.frames.filter((frame): frame is UserFrame => frame.type === "user") as UserFrame[];

/** Fire the last timer the translator armed, as its window expiring. */
const fireLast = (rec: Recorder): void => {
  const timer = rec.timers[rec.timers.length - 1];
  assert.notEqual(timer, undefined, "a batch window must be armed");
  timer?.fire();
};

const turnStart: TurnStartEvent = {
  type: "turn_start",
  turnIndex: 0,
  timestamp: 1_700_000_000_000,
};

const turnEnd = (
  messageEntryId: string,
  stopReason?: "stop" | "aborted" | "error" | "length",
): TurnEndEvent => ({
  type: "turn_end",
  turnIndex: 0,
  message: { ...streamMessage([text("done")]), stopReason: stopReason ?? "stop" },
  toolResults: [],
  messageEntryId,
  toolResultEntryIds: [],
  entries: [],
  continue: false,
  context: {
    contextEntries: [],
    contextMessages: [],
    llmMessages: [],
    pendingMessages: [],
    canContinue: false,
  },
  outcome: "completed",
});

/** pi's `message_start` for a user message: pi's own delivery point (§3, C11). */
const userStart = (content: string | { type: "text"; text: string }[]): MessageStartEvent => ({
  type: "message_start",
  message: { role: "user", content, timestamp: 1_700_000_000_000 },
});

/** pi's `message_start` for an assistant message: the row emits no frame (§3). */
const assistantStart = (): MessageStartEvent => ({
  type: "message_start",
  message: streamMessage([text("streaming")]),
});

/** pi's `message_start` for a tool result: the row emits no frame (§3). */
const toolResultStart = (): MessageStartEvent => ({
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

test("session_start rebuilds and re-announces the harness (§3 mapping table)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.sessionStart();
  assert.deepEqual(states(rec), [harness()]);
  rec.current = harness({ idle: false, model: null, thinking: null });
  translator.sessionStart();
  const announced = states(rec)[1];
  assert.equal(announced?.idle, false);
  assert.equal(announced?.model, null);
  assert.equal(announced?.thinking, null);
});

test("session_info_changed re-announces unchanged state: the row has no name field (§3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  const event: SessionInfoChangedEvent = { type: "session_info_changed", name: "demo session" };
  translator.sessionInfoChanged(event);
  assert.deepEqual(states(rec), [harness()], "the harness object is re-sent, name and all");
});

test("model_select and thinking_level_select rebuild the model and thinking fields (§3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.modelSelect();
  rec.current = harness({ model: { provider: "openai", id: "gpt-5" } });
  translator.modelSelect();
  rec.current = harness({ thinking: null });
  translator.thinkingLevelSelect();
  assert.deepEqual(types(rec), ["state", "state", "state"]);
  assert.deepEqual(states(rec)[1]?.model, { provider: "openai", id: "gpt-5" });
  assert.equal(states(rec)[2]?.thinking, null);
});

test("idle flips at agent_start and agent_settled, never at agent_end (§3 rule 1)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  const start: AgentStartEvent = { type: "agent_start" };
  const settled: AgentSettledEvent = { type: "agent_settled", aborted: false };
  rec.current = harness({ idle: false });
  translator.agentStart(start);
  assert.equal(states(rec)[0]?.idle, false, "agent_start reports the run running");
  translator.agentEnd();
  assert.equal(rec.frames.length, 1, "agent_end changes no field and emits no frame");
  rec.current = harness({ idle: true });
  translator.agentSettled(settled);
  assert.equal(states(rec)[1]?.idle, true, "agent_settled reports the run finished");
});

test("blocked is set by ui_prompt_start and cleared by ui_prompt_end (§3, §11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  const start: UIPromptStartEvent = {
    type: "ui_prompt_start",
    reason: "ui_prompt",
    kind: "select",
  };
  const end: UIPromptEndEvent = { type: "ui_prompt_end", reason: "ui_prompt", kind: "select" };
  assert.equal(translator.blocked, false, "not blocked before the dialog");
  rec.current = harness({ blocked: true });
  translator.uiPromptStart(start);
  assert.equal(translator.blocked, true);
  assert.equal(states(rec)[0]?.blocked, true);
  rec.current = harness({ blocked: false });
  translator.uiPromptEnd(end);
  assert.equal(translator.blocked, false);
  assert.equal(states(rec)[1]?.blocked, false);
});

test("pi turn_start becomes a turn_start frame carrying no id (§3 mapping table)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.turnStart(turnStart);
  assert.deepEqual(rec.frames, [{ type: "turn_start", at: 1 }]);
});

test("tool_execution_start and tool_execution_end become tool frames (§3 mapping table)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  const start: ToolExecutionStartEvent = {
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "read",
    args: {},
  };
  const end: ToolExecutionEndEvent = {
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "read",
    result: null,
    isError: true,
  };
  translator.toolStart(start);
  translator.toolEnd(end);
  assert.deepEqual(rec.frames, [
    { type: "tool", at: 1, toolCallId: "c1", name: "read", state: "running" },
    { type: "tool", at: 2, toolCallId: "c1", name: "read", state: "error" },
  ]);
  assert.equal(toolStateOf(false), "ok");
  assert.equal(toolStateOf(true), "error");
});

test("pi turn_end becomes a turn_end frame carrying messageEntryId and stopped (§3 rule 2, C11 ruling 3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.turnStart(turnStart);
  translator.turnEnd(turnEnd("assistant-entry-7"));
  assert.deepEqual(rec.frames, [
    { type: "turn_start", at: 1 },
    { type: "turn_end", at: 2, id: "assistant-entry-7", stopped: "stop" },
  ]);
  assert.equal(translator.turnOpen, false);
});

test("turn_end carries the aborted and error outcomes, and collapses the rest to null (§3, C11 ruling 3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.turnStart(turnStart);
  translator.turnEnd(turnEnd("a1", "aborted"));
  translator.turnStart({ type: "turn_start", turnIndex: 1, timestamp: 0 });
  translator.turnEnd(turnEnd("a2", "error"));
  translator.turnStart({ type: "turn_start", turnIndex: 2, timestamp: 0 });
  translator.turnEnd(turnEnd("a3", "length"));
  assert.deepEqual(turnEndIds(rec), ["a1", "a2", "a3"]);
  assert.deepEqual(turnEndStops(rec), ["aborted", "error", null]);
});

test("the no-frame rows emit nothing: agent_end, message_end, tool_execution_update, and message_start for roles other than user (§3, C11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.agentEnd();
  translator.messageStart(assistantStart());
  translator.messageStart(toolResultStart());
  translator.messageEnd();
  translator.toolUpdate();
  assert.deepEqual(rec.frames, []);
  assert.equal(rec.timers.length, 0, "and no batch window is armed");
});

test("message_start with role user becomes a user frame carrying pi's own text (§3, §6, C11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageStart(userStart("Say hello in three words."));
  assert.deepEqual(userFrames(rec), [
    { type: "user", at: 1, text: "Say hello in three words.", origin: "local" },
  ]);
});

test("user text blocks are joined by the shared text-block rule (§6, C11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageStart(
    userStart([
      { type: "text", text: "first line" },
      { type: "text", text: "second line" },
    ]),
  );
  assert.equal(userFrames(rec)[0]?.text, "first line\nsecond line");
});

test("a bridge injection reports origin bridge with its reqId; a desk-typed message is local (C11 rulings 1-2)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.noteInjection("use the sqlite file", "r7");
  translator.messageStart(userStart("use the sqlite file"));
  assert.deepEqual(userFrames(rec), [
    { type: "user", at: 1, text: "use the sqlite file", origin: "bridge", reqId: "r7" },
  ]);
  // The injection was consumed by the match, so the same text typed at the desk is local.
  translator.messageStart(userStart("use the sqlite file"));
  assert.deepEqual(userFrames(rec)[1], {
    type: "user",
    at: 2,
    text: "use the sqlite file",
    origin: "local",
  });
  assert.equal("reqId" in (userFrames(rec)[1] ?? {}), false, "a local message answers no Send");
});

test("an injection with no reqId reports bridge without reqId: the bridge injected it, no hub chat did (C11 ruling 1)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.noteInjection("desk-side injection");
  translator.messageStart(userStart("desk-side injection"));
  assert.deepEqual(userFrames(rec), [
    { type: "user", at: 1, text: "desk-side injection", origin: "bridge" },
  ]);
});

test("a bridge injection does not answer a different text: the match is on the consumed text (C11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.noteInjection("the injected sentence", "r1");
  translator.messageStart(userStart("something typed at the desk"));
  assert.equal(userFrames(rec)[0]?.origin, "local");
  // The injection is still outstanding: the text it names arrives and matches it.
  translator.messageStart(userStart("the injected sentence"));
  assert.deepEqual(userFrames(rec)[1], {
    type: "user",
    at: 2,
    text: "the injected sentence",
    origin: "bridge",
    reqId: "r1",
  });
});

test("on an idle send the user frame arrives before that run's turn_start and its first delta (C11 ordering)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.agentStart({ type: "agent_start" });
  translator.messageStart(userStart("Describe the sea."));
  translator.turnStart(turnStart);
  translator.messageUpdate(update(["The sea"], "The sea"));
  assert.deepEqual(types(rec), ["state", "user", "turn_start", "delta"]);
});

test("a mid-run steer's user frame lands inside the open turn: after a delta, before that turn's turn_end (C11)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  // Turn 1 is streaming when the steer is queued; pi delivers it after turn 1's
  // turn_end and the next turn_start, before the next assistant text (pi 1.8.0
  // agent-loop.js:191,118,122).
  translator.turnStart(turnStart);
  translator.messageUpdate(update(["waves"], "waves"));
  translator.turnEnd(turnEnd("entry-1"));
  translator.noteInjection("Make it about mountains.", "r4");
  translator.turnStart({ type: "turn_start", turnIndex: 1, timestamp: 0 });
  translator.messageStart(userStart("Make it about mountains."));
  translator.messageUpdate(update(["mountains"], "mountains"));
  translator.turnEnd(turnEnd("entry-2"));
  assert.deepEqual(types(rec), [
    "turn_start",
    "delta",
    "turn_end",
    "turn_start",
    "user",
    "delta",
    "turn_end",
  ]);
  const order = types(rec);
  const userAt = order.indexOf("user");
  assert.ok(order.slice(0, userAt).includes("delta"), "a delta arrived before it");
  assert.equal(order[userAt - 1], "turn_start", "it sits inside the open turn");
  assert.ok(order.slice(userAt + 1).includes("delta"), "its turn streams assistant text after it");
  assert.equal(order.slice(userAt + 1).includes("turn_end"), true, "before that turn closes");
});

test("a user frame is control-plane: never batched, and it flushes a pending delta first (§3 rule 3, C11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageUpdate(update(["pending assistant text"], "pending assistant text"));
  assert.deepEqual(rec.frames, [], "the delta batch is still inside its window");
  translator.messageStart(userStart("a steer arrives mid-run"));
  assert.deepEqual(types(rec), ["delta", "user"], "the delta first, the user frame now");
  assert.equal(rec.timers.length, 1, "the user frame armed no batch window of its own");
  assert.equal(rec.timers[0]?.cancelled, true, "the window the delta held is released");
});

test("delta coalescing sends one cumulative delta per batchMs window (§3, §11)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageUpdate(update(["a"], "a"));
  translator.messageUpdate(update(["ab"], "b"));
  translator.messageUpdate(update(["abc"], "c"));
  assert.deepEqual(rec.frames, [], "nothing leaves inside the window");
  assert.deepEqual(
    rec.timers.map((timer) => timer.ms),
    [200],
    "one batch window for the batch",
  );
  fireLast(rec);
  assert.deepEqual(rec.frames, [{ type: "delta", at: 1, text: "abc" }]);
});

test("batchMs 0 sends every update verbatim (§10, §11)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.messageUpdate(update(["a"], "a"));
  translator.messageUpdate(update(["ab"], "b"));
  assert.deepEqual(
    rec.frames.map((frame) => frame.type),
    ["delta", "delta"],
  );
  assert.deepEqual(deltas(rec), ["a", "ab"]);
  assert.equal(rec.timers.length, 0, "no batching window at 0");
});

test("delta text is recomputed from the partial, never from the chunk (§3 mapping table)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.messageUpdate(update(["first "], " "));
  translator.messageUpdate(update(["first paragraph"], "paragraph"));
  assert.deepEqual(
    deltas(rec),
    ["first ", "first paragraph"],
    "cumulative text each time, so the client replaces",
  );
  assert.equal(cumulativeText(update(["solo"], "solo").assistantMessageEvent), "solo");
});

test("thinking and tool-call deltas are dropped, and multi-block text joins with newlines (§3)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  const visible = streamMessage([text("visible")]);
  translator.messageUpdate({
    type: "message_update",
    message: visible,
    assistantMessageEvent: {
      type: "thinking_delta",
      contentIndex: 0,
      delta: "hidden reasoning",
      partial: visible,
    },
  });
  translator.messageUpdate({
    type: "message_update",
    message: visible,
    assistantMessageEvent: {
      type: "toolcall_delta",
      contentIndex: 1,
      delta: '{"path"',
      partial: visible,
    },
  });
  assert.deepEqual(
    deltas(rec),
    ["visible", "visible"],
    "the deltas contribute no text of their own",
  );
  const mixed = streamMessage([
    { type: "thinking", thinking: "hidden" },
    text("one"),
    { type: "toolCall", id: "c1", name: "read", arguments: {} },
    text("two"),
  ]);
  assert.equal(
    cumulativeText({ type: "text_delta", contentIndex: 3, delta: "two", partial: mixed }),
    "one\ntwo",
  );
});

test("a pending batch is flushed before turn_start, turn_end, tool and state frames (§3 rule 3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  const flushBefore = (run: () => void): void => {
    rec.frames.length = 0;
    translator.messageUpdate(update(["pending text"], "text"));
    assert.deepEqual(rec.frames, [], "the batch has not left on its own");
    run();
  };
  flushBefore(() => translator.turnStart(turnStart));
  assert.deepEqual(types(rec), ["delta", "turn_start"]);
  flushBefore(() => translator.turnEnd(turnEnd("a1")));
  assert.deepEqual(types(rec), ["delta", "turn_end"]);
  flushBefore(() =>
    translator.toolStart({
      type: "tool_execution_start",
      toolCallId: "c",
      toolName: "ls",
      args: {},
    }),
  );
  assert.deepEqual(types(rec), ["delta", "tool"]);
  flushBefore(() => translator.announceState());
  assert.deepEqual(types(rec), ["delta", "state"]);
});

test("the flush cancels the armed batch window so the delta is not sent twice (§3 rule 3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageUpdate(update(["text"], "text"));
  translator.turnStart(turnStart);
  assert.equal(rec.timers.length, 1);
  assert.equal(rec.timers[0]?.cancelled, true, "the window is cancelled by the flush");
  fireLast(rec);
  assert.deepEqual(
    rec.frames.map((frame) => frame.type),
    ["delta", "turn_start"],
    "the fired window emits nothing more",
  );
});

test("the turn-closing fallback closes an open turn on the next turn_start (§3 rule 2)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.turnStart(turnStart);
  assert.equal(translator.turnOpen, true);
  translator.turnStart({ type: "turn_start", turnIndex: 1, timestamp: 0 });
  assert.deepEqual(rec.frames, [
    { type: "turn_start", at: 1 },
    { type: "turn_end", at: 2, id: FALLBACK_TURN_ID, stopped: null },
    { type: "turn_start", at: 3 },
  ]);
  assert.equal(translator.turnOpen, true, "the new turn is open");
});

test("the turn-closing fallback closes an open turn on agent_settled, before the idle state (§3 rule 2)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.turnStart(turnStart);
  translator.agentSettled({ type: "agent_settled", aborted: true });
  assert.deepEqual(types(rec), ["turn_start", "turn_end", "state"]);
  assert.equal(turnEndIds(rec)[0], FALLBACK_TURN_ID, "no entry id exists for a skipped turn_end");
  assert.equal(translator.turnOpen, false);
});

test("a settled run with no turn open emits no fallback turn_end (§3 rule 2)", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  translator.turnStart(turnStart);
  translator.turnEnd(turnEnd("a1"));
  translator.agentSettled({ type: "agent_settled", aborted: false });
  assert.deepEqual(types(rec), ["turn_start", "turn_end", "state"]);
  assert.equal(turnEndIds(rec)[0], "a1", "the real entry id, not the fallback");
});

test("a full run maps to the frame sequence §3 describes", () => {
  const rec = recorder();
  const translator = make(rec, 0);
  const first = harness();
  translator.sessionStart();
  rec.current = harness({ idle: false });
  translator.agentStart({ type: "agent_start" });
  translator.turnStart(turnStart);
  translator.messageUpdate(update(["hel"], "hel"));
  translator.messageUpdate(update(["hello"], "lo"));
  translator.toolStart({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "read",
    args: {},
  });
  translator.toolEnd({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "read",
    result: null,
    isError: false,
  });
  translator.turnEnd(turnEnd("assistant-entry-1"));
  translator.agentEnd();
  rec.current = harness({ idle: true });
  translator.agentSettled({ type: "agent_settled", aborted: false });
  assert.deepEqual(types(rec), [
    "state",
    "state",
    "turn_start",
    "delta",
    "delta",
    "tool",
    "tool",
    "turn_end",
    "state",
  ]);
  assert.equal(states(rec)[0]?.id, first.id);
  assert.deepEqual(deltas(rec), ["hel", "hello"]);
  assert.deepEqual(turnEndIds(rec), ["assistant-entry-1"]);
});

test("announceState re-announces live reads on every keepalive tick (§3, §6)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  assert.equal(translator.keepaliveMs, 15_000);
  translator.announceState();
  rec.current = harness({ pending: true, idle: false, blocked: true });
  translator.announceState();
  const second = states(rec)[1];
  assert.equal(second?.pending, true, "a value with no pi event self-heals within one interval");
  assert.equal(second?.idle, false);
  assert.equal(second?.blocked, true);
});

test("close drops the pending batch and emits nothing (§3)", () => {
  const rec = recorder();
  const translator = make(rec, 200);
  translator.messageUpdate(update(["unflushed"], "unflushed"));
  translator.close();
  assert.deepEqual(rec.frames, []);
  assert.equal(translator.turnOpen, false);
  assert.equal(translator.blocked, false);
});

test("the batch window is armed at the configured batchMs (§10)", () => {
  const rec = recorder();
  const translator = make(rec, 250);
  translator.messageUpdate(update(["x"], "x"));
  assert.deepEqual(
    rec.timers.map((timer) => timer.ms),
    [250],
  );
});
