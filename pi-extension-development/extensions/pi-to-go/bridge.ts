/**
 * The bridge's api-hub client: JSONL over the unix socket, one message per line,
 * every message carrying `type` (pi-to-go.md §3 "The bridge channel", §6).
 *
 * Responsibilities, exactly as §6 lists them:
 *
 * - connect, and register carrying the first harness object, so a published row
 *   is never empty; re-register on every new connection after an api-hub restart;
 * - render the addresses the hub reports in `welcome`, never a local config guess
 *   — a `bindHost` override makes a guess wrong (§3);
 * - queue outbound lines capped at `sseQueueFrames`, drop-oldest, counted: a
 *   wedged hub costs the bridge frames, not memory, and the count reaches
 *   `/api/health` through the `drops` field of every `state` line. Every line
 *   goes through that queue, and the queue is written until the socket's `write`
 *   answers `false`; nothing more is written until the socket's `drain` event
 *   says its buffer emptied (§5).
 * - put `register` first on every connection: it is the control line the hub
 *   requires before it accepts any other line from a socket, so it is written
 *   straight to the live socket at connect, and a write the socket refuses is
 *   re-queued at the front so it is the first line out when the socket accepts
 *   again — the backlog never overtakes it (§3). `registered` reports delivery:
 *   it is true once a socket has accepted the register write, and a refused write
 *   leaves it false until the resumed write is accepted (§3).
 * - answer every forwarded request with a `reply` that echoes the `reqId` the hub
 *   forwarded, on the same connection the request arrived on (C2.2's correlation
 *   contract: the hub keys correlation by bridge id plus `reqId`);
 * - `chat` through the injected pi handle's `sendUserMessage`, with `deliverAs`
 *   mapped from the wire `kind` and always answering `{ ok: true }` — a handoff,
 *   never a delivery report (§4) — noting the injection at the handoff so the
 *   `user` frame pi's `message_start` produces can report `origin` and `reqId` (C11);
 * - `abort` through the injected ctx handle's `abort()`, and `history` from
 *   `view.buildTurns` over the injected entries (§3, §6);
 * - reconnect on the retry tick, and on shutdown close the connection and never
 *   kill the api-hub (§2). A dial destroys the socket it replaces, and every
 *   handler ignores a socket the bridge no longer holds, so a stale socket's late
 *   close or error never marks the live connection disconnected, arms a retry, or
 *   dials a third socket (§2, §6).
 *
 * The bridge never sends `keepalive` (§3): that tag is api-hub-generated, and
 * `sendFrame` drops it. The bridge never invents a protocol code: `bridge_error`
 * is the hub's mapping of an `ok: false` answer, and a bridge that cannot serve
 * answers `{ reqId, ok: false, error }` with a plain string.
 *
 * pi and ctx arrive as injected handles, session entries as an injected array,
 * and the socket, clock, timer, spawn and notify seams come from `deps.ts`, so
 * every behaviour here is specced with no pi runtime, no socket, no clock wait
 * and no disk (§11).
 */

import type { PiToGoConfig } from "./config.ts";
import type { BridgeSocket, PiToGoDeps, TimerHandle } from "./deps.ts";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "./pi.ts";
import { buildTurns } from "./view.ts";
import {
  type BridgeReply,
  type BridgeToHub,
  type ChatType,
  type Frame,
  type Harness,
  type HubToBridge,
} from "./wire.ts";

/** `deliverAs` values pi accepts on `sendUserMessage` (§4). */
export type DeliverAs = "steer" | "followUp";

/**
 * The delivery seam: the fields of `pi.sendUserMessage` this project uses.
 * `chatHandleFromApi` is the compile-time binding that keeps it pi-shaped.
 */
export interface PiChatHandle {
  sendUserMessage(content: string, options: { deliverAs: DeliverAs }): void;
}

/** The abort seam: `ctx.abort()` (§3 "Requests that forward to a bridge"). */
export type PiAbortHandle = Pick<ExtensionContext, "abort">;

/**
 * Compile-time conformance: pi's own API satisfies the chat seam, so a pi change
 * to `sendUserMessage` breaks here at compile time (§8 rules 1 and 2).
 */
export function chatHandleFromApi(api: ExtensionAPI): PiChatHandle {
  return api;
}

/**
 * `auto` is always delivered as `steer` — pi re-checks streaming internally, so
 * no check-then-call race can lose the message; `steer` and `followUp` pass
 * through (§4). The kind is derived from the wire line and never accepted from
 * the client.
 */
export const DELIVER_AS: Record<ChatType, DeliverAs> = {
  auto: "steer",
  steer: "steer",
  followUp: "followUp",
};

/** Map the wire delivery kind to pi's `deliverAs` (§4). */
export function deliverAsFor(kind: ChatType): DeliverAs {
  return DELIVER_AS[kind];
}

/** `reqId` carried on `register`; the hub never forwards a request with this id. */
export const REGISTER_REQ_ID = "register";

/**
 * The queue's prefix of the register line, so the queue can tell when a register
 * it was holding has been accepted: that is the point `registered` reports (§3).
 * `JSON.stringify` emits the register object's keys in this order, so the line
 * this file writes always starts with it.
 */
const REGISTER_LINE_PREFIX = '{"type":"register"';

/** The addresses the hub reported in `welcome`, rendered as §2 renders them. */
export interface BridgeAddresses {
  /** `host:port` of the address the hub actually bound. */
  readonly bindAddress: string;
  /** The advertised `.local` name the hub publishes — the primary address. */
  readonly advertisedName: string;
  /** The URL the owner bookmarks: the advertised name, never a local guess. */
  readonly url: string;
}

/** Everything a bridge instance needs from the outside. */
export interface BridgeOptions {
  /** Resolved config: protocol tag, socket path, queue cap, retry tick, history cap. */
  readonly config: PiToGoConfig;
  /** This harness's six hex characters, stable for the process lifetime (§2). */
  readonly id: string;
  /** `process.pid`, injected so a spec is deterministic. */
  readonly pid: number;
  /** Live harness reads, used for the first harness at register (§6). */
  readonly harness: Harness;
  /** Delivery handle: pi's `sendUserMessage`. */
  readonly chat: PiChatHandle;
  /** Abort handle: ctx's `abort`. */
  readonly abort: PiAbortHandle;
  /** Session branch reader: `ctx.sessionManager.getBranch()` (§6). */
  readonly entries: () => readonly SessionEntry[];
  /** Stream state reader for a `state` frame's harness payload. */
  readonly readHarness: () => Harness;
  /**
   * Note a bridge injection at the handoff of an inbound chat (C11 rulings 1-2).
   *
   * The bridge knows only what it handed to pi; the wiring owns the bookkeeping that
   * turns it into a `user` frame's `origin` and `reqId`, because the frame's source is
   * pi's own `message_start`, not this call (§3 mapping table). Optional: a bridge
   * built without it — a spec, a future caller — reports every message it delivers as
   * `local` and invents nothing.
   */
  readonly noteInjection?: (text: string, reqId?: string) => void;
}

/** The bridge handle. Every member is specced; nothing needs a live pi. */
export interface Bridge {
  /** Open the connection. A successful connect cancels the hub's grace window (§2). */
  connect(): void;
  /**
   * `session_shutdown`: close the connection and stop retrying. The api-hub is
   * never killed (§2, §6).
   */
  close(): void;
  /** Send one stream frame on the bridge channel. `keepalive` is never sent (§3). */
  sendFrame(frame: Frame): void;
  /** Send a `state` line carrying the live harness and this bridge's drop count (§3). */
  sendState(): void;
  /** Process one received JSONL line. */
  feed(line: string): void;
  /** Addresses reported by the hub's `welcome`, null until one arrives (§3). */
  readonly addresses: BridgeAddresses | null;
  /** Frames dropped by the outbound queue cap, reported in every `state` line (§3). */
  readonly drops: number;
  /** Lines waiting for a live socket. */
  readonly queued: number;
  readonly connected: boolean;
  /** True once a socket has accepted the `register` write on the current connection (§3). */
  readonly registered: boolean;
  /** Per-harness client count the hub pushed (§6). */
  readonly clients: number;
}

/**
 * Parse one received JSONL line into a hub->bridge message, null when it is not
 * one. The runtime check stays as small as §8 rule 3 asks for: a JSON object with
 * a string `type`.
 */
function parseHubLine(line: string): HubToBridge | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const type: unknown = (parsed as { type?: unknown }).type;
  return typeof type === "string" ? (parsed as HubToBridge) : null;
}

/**
 * Build the bridge over its deps seams. Nothing is opened at construction:
 * `connect()` is the first call that touches a socket (§11).
 */
export function createBridge(deps: PiToGoDeps, options: BridgeOptions): Bridge {
  const { config } = options;
  const { sseQueueFrames } = config;

  let socket: BridgeSocket | null = null;
  let connected = false;
  let registered = false;
  let closed = false;
  /** The socket answered `false` and has not answered `drain` since (§5). */
  let inFlight = false;
  let drops = 0;
  let clients = 0;
  let addresses: BridgeAddresses | null = null;
  let retryTimer: TimerHandle | null = null;
  let fragment = "";
  const queue: string[] = [];

  const writeLine = (message: BridgeToHub | HubToBridge | BridgeReply): void => {
    const line = `${JSON.stringify(message)}\n`;
    // Every line goes through the bounded queue: the queue is the only place a
    // line lives, so a wedged hub costs the bridge frames, never memory, and a
    // socket that answered `false` is written to again only on `drain` (§3, §5).
    queue.push(line);
    if (queue.length > sseQueueFrames) {
      queue.shift();
      drops += 1;
    }
    drain();
  };

  const drain = (): void => {
    // No live socket: the queue holds what it holds, and the cap bounds it (§3).
    if (socket === null || !connected) return;
    // Stalled: the last write answered `false`, so the remainder waits for the
    // socket's own `drain` event instead of piling into Node's send buffer (§5).
    if (inFlight) return;
    while (queue.length > 0) {
      const line = queue.shift();
      if (line === undefined) return;
      if (!socket.write(line)) {
        // The line is handed off (Node buffers it); everything after it stays in
        // the bounded queue until `drain` says the buffer emptied (§5).
        inFlight = true;
        return;
      }
      if (line.startsWith(REGISTER_LINE_PREFIX)) {
        // A register the queue was holding has just been accepted: the harness is
        // published from this point, and not before (§3).
        registered = true;
      }
    }
  };

  const register = (): void => {
    const first: Harness = options.harness;
    const line = `${JSON.stringify({
      type: "register",
      id: options.id,
      pid: options.pid,
      cwd: first.cwd,
      protocol: config.protocol,
      harness: first,
      reqId: REGISTER_REQ_ID,
    })}\n`;
    const sock = socket;
    if (sock === null || !connected) {
      // Not dialled: the line waits at the front of the queue for the connect (§3).
      // Nothing has been handed to a socket, so the harness is not registered.
      queue.unshift(line);
      return;
    }
    // Register is the control line the hub requires before it accepts any other
    // line from a socket, so on a fresh connection it goes straight to the socket
    // and never behind a backlog. A write the socket refuses comes back to the
    // front of the queue, so the first line the hub is handed once the socket
    // accepts is register again, with the backlog behind it (§3).
    if (!sock.write(line)) {
      // Past the high-water mark: the verdict says stop writing, the register line
      // re-queues at the front, and the socket's `drain` resumes the queue (§5).
      // The socket refused the write, so the register is not delivered and
      // `registered` stays false until the resumed write is accepted (§3).
      inFlight = true;
      queue.unshift(line);
      drain();
      return;
    }
    // The socket accepted the register write: that is what `registered` reports (§3).
    registered = true;
    drain();
  };

  const replyOk = (reqId: string, data: unknown): void => {
    writeLine({ type: "reply", reqId, ok: true, data });
  };

  const replyFailed = (reqId: string, error: string): void => {
    // `{ reqId, ok: false, error }` with a plain string: the hub carries it to the
    // client verbatim at 502 `bridge_error` (C2.1). No protocol code is invented here.
    writeLine({ type: "reply", reqId, ok: false, error });
  };

  const handleChat = (line: HubToBridge & { type: "chat" }): void => {
    if (typeof line.message !== "string") {
      replyFailed(line.reqId, "chat message must be a string");
      return;
    }
    const kind: ChatType = line.kind;
    try {
      // A handoff, not an enqueue and not a delivery: every accepted chat answers
      // `{ ok: true }` and `busy` is never emitted (§4).
      options.chat.sendUserMessage(line.message, { deliverAs: deliverAsFor(kind) });
    } catch (error) {
      replyFailed(line.reqId, `sendUserMessage refused the handoff: ${String(error)}`);
      return;
    }
    // The handoff is the bridge's only knowledge that this text is its own, so this is
    // where the injection is noted: the `user` frame pi's `message_start` produces then
    // reports `origin: "bridge"` with this `reqId` (C11 ruling 1).
    options.noteInjection?.(line.message, line.reqId);
    replyOk(line.reqId, { ok: true });
  };

  const handleHistory = (reqId: string): void => {
    try {
      const turns = buildTurns([...options.entries()], {
        historyTurns: config.historyTurns,
        viewTailChars: config.viewTailChars,
        fallbackAt: deps.now(),
      });
      // A `history` answer without a `turns` array is a 502 at the hub, never an
      // empty list, so the array is always present (C2.1).
      replyOk(reqId, { protocol: config.protocol, turns });
    } catch (error) {
      replyFailed(reqId, `history read failed: ${String(error)}`);
    }
  };

  const handleLine = (line: HubToBridge): void => {
    switch (line.type) {
      case "welcome": {
        // The hub's own addresses beat every local config guess (§3).
        addresses = {
          bindAddress: line.bindAddress,
          advertisedName: line.advertisedName,
          url: `http://${line.advertisedName}:${String(config.port)}`,
        };
        return;
      }
      case "clients": {
        clients = line.count;
        return;
      }
      case "history": {
        handleHistory(line.reqId);
        return;
      }
      case "chat": {
        handleChat(line);
        return;
      }
      case "abort": {
        options.abort.abort();
        replyOk(line.reqId, { ok: true });
        return;
      }
    }
  };

  /**
   * Turn one stream frame into one bridge line. A `state` line carries this
   * bridge's current drop count, and `keepalive` is hub-generated so it produces
   * no line at all (§3).
   */
  const lineForFrame = (frame: Frame): BridgeToHub | null => {
    switch (frame.type) {
      case "state":
        return { type: "state", harness: frame.payload, drops };
      case "turn_start":
        return { type: "turn_start", at: frame.at };
      case "delta":
        return { type: "delta", at: frame.at, text: frame.text };
      case "tool":
        return {
          type: "tool",
          at: frame.at,
          toolCallId: frame.toolCallId,
          name: frame.name,
          state: frame.state,
        };
      case "turn_end":
        return { type: "turn_end", at: frame.at, id: frame.id, stopped: frame.stopped };
      case "user":
        // Control-plane, on the same queue and backpressure rules as every other line:
        // never coalesced, never batched, and carrying its own `reqId` when it has one
        // (§3, §5, C11).
        return frame.reqId === undefined
          ? { type: "user", at: frame.at, text: frame.text, origin: frame.origin }
          : {
              type: "user",
              at: frame.at,
              text: frame.text,
              origin: frame.origin,
              reqId: frame.reqId,
            };
      case "keepalive":
        // The bridge never sends a keepalive; the hub's single ticker is its only source.
        return null;
    }
  };

  const attach = (sock: BridgeSocket): void => {
    /** A news event from a socket the bridge no longer holds belongs to a dead connection (§2). */
    const current = (): boolean => sock === socket;
    sock.onConnect(() => {
      if (closed || !current()) return;
      connected = true;
      // A fresh socket has a fresh buffer (§5).
      inFlight = false;
      register();
    });
    // The socket's own cue that its buffer emptied: the queue resumes here and
    // nowhere else (§5).
    sock.onDrain(() => {
      if (!current()) return;
      inFlight = false;
      drain();
    });
    sock.onData((chunk: Buffer) => {
      if (!current()) return;
      fragment += chunk.toString("utf8");
      const lines = fragment.split("\n");
      fragment = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() === "") continue;
        const message = parseHubLine(line);
        if (message !== null) handleLine(message);
      }
    });
    // A stale socket's close or error is news about a connection that is already
    // gone: it never marks the live connection disconnected, never arms a retry,
    // and never dials a third socket (§2, §6).
    sock.onClose(() => {
      if (!current()) return;
      reconnect();
    });
    sock.onError(() => {
      if (!current()) return;
      reconnect();
    });
  };

  const reconnect = (): void => {
    connected = false;
    registered = false;
    if (closed || retryTimer !== null) return;
    // Reconnect on the retry tick: the same path a first connect takes, so the
    // bridge re-registers after an api-hub restart (§2, §6).
    retryTimer = deps.setTimer(config.retryMs, () => {
      retryTimer = null;
      if (!closed) bridge.connect();
    });
  };

  const bridge: Bridge = {
    connect(): void {
      if (closed) return;
      connected = false;
      registered = false;
      inFlight = false;
      fragment = "";
      // The socket this dial replaces is destroyed before the new one is opened, so
      // it can never deliver a late close or error the bridge would act on (§2).
      const previous = socket;
      if (previous !== null) previous.destroy();
      socket = deps.connectSocket(config.socketPath);
      attach(socket);
    },
    close(): void {
      closed = true;
      if (retryTimer !== null) {
        retryTimer.cancel();
        retryTimer = null;
      }
      connected = false;
      registered = false;
      inFlight = false;
      queue.length = 0;
      // Closing this bridge's connection only. The extension never kills the
      // api-hub (§2, §6), and this file holds no child handle to kill with.
      if (socket !== null) socket.destroy();
      socket = null;
    },
    sendFrame(frame: Frame): void {
      const line = lineForFrame(frame);
      if (line === null) return;
      writeLine(line);
    },
    sendState(): void {
      writeLine({ type: "state", harness: options.readHarness(), drops });
    },
    feed(line: string): void {
      const message = parseHubLine(line);
      if (message !== null) handleLine(message);
    },
    get addresses(): BridgeAddresses | null {
      return addresses;
    },
    get drops(): number {
      return drops;
    },
    get queued(): number {
      return queue.length;
    },
    get connected(): boolean {
      return connected;
    },
    get registered(): boolean {
      return registered;
    },
    get clients(): number {
      return clients;
    },
  };

  return bridge;
}
