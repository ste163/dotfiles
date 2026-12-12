/**
 * The api-hub's HTTP and SSE surface, the request bridge, and the process
 * lifecycle (pi-to-go.md §2 API-hub lifecycle, §3 Request handling, §5).
 *
 * Routes: `GET /`, `GET /web/*`, `GET /api/health`, `GET /api/harnesses`,
 * `GET /api/harness/<id>/history`, `GET /api/harness/<id>/stream`,
 * `POST /api/harness/<id>/chat`, `POST /api/harness/<id>/abort`. An unknown
 * harness id is 404 with the standard `{ ok: false, code, error }` body, and
 * anything that is not a route is 404 text. `history` is the only route a GET
 * forwards to a bridge: `chat` and `abort` are POST routes, so a GET on them is
 * not a route and answers 404 text with nothing forwarded (§3 "anything else is
 * 404 text").
 *
 * Requests that forward to a bridge are correlated by the bridge they were
 * forwarded to plus their `reqId`, and bounded by `requestTimeoutMs`: no reply
 * in that window means the bridge's event loop is blocked, which means pi is
 * wedged, and the client gets a 504 with code `timeout` (§3). A `reply` line is
 * scoped to the connection that answered, so a bridge never answers a request
 * that went to another bridge: a reply matching nothing on its own bridge
 * resolves nothing, is logged, and every waiting request keeps its own timeout.
 * The code mapping of §3's Objects paragraph: a bridge answer carrying
 * `ok: false` — an explicit bridge-side refusal — and a bridge answer whose
 * payload cannot be used are both 502 `bridge_error`, and 504 `timeout`
 * is reserved for a bridge that did not answer at all. A bridge that disconnects
 * with a request still waiting answers it as 502 `bridge_error` with its own
 * disconnection, because its answers can no longer arrive. `busy` is a declared
 * code this project never emits. POST guards run before any forwarding — `Content-Type:
 * application/json`, `message` a string, `type` absent (defaults to `auto`) or
 * one of the three accepted values, and an `Origin` that is absent or one of the
 * hub's own origins, its host compared case-insensitively because a browser
 * lowercases the `Origin` host — and a failure is `invalid_command` with a 400
 * that never reaches a bridge (§5, §7). The size guard comes with them: a body past
 * `MAX_BODY_BYTES` is never accumulated, the request is destroyed and the answer is
 * `invalid_command` at 413, also never forwarded (§7).
 *
 * Per-client SSE writers hold a bounded queue of `sseQueueFrames`, drop the
 * oldest frame when it overflows, say nothing about it, and count it. A writer
 * stops handing frames to the socket the moment `write` answers false and resumes
 * on the response's own `drain` event, so a client that recovers keeps receiving
 * frames instead of sitting on a stream that stopped for good (§5). `/api/health`
 * reports one `drops` number: this SSE counter plus the sum of the counts the
 * connected bridges carry in their `state` lines (§5). The keepalive ticker here
 * is the hub's single source; a bridge-sent keepalive is not in the bridge->hub
 * union and the registry ignores it (§3).
 *
 * `start(deps)` lives in this file so bind refusal, directory creation and the
 * socket chmod are reachable from a spec: startup creates the `0700` directory,
 * binds the TCP port first, connect-probes the socket path, unlinks when the
 * probe is refused, binds the socket, then chmods it `0600` explicitly (§5).
 * Every one of those steps is a seam in `deps.ts`, so nothing here touches a
 * real socket, a real filesystem, or a pi module (§8 rules 1 and 8, §11).
 */

import { dirname } from "node:path";
import { NO_LAN_ADDRESS_REASON, resolveConfig, type PiToGoConfig } from "../config.ts";
import type { BridgeReply, ChatType, ErrorCode, Frame, HubToBridge, Turn } from "../wire.ts";
import {
  HUB_DIR_MODE,
  HUB_FILE_MODE,
  type Clock,
  type HubDeps,
  type HubLog,
  type HubRequest,
  type HubResponse,
  type HubSocket,
  type HttpServerHandle,
  type NetServerHandle,
  type TimerHandle,
} from "./deps.ts";
import { createRegistry, type FrameSink, type Registry } from "./registry.ts";
import { createStaticHandler, WEB_PREFIX, WEB_ROOT } from "./static.ts";

/** Headers of an SSE response, flushed before the first frame (§3). */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/**
 * Status per §3's five codes. `bridge_error` is the hub's code for a bridge-side
 * refusal (`ok: false`) and for a bridge answer whose payload cannot be used.
 * `busy` is declared here and emitted nowhere (§3).
 */
export const FAILURE_STATUS: Readonly<Record<ErrorCode, number>> = {
  not_found: 404,
  invalid_command: 400,
  busy: 502,
  bridge_error: 502,
  timeout: 504,
};

/** The three `type` values a chat body may carry (§3, §4). */
export const CHAT_TYPES: readonly string[] = ["auto", "steer", "followUp"];

/** The delivery kind a chat body with no `type` field gets (§3: absence defaults). */
export const DEFAULT_CHAT_TYPE: ChatType = "auto";

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
};
const TEXT_PLAIN: Readonly<Record<string, string>> = {
  "Content-Type": "text/plain; charset=utf-8",
};

/**
 * The POST body ceiling, §7's size guard. Past it a body is never accumulated: the
 * request is destroyed and answered `invalid_command` at this status.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/** Status §7 gives the size guard; `invalid_command` keeps its 400 mapping (§3). */
const PAYLOAD_TOO_LARGE_STATUS = 413;

/** One route of the `/api` surface. */
type Route =
  | { kind: "health" }
  | { kind: "harnesses" }
  | { kind: "history"; id: string }
  | { kind: "stream"; id: string }
  | { kind: "chat"; id: string }
  | { kind: "abort"; id: string };

/** What a forwarded request ends up as: the bridge's data, or a §3 code with its answer text. */
type ForwardOutcome = { ok: true; data: unknown } | { ok: false; code: ErrorCode; error: string };

/** Answer text for a bridge that never answered (§3: the only 504). */
const NO_ANSWER_ERROR = "the harness did not answer";

/** Answer text for the pending request of a bridge that disconnected (§3). */
const BRIDGE_GONE_ERROR = "the harness disconnected";

/**
 * The pending-request key: the bridge id the request was forwarded to plus its
 * `reqId`. `reqId` alone is not an identity — two bridges can answer with the
 * same one — so correlation is always the pair (§3, §5).
 */
const pendingKey = (bridgeId: string, reqId: string): string => `${bridgeId}\u0000${reqId}`;

/** One request waiting on a bridge reply, recorded with the bridge it went to. */
interface Pending {
  bridgeId: string;
  reqId: string;
  resolve: (outcome: ForwardOutcome) => void;
  timer: TimerHandle;
}

/** One live client stream: the response, its bounded queue, its registry sink. */
interface Stream {
  id: string;
  res: HubResponse;
  queue: Frame[];
  sink: FrameSink;
  closed: boolean;
  /** A handed-off frame the client has not drained yet (§5). */
  inFlight: boolean;
}

/** Everything the router reads from the hub around it. */
export interface RouterOptions {
  config: PiToGoConfig;
  /** The address actually bound — health reports this, never a config guess (§3). */
  bindAddress: string;
  deps: HubDeps;
  registry: Registry;
  webRoot: string;
  log: HubLog;
}

/** The HTTP surface plus the timers that keep it honest. */
export interface Router {
  /** One request. */
  handle(req: HubRequest, res: HubResponse): Promise<void>;
  /** A `reply` line from a bridge, routed by the answering bridge id and `reqId` (§3). */
  resolveReply(reply: BridgeReply, bridgeId: string): void;
  /** A bridge socket closed: its harness's streams close with it (§5). */
  onBridgeGone(id: string): void;
  /** Arm the hub's single keepalive ticker. */
  startTicker(): void;
  /** Arm the grace window; called when the bridge count reaches zero (§5). */
  startGrace(): void;
  /** Cancel the grace window; any incoming bridge connection does this (§5). */
  cancelGrace(): void;
  health(): HealthShape;
  /** The hub's own SSE drop counter plus the drops the bridges carry (§5). */
  drops(): number;
  /** Live client streams. */
  streams(): number;
  /** Cancel the ticker and the grace window, and close every stream. */
  close(): void;
}

/** `GET /api/health` body (§3, §5). */
export interface HealthShape {
  protocol: string;
  uptime: number;
  bindAddress: string;
  advertisedName: string;
  bridges: number;
  clients: number;
  drops: number;
}

/** Outcome of the POST guards: a validated chat/abort, or the reason it failed. */
type GuardOutcome =
  | { ok: true; message: string; kind: ChatType }
  | { ok: false; error: string; tooLarge?: boolean };

/** `Content-Type: application/json`, parameters allowed (§7). */
function isApplicationJson(contentType: string): boolean {
  const base = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return base === "application/json";
}

/** `http://host:port` -> `host:port`; a missing port is the http default, 80. */
function originHostPort(origin: string): string | null {
  const scheme = origin.indexOf("://");
  const rest = scheme < 0 ? origin : origin.slice(scheme + 3);
  const hostPort = rest.split("/")[0] ?? "";
  if (hostPort === "") return null;
  return hostPort.includes(":") ? hostPort : `${hostPort}:80`;
}

/** Route shape of the `/api` surface; null means "not a route" (§3). */
function apiRoute(path: string): Route | null {
  const parts = path.split("/");
  if (parts.length === 3 && parts[1] === "api") {
    if (parts[2] === "health") return { kind: "health" };
    if (parts[2] === "harnesses") return { kind: "harnesses" };
    return null;
  }
  if (parts.length === 5 && parts[1] === "api" && parts[2] === "harness") {
    const id = parts[3] ?? "";
    if (id === "") return null;
    const action = parts[4];
    if (action === "history") return { kind: "history", id };
    if (action === "stream") return { kind: "stream", id };
    if (action === "chat") return { kind: "chat", id };
    if (action === "abort") return { kind: "abort", id };
  }
  return null;
}

/** History replies carry `{ protocol, turns }`; anything else names no turns. */
function turnsOf(data: unknown): Turn[] | null {
  if (typeof data !== "object" || data === null) return null;
  const turns: unknown = (data as { turns?: unknown }).turns;
  return Array.isArray(turns) ? (turns as Turn[]) : null;
}

/** Outcome of reading a POST body: the whole text, or the body that is too large. */
type BodyOutcome = { ok: true; text: string } | { ok: false; tooLarge: true };

/**
 * A POST body is read whole before its guards run, and never past
 * `MAX_BODY_BYTES`: at the ceiling accumulation stops, the request is destroyed and
 * the read resolves as too large, so an unbounded body is an allocation the client
 * can aim at the hub's heap (§7).
 */
function readBody(req: HubRequest): Promise<BodyOutcome> {
  return new Promise((resolve) => {
    let text = "";
    let tooLarge = false;
    req.onData((chunk) => {
      // Past the ceiling the body is not accumulated any further (§7).
      if (tooLarge) return;
      text += chunk;
      if (text.length <= MAX_BODY_BYTES) return;
      tooLarge = true;
      text = "";
      req.destroy();
      // Resolved here, not on `end`: a destroyed request never fires `end` (§7).
      resolve({ ok: false, tooLarge: true });
    });
    req.onEnd(() => {
      resolve(tooLarge ? { ok: false, tooLarge: true } : { ok: true, text });
    });
    req.onError(() => {
      resolve(tooLarge ? { ok: false, tooLarge: true } : { ok: true, text });
    });
  });
}

/** One SSE frame on the wire: a `data:` line carrying the frame's own tag. */
function render(frame: Frame): string {
  return `data: ${JSON.stringify(frame)}\n\n`;
}

function writeJson(res: HubResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/** "anything else -> 404 text" (§3 Static serving). */
function writeText404(res: HubResponse): void {
  res.writeHead(404, TEXT_PLAIN);
  res.end("not found\n");
}

/** The standard `{ ok: false, code, error }` body at its §3 status. */
function writeFailure(res: HubResponse, code: ErrorCode, error: string): void {
  writeJson(res, FAILURE_STATUS[code], { ok: false, code, error });
}

/** The `Origin` header as one string; a repeated header is not the hub's own. */
function originHeader(req: HubRequest): string | null {
  const raw = req.headers["origin"];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw[0] ?? null;
  return null;
}

/**
 * Build the router: routes, guards, correlation, per-client SSE queues, the
 * single keepalive ticker and the grace window.
 */
export function createRouter(options: RouterOptions): Router {
  const { config, bindAddress, deps, registry, log } = options;
  const staticHandler = createStaticHandler({
    webRoot: options.webRoot,
    readFile: deps.readFile,
    statFile: deps.statFile,
  });
  const now: Clock = deps.now;
  const startedAt = now();
  const streams = new Set<Stream>();
  /** Forwarded requests still waiting, keyed by answering bridge id + `reqId`. */
  const pending = new Map<string, Pending>();
  // Case is folded on both sides of the guard's comparison (§7): a browser
  // lowercases the host of the `Origin` it sends, so the page loaded from the
  // hub's own mixed-case name arrives spelled in lowercase and is the hub's own
  // origin all the same. IPv4 literals carry no case, so they are unaffected.
  const ownOrigins = new Set([
    `${config.advertiseHost}:${String(config.port)}`.toLowerCase(),
    `${bindAddress}:${String(config.port)}`.toLowerCase(),
  ]);
  let sseDrops = 0;
  let seq = 0;
  let ticker: TimerHandle | null = null;
  let grace: TimerHandle | null = null;

  const drops = (): number => sseDrops + registry.bridgeDrops();

  const health = (): HealthShape => ({
    protocol: config.protocol,
    uptime: now() - startedAt,
    bindAddress,
    advertisedName: config.advertiseHost,
    bridges: registry.bridges(),
    clients: registry.clients(),
    drops: drops(),
  });

  const drain = (stream: Stream): void => {
    while (!stream.inFlight && stream.queue.length > 0) {
      const frame = stream.queue.shift();
      if (frame === undefined) return;
      if (!stream.res.write(render(frame))) {
        // Backpressure: the frame is in flight, everything after it stays queued,
        // and the bounded queue is what overflows (§5).
        stream.inFlight = true;
        return;
      }
    }
  };

  const writeFrame = (stream: Stream, frame: Frame): void => {
    if (stream.closed) return;
    stream.queue.push(frame);
    if (stream.queue.length > config.sseQueueFrames) {
      // Drop-oldest, silent, counted: a slow client costs frames, never memory (§5).
      stream.queue.shift();
      sseDrops += 1;
    }
    drain(stream);
  };

  const closeStream = (stream: Stream): void => {
    if (stream.closed) return;
    stream.closed = true;
    streams.delete(stream);
    registry.unsubscribe(stream.id, stream.sink);
    stream.res.end();
  };

  const armTicker = (): void => {
    ticker = deps.setTimer(config.keepaliveMs, () => {
      const at = now();
      for (const stream of streams) writeFrame(stream, { type: "keepalive", at });
      armTicker();
    });
  };

  const startTicker = (): void => {
    if (ticker !== null) return;
    armTicker();
  };

  const startGrace = (): void => {
    if (grace !== null) return;
    grace = deps.setTimer(config.graceMs, () => {
      grace = null;
      deps.exit(0);
    });
  };

  const cancelGrace = (): void => {
    if (grace === null) return;
    grace.cancel();
    grace = null;
  };

  const forward = (id: string, make: (reqId: string) => HubToBridge): Promise<ForwardOutcome> => {
    const socket = registry.socketFor(id);
    if (socket === null) {
      return Promise.resolve({ ok: false, code: "not_found", error: "no such harness" });
    }
    seq += 1;
    const reqId = `r${String(seq)}`;
    // Recorded with the bridge id it is forwarded to: `reqId` alone is not an
    // identity across bridges (§3).
    const key = pendingKey(id, reqId);
    return new Promise<ForwardOutcome>((resolve) => {
      const timer = deps.setTimer(config.requestTimeoutMs, () => {
        // §3: 504 `timeout` is reserved for a bridge that did not answer at all.
        if (pending.delete(key)) {
          resolve({ ok: false, code: "timeout", error: NO_ANSWER_ERROR });
        }
      });
      pending.set(key, { bridgeId: id, reqId, resolve, timer });
      registry.send(socket, make(reqId));
    });
  };

  const resolveReply = (reply: BridgeReply, bridgeId: string): void => {
    const key = pendingKey(bridgeId, reply.reqId);
    const entry = pending.get(key);
    if (entry === undefined) {
      // §3: this bridge never received that request, so the answer correlates
      // with nothing it is allowed to answer. It resolves nothing — the requests
      // waiting on other bridges keep their own `requestTimeoutMs` and reach
      // their 504 — and the fact is logged. A late reply for a request already
      // bounded finds no waiter here either, and changes nothing.
      log(
        `bridge ${bridgeId} replied to ${reply.reqId} — matched no forwarded request on that bridge`,
      );
      return;
    }
    pending.delete(key);
    entry.timer.cancel();
    if (reply.ok) {
      entry.resolve({ ok: true, data: reply.data });
      return;
    }
    // §3: `ok: false` is an explicit bridge-side refusal, so the client gets 502
    // `bridge_error` carrying the bridge's own `error` text.
    log(`bridge replied ok:false to ${reply.reqId} — ${reply.error}`);
    entry.resolve({ ok: false, code: "bridge_error", error: reply.error });
  };

  const guards = async (req: HubRequest, chatBody: boolean): Promise<GuardOutcome> => {
    const contentType = req.headers["content-type"];
    if (typeof contentType !== "string" || !isApplicationJson(contentType)) {
      return { ok: false, error: "body must be application/json" };
    }
    const origin = originHeader(req);
    if (origin !== null) {
      const hostPort = originHostPort(origin);
      // §7: the host comparison is case-insensitive, so the folded value is what
      // meets the folded set. A foreign host stays foreign in every case.
      if (hostPort === null || !ownOrigins.has(hostPort.toLowerCase())) {
        return { ok: false, error: "origin is not an api-hub origin" };
      }
    }
    if (!chatBody) return { ok: true, message: "", kind: DEFAULT_CHAT_TYPE };
    const body = await readBody(req);
    if (!body.ok) {
      // §7: the size guard's own refusal — destroyed, answered, never forwarded.
      return {
        ok: false,
        error: `body is over ${String(MAX_BODY_BYTES)} bytes`,
        tooLarge: true,
      };
    }
    const text = body.text;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: "body is not json" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "body is not an object" };
    }
    const message: unknown = (parsed as { message?: unknown }).message;
    if (typeof message !== "string") return { ok: false, error: "message must be a string" };
    const type: unknown = (parsed as { type?: unknown }).type;
    if (type === undefined) return { ok: true, message, kind: DEFAULT_CHAT_TYPE };
    if (typeof type !== "string" || !CHAT_TYPES.includes(type)) {
      return { ok: false, error: "type must be auto, steer or followUp" };
    }
    return { ok: true, message, kind: type as ChatType };
  };

  const handleHistory = async (id: string, res: HubResponse): Promise<void> => {
    const outcome = await forward(id, (reqId) => ({ type: "history", reqId }));
    if (!outcome.ok) {
      writeFailure(res, outcome.code, outcome.error);
      return;
    }
    const turns = turnsOf(outcome.data);
    if (turns === null) {
      // §3: a success-flagged answer with no usable payload is a bridge answer
      // that cannot be used — `bridge_error`, not the silence that earns 504.
      writeFailure(res, "bridge_error", "the harness did not answer with turns");
      return;
    }
    writeJson(res, 200, { protocol: config.protocol, turns });
  };

  const openStream = (id: string, res: HubResponse): void => {
    const harness = registry.harness(id);
    if (harness === null) {
      writeFailure(res, "not_found", "no such harness");
      return;
    }
    const stream: Stream = { id, res, queue: [], closed: false, sink: () => {}, inFlight: false };
    stream.sink = (frame: Frame): void => {
      writeFrame(stream, frame);
    };
    // Headers flush before the first frame (§3).
    res.writeHead(200, SSE_HEADERS);
    res.flushHeaders();
    streams.add(stream);
    // The opening frame is the harness object cached at register — no bridge
    // round-trip, so the stream never waits on a wedged pi (§3).
    registry.subscribe(id, stream.sink);
    writeFrame(stream, { type: "state", at: now(), payload: harness });
    res.onEnd(() => {
      closeStream(stream);
    });
    // The stalled writer resumes here and nowhere else: `drain` is the response's
    // own cue that its buffer emptied, so a client that recovers keeps receiving
    // frames instead of watching a stream that stopped at its first backpressure
    // event (§5).
    res.onDrain(() => {
      stream.inFlight = false;
      drain(stream);
    });
  };

  const handlePost = async (route: Route, req: HubRequest, res: HubResponse): Promise<void> => {
    if (route.kind !== "chat" && route.kind !== "abort") {
      writeText404(res);
      return;
    }
    if (registry.harness(route.id) === null) {
      writeFailure(res, "not_found", "no such harness");
      return;
    }
    const guard = await guards(req, route.kind === "chat");
    if (!guard.ok) {
      if (guard.tooLarge === true) {
        // §7: past the ceiling the answer is 413 with the guard's code, and the
        // body never reaches a bridge.
        writeJson(res, PAYLOAD_TOO_LARGE_STATUS, {
          ok: false,
          code: "invalid_command",
          error: guard.error,
        });
        return;
      }
      // A guard failure is a 400 that never reaches a bridge (§5).
      writeFailure(res, "invalid_command", guard.error);
      return;
    }
    const outcome = await forward(route.id, (reqId) =>
      route.kind === "chat"
        ? { type: "chat", reqId, kind: guard.kind, message: guard.message }
        : { type: "abort", reqId },
    );
    if (!outcome.ok) {
      writeFailure(res, outcome.code, outcome.error);
      return;
    }
    writeJson(res, 200, { ok: true });
  };

  const handle = async (req: HubRequest, res: HubResponse): Promise<void> => {
    const path = req.url.split("?")[0] ?? "/";
    if (req.method === "GET") {
      if (path === "/" || path.startsWith(WEB_PREFIX)) {
        await staticHandler.handle(res, path);
        return;
      }
      const route = apiRoute(path);
      if (route === null) {
        writeText404(res);
        return;
      }
      if (route.kind === "health") {
        writeJson(res, 200, health());
        return;
      }
      if (route.kind === "harnesses") {
        writeJson(res, 200, { protocol: config.protocol, harnesses: registry.harnesses() });
        return;
      }
      if (route.kind === "stream") {
        openStream(route.id, res);
        return;
      }
      if (route.kind === "history") {
        // The one route a GET forwards to a bridge (§3).
        await handleHistory(route.id, res);
        return;
      }
      // §3: `chat` and `abort` are POST routes. A GET on them is not a route, so it
      // answers 404 text and forwards nothing to a bridge.
      writeText404(res);
    }
    if (req.method === "POST") {
      const route = apiRoute(path);
      if (route === null) {
        writeText404(res);
        return;
      }
      await handlePost(route, req, res);
      return;
    }
    writeText404(res);
  };

  const onBridgeGone = (id: string): void => {
    // A stream whose bridge is gone closes at once: the client sees an error and
    // retries instead of watching a stream that never moves (§5). A forwarded
    // request waiting on that bridge is answered here, not left to its timer:
    // the answers for it can no longer arrive, so §3's `bridge_error` names the
    // bridge's own disconnection, and the 504 stays reserved for a bridge that
    // is silent while it is still connected.
    for (const stream of streams) {
      if (stream.id === id) closeStream(stream);
    }
    const waiting = [...pending.values()].filter((entry) => entry.bridgeId === id);
    for (const entry of waiting) {
      pending.delete(pendingKey(id, entry.reqId));
      entry.timer.cancel();
      log(`bridge ${id} disconnected — ${entry.reqId} answered as bridge_error`);
      entry.resolve({ ok: false, code: "bridge_error", error: BRIDGE_GONE_ERROR });
    }
    if (registry.bridges() === 0) startGrace();
  };

  return {
    handle,
    resolveReply,
    onBridgeGone,
    startTicker,
    startGrace,
    cancelGrace,
    health,
    drops,
    streams: () => streams.size,
    close: () => {
      if (ticker !== null) ticker.cancel();
      ticker = null;
      cancelGrace();
      for (const stream of streams) closeStream(stream);
      for (const entry of pending.values()) entry.timer.cancel();
      pending.clear();
    },
  };
}

/** A handle on the running hub: the pieces a spec drives, plus `close()`. */
export interface HubHandle {
  readonly closed: boolean;
  router: Router;
  registry: Registry;
  close(): Promise<void>;
}

/** `start(deps)` ends either with a live hub or with the reason it refused. */
export type StartOutcome = { ok: true; handle: HubHandle } | { ok: false; reason: string };

/** Reason for a socket path a live hub already answers (§2 single instance). */
export const SOCKET_ALREADY_LIVE = "bridge socket already live";

/**
 * Start the api-hub: config, the `0700` directory, the TCP bind, the connect
 * probe, the stale unlink, the socket bind, the explicit `0600` chmod, then the
 * registry, the router and the single keepalive ticker (§5). A taken port and a
 * missing LAN address both exit nonzero with the reason in the log.
 */
export async function start(deps: HubDeps): Promise<StartOutcome> {
  const config = resolveConfig({
    env: deps.env(),
    homeDir: deps.homeDir(),
    hostname: deps.hostname(),
    interfaces: deps.interfaces(),
  });
  const stateDir = dirname(config.socketPath);
  const logDir = dirname(config.logPath);
  const logLine = async (line: string): Promise<void> => {
    // A hub that cannot write its own log has nothing left to say with it: every
    // log write is best effort, including the one that records a refusal.
    try {
      await deps.appendLog(config.logPath, line);
    } catch {
      // swallowed by design
    }
  };
  const log: HubLog = (line: string): void => {
    void logLine(line);
  };

  // The `0700` directory comes first: it is where the socket and the log live,
  // and the log is where every refusal is recorded (§5, §15).
  await deps.mkdir(stateDir, HUB_DIR_MODE);
  await deps.mkdir(logDir, HUB_DIR_MODE);

  if (config.bindHost === null) {
    await logLine(`api-hub failed — ${NO_LAN_ADDRESS_REASON}`);
    deps.exit(1);
    return { ok: false, reason: NO_LAN_ADDRESS_REASON };
  }
  const bindAddress = config.bindHost;

  let router: Router | undefined;
  const registry = createRegistry({
    protocol: config.protocol,
    bindAddress,
    advertisedName: config.advertiseHost,
    now: deps.now,
    log,
    onBridgeGone: (id) => {
      router?.onBridgeGone(id);
    },
    onConnection: () => {
      // Any incoming bridge connection cancels a pending grace exit (§5).
      router?.cancelGrace();
    },
    onReply: (reply, bridgeId) => {
      router?.resolveReply(reply, bridgeId);
    },
  });
  router = createRouter({
    config,
    bindAddress,
    deps,
    registry,
    webRoot: WEB_ROOT,
    log,
  });

  const http: HttpServerHandle = deps.createHttpServer((req, res) => {
    void router?.handle(req, res);
  }, log);

  // The TCP port is bound before the socket: single instance is enforced by the
  // bind itself, so a racing hub fails here and exits loudly (§2, §5).
  try {
    await http.listenTcp(config.port, bindAddress);
  } catch (error) {
    const reason = (error as Error).message;
    await logLine(`api-hub failed — ${reason}`);
    deps.exit(1);
    return { ok: false, reason };
  }

  const probe = await deps.probeSocket(config.socketPath);
  if (probe.ok) {
    // The port is ours, so a socket that answers is a stale listener; taking it
    // over would put two hubs on one URL.
    await logLine(`api-hub failed — ${SOCKET_ALREADY_LIVE}`);
    deps.exit(1);
    return { ok: false, reason: SOCKET_ALREADY_LIVE };
  }
  // A stale file left by a killed hub makes `listen` fail with EADDRINUSE (§5).
  await deps.unlink(config.socketPath);

  const net: NetServerHandle = deps.createNetServer((socket: HubSocket) => {
    registry.attach(socket);
  }, log);
  try {
    await net.listenUnix(config.socketPath);
  } catch (error) {
    const reason = (error as Error).message;
    await logLine(`api-hub failed — ${reason}`);
    deps.exit(1);
    return { ok: false, reason };
  }
  // Node's default socket mode is laxer than same-uid trust (§5).
  await deps.chmod(config.socketPath, HUB_FILE_MODE);

  await logLine(
    `api-hub listening on ${bindAddress}:${String(config.port)} as ${config.advertiseHost}`,
  );
  const routerStarted = router;
  routerStarted.startTicker();

  let closed = false;
  return {
    ok: true,
    handle: {
      get closed(): boolean {
        return closed;
      },
      router: routerStarted,
      registry,
      close: async () => {
        if (closed) return;
        closed = true;
        routerStarted.close();
        registry.close();
        await http.close();
        await net.close();
      },
    },
  };
}
