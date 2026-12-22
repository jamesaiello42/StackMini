// Decides when something is worth an alert (alerts.js sends them). It is given what the runner says
// every half minute and remembers only what it needs to tell each thing once.
const GB = 1024 ** 3;
export const DISK_LOW = 20 * GB;
const DISK_FINE = 25 * GB; // enough space again: only then can the next warning come
const RUNNER_MISSES = 4; // in a row, about 2 minutes: an update restarts the runner in less
const STOPS = ['kill', 'stop', 'suspend'];
const STOP_WINDOW_MS = 30 * 60_000; // how long shutting down can take after it was asked for

/** Was the VM turned off from StackMini a short while ago? */
export function askedToStop(vm, now) {
  return STOPS.includes(vm.lastAction?.action) && now - Date.parse(vm.lastAction.at) < STOP_WINDOW_MS;
}

export class AlertWatch {
  constructor() {
    this.running = new Set(); // ids of the VMs that were on the last time
    this.suspects = new Set(); // ids of those that looked crashed the last time
    this.frozen = new Set(); // ids of those that are frozen because their disk can't be written
    this.misses = 0;
    this.runnerDown = false;
    this.diskLow = false;
    this.tight = new Set(); // "id mount" of the drives inside VMs that are nearly full
  }

  /** The drives inside a VM, as its guest agent reports them: told once, and again only after there was room. */
  checkSpace(vm, status) {
    const out = [];
    for (const d of status.running && status.space || []) {
      const key = `${vm.id} ${d.mount}`;
      if (d.low && !this.tight.has(key)) {
        this.tight.add(key);
        out.push({ event: 'space', vm, title: `${vm.name} is nearly full`, message: `Only ${(d.freeBytes / GB).toFixed(1)} of ${(d.totalBytes / GB).toFixed(0)} GB is left on ${d.mount} in the VM. Delete something there, or make its disk bigger in StackMini.` });
      } else if (d.freeBytes > d.totalBytes * 0.12 || d.freeBytes > 12 * GB) this.tight.delete(key);
    }
    return out;
  }

  /**
   * runnerOk: did it answer; vms: [{ vm, status }], status null when unknown; free: bytes free on each drive.
   * Returns the new alerts: [{ event, title, message, good, vm }].
   */
  check({ runnerOk, vms, free }, now = Date.now()) {
    const out = [];
    if (!runnerOk) {
      this.misses++;
      if (this.misses >= RUNNER_MISSES && !this.runnerDown) {
        this.runnerDown = true;
        out.push({ event: 'runner', title: 'StackMini: the runner is offline', message: "The runner on the Mac hasn't answered for about 2 minutes. VMs that were on may still be running, but StackMini can't control them or back them up." });
      }
      return out;
    }
    this.misses = 0;
    if (this.runnerDown) {
      this.runnerDown = false;
      out.push({ event: 'runner', title: 'StackMini: the runner is back', message: 'The runner on the Mac answers again.', good: true });
    }
    for (const { vm, status } of vms) {
      if (!status) continue;
      if (!status.diskError) this.frozen.delete(vm.id);
      else if (!this.frozen.has(vm.id)) {
        this.frozen.add(vm.id);
        out.push({ event: 'disk', vm, title: `${vm.name} is frozen`, message: status.diskError === 'full' ? 'The drive with its disk is full. Free some space, then click Resume: it carries on where it was.' : "Its disk couldn't be written. Check that its drive is connected, then click Resume: it carries on where it was." });
      }
      const suspect = this.suspects.delete(vm.id);
      out.push(...this.checkSpace(vm, status));
      if (status.running) { this.running.add(vm.id); continue; }
      const wasOn = this.running.delete(vm.id);
      // turned off from inside, QEMU ends properly; only one that died leaves its mark (status.crashed)
      if (!status.crashed || status.suspended || askedToStop(vm, now)) continue;
      // looked at twice: a Force off from StackMini that is still under way looks the same
      if (wasOn) this.suspects.add(vm.id);
      else if (suspect) {
        out.push({ event: 'crash', vm, title: `${vm.name} crashed`, message: 'The VM stopped by itself without shutting down. Start it again in StackMini; its Logs may say why.' });
      }
    }
    const known = free.filter((n) => Number.isFinite(n));
    if (known.length) {
      const least = Math.min(...known);
      if (least < DISK_LOW && !this.diskLow) {
        this.diskLow = true;
        out.push({ event: 'disk', title: 'StackMini: the disk is nearly full', message: `Only ${(least / GB).toFixed(1)} GB is left on a drive that holds your machines or images. VMs can stop or lose data when it's full.` });
      } else if (least > DISK_FINE) this.diskLow = false;
    }
    return out;
  }
}

// ---------- starting a crashed VM again (crash-restart.js) ----------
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
