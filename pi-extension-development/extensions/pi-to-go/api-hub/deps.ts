/**
 * Injectable seams for the api-hub (api-hub only — pi-to-go.md §9 shared-code
 * rule).
 *
 * The hub binds a TCP port, binds and chmods a unix socket, creates the `0700`
 * runtime directory, reads static files, appends its log and exits the process.
 * The repo forbids disk I/O, sockets and temp directories in specs, so every
 * one of those boundaries arrives here as a function: a spec injects a fake and
 * a real bind, chmod, unlink, read, log line and process exit never happen in a
 * test (§5, §11, repo AGENTS.md).
 *
 * `defaultHubDeps()` binds the node built-ins and reads nothing: construction
 * touches no filesystem, no network and no process — every member is a closure
 * over a built-in, called only when used.
 *
 * Imports are `wire.ts` and `config.ts` only (§9): no bridge module, no pi
 * module. This file needs no wire type — sockets are handed opaque strings, and
 * `registry.ts` serializes the messages.
 */

import {
  appendFile,
  chmod as fsChmod,
  mkdir as fsMkdir,
  readFile as fsReadFile,
  stat as fsStat,
  unlink as fsUnlink,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket as NetSocket,
} from "node:net";
import { homedir, hostname, networkInterfaces } from "node:os";
import type { NetworkInterfaces } from "../config.ts";

/** Mode of the runtime state directory the hub creates (§15). */
export const HUB_DIR_MODE = 0o700;
/** Mode of the socket and of the log inside that directory (§15). */
export const HUB_FILE_MODE = 0o600;
/** Budget for one connect-probe of the socket path (§5). */
export const HUB_PROBE_TIMEOUT_MS = 1000;

/** Monotonic-enough clock for uptime, frame `at` values and timers. */
export type Clock = () => number;

/** Handle on one armed timer. */
export interface TimerHandle {
  cancel(): void;
}

/** Timer seam: the keepalive ticker, request timeouts and the grace window. */
export type SetTimer = (ms: number, callback: () => void) => TimerHandle;

/** Process exit seam: bind refusal and grace expiry both end the hub (§5). */
export type ExitProcess = (code: number) => void;

/** Append one line to the hub log; the log file is created `0600` (§15). */
export type AppendLog = (path: string, line: string) => Promise<void>;

/** Create a directory with an explicit mode (`0700` for the state dir). */
export type MakeDir = (path: string, mode: number) => Promise<void>;

/** Set an explicit mode; Node's default socket mode is laxer than `0600` (§5). */
export type Chmod = (path: string, mode: number) => Promise<void>;

/** Remove a path (the stale socket file left by a killed hub — §5). */
export type Unlink = (path: string) => Promise<void>;

/** Outcome of one connect-probe: a hub answers, or the connect is refused. */
export type ProbeOutcome = { ok: true } | { ok: false; error: string };

/** Connect-probe of the socket path, the step that decides on an unlink (§5). */
export type ProbeSocket = (socketPath: string) => Promise<ProbeOutcome>;

/** Whole-file read of one UTF-8/binary file (the static handler's files). */
export type ReadFile = (path: string) => Promise<Uint8Array>;

/** One file's shape. null means the path does not exist. */
export interface FileStat {
  size: number;
  isFile: boolean;
}

/** Stat seam: the static handler needs "exists and is a file", never a listing. */
export type StatFile = (path: string) => Promise<FileStat | null>;

/** Environment reader; the `PI_TO_GO_*` overrides come through it (§10). */
export type ReadEnv = () => Record<string, string | undefined>;

/** `os.hostname()` reader — the advertised-name rule needs it (§2). */
export type ReadHostname = () => string;

/** Home-directory reader — the default socket and log paths hang off it. */
export type ReadHomeDir = () => string;

/** `os.networkInterfaces()` reader; its key order is unsorted (§2). */
export type ReadInterfaces = () => NetworkInterfaces;

/**
 * One bridge connection: JSONL over a unix socket. `write` takes a complete
 * line; the hub appends the newline.
 */
export interface HubSocket {
  write(chunk: string): void;
  onData(listener: (chunk: string) => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: Error) => void): void;
  end(): void;
  destroy(): void;
}

/** New bridge connection; accepting one cancels any grace window (§5). */
export type OnBridgeConnection = (socket: HubSocket) => void;

/**
 * One request as the router sees it. `onData`/`onEnd` cover the POST bodies the
 * guards read; a GET carries no body and fires `onEnd` with no data.
 */
export interface HubRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  onData(listener: (chunk: string) => void): void;
  onEnd(listener: () => void): void;
  onError(listener: (error: Error) => void): void;
  /** Stop reading and drop the request: what the POST body ceiling does (§7). */
  destroy(): void;
}

/**
 * One response as the router writes it. `write` reports backpressure the way
 * `http.ServerResponse.write` does, which is what the bounded SSE queue reads; the
 * matching `onDrain` is the cue that the buffer emptied and writing may resume
 * (§5); `flushHeaders` is the explicit header flush before the first SSE frame (§3).
 */
export interface HubResponse {
  writeHead(status: number, headers: Record<string, string>): void;
  flushHeaders(): void;
  write(chunk: string | Uint8Array): boolean;
  end(chunk?: string | Uint8Array): void;
  onEnd(listener: () => void): void;
  /** Bind the response's `drain` event: the cue that a stalled write resumes (§5). */
  onDrain(listener: () => void): void;
}

/** Handler the HTTP server is built with. */
export type HttpRequestHandler = (req: HubRequest, res: HubResponse) => void;

/** Fire-and-forget log sink an adapter writes its own faults to. */
export type HubLog = (line: string) => void;

/** Handle on the bound TCP server. */
export interface HttpServerHandle {
  listenTcp(port: number, host: string): Promise<void>;
  close(): Promise<void>;
}

/** Handle on the bound unix-socket server. */
export interface NetServerHandle {
  listenUnix(socketPath: string): Promise<void>;
  close(): Promise<void>;
}

/** Build the HTTP server that answers clients, bound to the hub's log sink. */
export type CreateHttpServer = (handler: HttpRequestHandler, log: HubLog) => HttpServerHandle;

/** Build the unix-socket server that answers bridges, bound to the hub's log. */
export type CreateNetServer = (onConnection: OnBridgeConnection, log: HubLog) => NetServerHandle;

/** Everything the hub reaches outside its own process. */
export interface HubDeps {
  now: Clock;
  setTimer: SetTimer;
  exit: ExitProcess;
  appendLog: AppendLog;
  mkdir: MakeDir;
  chmod: Chmod;
  unlink: Unlink;
  probeSocket: ProbeSocket;
  createHttpServer: CreateHttpServer;
  createNetServer: CreateNetServer;
  readFile: ReadFile;
  statFile: StatFile;
  env: ReadEnv;
  hostname: ReadHostname;
  homeDir: ReadHomeDir;
  interfaces: ReadInterfaces;
}

function wrapSocket(socket: NetSocket): HubSocket {
  return {
    write: (chunk) => {
      socket.write(chunk);
    },
    onData: (listener) => {
      socket.on("data", (chunk: Buffer) => {
        listener(chunk.toString("utf8"));
      });
    },
    onClose: (listener) => {
      socket.on("close", listener);
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
    end: () => {
      socket.end();
    },
    destroy: () => {
      socket.destroy();
    },
  };
}

function wrapRequest(req: IncomingMessage): HubRequest {
  return {
    method: req.method ?? "",
    url: req.url ?? "",
    headers: req.headers,
    onData: (listener) => {
      req.on("data", (chunk: Buffer) => {
        listener(chunk.toString("utf8"));
      });
    },
    onEnd: (listener) => {
      req.on("end", listener);
    },
    onError: (listener) => {
      req.on("error", listener);
    },
    destroy: () => {
      req.destroy();
    },
  };
}

function wrapResponse(res: ServerResponse): HubResponse {
  return {
    writeHead: (status, headers) => {
      res.writeHead(status, headers);
    },
    flushHeaders: () => {
      res.flushHeaders();
    },
    write: (chunk) => res.write(chunk),
    end: (chunk) => {
      res.end(chunk);
    },
    onEnd: (listener) => {
      res.on("close", listener);
    },
    onDrain: (listener) => {
      res.on("drain", listener);
    },
  };
}

/**
 * A connect-probe settles exactly once and then tears itself down, so a wedged
 * hub answers as a refusal and never as a hang (§5).
 */
function probeSocket(socketPath: string): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    const settle = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(HUB_PROBE_TIMEOUT_MS, () => {
      settle({ ok: false, error: "probe timeout" });
    });
    socket.on("connect", () => {
      settle({ ok: true });
    });
    socket.on("error", (error: Error) => {
      settle({ ok: false, error: error.message });
    });
    socket.on("close", () => {
      settle({ ok: false, error: "socket closed" });
    });
  });
}

function wrapHttpServer(server: Server, log: HubLog): HttpServerHandle {
  return {
    listenTcp: (port, host) =>
      new Promise<void>((resolve, reject) => {
        const onFailure = (error: Error): void => {
          reject(error);
        };
        server.once("error", onFailure);
        server.listen(port, host, () => {
          server.removeListener("error", onFailure);
          server.on("error", (error: Error) => {
            log(`http socket error: ${error.message}`);
          });
          resolve();
        });
      }),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      server.closeAllConnections();
    },
  };
}

function wrapNetServer(server: NetServer, log: HubLog): NetServerHandle {
  const live = new Set<NetSocket>();
  server.on("connection", (socket) => {
    live.add(socket);
    socket.on("close", () => {
      live.delete(socket);
    });
  });
  return {
    listenUnix: (socketPath) =>
      new Promise<void>((resolve, reject) => {
        const onFailure = (error: Error): void => {
          reject(error);
        };
        server.once("error", onFailure);
        server.listen(socketPath, () => {
          server.removeListener("error", onFailure);
          server.on("error", (error: Error) => {
            log(`bridge socket error: ${error.message}`);
          });
          resolve();
        });
      }),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      for (const socket of live) socket.destroy();
      live.clear();
    },
  };
}

/**
 * The default seams, bound to the node built-ins. Constructing this performs no
 * I/O: every member is a closure over a built-in, called only when used.
 */
export function defaultHubDeps(): HubDeps {
  return {
    now: () => Date.now(),
    setTimer: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return {
        cancel: () => {
          clearTimeout(timer);
        },
      };
    },
    exit: (code) => {
      process.exit(code);
    },
    appendLog: async (path, line) => {
      await appendFile(path, `${line}\n`, { mode: HUB_FILE_MODE, encoding: "utf8" });
    },
    mkdir: async (path, mode) => {
      await fsMkdir(path, { recursive: true, mode });
    },
    chmod: async (path, mode) => {
      await fsChmod(path, mode);
    },
    unlink: async (path) => {
      try {
        await fsUnlink(path);
      } catch (error) {
        // A probe that is refused with no file behind it is the normal case.
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    },
    probeSocket,
    createHttpServer: (handler, log) =>
      wrapHttpServer(
        createServer((req, res) => {
          handler(wrapRequest(req), wrapResponse(res));
        }),
        log,
      ),
    createNetServer: (onConnection, log) =>
      wrapNetServer(
        createNetServer((socket) => {
          onConnection(wrapSocket(socket));
        }),
        log,
      ),
    readFile: async (path) => new Uint8Array(await fsReadFile(path)),
    statFile: async (path) => {
      try {
        const stats = await fsStat(path);
        const stat: FileStat = { size: stats.size, isFile: stats.isFile() };
        return stat;
      } catch {
        return null;
      }
    },
    env: () => process.env,
    hostname: () => hostname(),
    homeDir: () => homedir(),
    interfaces: () => networkInterfaces(),
  };
}
