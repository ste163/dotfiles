/**
 * The settled-turn builder: `turn[]` from session entries, per pi-to-go.md §6
 * "Building history" steps 1-6.
 *
 * `history` is past only — settled turns, at most `historyTurns`, newest last, and
 * never the turn in flight (§3 "State and history are separate mechanisms"). A
 * turn in flight has no assistant entry in `ctx.sessionManager.getBranch()` yet,
 * so this builder simply never sees it: it exists only as `turn_start`, `delta`
 * and `turn_end` frames.
 *
 * One assistant message is one turn, which is pi's own turn, so `turn.id` is that
 * entry's `id` and `assistantText` is built by `state.ts`'s text-block rule — the
 * same rule the stream uses, which is why both surfaces produce identical text (§6).
 *
 * Entries arrive as an injected array and pi arrives as types only through
 * `pi.ts` (§8 rules 1, 2 and 5), so a spec feeds literals and needs no session
 * file and no live pi (§11). No `enum`; explicit `.ts` on every relative import.
 */

import type { SessionEntry, SessionMessageEntry } from "./pi.ts";
import { joinMessageText, tailView } from "./state.ts";
import type { ToolRow, Turn } from "./wire.ts";

/** One `type: "message"` session entry — the only kind history reads (§6 step 1). */
type MessageEntry = Extract<SessionEntry, { type: "message" }>;

/** pi's `StopReason`: seven values, derived from pi's own assistant message type. */
type StopReason = Extract<SessionMessageEntry["message"], { role: "assistant" }>["stopReason"];

/** Message payloads history reads, narrowed by role. Exported so a spec builds
 * typed entry literals with no cast and no pi runtime. */
export type AssistantPayload = Extract<MessageEntry["message"], { role: "assistant" }>;
export type UserPayload = Extract<MessageEntry["message"], { role: "user" }>;
type ToolResultPayload = Extract<MessageEntry["message"], { role: "toolResult" }>;

/** Where `turn.stopped` comes from (§3). */
export interface StoppedSource {
  /** pi `AssistantMessage.stopReason`. */
  readonly stopReason: StopReason;
}

/**
 * `length`, `toolUse`, `deferred` and `pending` collapse to null: "a normal
 * tool-use turn ended" is null, not a pseudo-outcome (§3). The other three pi
 * stop reasons are the outcomes a client must render. The same function reads the
 * stream side and the history side, so both surfaces produce the same value (§11).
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

/** A tool row from a `toolResult` entry: `isError` maps to `"error"` (§6 step 4). */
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
  /** Keep the last `historyTurns` turns, drop the rest (§6 step 5). */
  readonly historyTurns: number;
  /** Tail `assistantText` to this many characters (§3). */
  readonly viewTailChars: number;
  /** `at` for an entry whose timestamp does not parse. */
  readonly fallbackAt: number;
}

/**
 * Accumulated user text, joined with newlines: several steers before one assistant
 * reply concatenate (§3, §6 step 2), and the value is taken once so continuation
 * rows carry an empty `userText` (§6 step 3).
 */
function takeUserText(pending: string[]): string {
  const text = pending.join("\n");
  pending.length = 0;
  return text;
}

/**
 * Build the settled turns from a session branch, in entry order, newest last.
 *
 * §6 step 1 skips every entry that is not `type: "message"` and every message
 * entry whose role is `"system"`: system entries carry the prompt loadout, never
 * conversation. `custom_message` entries are not `message` entries, so text
 * injected by other extensions is invisible here by choice.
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
        // A tool result with no open assistant turn has no row to append to (§6 step 4).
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
