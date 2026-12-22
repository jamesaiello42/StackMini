import * as cpulimit from './cpulimit.js';
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DATA_DIR, which, hostArch, run, dataPath, vmDir, vmsDir, pidAlive, readPid, tailFile, sleep } from './util.js';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { qmp, QmpSession } from './qmp.js';
import { buildSeed } from './cloudinit.js';
import { CAPTURE_HELPER, usbCaptureInfo, persistentUsbArgs } from './usb.js';
import { gpu3dInfo, gpu3dOf, gpuDevice, gpuDisplay, gpuEnv } from './gpu3d.js';
import { macFor, qemuNetwork, netdevFor, bridgedIp, forgetIp, internalHub, restoreInternalHubs } from './network.js';
import { ensureVmDir, createVmDir, removeVmDir, vmLocation } from './storage.js';
import { windowsDriversDisc, saveUnattend, legacyWindows, LEGACY_NAME } from './windrivers.js';
import { rdpForward, rdpPort, lanAddress, lanForwardCommand } from './rdp.js';
import { moveToTrash } from './trash.js';
import * as isolation from './isolation.js';

const BIN = { aarch64: 'qemu-system-aarch64', x86_64: 'qemu-system-x86_64' };
const SIXTY_FOUR_MB = 64 * 1024 * 1024;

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
    gpu3d: { aarch64: gpu3dInfo('aarch64'), x86_64: gpu3dInfo('x86_64') },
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

/**
 * Where a VM's Unix sockets go. Normally its own folder; for a VM kept on another drive, a run
 * folder under the data folder, because some drives' file systems (ExFAT, FAT, network shares)
 * can't hold sockets ("Failed to bind socket… Operation not supported"). A VM that is already
 * running with sockets in its folder keeps them there.
 */
export function sockDir(id, dir = vmDir(id)) {
  let external = false;
  try { external = fs.lstatSync(dir).isSymbolicLink(); } catch { return dir; }
  if (!external || fs.existsSync(path.join(dir, 'qmp.sock'))) return dir;
  return path.join(DATA_DIR, 'run', id);
}

export function paths(id) {
  const dir = vmDir(id);
  const sock = sockDir(id, dir);
  return {
    sockDir: sock,
    dir,
    disk: path.join(dir, 'disk.qcow2'),
    vars: path.join(dir, 'efi-vars.fd'),
    pid: path.join(dir, 'qemu.pid'),
    qmp: path.join(sock, 'qmp.sock'),
    vnc: path.join(sock, 'vnc.sock'),
    serial: path.join(dir, 'serial.log'),
    tpmDir: path.join(dir, 'tpm'),
    tpmSock: sock === dir ? path.join(dir, 'tpm', 'swtpm.sock') : path.join(sock, 'swtpm.sock'),
    tpmPid: path.join(dir, 'tpm', 'swtpm.pid'),
    seed: path.join(dir, 'cidata.iso'),
    snapDir: path.join(dir, 'snapshots'),
    screen: path.join(dir, 'screen.png'),
    qga: path.join(sock, 'qga.sock'),
    net: path.join(dir, 'net.json'),
    state: path.join(dir, 'suspend-state.bin'),
    stateInfo: path.join(dir, 'suspend.json'),
    paused: path.join(dir, 'paused'),
    linkDown: path.join(dir, 'link-down'),
  };
}

// ---------- extra disks: disk-d1.qcow2 … disk-d8.qcow2 next to disk.qcow2 ----------
export const DISK_ID_RE = /^d[1-8]$/;
export const extraDiskFile = (id, diskId) => path.join(vmDir(id), `disk-${diskId}.qcow2`);

/** All of a VM's disk images: [{ drive, file }], the boot disk first. Works without the spec. */
export function allDisks(id) {
  const p = paths(id);
  const out = [{ drive: 'hd0', diskId: null, file: p.disk }];
  let names = [];
  try { names = fs.readdirSync(p.dir); } catch {}
  for (const n of names.sort()) {
    const m = n.match(/^disk-(d[1-8])\.qcow2$/);
    if (m) out.push({ drive: `hd-${m[1]}`, diskId: m[1], file: path.join(p.dir, n) });
  }
  return out;
}

/** Create the VM's directory and disk image (idempotent). */
export async function prepare(spec, { regenerateSeed = false } = {}) {
  const p = paths(spec.id);
  ensureVmDir(spec.id, { location: spec.location || null, name: spec.name });
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
  const size = Math.max(1, Math.min(4096, parseInt(spec.diskGB, 10) || 32));
  await crypt.withKey(spec.id, async (k) => {
  const ko = k ? k.objects : [];
  const kc = k ? k.create : [];
  if (!fs.existsSync(p.disk)) {
    if (spec.sourceImage) {
      // import a cloud image / existing disk (qcow2, vmdk, vdi, vhdx, raw…) as this VM's own disk
      const src = dataPath(spec.sourceImage);
      if (!fs.existsSync(src)) throw new Error(`Image not found: ${path.basename(src)}`);
      const tmp = p.disk + '.tmp';
      await run(img, ['convert', '-p', ...ko, '-O', 'qcow2', ...kc, src, tmp]);
      const virt = await virtualSize(tmp);
      if (size * 1024 ** 3 > virt) await run(img, ['resize', ...ko, ...crypt.imgArgs(k, tmp), `${size}G`]);
      fs.renameSync(tmp, p.disk);
    } else {
      await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, p.disk, `${size}G`]);
    }
  }
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const f = extraDiskFile(spec.id, d.id);
    if (!fs.existsSync(f)) await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, f, `${Math.max(1, Math.min(4096, parseInt(d.sizeGB, 10) || 16))}G`]);
  }
  });
  saveUnattend(spec, p.dir);
  if (spec.cloudInit && (regenerateSeed || !fs.existsSync(p.seed))) {
    fs.writeFileSync(p.seed, buildSeed(spec.cloudInit, { id: spec.id, hostname: spec.name, shares: spec.shares }));
  }
  return { ok: true };
}

async function virtualSize(file, force = false) {
  const { stdout } = await run(which('qemu-img'), ['info', ...(force ? ['-U'] : []), '--output=json', file]);
  return JSON.parse(stdout)['virtual-size'];
}

export async function resizeDisk(id, diskGB, diskId = null) {
  requireStopped(id, 'resize its disk');
  const file = diskId ? extraDiskFile(id, checkDiskId(diskId)) : paths(id).disk;
  if (!fs.existsSync(file)) throw Object.assign(new Error('No such disk'), { status: 404 });
  await crypt.withKey(id, (k) => run(which('qemu-img'), ['resize', ...(k ? k.objects : []), ...crypt.imgArgs(k, file), `${parseInt(diskGB, 10)}G`]));
}

function checkDiskId(diskId) {
  if (!DISK_ID_RE.test(diskId || '')) throw Object.assign(new Error('bad disk id'), { status: 400 });
  return diskId;
}

/** Add an extra disk: a new empty one, or a copy of an image from the data folder. */
export async function addDisk(id, { diskId, sizeGB, source } = {}) {
  requireStopped(id, 'add a disk');
  const file = extraDiskFile(id, checkDiskId(diskId));
  if (fs.existsSync(file)) throw Object.assign(new Error('That disk already exists'), { status: 409 });
  ensureVmDir(id);
  const img = which('qemu-img');
  const size = Math.max(1, Math.min(4096, parseInt(sizeGB, 10) || 16));
  await crypt.withKey(id, async (k) => {
    const ko = k ? k.objects : [];
    const kc = k ? k.create : [];
    if (source) {
      const src = dataPath(source);
      if (!fs.existsSync(src)) throw Object.assign(new Error(`Image not found: ${path.basename(src)}`), { status: 404 });
      const tmp = file + '.tmp';
      try {
        await run(img, ['convert', ...ko, '-O', 'qcow2', ...kc, src, tmp]);
        if (size * 1024 ** 3 > (await virtualSize(tmp))) await run(img, ['resize', ...ko, ...crypt.imgArgs(k, tmp), `${size}G`]);
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    } else {
      await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, file, `${size}G`]);
    }
  });
  return { ok: true, sizeGB: Math.ceil((await virtualSize(file)) / 1024 ** 3) };
}

export async function removeDisk(id, diskId) {
  requireStopped(id, 'remove a disk');
  fs.rmSync(extraDiskFile(id, checkDiskId(diskId)), { force: true });
  return { ok: true };
}

const fwKindFile = (p) => path.join(p.dir, 'efi-firmware.txt');
/** Which firmware the VM's UEFI variables belong to: 'secure' or 'standard'. */
export function varsKind(p) {
  try { return fs.readFileSync(fwKindFile(p), 'utf8').trim() || 'standard'; } catch { return 'standard'; }
}

function ensureVars(p, fw, kind = 'standard') {
  const have = varsKind(p);
  if (fs.existsSync(p.vars) && have !== kind) {
    // switching firmware: the old variables don't fit the new firmware. Keep them aside so
    // switching back restores them, then start from the new firmware's template.
    fs.renameSync(p.vars, path.join(p.dir, `efi-vars.${have}.fd`));
    const back = path.join(p.dir, `efi-vars.${kind}.fd`);
    if (fs.existsSync(back)) fs.renameSync(back, p.vars);
  }
  if (fs.existsSync(p.vars)) { if (have !== kind) fs.writeFileSync(fwKindFile(p), kind); return; }
  fs.writeFileSync(fwKindFile(p), kind);
  if (fw.vars) fs.copyFileSync(fw.vars, p.vars);
  else fs.writeFileSync(p.vars, '');
  const codeSize = fs.statSync(fw.code).size;
  // aarch64 "virt" pflash devices need both images padded to the same size (64 MiB)
  const want = Math.max(codeSize, fs.statSync(p.vars).size);
  if (fs.statSync(p.vars).size < want) fs.truncateSync(p.vars, want);
  if (codeSize < SIXTY_FOUR_MB && /aarch64|AAVMF|QEMU_EFI/.test(fw.code)) {
    // unpadded aarch64 code image: copy and pad it next to the VM
    const padded = path.join(p.dir, 'efi-code.fd');
    fs.copyFileSync(fw.code, padded);
    fs.truncateSync(padded, SIXTY_FOUR_MB);
    fs.truncateSync(p.vars, SIXTY_FOUR_MB);
  }
}

async function startTpm(p, password = null) {
  const swtpm = which('swtpm');
  if (!swtpm) return false;
  if (pidAlive(readPid(p.tpmPid))) return true;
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

function forwardsString(spec) {
  let out = '';
  for (const f of spec.portForwards || []) {
    const proto = f.proto === 'udp' ? 'udp' : 'tcp';
    const h = parseInt(f.host, 10), g = parseInt(f.guest, 10);
    if (h > 0 && h < 65536 && g > 0 && g < 65536) out += `,hostfwd=${proto}::${h}-:${g}`;
  }
  return out + rdpForward(spec); // Remote Desktop: on the Mac's loopback only
}

/** How many monitors the VM gets (2-4 need the VirtIO display, without 3D). */
export function monitorsOf(spec) {
  const n = Math.max(1, Math.min(4, parseInt(spec.monitors, 10) || 1));
  const display = spec.display || (spec.os === 'windows' ? (spec.arch === 'aarch64' ? 'ramfb' : 'std') : 'virtio');
  return display === 'virtio' && !gpu3dOf(spec) ? n : 1;
}
const monitorSock = (p, head) => path.join(p.sockDir || p.dir, `vnc-${head}.sock`);

/** The VirtIO GPU's size at start ("1920x1080" -> ",xres=1920,yres=1080"); the console can change it later. */
export function screenProps(spec) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(spec.screen || ''));
  return m ? `,xres=${m[1]},yres=${m[2]}` : '';
}

const NIC_MODELS = ['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'pcnet', 'usb-net'];
/** Netdevs for the extra network cards (net1…net3). */
export function extraNetworks(spec) {
  return (spec.nics || []).slice(0, 3).map((n, i) => netdevFor(n, `net${i + 1}`, '', spec.id));
}

const SHARE_SLOT0 = 0x17; // PCI slots 0x17-0x1e: free on both q35 (ICH9 is at 0x1f) and virt
export const MAX_SHARES = 8;

/** Each shared folder with its fixed slot (0-7): its saved one, else the first free one. */
export function shareSlots(shares = []) {
  const used = new Set();
  const out = (shares || []).map((sh) => {
    const ok = Number.isInteger(sh.slot) && sh.slot >= 0 && sh.slot < MAX_SHARES && !used.has(sh.slot);
    if (ok) used.add(sh.slot);
    return { sh, slot: ok ? sh.slot : null };
  });
  for (const o of out) {
    if (o.slot != null) continue;
    let k = 0;
    while (used.has(k)) k++;
    if (k >= MAX_SHARES) throw Object.assign(new Error(`up to ${MAX_SHARES} shared folders`), { status: 400 });
    used.add(k);
    o.slot = k;
  }
  return out;
}

/** Shared folders removed while the VM runs ([{tag, slot}]): see buildArgs. */
export function removedShares(id) {
  try { return JSON.parse(fs.readFileSync(path.join(paths(id).dir, 'removed-shares.json'), 'utf8')).filter((g) => Number.isInteger(g.slot) && /^[\w-]{1,31}$/.test(g.tag)); } catch { return []; }
}
export function setRemovedShares(id, list) {
  const f = path.join(paths(id).dir, 'removed-shares.json');
  if (list.length) fs.writeFileSync(f, JSON.stringify(list));
  else fs.rmSync(f, { force: true });
}

/** The hardware without its shared folders: what must stay the same to change them live. */
export function baseArgsHash(args) {
  const keep = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-fsdev' || (args[i] === '-device' && /^virtio-9p-pci,/.test(args[i + 1] || ''))) { i++; continue; }
    keep.push(args[i]);
  }
  return argsHash(keep);
}

export function buildArgs(spec, ctx) {
  const { p, accel, fwCode, tpm } = ctx;
  const arch = spec.arch;
  const isArm = arch === 'aarch64';
  const isWin = spec.os === 'windows';
  // Windows 7 and XP have no drivers for q35's AHCI (XP), NVMe, xHCI or VirtIO, and won't
  // start from UEFI: they get an older PC (i440FX, BIOS, IDE, USB 1.1 tablet) instead
  const legacy = legacyWindows(spec);
  // Windows 95, 98 and Me are older still: one CPU, at most 512 MB (their disk cache fails with
  // much more), and only devices they know. Each unknown one opens their Add New Hardware wizard,
  // which wants the Windows CD, so they get no USB, VirtIO or guest agent devices at all
  const win9x = legacy === '9x';
  const cpus = win9x ? 1 : Math.max(1, Math.min(64, parseInt(spec.cpus, 10) || 2));
  const mem = Math.max(256, Math.min(win9x ? 512 : 262144, parseInt(spec.memoryMB, 10) || 2048));
  const a = [];
  // A literal comma in a QEMU option value is ",,". process= (the process name shown by ps)
  // is Linux-only: QEMU on macOS refuses to start with it.
  const vmName = String(spec.name || spec.id).replace(/,/g, ',,');
  a.push('-name', (ctx.platform || process.platform) === 'linux' ? `${vmName},process=vmm-${spec.id}` : vmName);
  const audio = audioDevice(spec);
  const g3d = ctx.gpu3d || null; // experimental 3D: { mode, display, hostmemMB }
  const inWindow = g3d?.display === 'window';
  // with sound on, x86 VMs also get the PC speaker (old games and BIOS beeps)
  const board = legacy ? 'pc' : 'q35';
  a.push('-machine', isArm ? 'virt' : audio ? `${board},pcspk-audiodev=snd0` : board);
  a.push('-accel', accel === 'tcg' ? 'tcg,thread=multi' : accel);
  // emulated: 'max' for current systems; a CPU of their own time for 7 (Nehalem) and XP
  // (32-bit Core Duo), whose kernels don't know today's CPU features. Same speed (TESTING.md)
  // Windows 7 and later also get Hyper-V hints (relaxed timing, virtual APIC, spinlock
  // yield), which save the emulated guest some work; XP doesn't know them
  const hv = isWin && legacy !== 'xp' && !win9x ? ',hv-relaxed,hv-vapic,hv-spinlocks=0x1fff' : '';
  // 9x: a Pentium III even with a hypervisor (it can't start on today's CPUs), without an APIC:
  // it doesn't use one, and after a restart a leftover APIC setting blocks the timer interrupt,
  // which hangs Windows at its logo (TESTING.md)
  if (win9x) a.push('-cpu', 'pentium3,-apic');
  else a.push('-cpu', accel !== 'tcg' ? 'host' : (legacy === 'xp' ? 'coreduo' : legacy ? 'Nehalem' : 'max') + hv);
  a.push('-smp', String(cpus), '-m', String(mem));
  a.push('-pidfile', p.pid, '-qmp', `unix:${p.qmp},server=on,wait=off`);
  // Sound goes to the "none" backend (no speakers on the host) and is captured by the VNC
  // server, which streams it to the browser console (see audio.js).
  // In a window on the Mac's screen there's no browser console, so sound plays on the Mac.
  if (audio) a.push('-audiodev', inWindow ? `${ctx.platform === 'darwin' ? 'coreaudio' : 'none'},id=snd0` : 'none,id=snd0');
  if (inWindow) {
    // A GL window gives VNC no picture at all, so there's no VNC server; QEMU runs in the
    // foreground of a detached process (Cocoa can't survive -daemonize's fork).
    a.push('-display', gpuDisplay(g3d, ctx.platform), '-monitor', 'none', '-serial', `file:${p.serial}`);
  } else {
    a.push('-display', g3d ? gpuDisplay(g3d, ctx.platform) : 'none', '-vnc', `unix:${p.vnc}${audio ? ',audiodev=snd0' : ''}`, '-monitor', 'none', '-serial', `file:${p.serial}`);
    a.push('-daemonize');
  }

  if (isArm || spec.firmware === 'uefi') {
    a.push('-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${fwCode}`);
    a.push('-drive', `if=pflash,format=raw,unit=1,file=${p.vars}`);
  }
  if (isWin) a.push('-rtc', 'base=localtime');
  // firmware boot menu (Esc / F12 at start), like VirtualBox and VMware
  if (spec.bootMenu) a.push('-boot', 'menu=on,splash-time=5000');

  // input: USB tablet gives an absolute pointer, which is what a web console needs
  // 15 USB2 + 15 USB3 ports (default is 4 each), so passed-through devices have room
  if (!win9x) a.push('-device', 'qemu-xhci,id=xhci,p2=15,p3=15');
  // 7 and XP have no USB 3 driver: the tablet goes on a USB 1.1 controller, the keyboard is PS/2
  // 9x gets the board's PS/2 mouse and keyboard only
  if (win9x) { /* nothing to add */ }
  else if (legacy) a.push('-device', 'piix3-usb-uhci,id=uhci', '-device', 'usb-tablet,bus=uhci.0');
  else a.push('-device', 'usb-kbd,bus=xhci.0', '-device', 'usb-tablet,bus=xhci.0');
  // USB devices that attach whenever the VM starts (QEMU waits for them if unplugged)
  if (!win9x) a.push(...persistentUsbArgs(spec.usb));

  // display
  // 9x has a Cirrus driver of its own. An imported disk gets Standard VGA instead (web/src/server.js
  // sets it), which works with the generic VESA driver such disks often have. No EDID: the
  // monitor it describes would be one more "new hardware"
  const display = g3d ? 'gl' : win9x ? (spec.display === 'std' ? 'vga9x' : 'cirrus') : spec.display || (isWin ? (isArm ? 'ramfb' : 'std') : 'virtio');
  const heads = monitorsOf(spec);
  if (display === 'gl') a.push('-device', gpuDevice(g3d, arch));
  else if (display === 'vga9x') a.push('-device', 'VGA,edid=off');
  else if (display === 'cirrus') a.push('-device', 'cirrus-vga');
  else if (display === 'ramfb') a.push('-device', 'ramfb');
  else if (display === 'std') a.push('-device', isArm ? 'bochs-display' : legacy === 'xp' ? 'cirrus-vga' : 'VGA'); // XP has a Cirrus driver, no Bochs one
  else if (heads > 1) {
    // several monitors: one VirtIO GPU with N outputs, and a VNC server for each extra output
    a.push('-device', `${isArm ? 'virtio-gpu-pci' : 'virtio-vga'},id=video0,max_outputs=${heads}${screenProps(spec)}`);
    for (let h = 1; h < heads; h++) a.push('-vnc', `unix:${monitorSock(p, h)},id=vnc${h},display=video0,head=${h}`);
  } else a.push('-device', `${isArm ? 'virtio-gpu-pci' : 'virtio-vga'}${screenProps(spec)}`);

  // sound card
  if (audio === 'hda') a.push('-device', 'intel-hda,id=snd', '-device', 'hda-output,bus=snd.0,audiodev=snd0');
  else if (audio === 'usb') a.push('-device', 'usb-audio,bus=xhci.0,audiodev=snd0');
  else if (audio === 'ac97') a.push('-device', 'AC97,audiodev=snd0');
  else if (audio === 'sb16') a.push('-device', 'sb16,audiodev=snd0');

  // disk
  const cdFirst = !!spec.bootFromCd && !!spec.iso && !spec.sourceImage;
  const diskIdx = cdFirst ? 1 : 0;
  const enc = ctx.keyFile ? `,encrypt.key-secret=${crypt.KEY_ID}` : '';
  if (ctx.keyFile) a.push('-object', `secret,id=${crypt.KEY_ID},file=${ctx.keyFile}`);
  a.push('-drive', `if=none,id=hd0,file=${p.disk},format=qcow2,discard=unmap,cache=writeback${enc}`);
  // IDE on 7 and older: the disk is the primary master, an extra disk the primary slave, the CDs
  // the secondary channel
  if (legacy && (spec.disks || []).length > 1) throw Object.assign(new Error(`${LEGACY_NAME[legacy]} VMs use IDE, which has room for one extra disk`), { status: 400 });
  if (legacy) {
    a.push('-device', `ide-hd,bus=ide.0,unit=0,drive=hd0,bootindex=${diskIdx}`);
  } else if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') {
    a.push('-device', `nvme,drive=hd0,serial=vmm${spec.id},bootindex=${diskIdx}`);
  } else {
    a.push('-device', `virtio-blk-pci,drive=hd0,bootindex=${diskIdx}`);
  }
  // extra disks, on the same kind of controller as the boot disk
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const drive = `hd-${d.id}`;
    a.push('-drive', `if=none,id=${drive},file=${extraDiskFile(spec.id, d.id)},format=qcow2,discard=unmap,cache=writeback${enc}`);
    if (legacy) a.push('-device', `ide-hd,bus=ide.0,unit=1,drive=${drive}`);
    else if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') a.push('-device', `nvme,drive=${drive},serial=vmm${spec.id}${d.id}`);
    else a.push('-device', `virtio-blk-pci,drive=${drive}`);
  }

  // CD-ROMs. The installer (cd0) and extra (cd1) drives always exist, empty if no disc is in
  // them, so discs can be changed or ejected while the VM runs. cd2 is the cloud-init disc.
  const cdBus = legacy ? 'ide' : spec.cdBus || (isWin ? 'usb' : isArm ? 'scsi' : 'ide');
  const cds = [
    { file: spec.iso ? dataPath(spec.iso) : null, boot: cdFirst ? 0 : 2 },
    { file: spec.extraIso ? dataPath(spec.extraIso) : null, boot: null },
  ];
  if (fs.existsSync(p.seed)) cds.push({ file: p.seed, boot: null });
  if (ctx.driversIso) cds.push({ file: ctx.driversIso, boot: null }); // VirtIO drivers for Windows Setup
  if (cdBus === 'scsi') a.push('-device', 'virtio-scsi-pci,id=scsi0');
  cds.forEach((cd, i) => {
    if (cd.file && !fs.existsSync(cd.file)) throw new Error(`ISO not found: ${path.basename(cd.file)}`);
    a.push('-drive', `if=none,id=cd${i},media=cdrom,readonly=on${cd.file ? `,file=${cd.file.replace(/,/g, ',,')}` : ''}`);
    const bi = cd.boot == null ? '' : `,bootindex=${cd.boot}`;
    if (cdBus === 'usb') a.push('-device', `usb-storage,bus=xhci.0,drive=cd${i},removable=on${bi}`);
    else if (cdBus === 'scsi') a.push('-device', `scsi-cd,bus=scsi0.0,drive=cd${i}${bi}`);
    else if (legacy) {
      if (i > 1) throw new Error(`${LEGACY_NAME[legacy]} VMs have room for two CDs`);
      a.push('-device', `ide-cd,bus=ide.1,unit=${i},drive=cd${i}${bi}`);
    } else a.push('-device', `ide-cd,bus=ide.${i + 1},drive=cd${i}${bi}`);
  });

  // network cards with drivers in the box: e1000e for 10/11, e1000 for 7, RTL8139 for XP,
  // AMD PCnet for 9x
  const defaultNic = win9x ? 'pcnet' : legacy === 'xp' ? 'rtl8139' : legacy ? 'e1000' : isWin && !isArm ? 'e1000e' : 'virtio-net-pci';
  // network: NAT with port forwards, or bridged onto the LAN
  const netw = ctx.net || qemuNetwork(spec, forwardsString(spec));
  if (netw.netdev) {
    a.push('-netdev', netw.netdev);
    const nic = spec.nic || defaultNic;
    a.push('-device', `${nic},netdev=net0,mac=${macFor(spec.id)}`);
  } else if (!(spec.nics || []).length) {
    a.push('-nic', 'none'); // no network card at all
  }
  // more network cards (up to 3), each with its own mode, like VirtualBox's adapters 2-4
  const extra = ctx.extraNets || extraNetworks(spec);
  extra.forEach((n, i) => {
    if (!n.netdev) return;
    a.push('-netdev', n.netdev);
    const model = NIC_MODELS.includes(spec.nics[i].model) ? spec.nics[i].model : (spec.nic || defaultNic);
    a.push('-device', `${model},netdev=net${i + 1},mac=${macFor(`${spec.id}:${i + 1}`)}`);
  });

  if (win9x) return a; // no guest agent, clipboard, shared folders, TPM or VirtIO for 9x
  // QEMU guest agent channel (used to read the VM's IP address when the agent is installed)
  a.push('-device', 'virtio-serial-pci,id=vser0', '-chardev', `socket,id=qga0,path=${p.qga},server=on,wait=off`,
    '-device', 'virtserialport,bus=vser0.0,chardev=qga0,name=org.qemu.guest_agent.0');

  // Shared clipboard: QEMU's built-in SPICE agent endpoint. The guest's spice-vdagent (Windows:
  // virtio-win guest tools) syncs its clipboard with QEMU, which relays it to the VNC console.
  if (ctx.vdagent && spec.clipboard !== false) {
    a.push('-chardev', 'qemu-vdagent,id=vdagent0,clipboard=on,mouse=off',
      '-device', 'virtserialport,bus=vser0.0,chardev=vdagent0,name=com.redhat.spice.0');
  }

  // Shared folders (9p / virtio). Linux mounts them with: mount -t 9p -o trans=virtio <tag> <dir>
  // Each share keeps its own PCI slot (0x17 + its slot number), so adding or removing one
  // doesn't move any other device: that is what lets a running VM change them (sharesLive)
  const slots = shareSlots(spec.shares);
  // a folder removed while the VM ran: QEMU can't drop its device until the VM restarts (the
  // saved memory has a place for it), so until then it points at an empty, read-only folder
  for (const g of ctx.ghostShares || []) {
    if (!slots.some((x) => x.slot === g.slot)) slots.push({ sh: { tag: g.tag, path: ctx.emptyShare, readonly: true }, slot: g.slot });
  }
  slots.sort((x, y) => x.slot - y.slot);
  for (const { sh, slot } of slots) {
    const hostPath = String(sh.path).replace(/,/g, ',,'); // QEMU option syntax: a literal comma is ",,"
    a.push('-fsdev', `local,id=fs${slot},path=${hostPath},security_model=mapped-xattr${sh.readonly ? ',readonly=on' : ''}`,
      '-device', `virtio-9p-pci,id=share${slot},fsdev=fs${slot},mount_tag=${sh.tag},addr=0x${(SHARE_SLOT0 + slot).toString(16)}`);
  }

  if (tpm) {
    a.push('-chardev', `socket,id=chrtpm,path=${p.tpmSock}`, '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm');
    a.push('-device', `${ctx.tpmDevice || (isArm ? 'tpm-tis-device' : 'tpm-tis')},tpmdev=tpm0`);
  }
  a.push('-device', isArm ? 'virtio-rng-pci' : 'virtio-rng-pci');
  return a;
}

export async function start(spec, { paused = false, incoming = null, shareChange = false } = {}) {
  const p = paths(spec.id);
  if (status(spec.id).running) return { ok: true, already: true };
  // an isolated VM starts locked down, whatever its saved settings say (see isolation.js)
  if (spec.isolated) {
    if (shareChange) throw Object.assign(new Error("This VM is isolated, so it can't have shared folders."), { status: 409 });
    spec = isolation.lockDown(spec);
  }
  const g3d = gpu3dOf(spec);
  let bin = which(BIN[spec.arch]);
  if (g3d) {
    const info = gpu3dInfo(spec.arch);
    if (!info.available) throw Object.assign(new Error(`3D acceleration isn't available: ${info.reason}`), { status: 409 });
    if (!info.modes.includes(g3d.mode)) throw Object.assign(new Error(`This QEMU doesn't support the "${g3d.mode}" 3D mode (it has: ${info.modes.join(', ')}). Update it with ./runner/scripts/enable-3d-macos.sh.`), { status: 409 });
    if (!info.displays.includes(g3d.display)) throw Object.assign(new Error(g3d.display === 'window' ? 'Showing a VM in a window needs a Mac (Cocoa display).' : "This host can't render 3D off-screen for the browser console; choose the window display."), { status: 409 });
    bin = info.bin;
  }
  if (!bin) throw new Error(`${BIN[spec.arch]} not found. Install QEMU (brew install qemu).`);
  // installing from a disc made for the other kind of CPU ends in the UEFI shell: say so
  if (spec.iso && spec.bootFromCd && !spec.sourceImage) {
    const isoArch = isoEfiArch(dataPath(spec.iso));
    if (isoArch && isoArch !== 'both' && isoArch !== spec.arch) {
      const fresh = await (async () => { try { return JSON.parse((await run(which('qemu-img'), ['info', '-U', '--output=json', paths(spec.id).disk])).stdout)['actual-size'] < 200 * 1024 * 1024; } catch { return true; } })();
      if (fresh) {
        const name = path.basename(spec.iso);
        const want = spec.arch === 'aarch64' ? 'ARM64' : 'x64 (Intel/AMD)';
        throw Object.assign(new Error(`${name} is an installer for ${isoArch === 'aarch64' ? 'ARM64' : 'x64 (Intel/AMD)'} PCs, but this VM is ${want}, so its firmware can't start it and you'd end up in the UEFI shell. Choose an ${want} ISO as the installer in Settings${spec.os === 'windows' && spec.arch === 'aarch64' ? ' (Windows 11 for ARM64 is at microsoft.com/software-download/windows11arm64)' : ''}, or untick "Boot from the installer ISO".`), { status: 409 });
      }
    }
  }
  const encrypted = crypt.isEncrypted(spec.id);
  const password = encrypted ? crypt.passwordFor(spec.id) : null; // 423 when locked
  await prepare(spec);
  if (p.sockDir !== p.dir) fs.mkdirSync(p.sockDir, { recursive: true, mode: 0o700 });

  let fwCode = null;
  if (spec.arch === 'aarch64' || spec.firmware === 'uefi') {
    const secure = secureBootOf(spec) ? secureFirmware(spec.arch) : null;
    if (secure) {
      ensureVars(p, secure, 'secure');
      fwCode = secure.code;
    } else {
      const fw = findFirmware(spec.arch, bin);
      if (!fw) throw new Error(`UEFI firmware for ${spec.arch} not found (set VMM_FIRMWARE_DIR)`);
      ensureVars(p, fw, 'standard');
      const padded = path.join(p.dir, 'efi-code.fd');
      fwCode = fs.existsSync(padded) ? padded : fw.code;
    }
  }
  const accel = accelFor(spec.arch);
  let tpm = false;
  let tpmDevice = null;
  let tpmWarning = null;
  if (spec.tpm) {
    // Apple's hypervisor rejects the ARM TIS TPM's 1 KiB PPI memory region (QEMU aborts with
    // HV_BAD_ARGUMENT, qemu-project/qemu#4663). Turning PPI off avoids it; the TPM itself works.
    if (spec.arch === 'aarch64' && accel === 'hvf') {
      if (deviceSupported(bin, 'tpm-crb-device')) tpmDevice = 'tpm-crb-device';
      else if (!deviceHasProp(bin, 'tpm-tis-device', 'ppi')) tpmDevice = 'tpm-tis-device';
      else if (deviceSupported(bin, 'tpm-tis-device')) tpmDevice = 'tpm-tis-device,ppi=off';
      else tpmWarning = "This QEMU can't give ARM VMs a TPM on a Mac (update QEMU with brew upgrade qemu), so the VM started without one. Windows setup: press Shift+F10 and run reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1.";
    }
    if (!tpmWarning) tpm = await startTpm(p, password);
  }

  for (const f of [p.vnc, p.qmp, p.pid, p.qga, p.paused, p.linkDown, monitorSock(p, 1), monitorSock(p, 2), monitorSock(p, 3)]) try { fs.unlinkSync(f); } catch {}
  const netw = qemuNetwork(spec, forwardsString(spec));
  const extraNets = extraNetworks(spec);
  const wraps = [netw, ...extraNets].filter((n) => n.wrap);
  if (wraps.length > 1) throw Object.assign(new Error('On a Mac, only one network card per VM can be bridged'), { status: 400 });
  if (!netw.wrap && wraps.length) netw.wrap = wraps[0].wrap;
  for (const n of [netw, ...extraNets]) if (n.hub) await internalHub(n.hub);
  for (const sh of spec.shares || []) checkSharePath(sh.path);
  const keyFile = path.join(p.dir, '.unlock-key');
  // Windows installer: a disc with the VirtIO drivers where Setup finds them by itself
  let drivers = {};
  if (!fs.existsSync(p.state) && !incoming) drivers = await windowsDriversDisc(spec, p.dir).catch((e) => ({ warning: `Couldn't prepare the VirtIO drivers for Windows Setup: ${e.message}` }));
  else if (spec.os === 'windows' && spec.iso && spec.bootFromCd !== false && fs.existsSync(path.join(p.dir, 'win-drivers.iso'))) drivers = { file: path.join(p.dir, 'win-drivers.iso') }; // same devices as when it was saved
  // shared folders removed while the VM ran stay as empty devices until it really restarts
  const ghostShares = !spec.isolated && (fs.existsSync(p.state) || shareChange) ? removedShares(spec.id) : [];
  if (!fs.existsSync(p.state) && !shareChange) setRemovedShares(spec.id, []);
  const emptyShare = path.join(p.dir, 'removed-share');
  if (ghostShares.length) fs.mkdirSync(emptyShare, { recursive: true, mode: 0o500 });
  const args = buildArgs(spec, { p, accel, ghostShares, emptyShare, fwCode, tpm, tpmDevice, driversIso: drivers.file || null, net: netw, extraNets, vdagent: vdagentSupported(bin), gpu3d: g3d, platform: process.platform, keyFile: encrypted ? keyFile : null });
  if (spec.isolated) isolation.checkArgs(args);
  isolation.mark(p.dir, !!spec.isolated);
  // Suspended earlier: load the saved memory instead of booting. The hardware must be exactly
  // what it was when the VM was suspended, or QEMU can't load the state.
  const resuming = fs.existsSync(p.state);
  if (resuming) {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(p.stateInfo, 'utf8')); } catch {}
    // a live shared-folder change (sharesLive) may differ in its shared folders only
    const same = shareChange ? saved?.baseHash && saved.baseHash === baseArgsHash(args) : saved?.argsHash === argsHash(args);
    if (!saved || !same || saved.bin !== path.basename(bin)) {
      throw Object.assign(new Error("This VM's settings changed since it was suspended, so its saved state can't be loaded. Discard the saved state to start it fresh."), { status: 409 });
    }
    args.push('-incoming', `file:${p.state}`);
  } else if (incoming) {
    // live migration target: wait for the VM's memory and state to arrive (TLS, one-time key)
    args.push('-object', `tls-creds-psk,id=vmmtls,endpoint=server,dir=${incoming.tlsDir}`, '-incoming', 'defer');
  } else if (paused) {
    args.push('-S'); // CPUs stay stopped until told to run (used to load a snapshot first)
  }
  const env = { ...process.env, ...(g3d ? gpuEnv(g3d) : {}) };
  // -daemonize forks without exec. On macOS, Hypervisor.framework later sets up Objective-C
  // classes in that child (saving the GIC state when suspending), and the Objective-C runtime
  // kills a forked child that does that. QEMU never relies on what the check protects.
  if (process.platform === 'darwin') env.OBJC_DISABLE_INITIALIZE_FORK_SAFETY = 'YES';
  const inWindow = g3d?.display === 'window';
  let cmd = netw.wrap ? [...netw.wrap, bin, ...args] : [bin, ...args];
  // Saved USB devices + USB capture enabled: start through the root wrapper so QEMU can take
  // the devices from macOS, then run as this user (see scripts/vmm-qemu-capture).
  let usbCapture = false;
  let warning = [tpmWarning, drivers.warning].filter(Boolean).join(' ') || null;
  if ((spec.usb || []).length && usbCaptureInfo().enabled) {
    if (netw.wrap) warning = "USB capture doesn't work together with bridged networking yet, so devices macOS is using stay with the Mac.";
    else if (inWindow) warning = "USB capture doesn't work with the window display yet (use the browser display), so devices macOS is using stay with the Mac.";
    // the wrapper only accepts a real folder (not the link to another drive) and gives back only its files
    else if (fs.lstatSync(p.dir).isSymbolicLink()) warning = "USB capture doesn't work for VMs kept on another drive or folder yet, so devices macOS is using stay with the Mac.";
    else {
      // sudo drops the environment, so the Vulkan driver path goes to the wrapper explicitly
      const icd = env.VK_DRIVER_FILES ? ['--vk-icd', env.VK_DRIVER_FILES] : [];
      cmd = ['sudo', '-n', CAPTURE_HELPER, ...icd, path.resolve(p.dir), path.resolve(bin), ...args];
      usbCapture = true;
    }
  }
  const plainArgs = args.filter((x, i) => !(x === '-incoming' || args[i - 1] === '-incoming' || x === '-S' || /^tls-creds-psk,/.test(x) || (x === '-object' && /^tls-creds-psk,/.test(args[i + 1] || ''))));
  fs.writeFileSync(p.stateInfo + '.next', JSON.stringify({ argsHash: argsHash(plainArgs), baseHash: baseArgsHash(plainArgs), bin: path.basename(bin) }));
  fs.writeFileSync(path.join(p.dir, 'last-command.txt'), cmd.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ') + '\n');
  fs.writeFileSync(p.net, JSON.stringify({ mode: ['bridged', 'internal', 'none'].includes(spec.network?.mode) ? spec.network.mode : 'nat', iface: spec.network?.iface || null, rdp: rdpPort(spec) }));
  forgetIp(spec.id);
  // the password reaches QEMU through a 0600 file that's deleted once QEMU has opened the disks
  if (encrypted) fs.writeFileSync(keyFile, password, { mode: 0o600 });
  try {
    if (inWindow) await startDetached(cmd, { cwd: p.dir, env, p });
    else await run(cmd[0], cmd.slice(1), { cwd: p.dir, env });
  } catch (e) {
    throw new Error(e.message.replace(/\s+/g, ' ').slice(0, 800));
  } finally {
    if (encrypted) fs.rmSync(keyFile, { force: true });
  }
  if (resuming) await finishResume(p);
  if (!resuming && !paused && !incoming) pressBootKey(spec).catch(() => {});
  const cpu = applyCpuLimits(spec);
  if (cpu.warning && !warning) warning = cpu.warning;
  // "Allow Remote Desktop from my network": opened through the monitor, not the command line, so
  // the Mac's address (which DHCP can change) never changes the VM's saved-state checks
  if (spec.rdp?.lan && rdpPort(spec) && !incoming) {
    try { await setRdpLan(spec.id, true); } catch (e) { if (!warning) warning = `Remote Desktop from your network isn't open: ${e.message}`; }
  }
  return { ok: true, accel, tpm, usbCapture, ...(resuming ? { resumed: true } : {}), ...(g3d ? { gpu3d: g3d } : {}), ...(warning ? { warning } : {}) };
}

/**
 * Start QEMU without -daemonize (window display): a detached process with its output in
 * qemu-window.log. Ready once QMP is listening; if QEMU exits first, its error is reported.
 */
async function startDetached(cmd, { cwd, env, p }) {
  const logFile = path.join(p.dir, 'qemu-window.log');
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(cmd[0], cmd.slice(1), { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  child.on('error', (e) => (exited = { code: -1, error: e.message }));
  child.unref();
  for (let i = 0; i < 150; i++) {
    if (exited) {
      const out = (() => { try { return fs.readFileSync(logFile, 'utf8').trim(); } catch { return ''; } })();
      throw new Error(`${path.basename(cmd[0])} failed: ${exited.error || out || `exit code ${exited.code}`}`);
    }
    if (fs.existsSync(p.qmp) && pidAlive(readPid(p.pid))) return;
    await sleep(100);
  }
  throw new Error('QEMU did not start within 15 seconds (see qemu-window.log in the VM folder)');
}

export function status(id) {
  const p = paths(id);
  const pid = readPid(p.pid);
  const running = pidAlive(pid);
  let ip = null;
  let network = 'nat';
  if (running) {
    try {
      const n = JSON.parse(fs.readFileSync(p.net, 'utf8'));
      network = n.mode;
      if (n.mode === 'bridged') ip = bridgedIp(id, { qgaSock: p.qga, iface: process.platform === 'darwin' ? n.iface : n.iface });
    } catch {}
  }
  const loc = vmLocation(id);
  return { running, pid: running ? pid : null, consoleReady: running && fs.existsSync(p.vnc), network, ip, mac: macFor(id),
    paused: running && fs.existsSync(p.paused), suspended: !running && fs.existsSync(p.state),
    cableConnected: !(running && fs.existsSync(p.linkDown)),
    cpuCap: running ? cpulimit.capOf(id) : null,
    ...(() => { try { return { encryption: crypt.info(id) }; } catch { return {}; } })(),
    location: loc ? { path: loc.path, external: loc.external, available: loc.available } : null };
}

export async function stop(id, { force = false } = {}) {
  const p = paths(id);
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
  cpulimit.release(id); // a VM held in SIGSTOP can't shut down
  if (force) {
    try { await qmp(p.qmp, 'quit'); } catch {}
    // QEMU can take a moment to tear down (a GL window, for example); don't leave it hanging
    for (let i = 0; i < 30 && pidAlive(st.pid); i++) await sleep(100);
    if (pidAlive(st.pid)) try { process.kill(st.pid, 'SIGKILL'); } catch {}
  } else {
    // a paused guest can't react to the power button
    if (fs.existsSync(p.paused)) await resume(id);
    await qmp(p.qmp, 'system_powerdown');
  }
  return { ok: true };
}

// ---------- pause / resume / suspend ----------
export async function pause(id) {
  const p = paths(id);
  if (!status(id).running) throw Object.assign(new Error('The VM is not running'), { status: 409 });
  await qmp(p.qmp, 'stop');
  fs.writeFileSync(p.paused, '');
  return { ok: true };
}

export async function resume(id) {
  const p = paths(id);
  if (!status(id).running) throw Object.assign(new Error('The VM is not running'), { status: 409 });
  await qmp(p.qmp, 'cont');
  fs.rmSync(p.paused, { force: true });
  return { ok: true };
}

// Which disc is in a CD drive can change while the VM runs, and with it the boot order (a VM
// with a disc in the installer drive boots from it). Neither is part of the saved state.
export const argsHash = (args) => crypto.createHash('sha256')
  .update(JSON.stringify(args.map((x) => (/^if=none,id=cd[01],media=cdrom/.test(x) ? x.replace(/,file=.*$/, '') : x).replace(/,bootindex=\d+/, ''))))
  .digest('hex');

/**
 * Suspend to disk: save the VM's memory and device state to suspend-state.bin and quit QEMU.
 * The next start loads it and the guest carries on where it was.
 */
export async function suspend(id) {
  const p = paths(id);
  const st = status(id);
  if (!st.running) throw Object.assign(new Error('The VM is not running'), { status: 409 });
  let cmd = '';
  try { cmd = fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8'); } catch {}
  if (/-display (cocoa|sdl|gtk|egl-headless)/.test(cmd)) {
    throw Object.assign(new Error("VMs with 3D acceleration can't be suspended. Shut it down instead."), { status: 409 });
  }
  if (crypt.isEncrypted(id)) throw err409("Encrypted VMs can't be suspended, because their memory would be saved to disk unencrypted. Shut it down instead.");
  const info = JSON.parse(fs.readFileSync(p.stateInfo + '.next', 'utf8'));
  const tmp = p.state + '.partial';
  fs.rmSync(tmp, { force: true });
  const s = await QmpSession.open(p.qmp);
  try {
    await s.cmd('stop');
    try {
      await s.cmd('migrate', { uri: `file:${tmp}` });
      for (let i = 0; ; i++) {
        const m = await s.cmd('query-migrate');
        if (m.status === 'completed') break;
        if (m.status === 'failed' || m.status === 'cancelled') throw new Error(m['error-desc'] || `saving failed (${m.status})`);
        if (i > 3000) throw new Error('saving the VM took longer than 5 minutes');
        await sleep(100);
      }
    } catch (e) {
      // couldn't save: keep the VM running as it was
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(p.paused)) await s.cmd('cont').catch(() => {});
      let why = e.message;
      if (/vdagent/i.test(why)) why = "this QEMU can't save the shared clipboard channel (QEMU 10.1 or newer can). Update QEMU, or turn off Shared clipboard under Advanced hardware";
      else if (/virtfs|9p/i.test(why)) why = 'a shared folder is mounted in the VM. Unmount it in the guest first';
      throw Object.assign(new Error(`Couldn't suspend the VM: ${why}. It's still running.`), { status: 409 });
    }
    fs.renameSync(tmp, p.state);
    fs.writeFileSync(p.stateInfo, JSON.stringify({ ...info, suspendedAt: new Date().toISOString() }));
    await s.cmd('quit').catch(() => {});
  } finally {
    s.close();
  }
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(100);
  if (pidAlive(st.pid)) try { process.kill(st.pid, 'SIGKILL'); } catch {}
  fs.rmSync(p.paused, { force: true });
  return { ok: true, bytes: fs.statSync(p.state).size };
}

/** After QEMU has loaded a saved state: start the guest and drop the state file. */
async function finishResume(p) {
  let loaded = false;
  for (let i = 0; i < 600; i++) {
    const st = await qmp(p.qmp, 'query-status').catch(() => null);
    if (st && st.status !== 'inmigrate') {
      if (st.status === 'paused' || st.status === 'prelaunch' || st.status === 'postmigrate') await qmp(p.qmp, 'cont');
      loaded = true;
      break;
    }
    const m = await qmp(p.qmp, 'query-migrate').catch(() => null);
    if (m?.status === 'failed') throw new Error(`Couldn't load the saved state: ${m['error-desc'] || 'failed'}`);
    // QEMU quit while loading (it rejected the state): keep the saved state for another try
    if (!st && i > 20 && !pidAlive(readPid(p.pid))) throw new Error("QEMU stopped while loading the saved state. It's kept, so nothing is lost.");
    await sleep(100);
  }
  if (!loaded) throw new Error("The saved state didn't load in time. It's kept, so nothing is lost.");
  discardState(p);
}

function discardState(p) {
  fs.rmSync(p.state, { force: true });
  fs.rmSync(p.stateInfo, { force: true });
}

/** Throw away a suspended VM's saved memory; the next start boots it fresh. */
export function discardSuspend(id) {
  if (status(id).running) throw Object.assign(new Error('The VM is running'), { status: 409 });
  discardState(paths(id));
  return { ok: true };
}

// ---------- removable media (live) ----------
/** Put a disc in a CD drive of a running VM, or eject it (file = null). slot 0 = installer, 1 = extra. */
export async function changeMedia(id, slot, iso) {
  const p = paths(id);
  if (!status(id).running) return { ok: true, live: false };
  const drive = `cd${slot === 1 ? 1 : 0}`;
  const s = await QmpSession.open(p.qmp);
  try {
    const block = (await s.cmd('query-block')).find((b) => b.device === drive);
    if (!block) {
      throw Object.assign(new Error('This VM was started before StackMini could change discs while running. Shut it down and start it again once, or change the disc while it is off.'), { status: 409 });
    }
    if (iso) {
      const file = dataPath(iso);
      if (!fs.existsSync(file)) throw Object.assign(new Error(`ISO not found: ${path.basename(file)}`), { status: 404 });
      await s.cmd('blockdev-change-medium', { device: drive, filename: file, format: 'raw', 'read-only-mode': 'read-only' });
    } else {
      // force: the guest may have locked the tray
      await s.cmd('eject', { device: drive, force: true });
    }
  } finally {
    s.close();
  }
  return { ok: true, live: true };
}

export async function reset(id) {
  await qmp(paths(id).qmp, 'system_reset');
  return { ok: true };
}

/** Deletes a VM: into Recently deleted with { trash: { entry } }, else for good. */
export async function remove(id, { trash = null } = {}) {
  const p = paths(id);
  crypt.forget(id);
  await stop(id, { force: true }).catch(() => {});
  const tp = readPid(p.tpmPid);
  if (pidAlive(tp)) try { process.kill(tp, 'SIGTERM'); } catch {}
  for (let i = 0; i < 20 && status(id).running; i++) await sleep(100);
  // the socket folder of a VM on another drive (see sockDir); a restored VM makes a new one
  if (p.sockDir !== p.dir) fs.rmSync(p.sockDir, { recursive: true, force: true });
  if (trash) return { ok: true, trash: moveToTrash(id, { entry: trash.entry || null }) };
  removeVmDir(id);
  return { ok: true };
}

export function consoleTarget(id, { head = 0 } = {}) {
  const p = paths(id);
  const h = Math.max(0, Math.min(3, parseInt(head, 10) || 0));
  return { path: h ? monitorSock(p, h) : p.vnc };
}

export function log(id) {
  const p = paths(id);
  return {
    command: tailFile(path.join(p.dir, 'last-command.txt'), 8192),
    serial: tailFile(p.serial, 32 * 1024),
  };
}

// ---------- snapshots (stored inside the qcow2 disks; UEFI vars saved alongside) ----------
// Taken while the VM is shut down, a snapshot holds the disks. Taken while it runs (a "live"
// snapshot, like VirtualBox and VMware), it also holds the VM's memory and device state, and
// restoring it puts the VM back exactly where it was, running.
const SNAP_RE = /^[\w.\-]{1,40}$/;

export async function listSnapshots(id) {
  const p = paths(id);
  if (!fs.existsSync(p.disk)) return [];
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', p.disk]);
  return (JSON.parse(stdout).snapshots || []).map((s) => ({
    name: s.name,
    created: new Date(s['date-sec'] * 1000).toISOString(),
    live: (s['vm-state-size'] || 0) > 0,
    memoryBytes: s['vm-state-size'] || 0,
  }));
}

async function diskSnapshots(file) {
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', file]);
  return (JSON.parse(stdout).snapshots || []).map((x) => x.name);
}

function requireStopped(id, what, { allowSuspended = false } = {}) {
  const st = status(id);
  if (st.running) throw Object.assign(new Error(`Shut the VM down before you ${what}`), { status: 409 });
  if (st.suspended && !allowSuspended) {
    throw Object.assign(new Error(`The VM is suspended. Start it and shut it down (or discard its saved state) before you ${what}`), { status: 409 });
  }
}

const err409 = (m) => Object.assign(new Error(m), { status: 409 });

/** The running VM's disks as QMP block nodes: [{ drive, node, file }] (boot disk first). */
async function diskNodes(s, id) {
  const blocks = await s.cmd('query-block');
  const files = new Map(allDisks(id).map((d) => [d.drive, d.file]));
  return blocks.filter((b) => files.has(b.device) && b.inserted?.['node-name'])
    .map((b) => ({ drive: b.device, node: b.inserted['node-name'], file: files.get(b.device) }))
    .sort((a, b) => (a.drive === 'hd0' ? -1 : b.drive === 'hd0' ? 1 : a.drive.localeCompare(b.drive)));
}

/** Run a QMP job (snapshot-save/load/delete) to the end. */
async function runJob(s, cmd, args, { timeoutMs = 30 * 60e3 } = {}) {
  const jobId = `vmm-${cmd}-${Date.now()}`;
  await s.cmd(cmd, { 'job-id': jobId, ...args });
  const until = Date.now() + timeoutMs;
  for (;;) {
    const j = (await s.cmd('query-jobs')).find((x) => x.id === jobId);
    if (!j) return;
    if (j.status === 'concluded' || j.status === 'null') {
      await s.cmd('job-dismiss', { id: jobId }).catch(() => {});
      if (j.error) throw new Error(j.error);
      return;
    }
    if (Date.now() > until) throw new Error(`${cmd} took too long`);
    await sleep(100);
  }
}

function friendlySaveError(e) {
  let why = e.message;
  if (/vdagent/i.test(why)) why = "this QEMU can't save the shared clipboard channel (QEMU 10.1 or newer can). Update QEMU, or turn off Shared clipboard under Advanced hardware";
  else if (/virtfs|9p/i.test(why)) why = 'a shared folder is mounted in the VM. Unmount it in the guest first';
  else if (/usb-host|host device/i.test(why)) why = 'a USB device from the host is attached. Detach it first';
  return why;
}

export async function createSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('Snapshot names: letters, numbers, . _ - (max 40)');
  const p = paths(id);
  const st = status(id);
  if (st.suspended) throw err409('The VM is suspended. Start it first, then take the snapshot');
  if ((await listSnapshots(id)).some((s) => s.name === name)) throw new Error('A snapshot with that name exists');
  if (st.running) {
    let cmd = '';
    try { cmd = fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8'); } catch {}
    if (/-display (cocoa|sdl|gtk|egl-headless)/.test(cmd)) throw err409("VMs with 3D acceleration can't take live snapshots. Shut it down and take the snapshot then.");
    // the memory would be saved unencrypted, and QEMU can't write it into an encrypted disk
    if (crypt.isEncrypted(id)) throw err409("Encrypted VMs can't take live snapshots (their memory would be saved unencrypted). Shut it down and take the snapshot then.");
    const s = await QmpSession.open(p.qmp);
    try {
      const nodes = await diskNodes(s, id);
      if (!nodes.length) throw new Error('no disks found');
      await runJob(s, 'snapshot-save', { tag: name, vmstate: nodes[0].node, devices: nodes.map((n) => n.node) });
    } catch (e) {
      throw err409(`Couldn't take a live snapshot: ${friendlySaveError(e)}. You can still take one while the VM is shut down.`);
    } finally {
      s.close();
    }
  } else {
    await crypt.withKey(id, async (k) => {
      for (const d of allDisks(id)) await run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), '-c', name, ...crypt.imgArgs(k, d.file)]);
    });
  }
  fs.mkdirSync(p.snapDir, { recursive: true });
  if (fs.existsSync(p.vars)) fs.copyFileSync(p.vars, path.join(p.snapDir, `${name}.vars.fd`));
  return { ok: true, live: st.running };
}

/**
 * Go back to a snapshot. A live snapshot is loaded into the running VM, or, with the VM shut
 * down, the VM is started (with the spec) and the snapshot loaded before it runs.
 */
export async function restoreSnapshot(id, name, { spec = null } = {}) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  const p = paths(id);
  const snap = (await listSnapshots(id)).find((x) => x.name === name);
  if (!snap) throw Object.assign(new Error('No such snapshot'), { status: 404 });
  const st = status(id);
  if (st.suspended) throw err409('The VM is suspended. Start it and shut it down (or discard its saved state) before you restore a snapshot');
  const vars = path.join(p.snapDir, `${name}.vars.fd`);
  if (st.running && !snap.live) throw err409('This snapshot was taken while the VM was shut down. Shut the VM down to restore it.');
  if (!st.running) {
    if (snap.live && spec) {
      if (fs.existsSync(vars)) fs.copyFileSync(vars, p.vars);
      const started = await start(spec, { paused: true });
      try {
        await loadLive(id, name);
      } catch (e) {
        await stop(id, { force: true }).catch(() => {});
        throw err409(`Couldn't load the snapshot's memory (${friendlySaveError(e)}). Its hardware may have changed since. The disks are unchanged.`);
      }
      return { ok: true, live: true, started: true, ...(started.warning ? { warning: started.warning } : {}) };
    }
    // disks added after the snapshot have no copy of it and keep their contents
    await crypt.withKey(id, async (k) => {
      for (const d of allDisks(id)) {
        if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
        await run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), '-a', name, ...crypt.imgArgs(k, d.file)]);
      }
    });
    if (fs.existsSync(vars)) fs.copyFileSync(vars, p.vars);
    return { ok: true, live: false };
  }
  // running: load memory and disks in place (the firmware's variables come back with memory)
  try {
    await loadLive(id, name);
  } catch (e) {
    throw err409(`Couldn't restore the snapshot: ${friendlySaveError(e)}`);
  }
  fs.rmSync(p.paused, { force: true });
  return { ok: true, live: true };
}

async function loadLive(id, name) {
  const p = paths(id);
  const s = await QmpSession.open(p.qmp);
  try {
    const nodes = [];
    for (const n of await diskNodes(s, id)) if ((await diskSnapshots(n.file)).includes(name)) nodes.push(n);
    if (!nodes.length || nodes[0].drive !== 'hd0') throw new Error('the boot disk has no copy of this snapshot');
    await runJob(s, 'snapshot-load', { tag: name, vmstate: nodes[0].node, devices: nodes.map((n) => n.node) });
    const q = await s.cmd('query-status');
    if (q.status !== 'running') await s.cmd('cont');
  } finally {
    s.close();
  }
}

export async function deleteSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  const p = paths(id);
  if (status(id).running) {
    const s = await QmpSession.open(p.qmp);
    try {
      const nodes = await diskNodes(s, id);
      await runJob(s, 'snapshot-delete', { tag: name, devices: nodes.map((n) => n.node) });
    } finally {
      s.close();
    }
  } else {
    requireStopped(id, 'delete a snapshot', { allowSuspended: true });
    await crypt.withKey(id, async (k) => {
      for (const d of allDisks(id)) {
        if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
        await run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), '-d', name, ...crypt.imgArgs(k, d.file)]);
      }
    });
  }
  fs.rmSync(path.join(p.snapDir, `${name}.vars.fd`), { force: true });
  return { ok: true };
}

// ---------- compact: give back the space of deleted files ----------
/** Rewrite each disk without its unused blocks. Disks with snapshots are skipped (they'd lose them). */
export async function compact(id) {
  requireStopped(id, 'compact its disks');
  return crypt.withKey(id, (k) => compactWith(id, k));
}

async function compactWith(id, k) {
  const img = which('qemu-img');
  const ko = k ? k.objects : [];
  const out = [];
  for (const d of allDisks(id)) {
    const before = fs.statSync(d.file).size;
    const info = JSON.parse((await run(img, ['info', '--output=json', d.file])).stdout);
    if ((info.snapshots || []).length) { out.push({ disk: d.diskId || 'boot', skipped: 'has snapshots', before, after: before }); continue; }
    const tmp = `${d.file}.compact`;
    const backing = info['backing-filename'];
    try {
      await run(img, ['convert', ...ko, '-O', 'qcow2', ...(k ? k.create : []), ...(backing ? ['-B', backing, '-F', info['backing-filename-format'] || 'qcow2'] : []), ...crypt.imgArgs(k, d.file), tmp]);
      fs.chmodSync(tmp, fs.statSync(d.file).mode & 0o777);
      fs.renameSync(tmp, d.file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    out.push({ disk: d.diskId || 'boot', before, after: fs.statSync(d.file).size });
  }
  const saved = out.reduce((t, x) => t + Math.max(0, x.before - x.after), 0);
  return { ok: true, disks: out, savedBytes: saved };
}

// ---------- network cable (live) ----------
/** Plug the VM's network cable in or pull it out, like VirtualBox's "Cable connected". */
export async function setLink(id, up) {
  const p = paths(id);
  if (!status(id).running) throw err409('The VM is not running');
  const s = await QmpSession.open(p.qmp);
  try {
    // the NIC's own name makes the guest see the cable change; net0 is the host side
    const info = await s.cmd('human-monitor-command', { 'command-line': 'info network' }).catch(() => '');
    const names = [...String(info).matchAll(/^[\s\\]*([\w.\-]+): index=\d+,type=/gm)].map((m) => m[1]).filter((n) => n !== 'hub0port0');
    if (!names.length) throw err409('This VM has no network card');
    for (const name of names) await s.cmd('set_link', { name, up: !!up }).catch(() => {});
  } finally {
    s.close();
  }
  if (up) fs.rmSync(p.linkDown, { force: true });
  else fs.writeFileSync(p.linkDown, '');
  return { ok: true, cableConnected: !!up };
}

// ---------- Remote Desktop from the home network (live) ----------
/**
 * Open or close a running VM's Remote Desktop forward on the Mac's LAN address, live through
 * QEMU's monitor. The loopback forward (127.0.0.1) always stays. Closing takes effect at once.
 * A VM that isn't running gets it at its next start (live: false).
 */
export async function setRdpLan(id, on) {
  const p = paths(id);
  let net = null;
  try { net = JSON.parse(fs.readFileSync(p.net, 'utf8')); } catch {}
  if (!status(id).running || !net?.rdp) return { ok: true, live: false, address: null };
  const hmp = (line) => qmp(p.qmp, 'human-monitor-command', { 'command-line': line }).then((o) => String(o || '').trim());
  if (net.rdpLan) {
    await hmp(lanForwardCommand('remove', net.rdpLan, net.rdp));
    net = { ...net, rdpLan: null };
    fs.writeFileSync(p.net, JSON.stringify(net));
  }
  if (!on) return { ok: true, live: true, address: null };
  const address = lanAddress();
  if (!address) throw err409('This Mac has no address on a home network (Wi-Fi or Ethernet) right now');
  const out = await hmp(lanForwardCommand('add', address, net.rdp));
  if (out) throw err409(`QEMU couldn't open ${address}:${net.rdp}: ${out.slice(0, 200)}`);
  fs.writeFileSync(p.net, JSON.stringify({ ...net, rdpLan: address }));
  return { ok: true, live: true, address, port: net.rdp };
}

// ---------- "Press any key to boot from CD or DVD" ----------
// Windows install media waits a few seconds for a key and otherwise falls through to the next
// boot option: on a new VM that's the empty disk, then the UEFI shell. Like VMware, press a key
// for the user while the installer disc boots on a VM whose disk is still empty. Stops as soon
// as the disc is being read in earnest (Windows Setup loading), so Setup itself never sees it.
const BOOT_KEY_WINDOW_MS = 90_000;
const SETUP_LOADING_BYTES = 24 * 1024 * 1024;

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

async function pressBootKey(spec) {
  if (spec.os !== 'windows' || !spec.iso || !spec.bootFromCd || spec.sourceImage) return;
  const p = paths(spec.id);
  // only before Windows is installed: later boots (the reboots during setup included) must
  // fall through to the disk
  let actual = Infinity;
  try { actual = JSON.parse((await run(which('qemu-img'), ['info', '-U', '--output=json', p.disk])).stdout)['actual-size']; } catch {}
  if (!(actual < 200 * 1024 * 1024)) return;
  const until = Date.now() + BOOT_KEY_WINDOW_MS;
  let s;
  try {
    s = await QmpSession.open(p.qmp);
    while (Date.now() < until && pidAlive(readPid(p.pid))) {
      const stats = await s.cmd('query-blockstats');
      const cd = stats.find((b) => b.device === 'cd0');
      if ((cd?.stats?.rd_bytes || 0) > SETUP_LOADING_BYTES) return;
      const st = await s.cmd('query-status');
      if (st.status === 'running') await s.cmd('send-key', { keys: [{ type: 'qcode', data: 'ret' }] });
      await sleep(700);
    }
  } finally {
    s?.close();
  }
}

// ---------- CPU limit ----------
// Execution cap (percent of each vCPU's time, 10-100) and low host priority. Applied at start
// and changeable while the VM runs.
function applyCpuLimits(spec) {
  const pid = readPid(paths(spec.id).pid);
  if (!pidAlive(pid)) return {};
  if (spec.cpuPriority === 'low') cpulimit.setLowPriority(pid);
  return cpulimit.setCap(spec.id, pid, spec.cpuCap || 100);
}

export function setCpuLimit(id, { cap, priority } = {}) {
  const st = status(id);
  if (!st.running) return { ok: true, running: false };
  const r = cpulimit.setCap(id, st.pid, cap || 100);
  // the OS only lets a normal user lower priority, so "normal" takes effect at the next start
  if (priority === 'low') cpulimit.setLowPriority(st.pid);
  return { ...r, running: true, ...(priority === 'normal' ? { note: 'Normal priority takes effect the next time the VM starts.' } : {}) };
}

/** Runner restarted: put caps back on running VMs. */
export function restoreCpuLimits() {
  let ids = [];
  try { ids = fs.readdirSync(dataPath('vms')); } catch {}
  cpulimit.restore(ids.map((id) => ({ id, pid: status(id).pid })).filter((x) => x.pid));
  // internal networks: their hubs live in the runner
  const cmds = [];
  for (const id of ids) {
    if (!status(id).running) continue;
    try { cmds.push(fs.readFileSync(path.join(paths(id).dir, 'last-command.txt'), 'utf8')); } catch {}
  }
  restoreInternalHubs(cmds);
}

// ---------- encryption ----------
async function requireNoSnapshots(id, what) {
  for (const d of allDisks(id)) {
    if ((await diskSnapshots(d.file)).length) throw err409(`Delete this VM's snapshots before you ${what} (they can't be carried over)`);
  }
}

function requireTpmStopped(p) {
  if (pidAlive(readPid(p.tpmPid))) throw err409('The VM\'s TPM is still running. Try again in a moment.');
}

/** Re-write every disk: plain -> encrypted (to = password) or encrypted -> plain (to = null). */
async function rewriteDisks(id, fromPw, toPw) {
  const img = which('qemu-img');
  const done = [];
  const from = fromPw ? crypt.secretFile(fromPw) : null;
  const to = toPw ? crypt.secretFile(toPw) : null;
  try {
    const kf = from ? crypt.imgKey(from.file, 'vmmfrom') : null;
    const kt = to ? crypt.imgKey(to.file, 'vmmto') : null;
    for (const d of allDisks(id)) {
      const tmp = `${d.file}.crypt`;
      fs.rmSync(tmp, { force: true });
      await run(img, ['convert', ...(kf ? kf.objects : []), ...(kt ? kt.objects : []), '-O', 'qcow2', ...(kt ? kt.create : []), ...crypt.imgArgs(kf, d.file), tmp]);
      done.push({ file: d.file, tmp });
    }
  } catch (e) {
    for (const x of done) fs.rmSync(x.tmp, { force: true });
    throw e;
  } finally {
    from?.remove();
    to?.remove();
  }
  for (const x of done) {
    fs.chmodSync(x.tmp, fs.statSync(x.file).mode & 0o777);
    fs.renameSync(x.tmp, x.file);
  }
}

/** Encrypt a shut-down VM's disks and TPM with `password`. */
export async function encrypt(id, password) {
  crypt.checkPassword(password);
  requireStopped(id, 'encrypt it');
  if (crypt.isEncrypted(id)) throw err409('This VM is already encrypted');
  const p = paths(id);
  requireTpmStopped(p);
  await requireNoSnapshots(id, 'encrypt it');
  fs.rmSync(p.snapDir, { recursive: true, force: true });
  await crypt.rekeyTpm(p.tpmDir, null, password);
  try {
    await rewriteDisks(id, null, password);
  } catch (e) {
    await crypt.rekeyTpm(p.tpmDir, password, null).catch(() => {});
    throw e;
  }
  crypt.markEncrypted(id, true);
  crypt.remember(id, password);
  return { ok: true, ...crypt.info(id) };
}

/** Remove the encryption (the VM must be unlocked or `password` given). */
export async function decrypt(id, password = null) {
  requireStopped(id, 'remove its encryption');
  if (!crypt.isEncrypted(id)) return { ok: true, encrypted: false };
  const p = paths(id);
  requireTpmStopped(p);
  if (password) await crypt.unlock(id, p.disk, password);
  const pw = crypt.passwordFor(id);
  await requireNoSnapshots(id, 'remove its encryption');
  await crypt.rekeyTpm(p.tpmDir, pw, null);
  try {
    await rewriteDisks(id, pw, null);
  } catch (e) {
    await crypt.rekeyTpm(p.tpmDir, null, pw).catch(() => {});
    throw e;
  }
  crypt.markEncrypted(id, false);
  crypt.forget(id);
  return { ok: true, encrypted: false, locked: false };
}

/** Change the password: adds the new key to every disk, then removes the old one. */
export async function changePassword(id, oldPw, newPw) {
  crypt.checkPassword(newPw);
  if (!crypt.isEncrypted(id)) throw err409('This VM is not encrypted');
  requireStopped(id, 'change its password', { allowSuspended: false });
  const p = paths(id);
  requireTpmStopped(p);
  if (!(await crypt.tryPassword(p.disk, oldPw || ''))) throw Object.assign(new Error('Wrong password'), { status: 403 });
  const img = which('qemu-img');
  const o = crypt.secretFile(oldPw);
  const n = crypt.secretFile(newPw);
  try {
    const ko = crypt.imgKey(o.file, 'vmmold');
    const kn = crypt.imgKey(n.file, 'vmmnew');
    for (const d of allDisks(id)) {
      await run(img, ['amend', ...ko.objects, ...kn.objects, '-o', 'encrypt.state=active,encrypt.new-secret=vmmnew', ...ko.open(d.file)]);
    }
    for (const d of allDisks(id)) {
      await run(img, ['amend', ...ko.objects, ...kn.objects, '-o', 'encrypt.state=inactive,encrypt.old-secret=vmmold', ...kn.open(d.file)]);
    }
  } finally {
    o.remove();
    n.remove();
  }
  await crypt.rekeyTpm(p.tpmDir, oldPw, newPw);
  crypt.remember(id, newPw);
  return { ok: true, ...crypt.info(id) };
}

export const unlock = (id, password) => crypt.unlock(id, paths(id).disk, password);
export const lock = (id) => crypt.lock(id);

// ---------- clone ----------
export async function clone(id, spec, { linked = false } = {}) {
  requireStopped(id, 'clone it', { allowSuspended: true });
  const src = paths(id);
  const dst = paths(spec.id);
  createVmDir(spec.id, { location: spec.location || null, name: spec.name });
  // The template's disk, as the clone's disk names it: relative while both are in the data
  // folder (so the whole data folder can move), absolute through <data>/vms otherwise.
  const plain = !vmLocation(id).external && !vmLocation(spec.id).external;
  const encrypted = crypt.isEncrypted(id);
  if (encrypted && linked) { removeVmDir(spec.id); throw err409("Encrypted VMs can't have linked clones. Make a full clone instead."); }
  const password = encrypted ? crypt.passwordFor(id) : null;
  const base = (f) => (plain ? `../${id}/${f}` : path.join(src.dir, f));
  try {
    if (linked) {
      // linked clone: a thin overlay on top of the template's (read-only) disk; instant and tiny
      await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base('disk.qcow2'), dst.disk]);
      const want = Math.max(1, parseInt(spec.diskGB, 10) || 0) * 1024 ** 3;
      if (want > (await virtualSize(dst.disk))) await run(which('qemu-img'), ['resize', dst.disk, `${spec.diskGB}G`]);
      for (const d of allDisks(id).filter((x) => x.diskId)) {
        await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base(`disk-${d.diskId}.qcow2`), extraDiskFile(spec.id, d.diskId)]);
      }
    } else {
      // convert (not cp) gives an independent, compacted disk without the source's snapshots
      // an encrypted VM's clone is encrypted with the same password
      await crypt.withKey(id, async (k) => {
        for (const d of allDisks(id)) {
          await run(which('qemu-img'), ['convert', ...(k ? k.objects : []), '-O', 'qcow2', ...(k ? k.create : []), ...crypt.imgArgs(k, d.file), d.diskId ? extraDiskFile(spec.id, d.diskId) : dst.disk]);
        }
      });
      if (encrypted) {
        crypt.markEncrypted(spec.id, true);
        crypt.remember(spec.id, password);
        if (fs.existsSync(src.tpmDir)) fs.cpSync(src.tpmDir, dst.tpmDir, { recursive: true, filter: (f) => !/\.(sock|pid|lock)$/.test(f) });
      }
    }
    if (fs.existsSync(src.vars)) fs.copyFileSync(src.vars, dst.vars);
    for (const f of ['efi-firmware.txt', 'efi-vars.standard.fd', 'efi-vars.secure.fd']) {
      if (fs.existsSync(path.join(src.dir, f))) fs.copyFileSync(path.join(src.dir, f), path.join(dst.dir, f));
    }
    const padded = path.join(src.dir, 'efi-code.fd');
    if (fs.existsSync(padded)) fs.copyFileSync(padded, path.join(dst.dir, 'efi-code.fd'));
    // new cloud-init instance-id => the clone regenerates SSH host keys, machine-id, hostname
    await prepare(spec, { regenerateSeed: true });
  } catch (e) {
    removeVmDir(spec.id);
    throw e;
  }
  return { ok: true };
}

// ---------- screenshot ----------
export async function screenshot(id) {
  const p = paths(id);
  if (!status(id).running) return null;
  try {
    const st = fs.statSync(p.screen);
    if (Date.now() - st.mtimeMs < 1500) return fs.readFileSync(p.screen);
  } catch {}
  await qmp(p.qmp, 'screendump', { filename: p.screen, format: 'png' });
  return fs.readFileSync(p.screen);
}

export function diskUsage(id) {
  let total = 0;
  for (const d of allDisks(id)) {
    try {
      const st = fs.statSync(d.file);
      total += st.blocks ? st.blocks * 512 : st.size;
    } catch {}
  }
  return total;
}

// ---------- templates: the base disk becomes read-only so linked clones stay valid ----------
export async function setTemplate(id, on) {
  requireStopped(id, on ? 'turn it into a template' : 'convert it back');
  if (on && crypt.isEncrypted(id)) throw err409("Encrypted VMs can't be templates (linked clones would need the template's password). Remove the encryption first.");
  for (const d of allDisks(id)) fs.chmodSync(d.file, on ? 0o444 : 0o644);
  return { ok: true };
}

/** Which sound card a VM gets: null (off), 'hda' (Intel HD Audio), 'usb' (USB audio), 'ac97' (XP) or 'sb16' (9x). */
export function audioDevice(spec) {
  const mode = spec.audio || 'off';
  if (mode === 'off') return null;
  if (legacyWindows(spec) === '9x') return 'sb16'; // the only one 95, 98 and Me have a driver for
  if (mode === 'hda' || mode === 'usb') return mode;
  // auto: HD Audio has inbox drivers on x86 Windows and Linux; Windows on ARM ships the
  // USB Audio class driver, so ARM Windows gets USB audio
  // XP has no HD Audio driver but does have one for the Intel AC'97
  if (legacyWindows(spec) === 'xp') return 'ac97';
  return spec.arch === 'aarch64' && spec.os === 'windows' ? 'usb' : 'hda';
}

const vdagentCache = new Map();
/** Does this QEMU build have the qemu-vdagent chardev (needs SPICE protocol headers at build time)? */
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

export function vdagentSupported(bin) {
  if (!vdagentCache.has(bin)) {
    const r = spawnSync(bin, ['-chardev', 'help'], { encoding: 'utf8', timeout: 10000 });
    vdagentCache.set(bin, /qemu-vdagent/.test(`${r.stdout}${r.stderr}`));
  }
  return vdagentCache.get(bin);
}

/** A host folder that may be shared with a VM. Throws with a readable message otherwise. */
export function checkSharePath(p) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) throw bad('Shared folder must be an absolute path, e.g. /Users/you/Shared');
  let real;
  try {
    real = fs.realpathSync(p);
  } catch {
    throw bad(`Shared folder ${p} doesn't exist on the host`);
  }
  if (!fs.statSync(real).isDirectory()) throw bad(`${p} is not a folder`);
  if (real === '/') throw bad("Don't share the whole disk; pick a folder");
  const data = fs.realpathSync(DATA_DIR);
  const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  if (inside(data, real) || inside(real, data)) throw bad(`Can't share ${p}: it contains (or is inside) StackMini's data folder, which holds every VM's disk. Pick another folder.`);
  // VM folders elsewhere (the VM folder from Settings, VMs moved to other drives)
  const vmFolders = [vmsDir()];
  try {
    for (const n of fs.readdirSync(path.join(DATA_DIR, 'vms'))) {
      try { vmFolders.push(fs.realpathSync(path.join(DATA_DIR, 'vms', n))); } catch {}
    }
  } catch {}
  for (const f of vmFolders) {
    let r;
    try { r = fs.realpathSync(f); } catch { continue; }
    if (inside(r, real) || inside(real, r)) throw bad(`Can't share ${p}: it contains (or is inside) a folder that holds VM disks (${r}). Pick another folder.`);
  }
  return real;
}
