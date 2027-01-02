// Suspends the running VMs when the Mac has been on a battery or UPS for a while, before it runs
// empty, and starts them again when the power is back. Off until it's turned on, on the Host page.
import express from 'express';
import { db, saveDb, findVm, runner, isBusy, wrap, bad, audit, statusOf } from './core.js';
import { alertOwner } from './alerts.js';
import { runOne } from './group-actions.js';
import { inOrder } from './start-order.js';
import { BatteryWatch, nextStep, mayTryAgain } from './battery-watch.js';

const TICK_MS = parseInt(process.env.BATTERY_TICK_MS, 10) || 30_000;
const DEFAULTS = { on: false, minutes: 5, percent: 30, resume: true };
const settings = () => ({ ...DEFAULTS, ...(db.settings.battery || {}) });
// [{ id, at, how }] of the VMs that were put away: saved, because the Mac itself may go off meanwhile
const away = () => db.settings.batteryAway || [];
let watch = null;
// ids still to be put away: saved too, because the web app may restart in the middle
let left = [];
function setLeft(ids) {
  left = ids;
  if (JSON.stringify(ids) === JSON.stringify(db.settings.batteryLeft || [])) return;
  db.settings.batteryLeft = ids;
  saveDb();
}
let bringing = null; // the power is back: { since, started, failed }

/** Suspends it, or shuts it down when it can't be suspended. False: something is in the way, try again. */
async function putAway(vm) {
  let how = 'suspend';
  try {
    if (vm.engine === 'tart') throw bad("can't be suspended");
    if (await runOne('suspend', vm)) return true; // a note: it was off already
  } catch (e) {
    if (isBusy(e) || e.status === 502) return false;
    how = 'stop';
    if (await runOne('stop', vm).catch((e2) => { console.error(`battery: ${vm.name}: ${e2.message}`); return 'failed'; }) === 'failed') return false;
  }
  const at = new Date().toISOString();
  vm.lastAction = { action: how, at };
  db.settings.batteryAway = [...away().filter((x) => x.id !== vm.id), { id: vm.id, at, how }];
  saveDb();
  audit(null, how, vm, { battery: true });
  return true;
}

async function putAllAway() {
  for (const id of [...left]) {
    const vm = findVm(id);
    if (!vm || await putAway(vm)) setLeft(left.filter((x) => x !== id));
  }
}

/** Starts what was put away. A VM that is still shutting down, or that the runner is busy with, stays on the list for the next tick. */
async function bringBack() {
  const waited = Date.now() - bringing.since;
  for (const x of inOrder(away().map((y) => ({ x: y, order: findVm(y.id)?.order }))).map((y) => y.x)) {
    const vm = findVm(x.id);
    let step = 'drop';
    try {
      if (vm) {
        const st = await statusOf(vm);
        step = nextStep({ how: x.how, running: st.running, touched: vm.lastAction?.at !== x.at, waited });
      }
      if (step === 'start') {
        await runOne('start', vm);
        vm.lastAction = { action: 'start', at: new Date().toISOString() };
        audit(null, 'start', vm, { battery: true });
        bringing.started++;
      }
    } catch (e) {
      if ((isBusy(e) || e.status === 502) && mayTryAgain(waited)) step = 'wait';
      else bringing.failed.push(`${vm.name}: ${e.message}`);
    }
    if (step !== 'wait') db.settings.batteryAway = away().filter((y) => y !== x);
    saveDb();
  }
  if (away().length) return;
  const { started, failed } = bringing;
  bringing = null;
  if (started || failed.length) alertOwner('power', 'The power is back', failed.length ? `Some VMs didn't start: ${failed.join('; ')}` : 'The VMs that were put away are on again.', { good: !failed.length });
}

async function tick() {
  const cfg = settings();
  if (!cfg.on) { watch = null; setLeft([]); bringing = null; return; }
  const p = await runner('GET', '/api/power');
  if (!p.supported) return;
  if (!watch) {
    left = db.settings.batteryLeft || [];
    watch = new BatteryWatch(away().length > 0 || left.length > 0);
  }
  const news = watch.check(p, cfg);
  if (news === 'out') {
    const on = await Promise.all(db.vms.filter((v) => !v.pending && !v.template).map(async (vm) => {
      const st = await statusOf(vm).catch(() => null);
      return st?.running && !st.paused ? vm.id : null;
    }));
    setLeft(inOrder(on.filter(Boolean).map(findVm), 'suspend').map((vm) => vm.id));
    if (left.length) alertOwner('power', 'The Mac runs on battery', `StackMini is suspending ${left.length === 1 ? 'the VM that is on' : `the ${left.length} VMs that are on`}${p.percent != null ? ` (${p.percent}% left)` : ''}.${cfg.resume ? ' They start again when the power is back.' : ''}`);
  }
  if (news === 'back') setLeft([]);
  // the power may be back for a moment only: then the rest is still to be put away
  if (left.length && p.source !== 'mains') await putAllAway();
  if (news === 'back' && away().length) {
    if (cfg.resume) bringing = { since: Date.now(), started: 0, failed: [] };
    else {
      db.settings.batteryAway = [];
      saveDb();
      alertOwner('power', 'The power is back', 'The VMs that were put away are still off.', { good: true });
    }
  }
  if (bringing && p.source === 'mains') await bringBack();
}

/** Called once the web app is up. */
export function startBattery() {
  let busy = false;
  const run = () => {
    if (busy) return;
    busy = true;
    tick().catch((e) => { if (e.status !== 502) console.error(`battery: ${e.message}`); }).finally(() => { busy = false; });
  };
  run();
  setInterval(run, TICK_MS).unref();
}

export const batteryRoutes = express.Router();
const answer = async () => ({ ...settings(), power: await runner('GET', '/api/power').catch(() => ({ supported: false })) });

batteryRoutes.get('/api/host/battery', wrap(async (req, res) => res.json(await answer())));

batteryRoutes.put('/api/host/battery', wrap(async (req, res) => {
  const { on, minutes, percent, resume } = req.body;
  if (typeof on !== 'boolean' || typeof resume !== 'boolean') throw bad('on and resume must be true or false');
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 240) throw bad('minutes must be from 0 to 240');
  if (!Number.isInteger(percent) || percent < 10 || percent > 95) throw bad('percent must be from 10 to 95');
  db.settings.battery = { on, minutes, percent, resume };
  if (!on) db.settings.batteryAway = [];
  saveDb();
  audit(req, on ? 'battery-on' : 'battery-off', null);
  res.json(await answer());
}));
