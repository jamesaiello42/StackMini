#!/usr/bin/env bash
# Lets VMs join your home network with their own IP address ("bridged" networking).
#
# QEMU needs Apple's vmnet framework for this, which requires root. Instead of running
# QEMU as root, this installs socket_vmnet (https://github.com/lima-vm/socket_vmnet,
# the same helper Lima and Colima use) as a small root service; VMs connect to it
# through a socket while QEMU itself keeps running as your user.
#
# Usage: ./runner/scripts/enable-bridged-macos.sh [interface]   (default: the Mac's main interface, e.g. en0)
#        ./runner/scripts/enable-bridged-macos.sh --remove [interface]
set -euo pipefail

[ "$(uname -s)" = "Darwin" ] || { echo "This script is for macOS."; exit 1; }

REMOVE=0
if [ "${1:-}" = "--remove" ]; then REMOVE=1; shift; fi
IFACE="${1:-$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')}"
[ -n "$IFACE" ] || { echo "Could not detect your network interface; pass it, e.g.: $0 en0"; exit 1; }
[[ "$IFACE" =~ ^[a-z0-9]+$ ]] || { echo "Invalid interface name: $IFACE"; exit 1; }

LABEL="com.vmmanager.socket_vmnet.$IFACE"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
PREFIX="/opt/socket_vmnet"
SOCK="/var/run/socket_vmnet.bridged.$IFACE"
LOG="/var/log/socket_vmnet.$IFACE.log"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "$REMOVE" = 1 ]; then
  sudo launchctl bootout "system/$LABEL" 2>/dev/null || true
  sudo rm -f "$PLIST" "$SOCK"
  echo "Bridged networking on $IFACE removed."
  exit 0
fi

command -v brew >/dev/null 2>&1 || { echo "Homebrew is required: https://brew.sh"; exit 1; }

echo "==> Installing socket_vmnet…"
brew list --formula socket_vmnet >/dev/null 2>&1 || brew install socket_vmnet
SRC="$(brew --prefix socket_vmnet)/bin"

echo "==> Copying it to $PREFIX (root-owned, so the root service can't be swapped by a user process)…"
echo "    You may be asked for your Mac password."
sudo mkdir -p "$PREFIX/bin"
sudo install -o root -g wheel -m 755 "$SRC/socket_vmnet" "$SRC/socket_vmnet_client" "$HERE/bridge-service.sh" "$PREFIX/bin/"

echo "==> Installing a root service bridged to ${IFACE}…"
TMP="$(mktemp)"
cat > "$TMP" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PREFIX/bin/bridge-service.sh</string>
    <string>$IFACE</string>
    <string>$SOCK</string>
    <string>$LOG</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>UserName</key><string>root</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
sudo install -o root -g wheel -m 644 "$TMP" "$PLIST"
rm -f "$TMP"
sudo launchctl bootout "system/$LABEL" 2>/dev/null || true
# a service that hangs takes a while to stop, and can't be started again before that
for _ in $(seq 1 60); do launchctl print "system/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
sudo rm -f "$LOG"
sudo launchctl bootstrap system "$PLIST"

ready() { [ -S "$SOCK" ] && grep -q "is ready" "$LOG" 2>/dev/null; }
for _ in $(seq 1 100); do ready && break; sleep 0.5; done
if ready; then
  echo "==> Done. In StackMini, pick Network → Bridged ($IFACE) for any VM."
else
  echo "!!  Bridged networking on $IFACE isn't ready yet. Is the Mac connected through it? The service keeps trying; its log is $LOG"
  exit 1
fi
