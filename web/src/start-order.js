// The order machines start in when several start together. They stop the other way round.
// vm.order is { n: 1 to 99, wait: seconds before a later number starts }, or null: after all others.
const rank = (vm) => vm?.order?.n ?? 100;

/** A sorted copy; machines with the same number keep their order. */
export function inOrder(vms, action = 'start') {
  const way = ['stop', 'suspend'].includes(action) ? -1 : 1;
  return [...vms].sort((a, b) => way * (rank(a) - rank(b)));
}

/** Does `next` have to wait for `vm`, because their numbers differ? */
export const nextWaits = (vm, next) => !!vm && !!next && rank(vm) !== rank(next);

/** How long to wait after starting `vm` before `next` starts, in ms. */
export const pauseAfter = (vm, next) => (nextWaits(vm, next) ? (vm.order?.wait || 0) * 1000 : 0);
