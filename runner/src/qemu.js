import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DATA_DIR, which, hostArch, run, dataPath, vmDir, pidAlive, readPid, tailFile, sleep } from './util.js';
import crypto from 'node:crypto';
import { qmp, QmpSession } from './qmp.js';
import { buildSeed } from './cloudinit.js';
import { CAPTURE_HELPER, usbCaptureInfo, persistentUsbArgs } from './usb.js';
import { gpu3dInfo, gpu3dOf, gpuDevice, gpuDisplay, gpuEnv } from './gpu3d.js';
import { macFor, qemuNetwork, bridgedIp, forgetIp } from './network.js';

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

export function paths(id) {
  const dir = vmDir(id);
  return {
    dir,
    disk: path.join(dir, 'disk.qcow2'),
    vars: path.join(dir, 'efi-vars.fd'),
    pid: path.join(dir, 'qemu.pid'),
    qmp: path.join(dir, 'qmp.sock'),
    vnc: path.join(dir, 'vnc.sock'),
    serial: path.join(dir, 'serial.log'),
    tpmDir: path.join(dir, 'tpm'),
    tpmSock: path.join(dir, 'tpm', 'swtpm.sock'),
    tpmPid: path.join(dir, 'tpm', 'swtpm.pid'),
    seed: path.join(dir, 'cidata.iso'),
    snapDir: path.join(dir, 'snapshots'),
    screen: path.join(dir, 'screen.png'),
    qga: path.join(dir, 'qga.sock'),
    net: path.join(dir, 'net.json'),
    state: path.join(dir, 'suspend-state.bin'),
    stateInfo: path.join(dir, 'suspend.json'),
    paused: path.join(dir, 'paused'),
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
  fs.mkdirSync(p.dir, { recursive: true });
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
  const size = Math.max(1, Math.min(4096, parseInt(spec.diskGB, 10) || 32));
  if (!fs.existsSync(p.disk)) {
    if (spec.sourceImage) {
      // import a cloud image / existing disk (qcow2, vmdk, vdi, vhdx, raw…) as this VM's own disk
      const src = dataPath(spec.sourceImage);
      if (!fs.existsSync(src)) throw new Error(`Image not found: ${path.basename(src)}`);
      const tmp = p.disk + '.tmp';
      await run(img, ['convert', '-p', '-O', 'qcow2', src, tmp]);
      const virt = await virtualSize(tmp);
      if (size * 1024 ** 3 > virt) await run(img, ['resize', tmp, `${size}G`]);
      fs.renameSync(tmp, p.disk);
    } else {
      await run(img, ['create', '-f', 'qcow2', p.disk, `${size}G`]);
    }
  }
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const f = extraDiskFile(spec.id, d.id);
    if (!fs.existsSync(f)) await run(img, ['create', '-f', 'qcow2', f, `${Math.max(1, Math.min(4096, parseInt(d.sizeGB, 10) || 16))}G`]);
  }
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
  await run(which('qemu-img'), ['resize', file, `${parseInt(diskGB, 10)}G`]);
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
  fs.mkdirSync(vmDir(id), { recursive: true });
  const img = which('qemu-img');
  const size = Math.max(1, Math.min(4096, parseInt(sizeGB, 10) || 16));
  if (source) {
    const src = dataPath(source);
    if (!fs.existsSync(src)) throw Object.assign(new Error(`Image not found: ${path.basename(src)}`), { status: 404 });
    const tmp = file + '.tmp';
    try {
      await run(img, ['convert', '-O', 'qcow2', src, tmp]);
      if (size * 1024 ** 3 > (await virtualSize(tmp))) await run(img, ['resize', tmp, `${size}G`]);
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  } else {
    await run(img, ['create', '-f', 'qcow2', file, `${size}G`]);
  }
  return { ok: true, sizeGB: Math.ceil((await virtualSize(file)) / 1024 ** 3) };
}

export async function removeDisk(id, diskId) {
  requireStopped(id, 'remove a disk');
  fs.rmSync(extraDiskFile(id, checkDiskId(diskId)), { force: true });
  return { ok: true };
}

function ensureVars(p, fw) {
  if (fs.existsSync(p.vars)) return;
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

async function startTpm(p) {
  const swtpm = which('swtpm');
  if (!swtpm) return false;
  if (pidAlive(readPid(p.tpmPid))) return true;
  fs.mkdirSync(p.tpmDir, { recursive: true });
  try { fs.unlinkSync(p.tpmSock); } catch {}
  await run(swtpm, ['socket', '--tpm2', '--tpmstate', `dir=${p.tpmDir}`,
    '--ctrl', `type=unixio,path=${p.tpmSock}`, '--terminate', '--daemon', '--pid', `file=${p.tpmPid}`]);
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
  return out;
}

export function buildArgs(spec, ctx) {
  const { p, accel, fwCode, tpm } = ctx;
  const arch = spec.arch;
  const isArm = arch === 'aarch64';
  const isWin = spec.os === 'windows';
  const cpus = Math.max(1, Math.min(64, parseInt(spec.cpus, 10) || 2));
  const mem = Math.max(256, Math.min(262144, parseInt(spec.memoryMB, 10) || 2048));
  const a = [];
  // A literal comma in a QEMU option value is ",,". process= (the process name shown by ps)
  // is Linux-only: QEMU on macOS refuses to start with it.
  const vmName = String(spec.name || spec.id).replace(/,/g, ',,');
  a.push('-name', (ctx.platform || process.platform) === 'linux' ? `${vmName},process=vmm-${spec.id}` : vmName);
  const audio = audioDevice(spec);
  const g3d = ctx.gpu3d || null; // experimental 3D: { mode, display, hostmemMB }
  const inWindow = g3d?.display === 'window';
  // with sound on, x86 VMs also get the PC speaker (old games and BIOS beeps)
  a.push('-machine', isArm ? 'virt' : audio ? 'q35,pcspk-audiodev=snd0' : 'q35');
  a.push('-accel', accel === 'tcg' ? 'tcg,thread=multi' : accel);
  a.push('-cpu', accel === 'tcg' ? 'max' : 'host');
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

  // input: USB tablet gives an absolute pointer, which is what a web console needs
  // 15 USB2 + 15 USB3 ports (default is 4 each), so passed-through devices have room
  a.push('-device', 'qemu-xhci,id=xhci,p2=15,p3=15', '-device', 'usb-kbd,bus=xhci.0', '-device', 'usb-tablet,bus=xhci.0');
  // USB devices that attach whenever the VM starts (QEMU waits for them if unplugged)
  a.push(...persistentUsbArgs(spec.usb));

  // display
  const display = g3d ? 'gl' : spec.display || (isWin ? (isArm ? 'ramfb' : 'std') : 'virtio');
  if (display === 'gl') a.push('-device', gpuDevice(g3d, arch));
  else if (display === 'ramfb') a.push('-device', 'ramfb');
  else if (display === 'std') a.push('-device', isArm ? 'bochs-display' : 'VGA');
  else a.push('-device', isArm ? 'virtio-gpu-pci' : 'virtio-vga');

  // sound card
  if (audio === 'hda') a.push('-device', 'intel-hda,id=snd', '-device', 'hda-output,bus=snd.0,audiodev=snd0');
  else if (audio === 'usb') a.push('-device', 'usb-audio,bus=xhci.0,audiodev=snd0');

  // disk
  const cdFirst = !!spec.bootFromCd && !!spec.iso && !spec.sourceImage;
  const diskIdx = cdFirst ? 1 : 0;
  a.push('-drive', `if=none,id=hd0,file=${p.disk},format=qcow2,discard=unmap,cache=writeback`);
  if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') {
    a.push('-device', `nvme,drive=hd0,serial=vmm${spec.id},bootindex=${diskIdx}`);
  } else {
    a.push('-device', `virtio-blk-pci,drive=hd0,bootindex=${diskIdx}`);
  }
  // extra disks, on the same kind of controller as the boot disk
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const drive = `hd-${d.id}`;
    a.push('-drive', `if=none,id=${drive},file=${extraDiskFile(spec.id, d.id)},format=qcow2,discard=unmap,cache=writeback`);
    if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') a.push('-device', `nvme,drive=${drive},serial=vmm${spec.id}${d.id}`);
    else a.push('-device', `virtio-blk-pci,drive=${drive}`);
  }

  // CD-ROMs. The installer (cd0) and extra (cd1) drives always exist, empty if no disc is in
  // them, so discs can be changed or ejected while the VM runs. cd2 is the cloud-init disc.
  const cdBus = spec.cdBus || (isWin ? 'usb' : isArm ? 'scsi' : 'ide');
  const cds = [
    { file: spec.iso ? dataPath(spec.iso) : null, boot: cdFirst ? 0 : 2 },
    { file: spec.extraIso ? dataPath(spec.extraIso) : null, boot: null },
  ];
  if (fs.existsSync(p.seed)) cds.push({ file: p.seed, boot: null });
  if (cdBus === 'scsi') a.push('-device', 'virtio-scsi-pci,id=scsi0');
  cds.forEach((cd, i) => {
    if (cd.file && !fs.existsSync(cd.file)) throw new Error(`ISO not found: ${path.basename(cd.file)}`);
    a.push('-drive', `if=none,id=cd${i},media=cdrom,readonly=on${cd.file ? `,file=${cd.file.replace(/,/g, ',,')}` : ''}`);
    const bi = cd.boot == null ? '' : `,bootindex=${cd.boot}`;
    if (cdBus === 'usb') a.push('-device', `usb-storage,bus=xhci.0,drive=cd${i},removable=on${bi}`);
    else if (cdBus === 'scsi') a.push('-device', `scsi-cd,bus=scsi0.0,drive=cd${i}${bi}`);
    else a.push('-device', `ide-cd,bus=ide.${i + 1},drive=cd${i}${bi}`);
  });

  // network: NAT with port forwards, or bridged onto the LAN
  const netw = ctx.net || qemuNetwork(spec, forwardsString(spec));
  a.push('-netdev', netw.netdev);
  const nic = spec.nic || (isWin && !isArm ? 'e1000e' : 'virtio-net-pci');
  a.push('-device', `${nic},netdev=net0,mac=${macFor(spec.id)}`);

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
  (spec.shares || []).forEach((sh, i) => {
    const hostPath = String(sh.path).replace(/,/g, ',,'); // QEMU option syntax: a literal comma is ",,"
    a.push('-fsdev', `local,id=fs${i},path=${hostPath},security_model=mapped-xattr${sh.readonly ? ',readonly=on' : ''}`,
      '-device', `virtio-9p-pci,fsdev=fs${i},mount_tag=${sh.tag}`);
  });

  if (tpm) {
    a.push('-chardev', `socket,id=chrtpm,path=${p.tpmSock}`, '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm');
    a.push('-device', `${ctx.tpmDevice || (isArm ? 'tpm-tis-device' : 'tpm-tis')},tpmdev=tpm0`);
  }
  a.push('-device', isArm ? 'virtio-rng-pci' : 'virtio-rng-pci');
  return a;
}

export async function start(spec) {
  const p = paths(spec.id);
  if (status(spec.id).running) return { ok: true, already: true };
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
  await prepare(spec);

  let fwCode = null;
  if (spec.arch === 'aarch64' || spec.firmware === 'uefi') {
    const fw = findFirmware(spec.arch, bin);
    if (!fw) throw new Error(`UEFI firmware for ${spec.arch} not found (set VMM_FIRMWARE_DIR)`);
    ensureVars(p, fw);
    const padded = path.join(p.dir, 'efi-code.fd');
    fwCode = fs.existsSync(padded) ? padded : fw.code;
  }
  const accel = accelFor(spec.arch);
  let tpm = false;
  let tpmDevice = null;
  let tpmWarning = null;
  if (spec.tpm) {
    // Apple's hypervisor can't map the ARM TIS TPM's registers (QEMU fails with
    // HV_BAD_ARGUMENT); the CRB one works where QEMU has it. Otherwise start without a TPM.
    if (spec.arch === 'aarch64' && accel === 'hvf') {
      if (deviceSupported(bin, 'tpm-crb-device')) tpmDevice = 'tpm-crb-device';
      else tpmWarning = "This QEMU can't give ARM VMs a TPM on a Mac, so the VM started without one. Windows setup: press Shift+F10 and run reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1.";
    }
    if (!tpmWarning) tpm = await startTpm(p);
  }

  for (const f of [p.vnc, p.qmp, p.pid, p.qga, p.paused]) try { fs.unlinkSync(f); } catch {}
  const netw = qemuNetwork(spec, forwardsString(spec));
  for (const sh of spec.shares || []) checkSharePath(sh.path);
  const args = buildArgs(spec, { p, accel, fwCode, tpm, tpmDevice, net: netw, vdagent: vdagentSupported(bin), gpu3d: g3d, platform: process.platform });
  // Suspended earlier: load the saved memory instead of booting. The hardware must be exactly
  // what it was when the VM was suspended, or QEMU can't load the state.
  const resuming = fs.existsSync(p.state);
  if (resuming) {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(p.stateInfo, 'utf8')); } catch {}
    if (!saved || saved.argsHash !== argsHash(args) || saved.bin !== path.basename(bin)) {
      throw Object.assign(new Error("This VM's settings changed since it was suspended, so its saved state can't be loaded. Discard the saved state to start it fresh."), { status: 409 });
    }
    args.push('-incoming', `file:${p.state}`);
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
  let warning = tpmWarning;
  if ((spec.usb || []).length && usbCaptureInfo().enabled) {
    if (netw.wrap) warning = "USB capture doesn't work together with bridged networking yet, so devices macOS is using stay with the Mac.";
    else if (inWindow) warning = "USB capture doesn't work with the window display yet (use the browser display), so devices macOS is using stay with the Mac.";
    else {
      // sudo drops the environment, so the Vulkan driver path goes to the wrapper explicitly
      const icd = env.VK_DRIVER_FILES ? ['--vk-icd', env.VK_DRIVER_FILES] : [];
      cmd = ['sudo', '-n', CAPTURE_HELPER, ...icd, path.resolve(p.dir), path.resolve(bin), ...args];
      usbCapture = true;
    }
  }
  fs.writeFileSync(p.stateInfo + '.next', JSON.stringify({ argsHash: argsHash(args.filter((x, i) => !(x === '-incoming' || args[i - 1] === '-incoming'))), bin: path.basename(bin) }));
  fs.writeFileSync(path.join(p.dir, 'last-command.txt'), cmd.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ') + '\n');
  fs.writeFileSync(p.net, JSON.stringify({ mode: spec.network?.mode === 'bridged' ? 'bridged' : 'nat', iface: spec.network?.iface || null }));
  forgetIp(spec.id);
  try {
    if (inWindow) await startDetached(cmd, { cwd: p.dir, env, p });
    else await run(cmd[0], cmd.slice(1), { cwd: p.dir, env });
  } catch (e) {
    throw new Error(e.message.replace(/\s+/g, ' ').slice(0, 800));
  }
  if (resuming) await finishResume(p);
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
  return { running, pid: running ? pid : null, consoleReady: running && fs.existsSync(p.vnc), network, ip, mac: macFor(id),
    paused: running && fs.existsSync(p.paused), suspended: !running && fs.existsSync(p.state) };
}

export async function stop(id, { force = false } = {}) {
  const p = paths(id);
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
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
  for (let i = 0; i < 600; i++) {
    const st = await qmp(p.qmp, 'query-status').catch(() => null);
    if (st && st.status !== 'inmigrate') {
      if (st.status === 'paused' || st.status === 'prelaunch' || st.status === 'postmigrate') await qmp(p.qmp, 'cont');
      break;
    }
    const m = await qmp(p.qmp, 'query-migrate').catch(() => null);
    if (m?.status === 'failed') throw new Error(`Couldn't load the saved state: ${m['error-desc'] || 'failed'}`);
    await sleep(100);
  }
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
      throw Object.assign(new Error('This VM was started before VM Manager could change discs while running. Shut it down and start it again once, or change the disc while it is off.'), { status: 409 });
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

export async function remove(id) {
  const p = paths(id);
  await stop(id, { force: true }).catch(() => {});
  const tp = readPid(p.tpmPid);
  if (pidAlive(tp)) try { process.kill(tp, 'SIGTERM'); } catch {}
  for (let i = 0; i < 20 && status(id).running; i++) await sleep(100);
  fs.rmSync(p.dir, { recursive: true, force: true });
  return { ok: true };
}

export function consoleTarget(id) {
  const p = paths(id);
  return { path: p.vnc };
}

export function log(id) {
  const p = paths(id);
  return {
    command: tailFile(path.join(p.dir, 'last-command.txt'), 8192),
    serial: tailFile(p.serial, 32 * 1024),
  };
}

// ---------- snapshots (offline, stored inside the qcow2; UEFI vars saved alongside) ----------
const SNAP_RE = /^[\w.\-]{1,40}$/;

export async function listSnapshots(id) {
  const p = paths(id);
  if (!fs.existsSync(p.disk)) return [];
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', p.disk]);
  return (JSON.parse(stdout).snapshots || []).map((s) => ({
    name: s.name,
    created: new Date(s['date-sec'] * 1000).toISOString(),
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

export async function createSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('Snapshot names: letters, numbers, . _ - (max 40)');
  requireStopped(id, 'take a snapshot');
  const p = paths(id);
  if ((await listSnapshots(id)).some((s) => s.name === name)) throw new Error('A snapshot with that name exists');
  for (const d of allDisks(id)) await run(which('qemu-img'), ['snapshot', '-c', name, d.file]);
  fs.mkdirSync(p.snapDir, { recursive: true });
  if (fs.existsSync(p.vars)) fs.copyFileSync(p.vars, path.join(p.snapDir, `${name}.vars.fd`));
  return { ok: true };
}

export async function restoreSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  requireStopped(id, 'restore a snapshot');
  const p = paths(id);
  // disks added after the snapshot have no copy of it and keep their contents
  for (const d of allDisks(id)) {
    if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
    await run(which('qemu-img'), ['snapshot', '-a', name, d.file]);
  }
  const vars = path.join(p.snapDir, `${name}.vars.fd`);
  if (fs.existsSync(vars)) fs.copyFileSync(vars, p.vars);
  return { ok: true };
}

export async function deleteSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  requireStopped(id, 'delete a snapshot', { allowSuspended: true });
  const p = paths(id);
  for (const d of allDisks(id)) {
    if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
    await run(which('qemu-img'), ['snapshot', '-d', name, d.file]);
  }
  fs.rmSync(path.join(p.snapDir, `${name}.vars.fd`), { force: true });
  return { ok: true };
}

// ---------- clone ----------
export async function clone(id, spec, { linked = false } = {}) {
  requireStopped(id, 'clone it', { allowSuspended: true });
  const src = paths(id);
  const dst = paths(spec.id);
  if (fs.existsSync(dst.dir)) throw new Error('target exists');
  fs.mkdirSync(dst.dir, { recursive: true });
  try {
    if (linked) {
      // linked clone: a thin overlay on top of the template's (read-only) disk; instant and tiny
      await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', `../${id}/disk.qcow2`, dst.disk]);
      const want = Math.max(1, parseInt(spec.diskGB, 10) || 0) * 1024 ** 3;
      if (want > (await virtualSize(dst.disk))) await run(which('qemu-img'), ['resize', dst.disk, `${spec.diskGB}G`]);
      for (const d of allDisks(id).filter((x) => x.diskId)) {
        await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', `../${id}/disk-${d.diskId}.qcow2`, extraDiskFile(spec.id, d.diskId)]);
      }
    } else {
      // convert (not cp) gives an independent, compacted disk without the source's snapshots
      for (const d of allDisks(id)) {
        await run(which('qemu-img'), ['convert', '-O', 'qcow2', d.file, d.diskId ? extraDiskFile(spec.id, d.diskId) : dst.disk]);
      }
    }
    if (fs.existsSync(src.vars)) fs.copyFileSync(src.vars, dst.vars);
    const padded = path.join(src.dir, 'efi-code.fd');
    if (fs.existsSync(padded)) fs.copyFileSync(padded, path.join(dst.dir, 'efi-code.fd'));
    // new cloud-init instance-id => the clone regenerates SSH host keys, machine-id, hostname
    await prepare(spec, { regenerateSeed: true });
  } catch (e) {
    fs.rmSync(dst.dir, { recursive: true, force: true });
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
  for (const d of allDisks(id)) fs.chmodSync(d.file, on ? 0o444 : 0o644);
  return { ok: true };
}

/** Which sound card a VM gets: null (off), 'hda' (Intel HD Audio) or 'usb' (USB audio). */
export function audioDevice(spec) {
  const mode = spec.audio || 'off';
  if (mode === 'off') return null;
  if (mode === 'hda' || mode === 'usb') return mode;
  // auto: HD Audio has inbox drivers on x86 Windows and Linux; Windows on ARM ships the
  // USB Audio class driver, so ARM Windows gets USB audio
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
  if (inside(data, real) || inside(real, data)) throw bad(`Can't share ${p}: it contains (or is inside) VM Manager's data folder, which holds every VM's disk. Pick another folder.`);
  return real;
}
