/**
 * The settled-turn builder. Reads a session branch's entries and returns completed
 * turns only — at most `historyTurns`, newest last, each turn an assistant reply
 * plus the user prompts that preceded it, in tree order, excluding the in-flight
 * turn. `stopped` is pi's stopReason collapsed to stop | aborted | error | null.
 *
 * `history` is past only, and never the turn in flight: state and history are
 * separate mechanisms. A turn in flight has no assistant entry in
 * `ctx.sessionManager.getBranch()` yet, so this builder simply never sees it: it
 * exists only as `turn_start`, `delta` and `turn_end` frames.
 *
 * One assistant message is one turn, which is pi's own turn, so `turn.id` is that
 * entry's `id` and `assistantText` is built by `state.ts`'s text-block rule — the
 * same rule the stream uses, which is why both surfaces produce identical text for
 * the same turn.
 *
 * Entries arrive as an injected array and pi arrives as types only through
 * `pi.ts`, so a spec feeds literals and needs no session file and no live pi. No
 * `enum`; explicit `.ts` on every relative import.
 */

import type { SessionEntry, SessionMessageEntry } from "./pi.ts";
import { joinMessageText, tailView } from "./state.ts";
import type { ToolRow, Turn } from "./wire.ts";

/** One `type: "message"` session entry — the only kind history reads; everything else is pi's own bookkeeping. */
type MessageEntry = Extract<SessionEntry, { type: "message" }>;

/** pi's `StopReason`: seven values, derived from pi's own assistant message type. */
type StopReason = Extract<SessionMessageEntry["message"], { role: "assistant" }>["stopReason"];

/** Message payloads history reads, narrowed by role. Exported so a spec builds
 * typed entry literals with no cast and no pi runtime. */
export type AssistantPayload = Extract<MessageEntry["message"], { role: "assistant" }>;
export type UserPayload = Extract<MessageEntry["message"], { role: "user" }>;
type ToolResultPayload = Extract<MessageEntry["message"], { role: "toolResult" }>;

/** Where `turn.stopped` comes from: pi's assistant message, and nothing else. */
export interface StoppedSource {
  /** pi `AssistantMessage.stopReason`. */
  readonly stopReason: StopReason;
}

/**
 * `length`, `toolUse`, `deferred` and `pending` collapse to null: "a normal
 * tool-use turn ended" is null, not a pseudo-outcome. The other three pi stop
 * reasons are the outcomes a client must render. The same function reads the
 * stream side and the history side, so both surfaces produce the same value for
 * the same turn — a client that sees `stop` in history and null on the stream for
 * one turn has found a bug in this file and nowhere else.
 */
export function collapseStopReason(source: StoppedSource): Turn["stopped"] {
  switch (source.stopReason) {
    case "stop":
      return "stop";
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    case "length":
    case "toolUse":
    case "deferred":
    case "pending":
      return null;
  }
}

/** A tool row from a `toolResult` entry: `isError` maps to `"error"`, and every other outcome is `"ok"` — there is no third state on the wire. */
function toolRow(result: ToolResultPayload): ToolRow {
  return {
    toolCallId: result.toolCallId,
    name: result.toolName,
    state: result.isError ? "error" : "ok",
  };
}

/** Epoch ms from an ISO session-entry timestamp; the fallback covers unparsable text. */
function toEpochMs(timestamp: string, fallback: number): number {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** What the builder caps and tails by, plus the timestamp fallback. */
export interface ViewOptions {
  /** Keep the last `historyTurns` turns, drop the rest; a non-positive value yields no turns at all. */
  readonly historyTurns: number;
  /** Tail `assistantText` to this many characters, ellipsis included in the budget. */
  readonly viewTailChars: number;
  /** `at` for an entry whose timestamp does not parse. */
  readonly fallbackAt: number;
}

/**
 * Accumulated user text, joined with newlines: several steers before one assistant
 * reply concatenate into one row, and the value is taken once — cleared on the
 * assistant message that consumes it — so continuation rows carry an empty
 * `userText` and a client never sees the same prompt repeated down a chain.
 */
function takeUserText(pending: string[]): string {
  const text = pending.join("\n");
  pending.length = 0;
  return text;
}

/**
 * Build the settled turns from a session branch, in entry order, newest last.
 *
 * Every entry that is not `type: "message"` is skipped, and every message entry
 * whose role is `"system"` is skipped: system entries carry the prompt loadout,
 * never conversation. `custom_message` entries are not `message` entries, so text
 * injected by other extensions is invisible here by choice — history reports the
 * transcript pi persisted, not everything that entered the context.
 */
export function buildTurns(entries: readonly SessionEntry[], options: ViewOptions): Turn[] {
  const turns: Turn[] = [];
  const pendingUser: string[] = [];
  let current: Turn | null = null;

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    switch (message.role) {
      case "system":
        continue;
      case "user":
        pendingUser.push(joinMessageText(message.content));
        continue;
      case "assistant": {
        const turn: Turn = {
          id: entry.id,
          at: toEpochMs(entry.timestamp, options.fallbackAt),
          userText: takeUserText(pendingUser),
          assistantText: tailView(joinMessageText(message.content), options.viewTailChars),
          tools: [],
          stopped: collapseStopReason(message),
        };
        current = turn;
        turns.push(turn);
        continue;
      }
      case "toolResult": {
        // A tool result with no open assistant turn has no row to append to: it belongs to a turn history never opened, so it is dropped, not invented into a row.
        if (current === null) continue;
        current.tools.push(toolRow(message));
        continue;
      }
    }
  }

  if (options.historyTurns <= 0) return [];
  return turns.slice(Math.max(0, turns.length - options.historyTurns));
}

/**
 * Narrow a session entry to the `type: "message"` entry the builder reads.
 * Exported so a spec builds typed entry literals instead of casting them.
 */
export function isMessageEntry(entry: SessionEntry): entry is MessageEntry {
  return entry.type === "message";
}
