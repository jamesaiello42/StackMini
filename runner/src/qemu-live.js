// Changes to a running VM: pause, media, network cable, CPU limit, keys and pictures of its screen.
import * as cpulimit from './cpulimit.js';
import fs from 'node:fs';
import path from 'node:path';
import { which, run, dataPath, pidAlive, readPid, tailFile, sleep } from './util.js';
import { qmp, QmpSession } from './qmp.js';
import { restoreInternalHubs } from './network.js';
import { lanAddress, lanForwardCommand } from './rdp.js';
import { paths, monitorSock, status, err409 } from './qemu-paths.js';

// ---------- pause / resume / suspend ----------
export async function pause(id) {
  const p = paths(id);
  if (!status(id).running) throw Object.assign(new Error('The VM is not running'), { status: 409 });
  await qmp(p.qmp, 'stop');
  fs.writeFileSync(p.paused, '');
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

export async function pressBootKey(spec) {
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
export function applyCpuLimits(spec) {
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
