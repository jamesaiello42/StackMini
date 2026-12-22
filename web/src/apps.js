// App servers: Linux VMs that install the Docker apps you picked (app-catalog.js, app-setup.js).
// How far they are is read from inside the server, through its guest agent.
import express from 'express';
import { findVm, runner, wrap, bad, audit } from './core.js';
import { vmForRun, runInVm } from './run-command.js';
import { freePort } from './vm-fields.js';
import { appById } from './app-catalog.js';
import { APPS_DIR, STATE_DIR } from './app-setup.js';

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

/** A forward for each port of the apps: the same number on the Mac, or the next one that no VM and no other program has. */
export async function appForwards(ids, used) {
  const wanted = ids.map(appById).flatMap((a) => [a.port, ...(a.ports || [])]);
  const taken = new Set(used);
  let forwards = wanted.map((guest) => ({ proto: 'tcp', guest, host: freePort(guest, taken) }));
  for (let i = 0; i < 20; i++) {
    const { busy } = await runner('POST', '/api/ports/busy', { ports: forwards.map((f) => f.host) });
    if (!busy.length) return forwards;
    forwards = forwards.map((f) => (busy.includes(f.host) ? { ...f, host: freePort(f.host + 1, taken) } : f));
  }
  throw bad("Couldn't find free ports on the Mac for these apps");
}

const STATES = ['waiting', 'installing', 'failed', 'running', 'stopped'];
/** Prints a line for Docker and each app: its name, what the setup says, its containers and how many of them run. */
const look = (ids) => `cd ${STATE_DIR} 2> /dev/null || exit 0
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

function appVm(req) {
  const vm = findVm(req.params.id);
  if (!vm?.apps?.length) throw bad('not found', 404);
  return vm;
}
function appOf(req, vm) {
  const app = vm.apps.includes(req.params.app) && appById(req.params.app);
  if (!app) throw bad('not found', 404);
  return app;
}

export const appsRoutes = express.Router();
appsRoutes.use('/api/vms/:id/apps', (req, res, next) => (req.viaToken ? res.status(403).json({ error: 'Apps are looked after from a signed-in browser, not with an API token' }) : next()));

appsRoutes.get('/api/vms/:id/apps', wrap(async (req, res) => {
  const vm = appVm(req);
  try {
    vmForRun(vm.id);
    res.json({ answers: true, ...readLook((await runInVm(vm.id, look(vm.apps))).output) });
  } catch {
    res.json({ answers: false }); // it's off, or still starting
  }
}));

// Shown only when asked for: the password was made inside the server and StackMini doesn't keep it.
appsRoutes.post('/api/vms/:id/apps/:app/password', wrap(async (req, res) => {
  const vm = appVm(req), app = appOf(req, vm);
  if (!app.login) throw bad(`${app.name} has no password from StackMini`, 404);
  vmForRun(vm.id);
  const r = await runInVm(vm.id, `sed -n 's/^${app.login.secret}=//p' ${APPS_DIR}/${app.id}/.env`);
  const password = r.output.trim();
  if (r.code !== 0 || !password) throw bad(`${app.name} has no password yet. Wait until it's installed.`, 409);
  audit(req, 'app-password', vm, { app: app.id });
  res.json({ user: app.login.user, password });
}));

appsRoutes.get('/api/vms/:id/apps/:app/log', wrap(async (req, res) => {
  const vm = appVm(req), app = appOf(req, vm);
  vmForRun(vm.id);
  const r = await runInVm(vm.id, `cd ${APPS_DIR}/${app.id} 2> /dev/null && docker compose logs --no-color --no-log-prefix --tail 80 2>&1
[ "$(cat ${STATE_DIR}/${app.id} 2> /dev/null)" = done ] || { echo; echo "Installing:"; journalctl -u stackmini-apps --no-pager -o cat -n 30; }`);
  res.json({ log: r.output.replace(/\u001b\[[\d;]*m/g, '') }); // without the colours some apps write
}));
