// The power schedule: starts VMs, and suspends or shuts them down, at the times chosen on their page.
import { db, saveDb, findVm, runner, isBusy } from './core.js';
import { powerDue, POWER_WINDOW_MS } from './schedule.js';
import { alertOwner } from './alerts.js';
import { startVm } from './vms.js';

const TICK_MS = 20_000;
const busy = new Set();

/** Why a VM can't be stopped right now, or null. */
function stopBlocker(vm, st) {
  if (vm.migration?.state === 'running') return 'it was being moved to another Mac';
  if (st.backup) return 'a backup was still running';
  return null;
}

async function runDue(vm, { action, at }) {
  const done = (result) => {
    vm.lastPower = { slot: at.toISOString(), at: new Date().toISOString(), action, ...result };
    if (!findVm(vm.id)) return;
    saveDb();
    if (result.ok) console.log(`schedule: ${vm.name}: ${result.did}`);
    else {
      console.error(`schedule: ${vm.name}: ${action}: ${result.error}`);
      alertOwner('failed', `${vm.name} didn't ${action === 'start' ? 'start' : 'stop'} on schedule`, result.error, { vm });
    }
  };
  // something in the way: try again at the next tick, and give up when the time window ends
  const later = (error) => {
    if (Date.now() - at >= POWER_WINDOW_MS - 2 * TICK_MS) done({ ok: false, error });
  };
  let st;
  try {
    st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  } catch (e) {
    return later(e.message);
  }
  if (action === 'start') {
    if (st.running) return done({ ok: true, did: 'already running' });
    try {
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
    if (vm.power.how === 'suspend') {
      await runner('POST', `/api/vms/${vm.id}/suspend`, {}, 6 * 60e3);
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
    const due = busy.has(vm.id) ? null : powerDue(vm);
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
