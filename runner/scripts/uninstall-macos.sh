#!/usr/bin/env bash
# Stops and removes the runner LaunchAgent. Your VMs and ISOs (VMM_DATA_DIR) are NOT deleted.
set -euo pipefail
LABEL="com.vmmanager.runner"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Runner removed. VM data was left in place."
