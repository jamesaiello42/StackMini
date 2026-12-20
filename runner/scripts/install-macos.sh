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

echo "==> Installing QEMU, Node.js, swtpm and guacd (Homebrew)…"
for pkg in qemu node swtpm guacamole-server; do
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
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
ok=""
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${RUNNER_PORT:-7070}/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
# guacd (Apache Guacamole) turns a VM's Remote Desktop into something the browser can show.
# It listens on this Mac only (127.0.0.1:4822); the runner is the only one that talks to it.
GUACD_LABEL="com.vmmanager.guacd"
GUACD_PLIST="$HOME/Library/LaunchAgents/$GUACD_LABEL.plist"
GUACD_LOG="$HOME/Library/Logs/vm-manager-guacd.log"
if [ -x "$BREW_PREFIX/sbin/guacd" ]; then
  cat > "$GUACD_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$GUACD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BREW_PREFIX/sbin/guacd</string>
    <string>-f</string>
    <string>-b</string>
    <string>127.0.0.1</string>
    <string>-l</string>
    <string>4822</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$GUACD_LOG</string>
  <key>StandardErrorPath</key><string>$GUACD_LOG</string>
</dict>
</plist>
EOF
  chmod 600 "$GUACD_PLIST"
  echo "==> Starting guacd (Remote Desktop in the browser)…"
  launchctl bootout "gui/$(id -u)/$GUACD_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$GUACD_PLIST"
  launchctl kickstart -k "gui/$(id -u)/$GUACD_LABEL" >/dev/null 2>&1 || true
else
  echo "   guacd isn't installed (brew install guacamole-server failed?); Remote Desktop in the browser will be unavailable."
fi

if [ -n "$ok" ]; then
  echo "==> Runner is running. Log: $LOG"
else
  echo "!!  Runner did not answer after 20 seconds. Last lines of its log ($LOG):"
  tail -n 25 "$LOG" 2>/dev/null || echo "    (no log yet)"
  echo "    launchd status:"
  launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state =|last exit code|pid =" | sed 's/^/    /' || true
fi
