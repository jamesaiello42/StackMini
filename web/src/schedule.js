// Backup schedule logic (kept separate so it can be unit-tested).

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
