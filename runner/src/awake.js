// Keeps the Mac awake while a VM runs, with macOS's own `caffeinate`. The screen may still turn
// off. On battery macOS ignores it (that is what -s means), so a MacBook isn't drained.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, dataPath, pidAlive, readPid, which } from './util.js';

const FILE = path.join(DATA_DIR, 'awake.json');
const TICK_MS = 15_000;

/** Is any VM on: QEMU or Tart, and the short-lived ones of the sandbox and file checks. */
export function anyVmRunning() {
  let ids = [];
  try { ids = fs.readdirSync(dataPath('vms')); } catch { /* no VMs yet */ }
  return ids.some((id) => ['qemu.pid', 'tart.pid'].some((f) => pidAlive(readPid(path.join(dataPath('vms'), id, f)))));
}

export class Awake {
  constructor({ bin = process.platform === 'darwin' ? which('caffeinate') : null, file = FILE, running = anyVmRunning } = {}) {
    Object.assign(this, { bin, file, running, child: null });
    this.on = true;
    try { this.on = JSON.parse(fs.readFileSync(file, 'utf8')).on !== false; } catch { /* not changed yet: on */ }
  }

  info() {
    return { supported: !!this.bin, on: this.on, active: !!this.child };
  }

  set(on) {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ on }));
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.on = on;
    this.check();
    return this.info();
  }

  /** Start or stop caffeinate, whichever is needed now. */
  check() {
    const want = !!this.bin && this.on && this.running();
    if (want && !this.child) {
      // -w: caffeinate ends by itself when the runner does, however that happens
      const child = spawn(this.bin, ['-s', '-w', String(process.pid)], { stdio: 'ignore' });
      const gone = () => { if (this.child === child) this.child = null; };
      child.on('error', (e) => { console.error('keep awake:', e.message); gone(); });
      child.on('exit', gone);
      child.unref();
      this.child = child;
    } else if (!want && this.child) {
      this.child.kill();
      this.child = null;
    }
  }

  start() {
    const tick = () => { try { this.check(); } catch (e) { console.error('keep awake:', e.message); } };
    tick();
    setInterval(tick, TICK_MS).unref();
  }
}
