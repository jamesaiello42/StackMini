// Starts a VM again that ended because it wanted to restart. That happens on Apple's hypervisor after
// a live snapshot: QEMU can't restart such a VM itself (runner/src/freshrestart.js says why).
import { db, saveDb, findVm, runner, isBusy, audit } from './core.js';
import { startVm } from './vms.js';
import { alertOwner } from './alerts.js';

const TICK_MS = 5000;
const failed = new Set(); // ids that couldn't be started: the owner knows, so it isn't tried again and again
let looking = false;

async function startAgain(vm) {
  try {
    await startVm(vm);
    audit(null, 'restarted', vm);
  } catch (e) {
    if (isBusy(e) || e.status === 502) return; // the next look tries again
    failed.add(vm.id);
    const did = `${vm.name} didn't start again after its restart`;
    audit(null, 'restarted', vm, { did });
    alertOwner('crash', did, e.message, { vm });
    console.error(`restart: ${did}: ${e.message}`);
  }
  saveDb();
}

async function look() {
  const vms = db.vms.filter((v) => v.engine === 'qemu' && !v.template && !v.pending);
  if (looking || !vms.length) return;
  looking = true;
  try {
    const { ids } = await runner('GET', `/api/restarts?ids=${vms.map((v) => v.id).join(',')}`);
    for (const id of failed) if (!ids.includes(id)) failed.delete(id);
    await Promise.all(ids.filter((id) => !failed.has(id)).map(findVm).filter(Boolean).map(startAgain));
  } catch { /* the runner is off or busy, or older than this */ } finally { looking = false; }
}

/** Called once the web app is up. */
export function startReboots() {
  look();
  setInterval(look, TICK_MS).unref();
}
