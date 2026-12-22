#!/usr/bin/env bash
# Installs the VM Manager runner on macOS as a LaunchAgent (starts at login, restarts if it crashes).
# Installs Homebrew packages: qemu, node, swtpm and (Apple Silicon only) tart.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUNNER_DIR="$ROOT/runner"
LABEL="com.vmmanager.runner"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/vm-manager-runner.log"

[ "$(uname -s)" = "Darwin" ] || { echo "This script is for macOS."; exit 1; }
[ -f "$ROOT/.env" ] || { echo "Missing $ROOT/.env; run ./setup.sh first."; exit 1; }
set -a
# shellcheck disable=SC1091
. "$ROOT/.env"
set +a
: "${RUNNER_TOKEN:?RUNNER_TOKEN not set in .env}"
: "${VMM_DATA_DIR:?VMM_DATA_DIR not set in .env}"

if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew is required: https://brew.sh"
  exit 1
fi
BREW_PREFIX="$(brew --prefix)"

echo "==> Installing QEMU, Node.js and swtpm (Homebrew)…"
for pkg in qemu node swtpm; do
  brew list --formula "$pkg" >/dev/null 2>&1 || brew install "$pkg"
done
if [ "$(uname -m)" = "arm64" ]; then
  if ! command -v tart >/dev/null 2>&1; then
    echo "==> Installing Tart (needed for macOS guests)…"
    brew install openai/tools/tart || echo "   Tart install failed; macOS guests will be unavailable (Linux/Windows still work)."
  fi
fi

echo "==> Installing runner dependencies…"
(cd "$RUNNER_DIR" && npm ci --omit=dev --no-audit --no-fund)

NODE_BIN="$(command -v node)"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs" "$VMM_DATA_DIR"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$RUNNER_DIR/src/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$RUNNER_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>RUNNER_TOKEN</key><string>$RUNNER_TOKEN</string>
    <key>VMM_DATA_DIR</key><string>$VMM_DATA_DIR</string>
    <key>RUNNER_BIND</key><string>${RUNNER_BIND:-127.0.0.1}</string>
    <key>RUNNER_PORT</key><string>${RUNNER_PORT:-7070}</string>
    <key>PATH</key><string>$BREW_PREFIX/bin:$BREW_PREFIX/sbin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST"

echo "==> Starting runner…"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# launchd can take some seconds to end the old runner. Until it has, starting the new one fails
# ("Bootstrap failed: 5"), and this script would stop with no runner at all.
for _ in $(seq 1 30); do
  launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break
  sleep 1
done
loaded=""
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$(id -u)" "$PLIST"; then loaded=1; break; fi
  sleep 2
done
if [ -z "$loaded" ]; then
  echo "!!  macOS didn't start the runner. Your VMs are not affected. Run this script again in a minute: $0"
  exit 1
fi
launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
ok=""
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${RUNNER_PORT:-7070}/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
# guacd (Remote Desktop in the browser) runs in Docker: see docker-compose.yml. An earlier
# version of this script tried to install it with Homebrew, which has no package for it.
launchctl bootout "gui/$(id -u)/com.vmmanager.guacd" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.vmmanager.guacd.plist"

if [ -n "$ok" ]; then
  echo "==> Runner is running. Log: $LOG"
else
  echo "!!  Runner did not answer after 20 seconds. Last lines of its log ($LOG):"
  tail -n 25 "$LOG" 2>/dev/null || echo "    (no log yet)"
  echo "    launchd status:"
  launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state =|last exit code|pid =" | sed 's/^/    /' || true
fi
