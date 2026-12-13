# AGENTS.md — pi-extension-development

This file is auto-discovered by pi only when it is launched with its working
directory inside `pi-extension-development/` (pi walks up from cwd through
parent directories; it does not descend into subdirectories). That means these
rules apply specifically to extension development work, without affecting the
rest of the dotfiles repo.

The shared standards (portable docs lookup, mandatory checklist, testing
approach) live in the root `AGENTS.md` and apply here — do not duplicate them.

There is **no build step**. Pi loads extensions via `jiti`, which runs `.ts`
files directly at load time. Nothing here is compiled, bundled, or copied
anywhere — the files you edit in `extensions/` are the exact files pi loads
through the symlinks in `.pi/extensions/`. "Verification" (typecheck, lint,
format, test) is the only thing that happens before code is considered done.

## Hard structural rule

Every extension is a **directory** directly under `extensions/`, containing:

- `index.ts` — the entry point (the only file pi auto-loads per subdirectory)
- `config.ts` — the config surface and its validation, so where an extension's
  knobs live is readable from its own directory
- `README.md` — what it does and how it is configured
- at least one colocated `*.spec.ts` file somewhere inside that directory

No bare top-level `.ts` files are allowed directly in `extensions/` (pi
auto-loads every top-level `.ts` file there as its own extension, which would
collide with a colocated spec file sitting next to it at that level).

This is enforced mechanically by `structure.spec.ts` (run as part of `npm
test`), not just documented here — but do not rely on the test alone; follow
the rule when creating new extensions.

## Config rule

Every extension's knobs live in exactly one of three places:

1. **A `settings.json` namespace named after the extension directory** — for
   machine-level knobs. Required keys, no defaults, a `ConfigError` naming the
   key. Read at load from `PI_CODING_AGENT_DIR/settings.json` (default
   `~/.pi/agent/settings.json`): pi rejects every action method, `getSettings()`
   included, while an extension factory runs ("Extension runtime not
   initialized"), so a factory that throws is the only loud load-time failure.
   Only the user-level file is read, so project overrides do not apply.
2. **A project file under the session cwd** (`.pi/hooks.json`, `.pi/rules/`) —
   for per-project config. These report errors for the caller to notify and
   never throw: one broken project must not kill the extension.
3. **Product constants in code** — timeouts, poll intervals, status keys, tool
   names. Never config, never a settings key.

No shared config module: `extensions/` is loaded one directory per extension, so
a shared helper would be auto-loaded as an extension. The `ConfigError` shape and
the strict-validation pattern are duplicated per extension on purpose.
