// macOS guests via Tart (https://tart.run), which wraps Apple's Virtualization.framework.
// QEMU cannot boot macOS on Apple Silicon, so this is the only practical engine for it.
// Linux guests with "x86 apps (Rosetta)" also run here: only Virtualization.framework can give a
// Linux VM Apple's Rosetta, which runs x86_64 Linux programs at close to native speed.
import { checkSharePath } from './qemu.js';
import { buildSeed } from './cloudinit.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import dns from 'node:dns/promises';
import os from 'node:os';
import { removeVmDir } from './storage.js';
import { withVm } from './vmlock.js';
import { checkImage, checkIsImage } from './imagecheck.js';
import { autoInterface } from './network.js';
import { vncScreenshot } from './vncshot.js';
import { writeWhole } from './durable.js';
import { which, run, vmDir, pidAlive, vmProcessAlive, readPid, tailFile, headFile, sleep, hostArch, dataPath, DEFAULT_VMS_DIR, bad, err } from './util.js';

const jobs = new Map(); // id -> the promise of its setup
const setups = new Map(); // id -> { child, cancelled }: a setup that is going on, so deleting the VM can stop it
const INTERRUPTED = 'the download or install stopped when the StackMini runner restarted';
/** A 'creating' state left on disk with no create job in this runner: a restart cut it off. */
const interrupted = (id, st) => st?.state === 'creating' && !jobs.has(id);

export function tartInfo() {
  const bin = which('tart');
  const available = !!bin && process.platform === 'darwin' && hostArch() === 'aarch64';
  // Rosetta for Linux VMs; installed with `softwareupdate --install-rosetta`
  return { available, path: bin, rosetta: available && fs.existsSync('/Library/Apple/usr/libexec/oah/RosettaLinux') };
}

const vmName = (id) => `vmm-${id}`;
const ipCache = new Map();

/** The /24 (or smaller) around the Mac's IPv4 address on a network interface, as host addresses. */
export function lanAddresses(iface, ifaces = os.networkInterfaces()) {
  const a = (ifaces[iface] || []).find((x) => x.family === 'IPv4' && !x.internal);
  if (!a) return [];
  const n = (ip) => ip.split('.').reduce((v, o) => v * 256 + Number(o), 0);
  const mask = Math.max(n(a.netmask), n('255.255.255.0')); // never sweep more than 254 addresses
  const net = n(a.address) & mask, size = 2 ** 32 - mask;
  const out = [];
  for (let h = (net >>> 0) + 1; h < (net >>> 0) + size - 1; h++) {
    if (h !== n(a.address)) out.push([h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255].join('.'));
  }
  return out;
}

const arpNudged = new Map(); // iface -> last time
/**
 * A bridged Linux VM gets its address from the router, and `tart ip --resolver=arp` only finds it
 * once the Mac's ARP table has it. macOS guests announce themselves (Bonjour); a Linux server stays
 * quiet. Sending one tiny UDP packet to every address of the /24 makes the Mac ask (ARP) for each,
 * which fills the table. At most every 30 seconds per interface, only while an address is missing.
 */
function nudgeArp(iface) {
  if (Date.now() - (arpNudged.get(iface) || 0) < 30_000) return;
  arpNudged.set(iface, Date.now());
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => sock.close());
  const msg = Buffer.alloc(1);
  const list = lanAddresses(iface);
  let left = list.length;
  if (!left) return sock.close();
  for (const ip of list) sock.send(msg, 9, ip, () => { if (--left === 0) sock.close(); }); // 9 = discard
}

/** The host name a Linux VM got from its cloud-init seed. Clones made by older versions have no seed and kept the name. */
export function guestHostname(id) {
  const p = paths(id);
  try {
    const m = /local-hostname: ([a-z0-9-]+)\n/.exec(fs.readFileSync(p.seed, 'latin1'));
    if (m) return m[1];
  } catch {}
  return readState(p)?.hostname || null;
}

/** Whether another VM here has the same host name: the router's answer could then be either one. */
export function hostnameShared(id, name) {
  try { return fs.readdirSync(DEFAULT_VMS_DIR).some((x) => x !== id && /^[a-z0-9]+$/.test(x) && guestHostname(x) === name); } catch { return true; }
}

const answersPing = (ip) => run('/sbin/ping', ['-c', '1', '-t', '2', ip], { timeout: 4000 }).then(() => true, () => false);

/**
 * The address the router's DNS has for a bridged VM's host name. macOS can hide its ARP table from
 * programs started by Node (`arp -an` prints nothing), and then `tart ip --resolver=arp` never
 * finds the VM. Only an address on the bridged network counts; `answers` says whether it answered
 * a ping (an old lease, or a VM the Mac can't reach, doesn't).
 */
export async function ipByHostname(name, iface, { lookup = dns.lookup, ping = answersPing, ifaces } = {}) {
  if (!name || !iface) return null;
  try {
    const found = await lookup(name, { family: 4, all: true });
    const lan = lanAddresses(iface, ifaces);
    const ips = [...new Set(found.map((a) => a.address))].filter((ip) => lan.includes(ip));
    return ips.length === 1 ? { ip: ips[0], answers: await ping(ips[0]) } : null;
  } catch { return null; }
}

/** The VM's address as { ip }, or { ip: null, unconfirmed } when only the router says so. */
export async function findIp(id, network, { iface, linux } = {}) {
  const bridged = network === 'bridged';
  const ask = async (...how) => {
    const { stdout } = await run(which('tart'), ['ip', vmName(id), ...how], { timeout: 4000 }).catch(() => ({ stdout: '' }));
    const ip = stdout.trim().split('\n')[0];
    return net.isIPv4(ip) ? ip : null;
  };
  // With the ARP table hidden (see above), the VM itself can say it: Cirrus Labs' prebuilt macOS images have Tart's agent
  const ip = await ask(...(bridged ? ['--resolver=arp'] : [])) || (bridged && !linux ? await ask('--resolver=agent') : null);
  if (ip || !bridged || !linux) return { ip };
  const name = guestHostname(id);
  const found = name && !hostnameShared(id, name) ? await ipByHostname(name, iface) : null;
  if (!found) return { ip: null };
  return found.answers ? { ip: found.ip } : { ip: null, unconfirmed: found.ip };
}

function tartIp(id, network, { iface, linux } = {}) {
  const c = ipCache.get(id) || { ip: null, at: 0, busy: false };
  ipCache.set(id, c);
  if (!c.busy && Date.now() - c.at > (c.ip ? 30_000 : 5_000)) {
    c.busy = true;
    if (network === 'bridged' && linux && !c.ip && iface) { try { nudgeArp(iface); } catch {} }
    findIp(id, network, { iface, linux })
      .then(({ ip, unconfirmed = null }) => {
        // keep the last address when nothing was found, but not when it stopped answering
        if (ip || unconfirmed) c.ip = ip;
        c.unconfirmed = unconfirmed;
      })
      .catch(() => {})
      .finally(() => Object.assign(c, { at: Date.now(), busy: false }));
  }
  return c;
}

function paths(id) {
  const dir = vmDir(id);
  return {
    dir,
    pid: path.join(dir, 'tart.pid'),
    runLog: path.join(dir, 'tart-run.log'),
    lastRunLog: path.join(dir, 'tart-run.previous.log'),
    createLog: path.join(dir, 'tart-create.log'),
    state: path.join(dir, 'tart-state.json'),
    seed: path.join(dir, 'seed.iso'),
  };
}

const isLinux = (spec) => spec.os === 'linux';
/** Whether Tart's VM is a Linux one, from its config.json (stop() only has the id). */
function linuxVm(id) {
  try { return JSON.parse(fs.readFileSync(tartConfig(vmName(id)), 'utf8')).os === 'linux'; } catch { return false; }
}
/** Tart's own folder for a VM (disk.img, config.json). */
const tartVmDir = (name) => path.join(process.env.TART_HOME || path.join(process.env.HOME || '', '.tart'), 'vms', name);
const tartConfig = (name) => path.join(tartVmDir(name), 'config.json');

/** The cloud-init seed for a Linux VM: user, Rosetta setup, and DHCP by MAC address. */
export function linuxSeed(spec) {
  return buildSeed(spec.cloudInit || {}, { id: spec.id, hostname: spec.name, shares: [], rosetta: !!spec.rosetta, dhcpByMac: true });
}

/** A Linux VM from a cloud image: an empty Tart Linux VM whose disk is the image, made raw. */
async function createLinux(bin, spec, name, diskGB, logFile) {
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
  if (!spec.sourceImage) throw new Error('Linux VMs with Rosetta start from a cloud image (Quick create)');
  const src = dataPath(spec.sourceImage);
  if (!fs.existsSync(src)) throw new Error(`Image not found: ${path.basename(src)}`);
  await spawnLogged(bin, ['create', name, '--linux', '--disk-size', diskGB], logFile);
  checkIsImage(await checkImage(src, { folder: path.dirname(src) }), path.basename(src));
  const disk = path.join(tartVmDir(name), 'disk.img');
  // Virtualization.framework only reads raw disks
  await run(img, ['convert', '-O', 'raw', src, disk + '.tmp']);
  await run(img, ['resize', '-f', 'raw', disk + '.tmp', `${diskGB}G`]);
  fs.renameSync(disk + '.tmp', disk);
  fs.writeFileSync(paths(spec.id).seed, linuxSeed(spec));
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

function spawnLogged(bin, args, logFile, setup = null) {
  return new Promise((resolve, reject) => {
    if (setup?.cancelled) return reject(new Error('the VM was deleted'));
    const out = fs.openSync(logFile, 'a');
    const child = spawn(bin, args, { stdio: ['ignore', out, out] });
    fs.closeSync(out);
    if (setup) setup.child = child;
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
  const diskGB = isLinux(spec) ? String(Math.max(4, parseInt(spec.diskGB, 10) || 20)) : String(Math.max(30, parseInt(spec.diskGB, 10) || 80));
  const setup = { child: null, cancelled: false };
  setups.set(spec.id, setup);
  const job = (async () => {
    try {
      if (isLinux(spec)) {
        await createLinux(bin, spec, name, diskGB, p.createLog);
      } else if (spec.tart?.source === 'image') {
        const image = spec.tart.image || 'ghcr.io/cirruslabs/macos-sequoia-base:latest';
        if (!/^\w[\w.\-/:@]*$/.test(image)) throw new Error('bad image name');
        await spawnLogged(bin, ['clone', image, name], p.createLog, setup);
        await spawnLogged(bin, ['set', name, '--disk-size', diskGB], p.createLog, setup).catch(() => {});
      } else {
        const ipsw = spec.tart?.ipsw || 'latest';
        await spawnLogged(bin, ['create', name, '--from-ipsw', ipsw, '--disk-size', diskGB], p.createLog, setup);
      }
      await applySettings(spec);
      writeState(p, { state: 'ready' });
    } catch (e) {
      // nobody waits for this job, so an error here (the VM's folder is gone) would end the runner
      try { writeState(p, { state: 'error', error: e.message }); } catch (e2) { console.error(`VM ${spec.id}:`, e2.message); }
    } finally {
      setups.delete(spec.id);
    }
  })();
  jobs.set(spec.id, job);
  if (isLinux(spec)) {
    // a Linux VM is ready in a minute (copying the cloud image), so the caller waits for it and
    // can start the VM right after, as with QEMU VMs
    await job;
    const done = readState(p);
    if (done?.state !== 'ready') throw new Error(done?.error || 'The VM could not be set up');
    return { ok: true, state: 'ready' };
  }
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
  // macOS needs 2 CPUs and 4 GB; a Linux server is fine with less
  const lx = isLinux(spec);
  const cpus = String(Math.max(lx ? 1 : 2, parseInt(spec.cpus, 10) || (lx ? 2 : 4)));
  const mem = String(Math.max(lx ? 512 : 4096, parseInt(spec.memoryMB, 10) || (lx ? 2048 : 8192)));
  const display = tartDisplay(spec.screen);
  await run(bin, ['set', vmName(spec.id), '--cpu', cpus, '--memory', mem, ...(display ? ['--display', display] : [])]);
  await growDisk(spec);
}

/** A bigger disk chosen in Settings, or for a copy. For macOS, Tart's GB are 1000³ bytes, and it refuses to make a disk smaller. */
async function growDisk(spec) {
  const gb = parseInt(spec.diskGB, 10) || 0;
  const file = path.join(tartVmDir(vmName(spec.id)), 'disk.img');
  let size;
  try { ({ size } = fs.statSync(file)); } catch { return; } // another kind of disk
  // createLinux made this one, in GB of 1024³ like the other Linux VMs: its disk is a plain file, so making it longer is enough
  if (isLinux(spec)) { if (size < gb * 1024 ** 3) fs.truncateSync(file, gb * 1024 ** 3); return; }
  if (size < gb * 1000 ** 3) await run(which('tart'), ['set', vmName(spec.id), '--disk-size', String(gb)]);
}

/** Why `tart run` ended at once. Apple's license and macOS itself allow two macOS VMs at a time. */
export const startFailure = (log) => (/number of VMs exceeds the system limit/i.test(log)
  ? err(409, 'Two macOS VMs are on already, and Apple allows no more at the same time. Shut one of them down, then start this one.')
  : new Error(`tart run exited: ${log}`));

export async function start(spec) {
  const p = paths(spec.id);
  const { install, running } = status(spec.id);
  if (install === 'creating') { // "This VM is busy" is not a failed start: the page doesn't keep it as one
    const what = isLinux(spec) ? "it's still being set up" : 'macOS is still being installed';
    throw err(409, `This VM is busy: ${what}. Try again when that has finished.`);
  }
  if (install !== 'ready') throw err(409, 'VM is not ready');
  if (running) return { ok: true, already: true };
  if (!which('tart')) throw new Error('tart not found. Install it with: brew install openai/tools/tart');
  await undoCutOffRestore(spec.id);
  await applySettings(spec).catch((e) => console.error(`VM ${spec.id}: its settings weren't all applied: ${e.message}`));
  // keep the last run's log: it's the only thing that says why a VM stopped by itself
  try { if (fs.statSync(p.runLog).size) fs.renameSync(p.runLog, p.lastRunLog); } catch {}
  fs.writeFileSync(p.runLog, '', { mode: 0o600 });
  fs.chmodSync(p.runLog, 0o600); // it holds the console's VNC password; older logs were readable by every account
  const runArgs = ['run', vmName(spec.id), '--no-graphics', '--vnc-experimental'];
  // Tart bridges natively through Virtualization.framework (no socket_vmnet needed)
  const bridged = spec.network?.mode === 'bridged';
  const iface = bridged ? spec.network.iface || autoInterface() : null;
  if (bridged) runArgs.push(`--net-bridged=${iface}`);
  if (isLinux(spec)) {
    if ((spec.shares || []).length) throw bad('Shared folders are not available yet for Linux VMs with Rosetta');
    // Rosetta appears in the guest as a virtiofs share tagged "rosetta"; cloud-init mounts it at
    // /media/rosetta and registers it for x86_64 programs. Needs Rosetta on the Mac.
    if (spec.rosetta) runArgs.push('--rosetta=rosetta');
    if (fs.existsSync(p.seed)) runArgs.push(`--disk=${p.seed}:ro`);
  }
  // shared folders: macOS guests see them under /Volumes/My Shared Files/<tag>
  for (const sh of isLinux(spec) ? [] : spec.shares || []) {
    if (sh.path.includes(':')) throw bad(`Tart can't share a folder whose path contains ":" (${sh.path})`);
    runArgs.push(`--dir=${sh.tag}:${checkSharePath(sh.path)}${sh.readonly ? ':ro' : ''}`);
  }
  fs.writeFileSync(path.join(p.dir, 'net.json'), JSON.stringify({ mode: bridged ? 'bridged' : 'nat', ...(bridged ? { iface } : {}) }));
  ipCache.delete(spec.id);
  const out = fs.openSync(p.runLog, 'a');
  let child;
  try {
    child = spawn(which('tart'), runArgs, {
      stdio: ['ignore', out, out],
      detached: true,
    });
  } finally {
    fs.closeSync(out); // tart has its own
  }
  let failed = null;
  child.on('error', (e) => { failed = e; }); // without this, a program that can't run would end the whole runner
  if (!child.pid) {
    await sleep(0); // the reason comes right after
    throw new Error(`tart could not be started: ${failed?.message}`);
  }
  child.unref();
  fs.writeFileSync(p.pid, String(child.pid));
  // wait for the VNC endpoint to appear in the log
  for (let i = 0; i < 100; i++) {
    if (vncInfo(spec.id)) break;
    if (!pidAlive(child.pid)) throw startFailure(tailFile(p.runLog, 2000));
    await sleep(200);
  }
  // Virtualization.framework's VNC server only starts copying the screen when its first viewer
  // connects. A Linux text console draws once at boot and then only changes where you type, so a
  // console opened later would stay black. Connect once now, before the guest draws its login.
  if (isLinux(spec) && vncInfo(spec.id)) screenshot(spec.id).catch(() => {});
  return { ok: true, accel: 'Virtualization.framework' };
}

/** Parse "vnc://:password@127.0.0.1:5900" from tart's output. It's among the first lines: later ones can be many. */
function vncInfo(id) {
  const text = headFile(paths(id).runLog, 16 * 1024);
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
  const running = vmProcessAlive(p.pid, id);
  const st = readState(p) || { state: 'missing' };
  let network = 'nat', iface = null;
  try { ({ mode: network, iface = null } = JSON.parse(fs.readFileSync(path.join(p.dir, 'net.json'), 'utf8'))); } catch {}
  const { ip = null, unconfirmed = null } = running ? tartIp(id, network, { iface, linux: linuxVm(id) }) : {};
  let upMs = 0;
  try { if (running) upMs = Date.now() - fs.statSync(p.pid).mtimeMs; } catch {}
  // A bridged VM gets its address from the router: it may well have one StackMini can't see.
  const addressUnseen = running && network === 'bridged' && !ip && upMs > NO_ADDRESS_AFTER_MS;
  return {
    running,
    network,
    ip,
    // NAT VMs get their address from macOS's own DHCP server. A VPN app that filters local
    // traffic (NordVPN, for one) can block it, and the VM then has no network at all.
    noAddress: running && network === 'nat' && !ip && upMs > NO_ADDRESS_AFTER_MS,
    addressUnseen,
    // the router's address for it, when the VM doesn't answer the Mac there
    ipUnconfirmed: addressUnseen ? unconfirmed : null,
    pid: running ? pid : null,
    consoleReady: running && !!vncInfo(id),
    install: interrupted(id, st) ? 'error' : st.state,
    installError: interrupted(id, st) ? INTERRUPTED : st.error,
  };
}

// at its sign-in page and in its first setup it ignores the request, and nothing tells that apart from here
const MAC_ASKS = "macOS is asking whether to shut down. Open its console and click Shut Down. It only asks when someone is signed in: on its sign-in page, use the power button there.";

export async function stop(id, { force = false } = {}) {
  const st = status(id);
  if (!st.running) return { ok: true, already: true };
  if (force) {
    try { process.kill(st.pid, 'SIGKILL'); } catch {}
  } else if (linuxVm(id)) {
    // `tart stop` turns a Linux VM off at once, and writes not yet on disk are lost. SIGUSR2 makes
    // `tart run` ask the guest to shut down (the power button), which syncs its disks first.
    try { process.kill(st.pid, 'SIGUSR2'); } catch {}
    for (let i = 0; i < 120 && pidAlive(st.pid); i++) await sleep(500);
    if (pidAlive(st.pid)) await run(which('tart'), ['stop', vmName(id), '--timeout', '5']).catch(() => { try { process.kill(st.pid, 'SIGTERM'); } catch {} }); // it may have ended just now
  } else {
    // `tart stop` cuts a macOS VM's power too, and files saved seconds before are lost. The same
    // request makes macOS ask "Are you sure you want to shut down?" and wait for an answer, for as
    // long as it takes. So don't wait here, and never follow up by pulling the plug: that's kill.
    process.kill(st.pid, 'SIGUSR2');
    return { ok: true, note: MAC_ASKS };
  }
  return { ok: true };
}

export async function reset() {
  throw bad('Reset is not supported for VMs run by Virtualization.framework; stop and start instead');
}

/** Deletes a VM from Tart's storage. One that isn't there is fine; one that stays there isn't. */
async function deleteFromTart(name) {
  const e = await run(which('tart'), ['delete', name]).then(() => null, (x) => x);
  if (e && fs.existsSync(tartVmDir(name))) throw err(409, `Tart couldn't delete ${name}, so its disk is still there. Try again. (${e.message})`);
}

/**
 * Stops a download or install that is still going on. Tart puts the VM in its storage only at the
 * end, so without this the disk of a VM deleted before then would appear after the delete.
 */
async function cancelSetup(id) {
  const setup = setups.get(id);
  if (!setup) return;
  setup.cancelled = true;
  const job = jobs.get(id);
  // SIGINT lets Tart clear its temporary files; one that doesn't end by itself is killed
  try { setup.child?.kill('SIGINT'); } catch {}
  const timer = setTimeout(() => { try { setup.child?.kill('SIGKILL'); } catch {} }, 10_000);
  await job.catch(() => {});
  clearTimeout(timer);
}

export async function remove(id) {
  await cancelSetup(id);
  await stop(id, { force: true }).catch(() => {});
  await sleep(500);
  const bin = which('tart');
  // without Tart nothing can be deleted, but its files may well be there
  if (!bin && fs.existsSync(tartVmDir(vmName(id)))) throw bad("Tart isn't installed any more, so StackMini can't delete this VM's disk. Install Tart again, then delete the VM.", 409);
  if (bin) {
    // the VM's folder here goes last: without it nothing shows that Tart still has these
    for (const sn of readSnaps(id)) await deleteFromTart(snapName(id, sn.name));
    for (const name of [restoring(id), beforeRestore(id), vmName(id)]) await deleteFromTart(name);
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
  return { install: tailFile(p.createLog, 16 * 1024), run: tailFile(p.runLog, 16 * 1024), previous: tailFile(p.lastRunLog, 16 * 1024) };
}

export async function setTemplate(id, on) {
  if (on) requireReady(id, 'make it a template');
  return { ok: true }; // Tart clones are copy-on-write (APFS), so templates need no special handling
}

export const clone = (id, spec) => withVm(id, 'being cloned', () => cloneFrom(id, spec), { shared: true });

async function cloneFrom(id, spec) {
  requireReady(id, 'clone it');
  await undoCutOffRestore(id);
  const p = paths(spec.id);
  fs.mkdirSync(p.dir, { recursive: true });
  writeState(p, { state: 'creating' });
  jobs.set(spec.id, true);
  try {
    await spawnLogged(which('tart'), ['clone', vmName(id), vmName(spec.id)], p.createLog);
    await applySettings(spec);
    // as for QEMU VMs: a new cloud-init instance, so the copy gets its own host name, SSH host keys and the user it was given
    if (isLinux(spec) && spec.cloudInit) fs.writeFileSync(p.seed, linuxSeed(spec));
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
// a restore's two steps: the new VM before it takes the VM's name, and the old one until it has
const restoring = (id) => `${vmName(id)}.restoring`;
const beforeRestore = (id) => `${vmName(id)}.before-restore`;
const snapFile = (id) => path.join(paths(id).dir, 'snapshots.json');
const readSnaps = (id) => { try { return JSON.parse(fs.readFileSync(snapFile(id), 'utf8')); } catch { return []; } };
const writeSnaps = (id, list) => writeWhole(snapFile(id), JSON.stringify(list, null, 2));

/** A restore that was cut off between its two renames left no VM under the VM's name: put the old one back. */
async function undoCutOffRestore(id) {
  if (fs.existsSync(tartVmDir(vmName(id))) || !fs.existsSync(tartVmDir(beforeRestore(id)))) return;
  await run(which('tart'), ['rename', beforeRestore(id), vmName(id)]);
}

function requireReady(id, what) {
  if (status(id).running) throw bad(`Shut the VM down before you ${what}`, 409);
  const st = readState(paths(id));
  if (!st || st.state !== 'ready') throw bad('The VM is not ready', 409);
}

export async function listSnapshots(id) {
  return readSnaps(id).map(({ name, created }) => ({ name, created, live: false, memoryBytes: 0 }));
}

export async function createSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw bad('Snapshot names: letters, numbers, . _ - (max 40)');
  requireReady(id, 'take a snapshot');
  await undoCutOffRestore(id);
  const list = readSnaps(id);
  if (list.some((x) => x.name === name)) throw bad('A snapshot with that name exists');
  await run(which('tart'), ['clone', vmName(id), snapName(id, name)]);
  try {
    writeSnaps(id, [...list, { name, created: new Date().toISOString() }]);
  } catch (e) {
    await deleteFromTart(snapName(id, name)).catch(() => {}); // not in the list, nobody could delete it
    throw e;
  }
  return { ok: true, live: false };
}

export async function restoreSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw bad('bad snapshot name');
  requireReady(id, 'restore a snapshot');
  if (!readSnaps(id).some((x) => x.name === name)) throw bad('No such snapshot', 404);
  const bin = which('tart');
  const tmp = restoring(id);
  const old = beforeRestore(id);
  await undoCutOffRestore(id);
  await deleteFromTart(tmp);
  await deleteFromTart(old);
  // clone first, so a failure leaves the VM as it was
  await run(bin, ['clone', snapName(id, name), tmp]);
  let mac = null;
  try { mac = JSON.parse(fs.readFileSync(tartConfig(vmName(id)), 'utf8')).macAddress; } catch {}
  if (mac) {
    // keep the VM's network identity (and with it its DHCP address)
    try {
      const f = tartConfig(tmp);
      const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      cfg.macAddress = mac;
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    } catch {}
  }
  // the VM as it was is deleted only once the restored one has its name
  await run(bin, ['rename', vmName(id), old]);
  try {
    await run(bin, ['rename', tmp, vmName(id)]);
  } catch (e) {
    await undoCutOffRestore(id);
    throw e;
  }
  await deleteFromTart(old).catch((e) => console.error(`VM ${id}:`, e.message)); // the next restore tries again
  return { ok: true, live: false };
}

export async function deleteSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw bad('bad snapshot name');
  await deleteFromTart(snapName(id, name));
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
