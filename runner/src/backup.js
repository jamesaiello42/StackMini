// Backups: <dest>/<vm-name>-<id>/<timestamp>/{disk.qcow2, disk-d1.qcow2…, efi-vars.fd, tpm/, cidata.iso, vm.json}
// Running QEMU VMs are backed up live and crash-consistently with QEMU's blockdev-backup job;
// stopped VMs are copied directly. Disks are stored compressed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { which, run, vmDir, sleep, err, readJsonFile } from './util.js';
import { createVmDir, removeVmDir, freeBytes } from './storage.js';
import { onDisk } from './durable.js';
import { convert, roomCheck } from './imgconvert.js';
import { QmpSession } from './qmp.js';
import * as qemu from './qemu.js';
import * as tart from './tart.js';
import * as crypt from './crypt.js';
import { flushDisks } from './guestagent.js';
import { withVm } from './vmlock.js';
import { checkBackupDisk } from './imagecheck.js';
import { PARKED_VARS } from './qemu-firmware.js';
import { buildCopySeed } from './cloudinit.js';
import { macFor } from './network.js';

/** What a backup holds of a VM next to its disks and its TPM. */
const SETTINGS_FILES = ['efi-vars.fd', ...PARKED_VARS, 'efi-code.fd', 'efi-firmware.txt', 'cidata.iso', 'encryption.json', 'card-places.json'];

const jobs = new Map(); // jobId -> job
const activeByVm = new Map(); // vmId -> jobId

export function checkDest(dest) {
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.split(/[\\/]/).includes('..')) {
    throw err(400, 'Backup folder must be an absolute path');
  }
  try {
    fs.mkdirSync(dest, { recursive: true });
  } catch (e) {
    throw err(400, `Can't use the backup folder ${dest} (${e.code || e.message}). Is its drive connected?`);
  }
  const probe = path.join(dest, `.vmm-write-test-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
  } catch (e) {
    throw err(400, `Can't write to ${dest}: ${e.code || e.message}`);
  }
  let free = null;
  try {
    const st = fs.statfsSync(dest);
    free = st.bavail * st.bsize;
  } catch {}
  return { ok: true, dest, freeBytes: free };
}

const slug = (s) => String(s || 'vm').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'vm';
const stamp = (d = new Date()) => d.toISOString().replace(/[:]/g, '-').replace(/\..+$/, '');

function dirSize(p) {
  let total = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    total += e.isDirectory() ? dirSize(f) : fs.statSync(f).size;
  }
  return total;
}

const NODE_RE = /^vmmbk[0-9a-f]{6}$/;

/** Stops the given copies in QEMU, and lets go of the files they write to. */
async function dropCopies(s, nodes) {
  const left = async () => (await s.cmd('query-block-jobs')).filter((j) => nodes.includes(j.device));
  for (const j of await left()) if (j.status !== 'concluded') await s.cmd('block-job-cancel', { device: j.device, force: true }).catch(() => {});
  for (let i = 0; i < 100; i++) {
    const jobs = await left();
    if (!jobs.length) break;
    for (const j of jobs) if (j.status === 'concluded') await s.cmd('block-job-dismiss', { id: j.device }).catch(() => {});
    await sleep(100);
  }
  for (const n of nodes) await s.cmd('blockdev-del', { 'node-name': n }).catch(() => {});
}

const copyingLive = new Set(); // ids of the VMs whose disks QEMU is copying right now

/** For what can't be done to a VM while QEMU copies its disks: saving its memory, and its snapshots. */
export const isCopying = (id) => copyingLive.has(id);
export function refuseWhileCopying(id) {
  if (isCopying(id)) throw err(409, "This VM is busy: it's being backed up. Try again when that has finished.");
}

const TURNED_OFF = 'The VM was turned off before its disks were copied';
const MONITOR_WAIT_MS = 30 * 60e3;
/** Runs fn with the VM's monitor. QEMU talks to one at a time, and a live snapshot can have it for minutes. */
async function withMonitor(id, fn) {
  for (const until = Date.now() + MONITOR_WAIT_MS; ;) {
    let s;
    try {
      s = await QmpSession.open(qemu.paths(id).qmp);
    } catch (e) {
      if (!qemu.status(id).running) throw new Error(TURNED_OFF);
      if (Date.now() > until) throw e;
      await sleep(500);
      continue;
    }
    try {
      return await fn(s);
    } catch (e) {
      throw qemu.status(id).running ? e : new Error(TURNED_OFF);
    } finally {
      s.close();
    }
  }
}

/**
 * Copies all disks of a running VM as they are at one moment. copies: [{ disk, target }]; one whose
 * disk the VM doesn't have is taken out of the list.
 */
export async function liveCopy(id, copies, onPct, room = () => {}) {
  copyingLive.add(id);
  const nodes = [];
  try {
    await withMonitor(id, (s) => beginCopies(s, id, copies, nodes));
    // the monitor is let go of between two looks: turning the VM off, its picture and its discs need it too
    for (;;) {
      await sleep(1000);
      room();
      const jobs = await withMonitor(id, (s) => s.cmd('query-block-jobs')).then((all) => all.filter((j) => nodes.includes(j.device)));
      const failed = jobs.find((j) => j.error); // the others are cancelled with it
      if (failed) throw new Error(`Backup job failed: ${failed.error}`);
      if (jobs.length < nodes.length) throw new Error('Backup job was cancelled');
      if (jobs.every((j) => j.status === 'concluded')) break;
      const sum = (key) => jobs.reduce((t, j) => t + j[key], 0);
      if (sum('len')) onPct((sum('offset') / sum('len')) * 100);
    }
  } finally {
    if (nodes.length) await withMonitor(id, (s) => dropCopies(s, nodes)).catch(() => {});
    copyingLive.delete(id);
  }
}

/** Starts the copies in QEMU. nodes gets a name for each: its job's, and that of the file it writes. */
async function beginCopies(s, id, copies, nodes) {
  // an encrypted VM's backup is encrypted too, with the key QEMU already holds
  const encrypted = crypt.isEncrypted(id);
  // a backup that was cut off by a restart of the runner still goes on in QEMU
  const old = (await s.cmd('query-named-block-nodes', { flat: true })).map((n) => n['node-name']).filter((n) => NODE_RE.test(n));
  if (old.length) await dropCopies(s, old);
  // A disk that was being added while StackMini stopped leaves a file that isn't one of the VM's disks.
  // Asked to copy a drive that it doesn't have together with others, QEMU never answers again.
  const drives = (await s.cmd('query-block')).map((b) => b.device);
  copies.splice(0, copies.length, ...copies.filter((c) => drives.includes(c.disk.drive)));
  for (const { disk, target } of copies) {
    const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', disk.file]);
    const size = JSON.parse(stdout)['virtual-size'];
    await crypt.withKey(id, (k) => run(which('qemu-img'), ['create', '-q', '-f', 'qcow2', ...(k ? [...k.objects, ...k.create] : []), target, String(size)]));
    const node = `vmmbk${crypto.randomBytes(3).toString('hex')}`;
    await s.cmd('blockdev-add', { driver: 'qcow2', 'node-name': node, discard: 'unmap', 'detect-zeroes': 'unmap',
      ...(encrypted ? { encrypt: { format: 'luks', 'key-secret': crypt.KEY_ID } } : {}),
      file: { driver: 'file', filename: target } });
    nodes.push(node);
  }
  // together, so that disks that belong together (LVM, a database and its log) match.
  // auto-dismiss off: a job that has ended stays listed, with its error, until dropCopies
  await s.cmd('transaction', {
    actions: copies.map(({ disk }, i) => ({ type: 'blockdev-backup', data: { 'job-id': nodes[i], device: disk.drive, target: nodes[i], sync: 'full', 'auto-dismiss': false } })),
    ...(copies.length > 1 ? { properties: { 'completion-mode': 'grouped' } } : {}),
  });
}

const PARTIAL_RE = /^(\d{4}-\d\d-\d\d)T\d\d-\d\d-\d\d\.partial$/;
const ABANDONED_MS = 3 * 86400e3;

/**
 * Deletes what backups left that were cut off: of this VM all (only one runs at a time), and of others, which may
 * be deleted by now, only old ones: the folder can be on a network drive that another Mac is backing up to.
 */
function removeCutOff(dest, id) {
  const ids = new Set(fs.readdirSync(dest).map((f) => /-([a-z0-9]{4,32})$/.exec(f)?.[1]).filter(Boolean));
  for (const vm of ids) {
    for (const { folder, set } of setsOf(dest, vm)) {
      const day = PARTIAL_RE.exec(set)?.[1];
      if (!day || (vm !== id && !(Date.now() - Date.parse(day) > ABANDONED_MS))) continue;
      fs.rmSync(path.join(folder, set), { recursive: true, force: true });
      if (vm !== id) try { fs.rmdirSync(folder); } catch { /* it has backups */ }
    }
  }
}

/** Start a backup job. spec = the VM's config from the web app (saved as vm.json). */
export function startBackup(spec, { dest, keep = 7, compress = true }) {
  const id = spec.id;
  if (activeByVm.has(id)) throw err(409, 'A backup of this VM is already running');
  if (spec.engine !== 'tart' && crypt.isEncrypted(id)) crypt.passwordFor(id); // locked: 423
  checkDest(dest);
  const job = { id: crypto.randomBytes(4).toString('hex'), vmId: id, state: 'running', progress: 0, phase: 'starting', startedAt: new Date().toISOString() };
  jobs.set(job.id, job);
  activeByVm.set(id, job.id);
  const vmFolder = path.join(dest, `${slug(spec.name)}-${id}`);
  const final = path.join(vmFolder, stamp());
  const partial = `${final}.partial`;
  const room = roomCheck(dest);
  const copy = async () => {
    removeCutOff(dest, id); // first, because it may be what fills the drive
    room();
    fs.mkdirSync(partial, { recursive: true });
    const src = vmDir(id);
    let live = false;
    const started = fs.existsSync(path.join(src, 'last-command.txt')); // once at least
    if (spec.engine === 'tart') {
      if (tart.status(id).running) throw new Error('Shut the VM down before you back it up: macOS and Rosetta VMs can only be backed up while they are off');
      job.phase = 'exporting';
      await run(which('tart'), ['export', `vmm-${id}`, path.join(partial, 'vm.tvm')]);
    } else {
      const p = qemu.paths(id);
      live = qemu.status(id).running;
      // encrypted disks don't compress (encrypted data looks random); they're copied as they are
      const encrypted = crypt.isEncrypted(id);
      if (encrypted) { compress = false; crypt.passwordFor(id); }
      const copies = qemu.allDisks(id).map((disk) => {
        const name = path.basename(disk.file);
        return { disk, name, target: path.join(partial, compress ? `${name}.raw-copy` : name) };
      });
      const half = compress ? 0.5 : 1; // copying is the first half when compressing follows
      const part = (n, x) => (n + x / 100) / copies.length * 100;
      const label = (c) => (copies.length > 1 ? ` ${c.name}` : '');
      if (live) {
        // Linux keeps new files in memory for up to about 30 seconds: without this they'd be empty in the backup
        await flushDisks(p.qga);
        job.phase = 'copying (live)';
        await liveCopy(id, copies, (x) => (job.progress = x * half), room);
      } else {
        for (const [n, c] of copies.entries()) {
          job.phase = `copying${label(c)}`;
          await crypt.withKey(id, (k) => convert([...(k ? k.objects : []), '-O', 'qcow2', ...(k ? k.create : []), ...crypt.imgArgs(k, c.disk.file), c.target], { onPct: (x) => (job.progress = part(n, x) * half), room }));
        }
      }
      // before compressing, which takes long: the VM may be shut down and encrypted by then, and that isn't how its disks were copied
      for (const f of SETTINGS_FILES) {
        if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(partial, f));
      }
      if (fs.existsSync(p.tpmDir)) fs.cpSync(p.tpmDir, path.join(partial, 'tpm'), { recursive: true, filter: (f) => !/\.(sock|pid)$/.test(f) });
      if (compress) {
        for (const [n, c] of copies.entries()) {
          job.phase = `compressing${label(c)}`;
          await convert(['-c', '-O', 'qcow2', c.target, path.join(partial, c.name)], { onPct: (x) => (job.progress = 50 + part(n, x) / 2), room });
          fs.rmSync(c.target);
        }
      }
    }
    const manifest = { vm: spec, backup: { createdAt: new Date().toISOString(), live, compressed: compress, engine: spec.engine || 'qemu', started } };
    manifest.backup.sizeBytes = dirSize(partial);
    fs.writeFileSync(path.join(partial, 'vm.json'), JSON.stringify(manifest, null, 2));
    await onDisk(partial); // older backups are deleted below
    fs.renameSync(partial, final);
    job.progress = 100;
    job.phase = 'done';
    job.result = { path: path.relative(dest, final), sizeBytes: manifest.backup.sizeBytes, live };
    // this backup is good, whatever becomes of an old one
    try { prune(dest, id, keep); } catch (e) { console.error(`backup of ${id}: couldn't delete an old one: ${e.message}`); }
    job.state = 'done';
  };
  // a VM that's off must stay off until its disks are copied, or the backup would be a mix of old and new
  const off = !(spec.engine === 'tart' ? tart : qemu).status(id).running;
  (off ? withVm(id, 'being backed up', copy, { shared: true }) : copy()).catch((e) => {
    job.state = 'error';
    job.error = e.message;
    job.errorStatus = e.status; // 409: another job had the VM, so the web app tries again
    fs.rmSync(partial, { recursive: true, force: true });
  }).finally(() => {
    job.finishedAt = new Date().toISOString();
    activeByVm.delete(id);
    setTimeout(() => jobs.delete(job.id), 3600_000).unref();
  });
  return job;
}

/** What is in a VM's backup folders. A folder has the VM's name in it, so a renamed VM has more than one. */
function setsOf(dest, id) {
  const inside = (folder) => { try { return fs.readdirSync(folder); } catch { return []; } }; // macOS puts a file "._name" beside a folder on some drives
  return fs.readdirSync(dest).filter((f) => f.endsWith(`-${id}`)).flatMap((f) => inside(path.join(dest, f)).map((set) => ({ folder: path.join(dest, f), set })));
}

/** Keeps the newest `keep` backups of a VM. */
function prune(dest, id, keep) {
  const n = Math.max(1, parseInt(keep, 10) || 7);
  const sets = setsOf(dest, id)
    .filter(({ folder, set }) => !set.endsWith('.partial') && fs.existsSync(path.join(folder, set, 'vm.json')))
    .sort((a, b) => (a.set < b.set ? -1 : 1));
  for (const { folder, set } of sets.slice(0, Math.max(0, sets.length - n))) {
    fs.rmSync(path.join(folder, set), { recursive: true, force: true });
    try { fs.rmdirSync(folder); } catch {} // only when that was the last one in it
  }
}

export const getJob = (id) => jobs.get(id) || null;
export const activeJob = (vmId) => (activeByVm.has(vmId) ? jobs.get(activeByVm.get(vmId)) : null);

export function listBackups(dest) {
  if (!dest || !fs.existsSync(dest)) return [];
  const out = [];
  // a drive's own folder also holds things that can't be opened (.Trashes, .Spotlight-V100)
  const inside = (dir) => { try { return fs.readdirSync(dir).filter((n) => !n.startsWith('.')); } catch { return []; } };
  for (const vmFolder of inside(dest)) {
    for (const set of inside(path.join(dest, vmFolder))) {
      const mf = path.join(dest, vmFolder, set, 'vm.json');
      if (set.endsWith('.partial') || !fs.existsSync(mf)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        out.push({ path: `${vmFolder}/${set}`, vmId: m.vm.id, vmName: m.vm.name, os: m.vm.os, ...m.backup });
      } catch {}
    }
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function resolveSet(dest, rel) {
  // two plain path segments (<vm folder>/<timestamp>); each must start with a letter or digit, so never "." or ".."
  if (!/^\w[\w.\-]*\/\w[\w.\-]*$/.test(rel || '')) throw err(400, 'bad backup path');
  const p = path.join(dest, rel);
  if (path.relative(dest, p).startsWith('..')) throw err(400, 'bad backup path');
  if (!fs.existsSync(path.join(p, 'vm.json'))) throw err(404, 'backup not found');
  return p;
}

export function readManifest(dest, rel) {
  return JSON.parse(fs.readFileSync(path.join(resolveSet(dest, rel), 'vm.json'), 'utf8'));
}

export function deleteBackup(dest, rel) {
  const set = resolveSet(dest, rel);
  fs.rmSync(set, { recursive: true, force: true });
  // the VM's backup folder goes too once its last backup is deleted (only if it's really empty)
  try { fs.rmdirSync(path.dirname(set)); } catch {}
  return { ok: true };
}

/** StackMini writes plain files and folders; a link in a backup could lead to any file on the Mac. */
function refuseLinks(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) refuseLinks(path.join(dir, e.name));
    else if (!e.isFile()) throw err(400, `${e.name} in this backup is a link to something else, so it wasn't restored`);
  }
}

/** Had the VM run before this backup? An older StackMini didn't note it, and then this is false when nothing shows it. */
function hasRun(set) {
  const { vm, backup } = readJsonFile(path.join(set, 'vm.json')) || {};
  return !!(backup?.started ?? (backup?.live || vm?.lastAction));
}

/** Restore a backup as a NEW VM (spec.id is the new id); the original VM is never touched. */
export async function restoreBackup(dest, rel, spec) {
  const set = resolveSet(dest, rel);
  const dir = fs.existsSync(path.join(set, 'vm.tvm'))
    ? (fs.mkdirSync(vmDir(spec.id)), vmDir(spec.id)) // macOS VMs live in Tart's own storage
    : createVmDir(spec.id, { location: spec.location || null, name: spec.name });
  try {
    refuseLinks(set);
    const need = dirSize(set);
    const free = fs.existsSync(path.join(set, 'vm.tvm')) ? null : freeBytes(dir);
    if (free != null && free < need) {
      const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
      throw err(409, `Not enough free space to restore this backup: it needs ${gb(need)}, ${gb(free)} is free`);
    }
    if (fs.existsSync(path.join(set, 'vm.tvm'))) {
      await run(which('tart'), ['import', path.join(set, 'vm.tvm'), `vmm-${spec.id}`]);
      fs.writeFileSync(path.join(dir, 'tart-state.json'), JSON.stringify({ state: 'ready' }));
      return { ok: true };
    }
    for (const f of fs.readdirSync(set)) {
      if (f === 'disk.qcow2' || /^disk-d[1-8]\.qcow2$/.test(f)) {
        await fs.promises.copyFile(path.join(set, f), path.join(dir, f));
        checkBackupDisk(path.join(dir, f));
      }
    }
    if (!fs.existsSync(path.join(dir, 'disk.qcow2'))) throw new Error('This backup has no disk.qcow2');
    for (const f of SETTINGS_FILES) {
      if (fs.existsSync(path.join(set, f))) fs.copyFileSync(path.join(set, f), path.join(dir, f));
    }
    if (spec.cloudInit && hasRun(set)) fs.writeFileSync(path.join(dir, 'cidata.iso'), buildCopySeed(spec.id, macFor(spec.id)));
    if (fs.existsSync(path.join(set, 'tpm'))) fs.cpSync(path.join(set, 'tpm'), path.join(dir, 'tpm'), { recursive: true });
  } catch (e) {
    removeVmDir(spec.id);
    throw e;
  }
  return { ok: true };
}
