/**
 * The pi-to-go wire contract: the protocol, and nothing else.
 *
 * Imported by the bridge and by the api-hub alike (pi-to-go.md §9 shared-code
 * rule). It contains no pi import of any kind (§8 rule 1), so a pi event rename
 * cannot reach a client, and no `enum` (§8 rule 7), because Node's type
 * stripping cannot transform one — every closed set here is a string literal
 * union. Relative imports into this file carry an explicit `.ts` extension
 * (§8 rule 8).
 */

/** Protocol tag. Registration is refused when a bridge reports anything else. */
export const PROTOCOL = "2";

/** State of one tool row. `running` until `tool_execution_end` lands. */
export type ToolState = "running" | "ok" | "error";

/** One tool row of a turn: an activity light, never tool output (§1). */
export interface ToolRow {
  toolCallId: string;
  name: string;
  state: ToolState;
}

/**
 * Why a turn ended. pi's `StopReason` has seven values; `length`, `toolUse`,
 * `deferred` and `pending` collapse to null, so a normal tool-use turn ending is
 * null and not a pseudo-outcome (§3). The same union is the `turn_end` frame's
 * `stopped` and the history row's `stopped` (§3, C11 ruling 3).
 */
export type Stopped = "stop" | "aborted" | "error" | null;

/**
 * Where a `user` frame's message came from (C11 ruling 2). `bridge` is a chat the
 * bridge injected; `local` is a message typed at the desk. The frame carries no
 * `kind`: delivery kind is the inbound chat's field, not a transcript fact.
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
 * One live harness — one pi process, one session (§2). `model`, `thinking` and
 * `blocked` are nullable because `ctx.model` is `Model | undefined` and
 * `ctx.thinkingLevel` is optional (§3).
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

/** One settled turn: one assistant message and its tool executions (§3). */
export interface Turn {
  /** Assistant session entry id, unique per row. */
  id: string;
  /** Epoch ms; history rows convert from the ISO session-entry timestamp. */
  at: number;
  /** Empty on continuation rows (§3). */
  userText: string;
  assistantText: string;
  tools: ToolRow[];
  stopped: Stopped;
}

// --- Frames (§3). Every frame carries `at`, epoch ms. ---

export interface StateFrame {
  type: "state";
  at: number;
  payload: Harness;
}

export interface TurnStartFrame {
  type: "turn_start";
  at: number;
}

/** `text` is the cumulative assistant text of the in-flight message, not a chunk. */
export interface DeltaFrame {
  type: "delta";
  at: number;
  text: string;
}

export interface TurnEndFrame {
  type: "turn_end";
  at: number;
  id: string;
  /** Why the turn ended, from the assistant message's `stopReason` (C11 ruling 3). */
  stopped: Stopped;
}

/**
 * One user message pi consumed (§3, C11 ruling 1-2).
 *
 * `text` is the message's text blocks under the same text-block rule the assistant
 * text uses (§6). `origin` says whether the bridge injected it, and `reqId` is
 * present only for an injection that came from an inbound chat the hub forwarded,
 * so a tab knows this frame answers its own Send. A `user` frame is control-plane:
 * never coalesced, never batched, delivered ahead of any `delta` of its turn.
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

/** api-hub-generated only: the bridge never sends a keepalive frame (§3). */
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

// --- Bridge -> api-hub (§3, The bridge channel). JSONL, one message per line. ---

export interface RegisterMessage {
  type: "register";
  id: string;
  pid: number;
  cwd: string;
  protocol: string;
  /** Carried at register so a published row is never empty (§3). */
  harness: Harness;
  reqId: string;
}

/**
 * Live harness state, re-announced for every harness on each keepalive tick.
 * `drops` is the bridge's outbound-queue drop counter, carried on every `state`
 * message: §5's second drop point reaching `/api/health`, where the hub reports
 * one summed `drops` — its own SSE counter plus the sum of the counts the
 * bridges report.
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

/** The bridge's `user` line: the same fields as the frame it becomes (§3, C11). */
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

// --- api-hub -> bridge (§3, The bridge channel). ---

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
 * because `type` is the tag field on every message of this channel and one
 * field cannot be both (§3). The client-facing HTTP body keeps its `type`
 * field; the hub maps `type` to `kind` when it forwards.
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

// --- HTTP command shapes (§3, Objects). ---

/** Delivery kind accepted from the client. */
export type ChatType = "auto" | "steer" | "followUp";

/**
 * POST /api/harness/<id>/chat body. §3's absence-defaults/presence-validates
 * rule: a body with no `type` field defaults to `"auto"`, and a `type` that is
 * present and is not one of the three accepted values is `invalid_command`. The
 * default is materialized by the hub's guard before it forwards, so the chat
 * line the bridge receives always carries a concrete `kind`.
 */
export interface ChatRequestBody {
  type?: ChatType;
  message: string;
}

/** `{ok:true}` is the handoff and nothing more (§3). */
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
 * `busy` and `bridge_error` stay declared protocol codes the bridge never
 * emits, because no API path reports a delivery failure (§3).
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

/** Narrow a parsed JSONL line by its tag. Runtime checks stay this small (§8 rule 3). */
export function frameTag(line: Frame): FrameType {
  return line.type;
}

/** Origin membership check, so the hub validates a `user` line against one source (§8 rule 3). */
export function isUserOrigin(value: unknown): value is UserOrigin {
  return typeof value === "string" && USER_ORIGINS.includes(value as UserOrigin);
}

/**
 * Validate a bridge `user` line into the frame a client stream may carry, null when
 * it cannot be used (§8 rule 3, C11).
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
    // `reqId` answers a Send, and only a bridge injection answers one (C11 ruling 1).
    if (typeof line.reqId !== "string" || line.origin !== "bridge") return null;
    frame.reqId = line.reqId;
  }
  return frame;
}
