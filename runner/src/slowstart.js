// Windows 95 can't start on a fast processor: while it starts, a driver times a loop, gets zero and
// divides by it ("While initializing device IOS: Windows protection error"). So its VM starts slow, and
// gets its full speed once Windows' own screen is there. QEMU can switch while the VM runs: slow means
// that it translates one instruction at a time. The VM's clock stays right.
//
// A restart needs the slow start again, and QEMU doesn't tell anyone in time. So from the switch to full
// speed on, a restart ends QEMU, and StackMini starts the VM again (freshrestart.js).
import fs from 'node:fs';
import path from 'node:path';
import { QmpSession } from './qmp.js';
import { sleep } from './util.js';
import { paths, status } from './qemu-paths.js';
import { endAtRestart } from './freshrestart.js';

const LOOK_MS = 2000;
const LIMIT_MS = 30 * 60e3; // it was started in MS-DOS mode, or hangs: full speed can't hurt it then

/** There while the VM is slow, so that a runner that restarted goes on with it. */
const flagOf = (id) => path.join(paths(id).dir, 'slow-start');
const watching = new Set();

async function setSlow(s, on) {
  const said = await s.cmd('human-monitor-command', { 'command-line': `one-insn-per-tb ${on ? 'on' : 'off'}` });
  if (said.trim()) throw new Error(said.trim());
}

/** Windows' own screen has at least 480 lines; its logo, MS-DOS and the BIOS have fewer. head: the start of a PPM picture. */
export function isDesktop(head) {
  const m = /^P6\s+(\d+)\s+(\d+)\s/.exec(head.toString('latin1'));
  return !!m && Number(m[1]) >= 640 && Number(m[2]) >= 480;
}

async function onDesktop(s, id) {
  const file = path.join(paths(id).dir, 'slow-start.ppm');
  try {
    await s.cmd('screendump', { filename: file });
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(32);
      return isDesktop(head.subarray(0, fs.readSync(fd, head, 0, 32, 0)));
    } finally { fs.closeSync(fd); }
  } finally { fs.rmSync(file, { force: true }); }
}

/**
 * One look: true when there is nothing left to do. seen: what the looks before this one saw. The screen is
 * 640x480 and empty for a moment when the VM is turned on or restarts, so Windows' own screen counts only
 * after a smaller one, and when two looks in a row see it.
 */
async function look(id, seen) {
  const flag = flagOf(id);
  if (!fs.existsSync(flag)) return true;
  if (!status(id).running) { fs.rmSync(flag, { force: true }); return true; }
  const late = Date.now() - fs.statSync(flag).mtimeMs > LIMIT_MS;
  const s = await QmpSession.open(paths(id).qmp);
  try {
    if (!late) {
      const desktop = await onDesktop(s, id);
      seen.desktop = desktop ? seen.desktop + 1 : 0;
      if (!desktop) seen.start = true;
      if (!seen.start || seen.desktop < 2) return false;
    }
    await endAtRestart(s, id, true);
    await setSlow(s, false);
    fs.rmSync(flag, { force: true });
    return true;
  } finally { s.close(); }
}

/** Gives a VM that started slow its full speed when it's time. When the runner starts, the VM may be past its small screens. */
export async function watch(id, seen = { start: true, desktop: 0 }) {
  if (watching.has(id) || !fs.existsSync(flagOf(id))) return;
  watching.add(id);
  try {
    for (;;) {
      // a VM that is paused or busy with something else can't answer: the next look tries again
      if (await look(id, seen).catch(() => false)) return;
      await sleep(LOOK_MS);
    }
  } finally { watching.delete(id); }
}

/** Right after QEMU started a Windows 95 VM. goesOn: with a saved memory, so it may be at Windows' own screen already. */
export async function startSlow(id, { goesOn = false } = {}) {
  try {
    const s = await QmpSession.open(paths(id).qmp);
    try { await setSlow(s, true); } finally { s.close(); }
    fs.writeFileSync(flagOf(id), '');
    watch(id, { start: goesOn, desktop: 0 });
  } catch (e) {
    // an older QEMU can't: the VM starts at full speed, as it did before
    console.error(`VM ${id}: Windows 95 may stop with a protection error, because its processor couldn't be slowed down: ${e.message}`);
  }
}
