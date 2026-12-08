/**
 * pi event -> wire frame translation, per pi-to-go.md §3 "pi event to frame
 * mapping", plus delta coalescing and the turn-closing fallback.
 *
 * The mapping table is implemented row by row: every event that maps to a `state`
 * frame rebuilds the harness object from live reads and re-announces it;
 * `turn_start`, `tool_execution_start`, `tool_execution_end` and `turn_end` map to
 * their frames; `agent_end`, `message_start`, `message_end` and
 * `tool_execution_update` change nothing; `agent_before_settle` is not handled.
 * `idle` flips at `agent_start` and `agent_settled`, never at `agent_end` (§3
 * rule 1) — that is the harness read, not a field this file caches.
 *
 * Three rules this file owns:
 *
 * 1. Delta coalescing. `delta.text` is the cumulative assistant text of the
 *    in-flight message, not a chunk: at `batchMs` the latest recomputed text is
 *    sent once per window, and at `batchMs: 0` every update goes out verbatim.
 *    The text is recomputed from `assistantMessageEvent.partial` through
 *    `state.ts`'s text-block rule, so thinking and tool-call deltas are dropped
 *    by construction and the client can always replace, never append (§3).
 * 2. Flush ordering. A pending delta batch is flushed before any `turn_start`,
 *    `turn_end`, `tool` or `state` frame, so text never arrives after its turn
 *    closed or before its turn opened (§3 rule 3).
 * 3. Turn-closing fallback. `pi` skips a `turn_end` it cannot resolve an entry id
 *    for and reports an extension error, so the bridge closes the open turn
 *    itself on the next `turn_start` or `agent_settled` (§3 rule 2). No entry id
 *    exists in that case, so the closing frame carries `FALLBACK_TURN_ID`.
 *
 * The ten event unions §8 rule 4 names are typed against `pi.ts`. The rows whose
 * payload types `pi.ts` does not re-export (`session_start`, `model_select`,
 * `thinking_level_select`, `agent_end`, `message_start`, `message_end`,
 * `tool_execution_update`) are mapped by tag with payload-free handlers: pi's
 * `ExtensionHandler<E>` accepts a handler with fewer parameters, and these rows
 * need no payload — each one rebuilds the harness from `ctx` reads. Timers, the
 * clock and the frame sink all arrive as parameters, so a spec drives the whole
 * table with no live pi and no wall-clock wait (§11).
 */

import type {
  AgentSettledEvent,
  AgentStartEvent,
  MessageUpdateEvent,
  SessionInfoChangedEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  TurnEndEvent,
  TurnStartEvent,
  UIPromptEndEvent,
  UIPromptStartEvent,
} from "./pi.ts";
import { joinMessageText } from "./state.ts";
import type { Clock, SetTimer, TimerHandle } from "./deps.ts";
import type { Frame, Harness, ToolState } from "./wire.ts";

/** pi's assistant stream-event union, taken from pi's own `MessageUpdateEvent`. */
type AssistantStreamEvent = MessageUpdateEvent["assistantMessageEvent"];

/**
 * `turn_end` carries the assistant entry id, and the fallback close has none.
 * An empty id is the documented absence: the client closes the in-flight row it
 * is rendering, because there is no entry to key on (§3 rule 2).
 */
export const FALLBACK_TURN_ID = "";

/** The frame sink: every frame this translator produces goes here (§3 Frames). */
export type EmitFrame = (frame: Frame) => void;

/** Live harness read for a `state` frame: `state.ts`'s builder over live ctx reads. */
export type ReadHarness = () => Harness;

/** What the translator needs from the outside world. */
export interface EventOptions {
  /** Delta batching window; 0 sends every update verbatim (§10). */
  readonly batchMs: number;
  /** Re-announce interval the `announceState` hook is armed with (§3, §6). */
  readonly keepaliveMs: number;
  readonly now: Clock;
  readonly setTimer: SetTimer;
  readonly emit: EmitFrame;
  readonly readHarness: ReadHarness;
}

/**
 * Cumulative assistant text of the in-flight message.
 *
 * `text_delta` carries a chunk and a partial and no cumulative field, so the
 * cumulative text is recomputed from `partial` here (§3 mapping table). `done`
 * and `error` carry the finished message instead of a partial, and they carry the
 * same content, so the same rule applies to them.
 */
export function cumulativeText(event: AssistantStreamEvent): string {
  const message =
    "partial" in event ? event.partial : "message" in event ? event.message : event.error;
  return joinMessageText(message.content);
}

/** Tool state from pi's own tool execution end (§3 mapping table). */
export function toolStateOf(isError: boolean): ToolState {
  return isError ? "error" : "ok";
}

/** The translator handle. Each method is one row of the §3 mapping table. */
export interface EventTranslator {
  /** `session_start` -> `state`: rebuild and re-announce (§3). */
  sessionStart(): void;
  /** `session_info_changed` -> `state`: re-announce unchanged; the row has no name field. */
  sessionInfoChanged(event: SessionInfoChangedEvent): void;
  /** `model_select` -> `state`: rebuild the model field from live reads. */
  modelSelect(): void;
  /** `thinking_level_select` -> `state`: rebuild the thinking field from live reads. */
  thinkingLevelSelect(): void;
  /** `agent_start` -> `state` with `idle` false. Never flips at `agent_end`. */
  agentStart(event: AgentStartEvent): void;
  /** `agent_settled` -> `state` with `idle` true, and the fallback turn close. */
  agentSettled(event: AgentSettledEvent): void;
  /** `ui_prompt_start` -> `state` with `blocked` true (§3, §11). */
  uiPromptStart(event: UIPromptStartEvent): void;
  /** `ui_prompt_end` -> `state` with `blocked` false. */
  uiPromptEnd(event: UIPromptEndEvent): void;
  /** pi `turn_start` -> `turn_start` frame, after closing any turn left open. */
  turnStart(event: TurnStartEvent): void;
  /** `message_update` -> `delta`, coalesced at `batchMs`, verbatim at 0. */
  messageUpdate(event: MessageUpdateEvent): void;
  /** `tool_execution_start` -> `tool` frame, `state: "running"`. */
  toolStart(event: ToolExecutionStartEvent): void;
  /** `tool_execution_end` -> `tool` frame, `state: "ok"` or `"error"`. */
  toolEnd(event: ToolExecutionEndEvent): void;
  /** pi `turn_end` -> `turn_end` frame with `id` = `messageEntryId`. */
  turnEnd(event: TurnEndEvent): void;
  /** `agent_end` -> nothing: changes no field (§3 mapping table). */
  agentEnd(): void;
  /** `message_start` -> nothing. */
  messageStart(): void;
  /** `message_end` -> nothing: `turn_end` covers it. */
  messageEnd(): void;
  /** `tool_execution_update` -> nothing: partial tool output is not exposed. */
  toolUpdate(): void;
  /** The every-`keepaliveMs` `state` re-announce hook (§3, §6). */
  announceState(): void;
  /** Dialog state as this translator last read it (§11 `blocked`). */
  readonly blocked: boolean;
  /** True while a turn is open and has not been closed by a `turn_end`. */
  readonly turnOpen: boolean;
  /** The re-announce interval this translator reports to the wiring (§10). */
  readonly keepaliveMs: number;
  /** Detach: cancel any pending batch. No frame is emitted. */
  close(): void;
}

/**
 * Build the translator. All state it keeps is stream state — the open turn, the
 * pending delta batch and the dialog flag — because `state` frames carry live
 * reads and `history` reads entries, never cached values (§3).
 */
export function createTranslator(options: EventOptions): EventTranslator {
  let blocked = false;
  let turnOpen = false;
  let pendingText: string | null = null;
  let batchTimer: TimerHandle | null = null;

  const flushPending = (): void => {
    if (batchTimer !== null) {
      batchTimer.cancel();
      batchTimer = null;
    }
    if (pendingText === null) return;
    const text = pendingText;
    pendingText = null;
    options.emit({ type: "delta", at: options.now(), text });
  };

  const flushBatch = (): void => {
    batchTimer = null;
    flushPending();
  };

  const stateFrame = (): void => {
    // §3 rule 3: no delta may land after the state frame it belongs beside.
    flushPending();
    options.emit({ type: "state", at: options.now(), payload: options.readHarness() });
  };

  const controlFrame = (frame: Frame): void => {
    flushPending();
    options.emit(frame);
  };

  const closeOpenTurn = (): void => {
    if (!turnOpen) return;
    turnOpen = false;
    const at = options.now();
    if (pendingText !== null) flushPending();
    options.emit({ type: "turn_end", at, id: FALLBACK_TURN_ID });
  };

  return {
    sessionStart(): void {
      stateFrame();
    },
    sessionInfoChanged(_event: SessionInfoChangedEvent): void {
      stateFrame();
    },
    modelSelect(): void {
      stateFrame();
    },
    thinkingLevelSelect(): void {
      stateFrame();
    },
    agentStart(_event: AgentStartEvent): void {
      stateFrame();
    },
    agentSettled(_event: AgentSettledEvent): void {
      // A run that ends without a `turn_end` is closed here (§3 rule 2), before
      // the idle state frame that reports the run finished.
      closeOpenTurn();
      stateFrame();
    },
    uiPromptStart(_event: UIPromptStartEvent): void {
      blocked = true;
      stateFrame();
    },
    uiPromptEnd(_event: UIPromptEndEvent): void {
      blocked = false;
      stateFrame();
    },
    turnStart(_event: TurnStartEvent): void {
      closeOpenTurn();
      turnOpen = true;
      controlFrame({ type: "turn_start", at: options.now() });
    },
    messageUpdate(event: MessageUpdateEvent): void {
      const text = cumulativeText(event.assistantMessageEvent);
      if (options.batchMs <= 0) {
        options.emit({ type: "delta", at: options.now(), text });
        return;
      }
      pendingText = text;
      if (batchTimer === null) batchTimer = options.setTimer(options.batchMs, flushBatch);
    },
    toolStart(event: ToolExecutionStartEvent): void {
      controlFrame({
        type: "tool",
        at: options.now(),
        toolCallId: event.toolCallId,
        name: event.toolName,
        state: "running",
      });
    },
    toolEnd(event: ToolExecutionEndEvent): void {
      controlFrame({
        type: "tool",
        at: options.now(),
        toolCallId: event.toolCallId,
        name: event.toolName,
        state: toolStateOf(event.isError),
      });
    },
    turnEnd(event: TurnEndEvent): void {
      flushPending();
      turnOpen = false;
      options.emit({ type: "turn_end", at: options.now(), id: event.messageEntryId });
    },
    agentEnd(): void {},
    messageStart(): void {},
    messageEnd(): void {},
    toolUpdate(): void {},
    announceState(): void {
      stateFrame();
    },
    get blocked(): boolean {
      return blocked;
    },
    get turnOpen(): boolean {
      return turnOpen;
    },
    get keepaliveMs(): number {
      return options.keepaliveMs;
    },
    close(): void {
      if (batchTimer !== null) {
        batchTimer.cancel();
        batchTimer = null;
      }
      pendingText = null;
      turnOpen = false;
      blocked = false;
    },
  };
}
