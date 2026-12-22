// Starts a VM again when its QEMU died, for VMs that have "Start again by itself if it crashes" on.
import { saveDb, isBusy } from './core.js';
import { startVm } from './vms.js';

const HOUR_MS = 3600_000;
export const MAX_RESTARTS = 3; // in an hour: a VM that keeps crashing needs a person, not another start

// never while it moves to another Mac: there QEMU ends on purpose, and a start here would run it twice
export const wantsRestart = (vm) => vm.restartOnCrash === true && vm.engine === 'qemu' && !vm.template && !vm.pending && vm.migration?.state !== 'running';

/** Counts the restarts of each VM. In memory: a restart of StackMini may start the count again. */
export class RestartLimit {
  constructor() { this.times = new Map(); }

  /** May this VM be started again now? Counts it when it may. */
  allow(id, now = Date.now()) {
    const recent = (this.times.get(id) || []).filter((t) => now - t < HOUR_MS);
    const ok = recent.length < MAX_RESTARTS;
    if (ok) recent.push(now);
    this.times.set(id, recent);
    return ok;
  }

  /** The start didn't happen after all. */
  undo(id) { this.times.get(id)?.pop(); }
}
const limit = new RestartLimit();

/** Starts it, and returns what to tell the owner: { title, message }, or null when the runner is busy with it (look again later). */
export async function restartAfterCrash(vm) {
  let out;
  if (!limit.allow(vm.id)) {
    out = { title: `${vm.name} keeps crashing`, message: `It crashed again after ${MAX_RESTARTS} new starts within an hour, so StackMini leaves it off now. Its Logs may say why.` };
  } else {
    try {
      await startVm(vm);
      out = { title: `${vm.name} crashed and was started again`, message: 'The VM stopped by itself without shutting down. What was not saved in it is lost. Its Logs may say why.' };
    } catch (e) {
      if (isBusy(e)) { limit.undo(vm.id); return null; }
      out = { title: `${vm.name} crashed and didn't start again`, message: e.status === 423 ? "It's encrypted and locked: unlock it, then start it." : e.message };
    }
  }
  saveDb();
  console.log(`crash: ${out.title}`);
  return out;
}
