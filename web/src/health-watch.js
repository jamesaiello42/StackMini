// Decides when a VM that stopped answering is worth a message or a restart (health.js acts on it).
const GAP_MS = 5 * 60_000; // no checks for this long: the Mac slept, or StackMini was off

export class HealthWatch {
  constructor() { this.vms = new Map(); } // id -> { seen, since, told, restarted, last, ok, why }

  /** ok: true, false, or null when it can't be told; job: another job has the VM, so the wait starts again after it. Returns 'down', 'back' or null. */
  check(id, { ok, why = null, job = false }, minutes, now = Date.now()) {
    const s = this.vms.get(id) || { seen: false, since: null, told: false, restarted: false };
    this.vms.set(id, s);
    const slept = s.last && now - s.last > GAP_MS;
    Object.assign(s, { last: now, ok, why });
    if (job && !s.told) s.since = null;
    if (ok === null) return null;
    if (ok) {
      const back = s.told;
      Object.assign(s, { seen: true, since: null, told: false, restarted: false });
      return back ? 'back' : null;
    }
    if (!s.seen) return null; // it never answered: still starting, or not set up
    if (s.since == null || slept) s.since = now;
    if (s.told || now - s.since < minutes * 60_000) return null;
    s.told = true;
    return 'down';
  }

  /** One restart for each time it hangs: if it doesn't come back, more of them can only do harm. */
  mayRestart(id) { return !!this.vms.get(id) && !this.vms.get(id).restarted; }

  restarted(id) { Object.assign(this.vms.get(id), { restarted: true, told: false, since: null }); }

  /** The restart couldn't be done now: decide again at the next check. */
  again(id) { this.vms.get(id).told = false; }

  /** Off, paused, being backed up or moved: it has to answer once before it's watched again. */
  forget(id) { this.vms.delete(id); }

  /** Has it been silent for the whole wait? */
  isDown(id) { return !!this.vms.get(id)?.told; }

  stateOf(id) {
    const s = this.vms.get(id);
    if (!s) return { state: 'off' };
    const state = s.ok ? 'ok' : s.ok === null ? 'unknown' : s.seen ? 'failing' : 'waiting';
    return { state, why: s.why, at: new Date(s.last).toISOString(), ...(s.since ? { since: new Date(s.since).toISOString() } : {}) };
  }
}

/** The one that health.js keeps up to date; provision.js reads it for the pages. */
export const healthWatch = new HealthWatch();
