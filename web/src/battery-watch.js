// Decides when VMs have to be put away because the power is out (battery.js does it).
const BACK_MS = parseInt(process.env.BATTERY_BACK_MS, 10) || 2 * 60_000; // the power often comes and goes a few times before it stays

export class BatteryWatch {
  constructor(acted = false) {
    this.acted = acted; // VMs were put away and the power isn't back for good yet
    this.outSince = null;
    this.backSince = null;
  }

  /** p: { source, percent }; cfg: { minutes, percent }. Returns 'out', 'back' or null. */
  check(p, cfg, now = Date.now()) {
    if (p.source === 'mains') {
      this.outSince = null;
      if (!this.acted) return null;
      this.backSince ??= now;
      if (now - this.backSince < BACK_MS) return null;
      this.acted = false;
      this.backSince = null;
      return 'back';
    }
    this.backSince = null;
    this.outSince ??= now;
    if (this.acted) return null;
    const empty = p.percent != null && p.percent <= cfg.percent;
    if (!empty && now - this.outSince < cfg.minutes * 60_000) return null;
    this.acted = true;
    return 'out';
  }
}

const STOPPING_MS = 5 * 60_000; // how long shutting down may still take when the power is back
const TRY_MS = 10 * 60_000; // a busy runner is asked again for this long

/** What to do with a VM that was put away: 'start', 'wait' or 'drop'. how: 'suspend' or 'stop'. */
export function nextStep({ how, running, touched, waited }) {
  if (touched) return 'drop'; // someone started, stopped or changed it since: theirs to decide
  if (!running) return 'start';
  return how === 'stop' && waited < STOPPING_MS ? 'wait' : 'drop'; // still shutting down, or it never did
}
export const mayTryAgain = (waited) => waited < TRY_MS;
