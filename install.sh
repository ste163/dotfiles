#!/usr/bin/env bash
set -e

DOTFILES="$(cd "$(dirname "$0")" && pwd)"

# --- Config table (source, destination, type: file|dir) ---
SRCS=(
  "$DOTFILES/.tmux.conf"
  "$DOTFILES/btop.conf"
  "$DOTFILES/nvim"
  "$DOTFILES/ghostty"
  "$DOTFILES/tmux/tmux-state-save"
  "$DOTFILES/tmux/tmux-state-restore"
  "$DOTFILES/tmux/tmux-auto-saver"
)
DSTS=(
  "$HOME/.tmux.conf"
  "$HOME/.config/btop/btop.conf"
  "$HOME/.config/nvim"
  "$HOME/.config/ghostty"
  "$HOME/.local/bin/tmux-state-save"
  "$HOME/.local/bin/tmux-state-restore"
  "$HOME/.local/bin/tmux-auto-saver"
)
TYPES=(
  "file"
  "file"
  "dir"
  "dir"
  "file"
  "file"
  "file"
)

link_entry() {
  local src="$1" dst="$2" type="$3"
  mkdir -p "$(dirname "$dst")"
  if [ "$type" = "dir" ]; then
    if [ -L "$dst" ]; then
      rm "$dst"
    elif [ -e "$dst" ]; then
      echo "Error: $dst already exists and is not a symlink. Back it up and remove it first."
      exit 1
    fi
  fi
  ln -sf "$src" "$dst"
  echo "Linked: $dst"
}

echo "Dotfiles: $DOTFILES"
echo ""

for i in "${!SRCS[@]}"; do
  link_entry "${SRCS[$i]}" "${DSTS[$i]}" "${TYPES[$i]}"
done

# --- Pi config (item-level symlinks, never the whole ~/.pi/agent dir) ---
# ~/.pi/agent holds real credentials (auth.json) and state (sessions/, npm/)
# that must never be synced via a public dotfiles repo, so only known config
# items are linked individually. models.json is machine-local and
# gitignored: keys are dummies or $ENV interpolation, and real keys live
# in per-machine shell profiles. Never commit it.
PI_SRC="$DOTFILES/.pi"
PI_DST="$HOME/.pi/agent"
mkdir -p "$PI_DST"

PI_ITEMS=(
  "settings.json:file"
  "APPEND_SYSTEM.md:file"
  "models.json:file"
  "mcp.json:file"
  "skills:dir"
  "themes:dir"
  "extensions:dir"
)
for entry in "${PI_ITEMS[@]}"; do
  item="${entry%%:*}"
  type="${entry##*:}"
  [ -e "$PI_SRC/$item" ] || continue
  link_entry "$PI_SRC/$item" "$PI_DST/$item" "$type"
done

# pi-lens reads its machine-global config from ~/.pi-lens/config.json, not
# from ~/.pi/agent/, so this one item links to a different destination.
# The source lives at .pi-lens/config.json (a directory, not the project
# config file .pi-lens.json) so pi-lens never mistakes it for a project config.
link_entry "$DOTFILES/.pi-lens/config.json" "$HOME/.pi-lens/config.json" "file"

# --- Extensions (packages in the extensions repository -> .pi/extensions/*) ---
# Extension code lives in its own repository. .pi/extensions/ here stays a real,
# tracked directory, because installed packages such as pi-permission-system keep
# real state there, and it is linked as a whole to ~/.pi/agent/extensions. So each
# extension package gets its own symlink placed inside it, and that whole-directory
# link carries both kinds of content through.
#
# Where that repository lives is the one machine-specific value this script needs.
# It comes from the first argument, else the environment, else the default location,
# and is never stored here. A named path must be real; an absent default means the
# machine has no extensions repository, so that step is skipped and reported.
PI_EXTENSIONS_EXPLICIT=0
PI_EXTENSIONS_SKIPPED=0

if [ -n "${1:-}" ]; then
  PI_EXTENSIONS_DIR="$1"
  PI_EXTENSIONS_EXPLICIT=1
elif [ -n "${PI_EXTENSIONS_DIR:-}" ]; then
  PI_EXTENSIONS_EXPLICIT=1
fi
PI_EXTENSIONS_DIR="${PI_EXTENSIONS_DIR:-$HOME/Github/pi-extensions}"

if [ ! -d "$PI_EXTENSIONS_DIR/packages" ]; then
  if [ "$PI_EXTENSIONS_EXPLICIT" -eq 1 ]; then
    echo "Error: PI_EXTENSIONS_DIR does not look like the extensions repository." >&2
    echo "  PI_EXTENSIONS_DIR=$PI_EXTENSIONS_DIR" >&2
    echo "  expected: \$PI_EXTENSIONS_DIR/packages/<extension>/" >&2
    echo "  clone the repository there, or set PI_EXTENSIONS_DIR to its location." >&2
    exit 1
  fi
  PI_EXTENSIONS_SKIPPED=1
fi

# Remove links left behind by the previous layout: a link whose target is gone, or
# one that points into the project directory this repository used to hold.
PREVIOUS_EXTENSIONS_SRC="$DOTFILES/pi-extension-development/extensions"
for existing in "$PI_SRC/extensions"/*; do
  [ -L "$existing" ] || continue
  target="$(readlink "$existing" || echo "")"
  if [ ! -e "$existing" ] || [ "${target#"$PREVIOUS_EXTENSIONS_SRC"}" != "$target" ]; then
    rm "$existing"
    echo "Removed stale link: $existing -> $target"
  fi
done

if [ "$PI_EXTENSIONS_SKIPPED" -eq 0 ]; then
  for pkg in "$PI_EXTENSIONS_DIR"/packages/*/; do
    [ -d "$pkg" ] || continue
    ext_name="$(basename "$pkg")"
    link_entry "$PI_EXTENSIONS_DIR/packages/$ext_name" "$PI_SRC/extensions/$ext_name" "dir"
  done
fi

echo ""
echo "Action required: add the following line to your ~/.zshrc (if not already present)."
echo "It must come AFTER 'export ZSH=...' but BEFORE 'source \$ZSH/oh-my-zsh.sh':"
echo ""
echo "  source $DOTFILES/.zshrc.shared"
echo ""
echo "Manual steps:"
echo "  - Install font from $DOTFILES/fonts/"
echo "  - Open $DOTFILES/mac-profile.terminal in Terminal.app to import the profile"

# --- Verification ---
echo ""
echo "Verifying symlinks..."
echo ""

PASS=0
FAIL=0

check_link() {
  local link="$1"
  local expected_target="$2"
  local actual_target
  actual_target="$(readlink "$link" 2>/dev/null || echo "")"
  if [ "$actual_target" = "$expected_target" ]; then
    echo "  ✓  $link -> $actual_target"
    PASS=$((PASS + 1))
  else
    echo "  ✗  $link"
    if [ -z "$actual_target" ]; then
      echo "     (not a symlink or does not exist)"
    else
      echo "     points to: $actual_target"
      echo "     expected:  $expected_target"
    fi
    FAIL=$((FAIL + 1))
  fi
}

for i in "${!DSTS[@]}"; do
  check_link "${DSTS[$i]}" "${SRCS[$i]}"
done

for entry in "${PI_ITEMS[@]}"; do
  item="${entry%%:*}"
  [ -e "$PI_SRC/$item" ] || continue
  check_link "$PI_DST/$item" "$PI_SRC/$item"
done

check_link "$HOME/.pi-lens/config.json" "$DOTFILES/.pi-lens/config.json"

if [ "$PI_EXTENSIONS_SKIPPED" -eq 0 ]; then
  for pkg in "$PI_EXTENSIONS_DIR"/packages/*/; do
    [ -d "$pkg" ] || continue
    ext_name="$(basename "$pkg")"
    check_link "$PI_SRC/extensions/$ext_name" "$PI_EXTENSIONS_DIR/packages/$ext_name"
  done
fi

echo ""
if [ "$FAIL" -eq 0 ]; then
  echo "All $PASS symlinks OK."
else
  echo "$PASS passed, $FAIL failed. Review the errors above."
fi

if [ "$PI_EXTENSIONS_SKIPPED" -eq 1 ]; then
  echo ""
  echo "Note: no pi-extensions repository at $PI_EXTENSIONS_DIR."
  echo "      Extensions were not symlinked."
fi

if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
