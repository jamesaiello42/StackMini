// What the installed QEMU can do.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { which, hostArch } from './util.js';

export const BIN = { aarch64: 'qemu-system-aarch64', x86_64: 'qemu-system-x86_64' };

export function qemuInfo() {
  const binaries = {};
  for (const [arch, name] of Object.entries(BIN)) {
    const p = which(name);
    if (p) binaries[arch] = p;
  }
  return {
    available: Object.keys(binaries).length > 0,
    binaries,
    qemuImg: which('qemu-img'),
    swtpm: which('swtpm'),
    kvm: process.platform === 'linux' && fs.existsSync('/dev/kvm'),
    clipboard: Object.values(binaries).some((b) => vdagentSupported(b)),
  };
}

export function accelFor(guestArch) {
  const native = guestArch === hostArch();
  if (native && process.platform === 'darwin') return 'hvf';
  if (native && process.platform === 'linux') {
    try {
      fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
      return 'kvm';
    } catch {}
  }
  return 'tcg';
}

const deviceCache = new Map();
/** Whether this QEMU binary has a -device of that name. */
export function deviceSupported(bin, name) {
  if (!deviceCache.has(bin)) {
    const r = spawnSync(bin, ['-device', 'help'], { encoding: 'utf8', timeout: 10000 });
    deviceCache.set(bin, new Set([...`${r.stdout}${r.stderr}`.matchAll(/name "([^"]+)"/g)].map((m) => m[1])));
  }
  return deviceCache.get(bin).has(name);
}

const propCache = new Map();
/** Whether a -device has a property of that name (e.g. tpm-tis-device's "ppi", added in QEMU 10). */
export function deviceHasProp(bin, dev, prop) {
  const k = `${bin}\0${dev}`;
  if (!propCache.has(k)) {
    const r = spawnSync(bin, ['-machine', 'none', '-device', `${dev},help`], { encoding: 'utf8', timeout: 10000 });
    propCache.set(k, new Set([...`${r.stdout}${r.stderr}`.matchAll(/^\s*([\w-]+)=/gm)].map((m) => m[1])));
  }
  return propCache.get(k).has(prop);
}

const vdagentCache = new Map();
/** Does this QEMU build have the qemu-vdagent chardev (needs SPICE protocol headers at build time)? */
export function vdagentSupported(bin) {
  if (!vdagentCache.has(bin)) {
    // without a machine, QEMU for ARM only answers "No machine specified": it has no default one
    const r = spawnSync(bin, ['-machine', 'none', '-chardev', 'help'], { encoding: 'utf8', timeout: 10000 });
    vdagentCache.set(bin, /qemu-vdagent/.test(`${r.stdout}${r.stderr}`));
  }
  return vdagentCache.get(bin);
}
