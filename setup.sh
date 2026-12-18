#!/usr/bin/env bash
# One-command setup for VM Manager on a Mac (or a Linux box with KVM).
#   ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

# Commit checks: every commit (yours or a coding assistant's) must pass scripts/check.sh first
if [ -d .git ] && [ "$(git config core.hooksPath 2>/dev/null)" != "scripts/git-hooks" ]; then
  git config core.hooksPath scripts/git-hooks && echo "Commit checks turned on (scripts/git-hooks)."
fi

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

# who can reach the UI, and HTTPS (added to older .env files too)
if ! grep -q '^WEB_BIND=' .env; then
  printf '# Who can reach the web UI: 0.0.0.0 = any device on your network, 127.0.0.1 = this Mac only\nWEB_BIND=0.0.0.0\n' >> .env
  export WEB_BIND=0.0.0.0
fi
if ! grep -q '^HTTPS=' .env; then
  printf '# HTTPS: off, or on (self-signed certificate for localhost and TLS_HOSTNAMES)\nHTTPS=off\n' >> .env
  export HTTPS=off
fi
if ! grep -q '^TLS_HOSTNAMES=' .env; then
  names=""
  if command -v scutil >/dev/null 2>&1; then names="$(scutil --get LocalHostName 2>/dev/null || true)"; [ -n "$names" ] && names="$names.local"; fi
  lan=$( (ipconfig getifaddr en0 || ipconfig getifaddr en1 || hostname -I | awk '{print $1}') 2>/dev/null | head -1 || true)
  [ -n "$lan" ] && names="${names:+$names,}$lan"
  echo "TLS_HOSTNAMES=$names" >> .env
  export TLS_HOSTNAMES="$names"
fi

# 2. runner + web
case "$(uname -s)" in
  Darwin)
    ./runner/scripts/install-macos.sh
    if ! command -v docker >/dev/null 2>&1; then
      echo
      bold "Docker is not installed. Install Docker Desktop (or OrbStack), start it, then run ./setup.sh again."
      exit 1
    fi
    if docker compose version >/dev/null 2>&1; then
      COMPOSE="docker compose"
    elif command -v docker-compose >/dev/null 2>&1; then
      COMPOSE="docker-compose"
    else
      echo
      bold "Docker Compose is missing."
      echo "  Your 'docker' command has no 'compose' plugin. This happens when Docker was installed"
      echo "  with 'brew install docker' instead of Docker Desktop. Fix it with one of these:"
      echo "    - Install Docker Desktop (https://www.docker.com/products/docker-desktop/), start it, run ./setup.sh again"
      echo "    - Or: brew install docker-compose   then run ./setup.sh again"
      exit 1
    fi
    if ! docker info >/dev/null 2>&1; then
      echo
      bold "Docker is installed but not running. Start Docker Desktop (or 'colima start'), wait for it, then run ./setup.sh again."
      exit 1
    fi
    $COMPOSE up -d --build
    ;;
  Linux)
    [ -e /dev/kvm ] || echo "Warning: /dev/kvm not found; VMs will be emulated (slow)."
    docker compose -f docker-compose.linux.yml up -d --build
    ;;
  *) echo "Unsupported OS"; exit 1 ;;
esac

ip=$( (ipconfig getifaddr en0 || ipconfig getifaddr en1 || hostname -I | awk '{print $1}') 2>/dev/null | head -1 || true)
scheme=http
case "${HTTPS:-off}" in on | true | 1 | yes | self-signed) scheme=https ;; esac
[ -n "${TLS_CERT:-}" ] && scheme=https
echo
bold "VM Manager is up."
if [ "${WEB_BIND:-0.0.0.0}" = "127.0.0.1" ]; then
  echo "  Open:      $scheme://localhost:${WEB_PORT}   (this Mac only: WEB_BIND=127.0.0.1)"
else
  echo "  Open:      $scheme://localhost:${WEB_PORT}  ${ip:+(or $scheme://$ip:${WEB_PORT} from other devices)}"
fi
if [ "$scheme" = https ] && [ -z "${TLS_CERT:-}" ]; then
  echo "  HTTPS:     self-signed certificate: your browser warns once. Its fingerprint is in: docker logs vm-manager"
fi
echo "  Username:  ${ADMIN_USER}"
echo "  Password:  ${ADMIN_PASSWORD}   (change it in .env, then: ${COMPOSE:-docker compose} up -d)"
