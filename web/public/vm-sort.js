// The order of the Machines page. Favourites always come first; the choice is kept in this browser.
export const SORTS = [['added', 'Oldest first'], ['name', 'Name'], ['state', 'Running first'], ['recent', 'Used last'], ['memory', 'Most memory'], ['disk', 'Biggest disk']];
const KEY = 'vmm.vmSort';

export function savedSort() {
  try { const s = localStorage.getItem(KEY); return SORTS.some(([k]) => k === s) ? s : 'added'; } catch { return 'added'; }
}
export function saveSort(s) {
  try { localStorage.setItem(KEY, s); } catch { /* storage is off or full: only for this visit then */ }
}

/** A sorted copy. recent: ids of the machines opened last in this browser, newest first. */
export function sortVms(vms, by, recent = []) {
  const name = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const seen = (vm) => { const i = recent.indexOf(vm.id); return i < 0 ? Infinity : i; };
  const on = (vm) => (vm.status?.running ? 2 : vm.status?.suspended ? 1 : 0);
  const order = {
    added: () => 0, // the list's own order
    name,
    state: (a, b) => on(b) - on(a) || name(a, b),
    recent: (a, b) => (seen(a) === seen(b) ? Date.parse(b.lastAction?.at || 0) - Date.parse(a.lastAction?.at || 0) : seen(a) - seen(b)),
    memory: (a, b) => b.memoryMB - a.memoryMB || name(a, b),
    disk: (a, b) => b.diskGB - a.diskGB || name(a, b),
  }[by] || (() => 0);
  return [...vms].sort((a, b) => !!b.favorite - !!a.favorite || order(a, b));
}
