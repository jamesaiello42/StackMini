// CPU limit for QEMU VMs, like VirtualBox's "execution cap": a VM capped at 50% may run for
// 50 ms of every 100 ms and is stopped (SIGSTOP) for the rest. macOS has no per-process CPU
// quota, so this duty cycle is what works everywhere without root. Low priority (nice 10)
// makes the Mac's own apps win when both want the CPU.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pidAlive, vmDir } from './util.js';

const PERIOD_MS = 100;
const limits = new Map(); // id -> { pid, cap, timer, stopped }
const capFile = (id) => path.join(vmDir(id), 'cpu-cap.json');

function cycle(id) {
  const l = limits.get(id);
  if (!l) return;
  if (!pidAlive(l.pid)) { limits.delete(id); return; }
  try {
    if (l.stopped) {
      process.kill(l.pid, 'SIGCONT');
      l.stopped = false;
      l.timer = setTimeout(() => cycle(id), (PERIOD_MS * l.cap) / 100);
    } else {
      process.kill(l.pid, 'SIGSTOP');
      l.stopped = true;
      l.timer = setTimeout(() => cycle(id), (PERIOD_MS * (100 - l.cap)) / 100);
    }
  } catch (e) {
    // EPERM: QEMU runs as root (USB capture); EIO etc.: give up quietly, the VM runs uncapped
    release(id);
    l.error = e.code;
  }
}

/** Cap a running VM's CPU use at `cap` percent (100 or nothing = no cap). */
export function setCap(id, pid, cap) {
  const c = Math.max(10, Math.min(100, parseInt(cap, 10) || 100));
  release(id);
  try {
    if (c >= 100) fs.rmSync(capFile(id), { force: true });
    else fs.writeFileSync(capFile(id), JSON.stringify({ cap: c }));
  } catch {}
  if (c >= 100 || !pidAlive(pid)) return { ok: true, cap: 100, active: false };
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'EPERM') return { ok: true, cap: c, active: false, warning: "The CPU limit can't be applied while QEMU runs as root (USB capture)." };
  }
  limits.set(id, { pid, cap: c, timer: null, stopped: false });
  cycle(id);
  return { ok: true, cap: c, active: true };
}

/** Stop limiting (and make sure the VM isn't left stopped). */
export function release(id) {
  const l = limits.get(id);
  if (!l) return;
  clearTimeout(l.timer);
  limits.delete(id);
  if (l.stopped) try { process.kill(l.pid, 'SIGCONT'); } catch {}
}

export function capOf(id) {
  return limits.get(id)?.cap || 100;
}

/** Lower the VM's priority (nice 10). Only lowering works without root. */
export function setLowPriority(pid) {
  try { os.setPriority(pid, 10); return true; } catch { return false; }
}

/** After the runner restarts: put caps back on VMs that are still running. */
export function restore(running) {
  for (const { id, pid } of running) {
    try {
      const { cap } = JSON.parse(fs.readFileSync(capFile(id), 'utf8'));
      if (cap < 100) setCap(id, pid, cap);
    } catch {}
  }
}

// never leave a VM stopped when the runner exits
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const id of [...limits.keys()]) release(id);
    process.exit(0);
  });
}
process.on('exit', () => { for (const id of [...limits.keys()]) release(id); });
