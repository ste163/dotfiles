/**
 * The pi-to-go wire contract: the protocol, and nothing else.
 *
 * Imported by the bridge and by the api-hub alike: it is the one module both
 * sides are allowed to share. It contains no pi import of any kind, so a pi
 * event rename cannot reach a client, and no `enum`, because Node's type
 * stripping cannot transform one — every closed set here is a string literal
 * union. Relative imports into this file carry an explicit `.ts` extension.
 */

/** Protocol tag. Registration is refused when a bridge reports anything else. */
export const PROTOCOL = "2";

/** State of one tool row. `running` until `tool_execution_end` lands. */
export type ToolState = "running" | "ok" | "error";

/** One tool row of a turn: an activity light, never tool output. */
export interface ToolRow {
  toolCallId: string;
  name: string;
  state: ToolState;
}

/**
 * Why a turn ended. pi's `StopReason` has seven values; `length`, `toolUse`,
 * `deferred` and `pending` collapse to null, so a normal tool-use turn ending is
 * null and not a pseudo-outcome. The same union is the `turn_end` frame's
 * `stopped` and the history row's `stopped`, so the live stream and history
 * report one outcome for one turn.
 */
export type Stopped = "stop" | "aborted" | "error" | null;

/**
 * Where a `user` frame's message came from. `bridge` is a chat the bridge
 * injected; `local` is a message typed at the desk. The frame carries no `kind`:
 * delivery kind is the inbound chat's field, not a transcript fact, so a client
 * that renders it from the frame is rendering something the transcript never said.
 */
export type UserOrigin = "bridge" | "local";

/** Every origin a `user` frame may carry. */
export const USER_ORIGINS: readonly UserOrigin[] = ["bridge", "local"];

/** `{ provider, id }` of the harness's model, null when none is selected. */
export interface HarnessModel {
  provider: string;
  id: string;
}

/**
 * One live harness — one pi process, one session. `model`, `thinking` and
 * `blocked` are nullable because `ctx.model` is `Model | undefined` and
 * `ctx.thinkingLevel` is optional: a client must tolerate null, not assume a
 * harness always has a model.
 */
export interface Harness {
  /** Six hex characters from the bridge, stable for the pi process lifetime. */
  id: string;
  cwd: string;
  model: HarnessModel | null;
  thinking: string | null;
  idle: boolean;
  pending: boolean;
  blocked: boolean;
}

/** One settled turn: one assistant message and its tool executions. */
export interface Turn {
  /** Assistant session entry id, unique per row. */
  id: string;
  /** Epoch ms; history rows convert from the ISO session-entry timestamp. */
  at: number;
  /** Empty on continuation rows: only the first row of a chain names the prompt. */
  userText: string;
  assistantText: string;
  tools: ToolRow[];
  stopped: Stopped;
}

// --- Frames. Every frame carries `at`, epoch ms. ---

export interface StateFrame {
  type: "state";
  at: number;
  payload: Harness;
}

export interface TurnStartFrame {
  type: "turn_start";
  at: number;
}

/** `text` is the cumulative assistant text of the in-flight message, not a chunk, so a client replaces the open turn's text and never appends. */
export interface DeltaFrame {
  type: "delta";
  at: number;
  text: string;
}

export interface TurnEndFrame {
  type: "turn_end";
  at: number;
  id: string;
  /** Why the turn ended, from the assistant message's `stopReason`. */
  stopped: Stopped;
}

/**
 * One user message pi consumed, reported at pi's own delivery point.
 *
 * `text` is the message's text blocks under the same text-block rule the assistant
 * text uses, so stream and history spell the same message identically. `origin`
 * says whether the bridge injected it, and `reqId` is present only for an
 * injection that came from an inbound chat the hub forwarded, so a tab knows this
 * frame answers its own Send. A `user` frame is control-plane: never coalesced,
 * never batched, delivered ahead of any `delta` of its turn.
 */
export interface UserFrame {
  type: "user";
  at: number;
  text: string;
  origin: UserOrigin;
  reqId?: string;
}

export interface ToolFrame {
  type: "tool";
  at: number;
  toolCallId: string;
  name: string;
  state: ToolState;
}

/** api-hub-generated only: the hub's ticker is the only keepalive source, and a bridge never sends one. */
export interface KeepaliveFrame {
  type: "keepalive";
  at: number;
}

export type Frame =
  | StateFrame
  | TurnStartFrame
  | DeltaFrame
  | TurnEndFrame
  | ToolFrame
  | KeepaliveFrame
  | UserFrame;

/** Every frame tag the client can receive. */
export type FrameType = Frame["type"];

// --- Bridge -> api-hub. JSONL, one message per line. ---

export interface RegisterMessage {
  type: "register";
  id: string;
  pid: number;
  cwd: string;
  protocol: string;
  /** Carried at register so a published row is never empty. */
  harness: Harness;
  reqId: string;
}

/**
 * Live harness state, re-announced for every harness on each keepalive tick.
 * `drops` is the bridge's outbound-queue drop counter, carried on every `state`
 * message so the bridge's own drops reach `/api/health`: the hub reports one
 * summed `drops` — its own SSE counter plus the sum of the counts the bridges
 * report. A client sees every frame the system discarded, not just its own.
 */
export interface StateMessage {
  type: "state";
  harness: Harness;
  drops: number;
}

export interface TurnStartMessage {
  type: "turn_start";
  at: number;
}

export interface DeltaMessage {
  type: "delta";
  at: number;
  text: string;
}

export interface ToolMessage {
  type: "tool";
  at: number;
  toolCallId: string;
  name: string;
  state: ToolState;
}

export interface TurnEndMessage {
  type: "turn_end";
  at: number;
  id: string;
  stopped: Stopped;
}

/** The bridge's `user` line: the same fields as the frame it becomes. */
export interface UserMessage {
  type: "user";
  at: number;
  text: string;
  origin: UserOrigin;
  reqId?: string;
}

export interface ReplyOk {
  type: "reply";
  reqId: string;
  ok: true;
  data: unknown;
}

export interface ReplyFailed {
  type: "reply";
  reqId: string;
  ok: false;
  error: string;
}

export type BridgeReply = ReplyOk | ReplyFailed;

export type BridgeToHub =
  | RegisterMessage
  | StateMessage
  | TurnStartMessage
  | DeltaMessage
  | ToolMessage
  | TurnEndMessage
  | UserMessage
  | BridgeReply;

/** Every bridge->hub line tag. */
export type BridgeToHubType = BridgeToHub["type"];

// --- api-hub -> bridge. ---

/** Carries the addresses the hub actually bound; the bridge renders these. */
export interface WelcomeMessage {
  type: "welcome";
  protocol: string;
  bindAddress: string;
  advertisedName: string;
}

export interface HistoryRequest {
  type: "history";
  reqId: string;
}

/**
 * A chat forward. The line tag is `chat`; the delivery kind rides in `kind`,
 * because `type` is the tag field on every message of this channel and one field
 * cannot be both. The client-facing HTTP body keeps its `type` field; the hub
 * maps `type` to `kind` when it forwards. A bridge that reads `type` for the
 * delivery kind is reading the tag.
 */
export interface ChatMessage {
  type: "chat";
  reqId: string;
  kind: ChatType;
  message: string;
}

export interface AbortRequest {
  type: "abort";
  reqId: string;
}

/** Live client count for one bridge: pushed on subscribe and unsubscribe. */
export interface ClientsMessage {
  type: "clients";
  count: number;
}

export type HubToBridge =
  | WelcomeMessage
  | HistoryRequest
  | ChatMessage
  | AbortRequest
  | ClientsMessage;

/** Every hub->bridge line tag. */
export type HubToBridgeType = HubToBridge["type"];

// --- HTTP command shapes. ---

/** Delivery kind accepted from the client. */
export type ChatType = "auto" | "steer" | "followUp";

/**
 * POST /api/harness/<id>/chat body. Absence defaults, presence validates: a body
 * with no `type` field gets `"auto"`, and a `type` that is present and is not one
 * of the three accepted values is `invalid_command` — the hub never guesses an
 * intent. The default is materialized by the hub's guard before it forwards, so
 * the chat line the bridge receives always carries a concrete `kind`.
 */
export interface ChatRequestBody {
  type?: ChatType;
  message: string;
}

/** `{ok:true}` is the handoff and nothing more: it says pi accepted the message, not that the run succeeded. */
export interface CommandOk {
  ok: true;
}

export interface CommandFailed {
  ok: false;
  code: ErrorCode;
  error: string;
}

export type CommandResult = CommandOk | CommandFailed;

/**
 * `busy` and `bridge_error` stay declared protocol codes the bridge never emits:
 * `busy` because steering is queued-only and the bridge has no full queue to
 * report, `bridge_error` because it names the hub's view of a bridge, not the
 * bridge's view of itself. A client that branches on `busy` is branching on a
 * code no server can send.
 */
export type ErrorCode = "not_found" | "invalid_command" | "busy" | "bridge_error" | "timeout";

/** GET /api/harnesses. */
export interface HarnessesResponse {
  protocol: string;
  harnesses: Harness[];
}

/** GET /api/harness/<id>/history: settled turns only, newest last. */
export interface HistoryResponse {
  protocol: string;
  turns: Turn[];
}

/** GET /api/health. */
export interface HealthResponse {
  protocol: string;
  uptime: number;
  bindAddress: string;
  advertisedName: string;
  bridges: number;
  clients: number;
  drops: number;
}

/** Narrow a parsed JSONL line by its tag. Runtime checks stay this small: the wire is validated by tag, never by deep structural inspection. */
export function frameTag(line: Frame): FrameType {
  return line.type;
}

/** Origin membership check, so the hub validates a `user` line against one declared list and nowhere else. */
export function isUserOrigin(value: unknown): value is UserOrigin {
  return typeof value === "string" && USER_ORIGINS.includes(value as UserOrigin);
}

/**
 * Validate a bridge `user` line into the frame a client stream may carry, null when
 * it cannot be used.
 *
 * The hub forwards `user` frames untouched — no coalescing, no re-stamping — so
 * validation is the only thing it does to them. A line whose `at` is not a finite
 * number, whose `text` is not a string, whose `origin` is not one of the two, or
 * that carries a `reqId` from a non-bridge origin, names no frame and goes nowhere.
 */
export function userFrameOf(line: UserMessage): UserFrame | null {
  if (line.type !== "user") return null;
  if (typeof line.at !== "number" || !Number.isFinite(line.at)) return null;
  if (typeof line.text !== "string") return null;
  if (!isUserOrigin(line.origin)) return null;
  const frame: UserFrame = { type: "user", at: line.at, text: line.text, origin: line.origin };
  if (line.reqId !== undefined) {
    // `reqId` answers a Send, and only a bridge injection answers one, so a `local` origin carrying one is a line that cannot be believed.
    if (typeof line.reqId !== "string" || line.origin !== "bridge") return null;
    frame.reqId = line.reqId;
  }
  return frame;
}
