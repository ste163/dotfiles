/**
 * pi event -> wire frame translation: the pi event to frame mapping, plus delta
 * coalescing and the turn-closing fallback.
 *
 * The mapping table is implemented row by row: every event that maps to a `state`
 * frame rebuilds the harness object from live reads and re-announces it;
 * `turn_start`, `tool_execution_start`, `tool_execution_end` and `turn_end` map to
 * their frames; `agent_end`, `message_start`, `message_end` and
 * `tool_execution_update` change nothing; `agent_before_settle` is not handled.
 * `idle` flips at `agent_start` and `agent_settled`, never at `agent_end` — pi
 * fires `agent_end` between turns of one run, so idle there is a working harness
 * reported as idle. That is the harness read, not a field this file caches.
 *
 * Four rules this file owns:
 *
 * 1. Delta coalescing. `delta.text` is the cumulative assistant text of the
 *    in-flight message, not a chunk: at `batchMs` the latest recomputed text is
 *    sent once per window, and at `batchMs: 0` every update goes out verbatim.
 *    The text is recomputed from `assistantMessageEvent.partial` through
 *    `state.ts`'s text-block rule, so thinking and tool-call deltas are dropped
 *    by construction and the client can always replace, never append — appending
 *    cumulative text is what produces doubled text.
 * 2. Flush ordering. A pending delta batch is flushed before any `turn_start`,
 *    `turn_end`, `tool` or `state` frame, so text never arrives after its turn
 *    closed or before its turn opened, and the flush cancels the armed window so
 *    the delta is not sent twice.
 * 3. Turn-closing fallback. pi skips a `turn_end` it cannot resolve an entry id
 *    for and reports an extension error, so the bridge closes the open turn itself
 *    on the next `turn_start` or `agent_settled`. No entry id exists in that case,
 *    so the closing frame carries `FALLBACK_TURN_ID` and `stopped: null` — there is
 *    no assistant message to read a stop reason from, and inventing one would tell
 *    a client why a turn ended when nothing says.
 * 4. The `user` frame. `message_start` with `role: "user"` is pi's own delivery
 *    point (`agent-session.js:801-803` removes the queued message there before
 *    emitting), and it fires for injected `steer`/`followUp` messages as well as
 *    desk-typed ones, so the frame reports what pi consumed rather than what a
 *    client guesses. The other roles `message_start` fires for — `assistant`
 *    (`:788`) and `toolResult` (`:996`) — emit nothing. `user` frames are
 *    control-plane: never coalesced, never batched, flushed ahead of any pending
 *    delta so they arrive in order.
 *
 * The ten event unions the bridge is allowed to use are typed against `pi.ts`. The
 * rows whose payload types `pi.ts` does not re-export (`session_start`,
 * `model_select`, `thinking_level_select`, `agent_end`, `message_end`,
 * `tool_execution_update`) are mapped by tag with payload-free handlers: pi's
 * `ExtensionHandler<E>` accepts a handler with fewer parameters, and these rows
 * need no payload — each one rebuilds the harness from `ctx` reads. `message_start`
 * carries a payload and is typed against pi's own `MessageStartEvent`. Timers, the
 * clock and the frame sink all arrive as parameters, so a spec drives the whole
 * table with no live pi and no wall-clock wait.
 */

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
import { joinMessageText } from "./state.ts";
import { collapseStopReason } from "./view.ts";
import type { Clock, SetTimer, TimerHandle } from "./deps.ts";
import type { Frame, Harness, ToolState, UserOrigin } from "./wire.ts";

/** pi's assistant stream-event union, taken from pi's own `MessageUpdateEvent`. */
type AssistantStreamEvent = MessageUpdateEvent["assistantMessageEvent"];

/**
 * `turn_end` carries the assistant entry id, and the fallback close has none.
 * An empty id is the documented absence: the client closes the in-flight row it is
 * rendering, because there is no entry to key on, and it can tell a fallback close
 * from a real one by that emptiness.
 */
export const FALLBACK_TURN_ID = "";

/**
 * How many outstanding bridge injections this translator remembers.
 *
 * A chat handoff pi never delivers — aborted, cleared from pi's queue — leaves a
 * record nothing matches. The cap keeps that a fixed cost in pi's heap, dropping
 * the oldest: the record only decides `origin`, so a dropped one can make an
 * injected message read as `local`, and never invents a message.
 */
export const PENDING_INJECTIONS_LIMIT = 32;

/** One bridge injection handed to pi and not yet seen delivered. */
interface Injection {
  readonly text: string;
  /** The `reqId` of the inbound chat that carried it, null when no hub chat did — a desk-typed message answers no Send. */
  readonly reqId: string | null;
}

/** The frame sink: every frame this translator produces goes here, and nowhere else. */
export type EmitFrame = (frame: Frame) => void;

/** Live harness read for a `state` frame: `state.ts`'s builder over live ctx reads. */
export type ReadHarness = () => Harness;

/** What the translator needs from the outside world. */
export interface EventOptions {
  /** Delta batching window; 0 sends every update verbatim, which is the no-coalescing setting. */
  readonly batchMs: number;
  /** Re-announce interval the `announceState` hook is armed with, so the wiring arms what this file reports rather than a local guess. */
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
 * cumulative text is recomputed from `partial` here, never from the chunk. `done`
 * and `error` carry the finished message instead of a partial, and they carry the
 * same content, so the same rule applies to them.
 */
export function cumulativeText(event: AssistantStreamEvent): string {
  const message =
    "partial" in event ? event.partial : "message" in event ? event.message : event.error;
  return joinMessageText(message.content);
}

/** Tool state from pi's own tool execution end: the activity light, with no output text. */
export function toolStateOf(isError: boolean): ToolState {
  return isError ? "error" : "ok";
}

/** The translator handle. Each method is one row of the mapping table, and every row is reachable from a spec. */
export interface EventTranslator {
  /** `session_start` -> `state`: rebuild and re-announce, so a harness row is never stale after a reload. */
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
  /** `ui_prompt_start` -> `state` with `blocked` true: the rail's only signal that the harness is waiting at the desk, where chat queues. */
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
  /** pi `turn_end` -> `turn_end` frame with `id` = `messageEntryId` and `stopped`. */
  turnEnd(event: TurnEndEvent): void;
  /** `agent_end` -> nothing: changes no field, because pi fires it between turns of one run. */
  agentEnd(): void;
  /**
   * `message_start` -> a `user` frame for role `user`, nothing for every other role.
   * pi's delivery point is the frame's source, so the transcript the page renders is
   * what pi says it consumed, not what the page inferred from a Send.
   */
  messageStart(event: MessageStartEvent): void;
  /**
   * Record a bridge injection so its `user` frame can report `origin: "bridge"`.
   *
   * The wiring calls this at the handoff of an inbound chat, with the `reqId` the hub
   * forwarded. The record lives until pi delivers that exact text, and a match
   * consumes it: an injection pi never delivers is a cost in pi's heap, capped, and
   * dropping the oldest makes an injected message read as `local` and never invents
   * one.
   */
  noteInjection(text: string, reqId?: string): void;
  /** `message_end` -> nothing: `turn_end` covers it. */
  messageEnd(): void;
  /** `tool_execution_update` -> nothing: partial tool output is not exposed. */
  toolUpdate(): void;
  /** The every-`keepaliveMs` `state` re-announce hook: it reads live, so a value pi changed with no event self-heals on the next tick. */
  announceState(): void;
  /** Dialog state as this translator last read it. pi exposes no read for it, so this flag is its only source, and a missed `ui_prompt_end` leaves a harness reading blocked. */
  readonly blocked: boolean;
  /** True while a turn is open and has not been closed by a `turn_end`. */
  readonly turnOpen: boolean;
  /** The re-announce interval this translator reports to the wiring, so the wiring arms the configured interval. */
  readonly keepaliveMs: number;
  /** Detach: cancel any pending batch. No frame is emitted. */
  close(): void;
}

/**
 * Build the translator. All state it keeps is stream state — the open turn, the
 * pending delta batch and the dialog flag — because `state` frames carry live
 * reads and `history` reads entries, never cached values, so a client's view of a
 * harness is what pi is at the moment of the read.
 */
export function createTranslator(options: EventOptions): EventTranslator {
  let blocked = false;
  let turnOpen = false;
  let pendingText: string | null = null;
  let batchTimer: TimerHandle | null = null;
  /** Injections handed to pi, oldest first: the `origin` and `reqId` source, and the only thing that can say a message came from the bridge. */
  const injections: Injection[] = [];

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
    // No delta may land after the state frame it belongs beside, so every
    // state-changing row flushes the pending batch first.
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
    // A fallback close has no assistant message in front of it, so no stop reason:
    // the frame carries `stopped: null` and says nothing about why the turn ended,
    // which is the honest answer when nothing recorded one.
    options.emit({ type: "turn_end", at, id: FALLBACK_TURN_ID, stopped: null });
  };

  /**
   * Consume the outstanding injection that names this text, if any.
   *
   * The match is on the text pi consumed, which is the text pi itself put in front
   * of `message_start`. A match is removed, so a later identical desk-typed message
   * reports `local`.
   */
  const takeInjection = (text: string): Injection | null => {
    const index = injections.findIndex((injection) => injection.text === text);
    if (index < 0) return null;
    const found = injections[index];
    injections.splice(index, 1);
    return found ?? null;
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
      // A run that ends without a `turn_end` is closed here, before the idle state
      // frame that reports the run finished, so a client never sees an open turn
      // beside an idle harness.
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
      const message = event.message;
      // `stopped` is the assistant message's `stopReason` under view.ts's collapse
      // rule — the same function history reads, so the live stream and a history row
      // report one outcome for one turn, and a client that sees them differ has found
      // a bug in this file.
      const stopped = message.role === "assistant" ? collapseStopReason(message) : null;
      options.emit({ type: "turn_end", at: options.now(), id: event.messageEntryId, stopped });
    },
    agentEnd(): void {},
    messageStart(event: MessageStartEvent): void {
      const message = event.message;
      // pi fires `message_start` for `assistant` and `toolResult` as well: only the
      // user role is conversation, so the other two produce no frame and no
      // transcript row on the page.
      if (message.role !== "user") return;
      const text = joinMessageText(message.content);
      const injection = takeInjection(text);
      const origin: UserOrigin = injection === null ? "local" : "bridge";
      // Control-plane, in order, ahead of any delta: the same flush rule as the
      // control frames, and no batching window of its own, so a tab sees its own Send
      // land before the reply text continues rather than merged into it.
      controlFrame({
        type: "user",
        at: options.now(),
        text,
        origin,
        ...(injection?.reqId === undefined || injection.reqId === null
          ? {}
          : { reqId: injection.reqId }),
      });
    },
    noteInjection(text: string, reqId?: string): void {
      injections.push({ text, reqId: reqId ?? null });
      if (injections.length > PENDING_INJECTIONS_LIMIT) injections.shift();
    },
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
      injections.length = 0;
    },
  };
}
