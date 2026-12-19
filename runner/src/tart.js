// macOS guests via Tart (https://tart.run), which wraps Apple's Virtualization.framework.
// QEMU cannot boot macOS on Apple Silicon, so this is the only practical engine for it.
import { checkSharePath } from './qemu.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { removeVmDir } from './storage.js';
import { vncScreenshot } from './vncshot.js';
import { which, run, vmDir, pidAlive, readPid, tailFile, sleep, hostArch } from './util.js';

const jobs = new Map(); // id -> { state, error }
const INTERRUPTED = 'the download or install stopped when the StackMini runner restarted';
/** A 'creating' state left on disk with no create job in this runner: a restart cut it off. */
const interrupted = (id, st) => st?.state === 'creating' && !jobs.has(id);

export function tartInfo() {
  const bin = which('tart');
  return { available: !!bin && process.platform === 'darwin' && hostArch() === 'aarch64', path: bin };
}

const vmName = (id) => `vmm-${id}`;
const ipCache = new Map();

function tartIp(id, network) {
  const c = ipCache.get(id) || { ip: null, at: 0, busy: false };
  ipCache.set(id, c);
  if (!c.busy && Date.now() - c.at > (c.ip ? 30_000 : 5_000)) {
    c.busy = true;
    run(which('tart'), ['ip', vmName(id), ...(network === 'bridged' ? ['--resolver=arp'] : [])], { timeout: 4000 })
      .then(({ stdout }) => Object.assign(c, { ip: stdout.trim().split('\n')[0] || null }))
      .catch(() => {})
      .finally(() => Object.assign(c, { at: Date.now(), busy: false }));
  }
  return c.ip;
}

function paths(id) {
  const dir = vmDir(id);
  return {
    dir,
    pid: path.join(dir, 'tart.pid'),
    runLog: path.join(dir, 'tart-run.log'),
    createLog: path.join(dir, 'tart-create.log'),
    state: path.join(dir, 'tart-state.json'),
  };
}

function writeState(p, state) {
  fs.writeFileSync(p.state, JSON.stringify(state));
}

function readState(p) {
  try {
    return JSON.parse(fs.readFileSync(p.state, 'utf8'));
  } catch {
    return null;
  }
}

function spawnLogged(bin, args, logFile) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(bin, args, { stdio: ['ignore', out, out] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`tart ${args[0]} exited with ${code}; see log`))));
  });
}

/** Create the macOS VM in the background: download IPSW + install, or clone a prebuilt image. */
export async function prepare(spec) {
  const bin = which('tart');
  if (!bin) throw new Error('tart not found. Install it with: brew install openai/tools/tart');
  const p = paths(spec.id);
  fs.mkdirSync(p.dir, { recursive: true });
  const existing = readState(p);
  if (existing?.state === 'ready' || (existing?.state === 'creating' && !interrupted(spec.id, existing))) return { ok: true, state: existing.state };

  writeState(p, { state: 'creating' });
  const name = vmName(spec.id);
  // An earlier try that failed or was cut off may have left a half-made Tart VM of this name.
  if (existing) await run(bin, ['delete', name]).catch(() => {});
  const diskGB = String(Math.max(30, parseInt(spec.diskGB, 10) || 80));
  const job = (async () => {
    try {
      if (spec.tart?.source === 'image') {
        const image = spec.tart.image || 'ghcr.io/cirruslabs/macos-sequoia-base:latest';
        if (!/^[\w.\-/:@]+$/.test(image)) throw new Error('bad image name');
        await spawnLogged(bin, ['clone', image, name], p.createLog);
        await spawnLogged(bin, ['set', name, '--disk-size', diskGB], p.createLog).catch(() => {});
      } else {
        const ipsw = spec.tart?.ipsw || 'latest';
        await spawnLogged(bin, ['create', name, '--from-ipsw', ipsw, '--disk-size', diskGB], p.createLog);
      }
      await applySettings(spec);
      writeState(p, { state: 'ready' });
    } catch (e) {
      writeState(p, { state: 'error', error: e.message });
    }
  })();
  jobs.set(spec.id, job);
  return { ok: true, state: 'creating' };
}

/**
 * Tart's --display value for a screen size: "1440x900" -> "1440x900px"; "1440x900@2x" (Retina)
 * -> "2880x1800px@144", which macOS shows as a HiDPI screen that looks like 1440 × 900.
 * null: leave the VM's display as it is.
 */
export function tartDisplay(screen) {
  const m = /^(\d{3,4})x(\d{3,4})(@2x)?$/.exec(String(screen || ''));
  if (!m) return null;
  const k = m[3] ? 2 : 1;
  return `${m[1] * k}x${m[2] * k}px${m[3] ? '@144' : ''}`;
}

async function applySettings(spec) {
  const bin = which('tart');
  const cpus = String(Math.max(2, parseInt(spec.cpus, 10) || 4));
  const mem = String(Math.max(4096, parseInt(spec.memoryMB, 10) || 8192));
  const display = tartDisplay(spec.screen);
  await run(bin, ['set', vmName(spec.id), '--cpu', cpus, '--memory', mem, ...(display ? ['--display', display] : [])]);
}

export async function start(spec) {
  const p = paths(spec.id);
  const st = readState(p);
  if (!st || st.state !== 'ready') throw new Error(st?.state === 'creating' ? 'macOS is still being installed' : 'VM is not ready');
  if (status(spec.id).running) return { ok: true, already: true };
  await applySettings(spec).catch(() => {});
  fs.writeFileSync(p.runLog, '');
  const out = fs.openSync(p.runLog, 'a');
  const runArgs = ['run', vmName(spec.id), '--no-graphics', '--vnc-experimental'];
  // Tart bridges natively through Virtualization.framework (no socket_vmnet needed)
  if (spec.network?.mode === 'bridged') runArgs.push(`--net-bridged=${spec.network.iface || 'en0'}`);
  // shared folders: macOS guests see them under /Volumes/My Shared Files/<tag>
  for (const sh of spec.shares || []) {
    if (sh.path.includes(':')) throw Object.assign(new Error(`Tart can't share a folder whose path contains ":" (${sh.path})`), { status: 400 });
    runArgs.push(`--dir=${sh.tag}:${checkSharePath(sh.path)}${sh.readonly ? ':ro' : ''}`);
  }
  fs.writeFileSync(path.join(p.dir, 'net.json'), JSON.stringify({ mode: spec.network?.mode === 'bridged' ? 'bridged' : 'nat' }));
  ipCache.delete(spec.id);
  const child = spawn(which('tart'), runArgs, {
    stdio: ['ignore', out, out],
    detached: true,
  });
  child.unref();
  fs.writeFileSync(p.pid, String(child.pid));
  // wait for the VNC endpoint to appear in the log
  for (let i = 0; i < 100; i++) {
    if (vncInfo(spec.id)) break;
    if (!pidAlive(child.pid)) throw new Error('tart run exited: ' + tailFile(p.runLog, 2000));
    await sleep(200);
  }
  return { ok: true, accel: 'Virtualization.framework' };
}

/** Parse "vnc://:password@127.0.0.1:5900" from tart's output. */
export function vncInfo(id) {
  const text = tailFile(paths(id).runLog, 16 * 1024);
  const m = text.match(/vnc:\/\/([^@\s]*)@([\w.\-]+):(\d+)/);
  if (!m) return null;
  const creds = decodeURIComponent(m[1]);
  const password = creds.includes(':') ? creds.slice(creds.indexOf(':') + 1) : creds;
  return { host: m[2] === 'localhost' ? '127.0.0.1' : m[2], port: parseInt(m[3], 10), password };
}

const NO_ADDRESS_AFTER_MS = 3 * 60_000;

export function status(id) {
  const p = paths(id);
  const pid = readPid(p.pid);
  const running = pidAlive(pid);
  const st = readState(p) || { state: 'missing' };
  let network = 'nat';
  try { network = JSON.parse(fs.readFileSync(path.join(p.dir, 'net.json'), 'utf8')).mode; } catch {}
  const ip = running ? tartIp(id, network) : null;
  let upMs = 0;
  try { if (running) upMs = Date.now() - fs.statSync(p.pid).mtimeMs; } catch {}
  return {
    running,
    network,
    ip,
    // NAT VMs get their address from macOS's own DHCP server. A VPN app that filters local
    // traffic (NordVPN, for one) can block it, and the VM then has no network at all.
    noAddress: running && network === 'nat' && !ip && upMs > NO_ADDRESS_AFTER_MS,
    pid: running ? pid : null,
    consoleReady: running && !!vncInfo(id),
    install: interrupted(id, st) ? 'error' : st.state,
    installError: interrupted(id, st) ? INTERRUPTED : st.error,
  };
}

export async function stop(id, { force = false } = {}) {
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
  if (force) {
    try { process.kill(st.pid, 'SIGKILL'); } catch {}
  } else {
    await run(which('tart'), ['stop', vmName(id), '--timeout', '60']).catch(() => process.kill(st.pid, 'SIGTERM'));
  }
  return { ok: true };
}

export async function reset(id) {
  throw new Error('Reset is not supported for macOS VMs; stop and start instead');
}

export async function remove(id) {
  await stop(id, { force: true }).catch(() => {});
  await sleep(500);
  const bin = which('tart');
  if (bin) {
    for (const sn of readSnaps(id)) await run(bin, ['delete', snapName(id, sn.name)]).catch(() => {});
    await run(bin, ['delete', vmName(id)]).catch(() => {});
  }
  removeVmDir(id);
  return { ok: true };
}

export function consoleTarget(id) {
  const v = vncInfo(id);
  if (!v) throw new Error('console not ready');
  return v;
}

export function log(id) {
  const p = paths(id);
  return { install: tailFile(p.createLog, 16 * 1024), run: tailFile(p.runLog, 16 * 1024) };
}

export async function setTemplate() {
  return { ok: true }; // Tart clones are copy-on-write (APFS), so templates need no special handling
}

export async function clone(id, spec) {
  if (status(id).running) throw Object.assign(new Error('Shut the VM down before you clone it'), { status: 409 });
  const p = paths(spec.id);
  fs.mkdirSync(p.dir, { recursive: true });
  writeState(p, { state: 'creating' });
  jobs.set(spec.id, true);
  try {
    await spawnLogged(which('tart'), ['clone', vmName(id), vmName(spec.id)], p.createLog);
    await applySettings(spec);
    writeState(p, { state: 'ready' });
  } catch (e) {
    writeState(p, { state: 'error', error: e.message });
    throw e;
  }
  return { ok: true };
}

// ---------- snapshots: instant APFS copy-on-write clones of the VM in Tart's storage ----------
// A snapshot "x" of VM vmm-<id> is the Tart VM vmm-<id>.snap.x. Taking one costs no space at
// first (APFS clones share blocks); restoring swaps the VM for a fresh clone of the snapshot.
const SNAP_RE = /^[\w.\-]{1,40}$/;
const snapName = (id, name) => `${vmName(id)}.snap.${name}`;
const snapFile = (id) => path.join(paths(id).dir, 'snapshots.json');
const readSnaps = (id) => { try { return JSON.parse(fs.readFileSync(snapFile(id), 'utf8')); } catch { return []; } };
const writeSnaps = (id, list) => fs.writeFileSync(snapFile(id), JSON.stringify(list, null, 2));
const err = (m, status = 400) => Object.assign(new Error(m), { status });

function requireReady(id, what) {
  if (status(id).running) throw err(`Shut the VM down before you ${what}`, 409);
  const st = readState(paths(id));
  if (!st || st.state !== 'ready') throw err('The VM is not ready', 409);
}

/** The VM's config.json in Tart's storage (for keeping its MAC address across a restore). */
function tartConfig(name) {
  const home = process.env.TART_HOME || path.join(process.env.HOME || '', '.tart');
  return path.join(home, 'vms', name, 'config.json');
}

export async function listSnapshots(id) {
  return readSnaps(id).map(({ name, created }) => ({ name, created, live: false, memoryBytes: 0 }));
}

export async function createSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw err('Snapshot names: letters, numbers, . _ - (max 40)');
  requireReady(id, 'take a snapshot');
  const list = readSnaps(id);
  if (list.some((x) => x.name === name)) throw err('A snapshot with that name exists');
  await run(which('tart'), ['clone', vmName(id), snapName(id, name)]);
  writeSnaps(id, [...list, { name, created: new Date().toISOString() }]);
  return { ok: true, live: false };
}

export async function restoreSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw err('bad snapshot name');
  requireReady(id, 'restore a snapshot');
  if (!readSnaps(id).some((x) => x.name === name)) throw err('No such snapshot', 404);
  const bin = which('tart');
  const tmp = `${vmName(id)}.restoring`;
  await run(bin, ['delete', tmp]).catch(() => {});
  // clone first, so a failure leaves the VM as it was
  await run(bin, ['clone', snapName(id, name), tmp]);
  let mac = null;
  try { mac = JSON.parse(fs.readFileSync(tartConfig(vmName(id)), 'utf8')).macAddress; } catch {}
  await run(bin, ['delete', vmName(id)]);
  await run(bin, ['rename', tmp, vmName(id)]);
  if (mac) {
    // keep the VM's network identity (and with it its DHCP address)
    try {
      const f = tartConfig(vmName(id));
      const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      cfg.macAddress = mac;
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    } catch {}
  }
  return { ok: true, live: false };
}

export async function deleteSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw err('bad snapshot name');
  await run(which('tart'), ['delete', snapName(id, name)]).catch(() => {});
  writeSnaps(id, readSnaps(id).filter((x) => x.name !== name));
  return { ok: true };
}
// The card's screen picture, taken through the VM's VNC server (see vncshot.js). Pictures are
// reused for 2 s and only one is taken at a time per VM, so a page polling it doesn't pile up
// connections.
const shots = new Map(); // id -> { at, png, busy }
export async function screenshot(id) {
  if (!status(id).running) return null;
  const vnc = vncInfo(id);
  if (!vnc) return null;
  const c = shots.get(id) || {};
  if (c.png && Date.now() - c.at < 2000) return c.png;
  if (c.busy) return c.busy;
  c.busy = vncScreenshot(vnc).then((png) => Object.assign(c, { png, at: Date.now() }).png).finally(() => { c.busy = null; });
  shots.set(id, c);
  return c.busy;
}
export function diskUsage() { return 0; }
