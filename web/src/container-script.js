// What runs inside a Linux machine to deploy your own containers there, and what its output means.
// Everything goes through the guest agent, whose commands are short, so files are sent in pieces.
import { gzipSync } from 'node:zlib';
import { APPS_DIR, STATE_DIR } from './app-setup.js';
import { NO_RESTART } from './updates-script.js';

const WORK = '/run/stackmini-containers'; // cleared by a restart, and only root can read it
const LONGEST = 3900; // characters in one command (runner/src/guestrun.js takes 4000)
const MARK = '.stackmini-container'; // in the folders made here, so another folder is never touched

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/; // also Docker's rule for a project; safe in a command

const RUN = `#!/bin/bash
# Deploys a container for StackMini. Its files are in $work/new.
name=$1
work=${WORK}/$name
dir=${APPS_DIR}/$name
export DEBIAN_FRONTEND=noninteractive HOME=/root
umask 022
has() { docker compose version > /dev/null 2>&1; }
deploy() {
  if command -v cloud-init > /dev/null; then
    echo "Waiting for the machine's first setup to finish..."
    timeout 1800 cloud-init status --wait > /dev/null 2>&1
  fi
  # an app server may be installing Docker right now
  for _ in $(seq 90); do
    systemctl is-active --quiet stackmini-apps 2> /dev/null && [ "$(cat ${STATE_DIR}/docker 2> /dev/null)" != done ] || break
    sleep 10
  done
  if ! has; then
    echo "Installing Docker..."
    if command -v apt-get > /dev/null; then
      apt="apt-get -q -y --no-remove -o DPkg::Lock::Timeout=900"
      docker=docker.io
      command -v docker > /dev/null && docker=
      $apt update
      for compose in docker-compose-v2 docker-compose-plugin docker-compose; do
        has || $apt install $docker $compose
      done
    elif command -v dnf > /dev/null; then
      if command -v docker > /dev/null; then dnf -y install docker-compose-plugin || dnf -y install docker-compose
      else dnf -y install moby-engine docker-compose; fi
    fi
    if ! has; then
      echo "Docker with Compose 2 couldn't be installed from this system's own packages. Install it as https://docs.docker.com/engine/install says, then deploy again."
      return 1
    fi
  fi
  systemctl enable --now docker || return 1
  if [ -e "$dir" ] && [ ! -e "$dir/${MARK}" ]; then
    echo "The machine already has a folder $dir that wasn't made here. Choose another name."
    return 1
  fi
  mkdir -p "$dir" "$work/old" && touch "$dir/${MARK}" || return 1
  cd "$dir" || return 1
  for f in compose.yaml .env Dockerfile; do
    [ -e "$f" ] && cp -p "$f" "$work/old/$f"
    if [ -e "$work/new/$f" ]; then install -m 600 "$work/new/$f" "$f" || return 1; else rm -f "$f"; fi
  done
  if ! docker compose -p "$name" -f compose.yaml config --quiet; then
    echo "The Compose file has a mistake, so nothing was started."
    [ -e "$work/old/compose.yaml" ] || return 1 # the first one: it stays, to be corrected
    for f in compose.yaml .env Dockerfile; do
      rm -f "$f"
      [ -e "$work/old/$f" ] && cp -p "$work/old/$f" "$f"
    done
    return 1
  fi
  if grep -q /srv/media compose.yaml; then # the folder that the media apps share
    mkdir -p /srv/media/music /srv/media/books /srv/media/downloads
    chown 1000:1000 /srv/media /srv/media/music /srv/media/books /srv/media/downloads
  fi
  echo "Downloading..."
  docker compose -p "$name" -f compose.yaml pull --quiet --ignore-buildable || echo "Not everything could be downloaded. Trying with what is there."
  echo "Starting..."
  docker compose -p "$name" -f compose.yaml up --detach --build --remove-orphans || return 1
  echo "Started."
}
deploy > "$work/log" 2>&1 < /dev/null
echo $? > "$work/code.new"
rm -rf "$work/new" "$work/old" "$work/run.sh"
mv "$work/code.new" "$work/code"
`;

/** The commands that send these files ({ name: text }) and start the deployment, in order. */
export function deployCommands(name, files) {
  const work = `${WORK}/${name}`;
  const lines = [`systemctl is-active --quiet stackmini-container-${name} && { echo 'This container is being deployed already.'; exit 5; }`,
    `rm -rf ${work}; mkdir -p ${work}/new || exit 1`];
  const all = [['run.sh', RUN], ...Object.entries(files).map(([f, text]) => [`new/${f}`, text])];
  for (const [f, text] of all) {
    const packed = gzipSync(text).toString('base64');
    for (let i = 0; i < packed.length; i += 3000) lines.push(`printf %s '${packed.slice(i, i + 3000)}' >> ${work}/${f}.b64 || exit 1`);
  }
  for (const [f] of all) lines.push(`base64 -d < ${work}/${f}.b64 | gzip -d > ${work}/${f} && rm ${work}/${f}.b64 || exit 1`);
  lines.push(`: > ${work}/log`, `systemd-run --quiet --collect ${NO_RESTART} --unit=stackmini-container-${name} --setenv=PATH="$PATH" "$(command -v bash)" ${work}/run.sh ${name}`);
  const commands = [];
  for (const line of lines) {
    const last = commands.at(-1);
    if (last !== undefined && last.length + line.length < LONGEST) commands[commands.length - 1] = `${last}\n${line}`;
    else commands.push(`umask 077\n${line}`); // each one is a shell of its own
  }
  return commands;
}

/** First line: the exit code, "running", or "gone" after a restart. Then the end of the log. Read it with readProgress. */
export const progress = (name) => `cd ${WORK}/${name} 2> /dev/null || { echo gone; exit 0; }
cat code 2> /dev/null || echo running
tail -c 3000 log`;

/** Prints "@name" for each, then a JSON line for each of its containers. */
export const look = (names) => `for n in ${names.join(' ')}; do
  echo "@$n"
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$n" 2> /dev/null)
  [ -n "$ids" ] && docker inspect -f '[{{json .State.Status}},{{json .State.ExitCode}},{{json .HostConfig.NetworkMode}},{{json .NetworkSettings.Ports}},{{json .Config.ExposedPorts}}]' $ids
done
exit 0`;

/** What `look` printed: { name: { state, ports: [{ proto, port, inside }] } }. Only ports that others can reach. */
export function readLook(output) {
  const out = {};
  let boxes = null;
  const found = new Map();
  for (const line of String(output).split('\n')) {
    if (line.startsWith('@')) { boxes = []; found.set(line.slice(1).trim(), boxes); continue; }
    try { boxes?.push(JSON.parse(line)); } catch { /* a warning of Docker's */ }
  }
  for (const [name, list] of found) {
    const ports = new Map();
    const add = (key, port) => {
      const [inside, proto] = String(key).split('/');
      const p = { proto, port: Number(port ?? inside), inside: Number(inside) };
      if (['tcp', 'udp'].includes(proto) && p.port > 0 && p.port < 65536 && p.inside > 0) ports.set(`${proto}:${p.port}`, p);
    };
    for (const [, , mode, published, exposed] of list) {
      if (mode === 'host') Object.keys(exposed || {}).forEach((k) => add(k));
      else for (const [k, to] of Object.entries(published || {})) for (const t of to || []) if (!/^(127\.|::1$)/.test(t.HostIp || '')) add(k, t.HostPort);
    }
    const up = list.filter(([s]) => s === 'running').length;
    // a container that did its work once and ended well is fine
    const bad = list.some(([s, code]) => s !== 'running' && !(s === 'exited' && code === 0));
    out[name] = { state: !up ? (list.some(([s]) => s === 'restarting') ? 'restarting' : 'stopped') : bad ? 'partly' : 'running', ports: [...ports.values()] };
  }
  return out;
}

/** Prints the files of a container, base64, one line each. */
export const readFiles = (name) => `cd ${APPS_DIR}/${name} && [ -e ${MARK} ] || exit 4
for f in compose.yaml .env Dockerfile; do [ -e $f ] && echo "$f $(gzip -c $f | base64 -w 0)"; done
exit 0`;

export const logOf = (name) => `cd ${APPS_DIR}/${name} 2> /dev/null && docker compose -p ${name} logs --no-color --tail 100 2>&1`;

/** Stops and removes the containers; with `data` also their volumes and their folder. */
export const removal = (name, data) => `dir=${APPS_DIR}/${name}
[ -e $dir ] || exit 0
[ -e $dir/${MARK} ] || { echo "$dir wasn't made by StackMini"; exit 4; }
cd $dir || exit 1
if [ -e compose.yaml ]; then
  # Docker refuses a file with a mistake; without the file it goes by the name alone
  if docker compose -p ${name} -f compose.yaml config --quiet > /dev/null 2>&1; then set -- -f compose.yaml; else cd /; fi
  docker compose -p ${name} "$@" down --remove-orphans${data ? ' --volumes' : ''} || exit 1
fi
${data ? 'cd / && rm -rf -- "$dir"' : 'exit 0'}`;
