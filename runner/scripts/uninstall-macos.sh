#!/usr/bin/env bash
# Stops and removes the runner LaunchAgent. Your VMs and ISOs (VMM_DATA_DIR) are NOT deleted.
set -euo pipefail
LABEL="com.vmmanager.runner"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
if [ -e /etc/sudoers.d/vmmanager-usb ] || [ -e /opt/vmmanager/bin/vmm-qemu-capture ]; then
  echo "Removing USB capture (you may be asked for your password)…"
  "$(cd "$(dirname "$0")" && pwd)/enable-usb-capture-macos.sh" --remove
fi
echo "Runner removed. VM data was left in place."
