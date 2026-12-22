// The usage history's numbers: averages of 5 minutes for a day, of 30 minutes for a week (see history.js).
export const STEP_MS = 5 * 60_000;
export const RANGES = { day: [24 * 3600_000, STEP_MS], week: [7 * 24 * 3600_000, 6 * STEP_MS] };
const KEEP_MS = RANGES.week[0];

const mean = (list) => { const n = list.filter((x) => x != null); return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null; };
const round = (x, d) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
/** Averages rows of [time, cpu %, RAM MB, disk GB, network Mbit/s] into one row that starts at `at`. The network is left out when it isn't known. */
const average = (at, rows) => {
  const net = round(mean(rows.map((r) => r[4])), 3);
  return [at, round(mean(rows.map((r) => r[1])), 1), round(mean(rows.map((r) => r[2])), 0), round(mean(rows.map((r) => r[3])), 2), ...(net == null ? [] : [net])];
};

/** Joins rows into steps of `step` ms. */
function joined(rows, step) {
  const steps = new Map();
  for (const r of rows) {
    const at = Math.floor(r[0] / step) * step;
    if (!steps.has(at)) steps.set(at, []);
    steps.get(at).push(r);
  }
  return [...steps].map(([at, list]) => average(at, list));
}

export class History {
  constructor(data = {}) {
    this.rows = data && typeof data === 'object' && !Array.isArray(data) ? data : {}; // id (or "host") -> finished steps, oldest first
    this.open = null; // the step being measured: { at, samples: { id: rows } }
  }

  /** samples: { id: [cpu, ram, disk, network?] }. Returns true when a step was finished, so it's time to save. */
  add(samples, now = Date.now()) {
    const at = Math.floor(now / STEP_MS) * STEP_MS;
    const finished = !!this.open && this.open.at !== at;
    if (finished) {
      for (const [id, rows] of Object.entries(this.open.samples)) (this.rows[id] ||= []).push(average(this.open.at, rows));
      this.prune(now);
      this.open = null;
    }
    this.open ||= { at, samples: {} };
    for (const [id, s] of Object.entries(samples)) (this.open.samples[id] ||= []).push([now, ...s]);
    return finished;
  }

  /** Drops what is older than a week, and joins what is older than a day into the week's longer steps. */
  prune(now) {
    const [day] = RANGES.day;
    const [, long] = RANGES.week;
    const detailed = Math.floor((now - day) / long) * long;
    for (const [id, all] of Object.entries(this.rows)) {
      const rows = all.filter((r) => r[0] >= now - KEEP_MS && r[0] <= now);
      this.rows[id] = [...joined(rows.filter((r) => r[0] < detailed), long), ...rows.filter((r) => r[0] >= detailed)];
      if (!this.rows[id].length) delete this.rows[id];
    }
  }

  /** The rows of a range, joined into the range's steps, with the one being measured at the end. */
  read(id, range, now = Date.now()) {
    const [length, step] = RANGES[range];
    const live = this.open?.samples[id];
    const rows = [...(this.rows[id] || []), ...(live ? [average(this.open.at, live)] : [])].filter((r) => r[0] >= now - length);
    return joined(rows, step);
  }
}

/** What to remember of the runner's numbers. CPU is a share of the VM's own CPUs; a VM that is off has only a disk. */
export function samplesFrom(stats, vms) {
  const out = {};
  const h = stats.host;
  if (h) out.host = [h.cpuPct ?? null, h.usedMemoryMB ?? null, null];
  for (const vm of vms) {
    const s = stats.vms?.[vm.id];
    if (!s) continue;
    const cpu = s.running && s.cpuPct != null ? Math.min(100, s.cpuPct / (vm.cpus || 1)) : null;
    // without the guest agent only the Mac's figure is left, which can count memory twice
    const ram = s.running ? s.guestMemoryMB ?? (s.rssMB ? Math.min(s.rssMB, vm.memoryMB) : null) : null;
    const disk = Number.isFinite(s.diskBytes) ? s.diskBytes / 1024 ** 3 : null;
    const net = s.running && s.net ? [((s.net.rxBps + s.net.txBps) * 8) / 1e6] : [];
    out[vm.id] = [cpu, ram, disk, ...net];
  }
  return out;
}
