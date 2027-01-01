// One job at a time per VM. Starting, moving, compacting or encrypting a VM takes a while, and two
// of those at once can lose its disk: a VM started while its disk is being rewritten keeps
// writing to the old copy, and two starts at once can put two QEMUs on one disk. So a second
// job is refused with 409 until the first one has finished.
//
// `shared` jobs only read the VM's files (a backup, an export, being cloned): several can run
// together, but not next to one that changes the VM.
import { err } from './util.js';

const held = new Map(); // VM id -> [{ what, shared, done }]

const busy = (what) => err(409, `This VM is busy: it's ${what}. Try again when that has finished.`);

/** What a VM is busy with ("being moved"), or null. */
export const busyWith = (id) => held.get(id)?.[0].what || null;

/**
 * Runs fn while VM `id` is held for it. `what` completes "it's …" in the message other jobs get.
 * With { join: true }, a second job of the same kind waits for the first instead of being
 * refused (two starts at once: the second one then finds the VM running).
 */
export async function withVm(id, what, fn, { shared = false, join = false } = {}) {
  for (;;) {
    const others = held.get(id) || [];
    const inTheWay = others.find((o) => !(shared && o.shared));
    if (!inTheWay) break;
    if (!join || inTheWay.what !== what) throw busy(inTheWay.what);
    await inTheWay.done;
  }
  let finish;
  const job = { what, shared, done: new Promise((r) => { finish = r; }) };
  held.set(id, [...(held.get(id) || []), job]);
  try {
    return await fn();
  } finally {
    const left = held.get(id).filter((o) => o !== job);
    if (left.length) held.set(id, left);
    else held.delete(id);
    finish();
  }
}
