// Suspends the running VMs when the Mac has been on a battery or UPS for a while, before it runs
// empty, and starts them again when the power is back. Off until it's turned on, on the Host page.
import express from 'express';
import { db, saveDb, findVm, runner, isBusy, wrap, bad, audit } from './core.js';
import { alertOwner } from './alerts.js';
import { runOne } from './group-actions.js';
import { BatteryWatch } from './battery-watch.js';

const TICK_MS = 30_000;
const DEFAULTS = { on: false, minutes: 5, percent: 30, resume: true };
const settings = () => ({ ...DEFAULTS, ...(db.settings.battery || {}) });
// [{ id, at }] of the VMs that were put away: saved, because the Mac itself may go off meanwhile
const away = () => db.settings.batteryAway || [];
let watch = null;
let left = []; // ids still to be put away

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
  db.settings.batteryAway = [...away().filter((x) => x.id !== vm.id), { id: vm.id, at }];
  saveDb();
  audit(null, how, vm, { battery: true });
  return true;
}

async function putAllAway() {
  for (const id of [...left]) {
    const vm = findVm(id);
    if (!vm || await putAway(vm)) left = left.filter((x) => x !== id);
  }
}

async function bringBack() {
  const list = away();
  const failed = [];
  for (const { id, at } of list) {
    const vm = findVm(id);
    // someone started, stopped or changed it in the meantime: theirs to decide
    if (!vm || vm.lastAction?.at !== at) continue;
    try {
      await runOne('start', vm);
      vm.lastAction = { action: 'start', at: new Date().toISOString() };
      audit(null, 'start', vm, { battery: true });
    } catch (e) { failed.push(`${vm.name}: ${e.message}`); }
  }
  db.settings.batteryAway = [];
  saveDb();
  return failed;
}

async function tick() {
  const cfg = settings();
  if (!cfg.on) { watch = null; left = []; return; }
  const p = await runner('GET', '/api/power');
  if (!p.supported) return;
  watch ||= new BatteryWatch(away().length > 0);
  const news = watch.check(p, cfg);
  if (news === 'out') {
    const on = await Promise.all(db.vms.filter((v) => !v.pending && !v.template).map(async (vm) => {
      const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`).catch(() => null);
      return st?.running && !st.paused ? vm.id : null;
    }));
    left = on.filter(Boolean);
    if (left.length) alertOwner('power', 'The Mac runs on battery', `StackMini is suspending ${left.length === 1 ? 'the VM that is on' : `the ${left.length} VMs that are on`}${p.percent != null ? ` (${p.percent}% left)` : ''}.${cfg.resume ? ' They start again when the power is back.' : ''}`);
  }
  if (p.source === 'mains' && news !== 'back') left = []; // the power is back before all were put away
  if (left.length) await putAllAway();
  if (news === 'back') {
    left = [];
    const n = away().length;
    const failed = cfg.resume ? await bringBack() : [];
    if (!cfg.resume) { db.settings.batteryAway = []; saveDb(); }
    if (n) alertOwner('power', 'The power is back', failed.length ? `Some VMs didn't start: ${failed.join('; ')}` : cfg.resume ? 'The VMs that were put away are on again.' : 'The VMs that were put away are still off.', { good: !failed.length });
  }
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
