// Automatic snapshots: taken at the time chosen on a VM's page, keeping only the last few.
// Only snapshots that were made here are ever deleted here.
import { LONG, db, saveDb, findVm, runner, isBusy, audit } from './core.js';
import { snapDue, SNAP_WINDOW_MS } from './schedule.js';
import { alertOwner } from './alerts.js';

const TICK_MS = 30_000;
const NAME_RE = /^auto-\d{4}(-\d\d){4}$/;
let busy = false;

const two = (n) => String(n).padStart(2, '0');
const nameFor = (d) => `auto-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}-${two(d.getMinutes())}`;
const snapsOf = (vm) => `/api/vms/${vm.id}/snapshots`;

const namesOf = async (vm) => (await runner('GET', `${snapsOf(vm)}?engine=${vm.engine}`)).map((s) => s.name);

/** Deletes the oldest automatic snapshots over the number to keep. */
async function prune(vm) {
  const there = await namesOf(vm);
  const ours = (vm.autoSnaps || []).filter((n) => NAME_RE.test(n) && there.includes(n)).sort();
  while (ours.length > vm.autoSnap.keep) {
    await runner('DELETE', `${snapsOf(vm)}/${encodeURIComponent(ours[0])}?engine=${vm.engine}`, undefined, LONG);
    if (vm.snapNotes) delete vm.snapNotes[ours[0]];
    audit(null, 'snapshot-delete', vm, { snapshot: ours.shift() });
  }
  vm.autoSnaps = ours;
}

async function runDue(vm, slot) {
  const done = (result) => {
    vm.lastAutoSnap = { slot: slot.toISOString(), at: new Date().toISOString(), ...result };
    if (findVm(vm.id)) saveDb();
  };
  const name = nameFor(slot);
  try {
    const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
    if (st.running && vm.engine === 'tart') throw new Error('It was on. This kind of VM can only take a snapshot while it is off');
    // the runner takes no snapshot of a saved memory; that's no failure, night after night
    if (st.suspended) return done({ ok: true, suspended: true });
    const last = vm.lastAutoSnap;
    // off since the last one: the same thing again would only push an older, different one out
    const same = !st.running && last?.ok && last.off && !(Date.parse(vm.lastAction?.at) > Date.parse(last.at));
    if (same && (await namesOf(vm)).includes(last.name)) return done({ ok: true, off: true, name: last.name, unchanged: true });
    // StackMini restarted while it was being taken: then it's there, and only has to be counted
    if (!(await namesOf(vm)).includes(name)) await runner('POST', `${snapsOf(vm)}?engine=${vm.engine}`, { name }, LONG);
    vm.autoSnaps = [...(vm.autoSnaps || []), name];
    done({ ok: true, name, off: !st.running });
    audit(null, 'snapshot', vm, { snapshot: name });
  } catch (e) {
    // busy, or the runner is away: tried again until the time window ends
    if ((isBusy(e) || e.status === 502) && Date.now() - slot < SNAP_WINDOW_MS - 2 * TICK_MS) return;
    done({ ok: false, error: e.message });
    audit(null, 'snapshot', vm, { snapshot: name, error: e.message });
    alertOwner('failed', `Automatic snapshot of ${vm.name} failed`, e.message, { vm });
    return;
  }
  // turned off or changed while the snapshot was taken: then nothing is deleted
  if (vm.autoSnap && findVm(vm.id)) {
    await prune(vm).catch((e) => console.error(`automatic snapshots: ${vm.name}: ${e.message}`));
    saveDb();
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    // one after another: each writes gigabytes when its VM is on
    for (const vm of [...db.vms]) {
      const slot = findVm(vm.id) && snapDue(vm);
      if (slot) await runDue(vm, slot);
    }
  } finally { busy = false; }
}

/** Called once the web app is up. */
export function startAutoSnapshots() {
  const run = () => tick().catch((e) => console.error(`automatic snapshots: ${e.message}`));
  run();
  setInterval(run, TICK_MS).unref();
}
