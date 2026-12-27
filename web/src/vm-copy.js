// What a copy of a VM takes over from it. Clones, machines from a template and restored backups
// all start from here, so something new that belongs to one VM only is added in this one place.
const OWN = [
  'id', 'createdAt', 'status', 'pending', 'lastAction', 'startError', // the VM itself and what it's doing
  'template', 'baseTemplate', 'checkTemplate', 'checkReadiness', 'lastMove', 'restoredAt',
  'backup', 'backupSetAt', 'lastBackup', 'exportJob', // its jobs: one that's running isn't the copy's
  'power', 'lastPower', 'timer', 'autoSnap', 'autoSnaps', 'lastAutoSnap', 'health', // what happens to it by itself
  'favorite', 'protected', 'links', 'snapNotes', 'idle', 'lastIdle', 'order', 'updates',
];

/** A VM's saved record without what is its own. */
export function copyOf(vm) {
  const copy = Object.fromEntries(Object.entries(vm).filter(([k]) => !OWN.includes(k)));
  // opened to the network only by its own switch, which the audit log records
  if (copy.rdp?.lan) {
    const { lan, ...rdp } = copy.rdp;
    copy.rdp = rdp;
  }
  // the tag of a file check's test template: its copy isn't one
  return vm.checkTemplate && copy.tags ? { ...copy, tags: copy.tags.filter((t) => t !== 'test-template') } : copy;
}
