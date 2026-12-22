// Starts, suspends, shuts down, backs up or snapshots several VMs one after another. It runs here, not in the page, so it
// goes on when a phone locks or the page is closed. Nothing is ever forced off.
import express from 'express';
import crypto from 'node:crypto';
import { LONG, findVm, saveDb, runner, wrap, bad, audit, ensureBackupDir } from './core.js';
import { startVm } from './vms.js';
import { queueBackup } from './backups.js';

const ACTIONS = ['start', 'stop', 'suspend', 'backup', 'snapshot'];
const MAX_VMS = 100;
let job = null; // the one that runs, or the last one

const statusOf = (vm) => runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);

/** Does it to one VM as it is now, which can differ from when the page was drawn. Returns a note or null. */
export async function runOne(action, vm, { snapshot } = {}) {
  if (vm.pending) throw bad("It's still being set up");
  if (vm.template) throw bad("It's a template");
  if (action === 'backup') {
    await ensureBackupDir();
    queueBackup(vm, 'manual');
    return null;
  }
  const st = await statusOf(vm);
  if (action === 'start') {
    if (st.running) return 'It was already on.';
    try {
      return (await startVm(vm)).warning;
    } catch (e) {
      throw e.status === 423 ? bad("It's encrypted and locked. Start it by itself to enter its password.") : e;
    }
  }
  if (action === 'snapshot') {
    if (vm.engine === 'tart' && st.running) throw bad('It can only take a snapshot while it is off');
    await runner('POST', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`, { name: snapshot }, LONG);
    return null;
  }
  if (!st.running) return 'It was already off.';
  if (st.backup) throw bad("It's being backed up, so it was left on");
  if (vm.migration?.state === 'running') throw bad("It's being moved to another Mac, so it was left on");
  if (st.paused) throw bad("It's paused, so it was left as it is");
  let note = null;
  if (action === 'suspend') {
    if (vm.engine !== 'qemu') throw bad("macOS VMs can't be suspended");
    await runner('POST', `/api/vms/${vm.id}/suspend`, {}, 6 * 60e3);
  } else {
    note = (await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: false }))?.note || null;
  }
  vm.lastAction = { action, at: new Date().toISOString() };
  return note;
}

async function runJob(j, req) {
  for (const r of j.vms) {
    r.state = 'running';
    const vm = findVm(r.id); // it can be deleted while its turn comes
    try {
      if (!vm) throw bad('It no longer exists');
      const note = await runOne(j.action, vm, j);
      Object.assign(r, { state: 'done', ...(note ? { note } : {}) });
      saveDb();
      if (!note || j.action === 'stop') audit(req, j.action === 'backup' ? 'backup-ask' : j.action, vm, { group: true, ...(j.snapshot ? { snapshot: j.snapshot } : {}) });
    } catch (e) {
      Object.assign(r, { state: 'failed', error: e.message });
    }
  }
  j.finished = true;
}

export const groupRoutes = express.Router();
groupRoutes.post('/api/groups', wrap(async (req, res) => {
  const { action, ids } = req.body || {};
  if (!ACTIONS.includes(action)) throw bad(`action must be one of: ${ACTIONS.join(', ')}`);
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_VMS || ids.some((x) => typeof x !== 'string')) throw bad(`Choose 1 to ${MAX_VMS} machines`);
  const vms = [...new Set(ids)].map(findVm);
  if (vms.some((vm) => !vm)) throw bad('One of these machines no longer exists', 404);
  if (job && !job.finished) throw bad('Wait until the last group is done', 409);
  job = { id: crypto.randomBytes(8).toString('hex'), action, finished: false, ...(action === 'snapshot' ? { snapshot: `group-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}` } : {}), vms: vms.map((vm) => ({ id: vm.id, name: vm.name, state: 'waiting' })) };
  runJob(job, req).catch((e) => { job.finished = true; console.error(`group: ${e.message}`); });
  res.json(job);
}));
groupRoutes.get('/api/groups/latest', (req, res) => res.json(job || {}));
