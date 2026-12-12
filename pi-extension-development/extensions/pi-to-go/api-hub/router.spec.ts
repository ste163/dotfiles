/**
 * The api-hub's HTTP surface, request correlation, SSE queues, keepalive ticker
 * and grace window, plus the startup sequence and its refusals
 * (pi-to-go.md §2, §3 Request handling, §5). The reply-to-response code mapping
 * of §3 is asserted here: a bridge-side refusal and an unusable bridge answer are
 * 502 `bridge_error`, 504 `timeout` is expiry-only, and no spec asserts a `busy`
 * response — `busy` is a code the hub declares and never emits. Correlation is
 * scoped to the answering bridge: a request is keyed by the bridge id it was
 * forwarded to plus its `reqId`, a reply that matches nothing on its own bridge
 * resolves nothing, and a bridge that disconnects with a request waiting answers
 * it as 502 `bridge_error` with its own disconnection.
 *
 * Nothing here binds a port, opens a socket, touches a filesystem, writes a log
 * to disk or exits a process for real: every one of those is an injected seam
 * that records what it was asked for (§11, repo AGENTS.md). Timers are recorded
 * handles a test fires by hand, so cadence, timeouts and the grace window are
 * observed without waiting on a clock.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL, type ChatType, type Harness, type HealthResponse } from "../wire.ts";
import {
  DEFAULT_CHAT_TYPE,
  FAILURE_STATUS,
  MAX_BODY_BYTES,
  SSE_HEADERS,
  SOCKET_ALREADY_LIVE,
  createRouter,
  start,
  type HubHandle,
  type Router,
} from "./router.ts";
import { createRegistry } from "./registry.ts";
import {
  HUB_DIR_MODE,
  HUB_FILE_MODE,
  type HubDeps,
  type HubRequest,
  type HubResponse,
  type HubSocket,
  type HttpRequestHandler,
  type OnBridgeConnection,
} from "./deps.ts";
import type { NetworkInterfaces, PiToGoConfig } from "../config.ts";
import { DEFAULTS } from "../config.ts";

// --- fakes -------------------------------------------------------------------

/** A `HubSocket` a test drives by hand. */
interface TestSocket extends HubSocket {
  written: string[];
  destroyed: number;
  emit: (chunk: string) => void;
  close: () => void;
}

function testSocket(): TestSocket {
  const data: ((chunk: string) => void)[] = [];
  const closes: (() => void)[] = [];
  const socket: TestSocket = {
    written: [],
    destroyed: 0,
    write: (chunk) => {
      socket.written.push(chunk);
    },
    onData: (listener) => {
      data.push(listener);
    },
    onClose: (listener) => {
      closes.push(listener);
    },
    onError: () => {},
    end: () => {},
    destroy: () => {
      socket.destroyed += 1;
    },
    emit: (chunk) => {
      for (const listener of data) listener(chunk);
    },
    close: () => {
      for (const listener of closes) listener();
    },
  };
  return socket;
}

/** A `HubResponse` that records status, headers and every body chunk. */
interface TestResponse extends HubResponse {
  status: number | null;
  headers: Record<string, string> | null;
  events: string[];
  bodies: string[];
  ended: number;
  fireEnd: () => void;
  /** Times `openStream` bound the response's `drain` listener (§5). */
  drainBindings: number;
  /** The client's buffer emptied: `write` answers `accepts` times again (§5). */
  fireDrain: () => void;
  onDrain(listener: () => void): void;
}

function testResponse(accepts = Number.POSITIVE_INFINITY): TestResponse {
  const endListeners: (() => void)[] = [];
  const drainListeners: (() => void)[] = [];
  let written = 0;
  let accepted = 0;
  const res: TestResponse = {
    status: null,
    headers: null,
    events: [],
    bodies: [],
    ended: 0,
    writeHead: (status, headers) => {
      res.status = status;
      res.headers = headers;
      res.events.push(`writeHead:${String(status)}`);
    },
    flushHeaders: () => {
      res.events.push("flushHeaders");
    },
    write: (chunk) => {
      res.events.push("write");
      res.bodies.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      written += 1;
      // A client that stops reading is a `write` that answers false (§5): the
      // first `accepts` writes after each `drain` answer true, the rest false. A
      // refused write is still handed to the socket's buffer — Node buffers it and
      // never drops it — so every write records in `bodies`.
      accepted += 1;
      return accepted <= accepts;
    },
    end: (chunk) => {
      res.ended += 1;
      res.events.push("end");
      if (chunk !== undefined) {
        res.bodies.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      }
    },
    onEnd: (listener) => {
      endListeners.push(listener);
    },
    fireEnd: () => {
      for (const listener of endListeners) listener();
    },
    onDrain: (listener) => {
      drainListeners.push(listener);
    },
    get drainBindings(): number {
      return drainListeners.length;
    },
    fireDrain: () => {
      accepted = 0;
      for (const listener of drainListeners) listener();
    },
  };
  return res;
}

interface ReqSpec {
  url: string;
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  /** One body string, or the chunks a body arrives in. */
  body?: string | string[] | undefined;
}

/** A `HubRequest` a spec drives by hand, with its `destroy` count (§7). */
interface TestRequest extends HubRequest {
  destroyed: number;
  destroy(): void;
}

function testRequest(spec: ReqSpec): TestRequest {
  const req: TestRequest = {
    method: spec.method ?? "GET",
    url: spec.url,
    headers: spec.headers ?? {},
    destroyed: 0,
    onData: (listener) => {
      if (spec.body === undefined) return;
      const chunks = Array.isArray(spec.body) ? spec.body : [spec.body];
      for (const chunk of chunks) listener(chunk);
    },
    onEnd: (listener) => {
      listener();
    },
    onError: () => {},
    destroy: () => {
      req.destroyed += 1;
    },
  };
  return req;
}

/** A chat body of exactly `bytes` bytes (all ASCII, so bytes == characters). */
function chatBodyOfBytes(bytes: number): string {
  // `{"type":"auto","message":""}` plus `pad` characters inside the quotes.
  const shell = JSON.stringify({ type: "auto", message: "" });
  return JSON.stringify({ type: "auto", message: "x".repeat(bytes - shell.length) });
}

/** A recorded timer a test fires by hand. */
interface TestTimer {
  ms: number;
  fire: () => void;
  cancelled: boolean;
}

interface Calls {
  order: string[];
  logs: string[];
  exits: number[];
  timers: TestTimer[];
}

function calls(): Calls {
  return { order: [], logs: [], exits: [], timers: [] };
}

interface FakeOptions {
  interfaces?: NetworkInterfaces;
  env?: Record<string, string | undefined>;
  httpError?: Error;
  netError?: Error;
  probeOk?: boolean;
  logWriteFails?: boolean;
}

const LAN_INTERFACES: NetworkInterfaces = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [
    { address: "fe80::1", family: "IPv6", internal: false },
    { address: "192.168.4.32", family: "IPv4", internal: false },
  ],
};

const LOOPBACK_ONLY: NetworkInterfaces = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  utun3: [{ address: "10.5.0.2", family: "IPv4", internal: true }],
};

const SCRATCH = "/scratch";
const SOCKET = `${SCRATCH}/api-hub.sock`;
const LOG = `${SCRATCH}/logs/api-hub.log`;

const SCRATCH_ENV = {
  PI_TO_GO_SOCKET: SOCKET,
  PI_TO_GO_LOG: LOG,
  PI_TO_GO_ADVERTISE_HOST: "desk.local",
};

const WEB_FILES: Record<string, string> = {
  "/fake/web/index.html": "<html><body>pi-to-go</body></html>",
  "/fake/web/app.js": "console.log(1);\n",
  "/fake/web/blob.dat": "bytes",
};

const TEXT_ENCODER = new TextEncoder();

/** A POST chat spec with the hub's own Origin layered onto the JSON headers. */
function chatSpec(headers: Record<string, string>): ReqSpec {
  return {
    url: "/api/harness/a1b2c3/chat",
    method: "POST",
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify({ message: "text" }),
  };
}

/** A POST chat body for one harness id, on the hub's JSON headers. */
function chatSpecFor(id: string): ReqSpec {
  return {
    url: `/api/harness/${id}/chat`,
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ message: "text" }),
  };
}

/** How many keepalive frames a client stream received. */
function keepaliveCount(res: TestResponse): number {
  return framesOf(res).filter((frame) => frame.type === "keepalive").length;
}

/** Deps whose every seam records, and whose timers a test fires. */
function fakeDeps(record: Calls, options: FakeOptions = {}): HubDeps {
  const clocks = [1_700_000_000_000, 1_700_000_010_000];
  let tick = 0;
  const timers: TestTimer[] = record.timers;
  return {
    now: () => clocks[tick++ % clocks.length] ?? 0,
    setTimer: (ms, callback) => {
      const timer: TestTimer = { ms, fire: () => {}, cancelled: false };
      timer.fire = () => {
        if (timer.cancelled) return;
        callback();
      };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    exit: (code) => {
      record.exits.push(code);
      record.order.push(`exit:${String(code)}`);
    },
    appendLog: async (path, line) => {
      if (options.logWriteFails === true) throw new Error(`EACCES: ${path}`);
      record.logs.push(line);
    },
    mkdir: async (path, mode) => {
      record.order.push(`mkdir:${path}:${mode.toString(8)}`);
    },
    chmod: async (path, mode) => {
      record.order.push(`chmod:${path}:${mode.toString(8)}`);
    },
    unlink: async (path) => {
      record.order.push(`unlink:${path}`);
    },
    probeSocket: async (socketPath) => {
      record.order.push(`probe:${socketPath}`);
      return options.probeOk === true ? { ok: true } : { ok: false, error: "ECONNREFUSED" };
    },
    createHttpServer: (handler: HttpRequestHandler) => {
      captured.http = handler;
      return {
        listenTcp: async (port, host) => {
          if (options.httpError !== undefined) throw options.httpError;
          record.order.push(`listenTcp:${String(port)}@${host}`);
        },
        close: async () => {
          record.order.push("closeTcp");
        },
      };
    },
    createNetServer: (onConnection: OnBridgeConnection) => {
      captured.connect = onConnection;
      return {
        listenUnix: async (socketPath) => {
          if (options.netError !== undefined) throw options.netError;
          record.order.push(`listenUnix:${socketPath}`);
        },
        close: async () => {
          record.order.push("closeUnix");
        },
      };
    },
    readFile: async (path) => {
      const text = WEB_FILES[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return TEXT_ENCODER.encode(text);
    },
    statFile: async (path) => {
      const text = WEB_FILES[path];
      return text === undefined ? null : { size: text.length, isFile: true };
    },
    env: () => options.env ?? SCRATCH_ENV,
    hostname: () => "Sams-MacBook-Pro.local",
    homeDir: () => "/Users/sam",
    interfaces: () => options.interfaces ?? LAN_INTERFACES,
  };
}

/** Server factories hand their handler back through this, so a spec can reach it. */
const captured: { http?: HttpRequestHandler; connect?: OnBridgeConnection } = {};

// --- config and small helpers ------------------------------------------------

const config: PiToGoConfig = {
  bindHost: "192.168.4.32",
  advertiseHost: "sams-macbook-pro.local",
  port: 4599,
  batchMs: 200,
  keepaliveMs: 15,
  spawnWaitMs: 3000,
  retryMs: 2000,
  backoffStartMs: 5000,
  backoffMaxMs: 60000,
  graceMs: 30,
  requestTimeoutMs: 50,
  sseQueueFrames: 3,
  historyTurns: 40,
  viewTailChars: 800,
  socketPath: SOCKET,
  logPath: LOG,
  protocol: PROTOCOL,
};

const harness: Harness = {
  id: "a1b2c3",
  cwd: "/repo/demo",
  model: { provider: "steambox", id: "swift-1.5-iq3_xxs" },
  thinking: "medium",
  idle: true,
  pending: false,
  blocked: false,
};

const otherHarness: Harness = { ...harness, id: "d4e5f6", cwd: "/repo/other" };

const turn = {
  id: "0198c1e2-0000-7000-8000-000000000000",
  at: 1_700_000_000_000,
  userText: "hi",
  assistantText: "hello",
  tools: [],
  stopped: null,
};

const registerLine = (over?: { id?: string; harness?: Harness; protocol?: string }): string =>
  JSON.stringify({
    type: "register",
    id: over?.id ?? harness.id,
    pid: 4242,
    cwd: harness.cwd,
    protocol: over?.protocol ?? PROTOCOL,
    harness: over?.harness ?? harness,
    reqId: "r0",
  });

/** One parsed line of the bridge channel or of a client stream. */
interface WireLine {
  type?: string;
  reqId?: string;
  kind?: string;
  count?: number;
  at?: number;
  text?: string;
  message?: string;
  payload?: unknown;
}

/** Every `data:` line decoded into a frame. */
function framesIn(lines: string[]): WireLine[] {
  return lines
    .filter((body) => body.startsWith("data: "))
    .map((body) => JSON.parse(body.slice(6).trim()) as WireLine);
}

/** Every frame the client's stream received, decoded from its `data:` lines. */
function framesOf(res: TestResponse): WireLine[] {
  return framesIn(res.bodies);
}

/** Lines a bridge was sent, decoded. */
function sentLines(socket: TestSocket): WireLine[] {
  return socket.written.map((line) => JSON.parse(line) as WireLine);
}

/** The last `reqId` the hub forwarded to a bridge. */
function lastReqId(socket: TestSocket): string {
  const line = socket.written[socket.written.length - 1];
  if (line === undefined) throw new Error("the hub forwarded nothing");
  return String((JSON.parse(line) as WireLine).reqId ?? "");
}

/** Let the handler reach the point where it has forwarded its request. */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A bridge `reply` line for one forwarded `reqId`. */
function replyLine(reqId: string): string {
  return `${JSON.stringify({ type: "reply", reqId, ok: true, data: { turns: [turn] } })}\n`;
}

/**
 * One chat per Origin, driven in sequence: a request must be forwarded — so it
 * is the last line the bridge got — before the next one is sent, because the
 * `reqId` a reply answers is read back from the bridge's own socket.
 */
async function chatOrigins(env: Hub, socket: TestSocket, origins: string[]): Promise<number[]> {
  const origin = origins[0];
  if (origin === undefined) return [];
  const res = testResponse();
  const handled = env.router.handle(testRequest(chatSpec({ origin })), res);
  await flush();
  socket.emit(replyLine(lastReqId(socket)));
  await handled;
  return [res.status ?? -1, ...(await chatOrigins(env, socket, origins.slice(1)))];
}

/**
 * The Origin guard's verdict for one `Origin` value, read from the guard the body
 * dies at: `message` is not a string, so a request that clears the Origin guard is
 * refused by the body guard and one that fails it is refused by the Origin guard
 * itself. Nothing is forwarded to a bridge on either path, so no spec built on this
 * can ever put a chat on a harness (§7).
 */
async function originVerdict(env: Hub, origin: string | undefined): Promise<string> {
  const res = testResponse();
  await env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: { ...JSON_HEADERS, ...(origin === undefined ? {} : { origin }) },
      body: JSON.stringify({ message: 7 }),
    }),
    res,
  );
  const failure = JSON.parse(res.bodies[0] ?? "") as { code?: string; error?: string };
  return `${String(res.status)} ${String(failure.code)} ${String(failure.error)}`;
}

/** Chats with each delivery kind in sequence, each answered by its own reply. */
async function chatsAccepted(env: Hub, socket: TestSocket, kinds: ChatType[]): Promise<number[]> {
  const kind = kinds[0];
  if (kind === undefined) return [];
  const res = testResponse();
  const handled = env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ type: kind, message: "text" }),
    }),
    res,
  );
  await flush();
  socket.emit(replyLine(lastReqId(socket)));
  await handled;
  return [res.status ?? -1, ...(await chatsAccepted(env, socket, kinds.slice(1)))];
}

interface Hub {
  router: Router;
  registry: ReturnType<typeof createRegistry>;
  record: Calls;
  logs: string[];
  deps: HubDeps;
}

/** Router + registry wired the way `start` wires them, on injected seams. */
function hub(over: Partial<PiToGoConfig> = {}, options: FakeOptions = {}): Hub {
  const record = calls();
  const deps = fakeDeps(record, options);
  const cfg: PiToGoConfig = { ...config, ...over };
  const logs: string[] = [];
  let router: Router | undefined;
  const registry = createRegistry({
    protocol: cfg.protocol,
    bindAddress: cfg.bindHost ?? "",
    advertisedName: cfg.advertiseHost,
    now: deps.now,
    log: (line) => {
      logs.push(line);
    },
    onBridgeGone: (id) => {
      router?.onBridgeGone(id);
    },
    onConnection: () => {
      router?.cancelGrace();
    },
    onReply: (reply, bridgeId) => {
      router?.resolveReply(reply, bridgeId);
    },
  });
  router = createRouter({
    config: cfg,
    bindAddress: cfg.bindHost ?? "",
    deps,
    registry,
    webRoot: "/fake/web",
    log: (line) => {
      logs.push(line);
    },
  });
  return { router, registry, record, logs, deps };
}

/** Connect a bridge and register it. */
function bridge(
  env: Hub,
  over?: { id?: string; harness?: Harness; protocol?: string },
): TestSocket {
  const socket = testSocket();
  env.registry.attach(socket);
  socket.emit(`${registerLine(over)}\n`);
  return socket;
}

function get(env: Hub, url: string, headers?: Record<string, string>): TestResponse {
  const res = testResponse();
  void env.router.handle(testRequest({ url, headers: headers ?? {} }), res);
  return res;
}

async function answered(env: Hub, spec: ReqSpec, socket: TestSocket): Promise<TestResponse> {
  const res = testResponse();
  const handled = env.router.handle(testRequest(spec), res);
  await flush();
  const reqId = lastReqId(socket);
  socket.emit(`${JSON.stringify({ type: "reply", reqId, ok: true, data: { turns: [turn] } })}\n`);
  await handled;
  return res;
}

const JSON_HEADERS = { "content-type": "application/json" };

/** The Origin guard passed: the answer comes from the body guard, and nothing forwarded. */
const GUARD_PASSED = "400 invalid_command message must be a string";
/** The Origin guard refused the request in its own words. */
const GUARD_REFUSED = "400 invalid_command origin is not an api-hub origin";
/** A host name with letters that carry case, the shape `os.hostname()` reports (§10). */
const MIXED_CASE_HOST = "Mac-Pro.Local";

// --- startup: order, refusals, chmod ----------------------------------------

test("startup creates the 0700 directory, binds the port, probes, unlinks, binds the socket, chmods 0600", async () => {
  const outcome = await start(fakeDeps(calls()));
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const handle: HubHandle = outcome.handle;
  assert.equal(handle.closed, false);
  assert.deepEqual(handle.router.streams(), 0);
  assert.equal(handle.registry.bridges(), 0);
  await handle.close();
  assert.equal(handle.closed, true);
});

test("the startup order is directory, TCP bind, probe, unlink, socket bind, chmod", async () => {
  const record = calls();
  const outcome = await start(fakeDeps(record));
  assert.equal(outcome.ok, true);
  const expected = [
    `mkdir:${SCRATCH}:700`,
    `mkdir:${SCRATCH}/logs:700`,
    "listenTcp:4599@192.168.4.32",
    `probe:${SOCKET}`,
    `unlink:${SOCKET}`,
    `listenUnix:${SOCKET}`,
    `chmod:${SOCKET}:600`,
  ];
  assert.deepEqual(record.order, expected);
  assert.deepEqual(
    record.logs.filter((line) => line.startsWith("api-hub listening")),
    ["api-hub listening on 192.168.4.32:4599 as desk.local"],
  );
});

test("a taken port exits nonzero with the reason in the log, before any socket work", async () => {
  const record = calls();
  const error = new Error("EADDRINUSE: address already in use 192.168.4.32:4599");
  const outcome = await start(fakeDeps(record, { httpError: error }));
  assert.deepEqual(outcome, {
    ok: false,
    reason: "EADDRINUSE: address already in use 192.168.4.32:4599",
  });
  assert.deepEqual(record.exits, [1]);
  assert.deepEqual(record.logs, [`api-hub failed — ${error.message}`]);
  assert.deepEqual(record.order, [`mkdir:${SCRATCH}:700`, `mkdir:${SCRATCH}/logs:700`, "exit:1"]);
});

test("no non-loopback IPv4 exits with the reason no lan address", async () => {
  const record = calls();
  const outcome = await start(fakeDeps(record, { interfaces: LOOPBACK_ONLY }));
  assert.deepEqual(outcome, { ok: false, reason: "no lan address" });
  assert.deepEqual(record.exits, [1]);
  assert.deepEqual(record.logs, ["api-hub failed — no lan address"]);
  // The directory comes first, because the reason has to reach the log.
  assert.deepEqual(record.order, [`mkdir:${SCRATCH}:700`, `mkdir:${SCRATCH}/logs:700`, "exit:1"]);
});

test("a socket path a live hub answers is refused, and nothing is unlinked", async () => {
  const record = calls();
  const outcome = await start(fakeDeps(record, { probeOk: true }));
  assert.deepEqual(outcome, { ok: false, reason: SOCKET_ALREADY_LIVE });
  assert.deepEqual(record.exits, [1]);
  assert.deepEqual(record.logs, [`api-hub failed — ${SOCKET_ALREADY_LIVE}`]);
  assert.equal(record.order.includes(`unlink:${SOCKET}`), false);
  assert.equal(
    record.order.some((step) => step.startsWith(`chmod:${SOCKET}`)),
    false,
  );
});

test("a socket bind that fails is refused with the reason in the log", async () => {
  const record = calls();
  const error = new Error("EACCES: permission denied, bind");
  const outcome = await start(fakeDeps(record, { netError: error }));
  assert.deepEqual(outcome, { ok: false, reason: error.message });
  assert.deepEqual(record.exits, [1]);
  assert.deepEqual(record.logs, [`api-hub failed — ${error.message}`]);
});

test("the log is written through the seam, and a log write that fails is swallowed", async () => {
  const record = calls();
  const outcome = await start(fakeDeps(record, { logWriteFails: true }));
  assert.equal(outcome.ok, true);
  assert.deepEqual(record.logs, []);
  assert.equal(record.exits.length, 0);
});

test("modes: the state directory is 0700 and the socket is chmodded 0600 explicitly", async () => {
  assert.equal(HUB_DIR_MODE, 0o700);
  assert.equal(HUB_FILE_MODE, 0o600);
  const record = calls();
  const outcome = await start(fakeDeps(record));
  assert.equal(outcome.ok, true);
  const chmodStep = record.order.find((step) => step.startsWith(`chmod:${SOCKET}`));
  assert.equal(chmodStep, `chmod:${SOCKET}:600`);
  assert.equal(record.order.filter((step) => step.startsWith("mkdir:")).length, 2);
  assert.deepEqual(
    record.order.filter((step) => step.startsWith("mkdir:")).map((step) => step.slice(-3)),
    ["700", "700"],
  );
});

test("startup arms the single keepalive ticker at keepaliveMs", async () => {
  const record = calls();
  const outcome = await start(fakeDeps(record));
  assert.equal(outcome.ok, true);
  const ticker = record.timers.filter((timer) => timer.ms === DEFAULTS.keepaliveMs);
  assert.equal(ticker.length, 1);
});

// --- routes -----------------------------------------------------------------

test("GET /api/harnesses lists published rows with the protocol tag", async () => {
  const env = hub();
  assert.deepEqual(JSON.parse(get(env, "/api/harnesses").bodies[0] ?? ""), {
    protocol: PROTOCOL,
    harnesses: [],
  });
  bridge(env);
  bridge(env, { id: otherHarness.id, harness: otherHarness });
  const res = get(env, "/api/harnesses");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
    protocol: PROTOCOL,
    harnesses: [harness, otherHarness],
  });
  await env.router.handle(testRequest({ url: "/api/harnesses" }), testResponse());
});

test("GET /api/health carries the seven §3 fields", async () => {
  const env = hub();
  const socket = bridge(env);
  socket.emit(`${JSON.stringify({ type: "state", harness, drops: 4 })}\n`);
  get(env, "/api/harness/a1b2c3/stream");
  const health = JSON.parse(get(env, "/api/health").bodies[0] ?? "") as HealthResponse;
  assert.deepEqual(health, {
    protocol: PROTOCOL,
    uptime: 10_000,
    bindAddress: "192.168.4.32",
    advertisedName: "sams-macbook-pro.local",
    bridges: 1,
    clients: 1,
    drops: 4,
  });
});

test("health reports one summed drops: the hub SSE counter plus the bridges' counts", async () => {
  const env = hub({ sseQueueFrames: 1 });
  const socket = bridge(env);
  const res = testResponse(0);
  await env.router.handle(testRequest({ url: "/api/harness/a1b2c3/stream" }), res);
  // Backpressure is real in this fixture: writes report false, so the queue fills.
  socket.emit(`${JSON.stringify({ type: "state", harness, drops: 3 })}\n`);
  const sumBefore = JSON.parse(get(env, "/api/health").bodies[0] ?? "") as HealthResponse;
  assert.deepEqual(
    { bridge: env.registry.bridgeDrops(), hub: env.router.drops() - env.registry.bridgeDrops() },
    { bridge: 3, hub: 0 },
  );
  assert.equal(sumBefore.drops, 3);
  socket.emit(`${JSON.stringify({ type: "delta", at: 1, text: "one" })}\n`);
  socket.emit(`${JSON.stringify({ type: "delta", at: 2, text: "two" })}\n`);
  const sumAfter = JSON.parse(get(env, "/api/health").bodies[0] ?? "") as HealthResponse;
  assert.equal(sumAfter.drops, 5);
  assert.equal(env.router.drops(), 5);
  assert.equal(res.ended, 0);
});

test("an unknown harness id is 404 not_found on history, stream, chat and abort", async () => {
  const env = hub();
  const codes = ["/api/harness/zzzzzz/history", "/api/harness/zzzzzz/stream"];
  const bodies = await Promise.all(
    codes.map(async (url) => {
      const res = testResponse();
      await env.router.handle(testRequest({ url }), res);
      return res;
    }),
  );
  const posts = await Promise.all(
    ["/api/harness/zzzzzz/chat", "/api/harness/zzzzzz/abort"].map(async (url) => {
      const res = testResponse();
      await env.router.handle(
        testRequest({ url, method: "POST", headers: JSON_HEADERS, body: '{"message":"x"}' }),
        res,
      );
      return res;
    }),
  );
  for (const res of [...bodies, ...posts]) {
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
      ok: false,
      code: "not_found",
      error: "no such harness",
    });
  }
  assert.equal(FAILURE_STATUS.not_found, 404);
});

test("a path that is not a route is 404 text, and so is a non-GET non-POST method", async () => {
  const env = hub();
  const plain = ["/nope", "/webfoo/app.js", "/api/harness/a1b2c3", "/api"];
  const responses = await Promise.all(
    plain.map(async (url) => {
      const res = testResponse();
      await env.router.handle(testRequest({ url }), res);
      return res;
    }),
  );
  for (const res of responses) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.headers, { "Content-Type": "text/plain; charset=utf-8" });
    assert.equal(res.bodies[0], "not found\n");
  }
  const method = testResponse();
  await env.router.handle(testRequest({ url: "/api/health", method: "DELETE" }), method);
  assert.equal(method.status, 404);
});

test("a GET on chat and on abort is 404 text and forwards nothing, while POST and GET history are unchanged (§3)", async () => {
  const env = hub();
  const socket = bridge(env);
  const actions = ["chat", "abort"];
  const gets = await Promise.all(
    actions.map(async (action) => {
      const res = testResponse();
      // Not awaited to completion: on the 404 path the answer is already written,
      // and a forwarding path would leave it pending with no reply.
      void env.router.handle(testRequest({ url: `/api/harness/${harness.id}/${action}` }), res);
      await flush();
      return res;
    }),
  );
  for (const res of gets) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.headers, { "Content-Type": "text/plain; charset=utf-8" });
    assert.equal(res.bodies[0], "not found\n");
  }
  const forwarded = sentLines(socket).filter(
    (line) => line.type === "history" || line.type === "chat" || line.type === "abort",
  );
  assert.deepEqual(forwarded, [], "no GET reached a bridge (§3: chat and abort are POST-only)");

  const chat = await answered(
    env,
    {
      url: `/api/harness/${harness.id}/chat`,
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ message: "text" }),
    },
    socket,
  );
  assert.equal(chat.status, 200);
  assert.deepEqual(JSON.parse(chat.bodies[0] ?? ""), { ok: true });
  const chatLine = sentLines(socket).at(-1);
  assert.deepEqual(
    chatLine,
    { type: "chat", reqId: chatLine?.reqId ?? "", kind: "auto", message: "text" },
    "POST chat forwards exactly as before",
  );

  const abort = await answered(
    env,
    {
      url: `/api/harness/${harness.id}/abort`,
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    },
    socket,
  );
  assert.equal(abort.status, 200);
  assert.deepEqual(JSON.parse(abort.bodies[0] ?? ""), { ok: true });
  const abortLine = sentLines(socket).at(-1);
  assert.deepEqual(
    abortLine,
    { type: "abort", reqId: abortLine?.reqId ?? "" },
    "POST abort forwards exactly as before",
  );

  const history = await answered(env, { url: `/api/harness/${harness.id}/history` }, socket);
  assert.equal(history.status, 200);
  assert.deepEqual(JSON.parse(history.bodies[0] ?? ""), { protocol: PROTOCOL, turns: [turn] });
  const historyLine = sentLines(socket).at(-1);
  assert.deepEqual(
    historyLine,
    { type: "history", reqId: historyLine?.reqId ?? "" },
    "GET history is the one GET that forwards a bridge request",
  );
});

test("GET / serves index.html with no-store, and /web/* serves under the prefix", async () => {
  const env = hub();
  const index = testResponse();
  await env.router.handle(testRequest({ url: "/?x=1" }), index);
  assert.equal(index.status, 200);
  assert.equal(index.headers?.["Cache-Control"], "no-store");
  assert.equal(index.headers?.["Content-Type"], "text/html; charset=utf-8");
  assert.equal(index.bodies[0], WEB_FILES["/fake/web/index.html"]);
  const asset = testResponse();
  await env.router.handle(testRequest({ url: "/web/app.js" }), asset);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers?.["Content-Type"], "text/javascript; charset=utf-8");
  const missing = testResponse();
  await env.router.handle(testRequest({ url: "/web/gone.js" }), missing);
  assert.equal(missing.status, 404);
});

// --- correlation ------------------------------------------------------------

test("chat forwards a chat line with reqId, kind and message, and the reply answers {ok:true}", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = await answered(
    env,
    {
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ type: "steer", message: "steer text" }),
    },
    socket,
  );
  const forwarded = sentLines(socket).at(-1);
  assert.deepEqual(forwarded, {
    type: "chat",
    reqId: forwarded?.reqId ?? "",
    kind: "steer",
    message: "steer text",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), { ok: true });
});

test("history correlates by reqId and answers with the bridge's turns", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = await answered(env, { url: "/api/harness/a1b2c3/history" }, socket);
  const forwarded = sentLines(socket).at(-1);
  assert.deepEqual(forwarded, { type: "history", reqId: forwarded?.reqId ?? "" });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), { protocol: PROTOCOL, turns: [turn] });
});

test("abort forwards abort with a reqId and answers {ok:true}", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = await answered(
    env,
    { url: "/api/harness/a1b2c3/abort", method: "POST", headers: JSON_HEADERS, body: "{}" },
    socket,
  );
  const forwarded = sentLines(socket).at(-1);
  assert.deepEqual(forwarded, { type: "abort", reqId: forwarded?.reqId ?? "" });
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), { ok: true });
});

test("no reply within requestTimeoutMs answers 504 with code timeout", async () => {
  const env = hub({ requestTimeoutMs: 50 });
  const socket = bridge(env);
  const res = testResponse();
  const handled = env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ message: "hello" }),
    }),
    res,
  );
  await flush();
  const timeout = env.record.timers.find((timer) => timer.ms === 50);
  assert.notEqual(timeout, undefined);
  timeout?.fire();
  await handled;
  assert.equal(res.status, 504);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
    ok: false,
    code: "timeout",
    error: "the harness did not answer",
  });
  // A late reply for a bounded request changes nothing.
  socket.emit(
    `${JSON.stringify({ type: "reply", reqId: lastReqId(socket), ok: true, data: {} })}\n`,
  );
  assert.equal(res.ended, 1);
});

test("a history reply with no turns array answers 502 bridge_error, never the silence 504", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = testResponse();
  const handled = env.router.handle(testRequest({ url: "/api/harness/a1b2c3/history" }), res);
  await flush();
  const reqId = lastReqId(socket);
  socket.emit(`${JSON.stringify({ type: "reply", reqId, ok: true, data: { turns: 3 } })}\n`);
  await handled;
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
    ok: false,
    code: "bridge_error",
    error: "the harness did not answer with turns",
  });
});

test("an ok:false bridge reply answers 502 bridge_error with the bridge's own error text", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = testResponse();
  const handled = env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ message: "hello" }),
    }),
    res,
  );
  await flush();
  const reqId = lastReqId(socket);
  socket.emit(
    `${JSON.stringify({ type: "reply", reqId, ok: false, error: "no provider model selected" })}\n`,
  );
  await handled;
  assert.equal(res.status, 502);
  // §3: `ok: false` is an explicit bridge-side refusal, so its own error text
  // reaches the client at 502 `bridge_error`.
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
    ok: false,
    code: "bridge_error",
    error: "no provider model selected",
  });
  assert.equal(FAILURE_STATUS.bridge_error, 502);
  // The refusal answers the request: the request timeout has nothing left to say.
  env.record.timers.find((timer) => timer.ms === config.requestTimeoutMs)?.fire();
  assert.equal(res.ended, 1);
  assert.deepEqual(env.logs, [`bridge replied ok:false to ${reqId} — no provider model selected`]);
});

test("a reply whose reqId its bridge was never sent resolves nothing and is logged", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = testResponse();
  const handled = env.router.handle(testRequest({ url: "/api/harness/a1b2c3/history" }), res);
  await flush();
  // An answer on a bridge that never received the request correlates with nothing
  // that bridge may answer, so it resolves nothing and the fact is logged (§3).
  socket.emit(
    `${JSON.stringify({ type: "reply", reqId: "r999", ok: true, data: { turns: [turn] } })}\n`,
  );
  await flush();
  assert.equal(res.ended, 0);
  assert.deepEqual(env.logs, [
    `bridge ${harness.id} replied to r999 — matched no forwarded request on that bridge`,
  ]);
  // The real request keeps its own requestTimeoutMs and answers 504 on expiry.
  env.record.timers.find((timer) => timer.ms === config.requestTimeoutMs)?.fire();
  await handled;
  assert.equal(res.status, 504);
  assert.deepEqual(JSON.parse(res.bodies[0] ?? ""), {
    ok: false,
    code: "timeout",
    error: "the harness did not answer",
  });
});

test("a reply is scoped to the bridge that answered: a reqId on the wrong bridge resolves nothing", async () => {
  const env = hub();
  const socketA = bridge(env);
  const socketB = bridge(env, { id: otherHarness.id, harness: otherHarness });
  const resA = testResponse();
  const resB = testResponse();
  const handledA = env.router.handle(testRequest(chatSpecFor(harness.id)), resA);
  await flush();
  const reqIdA = lastReqId(socketA);
  const handledB = env.router.handle(testRequest(chatSpecFor(otherHarness.id)), resB);
  await flush();
  const reqIdB = lastReqId(socketB);
  // Bridge B answers with the reqId that was forwarded to bridge A: the same id,
  // the wrong bridge. It answers nothing, and it is logged (§3).
  socketB.emit(`${JSON.stringify({ type: "reply", reqId: reqIdA, ok: true, data: null })}\n`);
  await flush();
  assert.equal(resA.ended, 0);
  assert.equal(resB.ended, 0);
  assert.deepEqual(env.logs, [
    `bridge ${otherHarness.id} replied to ${reqIdA} — matched no forwarded request on that bridge`,
  ]);
  // The bridge that owns the request answers its own reqId: only B resolves.
  socketB.emit(`${JSON.stringify({ type: "reply", reqId: reqIdB, ok: true, data: null })}\n`);
  await handledB;
  assert.equal(resB.status, 200);
  assert.deepEqual(JSON.parse(resB.bodies[0] ?? ""), { ok: true });
  assert.equal(resA.ended, 0);
  // A keeps its own requestTimeoutMs and reaches 504 `timeout` on expiry.
  const timeout = env.record.timers.find((timer) => timer.ms === config.requestTimeoutMs);
  assert.notEqual(timeout, undefined);
  timeout?.fire();
  await handledA;
  assert.equal(resA.status, 504);
  assert.deepEqual(JSON.parse(resA.bodies[0] ?? ""), {
    ok: false,
    code: "timeout",
    error: "the harness did not answer",
  });
});

test("a bridge that disconnects with a pending request answers it 502 bridge_error", async () => {
  const env = hub();
  const socketA = bridge(env);
  bridge(env, { id: otherHarness.id, harness: otherHarness });
  const resA = testResponse();
  const resB = testResponse();
  const handledA = env.router.handle(testRequest(chatSpecFor(harness.id)), resA);
  await flush();
  const reqIdA = lastReqId(socketA);
  const handledB = env.router.handle(testRequest(chatSpecFor(otherHarness.id)), resB);
  await flush();
  // A's answers can no longer arrive, so its request is answered at once (§3).
  socketA.close();
  await handledA;
  assert.equal(resA.status, 502);
  assert.deepEqual(JSON.parse(resA.bodies[0] ?? ""), {
    ok: false,
    code: "bridge_error",
    error: "the harness disconnected",
  });
  assert.deepEqual(env.logs, [
    `bridge ${harness.id} disconnected — ${reqIdA} answered as bridge_error`,
  ]);
  // The answered request's timeout has nothing left to say.
  const timers = env.record.timers.filter((timer) => timer.ms === config.requestTimeoutMs);
  timers[0]?.fire();
  assert.equal(resA.ended, 1);
  // The other bridge's request is untouched: it stays pending and expires as 504.
  assert.equal(resB.ended, 0);
  timers[1]?.fire();
  await handledB;
  assert.equal(resB.status, 504);
  assert.deepEqual(JSON.parse(resB.bodies[0] ?? ""), {
    ok: false,
    code: "timeout",
    error: "the harness did not answer",
  });
});

test("requests are correlated by distinct reqIds, each answered by its own reply", async () => {
  const env = hub();
  const socket = bridge(env);
  const first = testResponse();
  const second = testResponse();
  const firstHandled = env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ type: "auto", message: "one" }),
    }),
    first,
  );
  await flush();
  const secondHandled = env.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/abort",
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    }),
    second,
  );
  await flush();
  const lines = sentLines(socket).slice(2);
  assert.deepEqual(
    lines.map((line) => line.type),
    ["chat", "abort"],
  );
  const reqIds = lines.map((line) => String(line.reqId ?? ""));
  assert.equal(new Set(reqIds).size, 2);
  socket.emit(`${JSON.stringify({ type: "reply", reqId: reqIds[1], ok: true, data: null })}\n`);
  await secondHandled;
  assert.equal(second.ended, 1);
  assert.equal(first.ended, 0);
  socket.emit(`${JSON.stringify({ type: "reply", reqId: reqIds[0], ok: true, data: null })}\n`);
  await firstHandled;
  assert.equal(first.ended, 1);
});

// --- POST guards ------------------------------------------------------------

test("a POST body past the ceiling is destroyed and answered 413 invalid_command, and reaches no bridge (§7)", async () => {
  const env = hub();
  const socket = bridge(env);
  const before = socket.written.length;
  // A valid chat body, 70 KiB of it, arriving in two chunks: the ceiling bites
  // mid-body, before the body is ever parsed (§7).
  const body = chatBodyOfBytes(70 * 1024);
  const mid = Math.floor(body.length / 2);
  const req = testRequest({
    url: "/api/harness/a1b2c3/chat",
    method: "POST",
    headers: JSON_HEADERS,
    body: [body.slice(0, mid), body.slice(mid)],
  });
  const res = testResponse();
  const handled = env.router.handle(req, res);
  await flush();
  // A hub that accepted the body would have forwarded it: answer it, so the
  // request settles in both the refused and the accepted case.
  if (socket.written.length > before) socket.emit(replyLine(lastReqId(socket)));
  await handled;
  assert.equal(res.status, 413, "a body past the ceiling is 413 (§7)");
  const answer = JSON.parse(res.bodies.join("")) as { code?: string; error?: string };
  assert.equal(answer.code, "invalid_command", "the §7 guard shape: invalid_command in a 413");
  assert.equal(String(answer.error).includes("65536"), true, "the answer names the ceiling");
  assert.equal(req.destroyed, 1, "the request is destroyed at the ceiling (§7)");
  assert.deepEqual(sentLines(socket).slice(before), [], "nothing was forwarded to a bridge (§5)");
});

test("a POST body under the ceiling is read and forwarded unchanged, and the request is never destroyed (§7)", async () => {
  const env = hub();
  const socket = bridge(env);
  const message = "x".repeat(40 * 1024);
  const req = testRequest({
    url: "/api/harness/a1b2c3/chat",
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ type: "auto", message }),
  });
  const res = testResponse();
  const handled = env.router.handle(req, res);
  await flush();
  socket.emit(replyLine(lastReqId(socket)));
  await handled;
  assert.equal(res.status, 200, "a body under the ceiling is answered as today");
  assert.deepEqual(JSON.parse(res.bodies.join("")), { ok: true });
  assert.equal(req.destroyed, 0, "a body under the ceiling is never destroyed");
  const chat = sentLines(socket).find((line) => line.type === "chat");
  assert.equal(chat?.kind, "auto", "the delivery kind is forwarded as today");
  assert.equal(chat?.message, message, "the whole message reaches the bridge unchanged");
});

test("the POST body ceiling is 64 KiB, enforced at the byte: exactly the ceiling passes, one byte past is 413 (§7)", async () => {
  assert.equal(MAX_BODY_BYTES, 64 * 1024, "the §7 ceiling is 64 KiB");

  // Exactly the ceiling: read, guarded, forwarded like any other body.
  const at = hub();
  const socketAt = bridge(at);
  const beforeAt = socketAt.written.length;
  const bodyAt = chatBodyOfBytes(MAX_BODY_BYTES);
  assert.equal(bodyAt.length, MAX_BODY_BYTES, "the body is exactly the ceiling");
  const resAt = testResponse();
  const handledAt = at.router.handle(
    testRequest({
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: bodyAt,
    }),
    resAt,
  );
  await flush();
  socketAt.emit(replyLine(lastReqId(socketAt)));
  await handledAt;
  assert.equal(resAt.status, 200, "a body at the ceiling is accepted");
  assert.deepEqual(JSON.parse(resAt.bodies.join("")), { ok: true });
  assert.equal(sentLines(socketAt).slice(beforeAt).length, 1, "and forwarded to the bridge");

  // One byte past it: destroyed, 413, forwarded to no bridge.
  const over = hub();
  const socketOver = bridge(over);
  const beforeOver = socketOver.written.length;
  const reqOver = testRequest({
    url: "/api/harness/a1b2c3/chat",
    method: "POST",
    headers: JSON_HEADERS,
    body: chatBodyOfBytes(MAX_BODY_BYTES + 1),
  });
  const resOver = testResponse();
  const handledOver = over.router.handle(reqOver, resOver);
  await flush();
  if (socketOver.written.length > beforeOver) socketOver.emit(replyLine(lastReqId(socketOver)));
  await handledOver;
  assert.equal(resOver.status, 413, "one byte past the ceiling is 413 (§7)");
  assert.equal(reqOver.destroyed, 1, "and the request is destroyed");
  assert.deepEqual(sentLines(socketOver).slice(beforeOver), [], "and forwarded to no bridge");
});

test("a POST that is not application/json is 400 invalid_command and never reaches a bridge", async () => {
  const env = hub();
  const socket = bridge(env);
  const types = ["text/plain", "application/x-www-form-urlencoded", "application/jsonp"];
  const responses = await Promise.all(
    types.map(async (contentType) => {
      const res = testResponse();
      await env.router.handle(
        testRequest({
          url: "/api/harness/a1b2c3/chat",
          method: "POST",
          headers: { "content-type": contentType },
          body: JSON.stringify({ message: "x" }),
        }),
        res,
      );
      return res;
    }),
  );
  for (const res of responses) {
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.bodies[0] ?? "").code, "invalid_command");
  }
  const noType = testResponse();
  await env.router.handle(
    testRequest({ url: "/api/harness/a1b2c3/abort", method: "POST", body: "{}" }),
    noType,
  );
  assert.equal(noType.status, 400);
  assert.deepEqual(
    sentLines(socket).map((line) => line.type),
    ["welcome", "clients"],
  );
});

test("a non-string message, a non-object body and unparsable JSON are all invalid_command", async () => {
  const env = hub();
  const socket = bridge(env);
  const bodies = ['{"message":7}', '{"noMessage":"x"}', "not json", "[]", "null", '"text"'];
  const responses = await Promise.all(
    bodies.map(async (body) => {
      const res = testResponse();
      await env.router.handle(
        testRequest({
          url: "/api/harness/a1b2c3/chat",
          method: "POST",
          headers: JSON_HEADERS,
          body,
        }),
        res,
      );
      return res;
    }),
  );
  for (const res of responses) {
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.bodies[0] ?? "").code, "invalid_command");
  }
  assert.equal(sentLines(socket).length, 2);
});

test("a chat body with no type forwards kind auto; a type present must be one of the three", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = await answered(
    env,
    {
      url: "/api/harness/a1b2c3/chat",
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ message: "continue" }),
    },
    socket,
  );
  assert.equal(sentLines(socket).at(-1)?.kind, "auto");
  assert.equal(DEFAULT_CHAT_TYPE, "auto");
  assert.equal(res.status, 200);
  const kinds: ChatType[] = ["steer", "followUp"];
  const accepted = await chatsAccepted(env, socket, kinds);
  assert.deepEqual(accepted, [200, 200]);
  const rejected = ["nope", "AUTO", "queue", 7, null];
  const refusals = await Promise.all(
    rejected.map(async (type) => {
      const response = testResponse();
      await env.router.handle(
        testRequest({
          url: "/api/harness/a1b2c3/chat",
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ type, message: "text" }),
        }),
        response,
      );
      return response;
    }),
  );
  for (const response of refusals) {
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.bodies[0] ?? "").code, "invalid_command");
  }
});

test("an absent Origin is accepted; a foreign Origin is rejected; the hub's own origins pass", async () => {
  const env = hub();
  const socket = bridge(env);
  const acceptedOrigins = [
    "http://sams-macbook-pro.local:4599",
    "http://192.168.4.32:4599",
    "http://sams-macbook-pro.local:4599/",
  ];
  const accepted = await chatOrigins(env, socket, acceptedOrigins);
  assert.deepEqual(accepted, [200, 200, 200]);
  const foreign = ["http://elsewhere.local:4599", "http://192.168.4.32:9999", "null", ""];
  const rejected = await Promise.all(
    foreign.map(async (origin) => {
      const res = testResponse();
      await env.router.handle(testRequest(chatSpec({ origin })), res);
      return res;
    }),
  );
  for (const res of rejected) {
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.bodies[0] ?? "").code, "invalid_command");
  }
  const absent = await answered(env, chatSpec({}), socket);
  assert.equal(absent.status, 200);
});

test("the hub's own mixed-case name passes the Origin guard in every case (§7)", async () => {
  const env = hub({ advertiseHost: MIXED_CASE_HOST });
  bridge(env);
  // A browser lowercases the `Origin` host, so the page loaded from
  // `http://Mac-Pro.Local:4599` arrives as `http://mac-pro.local:4599`. Every
  // spelling of the hub's own name is the hub's own origin (§7).
  const own = [
    "http://Mac-Pro.Local:4599",
    "http://mac-pro.local:4599",
    "http://MAC-PRO.LOCAL:4599",
    "http://MaC-PrO.LoCaL:4599",
    "http://mac-pro.local:4599/",
  ];
  const verdicts = await Promise.all(own.map(async (origin) => originVerdict(env, origin)));
  assert.deepEqual(verdicts, [
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
  ]);
  const absent = await originVerdict(env, undefined);
  assert.equal(absent, GUARD_PASSED);
});

test("the bindAddress side of the Origin guard folds case as well (§7)", async () => {
  const env = hub({ advertiseHost: MIXED_CASE_HOST, bindHost: "Desk-GW.Local" });
  bridge(env);
  const own = [
    "http://Desk-GW.Local:4599",
    "http://desk-gw.local:4599",
    "http://DESK-GW.LOCAL:4599",
    "http://Mac-Pro.Local:4599",
    "http://mac-pro.local:4599",
  ];
  const verdicts = await Promise.all(own.map(async (origin) => originVerdict(env, origin)));
  assert.deepEqual(verdicts, [
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
    GUARD_PASSED,
  ]);
});

test("a foreign Origin is refused in every case (§7)", async () => {
  const env = hub({ advertiseHost: MIXED_CASE_HOST });
  bridge(env);
  const foreign = [
    "http://Elsewhere.Local:4599",
    "http://elsewhere.local:4599",
    "http://ELSEWHERE.LOCAL:4599",
    "http://mac-pro.local.example:4599",
    "http://MAC-PRO.LOCAL:9999",
    "null",
    "",
  ];
  const verdicts = await Promise.all(foreign.map(async (origin) => originVerdict(env, origin)));
  assert.deepEqual(
    verdicts,
    foreign.map(() => GUARD_REFUSED),
  );
});

// --- SSE --------------------------------------------------------------------

test("a stream flushes headers, then opens with the cached state frame, with no bridge round-trip", async () => {
  const env = hub();
  const socket = bridge(env);
  const before = socket.written.length;
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  assert.deepEqual(res.events.slice(0, 3), ["writeHead:200", "flushHeaders", "write"]);
  assert.deepEqual(res.headers, SSE_HEADERS);
  const opening = framesOf(res)[0];
  assert.equal(opening?.type, "state");
  // The opening frame is the harness object cached at register, stamped by the hub.
  assert.deepEqual(opening?.payload, harness);
  assert.equal(typeof opening?.at, "number");
  const after = sentLines(socket).slice(before);
  // No bridge round-trip: the stream opens from the harness object cached at
  // register, and the bridge is only told about the new subscriber (§3).
  assert.deepEqual(after, [{ type: "clients", count: 1 }]);
  assert.equal(
    after.some((line) => line.type === "history"),
    false,
  );
  assert.deepEqual(sentLines(socket).slice(-1), [{ type: "clients", count: 1 }]);
});

test("a bridge user line reaches the client stream as a user frame, in order with the deltas (C11)", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  assert.equal(framesOf(res)[0]?.type, "state", "the cached state frame opens the stream (§3)");
  socket.emit(
    [
      { type: "user", at: 11, text: "page send", origin: "bridge", reqId: "r5" },
      { type: "delta", at: 12, text: "assistant text" },
      { type: "turn_end", at: 13, id: "entry-1", stopped: "aborted" },
      { type: "user", at: 14, text: "desk type", origin: "local" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
  assert.deepEqual(framesOf(res).slice(1), [
    { type: "user", at: 11, text: "page send", origin: "bridge", reqId: "r5" },
    { type: "delta", at: 12, text: "assistant text" },
    { type: "turn_end", at: 13, id: "entry-1", stopped: "aborted" },
    { type: "user", at: 14, text: "desk type", origin: "local" },
  ]);
  assert.deepEqual(env.logs, [], "forwarded frames say nothing: no coalescing, no re-stamping");
});

test("a malformed user line never reaches a client stream and is logged (C11 wire validation)", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  const before = res.bodies.length;
  socket.emit(`${JSON.stringify({ type: "user", at: 21, text: "no origin" })}\n`);
  socket.emit(`${JSON.stringify({ type: "user", at: 22, origin: "local" })}\n`);
  socket.emit(
    `${JSON.stringify({ type: "user", at: 23, text: "bad reqId", origin: "bridge", reqId: 7 })}\n`,
  );
  assert.equal(res.bodies.length, before, "nothing was written to the stream");
  assert.equal(env.logs.filter((line) => line.includes("malformed user frame")).length, 3);
});

test("the pre-C11 protocol tag is refused at the hub surface: no row, logged, socket closed (C11 ruling 4)", async () => {
  const env = hub();
  const refused = bridge(env, { id: "oldh01", protocol: "1" });
  assert.equal(env.registry.bridges(), 0);
  assert.equal(env.registry.harness("oldh01"), null);
  assert.equal(refused.destroyed, 1, "the hub closes the socket of a refused bridge (§5)");
  assert.deepEqual(refused.written, [], "no welcome reaches a refused bridge");
  assert.match(env.logs.join("\n"), /reported 1, hub protocol is 2 — registration refused/);
  // A "2" bridge on the same hub registers normally, and discovery shows only it.
  const accepted = bridge(env, { id: "newh02" });
  const listed = get(env, "/api/harnesses");
  await flush();
  const rows = JSON.parse(listed.bodies[0] ?? "{}") as { protocol?: string; harnesses?: unknown[] };
  assert.equal(rows.protocol, "2", "the hub reports its own tag (§2, §10)");
  assert.equal(accepted.destroyed, 0, "a protocol-2 bridge keeps its socket");
  assert.equal(env.registry.bridges(), 1, "the refused bridge contributed no row (C11 ruling 4)");
});

test("a stream closes the moment its bridge disconnects", async () => {
  const env = hub();
  const socket = bridge(env);
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  assert.equal(env.router.streams(), 1);
  socket.close();
  assert.equal(env.router.streams(), 0);
  assert.equal(res.ended, 1);
  assert.equal(env.registry.clients(), 0);
  // The socket died with its last count: a pruned bridge is told nothing.
  assert.deepEqual(sentLines(socket).at(-1), { type: "clients", count: 1 });
  // A stream closed by its client unsubscribes too.
  const second = bridge(env);
  const res2 = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  res2.fireEnd();
  assert.equal(env.router.streams(), 0);
  assert.equal(env.registry.clients(), 0);
  assert.deepEqual(sentLines(second).slice(-1), [{ type: "clients", count: 0 }]);
});

test("the SSE queue drops the oldest frame, says nothing, and counts it", async () => {
  const env = hub({ sseQueueFrames: 2 });
  const socket = bridge(env, { harness: { ...harness, idle: false } });
  const res = testResponse(1);
  await env.router.handle(testRequest({ url: "/api/harness/a1b2c3/stream" }), res);
  const writtenFrames = (): WireLine[] => framesOf(res);
  assert.equal(writtenFrames()[0]?.type, "state");
  // The client stops draining after the opening frame, so the queue fills up.
  socket.emit(`${JSON.stringify({ type: "delta", at: 1, text: "one" })}\n`);
  socket.emit(`${JSON.stringify({ type: "delta", at: 2, text: "two" })}\n`);
  socket.emit(`${JSON.stringify({ type: "delta", at: 3, text: "three" })}\n`);
  socket.emit(`${JSON.stringify({ type: "delta", at: 4, text: "four" })}\n`);
  socket.emit(`${JSON.stringify({ type: "delta", at: 5, text: "five" })}\n`);
  assert.equal(env.router.drops(), 2);
  // Silent: nothing about a drop is written, and the dropped frames never arrive.
  for (const frame of writtenFrames()) {
    assert.notEqual(frame.type, undefined);
  }
  assert.equal(res.events.filter((event) => event === "write").length, 2);
  assert.deepEqual(
    writtenFrames().map((frame) => frame.type),
    ["state", "delta"],
  );
  assert.equal(
    res.bodies.some((body) => body.includes("three")),
    false,
  );
  assert.equal(res.bodies.at(-1)?.includes("one"), true);
});

test("a stalled stream resumes on the response's drain and delivers what it queued, in order (§5)", async () => {
  const env = hub({ sseQueueFrames: 4 });
  const socket = bridge(env, { harness: { ...harness, idle: false } });
  // The client accepts one frame and stops draining: every write after it answers
  // `false`, the way `http.ServerResponse#write` does past the high-water mark.
  const res = testResponse(1);
  await env.router.handle(testRequest({ url: "/api/harness/a1b2c3/stream" }), res);
  const deltas = (): string[] =>
    framesOf(res)
      .filter((frame) => frame.type === "delta")
      .map((frame) => String(frame.text ?? ""));
  const writes = (): number => res.events.filter((event) => event === "write").length;
  const emit = (index: number): void => {
    socket.emit(`${JSON.stringify({ type: "delta", at: index, text: String(index) })}\n`);
  };

  assert.deepEqual(
    framesOf(res).map((frame) => frame.type),
    ["state"],
    "the opening frame is accepted",
  );
  assert.equal(res.drainBindings, 1, "the stream binds the response's drain event (§5)");

  // The writer stops handing frames to the socket the moment `write` says false,
  // and the bounded queue absorbs the rest (§5).
  emit(1);
  assert.equal(writes(), 2, "the accepted opening frame, then the refused delta write");
  for (let index = 2; index <= 6; index += 1) emit(index);
  assert.equal(writes(), 2, "nothing more is handed to the socket while it is stalled");
  assert.deepEqual(deltas(), ["1"], "only the one frame the stalled socket was handed");
  assert.equal(env.router.drops(), 1, "the queue is held at the cap and the overflow counts");

  // The client recovers: the response's `drain` is the hub's cue that writing may
  // resume. Each resume hands one accepted frame and the one that answers false,
  // so the frames queued during the stall go out in order and the queue empties (§5).
  res.fireDrain();
  assert.deepEqual(
    deltas(),
    ["1", "3", "4"],
    "the resume hands the queue over in order: the oldest frame queued during the stall goes first",
  );
  assert.equal(writes(), 4, "one accepted frame, then the next write answers false again");
  res.fireDrain();
  assert.deepEqual(
    deltas(),
    ["1", "3", "4", "5", "6"],
    "the frames queued during the stall are delivered after it, in order, and the queue empties",
  );
  assert.equal(writes(), 6, "the stalled stream is writing again");
  assert.equal(env.router.drops(), 1, "a stall costs frames only past the cap");
  assert.equal(
    env.router.streams(),
    1,
    "the stream is alive: a recovered client keeps receiving frames",
  );

  // A frame arriving after the resume keeps flowing, so the stream is not a
  // one-shot: the writer is un-stalled, not closed.
  emit(7);
  res.fireDrain();
  assert.deepEqual(deltas().at(-1), "7", "writing continues after the resume");
});

test("the hub's single ticker writes keepalive to every live stream and re-arms itself", async () => {
  const env = hub({ keepaliveMs: 15 });
  bridge(env);
  bridge(env, { id: otherHarness.id, harness: otherHarness });
  const first = get(env, "/api/harness/a1b2c3/stream");
  const second = get(env, "/api/harness/d4e5f6/stream");
  await flush();
  env.router.startTicker();
  const ticker = (): TestTimer | undefined => env.record.timers.find((t) => t.ms === 15);
  ticker()?.fire();
  ticker()?.fire();
  assert.equal(keepaliveCount(first), 2);
  assert.equal(keepaliveCount(second), 2);
  assert.equal(env.record.timers.filter((timer) => timer.ms === 15).length, 3);
  env.router.close();
  const after = env.record.timers.findLast((timer) => timer.ms === 15);
  assert.equal(after?.cancelled, true);
  assert.equal(env.router.streams(), 0);
});

test("keepalive frames keep flowing to a live stream while its bridge stays quiet", async () => {
  const env = hub({ keepaliveMs: 15 });
  const socket = bridge(env);
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  env.router.startTicker();
  const frames = framesOf(res).length;
  env.record.timers.find((timer) => timer.ms === 15)?.fire();
  assert.equal(framesOf(res).length, frames + 1);
  assert.equal(sentLines(socket).at(-1)?.type, "clients");
});

// --- grace ------------------------------------------------------------------

test("zero bridges arms the grace exit, and an incoming bridge connection cancels it", async () => {
  const record = calls();
  const deps = fakeDeps(record);
  const outcome = await start(deps);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const handle = outcome.handle;
  const graceTimers = (): TestTimer[] =>
    record.timers.filter((timer) => timer.ms === DEFAULTS.graceMs);
  assert.deepEqual(graceTimers(), []);
  const socket = testSocket();
  handle.registry.attach(socket);
  socket.emit(`${registerLine()}\n`);
  assert.equal(handle.registry.bridges(), 1);
  socket.close();
  const armed = graceTimers();
  assert.equal(armed.length, 1);
  assert.equal(armed[0]?.cancelled, false);
  // Any incoming bridge connection cancels the window before it fires (§5).
  const arriving = testSocket();
  handle.registry.attach(arriving);
  arriving.emit(`${registerLine({ id: otherHarness.id, harness: otherHarness })}\n`);
  assert.equal(handle.registry.bridges(), 1);
  assert.equal(graceTimers()[0]?.cancelled, true);
  assert.deepEqual(record.exits, []);
  arriving.close();
  assert.equal(graceTimers().length, 2);
  graceTimers().at(-1)?.fire();
  assert.deepEqual(record.exits, [0]);
  assert.equal(handle.closed, false);
});

test("grace is not armed while a bridge is connected, and a second zero-crossing re-arms it", async () => {
  const env = hub();
  env.router.startGrace();
  env.router.startGrace();
  assert.equal(env.record.timers.filter((timer) => timer.ms === config.graceMs).length, 1);
  env.router.cancelGrace();
  env.router.cancelGrace();
  const socket = bridge(env);
  assert.equal(env.router.streams(), 0);
  socket.close();
  assert.equal(env.record.timers.filter((timer) => timer.ms === config.graceMs).length, 2);
});

test("close stops the ticker, cancels grace and closes every stream", async () => {
  const env = hub();
  bridge(env);
  const res = get(env, "/api/harness/a1b2c3/stream");
  await flush();
  env.router.startTicker();
  env.router.startGrace();
  env.router.close();
  assert.equal(res.ended, 1);
  assert.equal(env.router.streams(), 0);
  assert.equal(
    env.record.timers.every((timer) => timer.cancelled),
    true,
  );
});
