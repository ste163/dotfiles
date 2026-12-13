# Extension migration

Move every pi extension out of this repository into one monorepo, make it
green there, and only then continue work on pi-to-go. No product changes during
the move.

## Why

This repository is personal configuration: shell, terminal multiplexer, editor,
terminal emulator, agent settings, themes, prompts, skills. It has to be
installable on machines that never run pi.

Extension code is a different kind of thing. It has its own toolchain, its own
tests, and one member of the family (pi-to-go) has grown to include a browser
page, an end-to-end driver, and soon an Android application. Keeping that inside
a configuration repository forces the configuration repository to carry a
TypeScript project, and forces the Android application through Node tooling.

## Target shape

```text
pi-extensions/
  package.json            workspaces, scripts, one pin per pi dependency
  tsconfig.base.json      strict base, extended by each package
  .oxlintrc.json
  .oxfmt.json
  .gitignore
  scripts/hooks/verify.sh verify one package, or every package
  packages/
    hooks/
    plan-mode/
    subagent/
    durable-watch/
    file-path-rules/
    ollama-models/
    pi-to-go/
  android/                outside the workspace, not an npm package
  README.md
```

Rules that define the shape:

- One copy of every configuration file, at the root.
- One lockfile, and one version per dependency, so nothing drifts.
- Every extension is isolated. No package imports another.
- No shared source package. Sharing is configuration and dependency versions,
  not code.
- The Android application is a plain directory in the repository, outside the
  npm workspace, so no Node tool is applied to it.

Consequence to accept: a package cannot be extracted on its own until its
dependencies are written into its own `package.json`. That is the price of a
single pin, and it is acceptable while the packages live together.

## What moves

- All seven extension directories, unchanged in behavior.
- Their specifications and, for pi-to-go, the page and the end-to-end driver.
- Their package scripts, gathered into the root `package.json`.
- Their test and coverage settings. Coverage thresholds are recorded per
  package: the small extensions keep their existing bar, pi-to-go keeps none.

## What stays here

- Shell, terminal multiplexer, editor, terminal emulator configuration.
- Agent settings, themes, prompts, skills, permission system configuration.
- `install.sh`, which retargets the extension symlinks at the new repository.
- Every document about the migration and about pi-to-go security, until the move
  is complete.

## Wiring

- `install.sh` links `~/.pi/agent/extensions/<name>` to
  `pi-extensions/packages/<name>`.
- `.pi/hooks.json` calls the verification script in the new repository, passing
  the package name.
- The old project directory is deleted only after the new repository is green
  and pi loads every extension from it.

## Configuration

`install.sh` needs one machine-specific value: where the extensions repository
lives. It is read from the environment, never stored in the repository.

- Variable: `PI_EXTENSIONS_DIR`.
- Default when unset: `$HOME/Github/pi-extensions`.
- No prompt, so the installer stays a single command and can run unattended.
- Checked before anything is touched: the directory exists and contains the
expected packages. If not, the installer stops with one message naming the
variable and the expected layout. No partial install.
- Relinking is idempotent: it creates links for the packages that exist, and
  removes links under `~/.pi/agent/extensions/` that point at a previous
  location. Without that, the migration leaves stale links behind.

## Order of operations

1. Create the repository with the root workspace files.
2. Import the extension tree as a single commit.
3. Move packages into `packages/`, removing per-package duplicates of the shared
   configuration.
4. Adapt the verification script: one package on request, everything otherwise.
5. Verify in the new repository: typecheck, lint, format, tests.
6. Run the pi-to-go end-to-end driver from its new location.
7. Retarget `install.sh` and `.pi/hooks.json` here, add the `PI_EXTENSIONS_DIR`
   lookup, and rerun the installer.
8. Start pi by hand and confirm every extension loads.
9. Delete the old directory from this repository.

Steps 7 and 8 come before step 9 on purpose. Deleting first leaves broken
symlinks and pi unable to load extensions.

## Verification

- Typecheck reports zero errors.
- Lint reports zero findings.
- Format check reports every file identical.
- The test suite passes with the count reported against the number before the
  move.
- The pi-to-go end-to-end driver passes from the new path, which proves real pi
  processes still find and spawn the extension.
- pi started by hand loads every extension, and the pi-to-go footer appears.
- Every symlink under `~/.pi/agent/extensions/` resolves into the new
  repository, and none resolves into the deleted directory.

## Risks

- The end-to-end driver and the static file handler locate files relative to the
  module, so they follow the move. They are also the first things to check if
  something fails.
- One pin means one bad pi version breaks every extension at once. That is the
  trade for having no drift.
- The verification script is keyed by project today and by package afterwards.
  A stale hook entry silently verifies nothing.

## Out of scope

- Any change to extension behavior.
- Any change to pi-to-go's wire protocol, page, or tests.
- The Android application itself, which is built after the move.
