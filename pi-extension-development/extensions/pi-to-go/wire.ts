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
export const PROTOCOL = "1";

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
 * null and not a pseudo-outcome (§3).
 */
export type Stopped = "stop" | "aborted" | "error" | null;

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
  | KeepaliveFrame;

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
