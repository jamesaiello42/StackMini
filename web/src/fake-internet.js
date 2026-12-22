// The helper VM that plays the internet for isolated VMs.
import express from 'express';
import crypto from 'node:crypto';
import { FAKENET, fakenetUserData } from './fakenet.js';
import { db, saveDb, runner, wrap, bad } from './core.js';
import { validateVm } from './vm-fields.js';
import { withStatus, quickCreate } from './provision.js';

export const fakeInternetRoutes = express.Router();

// ---------- fake internet: a helper VM that answers isolated VMs on the "fakenet" network ----------
// See fakenet.js. Set up once with internet (it powers itself off when done), then "finish"
// moves it to the internal network and isolates it for good.
const fakenetVm = () => db.vms.find((v) => v.fakenet);
fakeInternetRoutes.get('/api/fake-internet', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) return res.json({ state: 'none', ...FAKENET });
  const st = await withStatus(vm);
  const state = vm.fakenet.stage === 'ready' ? 'ready' : vm.pending || st.status?.running ? 'setting-up' : 'setup-done';
  res.json({ state, ...FAKENET, vm: { id: vm.id, name: vm.name, running: !!st.status?.running } });
}));
fakeInternetRoutes.post('/api/fake-internet', wrap(async (req, res) => {
  if (fakenetVm()) throw bad('The fake internet helper already exists', 409);
  const r = await quickCreate({
    image: 'ubuntu-24.04', name: 'fake-internet', cpus: 1, memoryMB: 1024, diskGB: 10, network: { mode: 'nat' },
    // nobody logs in (the cloud-config has no users); the password only satisfies Quick Create
    cloudInit: { customUserData: fakenetUserData(), password: crypto.randomBytes(24).toString('base64url') },
  }, req, { fakenet: { stage: 'setup' }, tags: ['fake-internet'], portForwards: [],
    notes: 'Fake internet for isolated VMs: answers on the internal network "fakenet" (10.66.0.1). Set up once with internet; it powers itself off when done. Then click Finish setup on the Sandbox page.' });
  res.json(r);
}));
fakeInternetRoutes.post('/api/fake-internet/finish', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) throw bad('Set up the fake internet helper first', 404);
  if (vm.fakenet.stage === 'ready') return res.json(await withStatus(vm));
  if (vm.pending) throw bad('The helper is still being created', 409);
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  if (st.running) throw bad('The helper is still setting itself up. It shuts down by itself when done (a few minutes).', 409);
  // from now on it only ever sees the fakenet network
  const next = validateVm({ network: { mode: 'internal', name: FAKENET.network }, isolated: true }, { ...vm, portForwards: [] });
  Object.assign(vm, next, { fakenet: { stage: 'ready' }, autostart: false });
  saveDb();
  res.json(await withStatus(vm));
}));
