// Runs one command in several VMs through their guest agents and collects the results.
// Kept in memory only: the command and its output can hold secrets.
import express from 'express';
import crypto from 'node:crypto';
import { findVm, runner, wrap, bad, audit, sleep } from './core.js';
import { asShown } from './updates-script.js';

const MAX_VMS = 50, MAX_COMMAND = 4000, KEEP_RUNS = 5, AT_ONCE = 4;
const WAIT_MS = 10 * 60e3;
const runs = []; // newest first

export function vmForRun(id) {
  const vm = findVm(id);
  if (!vm) throw bad('One of these VMs no longer exists', 404);
  const no = (why) => { throw bad(`${vm.name}: ${why}`, 409); };
  if (vm.engine !== 'qemu') no('commands work in Linux and Windows VMs, not in macOS VMs');
  if (vm.template) no("it's a template");
  if (vm.pending) no("it's still being set up");
  if (vm.isolated) no("it's isolated, so nothing is run in it from here");
  return vm;
}

/** Runs a command in one VM and waits for it: { code, output, truncated }. apart: it outlives a restart of the guest agent. */
export async function runInVm(id, command, { apart = false } = {}) {
  const deadline = Date.now() + WAIT_MS;
  const { pid, apart: name } = await runner('POST', `/api/vms/${id}/exec`, { command, ...(apart ? { apart } : {}) }, 30000);
  let missed = 0;
  for (let wait = 300; ; wait = Math.min(3000, wait * 1.5)) {
    await sleep(wait);
    let res;
    try {
      res = await runner('GET', `/api/vms/${id}/exec/${pid}${name ? `/${name}` : ''}`, null, 30000);
      missed = 0;
    } catch (e) {
      // a busy agent can miss a turn; a VM that was restarted by the command never answers for it
      if (++missed >= 5 || e.status === 404) throw Object.assign(bad(`The VM stopped answering while the command ran (${e.message})`), { agentRestarted: e.status === 404 });
      continue;
    }
    if (res.done) return { code: res.code, output: res.output, truncated: !!res.truncated };
    if (Date.now() > deadline) throw bad('Still running after 10 minutes. StackMini stopped waiting, but the command goes on in the VM.');
  }
}

async function runOne(r, command) {
  r.state = 'running';
  try {
    const { output, ...rest } = await runInVm(r.id, command, { apart: true });
    Object.assign(r, { state: 'done', ...rest, output: asShown(output || '') });
  } catch (e) {
    Object.assign(r, { state: 'failed', error: e.message });
  }
}

async function runAll(run) {
  const queue = [...run.vms];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let r = queue.shift(); r; r = queue.shift()) await runOne(r, run.command);
  }));
}

const going = (run) => run.vms.some((r) => r.state === 'waiting' || r.state === 'running');
/** Forgets the oldest results, but none that someone is still waiting for. */
function tidy() {
  for (let i = runs.length - 1; i > 0 && runs.length > KEEP_RUNS; i--) if (!going(runs[i])) runs.splice(i, 1);
}

export const runCommandRoutes = express.Router();
runCommandRoutes.use('/api/runs', (req, res, next) => (req.viaToken ? res.status(403).json({ error: 'Commands run from a signed-in browser, not with an API token' }) : next()));

runCommandRoutes.post('/api/runs', wrap(async (req, res) => {
  const { command, ids } = req.body || {};
  if (typeof command !== 'string' || !command.trim()) throw bad('Enter a command');
  if (command.length > MAX_COMMAND) throw bad(`The command can be at most ${MAX_COMMAND} characters`);
  if (command.includes('\0')) throw bad('The command has a character that is not allowed');
  if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== 'string')) throw bad('Choose at least one machine');
  const vms = [...new Set(ids)].map(vmForRun);
  if (vms.length > MAX_VMS) throw bad(`Choose at most ${MAX_VMS} machines`);
  const run = { id: crypto.randomBytes(8).toString('hex'), command, startedAt: new Date().toISOString(), vms: vms.map((vm) => ({ id: vm.id, name: vm.name, state: 'waiting' })) };
  // not the command itself: it can hold a password
  for (const vm of vms) audit(req, 'run-command', vm, { run: run.id, characters: command.length });
  runs.unshift(run);
  tidy();
  runAll(run);
  res.json(run);
}));
runCommandRoutes.get('/api/runs/latest', (req, res) => res.json(runs[0] || {}));
runCommandRoutes.get('/api/runs/:id', wrap(async (req, res) => {
  const run = runs.find((r) => r.id === req.params.id);
  if (!run) throw bad('These results are gone. StackMini keeps the last 5 until it restarts.', 404);
  res.json(run);
}));
