// A saved memory loads only into the machine it was saved from. Each new version of QEMU gives its
// machines a new version as well ("virt" is virt-10.1 in one and virt-10.2 in the next), but still
// knows the old ones. So a memory saved before QEMU was updated is loaded with the exact one it names.
import fs from 'node:fs';

const NAME_RE = /^[\w.-]{1,64}$/;

/** The machine named at the start of a suspended VM's memory, such as "virt-10.1". Null when it can't be told. */
export function machineInState(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(128);
    fs.readSync(fd, b, 0, b.length, 0);
    // "QEVM", the format's version, then section 7 (the configuration): a length and the name
    if (b.toString('latin1', 0, 4) !== 'QEVM' || b[8] !== 7) return null;
    const name = b.toString('latin1', 13, 13 + Math.min(b.readUInt32BE(9), 64));
    return NAME_RE.test(name) ? name : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The machine of a running VM, by the same name. Null when QEMU doesn't say. */
export async function runningMachine(s) {
  const type = await s.cmd('qom-get', { path: '/machine', property: 'type' }).catch(() => null);
  const name = typeof type === 'string' ? type.replace(/-machine$/, '') : '';
  return NAME_RE.test(name) ? name : null;
}

/** QEMU's arguments with that exact machine in them. */
export const withMachine = (args, machine) => (!machine ? args
  : args.map((x, i) => (args[i - 1] === '-machine' ? x.replace(/^(virt|q35|pc)(?=,|$)/, machine) : x)));
