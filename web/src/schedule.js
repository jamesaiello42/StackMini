// Backup, snapshot and power schedule logic (kept separate so it can be unit-tested).

/**
 * Is a scheduled backup due? One that was missed (the Mac was off or asleep) is made as soon as possible,
 * also on a later day: a Mac that sleeps every evening would never back up at 23:00.
 */
export function backupDue(vm, now = new Date()) {
  const b = vm.backup;
  if (!b || b.schedule === 'off' || vm.template || vm.pending) return false;
  const [hh, mm] = (b.time || '03:00').split(':').map(Number);
  const last = Date.parse(vm.lastBackup?.at) || 0;
  // times on earlier days count from when the schedule was set; older records only say that it has run before
  const since = Date.parse(vm.backupSetAt) || (vm.lastBackup?.reason === 'scheduled' ? 0 : Infinity);
  for (let daysBack = 0; daysBack <= 7; daysBack++) {
    const at = new Date(now);
    at.setDate(at.getDate() - daysBack);
    at.setHours(hh, mm, 0, 0);
    if (at > now || (b.schedule === 'weekly' && at.getDay() !== (b.weekday ?? 0))) continue;
    return last < at.getTime() && (!daysBack || at.getTime() > since); // the latest time it should have run
  }
  return false;
}

/** The date and time in StackMini's time zone, for a snapshot's name: 2026-03-01-18-30-00 */
export const stamp = (d = new Date()) => new Date(d - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 19).replace(/[T:]/g, '-');

/** How late an automatic snapshot may still be taken: it stops a running VM for a moment, so never in the middle of the day after a night asleep. */
export const SNAP_WINDOW_MS = 3600e3;

/** The time an automatic snapshot is due for, or null. */
export function snapDue(vm, now = new Date()) {
  const s = vm.autoSnap;
  if (!s || vm.template || vm.pending) return null;
  const [hh, mm] = s.time.split(':').map(Number);
  const after = Math.max(Date.parse(s.savedAt) || 0, Date.parse(vm.lastAutoSnap?.slot) || 0);
  for (const daysBack of [0, 1]) { // yesterday too: 23:55 can still be due at 00:02
    const at = new Date(now);
    at.setDate(at.getDate() - daysBack);
    at.setHours(hh, mm, 0, 0);
    if (at > now || now - at >= SNAP_WINDOW_MS || at.getTime() <= after) continue;
    if (s.schedule === 'weekly' && at.getDay() !== s.weekday) continue;
    return at;
  }
  return null;
}

/** How late a start or stop may still happen. Later than this it's skipped until the next time:
 * nobody wants last night's shutdown when the Mac wakes up in the morning. */
export const POWER_WINDOW_MS = 10 * 60e3;

/** The start or stop that is due now, as { action, at }, or null. The latest one wins. */
export function powerDue(vm, now = new Date()) {
  const p = vm.power;
  if (!p || vm.template || vm.pending) return null;
  // times before the schedule was saved, and ones already dealt with, don't count
  const after = Math.max(Date.parse(p.savedAt) || 0, Date.parse(vm.lastPower?.slot) || 0);
  let due = null;
  for (const action of ['start', 'stop']) {
    if (!p[action]) continue;
    const [hh, mm] = p[action].split(':').map(Number);
    for (const daysBack of [0, 1]) { // yesterday too: 23:55 can still be due at 00:02
      const at = new Date(now);
      at.setDate(at.getDate() - daysBack);
      at.setHours(hh, mm, 0, 0);
      if (!p.days.includes(at.getDay()) || at > now || now - at >= POWER_WINDOW_MS || at.getTime() <= after) continue;
      if (!due || at > due.at) due = { action, at };
    }
  }
  return due;
}

/** What a timer on a VM's page asks for now, as { action, at, how, timer, late }, or null. */
export function timerDue(vm, now = new Date()) {
  const t = vm.timer;
  if (!t || vm.template || vm.pending) return null;
  const at = new Date(t.at);
  if (!(at <= now)) return null;
  return { action: t.action === 'start' ? 'start' : 'stop', how: t.action, at, timer: t, late: now - at >= POWER_WINDOW_MS };
}

/**
 * Is "now" inside the quiet hours [from, to)? Both are "HH:MM". The window may run past midnight, for
 * example 22:00 to 07:00. A window that starts and ends at the same time is off (no quiet window at
 * all), not "quiet all day": that would hold every alert, and so never send one. The window is
 * inclusive of its start and exclusive of its end, like a backup or start time.
 */
export function isQuiet(from, to, now = new Date()) {
  if (!from || !to || from === to) return false;
  const m = (s) => { const [h, mm] = String(s).split(':').map(Number); return h * 60 + mm; };
  const cur = now.getHours() * 60 + now.getMinutes();
  const f = m(from), t = m(to);
  return f < t ? cur >= f && cur < t : cur >= f || cur < t;
}

/**
 * A quiet window, checked: two times of the day (HH:MM), and the start must not equal the end. It
 * returns the window as normalised "HH:MM" strings, or throws when a time is missing or malformed.
 */
export function quietWindow(from, to) {
  const t = (s, what) => {
    const m = /^(\d{1,2}):([0-5]\d)$/.exec(String(s ?? ''));
    if (!m || +m[1] > 23) throw new Error(`Enter a ${what} time like 22:00`);
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  };
  const f = t(from, 'start'), e = t(to, 'end');
  if (f === e) throw new Error('Quiet hours must not start and end at the same time');
  return { from: f, to: e };
}
