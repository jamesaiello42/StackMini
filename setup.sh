#!/usr/bin/env bash
# One-command setup for VM Manager on a Mac (or a Linux box with KVM).
#   ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }

# 1. .env with random secrets
if [ ! -f .env ]; then
  token=$(openssl rand -hex 24)
  pass=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-14)
  cat > .env <<EOF
RUNNER_TOKEN=$token
ADMIN_USER=admin
ADMIN_PASSWORD=$pass
VMM_DATA_DIR=$HOME/VMManager
WEB_PORT=8080
EOF
  chmod 600 .env
  bold "Created .env"
fi
set -a
# shellcheck disable=SC1091
. ./.env
set +a
mkdir -p "$VMM_DATA_DIR/isos" "$VMM_DATA_DIR/vms"

# time zone for backup schedules (the container would otherwise use UTC)
if ! grep -q '^TZ=' .env; then
  tz=""
  if [ -L /etc/localtime ]; then tz=$(readlink /etc/localtime | sed 's#.*zoneinfo/##'); fi
  [ -n "$tz" ] && echo "TZ=$tz" >> .env && export TZ="$tz"
fi

# 2. runner + web
case "$(uname -s)" in
  Darwin)
    ./runner/scripts/install-macos.sh
    if ! command -v docker >/dev/null 2>&1; then
      echo
      bold "Docker is not installed. Install Docker Desktop (or OrbStack), start it, then run: docker compose up -d --build"
      exit 1
    fi
    docker compose up -d --build
    ;;
  Linux)
    [ -e /dev/kvm ] || echo "Warning: /dev/kvm not found; VMs will be emulated (slow)."
    docker compose -f docker-compose.linux.yml up -d --build
    ;;
  *) echo "Unsupported OS"; exit 1 ;;
esac

ip=$( (ipconfig getifaddr en0 || ipconfig getifaddr en1 || hostname -I | awk '{print $1}') 2>/dev/null | head -1 || true)
echo
bold "VM Manager is up."
echo "  Open:      http://localhost:${WEB_PORT}  ${ip:+(or http://$ip:${WEB_PORT} from other devices)}"
echo "  Username:  ${ADMIN_USER}"
echo "  Password:  ${ADMIN_PASSWORD}   (change it in .env, then: docker compose up -d)"
