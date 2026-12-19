#!/usr/bin/env bash
# One-command install of StackMini on an Apple Silicon Mac:
#
#     curl -fsSL https://raw.githubusercontent.com/jamesaiello42/StackMini/main/install.sh | bash
#
# or, from a copy of the repository (needed while the repository is private):
#
#     git clone https://github.com/jamesaiello42/StackMini.git && cd StackMini && ./install.sh
#
# It checks the Mac, installs Docker (Colima) if there is none, gets or updates the code, then
# runs ./setup.sh, which makes .env, installs the runner (QEMU, Node.js, swtpm, Tart) and starts
# the web app. Running it again is safe: it only adds what is missing.
# Settings: STACKMINI_DIR (default ~/StackMini), STACKMINI_REPO (the git URL).
set -euo pipefail

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[1mStackMini install: %s\033[0m\n' "$*" >&2; exit 1; }

# ---------- the Mac ----------
[ "$(uname -s)" = "Darwin" ] || fail "this installer is for macOS. On Linux, clone the repository and run ./setup.sh."
[ "$(uname -m)" = "arm64" ] || fail "StackMini needs an Apple Silicon Mac (M1 or later)."
major="$(sw_vers -productVersion | cut -d. -f1)"
[ "$major" -ge 14 ] || fail "StackMini needs macOS 14 (Sonoma) or later; this Mac has $(sw_vers -productVersion)."

# Homebrew: its installer asks for your password, so it's left to you
if ! command -v brew >/dev/null 2>&1; then
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$("$b" shellenv)" && break; done
fi
command -v brew >/dev/null 2>&1 || fail "Homebrew is needed. Install it from https://brew.sh (it asks for your password), then run this again."
brew_add() { for f in "$@"; do brew list --formula "$f" >/dev/null 2>&1 || brew install "$f"; done; }
command -v git >/dev/null 2>&1 || brew_add git

# ---------- Docker (the web app runs in a container) ----------
if ! docker info >/dev/null 2>&1; then
  if [ -d /Applications/Docker.app ] || [ -d /Applications/OrbStack.app ]; then
    fail "Docker Desktop or OrbStack is installed but not running. Start it, wait until it's ready, then run this again."
  fi
  bold "==> No Docker found: installing Colima (a small open-source Docker engine)…"
  brew_add colima docker docker-compose
  # let 'docker compose' find Homebrew's compose plugin
  mkdir -p "$HOME/.docker"
  if [ ! -f "$HOME/.docker/config.json" ]; then
    printf '{\n  "cliPluginsExtraDirs": ["%s/lib/docker/cli-plugins"]\n}\n' "$(brew --prefix)" > "$HOME/.docker/config.json"
  fi
  # as a login service, so Docker (and the web app) come back after a restart
  brew services start colima >/dev/null
  for _ in $(seq 1 90); do docker info >/dev/null 2>&1 && break; sleep 2; done
  docker info >/dev/null 2>&1 || fail "Colima started but Docker isn't answering. Try 'colima restart', then run this again."
fi

# ---------- the code ----------
here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$here" ] && [ -f "$here/setup.sh" ] && [ -d "$here/runner" ]; then
  DIR="$here"   # run from a copy of the repository
else
  DIR="${STACKMINI_DIR:-$HOME/StackMini}"
  REPO="${STACKMINI_REPO:-https://github.com/jamesaiello42/StackMini.git}"
  if [ -d "$DIR/.git" ]; then
    bold "==> Updating $DIR…"
    git -C "$DIR" pull --ff-only
  else
    bold "==> Getting StackMini into $DIR…"
    git clone "$REPO" "$DIR" || fail "couldn't clone $REPO. If the repository is private, clone it yourself (git clone …), then run ./install.sh inside it."
  fi
fi
cd "$DIR"

# ---------- .env, runner, web app ----------
./setup.sh

bold "Installed in $DIR. Your login password is ADMIN_PASSWORD in $DIR/.env."
