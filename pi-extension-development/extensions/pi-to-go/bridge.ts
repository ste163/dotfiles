/**
 * The bridge's api-hub client: JSONL over the unix socket, one message per line,
 * every message carrying `type`.
 *
 * Responsibilities:
 *
 * - connect, and register carrying the first harness object, so a published row
 *   is never empty; re-register on every new connection after an api-hub restart;
 * - render the addresses the hub reports in `welcome`, never a local config guess
 *   — a `bindHost` override makes a local guess point at an address the hub never
 *   bound, so a bookmark built from config leads to a host with nothing on it;
 * - queue outbound lines capped at `sseQueueFrames`, drop-oldest, counted: a
 *   wedged hub costs the bridge frames, not memory, and the count reaches
 *   `/api/health` through the `drops` field of every `state` line. Every line
 *   goes through that queue, and the queue is written until the socket's `write`
 *   answers `false`; nothing more is written until the socket's `drain` event
 *   says its buffer emptied. The socket's verdict, not a timer, drives the queue.
 * - put `register` first on every connection: it is the control line the hub
 *   requires before it accepts any other line from a socket, so it is written
 *   straight to the live socket at connect, and a write the socket refuses is
 *   re-queued at the front so it is the first line out when the socket accepts
 *   again — the backlog never overtakes it. `registered` reports delivery: it is
 *   true once a socket has accepted the register write, and a refused write leaves
 *   it false until the resumed write is accepted. A bridge that reported
 *   `registered` on a refused write would be claiming a row the hub never published.
 * - answer every forwarded request with a `reply` that echoes the `reqId` the hub
 *   forwarded, on the same connection the request arrived on: the hub keys
 *   correlation by bridge id plus `reqId`, so a reply on another socket answers
 *   nothing;
 * - `chat` through the injected pi handle's `sendUserMessage`, with `deliverAs`
 *   mapped from the wire `kind` and always answering `{ ok: true }` — a handoff,
 *   never a delivery report — noting the injection at the handoff so the `user`
 *   frame pi's `message_start` produces can report `origin` and `reqId`;
 * - `abort` through the injected ctx handle's `abort()`, and `history` from
 *   `view.buildTurns` over the injected entries;
 * - reconnect on the retry tick, and on shutdown close the connection and never
 *   kill the api-hub. A dial destroys the socket it replaces, and every handler
 *   ignores a socket the bridge no longer holds, so a stale socket's late close or
 *   error never marks the live connection disconnected, arms a retry, unpublishes
 *   a live harness row, or dials a third socket.
 *
 * The bridge never sends `keepalive`: that tag is api-hub-generated, and
 * `sendFrame` drops it. The bridge never invents a protocol code: `bridge_error`
 * is the hub's mapping of an `ok: false` answer, and a bridge that cannot serve
 * answers `{ reqId, ok: false, error }` with a plain string.
 *
 * pi and ctx arrive as injected handles, session entries as an injected array, and
 * the socket, clock, timer, spawn and notify seams come from `deps.ts`, so every
 * behaviour here is specced with no pi runtime, no socket, no clock wait and no
 * disk.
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

/** `deliverAs` values pi accepts on `sendUserMessage` — the only two kinds pi delivers. */
export type DeliverAs = "steer" | "followUp";

/**
 * The delivery seam: the fields of `pi.sendUserMessage` this project uses.
 * `chatHandleFromApi` is the compile-time binding that keeps it pi-shaped.
 */
export interface PiChatHandle {
  sendUserMessage(content: string, options: { deliverAs: DeliverAs }): void;
}

/** The abort seam: `ctx.abort()`, and nothing more of ctx. */
export type PiAbortHandle = Pick<ExtensionContext, "abort">;

/**
 * Compile-time conformance: pi's own API satisfies the chat seam, so a pi change
 * to `sendUserMessage` breaks here at compile time rather than at the desk.
 */
export function chatHandleFromApi(api: ExtensionAPI): PiChatHandle {
  return api;
}

/**
 * `auto` is always delivered as `steer` — pi re-checks streaming internally, so
 * no check-then-call race can lose the message; `steer` and `followUp` pass
 * through. The kind is derived from the wire line and never accepted from the
 * client: a client chooses a delivery kind, never a pi call.
 */
export const DELIVER_AS: Record<ChatType, DeliverAs> = {
  auto: "steer",
  steer: "steer",
  followUp: "followUp",
};

/** Map the wire delivery kind to pi's `deliverAs`. */
export function deliverAsFor(kind: ChatType): DeliverAs {
  return DELIVER_AS[kind];
}

/** `reqId` carried on `register`; the hub never forwards a request with this id. */
export const REGISTER_REQ_ID = "register";

/**
 * The queue's prefix of the register line, so the queue can tell when a register
 * it was holding has been accepted: that is the point `registered` reports.
 * `JSON.stringify` emits the register object's keys in this order, so the line
 * this file writes always starts with it — a key-order change here silently breaks
 * the detection.
 */
const REGISTER_LINE_PREFIX = '{"type":"register"';

/** The addresses the hub reported in `welcome`: what the rail and the footer render, and the only addresses that are ever rendered. */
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
  /** This harness's six hex characters, stable for the process lifetime, reload included. */
  readonly id: string;
  /** `process.pid`, injected so a spec is deterministic. */
  readonly pid: number;
  /** Live harness reads, used for the first harness at register, so a published row is never empty. */
  readonly harness: Harness;
  /** Delivery handle: pi's `sendUserMessage`. */
  readonly chat: PiChatHandle;
  /** Abort handle: ctx's `abort`. */
  readonly abort: PiAbortHandle;
  /** Session branch reader: `ctx.sessionManager.getBranch()`, read per request, never cached. */
  readonly entries: () => readonly SessionEntry[];
  /** Stream state reader for a `state` frame's harness payload. */
  readonly readHarness: () => Harness;
  /**
   * Note a bridge injection at the handoff of an inbound chat.
   *
   * The bridge knows only what it handed to pi; the wiring owns the bookkeeping that
   * turns it into a `user` frame's `origin` and `reqId`, because the frame's source is
   * pi's own `message_start`, not this call. Optional: a bridge built without it — a
   * spec, a future caller — reports every message it delivers as `local` and invents
   * nothing.
   */
  readonly noteInjection?: (text: string, reqId?: string) => void;
}

/** The bridge handle. Every member is specced; nothing needs a live pi. */
export interface Bridge {
  /** Open the connection. A successful connect cancels the hub's grace window: a hub on grace is a hub about to be used. */
  connect(): void;
  /**
   * `session_shutdown`: close the connection and stop retrying. The api-hub is
   * never killed — pi exits do not take the shared hub down with them.
   */
  close(): void;
  /** Send one stream frame on the bridge channel. `keepalive` is never sent. */
  sendFrame(frame: Frame): void;
  /** Send a `state` line carrying the live harness and this bridge's drop count. */
  sendState(): void;
  /** Process one received JSONL line. */
  feed(line: string): void;
  /** Addresses reported by the hub's `welcome`, null until one arrives: before that the footer renders config's addresses. */
  readonly addresses: BridgeAddresses | null;
  /** Frames dropped by the outbound queue cap, reported in every `state` line. */
  readonly drops: number;
  /** Lines waiting for a live socket. */
  readonly queued: number;
  readonly connected: boolean;
  /** True once a socket has accepted the `register` write on the current connection; false after any reconnect. */
  readonly registered: boolean;
  /** Per-harness client count the hub pushed; the hub never reports it over HTTP. */
  readonly clients: number;
}

/**
 * Parse one received JSONL line into a hub->bridge message, null when it is not
 * one. The runtime check stays deliberately small: a JSON object with a string
 * `type`. Anything deeper is the receiver's problem to survive, not the parser's
 * to prove.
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
 * `connect()` is the first call that touches a socket, so a spec builds a bridge
 * and binds nothing.
 */
export function createBridge(deps: PiToGoDeps, options: BridgeOptions): Bridge {
  const { config } = options;
  const { sseQueueFrames } = config;

  let socket: BridgeSocket | null = null;
  let connected = false;
  let registered = false;
  let closed = false;
  /** The socket answered `false` and has not answered `drain` since: the one reason the queue stops draining. */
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
    // socket that answered `false` is written to again only on `drain`.
    queue.push(line);
    if (queue.length > sseQueueFrames) {
      queue.shift();
      drops += 1;
    }
    drain();
  };

  const drain = (): void => {
    // No live socket: the queue holds what it holds, and the cap bounds it, so a
    // bridge with no hub is bounded too.
    if (socket === null || !connected) return;
    // Stalled: the last write answered `false`, so the remainder waits for the
    // socket's own `drain` event instead of piling into Node's send buffer, where
    // the cap would stop counting and the drops would stop being real.
    if (inFlight) return;
    while (queue.length > 0) {
      const line = queue.shift();
      if (line === undefined) return;
      if (!socket.write(line)) {
        // The line is handed off (Node buffers it); everything after it stays in
        // the bounded queue until `drain` says the buffer emptied.
        inFlight = true;
        return;
      }
      if (line.startsWith(REGISTER_LINE_PREFIX)) {
        // A register the queue was holding has just been accepted: the harness is
        // published from this point, and not before.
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
      // Not dialled: the line waits at the front of the queue for the connect.
      // Nothing has been handed to a socket, so the harness is not registered.
      queue.unshift(line);
      return;
    }
    // Register is the control line the hub requires before it accepts any other
    // line from a socket, so on a fresh connection it goes straight to the socket
    // and never behind a backlog. A write the socket refuses comes back to the
    // front of the queue, so the first line the hub is handed once the socket
    // accepts is register again, with the backlog behind it.
    if (!sock.write(line)) {
      // Past the high-water mark: the verdict says stop writing, the register line
      // re-queues at the front, and the socket's `drain` resumes the queue.
      // The socket refused the write, so the register is not delivered and
      // `registered` stays false until the resumed write is accepted.
      inFlight = true;
      queue.unshift(line);
      drain();
      return;
    }
    // The socket accepted the register write: that is what `registered` reports, and nothing else sets it.
    registered = true;
    drain();
  };

  const replyOk = (reqId: string, data: unknown): void => {
    writeLine({ type: "reply", reqId, ok: true, data });
  };

  const replyFailed = (reqId: string, error: string): void => {
    // `{ reqId, ok: false, error }` with a plain string: the hub carries it to the
    // client verbatim at 502 `bridge_error`. No protocol code is invented here —
    // a bridge that picked a code would be claiming a hub-side mapping it does not own.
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
      // `{ ok: true }` and `busy` is never emitted, because the bridge has no
      // delivery outcome to report.
      options.chat.sendUserMessage(line.message, { deliverAs: deliverAsFor(kind) });
    } catch (error) {
      replyFailed(line.reqId, `sendUserMessage refused the handoff: ${String(error)}`);
      return;
    }
    // The handoff is the bridge's only knowledge that this text is its own, so this is
    // where the injection is noted: the `user` frame pi's `message_start` produces then
    // reports `origin: "bridge"` with this `reqId`.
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
      // empty list, so the array is always present: an empty history and a broken
      // history must not look alike.
      replyOk(reqId, { protocol: config.protocol, turns });
    } catch (error) {
      replyFailed(reqId, `history read failed: ${String(error)}`);
    }
  };

  const handleLine = (line: HubToBridge): void => {
    switch (line.type) {
      case "welcome": {
        // The hub's own addresses beat every local config guess: they name the
        // socket it bound and the name it publishes, which config cannot know.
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
   * no line at all.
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
        // never coalesced, never batched, and carrying its own `reqId` when it has one.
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
    /** A news event from a socket the bridge no longer holds belongs to a dead connection, and must change nothing about the live one. */
    const current = (): boolean => sock === socket;
    sock.onConnect(() => {
      if (closed || !current()) return;
      connected = true;
      // A fresh socket has a fresh buffer, so a new connection is not held shut by
      // the previous connection's verdict.
      inFlight = false;
      register();
    });
    // The socket's own cue that its buffer emptied: the queue resumes here and
    // nowhere else, so a bridge cannot resume writing early on a guess.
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
    // never unpublishes a live harness row, and never dials a third socket.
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
    // bridge re-registers after an api-hub restart.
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
      // it can never deliver a late close or error the bridge would act on.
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
      // api-hub, and this file holds no child handle to kill with.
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
