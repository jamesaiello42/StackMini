// What the owner wrote about a VM's snapshots, by the snapshot's name.
import { saveDb } from './core.js';

const MAX = 300;
export const noteOf = (vm, name) => (Object.hasOwn(vm.snapNotes || {}, name) ? vm.snapNotes[name] : '');

/** Keeps a note; an empty one forgets it. */
export function setNote(vm, name, text) {
  const note = String(text ?? '').trim().slice(0, MAX);
  if (note === noteOf(vm, name)) return;
  const { [name]: _old, ...rest } = vm.snapNotes || {};
  vm.snapNotes = note ? { ...rest, [name]: note } : rest;
  saveDb();
}
