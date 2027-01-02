// A Linux machine's own updates: how many are waiting, and installing them, through the guest agent.
import express from 'express';
import { LONG, saveDb, findVm, vmOf, runner, wrap, bad, audit, sleep } from './core.js';
import { stamp } from './schedule.js';
import { vmForRun, runInVm } from './run-command.js';
import { setNote } from './snap-notes.js';
import { alertOwner } from './alerts.js';
import { CHECK, INSTALL, PROGRESS, readCheck, readProgress } from './updates-script.js';

const POLL_MS = parseInt(process.env.UPDATES_POLL_MS, 10) || 4000;
const LONGEST_MS = 2 * 3600e3;
const jobs = new Map(); // VM id -> { state: checking | snapshot | installing | done | failed, log?, error?, did? }
const BUSY = ['checking', 'snapshot', 'installing'];

async function look(vm) {
  const found = readCheck(await runInVm(vm.id, CHECK));
  vm.updates = { at: new Date().toISOString(), ...found };
  if (findVm(vm.id)) saveDb();
  return found;
}

async function install(vm, job, snapshot) {
  if (snapshot) {
    job.state = 'snapshot';
    const name = `before-updates-${stamp()}`;
    await runner('POST', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`, { name }, LONG);
    setNote(vm, name, `Before ${vm.updates?.count || 'new'} update${vm.updates?.count === 1 ? '' : 's'}`);
    audit(null, 'snapshot', vm, { snapshot: name });
  }
  job.state = 'installing';
  // a small update can restart the guest agent before it has said that the installation started; its progress tells then
  const started = await runInVm(vm.id, INSTALL).catch((e) => { if (e.agentRestarted) return { code: 0 }; throw e; });
  if (started.code !== 0) throw new Error(started.output || `The installation didn't start (${started.code})`);
  const since = Date.now();
  let missed = 0;
  for (;;) {
    await sleep(POLL_MS);
    let now;
    try {
      now = readProgress((await runInVm(vm.id, PROGRESS)).output);
      missed = 0;
    } catch (e) {
      // the update can restart the guest agent, so it may be away for a moment
      if (++missed >= 15) throw new Error(`The machine stopped answering while it installed updates (${e.message}). They may still be going on in it.`);
      continue;
    }
    job.log = now.log;
    if (now.done) {
      if (now.code === null) throw new Error('The machine restarted before the updates were finished');
      if (now.code !== 0) throw new Error(`Installing ended with ${now.code}. The log below says why.`);
      break;
    }
    if (Date.now() - since > LONGEST_MS) throw new Error('Still installing after 2 hours. StackMini stopped waiting, but it goes on in the machine.');
  }
  const before = vm.updates?.count || 0;
  const left = (await look(vm)).count;
  job.did = left ? `${Math.max(0, before - left)} installed, ${left} still waiting` : 'It is up to date';
}

function begin(req, vm, state, work) {
  if (BUSY.includes(jobs.get(vm.id)?.state)) throw bad('This machine is busy with its updates already', 409);
  const job = { state };
  jobs.set(vm.id, job);
  work(job).then(() => { job.state = 'done'; }, (e) => { Object.assign(job, { state: 'failed', error: e.message }); throw e; })
    .catch((e) => {
      console.error(`updates: ${vm.name}: ${e.message}`);
      if (state !== 'checking') alertOwner('failed', `Updates of ${vm.name} failed`, e.message, { vm });
    })
    .finally(() => { if (state !== 'checking') audit(req, 'updates-install', vm, job.error ? { error: job.error } : { did: job.did }); });
  return job;
}

/** What was found or installed says nothing about a system that went back to a snapshot. Saving is up to the caller. */
export function forgetUpdates(vm) {
  delete vm.updates;
  if (!BUSY.includes(jobs.get(vm.id)?.state)) jobs.delete(vm.id);
}

const answer = (vm) => ({ updates: vm.updates || null, job: jobs.get(vm.id) || null });
function linuxVm(req) {
  if (!findVm(req.params.id)) throw bad('not found', 404);
  const vm = vmForRun(req.params.id);
  if (vm.os !== 'linux') throw bad('This works for Linux machines');
  return vm;
}

export const updatesRoutes = express.Router();
updatesRoutes.use('/api/vms/:id/updates', (req, res, next) => (req.viaToken ? res.status(403).json({ error: 'Updates are installed from a signed-in browser, not with an API token' }) : next()));
updatesRoutes.get('/api/vms/:id/updates', wrap(async (req, res) => {
  const vm = vmOf(req);
  res.json(answer(vm));
}));
updatesRoutes.post('/api/vms/:id/updates/check', wrap(async (req, res) => {
  const vm = linuxVm(req);
  begin(req, vm, 'checking', () => look(vm));
  res.json(answer(vm));
}));
updatesRoutes.post('/api/vms/:id/updates/install', wrap(async (req, res) => {
  const vm = linuxVm(req);
  begin(req, vm, 'installing', (job) => install(vm, job, req.body?.snapshot !== false));
  res.json(answer(vm));
}));
