/**
 * View: the settled `turn[]` builder over injected session entries (§6 Building
 * history, §11 history and stopped bullets).
 *
 * Entries are literals typed as pi's `SessionEntry`, so these specs assert
 * grouping, the cap, `turn.id`, the `stopReason` collapse, user-text accumulation
 * and the truncation rule with no session file and no pi runtime (§11).
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { SessionEntry, SessionMessageEntry } from "./pi.ts";
import { joinAssistantText, tailView } from "./state.ts";
import {
  buildTurns,
  collapseStopReason,
  isMessageEntry,
  type AssistantPayload,
  type StoppedSource,
  type UserPayload,
  type ViewOptions,
} from "./view.ts";
import type { Turn } from "./wire.ts";

const usage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** §10 default-shaped options, with a timestamp fallback a spec can assert on. */
const options = (overrides: Partial<ViewOptions> = {}): ViewOptions => ({
  historyTurns: 40,
  viewTailChars: 800,
  fallbackAt: 1_700_000_000_000,
  ...overrides,
});

const messageEntry = (
  id: string,
  timestamp: string,
  message: SessionMessageEntry["message"],
): SessionMessageEntry => ({ type: "message", id, parentId: null, timestamp, message });

const userEntry = (id: string, timestamp: string, content: string): SessionMessageEntry =>
  messageEntry(id, timestamp, {
    role: "user",
    content,
    timestamp: 1_700_000_000,
  } satisfies UserPayload);

const assistantEntry = (
  id: string,
  timestamp: string,
  content: AssistantPayload["content"],
  stopReason: AssistantPayload["stopReason"] = "stop",
): SessionMessageEntry =>
  messageEntry(id, timestamp, {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-5",
    usage,
    stopReason,
    timestamp: Date.parse(timestamp),
  });

const toolResultEntry = (
  id: string,
  timestamp: string,
  toolCallId: string,
  toolName: string,
  isError: boolean,
): SessionMessageEntry =>
  messageEntry(id, timestamp, {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: "ok" }],
    isError,
    timestamp: 1_700_000_000,
  });

const systemEntry = (id: string): SessionMessageEntry =>
  messageEntry(id, "2023-01-01T00:00:00.000Z", {
    role: "system",
    content: "the prompt loadout",
    timestamp: 1_672_531_200_000,
  });

const text = (value: string): AssistantPayload["content"][number] => ({
  type: "text",
  text: value,
});

/** A text block of a user message, typed by pi's own user payload (§6 step 2).
 * `UserMessage.content` is `string | (TextContent | ImageContent)[]`, so the block
 * type is the element type of the array branch, not the indexed union. */
type UserBlock = Extract<UserPayload["content"], readonly unknown[]>[number];
const userTextBlock = (value: string): UserBlock => ({
  type: "text",
  text: value,
});

/** pi's non-text assistant blocks: the ones the text rule drops (§6). */
const thinkingBlock = (): AssistantPayload["content"][number] => ({
  type: "thinking",
  thinking: "private reasoning",
});

const toolCallBlock = (): AssistantPayload["content"][number] => ({
  type: "toolCall",
  id: "call-1",
  name: "read",
  arguments: {},
});

test("one assistant message is one turn, with its tool rows appended (§6 steps 3-4)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "fix the bug"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("working on it")], "toolUse"),
    toolResultEntry("t1", "2023-01-01T00:00:02.000Z", "call-1", "read", false),
    assistantEntry("a2", "2023-01-01T00:00:03.000Z", [text("fixed")], "stop"),
  ];
  const turns: Turn[] = buildTurns(entries, options());
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], {
    id: "a1",
    at: Date.parse("2023-01-01T00:00:01.000Z"),
    userText: "fix the bug",
    assistantText: "working on it",
    tools: [{ toolCallId: "call-1", name: "read", state: "ok" }],
    stopped: null,
  });
  assert.deepEqual(turns[1], {
    id: "a2",
    at: Date.parse("2023-01-01T00:00:03.000Z"),
    userText: "",
    assistantText: "fixed",
    tools: [],
    stopped: "stop",
  });
});

test("a toolResult with no assistant turn has no row to append to (§6 step 4)", () => {
  const entries: SessionEntry[] = [
    toolResultEntry("t1", "2023-01-01T00:00:00.000Z", "c1", "ls", true),
  ];
  assert.deepEqual(buildTurns(entries, options()), []);
});

test("isError maps to the error tool state (§6 step 4)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "run it"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("running")], "toolUse"),
    toolResultEntry("t1", "2023-01-01T00:00:02.000Z", "c1", "bash", true),
    toolResultEntry("t2", "2023-01-01T00:00:03.000Z", "c2", "read", false),
  ];
  const turns = buildTurns(entries, options());
  assert.deepEqual(turns[0]?.tools, [
    { toolCallId: "c1", name: "bash", state: "error" },
    { toolCallId: "c2", name: "read", state: "ok" },
  ]);
});

test("history keeps the last historyTurns turns, newest last (§6 step 5)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "one"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("reply one")]),
    assistantEntry("a2", "2023-01-01T00:00:02.000Z", [text("reply two")]),
    assistantEntry("a3", "2023-01-01T00:00:03.000Z", [text("reply three")]),
  ];
  const turns = buildTurns(entries, options({ historyTurns: 2 }));
  assert.deepEqual(
    turns.map((turn) => turn.id),
    ["a2", "a3"],
  );
  assert.deepEqual(buildTurns(entries, options({ historyTurns: 40 })).length, 3);
  assert.deepEqual(buildTurns(entries, options({ historyTurns: 0 })), []);
});

test("the turn in flight is absent from history: it has no assistant entry (§3)", () => {
  // A prompt submitted and streaming has a user entry and no assistant entry yet.
  const entries: SessionEntry[] = [userEntry("u1", "2023-01-01T00:00:00.000Z", "in flight")];
  assert.deepEqual(buildTurns(entries, options()), []);
});

test("turn.id is the assistant entry id, passed through (§6 step 3, §11)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "hi"),
    assistantEntry("assistant-entry-42", "2023-01-01T00:00:01.000Z", [text("hello")]),
  ];
  assert.equal(buildTurns(entries, options())[0]?.id, "assistant-entry-42");
});

test("stopReason collapses length, toolUse, deferred and pending to null (§3, §11)", () => {
  const expected: Record<AssistantPayload["stopReason"], Turn["stopped"]> = {
    stop: "stop",
    aborted: "aborted",
    error: "error",
    length: null,
    toolUse: null,
    deferred: null,
    pending: null,
  };
  const reasons = Object.keys(expected) as AssistantPayload["stopReason"][];
  assert.equal(reasons.length, 7, "pi's StopReason has seven values");
  for (const reason of reasons) {
    const source: StoppedSource = { stopReason: reason };
    assert.equal(collapseStopReason(source), expected[reason], reason);
  }
});

test("an aborted run and a provider error render as outcomes, not as a finished reply (§3)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "long task"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("stopped early")], "aborted"),
    assistantEntry("a2", "2023-01-01T00:00:02.000Z", [text("provider blew up")], "error"),
    assistantEntry("a3", "2023-01-01T00:00:03.000Z", [text("finished")], "stop"),
  ];
  assert.deepEqual(
    buildTurns(entries, options()).map((turn) => turn.stopped),
    ["aborted", "error", "stop"],
  );
});

test("several steers before one reply join their user text with newlines (§3, §6 step 2)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "first steer"),
    userEntry("u2", "2023-01-01T00:00:01.000Z", "second steer"),
    assistantEntry("a1", "2023-01-01T00:00:02.000Z", [text("both heard")]),
  ];
  const turns = buildTurns(entries, options());
  assert.equal(turns[0]?.userText, "first steer\nsecond steer");
  assert.equal(turns.length, 1, "the accumulated text is taken once (§6 step 3)");
});

test("user content that is a block array joins through the same rule (§6)", () => {
  const entries: SessionEntry[] = [
    messageEntry("u1", "2023-01-01T00:00:00.000Z", {
      role: "user",
      content: [userTextBlock("line one"), { type: "image", data: "zz", mimeType: "image/png" }],
      timestamp: 1_700_000_000,
    }),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("saw it")]),
  ];
  assert.equal(buildTurns(entries, options())[0]?.userText, "line one");
});

test("an assistant message with no preceding user message opens a turn with empty userText (§6 step 6)", () => {
  const entries: SessionEntry[] = [
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", [text("continuation")]),
  ];
  const turns = buildTurns(entries, options());
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.userText, "");
  assert.equal(turns[0]?.assistantText, "continuation");
});

test("every non-message entry type is skipped, and system messages never appear (§6 step 1)", () => {
  const entries: SessionEntry[] = [
    {
      type: "session_info",
      id: "s1",
      parentId: null,
      timestamp: "2023-01-01T00:00:00.000Z",
      name: "demo",
    },
    systemEntry("sy1"),
    {
      type: "model_change",
      id: "m1",
      parentId: null,
      timestamp: "2023-01-01T00:00:00.000Z",
      provider: "anthropic",
      modelId: "claude-opus-4-5",
    },
    {
      type: "custom_message",
      id: "c1",
      parentId: null,
      timestamp: "2023-01-01T00:00:00.000Z",
      customType: "subagent",
      content: "text injected by another extension",
      display: true,
    },
    userEntry("u1", "2023-01-01T00:00:01.000Z", "real prompt"),
    assistantEntry("a1", "2023-01-01T00:00:02.000Z", [text("real reply")]),
  ];
  const turns = buildTurns(entries, options());
  assert.deepEqual(
    turns.map((turn) => turn.id),
    ["a1"],
  );
  assert.equal(turns[0]?.userText, "real prompt", "extension-injected custom text stays invisible");
});

test("the message-entry guard narrows the entries the builder reads", () => {
  const entries: SessionEntry[] = [
    {
      type: "usage",
      id: "us1",
      parentId: null,
      timestamp: "2023-01-01T00:00:00.000Z",
      kind: "cache_warm",
      provider: "anthropic",
      model: "claude-opus-4-5",
      usage,
    },
    userEntry("u1", "2023-01-01T00:00:01.000Z", "prompt"),
  ];
  assert.deepEqual(
    entries.filter(isMessageEntry).map((entry) => entry.id),
    ["u1"],
  );
});

test("turn.at is epoch ms converted from the ISO entry timestamp (§3)", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "prompt"),
    assistantEntry("a1", "2023-01-01T12:30:15.500Z", [text("reply")]),
  ];
  assert.equal(buildTurns(entries, options())[0]?.at, Date.parse("2023-01-01T12:30:15.500Z"));
});

test("an unparsable entry timestamp falls back to the injected clock, never NaN (§3)", () => {
  const entries: SessionEntry[] = [assistantEntry("a1", "not a timestamp", [text("reply")])];
  const turns = buildTurns(entries, options({ fallbackAt: 1_700_000_000_000 }));
  assert.equal(turns[0]?.at, 1_700_000_000_000);
  assert.equal(Number.isFinite(turns[0]?.at ?? Number.NaN), true);
});

test("assistantText is tailed to viewTailChars with the ellipsis only on a real cut (§11)", () => {
  const short = [text("short reply")];
  const long = [text("z".repeat(900))];
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "prompt"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", short),
    assistantEntry("a2", "2023-01-01T00:00:02.000Z", long),
  ];
  const turns = buildTurns(entries, options({ viewTailChars: 800 }));
  assert.equal(turns[0]?.assistantText, "short reply");
  assert.equal(turns[0]?.assistantText.endsWith("..."), false);
  assert.equal(turns[1]?.assistantText.length, 803);
  assert.equal(turns[1]?.assistantText.endsWith("..."), true);
});

test("history text is the same string the stream produces from the same blocks (§6, §11)", () => {
  const blocks = [
    thinkingBlock(),
    text("first paragraph"),
    toolCallBlock(),
    text("second paragraph"),
  ];
  const entries: SessionEntry[] = [
    userEntry("u1", "2023-01-01T00:00:00.000Z", "prompt"),
    assistantEntry("a1", "2023-01-01T00:00:01.000Z", blocks),
  ];
  const fromHistory = buildTurns(entries, options({ viewTailChars: 800 }))[0]?.assistantText;
  const fromStream = tailView(joinAssistantText(blocks), 800);
  assert.equal(fromHistory, fromStream);
  assert.equal(fromHistory, "first paragraph\nsecond paragraph");
});
