// A protected machine: nothing that could lose its data works until it's unprotected on its page.
import { bad } from './core.js';

/** Refuses with the reason. what: "deleted", "forced off"… */
export function refuseIfProtected(vm, what) {
  if (vm.protected) throw bad(`${vm.name} is protected, so it can't be ${what}. Turn the protection off on its page first.`, 409);
}
