// The power schedule and the timer: start VMs, and suspend or shut them down, at the times chosen on their page.
import express from 'express';
import { db, saveDb, findVm, runner, isBusy, wrap, bad, audit, SUSPEND_MS, statusOf } from './core.js';
import { powerDue, timerDue, POWER_WINDOW_MS } from './schedule.js';
import { alertOwner } from './alerts.js';
import { startVm } from './vms.js';
import { withStatus } from './provision.js';

const TICK_MS = 20_000;
const busy = new Set();

/** Why a VM can't be stopped right now, or null. */
export function stopBlocker(vm, st) {
  if (st.backup) return 'a backup was still running';
  return null;
}

async function runDue(vm, { action, at, how = vm.power?.how, timer = null, late = false }) {
  const done = (result) => {
    // a timer leaves the schedule's own place in time alone
    const slot = timer ? vm.lastPower?.slot : at.toISOString();
    vm.lastPower = { ...(slot ? { slot } : {}), at: new Date().toISOString(), action, ...result };
    if (timer && vm.timer === timer) vm.timer = null; // not one that was set in the meantime
    if (!findVm(vm.id)) return;
    saveDb();
    audit(null, `${timer ? 'timer' : 'schedule'}-${action}`, vm, result.ok ? { did: result.did } : { error: result.error });
    if (result.ok) console.log(`schedule: ${vm.name}: ${result.did}`);
    else {
      console.error(`schedule: ${vm.name}: ${action}: ${result.error}`);
      alertOwner('failed', `${vm.name} didn't ${action === 'start' ? 'start' : 'stop'} ${timer ? 'when its timer ended' : 'on schedule'}`, result.error, { vm });
    }
  };
  // something in the way: try again at the next tick, and give up when the time window ends
  const later = (error) => {
    if (Date.now() - at >= POWER_WINDOW_MS - 2 * TICK_MS) done({ ok: false, error });
  };
  if (late) return done({ ok: false, error: 'The Mac was asleep or off when the timer ended, so it was skipped' });
  let st;
  try {
    st = await statusOf(vm);
  } catch (e) {
    return later(e.message);
  }
  if (timer && vm.timer !== timer) return; // cancelled while the runner was asked
  if (action === 'start') {
    if (st.running && !st.paused) return done({ ok: true, did: 'already running' });
    try {
      if (st.paused) { // on, but nothing in it runs
        await runner('POST', `/api/vms/${vm.id}/resume`, {});
        vm.lastAction = { action: 'resume', at: new Date().toISOString() };
        return done({ ok: true, did: 'resumed' });
      }
      await startVm(vm);
      return done({ ok: true, did: 'started' });
    } catch (e) {
      if (isBusy(e)) return later(e.message);
      return done({ ok: false, error: e.status === 423 ? "It's encrypted and locked: unlock it, then start it" : e.message });
    }
  }
  if (!st.running) return done({ ok: true, did: 'already off' });
  const blocker = stopBlocker(vm, st);
  if (blocker) return later(`Left running, because ${blocker}`);
  try {
    if (how === 'suspend') {
      await runner('POST', `/api/vms/${vm.id}/suspend`, {}, SUSPEND_MS);
      vm.lastAction = { action: 'suspend', at: new Date().toISOString() };
      return done({ ok: true, did: 'suspended' });
    }
    if (st.paused) return done({ ok: false, error: "It's paused, so it can't shut down" });
    // never forced: a VM that doesn't react keeps running
    const r = await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: false });
    vm.lastAction = { action: 'stop', at: new Date().toISOString() };
    return done({ ok: true, did: 'asked to shut down', ...(r?.note ? { note: r.note } : {}) });
  } catch (e) {
    if (isBusy(e)) return later(e.message);
    return done({ ok: false, error: e.message });
  }
}

function tick() {
  for (const vm of db.vms) {
    const due = busy.has(vm.id) ? null : timerDue(vm) || powerDue(vm);
    if (!due) continue;
    busy.add(vm.id);
    runDue(vm, due).catch((e) => console.error(`schedule: ${vm.name}: ${e.message}`)).finally(() => busy.delete(vm.id));
  }
}

/** Called once the web app is up. */
export function startPowerSchedule() {
  tick();
  setInterval(tick, TICK_MS).unref();
}

export const powerRoutes = express.Router();
powerRoutes.put('/api/vms/:id/timer', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const { action, minutes } = req.body || {};
  if (action === null) vm.timer = null;
  else {
    if (vm.template || vm.pending) throw bad("This VM can't have a timer now", 409);
    if (!['start', 'suspend', 'shutdown'].includes(action)) throw bad('action must be start, suspend or shutdown, or null for no timer');
    if (action === 'suspend' && vm.engine === 'tart') throw bad("macOS and Rosetta VMs (Tart) can't be suspended: pick Shut down");
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60) throw bad('minutes must be from 1 to 1440');
    vm.timer = { action, at: new Date(Date.now() + minutes * 60e3).toISOString() };
  }
  saveDb();
  res.json(await withStatus(vm));
}));
