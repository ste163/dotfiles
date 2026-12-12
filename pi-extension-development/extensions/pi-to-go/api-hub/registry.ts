/**
 * The api-hub's bridge registry: the in-memory bridge table, the bridge-facing
 * line reader, harness fan-out and prune (pi-to-go.md §5, §9).
 *
 * One row per connected bridge: `id`, `pid`, `cwd`, the socket, the last harness
 * object, the protocol tag and the bridge's outbound-queue drop count. A bridge
 * is not published to `/api/harnesses` until its `register` frame has been
 * processed, and `register` carries the first harness object, so a published row
 * is never empty (§3). Prune happens on socket close, so a dead harness is
 * simply absent — there is no 503 path. A close only removes the row its own
 * socket owns: when the id has since re-registered on another socket, the closing
 * socket owns nothing, so it unpublishes nothing and reports nothing gone and a
 * stale socket can never close a live harness's streams (§5).
 *
 * Registration is refused when the reported protocol does not match, and the
 * refusal is logged: the handshake fails closed (§5). `{ type: "clients", count }`
 * goes to a bridge on registration and on every per-harness subscribe and
 * unsubscribe change, so the desk footer shows a per-harness count, never a
 * hub-wide total (§5, §6).
 *
 * A `reply` line goes to the router together with the id of the bridge that
 * answered it: the row the answering socket owns. The wire line itself stays
 * `{ reqId, ok, data } | { reqId, ok: false, error }` — no bridge message carries
 * a hub-side identity (§3).
 *
 * A `user` line becomes a `user` frame and nothing more: `wire.ts`'s validator
 * decides whether the line names a frame at all, and a line it refuses is logged
 * and dropped. The hub never coalesces, batches or reorders these frames, so a
 * client sees them in the order pi delivered the messages they report (§3, C11).
 *
 * The bridge never sends a `keepalive`: that tag is not in the bridge->hub
 * union, so a line carrying it is ignored here and the hub's single ticker stays
 * the only source of keepalive frames (§3).
 *
 * No pi import, no `enum`, and every relative import carries `.ts` (§8 rules 1,
 * 7, 8). Sockets arrive as the injected `HubSocket` seam, so a spec drives this
 * file with a fake and binds nothing (§11).
 */

import type {
  BridgeReply,
  BridgeToHub,
  Frame,
  Harness,
  HubToBridge,
  RegisterMessage,
} from "../wire.ts";
import { userFrameOf } from "../wire.ts";
import type { Clock, HubSocket } from "./deps.ts";

/** One client stream's entry point: a frame arrives, the writer queues it. */
export type FrameSink = (frame: Frame) => void;

/** Everything the registry needs from the hub around it. */
export interface RegistryOptions {
  /** Protocol tag registration must match (§5). */
  protocol: string;
  /** Address the hub actually bound — `welcome` carries it, never a config guess (§3). */
  bindAddress: string;
  /** Advertised name, the primary address the client uses (§2). */
  advertisedName: string;
  /** Clock for the `state` frame stamp a bridge's `state` line does not carry. */
  now: Clock;
  /** Hub log sink. */
  log: (line: string) => void;
  /** A bridge's socket closed: the router closes that harness's streams (§5). */
  onBridgeGone: (id: string) => void;
  /** A bridge connected: any grace window is cancelled (§5). */
  onConnection: () => void;
  /**
   * A `reply` line, with the id of the bridge that answered it. The `reply` line
   * carries no bridge identity on the wire (§3), so the hub-side identity comes
   * from the socket this registry owns — the router needs it to scope correlation
   * to the bridge that answered.
   */
  onReply: (reply: BridgeReply, bridgeId: string) => void;
}

/** One connected bridge. */
interface BridgeRow {
  id: string;
  pid: number;
  cwd: string;
  socket: HubSocket;
  protocol: string;
  /** Last harness object seen: `register` first, then every `state` line. */
  harness: Harness;
  /** Drop count the bridge reports in `state` (§5's second drop point). */
  drops: number;
  /** Client streams subscribed to this harness. */
  sinks: FrameSink[];
}

/** The bridge table, keyed by harness id and by socket. */
export interface Registry {
  /** Wire one new bridge connection: lines in, prune on close, grace cancelled. */
  attach(socket: HubSocket): void;
  /** Process one parsed bridge line. */
  accept(line: BridgeToHub, socket: HubSocket): void;
  /** Drop the row a closing socket owns; returns the ids that left the table. */
  prune(socket: HubSocket): string[];
  /** Published rows only — an unregistered bridge is absent. */
  harnesses(): Harness[];
  harness(id: string): Harness | null;
  socketFor(id: string): HubSocket | null;
  /** Send one hub->bridge line. */
  send(socket: HubSocket, message: HubToBridge): void;
  /** Subscribe one client stream; pushes the new per-harness client count. */
  subscribe(id: string, sink: FrameSink): boolean;
  /** Drop one client stream; pushes the new per-harness client count. */
  unsubscribe(id: string, sink: FrameSink): void;
  bridges(): number;
  clients(): number;
  /** Sum of the drop counts the connected bridges carry (§5). */
  bridgeDrops(): number;
  /** Detach from every bridge. */
  close(): void;
}

/** Minimal shape check for a parsed line: §8 rule 3 keeps runtime checks this small. */
function typedLine(value: unknown): BridgeToHub | null {
  if (typeof value !== "object" || value === null) return null;
  const type: unknown = (value as { type?: unknown }).type;
  return typeof type === "string" ? (value as BridgeToHub) : null;
}

/**
 * Build the registry. The options are the whole outside world it touches: the
 * protocol tag, the two addresses, the clock, the log and three callbacks the
 * router owns.
 */
export function createRegistry(options: RegistryOptions): Registry {
  const rows = new Map<string, BridgeRow>();
  const bySocket = new Map<HubSocket, BridgeRow>();

  const pushClients = (row: BridgeRow): void => {
    row.socket.write(`${JSON.stringify({ type: "clients", count: row.sinks.length })}\n`);
  };

  const fanOut = (row: BridgeRow, frame: Frame): void => {
    for (const sink of row.sinks) sink(frame);
  };

  const register = (line: RegisterMessage, socket: HubSocket): void => {
    if (line.protocol !== options.protocol) {
      // Handshake fails closed: refused, logged, and the socket is gone (§5).
      options.log(
        `protocol mismatch: bridge ${line.id} reported ${line.protocol}, ` +
          `hub protocol is ${options.protocol} — registration refused`,
      );
      socket.destroy();
      return;
    }
    const existing = bySocket.get(socket);
    // The row this id had before: a re-registration after an api-hub restart
    // arrives on a new socket, and its client streams stay open across it (§2).
    const previous = rows.get(line.id);
    const row: BridgeRow = {
      id: line.id,
      pid: line.pid,
      cwd: line.cwd,
      socket,
      protocol: line.protocol,
      harness: line.harness,
      drops: 0,
      // A re-registration after an api-hub restart keeps the streams that are
      // already open on this harness (§2: a bridge re-registers, clients stay).
      sinks: existing?.sinks ?? previous?.sinks ?? [],
    };
    if (previous !== undefined && previous.socket !== socket) {
      // The id moved to this socket, so the socket it was on owns nothing: its
      // `bySocket` entry goes now, which is what makes its late close inert.
      // Leaving it mapped is what let a dead socket unpublish the live row (§5).
      bySocket.delete(previous.socket);
    }
    rows.set(row.id, row);
    bySocket.set(socket, row);
    const welcome: HubToBridge = {
      type: "welcome",
      protocol: options.protocol,
      bindAddress: options.bindAddress,
      advertisedName: options.advertisedName,
    };
    socket.write(`${JSON.stringify(welcome)}\n`);
    pushClients(row);
  };

  const state = (row: BridgeRow, harness: Harness, drops: number): void => {
    row.harness = harness;
    row.drops = drops;
    fanOut(row, { type: "state", at: options.now(), payload: harness });
  };

  const accept = (line: BridgeToHub, socket: HubSocket): void => {
    if (line.type === "register") {
      register(line, socket);
      return;
    }
    const row = bySocket.get(socket);
    if (row === undefined) {
      // Nothing is published from an unregistered socket: no row, no frames (§3).
      options.log(`ignored ${line.type} from an unregistered bridge socket`);
      return;
    }
    switch (line.type) {
      case "state": {
        state(row, line.harness, line.drops);
        return;
      }
      case "turn_start": {
        fanOut(row, { type: "turn_start", at: line.at });
        return;
      }
      case "delta": {
        fanOut(row, { type: "delta", at: line.at, text: line.text });
        return;
      }
      case "tool": {
        fanOut(row, {
          type: "tool",
          at: line.at,
          toolCallId: line.toolCallId,
          name: line.name,
          state: line.state,
        });
        return;
      }
      case "turn_end": {
        fanOut(row, { type: "turn_end", at: line.at, id: line.id, stopped: line.stopped });
        return;
      }
      case "user": {
        // A `user` frame is forwarded exactly as it arrived: never coalesced, never
        // re-stamped, and validated by `wire.ts` — the one place the frame's shape is
        // defined — before it can reach a client stream (§3, §5, C11).
        const frame = userFrameOf(line);
        if (frame === null) {
          options.log(`ignored a malformed user frame from bridge ${row.id}`);
          return;
        }
        fanOut(row, frame);
        return;
      }
      case "reply": {
        // The row the answering socket owns is the bridge identity: the line
        // itself never carries one (§3).
        options.onReply(line, row.id);
        return;
      }
      default: {
        // Parsed JSON is arbitrary: a tag outside the bridge->hub union (a
        // bridge-sent `keepalive`, for instance) is ignored, never forwarded.
        const foreign: { type: string } = line as { type: string };
        options.log(`ignored an unknown bridge line type ${foreign.type}`);
        return;
      }
    }
  };

  const acceptLine = (text: string, socket: HubSocket): void => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      options.log("ignored a bridge line that is not JSON");
      return;
    }
    const line = typedLine(parsed);
    if (line === null) {
      options.log("ignored a bridge line with no type");
      return;
    }
    accept(line, socket);
  };

  const attach = (socket: HubSocket): void => {
    // Any incoming bridge connection cancels a pending grace exit (§5).
    options.onConnection();
    let buffer = "";
    socket.onData((chunk) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      // The tail is an incomplete line: it waits for the rest of it (§3 JSONL).
      buffer = parts.pop() ?? "";
      for (const line of parts) acceptLine(line, socket);
    });
    socket.onClose(() => {
      prune(socket);
    });
    socket.onError((error) => {
      options.log(`bridge socket error: ${error.message}`);
    });
  };

  const prune = (socket: HubSocket): string[] => {
    const row = bySocket.get(socket);
    if (row === undefined) return [];
    bySocket.delete(socket);
    if (row.socket !== socket) {
      // The row this socket was last told about has since moved to the socket that
      // registered this id — the live one. Its streams are live, so a closing
      // socket that owns nothing unpublishes nothing and reports nothing gone:
      // the row, its client streams and the harness's requests stay as they are.
      options.log(
        `bridge socket closed: harness ${row.id} is published on another socket ` +
          `— row left published`,
      );
      return [];
    }
    rows.delete(row.id);
    row.sinks.length = 0;
    options.onBridgeGone(row.id);
    return [row.id];
  };

  const subscribe = (id: string, sink: FrameSink): boolean => {
    const row = rows.get(id);
    if (row === undefined) return false;
    row.sinks.push(sink);
    pushClients(row);
    return true;
  };

  const unsubscribe = (id: string, sink: FrameSink): void => {
    const row = rows.get(id);
    if (row === undefined) return;
    const index = row.sinks.indexOf(sink);
    if (index < 0) return;
    row.sinks.splice(index, 1);
    pushClients(row);
  };

  const close = (): void => {
    for (const row of rows.values()) {
      row.sinks.length = 0;
      row.socket.destroy();
    }
    rows.clear();
    bySocket.clear();
  };

  return {
    attach,
    accept,
    prune,
    harnesses: () => [...rows.values()].map((row) => row.harness),
    harness: (id) => rows.get(id)?.harness ?? null,
    socketFor: (id) => rows.get(id)?.socket ?? null,
    send: (socket, message) => {
      socket.write(`${JSON.stringify(message)}\n`);
    },
    subscribe,
    unsubscribe,
    bridges: () => rows.size,
    clients: () => [...rows.values()].reduce((total, row) => total + row.sinks.length, 0),
    bridgeDrops: () => [...rows.values()].reduce((total, row) => total + row.drops, 0),
    close,
  };
}
