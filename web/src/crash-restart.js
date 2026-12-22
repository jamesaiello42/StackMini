// Starts a VM again when its QEMU died, for VMs that have "Start again by itself if it crashes" on.
import { saveDb, isBusy, audit } from './core.js';
import { startVm } from './vms.js';
import { RestartLimit, MAX_RESTARTS } from './alert-watch.js';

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
  audit(null, 'crash', vm, { did: out.title });
  return out;
}
