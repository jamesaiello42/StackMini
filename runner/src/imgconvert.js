// qemu-img convert, with its progress. It copies whole disks, and when the drive that holds the
// VMs fills up, QEMU freezes every running VM on it. So a copy on such a drive is stopped before that.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which, DEFAULT_VMS_DIR, vmsDir } from './util.js';
import { freeBytes } from './storage.js';

const KEEP_FREE = 2 * 1024 ** 3;
const device = (p) => { try { return fs.statSync(p).dev; } catch { return null; } };

/** Is a VM's folder, or the place for new ones, on the drive `dir` is on? */
function holdsVms(dir) {
  const dev = device(dir);
  let vms = [];
  try { vms = fs.readdirSync(DEFAULT_VMS_DIR).map((n) => path.join(DEFAULT_VMS_DIR, n)); } catch {}
  return [vmsDir(), ...vms].some((p) => device(p) === dev);
}

/** A check that throws when what's written to `dir` is about to fill the VMs' drive. On other drives it never does. */
export function roomCheck(dir, { keepFree = KEEP_FREE } = {}) {
  if (!holdsVms(dir)) return () => {};
  return () => {
    const free = freeBytes(dir);
    if (free != null && free < keepFree) {
      throw Object.assign(new Error('Stopped before this filled the drive your VMs are on, which would freeze them. Free some space on it, or use a folder on another drive.'), { status: 409 });
    }
  };
}

/**
 * Runs `qemu-img convert` with these arguments, the last being the new file. The caller deletes
 * that file after a failure. onPct gets 0-100. everyMs: how often the free space is looked at.
 */
export function convert(args, { onPct = null, room = roomCheck(path.dirname(args.at(-1))), everyMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(which('qemu-img'), ['convert', ...(onPct ? ['-p'] : []), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let stopped = null;
    const watch = setInterval(() => {
      try { room(); } catch (e) { stopped = e; clearInterval(watch); child.kill(); }
    }, everyMs);
    child.stdout.on('data', (d) => {
      const m = String(d).match(/\(([\d.]+)\/100%\)/g);
      if (m && onPct) onPct(parseFloat(m.at(-1).slice(1)));
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearInterval(watch); reject(e); });
    child.on('close', (code, signal) => {
      clearInterval(watch);
      if (stopped) reject(stopped);
      else if (code === 0) resolve();
      else reject(new Error(`qemu-img failed: ${err.trim() || signal || code}`));
    });
  });
}
