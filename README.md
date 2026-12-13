# Dotfiles

## Setup (new machine)

Clone the repo and run the install script:

```sh
git clone git@github.com:ste163/nvim-setup.git ~/Github/dotfiles
cd ~/Github/dotfiles
bash ./install.sh
```

`install.sh` creates symlinks for all configs. Changes pulled via `git pull`
are live immediately. Edits to `~/.tmux.conf` etc. are edits to the repo — just `git add` and push.

### zsh

1. Install `oh-my-zsh`
2. Add the following line to `~/.zshrc`, **after** `export ZSH=...` but **before** `source $ZSH/oh-my-zsh.sh`:

   ```sh
   source ~/Github/dotfiles/.zshrc.shared
   ```

`.zshrc.shared` sets the theme and plugins that oh-my-zsh reads at startup. Machine-specific
paths and secrets stay in your local `~/.zshrc` below the `source $ZSH/oh-my-zsh.sh` line
and are never committed.

## font

Install the Nerd font from `fonts/`.

## ghostty

```sh
brew install ghostty
```

## tmux (at least v3.8)

```sh
brew install tmux
```

## Btop

```sh
brew install btop
```

## pi

Install from <https://pi.dev/>. The default pi model (`steambox/swift-1.5-iq3_xxs`) runs locally on the SteamOS box, served by Strata. Setup and operational rules live in `local-llm.md`.

After running `install.sh` (and after `pi` is installed), manually run:

```sh
pi update --all
```

to install packages referenced in `settings.json` (package installs live under
`~/.pi/agent/npm` and `git`, which aren't synced across machines).

### Local LLM (SteamOS box)

pi's default model (`steambox/swift-1.5-iq3_xxs`) is
served by Strata on the SteamOS box:

```sh
ssh deck@steamdeck.local   # into the box
strata-start               # launch the model server
```

Notes:

- Startup takes ~1 minute; it serves an OpenAI-compatible API on port
  8080, reachable as `steamdeck.local:8080`.
- pi on this Mac reaches it through the `steambox` provider in
  `.pi/models.json`.
- The box must not sleep while serving; power it off when done.
- Full setup and operational rules: `local-llm.md`.

### Skills

`.pi/skills/` is a whole-dir symlink (see `install.sh`), so every skill in the
repo deploys automatically. No install step, and no `install.sh` rerun when
you add one.

- **caveman** — vendored from
  [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman).
  Only the single text skill is vendored — the extras
  (commit, review, compress, stats, subagents, proxy, CLI) are excluded.
  `APPEND_SYSTEM.md` keeps it always on for chat replies; files, docs, code,
  and commits stay normal prose per the skill's own rules.

To update the skill: re-download `skills/caveman/SKILL.md` from the upstream
repo, then update the pin above.

### MCP

The `codebase-memory-mcp` server is used in this setup. Ensure it's downloaded and able to run:
<https://deusdata.github.io/codebase-memory-mcp/>

Update with `codebase-memory-mcp update`. Each update regenerates its pi
integration (tool extension `cbmem.ts`, `codebase-memory` skill, and the
AGENTS.md CBM section); those files are machine-generated and gitignored.

### Extensions

`.pi/extensions/` is a real, tracked directory — not a symlink itself. It holds two
kinds of content side by side:

- **Package-managed state**, e.g. `pi-permission-system/` (installed via the `packages`
  entry in `settings.json`). Its `config.json` is tracked/shared on purpose (that's the
  point of this repo); its `logs/` are gitignored.
- **Our own hand-written extensions**, whose source lives in a separate repository,
  `$PI_EXTENSIONS_DIR` (default `~/Github/pi-extensions`): a workspace of extension
  packages with one `package.json`, `tsconfig.json`, linting, formatting, and tests
  at its root. There is no build step: pi loads extensions via `jiti`, which runs
  `.ts` files directly at load time, so the exact files being typechecked/linted/
  tested are the exact same files pi loads — nothing is compiled or copied.

`install.sh` bridges the two: for every directory under
`$PI_EXTENSIONS_DIR/packages/`, it creates a matching symlink inside
`.pi/extensions/` (e.g. `.pi/extensions/subagent -> $PI_EXTENSIONS_DIR/packages/subagent`).
The existing whole-dir symlink (`.pi/extensions -> ~/.pi/agent/extensions`) then carries
both the package-managed state and our dev extensions through to pi automatically.

**Adding a new extension:** create it under `$PI_EXTENSIONS_DIR/packages/<name>/`
(see that repository's README and AGENTS.md for the required structure and workflow),
then rerun `install.sh` once so its symlink gets created in `.pi/extensions/`. After that,
editing the extension's source is live immediately (same as everything else symlinked
by this repo) — only brand-new extension directories need `install.sh` rerun.

### pi-durable

The durable research agent built on `@earendil-works/pi-durable` lives in the pi
code repository at `$PI_EXTENSIONS_DIR/pi-durable/researcher/`, alongside the
extensions. Run with `node --experimental-strip-types`; there is no build step.
It is not a pi extension and is not bridged by install.sh; pi spawns it as an MCP
stdio server via `.pi/mcp.json` (symlinked to `~/.pi/agent/mcp.json` by
`install.sh`). Research state lives in `~/.pi/agent/durable/` (SQLite, reports,
pidfile).

Nothing in this repository is typechecked, linted or tested; it is configuration,
and the verification hook lives with the code it verifies.

## neovim

> Setup using NVIM v0.13 (experimental), using the built-in package manager and built-in tree-sitter. Using the experimental v0.13 as it supports image rendering natively.

### Installing neovim

1. Download the `tree-sitter-cli` from `brew` on macOS or other package manager

#### Fresh macOS install

1. Download v0.13 experimental/nightly from nvim github. This is 
2. Extract the archive:

    ```sh
    tar xzf nvim-macos-arm64.tar.gz
    ```

3. Clear the macOS quarantine flag (required or it will be blocked from running):

    ```sh
    xattr -cr nvim-macos-arm64
    ```

4. Move to `/opt/`:

    ```sh
    sudo mv nvim-macos-arm64 /opt/nvim
    ```

5. Reload your shell:

    ```sh
    source ~/.zshrc
    ```

6. Verify:

    ```sh
    nvim --version
    ```

### Removing a package

1. Remove the plugin spec from `vim.pack.add()` in the relevant plugin file under `nvim/lua/plugins/` — otherwise it will be reinstalled on next startup.
2. Inside Neovim, run:

   ```
   :lua vim.pack.del({'<plugin-name>'})
   ```

   The plugin name defaults to the repository name (e.g. `blink.cmp` for `Saghen/blink.cmp`).
3. Neovim opens a confirmation buffer — run `:write` to confirm deletion or `:quit` to cancel.
4. `nvim-pack-lock.json` is updated automatically after confirmation.

**Example — removing `blink.cmp`:**

```
:lua vim.pack.del({'blink.cmp'})
```

### Plugin pinning

Every spec pins a commit sha in `version`, commented with its ref.

**Update a plugin:**

2. Edit `version` + comment
3. Restart (lockfile updates; disk untouched)
4. `:packupdate <name>` → review → `:write`
5. Restart

**Prune:** `:packdel <name>` removes disk + lockfile entry. `:packdel ++all` removes all inactive.

**Fresh install:**

```sh
rm -rf ~/.local/share/nvim/site/pack/core/opt/*
rm ~/Github/dotfiles/nvim/nvim-pack-lock.json
```

Restart — specs re-clone at their pinned shas; the lockfile rebuilds.

#### Reinstall / upgrade

Remove the old version:
    ```
    sudo rm -rf /opt/nvim
    ```

Follow fresh install steps
