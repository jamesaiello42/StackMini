// Backup and power schedule logic (kept separate so it can be unit-tested).

/** Is a scheduled backup due? Missed runs (host was off) happen as soon as possible the same day. */
export function backupDue(vm, now = new Date()) {
  const b = vm.backup;
  if (!b || b.schedule === 'off' || vm.template || vm.pending) return false;
  const [hh, mm] = (b.time || '03:00').split(':').map(Number);
  const at = new Date(now);
  at.setHours(hh, mm, 0, 0);
  if (now < at) return false;
  if (b.schedule === 'weekly' && now.getDay() !== (b.weekday ?? 0)) return false;
  const last = vm.lastBackup?.at ? new Date(vm.lastBackup.at) : null;
  return !last || last < at;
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
