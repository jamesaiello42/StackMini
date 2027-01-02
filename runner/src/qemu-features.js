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

const said = new Map(); // question -> { version, text }
/**
 * What this QEMU binary answers to a "help" question, asked once. Homebrew puts a new QEMU at the same path, so
 * it's asked again when the file changed; and an answer that never came (the first start of a new program can
 * take long on a Mac) isn't kept, or its devices would be missing until StackMini restarts.
 */
function help(bin, args) {
  const key = [bin, ...args].join('\0');
  let version = '';
  try { const st = fs.statSync(bin); version = `${fs.realpathSync(bin)} ${st.mtimeMs} ${st.size}`; } catch { /* gone: asking says so */ }
  const known = said.get(key);
  if (known?.version === version) return known.text;
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 10000 });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  if (!r.error && !r.signal) said.set(key, { version, text });
  return text;
}

/** "11.1", or null. */
export const qemuVersion = (bin) => /version (\d+\.\d+)/.exec(help(bin, ['--version']))?.[1] || null;

/** Whether this QEMU binary has a -device of that name. */
export const deviceSupported = (bin, name) => help(bin, ['-device', 'help']).includes(`name "${name}"`);

/** Whether a -device has a property of that name (e.g. tpm-tis-device's "ppi", added in QEMU 10). */
export const deviceHasProp = (bin, dev, prop) => [...help(bin, ['-machine', 'none', '-device', `${dev},help`]).matchAll(/^\s*([\w-]+)=/gm)].some((m) => m[1] === prop);

/**
 * Does this QEMU build have the qemu-vdagent chardev (needs SPICE protocol headers at build time)?
 * Without a machine, QEMU for ARM only answers "No machine specified": it has no default one.
 */
export const vdagentSupported = (bin) => help(bin, ['-machine', 'none', '-chardev', 'help']).includes('qemu-vdagent');
