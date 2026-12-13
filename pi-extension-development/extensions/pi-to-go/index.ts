/**
 * The pi-to-go bridge wiring —.
 *
 * The plan's shape : a one-line body calling the exported `start(deps, pi)`, so
 * no logic lives in the entry file and every behaviour is reachable from a spec.
 * `start` owns the wiring only: protocol translation lives in `events.ts`, the
 * channel in `bridge.ts`, the launcher in `spawn.ts`, the harness in `state.ts` and
 * history in `view.ts`, and every boundary arrives through a `deps.ts` seam, so
 * `index.spec.ts` drives all of it with an injected deps record, a fake ctx and a
 * fake pi handle, touching no socket, process, clock, environment or file (
 * repo AGENTS.md: no real disk I/O, no temp directories, nothing left on disk).
 *
 * What is wired, exactly as lists it:
 *
 * - the mode gate: `config.ts`'s `bridgeActive` over `ctx.mode`. The factory receives
 *   only `pi`, so `/pi-to-go` registers unconditionally and re-checks `ctx.mode` in
 *   its handler, and the bridge starts at the first `session_start` the gate admits.
 *   `pi --mode json -p --no-session` children — a subagent's shape — are excluded,
 * so a child pi never probes, spawns, connects or registers.
 * - the per-launch order is: launcher `start()` (probe, connect or spawn),
 *   `arm()` only when it spawned, `onRegistered()` once the bridge's `register` has
 *   been written, the bridge's own `retryMs` reconnect tick once the hub is gone,
 *   `checkAdvertisedName()` once per pi start, and `close()` on `session_shutdown`.
 *   Nothing in this file kills the api-hub: `deps.ts` has no `kill` seam, and the
 * hub outlives every pi process it was spawned by.
 * - the wiring's one respawn tick : while the bridge is
 *   active and not registered, every `retryMs` the wiring calls the launcher's
 *   `retryTick()`, which re-probes and spawns when nothing is listening. The tick
 *   stops being armed once the bridge is registered; the bridge keeps re-dialing
 *   the socket on its own path, so a hub that is merely unreachable for one tick
 *   costs the wiring nothing, and a hub that is *gone* is respawned by exactly one
 *   of the bridged pi processes.
 * - the desk toast : `deps.notify` is bound to `ctx.ui.notify` at
 *   wiring time, behind the `ctx.hasUI` guard, so a launcher failure reason and the
 *   ready toast reach the desk. Without a UI, nothing is notified.
 * - registration on connect carrying the initial harness, so a published hub row is
 *   never empty, and a re-register through the reconnect path after an api-hub
 * restart.
 * - the mapping table, row by row, through `events.ts` into the bridge channel.
 * - the live harness from `state.ts` over live `ctx` reads: `model_select` and
 *   `thinking_level_select` rebuild the model and thinking fields and re-announce,
 *   `ui_prompt_start` and `ui_prompt_end` set and clear `blocked`, `agent_settled`
 *   closes a turn a `turn_end` did not, and every `keepaliveMs` tick re-announces
 *   `state` from live reads so `pending` and `blocked` never wait for a pi event.
 * - inbound `chat`, `abort` and `history`, each answered by `bridge.ts` with a
 *   `reply` echoing the forwarded `reqId` : chat
 * through the factory-captured `pi` handle's `sendUserMessage` with
 *   `deliverAs` mapping, abort through `ctx.abort`, history through `view.buildTurns`
 *   over `ctx.sessionManager.getBranch()`. `state` is answered from `state.ts` and
 * carries `{ harness, drops }`.
 * - the hub's `welcome` addresses beating every local config guess in everything
 * rendered: a `bindHost`/`advertiseHost` override makes a local guess wrong.
 * - the footer status per through `ctx.ui.setStatus`, and the `/pi-to-go` command
 * output per sample.
 *
 * pi arrives as types only, through `pi.ts`, and the theme colour
 * token is derived from pi's own context type rather than mirrored. No `enum`
 * explicit `.ts` on every relative import.
 */

import {
  STATUS_KEY,
  bridgeActive,
  buildHubArgv,
  hubEntryPath,
  loadConfig,
  TUNING,
  selectHubInterpreter,
  type HubInterpreter,
  type PiToGoConfig,
} from "./config.ts";
import { defaultDeps, type Notify, type PiToGoDeps, type TimerHandle } from "./deps.ts";
import { createTranslator, type EventTranslator } from "./events.ts";
import {
  chatHandleFromApi,
  createBridge,
  type Bridge,
  type BridgeOptions,
  type PiAbortHandle,
} from "./bridge.ts";
import {
  createLauncher,
  type HubLauncher,
  type LauncherHooks,
  type LauncherOptions,
} from "./spawn.ts";
import { buildHarness } from "./state.ts";
import type { ExtensionAPI, ExtensionContext } from "./pi.ts";
import type { Frame, Harness } from "./wire.ts";

// --- Harness identity ---

/** Six hex characters, opaque to the client. */
export const HARNESS_ID_LENGTH = 6;

/** The radix of every harness id character. */
export const HARNESS_ID_RADIX = 16;

/**
 * The `globalThis` slot holding the harness id.
 *
 * A `/reload` re-runs the factory with fresh module state, so module state cannot be
 * where an id that must outlive it lives. This is the one piece of state the
 * extension keeps across a reload.
 */
export const HARNESS_ID_KEY = "piToGoHarnessId";

/**
 * The harness id: six hex characters, generated once and held on `globalThis`, so a
 * `/reload` does not reshuffle it and an api-hub restart never changes it.
 *
 * `Math.random` is the only source it touches: no I/O, no process, no clock, no
 * environment, so it needs no seam, and a spec asserts its shape and its stability
 * across reloads rather than its value.
 */
export function harnessId(): string {
  // SAFETY: `globalThis` is an object, and this extension owns one key on it. Reading
  // and writing that key through a record view is what TypeScript cannot check: no
  // shipped extension declares a `piToGoHarnessId` property on the global object.
  const store = globalThis as unknown as Record<string, unknown>;
  const stored = store[HARNESS_ID_KEY];
  if (typeof stored === "string" && stored.length === HARNESS_ID_LENGTH) return stored;
  let id = "";
  while (id.length < HARNESS_ID_LENGTH) {
    id += Math.floor(Math.random() * HARNESS_ID_RADIX).toString(HARNESS_ID_RADIX);
  }
  const generated = id.slice(0, HARNESS_ID_LENGTH);
  store[HARNESS_ID_KEY] = generated;
  return generated;
}

// --- Footer status ---

/** pi's own theme colour token, derived from pi's context type. */
export type FooterColor = Parameters<ExtensionContext["ui"]["theme"]["fg"]>[0];

/**
 * The only slice of the theme the footer renders through — the `durable-watch`
 * pattern, so the footer of this extension and of the shipped ones is one family.
 */
export interface FooterTheme {
  fg(color: FooterColor, text: string): string;
}

/** The footer states, as plain data so the builder is testable without a TUI. */
export interface FooterState {
  /** `json`/`print` mode: the slot is never written, so nothing is built. */
  readonly inactive: boolean;
  /** `api-hub failed`: the `id` and `url` segments are dropped, the text is `error`. */
  readonly hubFailed: boolean;
  /** The six hex characters, shown because several harnesses can be open at once. */
  readonly id: string;
  /** `advertiseName:port` as the hub reported it — never a local config guess. */
  readonly url: string;
  /** Per-harness client count pushed by the hub; omitted entirely at zero. */
  readonly clients: number;
}

/** footer label, in `accent`. */
export const FOOTER_LABEL = "pi-to-go";

/** failure segment. The reason it stands for lives in `/pi-to-go`. */
export const FOOTER_FAILURE = "api-hub failed";

/** segments are joined with ` | `, separator included, so the pipe is themed. */
export const FOOTER_SEPARATOR = "|";

/** The parts carry their own spacing, which is why they join with nothing. */
export const FOOTER_JOIN = "";

/** One `label: value` pair: label `dim`, value `accent`. */
const labelled = (theme: FooterTheme, label: string, value: string): string => {
  return `${theme.fg("dim", `${label}:`)} ${theme.fg("accent", value)}`;
};

/** One segment with its `dim` separator riding in front: an uncolored pipe reads as a glitch. */
const separated = (theme: FooterTheme, body: string): string => {
  return ` ${theme.fg("dim", FOOTER_SEPARATOR)} ${body}`;
};

/** `1 client connected` / `3 clients connected`. */
export function clientsText(count: number): string {
  return `${String(count)} ${count === 1 ? "client" : "clients"} connected`;
}

/**
 * The footer states, as a pure function of plain state and the theme.
 *
 * ```text
 * ready, nobody watching   pi-to-go | id: a3f91c | url: 192.0.2.10:4599
 * one stream open          pi-to-go | id: a3f91c | url: 192.0.2.10:4599 | 1 client connected
 * several streams          pi-to-go | id: a3f91c | url: 192.0.2.10:4599 | 3 clients connected
 * spawn failed             pi-to-go | api-hub failed
 * json or print mode       nothing, the slot is never written
 * ```
 *
 * The client segment is omitted entirely at zero clients: the footer never says
 * `0 clients connected`.
 */
export function buildFooterParts(state: FooterState, theme: FooterTheme): string[] {
  if (state.inactive) return [];
  const label = ` ${theme.fg("accent", FOOTER_LABEL)}`;
  if (state.hubFailed) {
    return [label, separated(theme, theme.fg("error", FOOTER_FAILURE))];
  }
  const parts = [
    label,
    separated(theme, labelled(theme, "id", state.id)),
    separated(theme, labelled(theme, "url", state.url)),
  ];
  if (state.clients > 0) {
    parts.push(separated(theme, theme.fg("accent", clientsText(state.clients))));
  }
  return parts;
}

// --- The spawn argv ---

/**
 * The argv the launcher spawns the detached api-hub with: `buildHubArgv`'s argv
 * *after* its interpreter — the type-stripping flag where the major needs it, then
 * the entry path.
 *
 * `buildHubArgv` returns the whole argv, interpreter first. `deps.spawn` takes the
 * interpreter as its own `command` argument and `spawn.ts` hands it
 * `deps.spawn(options.command, options.args, …)`, so the interpreter is prepended
 * there. Passing `buildHubArgv`'s output as `args` verbatim makes the child's argv
 * `node node <entry>`: node resolves argv[1] as a script, tries to run the
 * interpreter binary as JavaScript, exits non-zero, and its error goes to an
 * ignored stderr — the hub binds nothing and writes nothing, anywhere.
 *
 * `LauncherOptions.args` is documented as argv-after-interpreter; this is the one
 * place that contract is met, and `index.spec.ts` pins that the interpreter the
 * launcher spawns with is named exactly once.
 */
export function hubSpawnArgs(interpreter: HubInterpreter, entryPath: string): string[] {
  const argv = buildHubArgv(interpreter, entryPath);
  // argv[0] is the interpreter; the child's argv[1] must never be it.
  return argv.slice(1);
}

// --- The wiring ---

/**
 * The wiring handle. `feed` is the seam `index.spec.ts` drives one inbound JSONL
 * line through, exactly as `bridge.spec.ts` drives `bridge.feed`; `close()` is the
 * detach `session_shutdown` performs.
 */
export interface PiToGoHandle {
  readonly closed: boolean;
  /** Process one hub->bridge line: `chat`, `abort`, `history`, `welcome`, `clients`. */
  feed(line: string): void;
  /** Detach: timers, translator, bridge connection, launcher. Never kills the hub. */
  close(): void;
}

/** The `advertiseName:port` the footer and the command render. */
interface RenderedAddresses {
  /** `host:port` of the address the hub bound — the fallback address. */
  readonly bind: string;
  /** The advertised address — what every client is told to dial. */
  readonly advertised: string;
}

/**
 * Wire one bridge into one pi process.
 *
 * Construction touches nothing: the first socket, spawn, timer, toast and status
 * write all happen inside pi's own event callbacks, through the seams.
 */
export function start(deps: PiToGoDeps, pi: ExtensionAPI): PiToGoHandle {
  // The config file is required. A refusal is reported once and leaves every handler
  // gated out: a bridge that invented a port would fight the next process that did the
  // same, and there is no environment fallback to fall back to.
  let config: PiToGoConfig | undefined;
  let configError: string | null = null;
  const ensureConfig = (): PiToGoConfig | undefined => {
    if (config !== undefined) return config;
    if (configError !== null) return undefined;
    try {
      config = loadConfig(deps.host.cwd, deps.readConfigText);
      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      configError = message;
      deskNotify(`pi-to-go inactive — ${message}`, "error");
      return undefined;
    }
  };
  const id = harnessId();

  let ctxRef: ExtensionContext | null = null;
  let bridge: Bridge | null = null;
  let launcher: HubLauncher | null = null;
  let keepalive: TimerHandle | null = null;
  let respawnTick: TimerHandle | null = null;
  let launched = false;
  let closed = false;
  const detachHandlers: (() => void)[] = [];

  /** `ctx.abort()` behind a stable handle, so a bridge never holds a stale ctx. */
  const abortHandle: PiAbortHandle = { abort: () => ctxRef?.abort() };

  /**
   * The desk toast : `deps.notify` bound to `ctx.ui.notify` at wiring
   * time, behind the `ctx.hasUI` guard. The launcher's own notify path runs through
   * it, so a failure reason and the ready toast land at the desk, and a run with no
   * UI is silent. The seam is still called, so the seams stay the observable path.
   */
  const deskNotify: Notify = (message, level) => {
    deps.notify(message, level);
    const ctx = ctxRef;
    if (ctx === null || !ctx.hasUI) return;
    ctx.ui.notify(message, level);
  };

  /** The launcher's deps: every seam as injected, with the toast bound to the desk. */
  const launcherDeps: PiToGoDeps = { ...deps, notify: deskNotify };

  /** Live harness reads: every field read at the moment of the call, nothing cached. */
  const readHarness = (): Harness => {
    const ctx = ctxRef;
    if (ctx === null) {
      // No session context yet: the inert harness, idle and unblocked. Reachable
      // only from a connect that lands before any event handler supplied a ctx.
      return {
        id,
        cwd: "",
        model: null,
        thinking: null,
        idle: true,
        pending: false,
        blocked: false,
      };
    }
    return buildHarness({
      id,
      cwd: ctx.cwd,
      model: ctx.model,
      thinkingLevel: ctx.thinkingLevel,
      isIdle: () => ctx.isIdle(),
      hasPendingMessages: () => ctx.hasPendingMessages(),
      isBlocked: () => translator.blocked,
    });
  };

  /** The addresses to render: the hub's `welcome` beats every local guess. */
  const addresses = (): RenderedAddresses => {
    const welcome = bridge?.addresses;
    const resolved = ensureConfig();
    if (resolved === undefined) return { bind: "no config", advertised: "no config" };
    const port = String(resolved.port);
    if (welcome !== null && welcome !== undefined) {
      // `welcome` carries the bare host the hub bound; renders both as `host:port`.
      return {
        bind: `${welcome.bindAddress}:${port}`,
        advertised: `${welcome.advertisedName}:${port}`,
      };
    }
    // No welcome yet: the local config guess, which the welcome replaces when it lands.
    return {
      bind: `${resolved.bindHost}:${port}`,
      advertised: `${resolved.advertiseHost}:${port}`,
    };
  };

  const footerState = (): FooterState => {
    const ctx = ctxRef;
    return {
      inactive: ctx === null ? true : !bridgeActive(ctx.mode),
      hubFailed: launcher !== null && launcher.failureReason !== null,
      id,
      url: addresses().advertised,
      clients: bridge?.clients ?? 0,
    };
  };

  /** Write the footer slot through `ctx.ui.setStatus`, guarded by `ctx.hasUI`. */
  const renderFooter = (): void => {
    const ctx = ctxRef;
    if (ctx === null || !ctx.hasUI) return;
    const parts = buildFooterParts(footerState(), ctx.ui.theme);
    ctx.ui.setStatus(STATUS_KEY, parts.length === 0 ? undefined : parts.join(FOOTER_JOIN));
  };

  /**
   * One frame on the bridge channel.
   *
   * `register` is written by the bridge on connect, so the first frame that finds a
   * registered bridge is the wiring's `onRegistered()` point: it releases the child
   * handle, resets the backoff and fires the ready toast, all idempotently.
   * A `state` frame refreshes the footer, which is where the hub's `clients` push
   * becomes visible.
   */
  const emitFrame = (frame: Frame): void => {
    if (closed) return;
    const current = bridge;
    if (current === null) return;
    current.sendFrame(frame);
    const hub = launcher;
    if (current.registered && hub !== null) hub.onRegistered();
    // An unregistered bridge means the hub is out of reach: make sure the wiring's
    // one respawn tick is armed, whatever path noticed the disconnection.
    if (!current.registered) scheduleRespawnTick();
    if (frame.type === "state") renderFooter();
  };

  const translator: EventTranslator = createTranslator({
    batchMs: TUNING.batchMs,
    keepaliveMs: TUNING.keepaliveMs,
    now: deps.now,
    setTimer: deps.setTimer,
    emit: emitFrame,
    readHarness,
  });

  /** Re-arm one `keepaliveMs` tick from inside the previous one: one timer, re-armed. */
  const scheduleKeepalive = (): void => {
    if (closed || keepalive !== null) return;
    keepalive = deps.setTimer(TUNING.keepaliveMs, () => {
      keepalive = null;
      if (closed) return;
      translator.announceState();
      scheduleKeepalive();
    });
  };

  /**
   * The wiring's one respawn tick.
   *
   * While the bridge is active and not registered, every `retryMs` the wiring calls
   * `launcher.retryTick()`: re-probe, connect if a hub answers, spawn when nothing
   * is listening. The tick stops being armed the moment the bridge is registered —
   * the bridge re-dials the socket on its own path after that, and a hub that is
   * alive again needs no spawn from anyone. One timer, re-armed from inside the
   * previous tick, exactly like the keepalive.
   */
  const scheduleRespawnTick = (): void => {
    if (closed || respawnTick !== null) return;
    respawnTick = deps.setTimer(TUNING.retryMs, () => {
      respawnTick = null;
      const hub = launcher;
      if (closed || hub === null) return;
      // Registered: the wiring's job here is done and the tick is not re-armed.
      if (bridge?.registered ?? false) return;
      void hub.retryTick().then(() => {
        if (closed) return;
        // Still unregistered after the probe and the spawn: keep ticking.
        if (bridge?.registered ?? false) return;
        scheduleRespawnTick();
      });
    });
  };

  const launcherOptions = (settings: PiToGoConfig): LauncherOptions => {
    const interpreter = selectHubInterpreter(deps.host.execPath, deps.host.nodeMajor);
    return {
      command: interpreter.command,
      // argv *after* the interpreter: `spawn.ts` prepends `command` itself.
      args: hubSpawnArgs(interpreter, hubEntryPath()),
      socketPath: settings.socketPath,
      logPath: settings.logPath,
      advertiseName: settings.advertiseHost,
      port: settings.port,
      spawnWaitMs: settings.spawnWaitMs,
      retryMs: TUNING.retryMs,
      backoffStartMs: settings.backoffStartMs,
      backoffMaxMs: settings.backoffMaxMs,
    };
  };

  /** The first `session_start` the gate admits: launch, arm, check the name, tick. */
  const launch = async (): Promise<void> => {
    const resolved = ensureConfig();
    if (resolved === undefined) return;
    bridge = createBridge(deps, {
      config: resolved,
      id,
      pid: deps.host.pid,
      harness: readHarness(),
      chat: chatHandleFromApi(pi),
      abort: abortHandle,
      entries: () => (ctxRef === null ? [] : ctxRef.sessionManager.getBranch()),
      readHarness,
      // The injection bookkeeping the `user` frame's `origin` and `reqId` come from:
      // the bridge notes an accepted handoff here, and the translator matches it
      // against the text pi delivers.
      noteInjection: (text, reqId) => {
        translator.noteInjection(text, reqId);
      },
    } satisfies BridgeOptions);
    const hooks: LauncherHooks = {
      connect: () => bridge?.connect(),
      isRegistered: () => bridge?.registered ?? false,
    };
    const hub = createLauncher(launcherDeps, launcherOptions(resolved), hooks);
    launcher = hub;
    try {
      await hub.start();
    } catch (error) {
      // An interpreter this Node major cannot run is a startup failure, reported once
      // in the form at the desk. No bridge, no spawn, and nothing is killed.
      deskNotify(`pi-to-go: api-hub failed — ${String(error)}`, "error");
      return;
    }
    // `arm()` only when it spawned: the `spawnWaitMs` handle hold belongs to a spawn.
    if (hub.spawned) hub.arm();
    await hub.checkAdvertisedName();
    scheduleKeepalive();
    // The wiring owns the respawn tick from the launch on: a hub that dies later is
    // respawned from here, once the bridge's own re-dial has nothing to connect to.
    scheduleRespawnTick();
  };

  /** `/pi-to-go` report: id, both addresses, bridge status, clients, drops. */
  const commandLines = (): string[] => {
    const current = bridge;
    const hub = launcher;
    const rendered = addresses();
    const clients = current?.clients ?? 0;
    const drops = current?.drops ?? 0;
    const lines = [
      `${FOOTER_LABEL} ${id}`,
      `api-hub ${rendered.bind}  (${rendered.advertised})`,
      `bridge ${current !== null && current.connected ? "connected" : "disconnected"}, ${clientsText(clients)}, ${String(drops)} drops`,
    ];
    const reason = hub?.failureReason;
    if (reason !== null && reason !== undefined) lines.push(`api-hub failed — ${reason}`);
    return lines;
  };

  /** Detach everything this wiring armed. The api-hub is never killed. */
  const detach = (): void => {
    if (closed) return;
    closed = true;
    if (keepalive !== null) {
      keepalive.cancel();
      keepalive = null;
    }
    if (respawnTick !== null) {
      respawnTick.cancel();
      respawnTick = null;
    }
    translator.close();
    bridge?.close();
    launcher?.close();
    for (const off of detachHandlers) off();
  };

  const attach = (off: () => void): void => {
    detachHandlers.push(off);
  };

  /** Every handler records the ctx it was handed, then obeys the mode gate. */
  const gate = (ctx: ExtensionContext): boolean => {
    ctxRef = ctx;
    if (!bridgeActive(ctx.mode)) return false;
    return ensureConfig() !== undefined;
  };

  // The command registers unconditionally: `ctx.mode` does not exist at load time,
  // so its handler is where the gate is checked.
  pi.registerCommand("pi-to-go", {
    description: "Report the pi-to-go harness id, api-hub addresses, bridge status and drops",
    handler: async (_args: string, ctx: ExtensionContext): Promise<void> => {
      ctxRef = ctx;
      if (!bridgeActive(ctx.mode)) {
        ctx.ui.notify(`${FOOTER_LABEL} ${id}: inactive in ${ctx.mode} mode`, "info");
        return;
      }
      ctx.ui.notify(commandLines().join("\n"), "info");
    },
  });

  attach(
    pi.on("session_start", async (_event, ctx) => {
      if (!gate(ctx)) return;
      if (!launched) {
        launched = true;
        await launch();
      }
      // Re-announce with a `state` frame on every session start, first one included.
      translator.sessionStart();
    }),
  );

  attach(
    pi.on("session_info_changed", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.sessionInfoChanged(event);
    }),
  );

  attach(
    pi.on("model_select", (_event, ctx) => {
      if (!gate(ctx)) return;
      translator.modelSelect();
    }),
  );

  attach(
    pi.on("thinking_level_select", (_event, ctx) => {
      if (!gate(ctx)) return;
      translator.thinkingLevelSelect();
    }),
  );

  attach(
    pi.on("agent_start", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.agentStart(event);
    }),
  );

  attach(
    pi.on("agent_settled", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.agentSettled(event);
    }),
  );

  attach(
    pi.on("ui_prompt_start", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.uiPromptStart(event);
    }),
  );

  attach(
    pi.on("ui_prompt_end", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.uiPromptEnd(event);
    }),
  );

  attach(
    pi.on("turn_start", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.turnStart(event);
    }),
  );

  attach(
    pi.on("message_update", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.messageUpdate(event);
    }),
  );

  attach(
    pi.on("tool_execution_start", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.toolStart(event);
    }),
  );

  attach(
    pi.on("tool_execution_end", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.toolEnd(event);
    }),
  );

  attach(
    pi.on("turn_end", (event, ctx) => {
      if (!gate(ctx)) return;
      translator.turnEnd(event);
    }),
  );

  // The rows the mapping table says change nothing.
  attach(
    pi.on("agent_end", (_event, ctx) => {
      if (!gate(ctx)) return;
      translator.agentEnd();
    }),
  );

  attach(
    pi.on("message_start", (event, ctx) => {
      if (!gate(ctx)) return;
      // The `user` frame row: role `user` is pi's delivery point, every other role the
      // event fires for changes nothing.
      translator.messageStart(event);
    }),
  );

  attach(
    pi.on("message_end", (_event, ctx) => {
      if (!gate(ctx)) return;
      translator.messageEnd();
    }),
  );

  attach(
    pi.on("tool_execution_update", (_event, ctx) => {
      if (!gate(ctx)) return;
      translator.toolUpdate();
    }),
  );

  // `agent_before_settle` is not handled: the turn-closing fallback is `agent_settled`.
  // `session_before_switch` and `session_before_fork` are not handled: no session
  // switching happens here.

  attach(
    pi.on("session_shutdown", (_event, ctx) => {
      ctxRef = ctx;
      // Clear the slot so a stale footer never survives, close this bridge's
      // connection, and never kill the api-hub.
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
      detach();
    }),
  );

  return {
    get closed(): boolean {
      return closed;
    },
    feed(line: string): void {
      if (closed) return;
      bridge?.feed(line);
    },
    close(): void {
      detach();
    },
  };
}

export default function piToGo(pi: ExtensionAPI): void {
  start(defaultDeps(), pi);
}
