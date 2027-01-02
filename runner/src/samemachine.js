// A saved memory loads only into the machine it was saved from. Each new version of QEMU gives its
// machines a new version as well ("virt" is virt-10.1 in one and virt-10.2 in the next), but still
// knows the old ones. So a memory saved before QEMU was updated is loaded with the exact one it names.
import fs from 'node:fs';
import { which } from './util.js';
import { BIN, qemuVersion } from './qemu-features.js';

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

/**
 * For when a saved memory didn't load: the other QEMU that made it, or ''. Most load in a newer one, but
 * not all: an ARM processor above all has parts that only one of the two knows.
 */
export function madeByOther(machine) {
  const bin = which(BIN[/^virt/.test(machine || '') ? 'aarch64' : 'x86_64']);
  const made = /-(\d+\.\d+)$/.exec(machine || '')?.[1];
  const now = bin && qemuVersion(bin);
  return made && now && made !== now ? `QEMU ${made} made it, and this is QEMU ${now}.` : '';
}

/** The machine of a running VM, by the same name. Null when QEMU doesn't say. */
export async function runningMachine(s) {
  const type = await s.cmd('qom-get', { path: '/machine', property: 'type' }).catch(() => null);
  const name = typeof type === 'string' ? type.replace(/-machine$/, '') : '';
  return NAME_RE.test(name) ? name : null;
}

/** What a saved memory can't do without, in numbers, from QEMU's arguments. */
export function hardwareOf(args) {
  const after = (what) => Number(args[args.indexOf(what) + 1]);
  const count = (what, re) => args.filter((x, i) => args[i - 1] === what && re.test(x)).length;
  // more of these moves no other device: an extra IDE disk, and a card that comes last (9x has no agent)
  const more = [...(count('-device', /^ide-hd,/) ? ['disks'] : []), ...(count('-device', /^virtio-serial-pci,/) ? [] : ['cards'])];
  return { more, cpus: after('-smp'), memoryMB: after('-m'), disks: count('-drive', /^if=none,id=hd/), cards: count('-netdev', /./) };
}

/** Why a VM with the hardware `now` can't load a memory saved with `had`, or null. */
export function hardwareChanged(had, now) {
  const names = { cpus: ['processor', 'processors'], memoryMB: ['MB of memory', 'MB of memory'], disks: ['disk', 'disks'], cards: ['network card', 'network cards'] };
  for (const [k, [one, more]] of Object.entries(names)) {
    if (!Number.isFinite(had?.[k]) || !Number.isFinite(now?.[k]) || had[k] === now[k]) continue;
    if (now[k] > had[k] && now.more?.includes(k)) continue;
    return `The VM had ${had[k]} ${had[k] === 1 ? one : more} when this snapshot was taken, and has ${now[k]} now`;
  }
  return null;
}

/** QEMU's arguments with that exact machine in them. */
export const withMachine = (args, machine) => (!machine ? args
  : args.map((x, i) => (args[i - 1] === '-machine' ? x.replace(/^(virt|q35|pc)(?=,|$)/, machine) : x)));
