/**
 * The single import surface for pi types. Bridge only — the api-hub never sees
 * this file, and no bridge module may import a pi package anywhere else.
 *
 * Re-exports only, from the package root and nowhere else: the 1.8.0 exports
 * map exposes `.` and `./rpc-entry`, and deep imports into `dist/` are banned.
 * No mirrored declarations — a pi change is meant to break this build loudly at
 * compile time, in this one place.
 *
 * Finding against pi 1.8.0: `ExtensionMode` is NOT part of the package-root type
 * surface. `dist/index.d.ts` (44 export lines, no `export *`) omits it; it exists
 * only at `dist/core/extensions/types.ts` (a banned deep path), where it is
 * `type ExtensionMode = "tui" | "rpc" | "json" | "print"` and
 * `ExtensionContext.mode` is that type. It is therefore not re-exportable from
 * here. `config.ts` carries the mode literal union (`RunMode`) because that file
 * is forbidden from importing pi at all, and `index.ts` passing `ctx.mode` into
 * `bridgeActive` is where the two unions are checked against each other at
 * compile time — the one place a pi mode rename becomes a build error.
 */
export type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  // The event unions the bridge's translation table is allowed to consume.
  MessageStartEvent,
  MessageUpdateEvent,
  ToolExecutionStartEvent,
  ToolExecutionEndEvent,
  TurnStartEvent,
  TurnEndEvent,
  AgentStartEvent,
  AgentSettledEvent,
  UIPromptStartEvent,
  UIPromptEndEvent,
  SessionInfoChangedEvent,
  // Session reads, used inside this file only.
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
