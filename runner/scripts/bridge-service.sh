#!/bin/bash
# Keeps socket_vmnet running for one network interface. enable-bridged-macos.sh installs this
# root-owned next to socket_vmnet, and launchd runs it as root; don't run it by hand.
#
# Why socket_vmnet isn't started directly: right after a restart macOS can switch Wi-Fi off and
# on. socket_vmnet that starts in that moment waits forever for an answer from macOS: it doesn't
# stop, so launchd doesn't start it again, and bridged VMs get no network. So this waits until the
# interface is connected, and ends when socket_vmnet doesn't get going; launchd then tries again.
#
# Usage: bridge-service.sh INTERFACE SOCKET LOG [seconds socket_vmnet gets to start] [seconds of steady connection]
set -u

IFACE="$1"
SOCK="$2"
LOG="$3"
START_SECONDS="${4:-20}"
BIN="$(cd "$(dirname "$0")" && pwd)/socket_vmnet"
STEADY="${5:-10}" # seconds in a row that the interface must be connected: macOS can still switch it off
CHILD=""

# the log of the start before this one is kept: with a start that failed, it says why
[ -f "$LOG" ] && mv -f "$LOG" "$LOG.1"
exec > "$LOG" 2>&1

stop_child() {
  [ -n "$CHILD" ] || return 0
  kill "$CHILD" 2>/dev/null
  for _ in 1 2 3 4 5 6; do kill -0 "$CHILD" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$CHILD" 2>/dev/null # one that hangs ignores the first signal
  wait "$CHILD" 2>/dev/null
  CHILD=""
}
trap 'stop_child; rm -f "$SOCK"; exit 0' TERM INT

# no socket until it works: StackMini offers Bridged when it sees one
rm -f "$SOCK"
echo "Waiting for $IFACE to be connected"
steady=0
while [ "$steady" -lt "$STEADY" ]; do
  if ifconfig "$IFACE" 2>/dev/null | grep -q 'status: active'; then steady=$((steady + 1)); else steady=0; fi
  sleep 1
done

"$BIN" --vmnet-mode=bridged "--vmnet-interface=$IFACE" --socket-group=staff "$SOCK" &
CHILD=$!

# it prints the settings macOS gave it, vmnet_interface_id among them, once the bridge is up
waited=0
until grep -q 'vmnet_interface_id' "$LOG"; do
  if ! kill -0 "$CHILD" 2>/dev/null || [ "$waited" -ge "$START_SECONDS" ]; then
    echo "socket_vmnet didn't start on $IFACE; trying again soon"
    stop_child
    rm -f "$SOCK"
    exit 1
  fi
  sleep 1
  waited=$((waited + 1))
done
echo "Bridged networking on $IFACE is ready"

wait "$CHILD"
code=$?
rm -f "$SOCK"
exit "$code"
