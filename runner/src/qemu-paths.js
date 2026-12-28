// Where a QEMU VM's files are, and whether it is running.
import * as cpulimit from './cpulimit.js';
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, vmDir, vmProcessAlive, readPid } from './util.js';
import { macFor, bridgedIp } from './network.js';
import { vmLocation } from './storage.js';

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
  return runDir(id);
}
const runDir = (id) => path.join(DATA_DIR, 'run', id);

const tpmSockIn = (dir, sock) => (sock === dir ? path.join(dir, 'tpm', 'swtpm.sock') : path.join(sock, 'swtpm.sock'));

/** QEMU arguments with the sockets in the other place they can be: that changes when a VM moves to or from another drive. */
export function withMovedSockets(args, id) {
  const dir = vmDir(id);
  const from = sockDir(id, dir);
  const to = from === dir ? runDir(id) : dir;
  return args.map((x) => x.replaceAll(tpmSockIn(dir, from), tpmSockIn(dir, to)).replaceAll(`${from}/qmp.sock`, `${to}/qmp.sock`)
    .replaceAll(`${from}/qga.sock`, `${to}/qga.sock`).replaceAll(`${from}/vnc`, `${to}/vnc`));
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
    tpmSock: tpmSockIn(dir, sock),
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
export const monitorSock = (p, head) => path.join(p.sockDir || p.dir, `vnc-${head}.sock`);

/** VMs that QEMU froze because a disk couldn't be written: id -> { pid, why: 'full' | 'failed' } (kept by checkDiskErrors). */
export const diskErrors = new Map();

export function status(id) {
  const p = paths(id);
  const pid = readPid(p.pid);
  const running = vmProcessAlive(p.pid, id);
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
  const frozen = running && diskErrors.get(id)?.pid === pid ? diskErrors.get(id).why : null;
  return { running, pid: running ? pid : null,
    // QEMU removes its pid file when it ends properly; one that was killed or crashed leaves it behind
    crashed: !running && !!pid,
    consoleReady: running && fs.existsSync(p.vnc), network, ip, mac: macFor(id),
    paused: running && (!!frozen || fs.existsSync(p.paused)), ...(frozen ? { diskError: frozen } : {}), suspended: !running && fs.existsSync(p.state),
    cableConnected: !(running && fs.existsSync(p.linkDown)),
    cpuCap: running ? cpulimit.capOf(id) : null,
    ...(() => { try { return { encryption: crypt.info(id) }; } catch { return {}; } })(),
    location: loc ? { path: loc.path, external: loc.external, available: loc.available } : null };
}

export function requireStopped(id, what, { allowSuspended = false } = {}) {
  if (!fs.existsSync(vmDir(id))) throw Object.assign(new Error("This VM's folder isn't there. Is its drive connected?"), { status: 409 });
  const st = status(id);
  if (st.running) throw Object.assign(new Error(`Shut the VM down before you ${what}`), { status: 409 });
  if (st.suspended && !allowSuspended) {
    throw Object.assign(new Error(`The VM is suspended. Start it and shut it down (or discard its saved state) before you ${what}`), { status: 409 });
  }
}

export const err409 = (m) => Object.assign(new Error(m), { status: 409 });
