// The helper VM that plays the internet for isolated VMs.
import express from 'express';
import crypto from 'node:crypto';
import { FAKENET, fakenetUserData } from './fakenet.js';
import { db, saveDb, findVm, runner, specFor, wrap, bad, audit } from './core.js';
import { validateVm } from './vm-fields.js';
import { withStatus, quickCreate } from './provision.js';

export const fakeInternetRoutes = express.Router();

// ---------- fake internet: a helper VM that answers isolated VMs on the "fakenet" network ----------
// See fakenet.js. One click sets it up: it needs the internet once, powers itself off when done, and
// then StackMini moves it to the internal network and isolates it for good. A file check starts it
// when it's off, and it's shut down again once no check needs it.
const IDLE_MS = (Number(process.env.VMM_FAKENET_IDLE_SEC) || 120) * 1000; // stays on this long, for the next check
const STOPPING_MS = 60_000; // how long shutting down may take
const SLOW_MS = 20 * 60_000; // setting up normally takes a few minutes

const fakenetVm = () => db.vms.find((v) => v.fakenet);
const statusOf = (vm) => runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);

/** From now on the helper only ever sees the fakenet network. */
function finish(vm) {
  const next = validateVm({ network: { mode: 'internal', name: FAKENET.network }, isolated: true }, { ...vm, portForwards: [] });
  Object.assign(vm, next, { fakenet: { stage: 'ready' }, autostart: false });
  saveDb();
}

/** Where the setup is. Finishes it when the helper was on and has shut itself down. */
async function setupState(vm) {
  if (vm.fakenet.stage === 'ready') return { state: 'ready' };
  if (vm.pending?.stage === 'error') return { state: 'failed', error: vm.pending.error };
  if (vm.pending) return { state: 'setting-up', pending: vm.pending };
  const st = await statusOf(vm);
  if (vm.fakenet.stage === 'ready') return { state: 'ready' }; // finished while the runner was asked
  if (st.running) {
    if (!vm.fakenet.startedAt) {
      vm.fakenet.startedAt = new Date().toISOString();
      saveDb();
    }
    return { state: 'setting-up', running: true, slow: Date.now() - Date.parse(vm.fakenet.startedAt) > SLOW_MS };
  }
  if (vm.startError) return { state: 'failed', error: vm.startError };
  // it only powers itself off when everything installed; turned off by someone, it may be half done
  // (nor when it crashed, or the Mac went off)
  const byHand = st.crashed || (vm.lastAction && vm.lastAction.action !== 'start');
  if (vm.fakenet.startedAt && !byHand) {
    finish(vm);
    return { state: 'ready' };
  }
  // created, and about to be started for the first time
  if (!vm.fakenet.startedAt && Date.now() - Date.parse(vm.createdAt) < SLOW_MS) return { state: 'setting-up' };
  return { state: 'setup-done' };
}

let idleSince = 0; // since when no check has needed the helper
let stoppingSince = 0; // when StackMini asked it to shut down

/** Turns the helper on for a file check, and remembers that a check did it. */
export async function startFakenetHelper(vm) {
  idleSince = 0;
  let st = await statusOf(vm);
  // it was just told to shut down: wait for that, then start it again
  while (st.running && Date.now() - stoppingSince < STOPPING_MS) {
    await new Promise((r) => setTimeout(r, 1000));
    st = await statusOf(vm);
  }
  stoppingSince = 0;
  if (!st.running) {
    await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm), 120000);
    vm.fakenet.forCheck = true;
    vm.lastAction = { action: 'start', at: new Date().toISOString() };
    saveDb();
  }
  idleSince = 0;
}

/** Is a file check, or another VM on its network, using the helper? */
async function helperNeeded(vm) {
  const checks = await runner('GET', '/api/filechecks');
  if (checks.some((r) => !r.final && r.network === 'fakenet')) return true;
  const onFakenet = (v) => [v.network, ...(v.nics || [])].some((n) => n?.mode === 'internal' && n.name === FAKENET.network);
  for (const v of db.vms.filter((x) => x.id !== vm.id && !x.pending && !x.template && onFakenet(x))) {
    if ((await statusOf(v)).running) return true;
  }
  return false;
}

/** Shuts the helper down when no check needs it. Only when a check started it: turned on by hand, it stays on. */
async function stopWhenIdle(vm) {
  if (!vm.fakenet.forCheck || Date.now() - stoppingSince < STOPPING_MS) return;
  const st = await statusOf(vm);
  if (!st.running) {
    // off now, by StackMini or by hand: whoever turns it on next decides again
    delete vm.fakenet.forCheck;
    stoppingSince = 0;
    idleSince = 0;
    saveDb();
    return;
  }
  if (await helperNeeded(vm)) { idleSince = 0; return; }
  idleSince ||= Date.now();
  if (Date.now() - idleSince < IDLE_MS || !findVm(vm.id)) return;
  stoppingSince = Date.now();
  vm.lastAction = { action: 'stop', at: new Date().toISOString() };
  saveDb();
  await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: false });
  audit(null, 'fakenet-stop', vm);
}

/** Called once the web app is up. */
export function startFakenetWatch() {
  let busy = false;
  const run = async () => {
    const vm = fakenetVm();
    if (busy || !vm) return;
    busy = true;
    try {
      if (vm.fakenet.stage === 'ready') await stopWhenIdle(vm); else await setupState(vm);
    } catch (e) {
      if (e.status !== 502) console.error(`fake internet: ${e.message}`); // 502: the runner is restarting
    } finally { busy = false; }
  };
  setInterval(run, Math.min(10_000, IDLE_MS)).unref();
}

fakeInternetRoutes.get('/api/fake-internet', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) return res.json({ state: 'none', ...FAKENET });
  const setup = await setupState(vm);
  const st = await withStatus(vm);
  res.json({ ...setup, ...FAKENET, vm: { id: vm.id, name: vm.name, running: !!st.status?.running } });
}));
fakeInternetRoutes.post('/api/fake-internet', wrap(async (req, res) => {
  if (fakenetVm()) throw bad('The fake internet helper already exists', 409);
  const r = await quickCreate({
    image: 'ubuntu-24.04', name: 'fake-internet', cpus: 1, memoryMB: 1024, diskGB: 10, network: { mode: 'nat' },
    // nobody logs in (the cloud-config has no users); the password only satisfies Quick Create
    cloudInit: { customUserData: fakenetUserData(), password: crypto.randomBytes(24).toString('base64url') },
  }, req, { fakenet: { stage: 'setup' }, tags: ['fake-internet'], portForwards: [],
    notes: 'Fake internet for isolated VMs: answers on the internal network "fakenet" (10.66.0.1). It sets itself up once with internet, then StackMini isolates it. File checks turn it on and off.' });
  res.json(r);
}));
// only needed when someone turned the helper off during its setup
fakeInternetRoutes.post('/api/fake-internet/finish', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) throw bad('Set up the fake internet helper first', 404);
  if (vm.fakenet.stage === 'ready') return res.json(await withStatus(vm));
  if (vm.pending) throw bad('The helper is still being created', 409);
  if ((await statusOf(vm)).running) throw bad('The helper is still setting itself up. It shuts down by itself when done (a few minutes).', 409);
  finish(vm);
  res.json(await withStatus(vm));
}));
