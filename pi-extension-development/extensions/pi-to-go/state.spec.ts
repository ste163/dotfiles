/**
 * State: the harness object, its null fields, the live ctx reads, and the shared
 * assistant-text rule (§3 Objects, §6 Building history and Footer status, §11).
 *
 * Every pi value is a literal: `buildHarness` takes injected reads and
 * `harnessModelFromCtx` is typed against `ExtensionContext["model"]`, so these
 * specs assert the harness shape with no pi runtime (§11).
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ExtensionContext } from "./pi.ts";
import {
  VIEW_ELLIPSIS,
  buildHarness,
  harnessModel,
  harnessModelFromCtx,
  joinAssistantText,
  joinMessageText,
  tailView,
  type ContentBlock,
  type HarnessReads,
  type ModelSource,
} from "./state.ts";
import type { Harness } from "./wire.ts";

/** `ctx.model`, typed by pi's own context type (§8 rule 1). */
type CtxModel = NonNullable<ExtensionContext["model"]>;

const model = (provider: string, id: string): CtxModel => ({
  id,
  name: id,
  api: "anthropic-messages",
  provider,
  baseUrl: "https://api.anthropic.com",
  input: ["text"],
  cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  reasoning: true,
  contextWindow: 200000,
  maxTokens: 32000,
});

/** Live reads whose three method reads are backed by mutable flags. */
interface ReadState {
  idle: boolean;
  pending: boolean;
  blocked: boolean;
}

const reads = (state: ReadState, extra: Partial<HarnessReads> = {}): HarnessReads => ({
  id: "a3f91c",
  cwd: "/repo/app",
  model: undefined,
  thinkingLevel: undefined,
  isIdle: () => state.idle,
  hasPendingMessages: () => state.pending,
  isBlocked: () => state.blocked,
  ...extra,
});

const idleState: ReadState = { idle: true, pending: false, blocked: false };

const text = (value: string): ContentBlock => ({ type: "text", text: value });

test("buildHarness carries every §3 harness field from the injected reads", () => {
  const harness: Harness = buildHarness(
    reads(
      { idle: false, pending: true, blocked: true },
      { model: model("anthropic", "claude-opus-4-5"), thinkingLevel: "high" },
    ),
  );
  assert.deepEqual(harness, {
    id: "a3f91c",
    cwd: "/repo/app",
    model: { provider: "anthropic", id: "claude-opus-4-5" },
    thinking: "high",
    idle: false,
    pending: true,
    blocked: true,
  });
});

test("model and thinking are null when pi has none (§3 nullability)", () => {
  const undefinedModel = buildHarness(reads(idleState));
  assert.equal(undefinedModel.model, null);
  assert.equal(undefinedModel.thinking, null);
  const nullModel = buildHarness(reads(idleState, { model: null, thinkingLevel: null }));
  assert.equal(nullModel.model, null);
  assert.equal(nullModel.thinking, null);
  assert.equal(harnessModel(undefined), null);
  assert.equal(harnessModel(null), null);
  assert.equal(harnessModelFromCtx(undefined), null);
});

test("harnessModelFromCtx maps ctx.model to provider and id", () => {
  const harness = buildHarness(
    reads(idleState, { model: harnessModelFromCtx(model("openai", "gpt-5")) }),
  );
  assert.deepEqual(harness.model, { provider: "openai", id: "gpt-5" });
});

test("idle, pending and blocked are read on every call, so a change self-heals (§3)", () => {
  const state: ReadState = { idle: true, pending: false, blocked: false };
  const harnessReads = reads(state);
  const first = buildHarness(harnessReads);
  state.idle = false;
  state.pending = true;
  state.blocked = true;
  const second = buildHarness(harnessReads);
  state.idle = true;
  state.pending = false;
  state.blocked = false;
  const third = buildHarness(harnessReads);
  assert.deepEqual([first.idle, first.pending, first.blocked], [true, false, false], "first read");
  assert.deepEqual(
    [second.idle, second.pending, second.blocked],
    [false, true, true],
    "live read after the change, with no pi event",
  );
  assert.deepEqual([third.idle, third.pending, third.blocked], [true, false, false], "settled");
});

test("blocked is the dialog state the reads report: ui_prompt_start and ui_prompt_end (§11)", () => {
  const state: ReadState = { idle: true, pending: false, blocked: true };
  assert.equal(buildHarness(reads(state)).blocked, true, "pi waits on a terminal dialog");
  state.blocked = false;
  assert.equal(buildHarness(reads(state)).blocked, false, "dialog closed");
});

test("assistant text joins text blocks in contentIndex order with newlines (§3, §6)", () => {
  const blocks: ContentBlock[] = [
    { type: "text", text: "first" },
    { type: "text", text: "second" },
    { type: "text", text: "third" },
  ];
  assert.equal(joinAssistantText(blocks), "first\nsecond\nthird");
  assert.equal(joinAssistantText([]), "");
  assert.equal(joinAssistantText([{ type: "text", text: "only" }]), "only");
});

test("thinking, tool-call and image blocks are dropped from assistant text (§6)", () => {
  const blocks: ContentBlock[] = [
    { type: "thinking" },
    text("before the tool"),
    { type: "toolCall" },
    text("after the tool"),
    { type: "image" },
  ];
  assert.equal(joinAssistantText(blocks), "before the tool\nafter the tool");
});

test("joinMessageText passes a bare string through and joins a block array (§6)", () => {
  assert.equal(joinMessageText("plain prompt"), "plain prompt");
  assert.equal(joinMessageText(""), "");
  assert.equal(joinMessageText([text("line one"), text("line two")]), "line one\nline two");
  assert.equal(joinMessageText([{ type: "image" }, text("caption")]), "caption");
});

test("tailView appends the ellipsis only when text was actually cut (§11)", () => {
  const exact = "x".repeat(800);
  assert.equal(tailView(exact, 800), exact);
  assert.equal(tailView(exact, 800).endsWith(VIEW_ELLIPSIS), false, "no ellipsis at the limit");
  assert.equal(tailView("", 800), "");
  assert.equal(tailView("short", 800), "short");

  const long = "y".repeat(801);
  const cut = tailView(long, 800);
  assert.equal(cut.length, 803);
  assert.equal(cut, `${"y".repeat(800)}${VIEW_ELLIPSIS}`);
  assert.equal(cut.endsWith(VIEW_ELLIPSIS), true, "cut text ends with the ellipsis");
  assert.equal(tailView("abc", 0), VIEW_ELLIPSIS);
});

test("the seams take the two fields the harness row carries, not a whole pi model", () => {
  const source: ModelSource = { provider: "steambox", id: "swift-1.5" };
  assert.deepEqual(harnessModel(source), { provider: "steambox", id: "swift-1.5" });
});
