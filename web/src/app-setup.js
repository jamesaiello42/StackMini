// What an app server gets at its first start: Docker, and the Compose file of each picked app.
// cloud-init writes these files (runner/src/cloudinit.js) and starts the service below. It goes on
// after a restart, and tries again when a download failed, until every app has run once.
import { appById } from './app-catalog.js';

const SOURCE = '/usr/local/share/stackmini-apps'; // as StackMini wrote them
export const APPS_DIR = '/opt/apps'; // the ones in use: yours to change, never written over
export const STATE_DIR = '/var/lib/stackmini-apps';

const SCRIPT = `#!/bin/bash
# Installs Docker and the apps picked in StackMini. Each app is in ${APPS_DIR}, with its
# compose.yaml, its passwords (.env) and its data. This script leaves an app alone once it ran.
set -u
export DEBIAN_FRONTEND=noninteractive
mkdir -p ${APPS_DIR} ${STATE_DIR}
say() { echo "$2" > "${STATE_DIR}/$1.new" && mv "${STATE_DIR}/$1.new" "${STATE_DIR}/$1"; }
if ! docker compose version > /dev/null 2>&1; then
  say docker installing
  apt-get -q -o DPkg::Lock::Timeout=900 update
  if ! apt-get -q -y -o DPkg::Lock::Timeout=900 install docker.io docker-compose-v2; then
    say docker failed
    exit 1
  fi
fi
systemctl enable --now docker
say docker done
# what the media and download apps share; most of them run as user 1000, the first user of the server
mkdir -p /srv/media/music /srv/media/books /srv/media/downloads
chown 1000:1000 /srv/media /srv/media/music /srv/media/books /srv/media/downloads
failed=0
while read -r app; do
  [ "$(cat "${STATE_DIR}/$app" 2> /dev/null)" = done ] && continue
  dir="${APPS_DIR}/$app"
  mkdir -p "$dir"
  [ -e "$dir/compose.yaml" ] || cp "${SOURCE}/$app/compose.yaml" "$dir/compose.yaml"
  if [ ! -e "$dir/.env" ]; then
    ( umask 077
      while read -r name; do
        echo "$name=$(head -c 200 /dev/urandom | base64 -w 0 | tr -dc A-Za-z0-9 | head -c 24)"
      done < "${SOURCE}/$app/secrets" > "$dir/.env.new"
      mv "$dir/.env.new" "$dir/.env" )
  fi
  if [ -e "${SOURCE}/$app/frees-dns" ] && [ ! -e /etc/systemd/resolved.conf.d/stackmini-apps.conf ]; then
    # Ubuntu's own DNS helper has port 53, which this app needs
    mkdir -p /etc/systemd/resolved.conf.d
    printf '[Resolve]\\nDNSStubListener=no\\n' > /etc/systemd/resolved.conf.d/stackmini-apps.conf
    ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf
    systemctl restart systemd-resolved
  fi
  say "$app" installing
  if ( cd "$dir" && docker compose pull --quiet && docker compose up --detach --quiet-pull ) < /dev/null; then
    say "$app" done
  else
    say "$app" failed
    failed=1
  fi
done < ${SOURCE}/list
exit $failed
`;

const SERVICE = `[Unit]
Description=Install the apps picked in StackMini
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=2h
StartLimitBurst=6
[Service]
ExecStart=/usr/local/sbin/stackmini-apps
Restart=on-failure
RestartSec=60
# the containers belong to Docker, so they stay when this ends
[Install]
WantedBy=multi-user.target
`;

/** The files and the commands of cloud-init for these apps: { files: [{ path, content, mode }], commands: [[…]] }. */
export function appSetup(ids) {
  const apps = ids.map(appById).filter(Boolean);
  const files = [
    { path: '/usr/local/sbin/stackmini-apps', content: SCRIPT, mode: '0755' },
    { path: '/etc/systemd/system/stackmini-apps.service', content: SERVICE, mode: '0644' },
    { path: `${SOURCE}/list`, content: apps.map((a) => `${a.id}\n`).join(''), mode: '0644' },
  ];
  for (const a of apps) {
    files.push({ path: `${SOURCE}/${a.id}/compose.yaml`, content: `name: ${a.id}\n${a.compose}`, mode: '0644' });
    files.push({ path: `${SOURCE}/${a.id}/secrets`, content: (a.secrets || []).map((s) => `${s}\n`).join(''), mode: '0644' });
    if (a.freesDns) files.push({ path: `${SOURCE}/${a.id}/frees-dns`, content: 'yes\n', mode: '0644' });
  }
  return { files, commands: [['systemctl', 'daemon-reload'], ['systemctl', 'enable', '--now', '--no-block', 'stackmini-apps.service']] };
}
