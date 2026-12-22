// Has a machine done nothing for a while? Read from the usage history (history-log.js).
export const IDLE_HOURS = [1, 2, 3, 4, 6, 8, 12];
const CPU_PCT = 5; // of its own CPUs: an idle desktop's background work stays under this
const NET_MBPS = 0.05;
const STEP_MS = 5 * 60_000;
const STEPS_PER_HOUR = 12;

/** rows: [time, cpu %, RAM, disk, network?] per 5 minutes. True when it was on and idle the whole time. */
export function isIdle(vm, rows, now = Date.now()) {
  const hours = vm.idle?.hours;
  if (!hours) return false;
  const from = now - hours * 3600_000;
  // started, resumed, or this was turned on (or failed) not long ago: the hours count from then
  if ([vm.createdAt, vm.lastAction?.at, vm.idle.savedAt, vm.lastIdle?.at].some((at) => Date.parse(at) > from)) return false;
  const seen = rows.filter((r) => r[0] > from - STEP_MS && r[0] <= now);
  // a gap: the Mac slept, or StackMini was off, so nobody knows
  if (seen.length < hours * STEPS_PER_HOUR * 0.9) return false;
  return seen.every((r) => r[1] != null && r[1] <= CPU_PCT && (r[4] == null || r[4] <= NET_MBPS));
}
