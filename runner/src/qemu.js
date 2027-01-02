// QEMU VMs: the arguments, then start, stop, suspend and delete. The other qemu-*.js files hold
// the parts; all but the snapshots can be used through this file.
import * as cpulimit from './cpulimit.js';
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, which, run, dataPath, vmsDir, pidAlive, vmProcessAlive, readPid, sleep, bad, readJsonFile } from './util.js';
import crypto from 'node:crypto';
import { qmp, QmpSession } from './qmp.js';
import { persistentUsbArgs, withoutDrives, unplugLiveUsb, plugLiveUsb } from './usb.js';
import { untilLoaded } from './manymonitors.js';
import { placesOf, keepPlaces, lastPlaces, notePlaces } from './cardplace.js';
import { machineInState, withMachine, hardwareOf, hardwareChanged, madeByOther } from './samemachine.js';
import { identity } from './disguise.js';
import { macFor, qemuNetwork, netdevFor, forgetIp, internalHub, leaveInternalNetworks } from './network.js';
import { hostBlock } from './hostblock.js';
import { removeVmDir, inside } from './storage.js';
import { windowsDriversDisc, DRIVERS_ISO, legacyWindows, LEGACY_NAME } from './windrivers.js';
import { rdpForward, rdpPort } from './rdp.js';
import { moveToTrash } from './trash.js';
import * as isolation from './isolation.js';
import { paths, diskErrors, DISK_ID_RE, extraDiskFile, monitorSock, status, err409, withMovedSockets } from './qemu-paths.js';
import { BIN, accelFor, deviceSupported, deviceHasProp, vdagentSupported } from './qemu-features.js';
import { firmwareOf, secureFirmware, findFirmware, ensureVars, startTpm, stopTpm, isoEfiArch } from './qemu-firmware.js';
import { prepare, oldWindowsDisk } from './qemu-disks.js';
import { roomCheck } from './imgconvert.js';
import { onDisk } from './durable.js';
import * as freshrestart from './freshrestart.js';
import { startSlow } from './slowstart.js';
import { USB_SOUND, hasUsbSound, withoutUsbSound, unplugSound, plugSound, restoreSound } from './usbsound.js';
import { whyNotSaved } from './save-errors.js';
import { frontedForwards, withInnerPorts, withoutFronts, openFronts, frontsReady, closeFronts } from './fronts.js';
import { setRdpLan, pressBootKey, restoreCable, applyCpuLimits } from './qemu-live.js';

export * from './qemu-paths.js';
export * from './qemu-features.js';
export * from './qemu-firmware.js';
export * from './qemu-disks.js';
export * from './qemu-encryption.js';
export * from './qemu-live.js';

/** fronts: the forwards the runner listens for itself (fronts.js); QEMU gets those on a loopback port. */
function forwardsString(spec, fronts = []) {
  let out = '';
  for (const f of spec.portForwards || []) {
    const proto = f.proto === 'udp' ? 'udp' : 'tcp';
    const h = parseInt(f.host, 10), g = parseInt(f.guest, 10);
    const front = proto === 'tcp' && fronts.find((x) => x.port === h && x.guest === g);
    if (front) out += `,hostfwd=tcp:127.0.0.1:${front.inner}-:${g}`;
    else if (h > 0 && h < 65536 && g > 0 && g < 65536) out += `,hostfwd=${proto}::${h}-:${g}`;
  }
  return out + rdpForward(spec); // Remote Desktop: on the Mac's loopback only
}

/** How many monitors the VM gets (2-4 need the VirtIO display). */
export function monitorsOf(spec) {
  const n = Math.max(1, Math.min(4, parseInt(spec.monitors, 10) || 1));
  const display = spec.display || (spec.os === 'windows' ? (spec.arch === 'aarch64' ? 'ramfb' : 'std') : 'virtio');
  return display === 'virtio' ? n : 1;
}

/** The VirtIO GPU's size at start ("1920x1080" -> ",xres=1920,yres=1080"); the console can change it later. */
function screenProps(spec) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(spec.screen || ''));
  return m ? `,xres=${m[1]},yres=${m[2]}` : '';
}

const NIC_MODELS = ['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'pcnet', 'usb-net'];
/**
 * Netdevs for the extra network cards (net1…net3). Every NAT card after the first has a network of its own
 * (10.0.3.x, 10.0.4.x…): with the same address on two cards, a system answers a forwarded port through the wrong one.
 */
export function extraNetworks(spec) {
  const isNat = (n) => (n?.mode || 'nat') === 'nat';
  let nats = isNat(spec.network) ? 1 : 0;
  return (spec.nics || []).slice(0, 3).map((n, i) => {
    const own = isNat(n) && nats++ ? `,net=10.0.${nats + 1}.0/24,ipv6-net=fec0:0:0:${nats + 1}::/64` : '';
    return netdevFor(n, `net${i + 1}`, own, spec.id);
  });
}
/** What these arguments were before NAT cards had networks of their own: a system that was suspended then goes on with that. */
const withoutOwnNats = (args) => args.map((x, i) => (args[i - 1] === '-netdev' ? x.replace(/^(user,id=net[1-3]),net=[^,]+,ipv6-net=[^,]+/, '$1') : x));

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
    if (k >= MAX_SHARES) throw bad(`up to ${MAX_SHARES} shared folders`);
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

// The music chip of a real Sound Blaster 16, which QEMU's own lacks: Windows 95 and 98 play MIDI files on it
const FM_CHIP = ['-device', 'adlib,audiodev=snd0'];

/** The same two without the forwarded ports: they can change while the VM runs (liveforwards.js), and the guest never sees them. */
export function looseHashes(args) {
  // a state saved before the music chip was there loads with it too
  const plain = args.filter((x, i) => x !== FM_CHIP[1] && args[i + 1] !== FM_CHIP[1]).map((x, i, all) => (all[i - 1] === '-netdev' ? x.replace(/,hostfwd=[^,]*/g, '')
    : x.replace(/,lcyls=\d+,lheads=\d+,lsecs=\d+$/, ''))); // only the BIOS reads these (oldWindowsDisk), and a saved state loads with or without them
  return { args: argsHash(plain), base: baseArgsHash(plain) };
}
/**
 * And without the VM's name, which is no hardware (a VM that is suspended, or will be, can be renamed),
 * and the folder of QEMU's firmware, which has QEMU's version in it on a Mac.
 */
const namelessHashes = (args) => looseHashes(args.filter((x, i) => x !== '-name' && args[i - 1] !== '-name')
  .map((x) => x.replace(/^(if=pflash,.*readonly=on,file=).*\//, '$1')));

/**
 * The same for a file check's VM and the ready copy it wakes from (readycopy.js): two VMs with the
 * same hardware, whose arguments differ only in their ids (in names and paths) and in the ports on
 * this Mac that carry their network.
 */
export const copyHash = (args, id) => argsHash(args.map((x, i) => (args[i - 1] === '-netdev' ? x.replace(/\.port=\d+/g, '.port=') : x)
  .replaceAll(id, 'ID').replaceAll(id.slice(3), 'ID')));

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
  // with sound on, x86 VMs also get the PC speaker (old games and BIOS beeps)
  const board = legacy ? 'pc' : 'q35';
  // a file check's VM looks like an ordinary PC (see disguise.js); every other VM is unchanged
  const pc = spec.disguise && !legacy ? identity(spec) : null;
  a.push('-machine', (isArm ? 'virt' : audio ? `${board},pcspk-audiodev=snd0` : board) + (pc ? pc.machine : ''));
  for (const s of pc?.smbios || []) a.push('-smbios', s);
  a.push('-accel', accel === 'tcg' ? 'tcg,thread=multi' : accel);
  // emulated: 'max' for current systems; a CPU of their own time for 7 (Nehalem) and XP
  // (32-bit Core Duo), whose kernels don't know today's CPU features. Same speed (TESTING.md)
  // Windows 7 and later also get Hyper-V hints (relaxed timing, virtual APIC, spinlock
  // yield), which save the emulated guest some work; XP doesn't know them
  const hv = pc ? (isArm ? '' : ',-hypervisor') : isWin && !isArm && legacy !== 'xp' && !win9x ? ',hv-relaxed,hv-vapic,hv-spinlocks=0x1fff' : '';
  // 9x: a Pentium III even with a hypervisor (it can't start on today's CPUs), without an APIC:
  // it doesn't use one, and after a restart a leftover APIC setting blocks the timer interrupt,
  // which hangs Windows at its logo (TESTING.md)
  if (win9x) a.push('-cpu', 'pentium3,-apic');
  else a.push('-cpu', accel !== 'tcg' ? (pc && !isArm ? 'host,-hypervisor' : 'host') : (legacy === 'xp' ? 'coreduo' : legacy ? 'Nehalem' : 'max') + hv);
  a.push('-smp', String(cpus), '-m', String(mem));
  a.push('-pidfile', p.pid, '-qmp', `unix:${p.qmp},server=on,wait=off`);
  // Sound goes to the "none" backend (no speakers on the host) and is captured by the VNC
  // server, which streams it to the browser console (see audio.js).
  if (audio) a.push('-audiodev', 'none,id=snd0');
  a.push('-display', 'none', '-vnc', `unix:${p.vnc}${audio ? ',audiodev=snd0' : ''}`, '-monitor', 'none', '-serial', `file:${p.serial}`);
  a.push('-daemonize');

  if (isArm || spec.firmware === 'uefi') {
    a.push('-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${fwCode}`);
    a.push('-drive', `if=pflash,format=raw,unit=1,file=${p.vars}`);
  }
  if (isWin) a.push('-rtc', 'base=localtime');
  // firmware boot menu (Esc / F12 at start), like VirtualBox and VMware
  if (spec.bootMenu) a.push('-boot', 'menu=on,splash-time=5000');

  // input: USB tablet gives an absolute pointer, which is what a web console needs
  // 15 USB2 + 15 USB3 ports (default is 4 each), so passed-through devices have room
  if (!win9x) a.push('-device', `${pc ? 'nec-usb-xhci' : 'qemu-xhci'},id=xhci,p2=15,p3=15`); // the NEC one has a real maker's ID
  // 7 and XP have no USB 3 driver: the tablet goes on a USB 1.1 controller, the keyboard is PS/2
  // 9x gets the board's PS/2 mouse and keyboard only
  if (win9x) { /* nothing to add */ }
  else if (legacy) a.push('-device', 'piix3-usb-uhci,id=uhci', '-device', 'usb-tablet,bus=uhci.0');
  else a.push('-device', 'usb-kbd,bus=xhci.0', '-device', 'usb-tablet,bus=xhci.0');
  // USB devices that attach whenever the VM starts (QEMU waits for them if unplugged)
  if (!win9x) a.push(...persistentUsbArgs(spec.usb));

  // display
  // 9x has a Cirrus driver of its own. An imported disk gets Standard VGA instead (the web app
  // sets it), which works with the generic VESA driver such disks often have. No EDID: the
  // monitor it describes would be one more "new hardware"
  const display = win9x ? (spec.display === 'std' ? 'vga9x' : 'cirrus') : spec.display || (isWin ? (isArm ? 'ramfb' : 'std') : 'virtio');
  const heads = monitorsOf(spec);
  if (display === 'vga9x') a.push('-device', 'VGA,edid=off');
  else if (display === 'cirrus') a.push('-device', 'cirrus-vga');
  else if (display === 'ramfb') a.push('-device', 'ramfb');
  else if (display === 'std') a.push('-device', isArm ? 'bochs-display' : legacy === 'xp' ? 'cirrus-vga' : pc ? 'VGA,edid=off' : 'VGA'); // XP has a Cirrus driver, no Bochs one
  else if (heads > 1) {
    // several monitors: one VirtIO GPU with N outputs, and a VNC server for each extra output
    a.push('-device', `${isArm ? 'virtio-gpu-pci' : 'virtio-vga'},id=video0,max_outputs=${heads}${screenProps(spec)}`);
    for (let h = 1; h < heads; h++) a.push('-vnc', `unix:${monitorSock(p, h)},id=vnc${h},display=video0,head=${h}`);
  } else a.push('-device', `${isArm ? 'virtio-gpu-pci' : 'virtio-vga'}${screenProps(spec)}`);

  // sound card
  if (audio === 'hda') a.push('-device', 'intel-hda,id=snd', '-device', 'hda-output,bus=snd.0,audiodev=snd0');
  else if (audio === 'usb') a.push('-device', USB_SOUND);
  else if (audio === 'ac97') a.push('-device', 'AC97,audiodev=snd0');
  else if (audio === 'sb16') a.push('-device', 'sb16,audiodev=snd0', ...FM_CHIP);

  // disk
  const cdFirst = !!spec.bootFromCd && !!spec.iso && !spec.sourceImage;
  const diskIdx = cdFirst ? 1 : 0;
  const enc = ctx.keyFile ? `,encrypt.key-secret=${crypt.KEY_ID}` : '';
  if (ctx.keyFile) a.push('-object', `secret,id=${crypt.KEY_ID},file=${ctx.keyFile}`);
  a.push('-drive', `if=none,id=hd0,file=${p.disk},format=qcow2,discard=unmap,cache=writeback${enc}`);
  // IDE on 7 and older: the disk is the primary master, an extra disk the primary slave, the CDs
  // the secondary channel
  if (legacy && (spec.disks || []).length > 1) throw bad(`${LEGACY_NAME[legacy]} VMs use IDE, which has room for one extra disk`);
  if (legacy) {
    a.push('-device', `ide-hd,bus=ide.0,unit=0,drive=hd0,bootindex=${diskIdx}${(win9x && ctx.geometry) || ''}`);
  } else if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') {
    a.push('-device', `nvme,drive=hd0,serial=${pc ? pc.diskSerial : `vmm${spec.id}`},bootindex=${diskIdx}`);
  } else {
    a.push('-device', `virtio-blk-pci,drive=hd0,bootindex=${diskIdx}`);
  }
  // extra disks, on the same kind of controller as the boot disk
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const drive = `hd-${d.id}`;
    a.push('-drive', `if=none,id=${drive},file=${extraDiskFile(spec.id, d.id)},format=qcow2,discard=unmap,cache=writeback${enc}`);
    if (legacy) a.push('-device', `ide-hd,bus=ide.0,unit=1,drive=${drive}`);
    else if ((spec.diskBus || (isWin ? 'nvme' : 'virtio')) === 'nvme') a.push('-device', `nvme,drive=${drive},serial=${pc ? pc.diskSerial : `vmm${spec.id}`}${d.id}`);
    else a.push('-device', `virtio-blk-pci,drive=${drive}`);
  }

  // CD-ROMs. The installer (cd0) and extra (cd1) drives always exist, empty if no disc is in
  // them, so discs can be changed or ejected while the VM runs. cd2 is the cloud-init disc.
  const cdBus = legacy ? 'ide' : (isArm && spec.cdBus === 'ide' ? '' : spec.cdBus) || (isWin ? 'usb' : isArm ? 'scsi' : 'ide');
  const cds = [
    { file: spec.iso ? dataPath(spec.iso) : null, boot: cdFirst ? 0 : 2 },
    { file: spec.extraIso ? dataPath(spec.extraIso) : null, boot: null },
  ];
  if (fs.existsSync(p.seed)) cds.push({ file: p.seed, boot: null });
  if (ctx.driversIso) cds.push({ file: ctx.driversIso, boot: null }); // VirtIO drivers for Windows Setup
  if (pc) cds.splice(0, cds.length, ...cds.filter((cd) => cd.file)); // empty drives are called "QEMU CD-ROM"
  if (cdBus === 'scsi' && (!pc || cds.length)) a.push('-device', 'virtio-scsi-pci,id=scsi0');
  cds.forEach((cd, i) => {
    if (cd.file && !fs.existsSync(cd.file)) throw err409(`ISO not found: ${path.basename(cd.file)}. Eject it under Drives & disks.`);
    a.push('-drive', `if=none,id=cd${i},media=cdrom,readonly=on${cd.file ? `,file=${cd.file.replace(/,/g, ',,')},format=raw` : ''}`);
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
  const known = (model) => NIC_MODELS.includes(model) && !(win9x && model === 'usb-net'); // 9x has no USB
  // network: NAT with port forwards, or bridged onto the LAN
  const netw = ctx.net || qemuNetwork(spec, forwardsString(spec));
  if (netw.netdev) {
    a.push('-netdev', netw.netdev);
    const nic = known(spec.nic) ? spec.nic : defaultNic;
    a.push('-device', `${nic},netdev=net0,mac=${pc ? pc.mac : macFor(spec.id)}`);
  } else if (!(spec.nics || []).length) {
    a.push('-nic', 'none'); // no network card at all
  }
  // more network cards (up to 3), each with its own mode, like VirtualBox's adapters 2-4
  const extra = ctx.extraNets || extraNetworks(spec);
  extra.forEach((n, i) => {
    if (!n.netdev) return;
    a.push('-netdev', n.netdev);
    const model = known(spec.nics[i].model) ? spec.nics[i].model : known(spec.nic) ? spec.nic : defaultNic;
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
    if (!/^[\w-]{1,31}$/.test(sh.tag)) throw bad('Share names use letters, digits, - and _ (up to 31)');
    const hostPath = String(sh.path).replace(/,/g, ',,'); // QEMU option syntax: a literal comma is ",,"
    a.push('-fsdev', `local,id=fs${slot},path=${hostPath},security_model=mapped-xattr${sh.readonly ? ',readonly=on' : ''}`,
      '-device', `virtio-9p-pci,id=share${slot},fsdev=fs${slot},mount_tag=${sh.tag},addr=0x${(SHARE_SLOT0 + slot).toString(16)}`);
  }

  if (tpm) {
    a.push('-chardev', `socket,id=chrtpm,path=${p.tpmSock}`, '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm');
    a.push('-device', `${ctx.tpmDevice || (isArm ? 'tpm-tis-device' : 'tpm-tis')},tpmdev=tpm0`);
  }
  if (!pc) a.push('-device', 'virtio-rng-pci');
  return a;
}

export function start(spec, opts) {
  return untilLoaded(spec, () => launch(spec, opts).catch(async (e) => {
    // without a QEMU, the TPM started for it would go on for good
    if (!status(spec.id).running) await stopTpm(paths(spec.id));
    throw e;
  }));
}

/** Installing from a disc made for the other kind of CPU ends in the UEFI shell: say so. */
async function checkInstallerCpu(spec) {
  if (!spec.iso || !spec.bootFromCd || spec.sourceImage) return;
  const isoArch = isoEfiArch(dataPath(spec.iso));
  if (!isoArch || isoArch === 'both' || isoArch === spec.arch) return;
  const fresh = await (async () => { try { return JSON.parse((await run(which('qemu-img'), ['info', '-U', '--output=json', paths(spec.id).disk])).stdout)['actual-size'] < 200 * 1024 * 1024; } catch { return true; } })();
  if (!fresh) return;
  const name = path.basename(spec.iso);
  const want = spec.arch === 'aarch64' ? 'ARM64' : 'x64 (Intel/AMD)';
  throw err409(`${name} is an installer for ${isoArch === 'aarch64' ? 'ARM64' : 'x64 (Intel/AMD)'} PCs, but this VM is ${want}, so its firmware can't start it and you'd end up in the UEFI shell. Choose an ${want} ISO as the installer in Settings${spec.os === 'windows' && spec.arch === 'aarch64' ? ' (Windows 11 for ARM64 is at microsoft.com/software-download/windows11arm64)' : ''}, or untick "Boot from the installer ISO".`);
}

/** The UEFI firmware's code for a VM, with its variables in place, or null for a BIOS. */
function uefiCode(spec, p, bin) {
  const kind = firmwareOf(spec);
  if (kind === 'bios') return null;
  if (kind === 'secure') {
    const secure = secureFirmware(spec.arch);
    ensureVars(p, secure, 'secure');
    return secure.code;
  }
  const fw = findFirmware(spec.arch, bin);
  if (!fw) throw new Error(`UEFI firmware for ${spec.arch} not found (set VMM_FIRMWARE_DIR)`);
  ensureVars(p, fw, 'standard');
  const padded = path.join(p.dir, 'efi-code.fd');
  return fs.existsSync(padded) ? padded : fw.code;
}

/**
 * Starts the VM's TPM, if it has one: { tpm, tpmDevice: the device QEMU needs, or null for its usual one, tpmWarning }.
 * had: what the saved memory was saved with (false for none, true for the usual device, or the device): a newer QEMU can have a better one.
 */
async function tpmFor(spec, p, { bin, accel, password, had }) {
  if (!spec.tpm || had === false) return { tpm: false, tpmDevice: null, tpmWarning: null };
  let tpmDevice = null;
  let tpmWarning = null;
  // Apple's hypervisor rejects the ARM TIS TPM's 1 KiB PPI memory region (QEMU aborts with
  // HV_BAD_ARGUMENT, qemu-project/qemu#4663). Turning PPI off avoids it; the TPM itself works.
  if (had) tpmDevice = had === true ? null : had;
  else if (spec.arch === 'aarch64' && accel === 'hvf') {
    if (deviceSupported(bin, 'tpm-crb-device')) tpmDevice = 'tpm-crb-device';
    else if (!deviceHasProp(bin, 'tpm-tis-device', 'ppi')) tpmDevice = 'tpm-tis-device';
    else if (deviceSupported(bin, 'tpm-tis-device')) tpmDevice = 'tpm-tis-device,ppi=off';
    else tpmWarning = "This QEMU can't give ARM VMs a TPM on a Mac (update QEMU with brew upgrade qemu), so the VM started without one. Windows setup: press Shift+F10 and run reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1.";
  }
  return { tpm: tpmWarning ? false : await startTpm(p, password), tpmDevice, tpmWarning };
}

/**
 * What this start gave the VM, kept beside it: a suspended state or a live snapshot only loads
 * into the same hardware. plainArgs: args without the front ports and what only this start needs.
 */
function startRecord(spec, { args, plainArgs, bin, tpm, drivers, ghostShares, places }) {
  return {
    argsHash: argsHash(plainArgs),
    baseHash: baseArgsHash(plainArgs),
    loose: looseHashes(plainArgs),
    nameless: namelessHashes(plainArgs),
    usb: spec.usb || [],
    drivers,
    hardware: hardwareOf(args),
    places,
    firmware: firmwareOf(spec),
    shares: [...shareSlots(spec.shares).map(({ sh, slot }) => ({ tag: sh.tag, slot })), ...ghostShares],
    tpm,
    ...(spec.disguise ? { copy: copyHash(plainArgs, spec.id) } : {}),
    bin: path.basename(bin),
    ...(hasUsbSound(args) ? { usbSound: true } : {}),
  };
}

/**
 * The arguments that load a suspended VM's saved state: args when they describe the hardware it
 * was suspended with. Throws when that has changed. argsWith(vdagent): builds args again.
 */
function argsLikeSaved(spec, { args, argsWith, saved, fronts, bin, shareChange }) {
  // a live shared-folder change (sharesLive) may differ in its shared folders only
  const fits = (now) => {
    const loose = looseHashes(now);
    if (saved?.nameless && saved.nameless[shareChange ? 'base' : 'args'] === namelessHashes(now)[shareChange ? 'base' : 'args']) return true;
    return shareChange ? (saved?.baseHash && saved.baseHash === baseArgsHash(now)) || (saved?.loose && saved.loose.base === loose.base)
      : saved?.argsHash === argsHash(now) || (saved?.loose && saved.loose.args === loose.args)
        || (!!spec.looksLike && !!saved?.copy && saved.copy === copyHash(now, spec.id));
  };
  // moved to or from another drive since: the same hardware, with its sockets elsewhere
  const fitsSaved = (list) => {
    const now = withoutFronts(list, fronts);
    return fits(now) || fits(withMovedSockets(now, spec.id));
  };
  // ARM VMs suspended before StackMini gave them the shared clipboard go on without it until their next real start
  if (saved && !fitsSaved(args)) {
    const without = argsWith(false);
    args = [without, withoutOwnNats(args), withoutOwnNats(without)].find(fitsSaved) || args;
  }
  if (!saved || !fitsSaved(args) || saved.bin !== path.basename(bin)) {
    throw err409("This VM's settings changed since it was suspended, so its saved state can't be loaded. Discard the saved state to start it fresh.");
  }
  return args;
}

/** like: what the VM had when a live snapshot was taken, for loading that: { machine, usb, drivers, tpm, shares, hardware, firmware } (samemachine.js). */
async function launch(spec, { paused = false, shareChange = false, like = null } = {}) {
  const p = paths(spec.id);
  if (status(spec.id).running) return { ok: true, already: true };
  const resuming = fs.existsSync(p.state);
  const saved = resuming ? readJsonFile(p.stateInfo) : null;
  const had = saved || like;
  // "At every start" may have been ticked or unticked since: that is for the next real start
  if (had?.usb) spec = { ...spec, usb: had.usb };
  const { usb, drives } = had ? { usb: spec.usb, drives: [] } : await withoutDrives(spec.usb);
  if (drives.length) spec = { ...spec, usb };
  const usbWarning = drives.length ? `${drives.map((d) => d.name || 'A USB drive').join(', ')} stayed with macOS: a VM can't take a drive from it. Untick "At every start" for it.` : null;
  // an isolated VM starts locked down, whatever its saved settings say (see isolation.js)
  if (spec.isolated) {
    if (shareChange) throw err409("This VM is isolated, so it can't have shared folders.");
    spec = isolation.lockDown(spec);
  }
  const bin = which(BIN[spec.arch]);
  if (!bin) throw new Error(`${BIN[spec.arch]} not found. Install QEMU (brew install qemu).`);
  await checkInstallerCpu(spec);
  const encrypted = crypt.isEncrypted(spec.id);
  const password = encrypted ? crypt.passwordFor(spec.id) : null; // 423 when locked
  await prepare(spec);
  if (p.sockDir !== p.dir) fs.mkdirSync(p.sockDir, { recursive: true, mode: 0o700 });

  const fwCode = uefiCode(spec, p, bin);
  const accel = accelFor(spec.arch);
  const { geometry, windows95 } = legacyWindows(spec) === '9x' ? await oldWindowsDisk(spec.id) : { geometry: '', windows95: false };
  const { tpm, tpmDevice, tpmWarning } = await tpmFor(spec, p, { bin, accel, password, had: had?.tpm });

  for (const f of [p.vnc, p.qmp, p.pid, p.qga, p.paused, ...(fs.existsSync(p.state) ? [] : [p.linkDown]), monitorSock(p, 1), monitorSock(p, 2), monitorSock(p, 3)]) try { fs.unlinkSync(f); } catch {}
  freshrestart.forget(spec.id); // a new QEMU restarts by itself again
  const fronts = await withInnerPorts(frontedForwards(spec));
  const netw = qemuNetwork(spec, forwardsString(spec, fronts));
  const extraNets = extraNetworks(spec);
  const wraps = [netw, ...extraNets].filter((n) => n.wrap);
  if (wraps.length > 1) throw bad('On a Mac, only one network card per VM can be bridged');
  if (!netw.wrap && wraps.length) netw.wrap = wraps[0].wrap;
  leaveInternalNetworks(spec.id);
  for (const n of [netw, ...extraNets]) if (n.hub) await internalHub(n.hub);
  for (const sh of spec.shares || []) {
    if (resuming && !fs.existsSync(sh.path)) throw err409(`The shared folder ${sh.path} is gone. This suspended VM can only go on with it: put it back, or make an empty folder there.`);
    checkSharePath(sh.path);
  }
  const keyFile = path.join(p.dir, '.unlock-key');
  // Windows installer: a disc with the VirtIO drivers where Setup finds them by itself
  let drivers = {};
  const driversFile = path.join(p.dir, DRIVERS_ISO);
  if (!resuming && !like) drivers = await windowsDriversDisc(spec, p.dir).catch((e) => ({ warning: `Couldn't prepare the VirtIO drivers for Windows Setup: ${e.message}` }));
  // same devices as when it was saved, whatever disc went in or out since (older versions didn't note it)
  else if ((had?.drivers ?? (spec.os === 'windows' && spec.iso && spec.bootFromCd !== false)) && fs.existsSync(driversFile)) drivers = { file: driversFile };
  // shared folders removed while the VM ran stay as empty devices until it really restarts
  // (a live snapshot's memory also has a place for the ones removed since)
  if (!fs.existsSync(p.state) && !shareChange) {
    const taken = new Set(shareSlots(spec.shares).map((x) => x.slot));
    setRemovedShares(spec.id, spec.isolated ? [] : (like?.shares || []).filter((g) => !taken.has(g.slot)));
  }
  const ghostShares = spec.isolated ? [] : removedShares(spec.id);
  const emptyShare = path.join(p.dir, 'removed-share');
  if (ghostShares.length) fs.mkdirSync(emptyShare, { recursive: true, mode: 0o500 });
  // a saved memory needs its cards where they were when it was saved; a file check's VM looks like another one
  const places = spec.disguise ? null : had ? had.places : lastPlaces(p.dir);
  const argsWith = (vdagent) => keepPlaces(buildArgs(spec, { p, accel, geometry, ghostShares, emptyShare, fwCode, tpm, tpmDevice, driversIso: drivers.file || null, net: netw, extraNets, vdagent, platform: process.platform, keyFile: encrypted ? keyFile : null }), places);
  let args = argsWith(vdagentSupported(bin));
  if (spec.isolated) isolation.checkArgs(args);
  isolation.mark(p.dir, !!spec.isolated);
  // Suspended earlier: load the saved memory instead of booting. The hardware must be exactly
  // what it was when the VM was suspended, or QEMU can't load the state.
  if (resuming) {
    args = argsLikeSaved(spec, { args, argsWith, saved, fronts, bin, shareChange });
    args.push('-incoming', `file:${p.state}`);
  } else if (paused) {
    args.push('-S'); // CPUs stay stopped until told to run (used to load a snapshot first)
  }
  const changed = !resuming && hardwareChanged(like?.hardware, hardwareOf(args));
  if (changed) throw err409(`${changed}, so it can't be loaded. Change that back in the VM's settings, then restore the snapshot.`);
  const exact = withMachine(args, resuming ? machineInState(p.state) : like?.machine);
  const launchArgs = resuming ? withoutUsbSound(exact) : exact; // the sound comes back once the state is loaded
  const env = { ...process.env };
  // -daemonize forks without exec. On macOS, Hypervisor.framework later sets up Objective-C
  // classes in that child (saving the GIC state when suspending), and the Objective-C runtime
  // kills a forked child that does that. QEMU never relies on what the check protects.
  if (process.platform === 'darwin') env.OBJC_DISABLE_INITIALIZE_FORK_SAFETY = 'YES';
  let warning = [tpmWarning, drivers.warning, usbWarning].filter(Boolean).join(' ') || null;
  const block = hostBlock(spec, { hubs: [netw, ...extraNets].filter((n) => n.hub).map((n) => n.hub.port) });
  if (block.warning && !warning) warning = block.warning;
  const cmd = [...(netw.wrap || []), ...block.wrap, bin, ...launchArgs];
  const plainArgs = withoutFronts(args, fronts).filter((x, i) => !(x === '-incoming' || args[i - 1] === '-incoming' || x === '-S'));
  fs.writeFileSync(p.stateInfo + '.next', JSON.stringify(startRecord(spec, { args, plainArgs, bin, tpm: tpm && (tpmDevice || true), drivers: !!drivers.file, ghostShares, places })));
  notePlaces(p.dir, placesOf(args));
  fs.writeFileSync(path.join(p.dir, 'last-command.txt'), cmd.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ') + '\n');
  fs.writeFileSync(p.net, JSON.stringify({ mode: ['bridged', 'internal', 'none'].includes(spec.network?.mode) ? spec.network.mode : 'nat', iface: spec.network?.iface || null, rdp: rdpPort(spec), ...(fronts.length ? { fronts } : {}) }));
  forgetIp(spec.id);
  await openFronts(spec.id, fronts);
  // the password reaches QEMU through a 0600 file that's deleted once QEMU has opened the disks
  if (encrypted) fs.writeFileSync(keyFile, password, { mode: 0o600 });
  try {
    await run(cmd[0], cmd.slice(1), { cwd: p.dir, env }).catch((e) => {
      // a macOS update may break sandbox-exec: the VM still starts then, and says what it lost
      if (!block.wrap.length || !/sandbox-exec: /.test(e.stderr || '')) throw e;
      const plain = [...(netw.wrap || []), bin, ...launchArgs];
      warning = `This VM can reach services on your Mac: ${e.stderr.trim().slice(0, 200)}`;
      return run(plain[0], plain.slice(1), { cwd: p.dir, env });
    });
    frontsReady(spec.id);
  } catch (e) {
    closeFronts(spec.id);
    const taken = /host forwarding rule '(?:tcp|udp):[^:']*:(\d+)-/.exec(e.message);
    if (taken) throw err409(`Port ${taken[1]} is used by another program or VM. Choose another port under Forwarded ports.`);
    throw Object.assign(new Error(e.message.replace(/\s+/g, ' ').slice(0, 800)), e.status ? { status: e.status } : {});
  } finally {
    if (encrypted) fs.rmSync(keyFile, { force: true });
  }
  if (windows95 && accel === 'tcg') await startSlow(spec.id, { goesOn: resuming || paused });
  if (resuming) await finishResume(p, spec.id);
  if (!resuming && !paused) pressBootKey(spec).catch(() => {});
  const cpu = applyCpuLimits(spec);
  if (cpu.warning && !warning) warning = cpu.warning;
  // "Allow Remote Desktop from my network": opened through the monitor, not the command line, so
  // the Mac's address (which DHCP can change) never changes the VM's saved-state checks
  if (spec.rdp?.lan && rdpPort(spec)) {
    try { await setRdpLan(spec.id, true); } catch (e) { if (!warning) warning = `Remote Desktop from your network isn't open: ${e.message}`; }
  }
  return { ok: true, accel, tpm, ...(resuming ? { resumed: true } : {}), ...(warning ? { warning } : {}) };
}

const turnedOff = new Set(); // pids of QEMUs that stop() ended by force
/** Did somebody turn this QEMU off? Then it didn't fail, and it isn't started again. */
export const wasTurnedOff = (pid) => turnedOff.has(pid);

export async function stop(id, { force = false } = {}) {
  const p = paths(id);
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
  if (force) turnedOff.add(st.pid);
  cpulimit.release(id); // a VM held in SIGSTOP can't shut down
  if (force) {
    try { await qmp(p.qmp, 'quit'); } catch {}
    // QEMU can take a moment to tear down; don't leave it hanging
    for (let i = 0; i < 30 && pidAlive(st.pid); i++) await sleep(100);
    if (pidAlive(st.pid)) try { process.kill(st.pid, 'SIGKILL'); } catch {}
  } else {
    // a paused guest can't react to the power button
    if (st.paused) await resume(id);
    await qmp(p.qmp, 'system_powerdown');
  }
  return { ok: true };
}

/** When the VM was suspended, or paused (ms since 1970); NaN when it isn't. */
export function suspendedAt(id) {
  try { return Date.parse(JSON.parse(fs.readFileSync(paths(id).stateInfo, 'utf8')).suspendedAt); } catch { return NaN; }
}
export function pausedAt(id) {
  try { return fs.statSync(paths(id).paused).mtimeMs; } catch { return NaN; }
}

export async function resume(id) {
  const p = paths(id);
  if (!status(id).running) throw err409('The VM is not running');
  await qmp(p.qmp, 'cont');
  fs.rmSync(p.paused, { force: true });
  diskErrors.delete(id); // still full? then it freezes again, and the next check says so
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
  if (!st.running) throw err409('The VM is not running');
  if (crypt.isEncrypted(id)) throw err409("Encrypted VMs can't be suspended, because their memory would be saved to disk unencrypted. Shut it down instead.");
  const info = JSON.parse(fs.readFileSync(p.stateInfo + '.next', 'utf8'));
  const tmp = p.state + '.partial';
  fs.rmSync(tmp, { force: true });
  const room = roomCheck(p.dir, { keepFree: 1024 ** 3 });
  const s = await QmpSession.open(p.qmp);
  try {
    room();
    await freshrestart.endAtRestart(s, id); // for when it can't be saved and goes on
    fs.writeFileSync(tmp, ''); // with it, settle() lets the VM go on if the runner ends before the save has begun
    await s.cmd('stop');
    let sound = false;
    let liveUsb = [];
    try {
      liveUsb = await unplugLiveUsb(s);
      sound = await unplugSound(s, p);
      // QEMU saves at most 128 MB a second otherwise, however fast the drive is
      await s.cmd('migrate-set-parameters', { 'max-bandwidth': 0 }).catch(() => {});
      await s.cmd('migrate', { uri: `file:${tmp}` });
      for (let i = 0; ; i++) {
        const m = await s.cmd('query-migrate');
        if (m.status === 'completed') break;
        if (m.status === 'failed' || m.status === 'cancelled') throw new Error(m['error-desc'] || `saving failed (${m.status})`);
        if (i > 18000) throw new Error('saving the VM took longer than 30 minutes');
        if (i % 10 === 9) room();
        await sleep(100);
      }
      await onDisk(tmp); // QEMU ends below, and then this is the only copy of the VM's memory
    } catch (e) {
      // couldn't save: keep the VM running as it was. A save that still goes on would stop it again at its end
      await s.cmd('migrate_cancel').catch(() => {});
      for (let i = 0; i < 100 && ['setup', 'active', 'device', 'cancelling'].includes((await s.cmd('query-migrate').catch(() => null))?.status); i++) await sleep(100);
      fs.rmSync(tmp, { force: true });
      if (sound) await plugSound(s);
      await plugLiveUsb(s, liveUsb);
      if (!fs.existsSync(p.paused)) await s.cmd('cont').catch(() => {});
      throw err409(`Couldn't suspend the VM: ${whyNotSaved(e.message).replace(/\.$/, '')}. It's still running.`);
    }
    fs.writeFileSync(p.stateInfo, JSON.stringify({ ...info, suspendedAt: new Date().toISOString(), liveUsb }));
    fs.renameSync(tmp, p.state);
    await s.cmd('quit').catch(() => {});
  } finally {
    s.close();
  }
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(100);
  if (pidAlive(st.pid)) try { process.kill(st.pid, 'SIGKILL'); } catch {}
  fs.rmSync(p.paused, { force: true });
  return { ok: true, bytes: fs.statSync(p.state).size };
}

/**
 * After QEMU has loaded a saved state: drop the state file and start the guest. The file must
 * never outlive that moment: loading old memory onto a disk that has changed since ruins the
 * guest's files. So the file goes before the guest runs, and a QEMU that couldn't load it is
 * ended before the file is kept for another try.
 */
export async function finishResume(p, id, { timeoutMs = 30 * 60e3 } = {}) {
  const other = madeByOther(machineInState(p.state));
  const kept = `${other ? ` ${other}` : ''} It's kept, so nothing is lost.${other ? ' If it never loads, discard it to start the VM fresh.' : ''}`;
  const pid = readPid(p.pid);
  const refused = (why) => Object.assign(new Error(`${why}${kept}`), { notLoaded: !other && !wasTurnedOff(pid) });
  const until = Date.now() + timeoutMs; // a lot of memory on a slow drive takes minutes
  for (let i = 0; ; i++) {
    const st = await qmp(p.qmp, 'query-status').catch(() => null);
    if (st && st.status !== 'inmigrate') {
      const liveUsb = readJsonFile(p.stateInfo)?.liveUsb || [];
      discardState(p);
      await restoreSound(p);
      const s = await QmpSession.open(p.qmp).catch((e) => console.error(`vm ${id}: couldn't look at its network cable: ${e.message}`));
      if (s) try { await restoreCable(s, p); await plugLiveUsb(s, liveUsb); } finally { s.close(); }
      if (st.status !== 'running') {
        await qmp(p.qmp, 'cont').catch((e) => {
          fs.writeFileSync(p.paused, ''); // so the page offers Resume
          throw new Error(`The VM is back, but still paused (${e.message}). Click Resume.`);
        });
      }
      return;
    }
    // QEMU quit while loading (it rejected the state): keep the saved state for another try
    if (!st && i > 5 && !pidAlive(readPid(p.pid))) throw refused('QEMU stopped while loading the saved state.');
    const m = await qmp(p.qmp, 'query-migrate').catch(() => null);
    const why = m?.status === 'failed' ? `Couldn't load the saved state: ${m['error-desc'] || 'failed'}.` : Date.now() > until ? "The saved state didn't load in time." : null;
    if (why) {
      const e = refused(why);
      await stop(id, { force: true }).catch(() => {});
      throw e;
    }
    await sleep(100);
  }
}

/**
 * The runner starts: finish what an earlier runner was in the middle of. A VM that was being
 * suspended is frozen until someone lets it go on; one that was loading its saved state still
 * has the state file, which must go (see finishResume).
 */
export async function settle(id) {
  const p = paths(id);
  const st = status(id);
  const partial = p.state + '.partial';
  if (!st.running) {
    fs.rmSync(partial, { force: true });
    removeHalfCopies(p.dir);
    return null;
  }
  if (fs.existsSync(p.state)) {
    const now = await qmp(p.qmp, 'query-status');
    if (now.status !== 'postmigrate') {
      await finishResume(p, id);
      return 'resumed';
    }
    // everything was saved and QEMU was about to quit
    if (!fs.existsSync(p.stateInfo)) fs.copyFileSync(p.stateInfo + '.next', p.stateInfo);
    await stop(id, { force: true });
    fs.rmSync(p.paused, { force: true });
    return 'suspended';
  }
  if (fs.existsSync(partial)) {
    await qmp(p.qmp, 'migrate_cancel').catch(() => {});
    // cancelling takes a moment, and the guest can't go on before that
    for (let i = 0; i < 100; i++) {
      const m = await qmp(p.qmp, 'query-migrate').catch(() => null);
      if (!['setup', 'active', 'device', 'cancelling'].includes(m?.status)) break;
      await sleep(100);
    }
    await restoreSound(p);
    if (!fs.existsSync(p.paused)) await qmp(p.qmp, 'cont');
    fs.rmSync(partial, { force: true });
    return 'continued';
  }
  await restoreSound(p); // a live snapshot was being taken or loaded
  return null;
}

/** Copies of the disks that a runner that stopped halfway left behind (compacting, encrypting, importing): each is as big as a disk. */
function removeHalfCopies(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch {} // its drive isn't connected
  // once the boot disk has changed over to its encrypted copy, the other copies are needed
  const early = names.includes('disk.qcow2.crypt');
  for (const n of names) {
    const kind = /^disk(-d[1-8])?\.qcow2\.(compact|crypt|tmp)$/.exec(n)?.[2];
    if (kind && (kind !== 'crypt' || early)) fs.rmSync(path.join(dir, n), { force: true });
  }
}

function discardState(p) {
  fs.rmSync(p.state, { force: true });
  fs.rmSync(p.stateInfo, { force: true });
}

/** Throw away a suspended VM's saved memory; the next start boots it fresh. */
export function discardSuspend(id) {
  if (status(id).running) throw err409('The VM is running');
  discardState(paths(id));
  return { ok: true };
}

/** Deletes a VM: into Recently deleted with { trash: { entry } }, else for good. */
export async function remove(id, { trash = null } = {}) {
  const p = paths(id);
  crypt.forget(id);
  await stop(id, { force: true }).catch(() => {});
  const tp = readPid(p.tpmPid);
  if (vmProcessAlive(p.tpmPid, id)) try { process.kill(tp, 'SIGTERM'); } catch {}
  for (let i = 0; i < 20 && status(id).running; i++) await sleep(100);
  // never delete the files of a VM that is still using them
  if (status(id).running) throw err409("The VM couldn't be turned off, so it wasn't deleted. Try Force off first.");
  leaveInternalNetworks(id);
  // the socket folder of a VM on another drive (see sockDir); a restored VM makes a new one
  if (p.sockDir !== p.dir) fs.rmSync(p.sockDir, { recursive: true, force: true });
  if (trash) return { ok: true, trash: moveToTrash(id, { entry: trash.entry || null }) };
  removeVmDir(id);
  return { ok: true };
}

/** Which sound card a VM gets: null (off), 'hda' (Intel HD Audio), 'usb' (USB audio), 'ac97' (Intel AC'97) or 'sb16' (Sound Blaster 16). */
export function audioDevice(spec) {
  const mode = spec.audio || 'off';
  if (mode === 'off') return null;
  // 95 and 98 only have a driver for the Sound Blaster 16. Me also has one for the AC'97, and finds
  // that PCI card by itself; the Sound Blaster has to be searched for in Add New Hardware.
  if (legacyWindows(spec) === '9x') return mode === 'ac97' ? 'ac97' : 'sb16';
  if (mode === 'ac97' && spec.arch === 'x86_64') return 'ac97';
  if (mode === 'hda' || mode === 'usb') return mode;
  // auto: HD Audio has inbox drivers on x86 Windows and Linux; Windows on ARM ships the
  // USB Audio class driver, so ARM Windows gets USB audio
  // XP has no HD Audio driver but does have one for the Intel AC'97
  if (legacyWindows(spec) === 'xp') return 'ac97';
  return spec.arch === 'aarch64' && spec.os === 'windows' ? 'usb' : 'hda';
}

/** A host folder that may be shared with a VM. Throws with a readable message otherwise. */
export function checkSharePath(p) {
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
