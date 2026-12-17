import fs from 'node:fs';
import path from 'node:path';
import { which, hostArch, run, dataPath, vmDir, pidAlive, readPid, tailFile, sleep } from './util.js';
import { qmp } from './qmp.js';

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

function paths(id) {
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
  };
}

/** Create the VM's directory and disk image (idempotent). */
export async function prepare(spec) {
  const p = paths(spec.id);
  fs.mkdirSync(p.dir, { recursive: true });
  if (!fs.existsSync(p.disk)) {
    const img = which('qemu-img');
    if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
    const size = Math.max(1, Math.min(4096, parseInt(spec.diskGB, 10) || 32));
    await run(img, ['create', '-f', 'qcow2', p.disk, `${size}G`]);
  }
  return { ok: true };
}

export async function resizeDisk(id, diskGB) {
  const p = paths(id);
  if (status(id).running) throw new Error('Stop the VM before resizing its disk');
  await run(which('qemu-img'), ['resize', p.disk, `${parseInt(diskGB, 10)}G`]);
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

export function buildArgs(spec, ctx) {
  const { p, accel, fwCode, tpm } = ctx;
  const arch = spec.arch;
  const isArm = arch === 'aarch64';
  const isWin = spec.os === 'windows';
  const cpus = Math.max(1, Math.min(64, parseInt(spec.cpus, 10) || 2));
  const mem = Math.max(256, Math.min(262144, parseInt(spec.memoryMB, 10) || 2048));
  const a = [];
  a.push('-name', `${spec.name || spec.id},process=vmm-${spec.id}`);
  a.push('-machine', isArm ? 'virt' : 'q35');
  a.push('-accel', accel === 'tcg' ? 'tcg,thread=multi' : accel);
  a.push('-cpu', accel === 'tcg' ? 'max' : 'host');
  a.push('-smp', String(cpus), '-m', String(mem));
  a.push('-pidfile', p.pid, '-qmp', `unix:${p.qmp},server=on,wait=off`);
  a.push('-display', 'none', '-vnc', `unix:${p.vnc}`, '-monitor', 'none', '-serial', `file:${p.serial}`);
  a.push('-daemonize');

  if (isArm || spec.firmware === 'uefi') {
    a.push('-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${fwCode}`);
    a.push('-drive', `if=pflash,format=raw,unit=1,file=${p.vars}`);
  }
  if (isWin) a.push('-rtc', 'base=localtime');

  // input: USB tablet gives an absolute pointer, which is what a web console needs
  a.push('-device', 'qemu-xhci,id=xhci', '-device', 'usb-kbd,bus=xhci.0', '-device', 'usb-tablet,bus=xhci.0');

  // display
  const display = spec.display || (isWin ? (isArm ? 'ramfb' : 'std') : 'virtio');
  if (display === 'ramfb') a.push('-device', 'ramfb');
  else if (display === 'std') a.push('-device', isArm ? 'bochs-display' : 'VGA');
  else a.push('-device', isArm ? 'virtio-gpu-pci' : 'virtio-vga');

  // disk
  const cdFirst = !!spec.bootFromCd && !!spec.iso;
  const diskIdx = cdFirst ? 1 : 0;
  a.push('-drive', `if=none,id=hd0,file=${p.disk},format=qcow2,discard=unmap,cache=writeback`);
  if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') {
    a.push('-device', `nvme,drive=hd0,serial=vmm${spec.id},bootindex=${diskIdx}`);
  } else {
    a.push('-device', `virtio-blk-pci,drive=hd0,bootindex=${diskIdx}`);
  }

  // CD-ROMs: installer ISO + optional drivers ISO
  const cdBus = spec.cdBus || (isWin ? 'usb' : isArm ? 'scsi' : 'ide');
  const cds = [];
  if (spec.iso) cds.push({ file: dataPath(spec.iso), boot: cdFirst ? 0 : 2 });
  if (spec.extraIso) cds.push({ file: dataPath(spec.extraIso), boot: null });
  if (cdBus === 'scsi' && cds.length) a.push('-device', 'virtio-scsi-pci,id=scsi0');
  cds.forEach((cd, i) => {
    if (!fs.existsSync(cd.file)) throw new Error(`ISO not found: ${path.basename(cd.file)}`);
    a.push('-drive', `if=none,id=cd${i},media=cdrom,readonly=on,file=${cd.file}`);
    const bi = cd.boot == null ? '' : `,bootindex=${cd.boot}`;
    if (cdBus === 'usb') a.push('-device', `usb-storage,bus=xhci.0,drive=cd${i},removable=on${bi}`);
    else if (cdBus === 'scsi') a.push('-device', `scsi-cd,bus=scsi0.0,drive=cd${i}${bi}`);
    else a.push('-device', `ide-cd,bus=ide.${i + 1},drive=cd${i}${bi}`);
  });

  // network: user-mode NAT with optional port forwards
  let netdev = 'user,id=net0';
  for (const f of spec.portForwards || []) {
    const proto = f.proto === 'udp' ? 'udp' : 'tcp';
    const h = parseInt(f.host, 10), g = parseInt(f.guest, 10);
    if (h > 0 && h < 65536 && g > 0 && g < 65536) netdev += `,hostfwd=${proto}::${h}-:${g}`;
  }
  a.push('-netdev', netdev);
  const nic = spec.nic || (isWin && !isArm ? 'e1000e' : 'virtio-net-pci');
  a.push('-device', `${nic},netdev=net0`);

  if (tpm) {
    a.push('-chardev', `socket,id=chrtpm,path=${p.tpmSock}`, '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm');
    a.push('-device', `${isArm ? 'tpm-tis-device' : 'tpm-tis'},tpmdev=tpm0`);
  }
  a.push('-device', isArm ? 'virtio-rng-pci' : 'virtio-rng-pci');
  return a;
}

export async function start(spec) {
  const p = paths(spec.id);
  if (status(spec.id).running) return { ok: true, already: true };
  const bin = which(BIN[spec.arch]);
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
  let tpm = false;
  if (spec.tpm) tpm = await startTpm(p);

  for (const f of [p.vnc, p.qmp, p.pid]) try { fs.unlinkSync(f); } catch {}
  const accel = accelFor(spec.arch);
  const args = buildArgs(spec, { p, accel, fwCode, tpm });
  fs.writeFileSync(path.join(p.dir, 'last-command.txt'), [bin, ...args].map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ') + '\n');
  try {
    await run(bin, args, { cwd: p.dir });
  } catch (e) {
    throw new Error(e.message.replace(/\s+/g, ' ').slice(0, 800));
  }
  return { ok: true, accel, tpm };
}

export function status(id) {
  const p = paths(id);
  const pid = readPid(p.pid);
  const running = pidAlive(pid);
  return { running, pid: running ? pid : null, consoleReady: running && fs.existsSync(p.vnc) };
}

export async function stop(id, { force = false } = {}) {
  const p = paths(id);
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
  if (force) {
    try { await qmp(p.qmp, 'quit'); } catch { try { process.kill(st.pid, 'SIGKILL'); } catch {} }
  } else {
    await qmp(p.qmp, 'system_powerdown');
  }
  return { ok: true };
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
