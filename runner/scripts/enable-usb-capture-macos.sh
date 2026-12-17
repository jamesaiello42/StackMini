#!/usr/bin/env bash
# Lets VMs take USB devices that macOS is using, such as wired Xbox controllers
# (macOS 15 and later drive those itself).
#
# Taking a device from macOS needs root. This installs a small root-owned wrapper,
# /opt/vmmanager/bin/vmm-qemu-capture, and a sudoers rule that lets your user run it
# without a password. VM Manager then starts VMs that have saved USB devices through it:
# QEMU starts as root, claims the devices, and switches to your user before the VM runs.
#
# Trade-off: QEMU and its libraries live in Homebrew's folder, which your user can modify.
# So with this enabled, a program running as your user could gain root without a password.
# Only enable it on a Mac you trust, and remove it when you no longer need it.
#
# Usage: ./runner/scripts/enable-usb-capture-macos.sh            (install)
#        ./runner/scripts/enable-usb-capture-macos.sh --remove   (uninstall)
set -euo pipefail

[ "$(uname -s)" = "Darwin" ] || { echo "This script is for macOS. On Linux, give the runner access to /dev/bus/usb instead."; exit 1; }

PREFIX="/opt/vmmanager/bin"
HELPER="$PREFIX/vmm-qemu-capture"
SUDOERS="/etc/sudoers.d/vmmanager-usb"
HERE="$(cd "$(dirname "$0")" && pwd)"
ME="$(id -un)"

if [ "${1:-}" = "--remove" ]; then
  sudo rm -f "$SUDOERS" "$HELPER"
  sudo rmdir "$PREFIX" /opt/vmmanager 2>/dev/null || true
  echo "USB capture removed. VMs start as your user again; restart running VMs to apply."
  exit 0
fi

[ "$ME" != root ] || { echo "Run this as your normal user (it uses sudo itself)."; exit 1; }
[[ "$ME" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Unexpected user name: $ME"; exit 1; }

cat <<EOF
This lets VM Manager take USB devices that macOS is using (for example wired Xbox
controllers) and hand them to VMs.

It adds a sudoers rule so that your user ($ME) can run $HELPER
as root without a password. Because QEMU lives in Homebrew's folder, which your user
can change, any program running as $ME could use this to become root.

Remove it any time with: $0 --remove
EOF
read -r -p "Type yes to continue: " ANSWER
[ "$ANSWER" = "yes" ] || { echo "Cancelled."; exit 1; }

echo "==> Installing the wrapper to $PREFIX (root-owned)…"
echo "    You may be asked for your Mac password."
sudo mkdir -p "$PREFIX"
sudo chown root:wheel /opt/vmmanager "$PREFIX"
sudo chmod 755 /opt/vmmanager "$PREFIX"
sudo install -o root -g wheel -m 755 "$HERE/vmm-qemu-capture" "$HELPER"

echo "==> Adding the sudoers rule…"
TMP="$(mktemp)"
printf '# VM Manager: USB capture (remove with enable-usb-capture-macos.sh --remove)\n%s ALL=(root) NOPASSWD: %s\n' "$ME" "$HELPER" > "$TMP"
if ! sudo visudo -cf "$TMP" >/dev/null; then
  rm -f "$TMP"
  echo "The sudoers rule didn't validate; nothing was changed."
  exit 1
fi
sudo install -o root -g wheel -m 440 "$TMP" "$SUDOERS"
rm -f "$TMP"

if sudo -n -l "$HELPER" >/dev/null 2>&1; then
  echo "==> Done. In VM Manager, tick \"At every start\" for the device, plug it in, then (re)start the VM."
else
  echo "Installed, but sudo doesn't allow the wrapper yet. Check $SUDOERS."
  exit 1
fi
