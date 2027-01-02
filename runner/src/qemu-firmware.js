// UEFI firmware, Secure Boot and the TPM.
import * as crypt from './crypt.js';
import { copyWhole, writeWhole } from './durable.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, which, run, vmProcessAlive, readPid, pidAlive, sleep } from './util.js';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SIXTY_FOUR_MB = 64 * 1024 * 1024;

function shareDirs(bin) {
  const dirs = [];
  if (process.env.VMM_FIRMWARE_DIR) dirs.push(process.env.VMM_FIRMWARE_DIR);
  if (bin) {
    const real = fs.realpathSync(bin);
    dirs.push(path.resolve(path.dirname(real), '../share/qemu'), path.resolve(path.dirname(bin), '../share/qemu'));
  }
  dirs.push('/opt/homebrew/share/qemu', '/usr/local/share/qemu', '/usr/share/qemu', '/usr/share/AAVMF',
    '/usr/share/OVMF', '/usr/share/qemu-efi-aarch64', '/usr/share/edk2/aarch64', '/usr/share/edk2/ovmf');
  return [...new Set(dirs)];
}

// [code, vars-template] pairs; vars may be null (a blank store is created)
const FIRMWARE = {
  aarch64: [
    ['edk2-aarch64-code.fd', 'edk2-arm-vars.fd'],
    ['AAVMF_CODE.fd', 'AAVMF_VARS.fd'],
    ['QEMU_EFI.fd', null],
  ],
  x86_64: [
    ['edk2-x86_64-code.fd', 'edk2-i386-vars.fd'],
    ['OVMF_CODE_4M.fd', 'OVMF_VARS_4M.fd'],
    ['OVMF_CODE.fd', 'OVMF_VARS.fd'],
  ],
};

// Secure Boot firmware for ARM VMs (edk2 from Ubuntu's qemu-efi-aarch64 2024.02-2ubuntu0.10,
// AAVMF_CODE.secboot.fd + AAVMF_VARS.ms.fd: Secure Boot on, Microsoft keys enrolled). The
// firmware QEMU ships for aarch64 is built without Secure Boot, which Windows 11 Setup requires.
const BUNDLED_FW_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../firmware');
const SECURE_FW = { aarch64: { code: 'aarch64-secboot-code.fd', vars: 'aarch64-ms-vars.fd' } };

/** Whether the VM boots with Secure Boot (on by default for ARM Windows VMs). */
export function secureBootOf(spec) {
  if (!SECURE_FW[spec.arch]) return false;
  if (spec.secureBoot === true || spec.secureBoot === false) return spec.secureBoot;
  return spec.os === 'windows';
}

/** Unpacks the bundled Secure Boot firmware into the data folder (once) and returns its paths. */
export function secureFirmware(arch) {
  const f = SECURE_FW[arch];
  if (!f) return null;
  const outDir = path.join(DATA_DIR, 'cache', 'firmware');
  const out = {};
  for (const kind of ['code', 'vars']) {
    const dst = path.join(outDir, f[kind]);
    const src = path.join(BUNDLED_FW_DIR, `${f[kind]}.gz`);
    if (!fs.existsSync(dst) || fs.statSync(dst).mtimeMs < fs.statSync(src).mtimeMs) {
      if (!fs.existsSync(src)) return null;
      fs.mkdirSync(outDir, { recursive: true });
      const tmp = `${dst}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, zlib.gunzipSync(fs.readFileSync(src)));
      fs.renameSync(tmp, dst);
    }
    out[kind] = dst;
  }
  return out;
}

export function findFirmware(arch, bin) {
  for (const dir of shareDirs(bin)) {
    for (const [code, vars] of FIRMWARE[arch] || []) {
      const c = path.join(dir, code);
      if (!fs.existsSync(c)) continue;
      const v = vars && path.join(dir, vars);
      return { code: c, vars: v && fs.existsSync(v) ? v : null };
    }
  }
  return null;
}

/** The UEFI variables that are kept aside while Secure Boot is the other way. */
export const PARKED_VARS = ['efi-vars.standard.fd', 'efi-vars.secure.fd'];
const fwKindFile = (p) => path.join(p.dir, 'efi-firmware.txt');
/** Which firmware the VM's UEFI variables belong to: 'secure' or 'standard'. */
export function varsKind(p) {
  try { return fs.readFileSync(fwKindFile(p), 'utf8').trim() || 'standard'; } catch { return 'standard'; }
}

/** Puts other UEFI variables (the bytes) in place: those of a snapshot, which can be another firmware's than the ones there. */
export function putVars(p, bytes, kind) {
  const have = varsKind(p);
  // like ensureVars: the others stay for when Secure Boot is switched back
  if (have !== kind && fs.existsSync(p.vars)) copyWhole(p.vars, path.join(p.dir, `efi-vars.${have}.fd`));
  writeWhole(p.vars, bytes);
  if (have !== kind) writeWhole(fwKindFile(p), kind);
}

/** What this VM starts with: 'secure' (UEFI with Secure Boot), 'standard' (without it) or 'bios'. */
export function firmwareOf(spec) {
  if (spec.arch !== 'aarch64' && spec.firmware !== 'uefi') return 'bios';
  return secureBootOf(spec) && secureFirmware(spec.arch) ? 'secure' : 'standard';
}

export function ensureVars(p, fw, kind = 'standard') {
  const have = varsKind(p);
  if (fs.existsSync(p.vars) && have !== kind) {
    // switching firmware: the old variables don't fit the new firmware. Keep them aside so
    // switching back restores them, then start from the new firmware's template.
    fs.renameSync(p.vars, path.join(p.dir, `efi-vars.${have}.fd`));
    const back = path.join(p.dir, `efi-vars.${kind}.fd`);
    if (fs.existsSync(back)) fs.renameSync(back, p.vars);
  }
  if (fs.existsSync(p.vars)) { if (have !== kind) writeWhole(fwKindFile(p), kind); return; }
  writeWhole(fwKindFile(p), kind);
  if (fw.vars) copyWhole(fw.vars, p.vars);
  else fs.writeFileSync(p.vars, '');
  const codeSize = fs.statSync(fw.code).size;
  // aarch64 "virt" pflash devices need both images padded to the same size (64 MiB)
  const want = Math.max(codeSize, fs.statSync(p.vars).size);
  if (fs.statSync(p.vars).size < want) fs.truncateSync(p.vars, want);
  if (codeSize < SIXTY_FOUR_MB && /aarch64|AAVMF|QEMU_EFI/.test(fw.code)) {
    // unpadded aarch64 code image: copy and pad it next to the VM
    const padded = path.join(p.dir, 'efi-code.fd');
    copyWhole(fw.code, padded);
    fs.truncateSync(padded, SIXTY_FOUR_MB);
    fs.truncateSync(p.vars, SIXTY_FOUR_MB);
  }
}

export async function startTpm(p, password = null) {
  const swtpm = which('swtpm');
  if (!swtpm) return false;
  if (vmProcessAlive(p.tpmPid, path.basename(p.dir))) return true;
  fs.mkdirSync(p.tpmDir, { recursive: true });
  try { fs.unlinkSync(p.tpmSock); } catch {}
  // encrypted VM: swtpm encrypts the TPM state with a key derived from the VM's password
  const key = password ? crypt.secretFile(password) : null;
  try {
    await run(swtpm, ['socket', '--tpm2', '--tpmstate', `dir=${p.tpmDir}`, ...(key ? crypt.swtpmKeyArgs(key.file) : []),
      '--ctrl', `type=unixio,path=${p.tpmSock}`, '--terminate', '--daemon', '--pid', `file=${p.tpmPid}`]);
  } finally {
    key?.remove();
  }
  for (let i = 0; i < 50 && !fs.existsSync(p.tpmSock); i++) await sleep(100);
  return fs.existsSync(p.tpmSock);
}

/** Ends a TPM that no QEMU uses (it ends by itself with the QEMU it belongs to). */
export async function stopTpm(p) {
  const pid = readPid(p.tpmPid);
  if (!pidAlive(pid)) return;
  // its number may be another program's by now: only ever end this VM's own
  const command = await run('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).then((r) => r.stdout, () => '');
  if (!command.includes('swtpm') || !command.includes(`dir=${p.tpmDir}`)) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 30 && pidAlive(pid); i++) await sleep(100);
}

/**
 * Which CPU a bootable installer ISO's UEFI loader is for: reads the El Torito boot catalog,
 * finds the UEFI boot image and looks for \EFI\BOOT\BOOTAA64.EFI or BOOTX64.EFI in it.
 * Returns 'aarch64', 'x86_64', 'both' or null (unknown / not UEFI-bootable).
 */
export function isoEfiArch(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const read = (pos, len) => { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n); };
    const brvd = read(17 * 2048, 2048);
    if (brvd[0] !== 0 || brvd.toString('latin1', 1, 6) !== 'CD001' || !brvd.toString('latin1', 7, 30).startsWith('EL TORITO')) return null;
    const cat = read(brvd.readUInt32LE(0x47) * 2048, 2048);
    let found = null;
    const look = (e) => {
      const sectors = cat.readUInt16LE(e + 6);
      const lba = cat.readUInt32LE(e + 8);
      const img = read(lba * 2048, Math.min(Math.max(sectors * 512, 8 * 1024 * 1024), 64 * 1024 * 1024)).toString('latin1');
      const arm = img.includes('BOOTAA64EFI');
      const x86 = img.includes('BOOTX64 EFI');
      found = arm && x86 ? 'both' : arm ? 'aarch64' : x86 ? 'x86_64' : found;
    };
    // the default entry belongs to the platform named in the validation entry (UEFI-only discs)
    if (cat[0] === 0x01 && cat[1] === 0xef && cat[32] === 0x88) look(32);
    for (let off = 64; off + 32 <= cat.length; off += 32) {
      const t = cat[off];
      if (t !== 0x90 && t !== 0x91) continue;
      if (cat[off + 1] !== 0xef) continue; // only UEFI sections
      const count = cat.readUInt16LE(off + 2);
      for (let i = 1; i <= count && off + i * 32 + 32 <= cat.length; i++) {
        const e = off + i * 32;
        if (cat[e] === 0x88) look(e);
      }
      if (t === 0x91) break;
    }
    return found;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
