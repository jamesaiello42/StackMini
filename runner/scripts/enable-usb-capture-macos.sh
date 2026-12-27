#!/usr/bin/env bash
# Removes USB capture, which older versions of StackMini could install with this script.
#
# It let VMs take USB devices from macOS through a root-owned helper and a sudoers rule. With
# those installed, a program running as your user could become root. StackMini no longer uses
# them. The script keeps its old name because the installed rule and older notes point to it.
#
# Usage: ./runner/scripts/enable-usb-capture-macos.sh --remove
set -euo pipefail

[ "$(uname -s)" = "Darwin" ] || { echo "This script is for macOS."; exit 1; }

if [ "${1:-}" != "--remove" ]; then
  echo "StackMini no longer has USB capture, so there is nothing to turn on."
  echo "To remove what an older version installed, run: $0 --remove"
  exit 1
fi

echo "Removing USB capture. You may be asked for your Mac password."
sudo rm -f /etc/sudoers.d/vmmanager-usb /opt/vmmanager/bin/vmm-qemu-capture
sudo rmdir /opt/vmmanager/bin /opt/vmmanager 2>/dev/null || true
echo "USB capture is removed. Your VMs aren't affected."
