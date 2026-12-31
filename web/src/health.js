// The health check: asks a VM once a minute whether it still answers, and tells the owner or
// restarts it when it doesn't for a while. Off until it's turned on, on a VM's page.
import express from 'express';
import { db, saveDb, findVm, runner, isBusy, wrap, bad, audit, statusOf } from './core.js';
import { alertOwner } from './alerts.js';
import { healthWatch as watch } from './health-watch.js';
import { RestartLimit, MAX_RESTARTS } from './alert-watch.js';

const TICK_MS = 60_000;
export const WINDOWS_MINUTES = 60; // Windows can be busy with an update for long, and a restart then can break it
const limit = new RestartLimit();
const busy = new Set();

const wanted = (vm) => vm.health && !vm.template && !vm.pending;
/** On NAT a VM's port is reached through its port forward on this Mac. */
const forwardOf = (vm, port) => (vm.portForwards || []).find((f) => f.proto === 'tcp' && f.guest === port)?.host;
const needsForward = (vm) => vm.engine === 'qemu' && (vm.network?.mode || 'nat') !== 'bridged';
/** On an internal network, or none, nothing on this Mac reaches it: port forwards from before don't work there. */
const cutOff = (vm) => vm.engine === 'qemu' && ['internal', 'none'].includes(vm.network?.mode);
const CUT_OFF = "This Mac can't reach a web page in a VM on an internal network or without one";

function clean(vm, h) {
  if (h === null) return null;
  const { kind, port, path = '/', action = 'alert', minutes = 10 } = h || {};
  if (!['agent', 'web'].includes(kind)) throw bad('kind must be agent or web');
  if (!['alert', 'restart'].includes(action)) throw bad('action must be alert or restart');
  if (!Number.isInteger(minutes) || minutes < 3 || minutes > 240) throw bad('minutes must be from 3 to 240');
  if (vm.engine === 'tart' && (kind === 'agent' || action === 'restart')) throw bad('macOS and Rosetta VMs can only be checked by a web page, and only with a message');
  if (action === 'restart' && vm.os === 'windows' && minutes < WINDOWS_MINUTES) throw bad(`Windows can be busy with an update for long, so wait at least ${WINDOWS_MINUTES} minutes before it's restarted`);
  if (kind === 'agent') return { kind, action, minutes };
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Enter the port of the web page, from 1 to 65535');
  if (typeof path !== 'string' || !/^\/[\x21-\x7e]{0,199}$/.test(path)) throw bad('The path starts with / and has no spaces, for example /health');
  if (cutOff(vm)) throw bad(`${CUT_OFF}. Check the system instead, or choose another network in Settings.`);
  if (needsForward(vm) && !forwardOf(vm, port)) throw bad(`Add a port forward (TCP) to port ${port} in Settings first: that's how this Mac reaches the VM`);
  return { kind, port, path, action, minutes };
}

async function look(vm) {
  const h = vm.health;
  const st = await statusOf(vm);
  if (!st.running || st.paused || st.backup) return watch.forget(vm.id);
  const forward = h.kind === 'web' && needsForward(vm) ? forwardOf(vm, h.port) : undefined;
  const r = h.kind === 'web' && cutOff(vm) ? { ok: null, why: CUT_OFF }
    : h.kind === 'web' && needsForward(vm) && !forward ? { ok: null, why: `Its port forward to port ${h.port} is gone` }
    : await runner('POST', `/api/vms/${vm.id}/health?engine=${vm.engine}`, { kind: h.kind, port: h.port, path: h.path, forward });
  if (findVm(vm.id) !== vm || vm.health !== h) return; // changed in the meantime
  const news = watch.check(vm.id, r, h.minutes);
  if (news === 'back') return alertOwner('health', `${vm.name} answers again`, 'All is well again.', { vm, good: true });
  if (news !== 'down') return;
  const what = `It hasn't answered for ${h.minutes} minutes. ${r.why || ''}`.trim();
  let title = `${vm.name} doesn't answer`;
  let message = `${what}. Open its console to see what it's doing.`;
  if (h.action === 'restart') {
    if (!watch.mayRestart(vm.id)) message = `${what}. It was restarted already and didn't come back, so it's left as it is.`;
    else if (!limit.allow(vm.id)) message = `${what}. It was restarted ${MAX_RESTARTS} times within an hour, so it's left as it is.`;
    else {
      try {
        await runner('POST', `/api/vms/${vm.id}/reset-if-free?engine=${vm.engine}`, {});
        vm.lastAction = { action: 'reset', at: new Date().toISOString() };
        watch.restarted(vm.id);
        title = `${vm.name} was restarted`;
        message = `${what}. What was not saved in it is lost.`;
      } catch (e) {
        limit.undo(vm.id);
        if (isBusy(e)) return watch.again(vm.id);
        message = `${what}. It couldn't be restarted: ${e.message}`;
      }
    }
  }
  saveDb();
  console.log(`health: ${title}`);
  audit(null, 'health', vm, { did: title });
  alertOwner('health', title, message, { vm });
}

function run(vm) {
  if (busy.has(vm.id)) return null;
  busy.add(vm.id);
  return look(vm).catch((e) => { if (e.status !== 502) console.error(`health: ${vm.name}: ${e.message}`); }).finally(() => busy.delete(vm.id));
}

/** Called once the web app is up. */
export function startHealth() {
  const tick = () => { for (const vm of db.vms) if (wanted(vm)) run(vm); };
  tick();
  setInterval(tick, TICK_MS).unref();
}

export const healthRoutes = express.Router();
const answer = (vm) => ({ health: vm.health || null, now: wanted(vm) ? watch.stateOf(vm.id) : { state: 'off' } });
const vmOf = (req) => findVm(req.params.id) || (() => { throw bad('not found', 404); })();

healthRoutes.get('/api/vms/:id/health', wrap(async (req, res) => res.json(answer(vmOf(req)))));

healthRoutes.put('/api/vms/:id/health', wrap(async (req, res) => {
  const vm = vmOf(req);
  if (vm.template || vm.pending) throw bad("This VM can't have a health check now", 409);
  const next = clean(vm, req.body.health === undefined ? req.body : req.body.health);
  vm.health = next;
  watch.forget(vm.id);
  saveDb();
  audit(req, next ? 'health-on' : 'health-off', vm);
  if (next) await run(vm); // so the page can say at once whether it works
  res.json(answer(vm));
}));
