/**
 * The single import surface for pi types. Bridge only — the api-hub never sees
 * this file (pi-to-go.md §8 rules 1 and 2, §9 shared-code rule).
 *
 * Re-exports only, from the package root and nowhere else: the 1.8.0 exports
 * map exposes `.` and `./rpc-entry`, and deep imports into `dist/` are banned.
 * No mirrored declarations — a pi change is meant to break this build loudly at
 * compile time, in this one place.
 *
 * M0 finding against pi 1.8.0: `ExtensionMode` is NOT part of the package-root
 * type surface. `dist/index.d.ts` (44 export lines, no `export *`) omits it; it
 * exists only at `dist/core/extensions/types.ts` (a banned deep path), where it
 * is `type ExtensionMode = "tui" | "rpc" | "json" | "print"` and
 * `ExtensionContext.mode` is that type. It is therefore not re-exportable from
 * here under rule 1. `config.ts` carries the mode literal union (`RunMode`)
 * because §9 forbids that file from importing pi, and `index.ts` passing
 * `ctx.mode` into `bridgeActive` is where the two unions are checked against
 * each other at compile time.
 */
export type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  // Event unions named by §8 rule 4.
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
  // Session reads, internally only (§8 rule 5).
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
