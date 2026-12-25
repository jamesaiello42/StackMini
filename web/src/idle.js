// Suspends a machine that did nothing for the hours chosen on its page. Off until it's chosen.
import { db, saveDb, findVm, runner, isBusy, audit, SUSPEND_MS } from './core.js';
import { historyOf } from './history.js';
import { consoleOpen } from './console.js';
import { alertOwner } from './alerts.js';
import { stopBlocker } from './power.js';
import { isIdle } from './idle-watch.js';

const TICK_MS = 60_000;

async function check(vm) {
  if (!isIdle(vm, historyOf(vm.id)) || consoleOpen(vm.id)) return;
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  if (!st.running || st.paused || stopBlocker(vm, st)) return;
  // someone may have opened it or turned this off while the runner was asked
  if (!findVm(vm.id) || !isIdle(vm, historyOf(vm.id)) || consoleOpen(vm.id)) return;
  const at = () => new Date().toISOString();
  try {
    await runner('POST', `/api/vms/${vm.id}/suspend`, {}, SUSPEND_MS);
    vm.lastAction = { action: 'suspend', at: at() };
    vm.lastIdle = { ok: true, at: at() };
    audit(null, 'idle-suspend', vm);
  } catch (e) {
    if (isBusy(e) || e.status === 502) return; // the next time
    vm.lastIdle = { ok: false, at: at(), error: e.message };
    audit(null, 'idle-suspend', vm, { error: e.message });
    alertOwner('failed', `${vm.name} couldn't be suspended`, `It has been idle, but: ${e.message}`, { vm });
  }
  saveDb();
}

/** Called once the web app is up. */
export function startIdle() {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const vm of db.vms.filter((v) => v.idle && v.engine === 'qemu' && !v.template && !v.pending)) {
        await check(vm).catch((e) => { if (e.status !== 502) console.error(`idle: ${vm.name}: ${e.message}`); });
      }
    } finally { busy = false; }
  };
  run();
  setInterval(run, TICK_MS).unref();
}
