// Which servers can have apps, and how a server says how far its apps are.
import { appById } from './app-catalog.js';
import { STATE_DIR } from './app-setup.js';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export const MAX_APPS = 15;
const IMAGES = ['ubuntu-26.04', 'ubuntu-24.04']; // their own Docker packages come with Compose

/** Checks the picked apps for a new VM and returns their ids, or [] for none. */
export function cleanApps(input, { image, rosetta, network, customUserData }) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.some((id) => typeof id !== 'string' || !appById(id))) throw bad('Pick the apps from the list');
  const ids = [...new Set(input)];
  if (!ids.length) return [];
  if (ids.length > MAX_APPS) throw bad(`Pick up to ${MAX_APPS} apps for one server`);
  if (!IMAGES.includes(image)) throw bad('Servers with apps need Ubuntu 26.04 or 24.04');
  if (rosetta) throw bad("Servers with apps can't use Rosetta, because those VMs have no port forwards");
  if (customUserData) throw bad("Custom cloud-config replaces everything, so it can't be used together with apps");
  if (!['nat', 'bridged'].includes(network)) throw bad('Servers with apps need the internet: use NAT or Bridged');
  return ids;
}

const STATES = ['waiting', 'installing', 'failed', 'running', 'stopped'];
/** Prints a line for Docker and each app: its name, what the setup says, its containers and how many of them run. */
export const look = (ids) => `cd ${STATE_DIR} 2> /dev/null || exit 0
echo "docker $(cat docker 2> /dev/null)"
for app in ${ids.join(' ')}; do
  all=$(docker ps -a --filter "label=com.docker.compose.project=$app" --format '{{.State}}' 2> /dev/null)
  echo "$app $(cat $app 2> /dev/null || echo waiting) $(echo "$all" | grep -c .) $(echo "$all" | grep -cx running)"
done`;

/** What \`look\` printed: { docker, apps: { id: state } }. */
export function readLook(output) {
  const out = { docker: 'waiting', apps: {} };
  for (const line of String(output).split('\n')) {
    const [name, state, all, up] = line.trim().split(/\s+/);
    if (name === 'docker') out.docker = ['installing', 'failed', 'done'].includes(state) ? state : 'waiting';
    else if (appById(name)) {
      const now = state !== 'done' ? state : Number(all) > 0 && all === up ? 'running' : 'stopped';
      out.apps[name] = STATES.includes(now) ? now : 'waiting';
    }
  }
  return out;
}
