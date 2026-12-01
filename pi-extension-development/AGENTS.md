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
- at least one colocated `*.spec.ts` file somewhere inside that directory

No bare top-level `.ts` files are allowed directly in `extensions/` (pi
auto-loads every top-level `.ts` file there as its own extension, which would
collide with a colocated spec file sitting next to it at that level).

This is enforced mechanically by `structure.spec.ts` (run as part of `npm
test`), not just documented here — but do not rely on the test alone; follow
the rule when creating new extensions.
