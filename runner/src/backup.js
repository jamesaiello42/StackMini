// Backups: <dest>/<vm-name>-<id>/<timestamp>/{disk.qcow2, disk-d1.qcow2…, efi-vars.fd, tpm/, cidata.iso, vm.json}
// Running QEMU VMs are backed up live and crash-consistently with QEMU's blockdev-backup job;
// stopped VMs are copied directly. Disks are stored compressed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { which, run, vmDir, sleep } from './util.js';
import { createVmDir, removeVmDir, freeBytes } from './storage.js';
import { onDisk } from './durable.js';
import { QmpSession } from './qmp.js';
import * as qemu from './qemu.js';
import * as tart from './tart.js';
import * as crypt from './crypt.js';
import { flushDisks } from './guestagent.js';
import { withVm } from './vmlock.js';

const jobs = new Map(); // jobId -> job
const activeByVm = new Map(); // vmId -> jobId

export function checkDest(dest) {
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.split(/[\\/]/).includes('..')) {
    throw Object.assign(new Error('Backup folder must be an absolute path'), { status: 400 });
  }
  try {
    fs.mkdirSync(dest, { recursive: true });
  } catch (e) {
    throw Object.assign(new Error(`Can't use the backup folder ${dest} (${e.code || e.message}). Is its drive connected?`), { status: 400 });
  }
  const probe = path.join(dest, `.vmm-write-test-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
  } catch (e) {
    throw Object.assign(new Error(`Can't write to ${dest}: ${e.code || e.message}`), { status: 400 });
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

const KEEP_FREE = 2 * 1024 ** 3;

/**
 * Backups on the drive the VM is on could fill it, and then every running VM there freezes.
 * Returns a check that throws before that happens. On a drive of their own they may fill it.
 */
function roomCheck(dest, id) {
  const dev = (p) => { try { return fs.statSync(p).dev; } catch { return null; } };
  if (dev(dest) !== dev(vmDir(id))) return () => {};
  return () => {
    const free = freeBytes(dest);
    if (free != null && free < KEEP_FREE) throw new Error('Stopped before the backup filled the drive your VM is on. Free some space, or choose a backup folder on another drive in Settings.');
  };
}

/** Run qemu-img with -p and report progress (0-100). room() throws when it has to stop. */
function runProgress(args, onPct, room) {
  return new Promise((resolve, reject) => {
    const child = spawn(which('qemu-img'), args);
    let err = '';
    const watch = setInterval(() => {
      try { room(); } catch (e) { clearInterval(watch); reject(e); child.kill(); }
    }, 1000);
    child.once('close', () => clearInterval(watch));
    child.stdout.on('data', (d) => {
      const m = String(d).match(/\(([\d.]+)\/100%\)/g);
      if (m) onPct(parseFloat(m[m.length - 1].slice(1)));
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('exit', (code, signal) => (signal ? reject(new Error(`qemu-img was stopped (${signal})`)) : code === 0 ? resolve() : reject(new Error(`qemu-img: ${err.trim() || code}`))));
  });
}

const NODE_RE = /^vmmbk[0-9a-f]{6}$/;

/** Stops the given copies in QEMU, and lets go of the files they write to. */
async function dropCopies(s, nodes) {
  const left = async () => (await s.cmd('query-block-jobs')).filter((j) => nodes.includes(j.device));
  for (const j of await left()) await s.cmd('block-job-cancel', { device: j.device, force: true }).catch(() => {});
  for (let i = 0; i < 100 && (await left()).length; i++) await sleep(100);
  for (const n of nodes) await s.cmd('blockdev-del', { 'node-name': n }).catch(() => {});
}

/** Copies all disks of a running VM as they are at one moment. copies: [{ disk, target }] */
export async function liveCopy(id, copies, onPct, room = () => {}) {
  // an encrypted VM's backup is encrypted too, with the key QEMU already holds
  const encrypted = crypt.isEncrypted(id);
  const s = await QmpSession.open(qemu.paths(id).qmp);
  const nodes = [];
  try {
    // a backup that was cut off by a restart of the runner still goes on in QEMU
    const old = (await s.cmd('query-named-block-nodes', { flat: true })).map((n) => n['node-name']).filter((n) => NODE_RE.test(n));
    if (old.length) await dropCopies(s, old);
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
    // together, so that disks that belong together (LVM, a database and its log) match
    await s.cmd('transaction', {
      actions: copies.map(({ disk }, i) => ({ type: 'blockdev-backup', data: { 'job-id': nodes[i], device: disk.drive, target: nodes[i], sync: 'full' } })),
      ...(copies.length > 1 ? { properties: { 'completion-mode': 'grouped' } } : {}),
    });
    for (;;) {
      await sleep(1000);
      const ends = s.events.filter((e) => ['BLOCK_JOB_COMPLETED', 'BLOCK_JOB_CANCELLED'].includes(e.event) && nodes.includes(e.data?.device));
      const failed = ends.find((e) => e.data.error); // the others are cancelled with it
      if (failed) throw new Error(`Backup job failed: ${failed.data.error}`);
      if (ends.some((e) => e.event === 'BLOCK_JOB_CANCELLED')) throw new Error('Backup job was cancelled');
      if (ends.length === nodes.length) break;
      room();
      const jobs = (await s.cmd('query-block-jobs')).filter((j) => nodes.includes(j.device));
      const sum = (key) => jobs.reduce((t, j) => t + j[key], 0);
      if (sum('len')) onPct((sum('offset') / sum('len')) * 100);
    }
  } finally {
    await dropCopies(s, nodes).catch(() => {});
    s.close();
  }
}

const PARTIAL_RE = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.partial$/;

/** Start a backup job. spec = the VM's config from the web app (saved as vm.json). */
export function startBackup(spec, { dest, keep = 7, compress = true }) {
  const id = spec.id;
  if (activeByVm.has(id)) throw Object.assign(new Error('A backup of this VM is already running'), { status: 409 });
  if (spec.engine !== 'tart' && crypt.isEncrypted(id)) crypt.passwordFor(id); // locked: 423
  checkDest(dest);
  const job = { id: crypto.randomBytes(4).toString('hex'), vmId: id, state: 'running', progress: 0, phase: 'starting', startedAt: new Date().toISOString() };
  jobs.set(job.id, job);
  activeByVm.set(id, job.id);
  const vmFolder = path.join(dest, `${slug(spec.name)}-${id}`);
  const final = path.join(vmFolder, stamp());
  const partial = `${final}.partial`;
  const room = roomCheck(dest, id);
  const copy = async () => {
    room();
    // what a backup left that was cut off (only one runs at a time)
    if (fs.existsSync(vmFolder)) for (const d of fs.readdirSync(vmFolder)) if (PARTIAL_RE.test(d)) fs.rmSync(path.join(vmFolder, d), { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true });
    const src = vmDir(id);
    let live = false;
    if (spec.engine === 'tart') {
      if (tart.status(id).running) throw new Error('Shut down macOS VMs before backing them up');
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
          await crypt.withKey(id, (k) => runProgress(['convert', '-p', ...(k ? k.objects : []), '-O', 'qcow2', ...(k ? k.create : []), ...crypt.imgArgs(k, c.disk.file), c.target], (x) => (job.progress = part(n, x) * half), room));
        }
      }
      if (compress) {
        for (const [n, c] of copies.entries()) {
          job.phase = `compressing${label(c)}`;
          await runProgress(['convert', '-p', '-c', '-O', 'qcow2', c.target, path.join(partial, c.name)], (x) => (job.progress = 50 + part(n, x) / 2), room);
          fs.rmSync(c.target);
        }
      }
      for (const f of ['efi-vars.fd', 'efi-code.fd', 'efi-firmware.txt', 'cidata.iso', 'encryption.json']) {
        if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(partial, f));
      }
      if (fs.existsSync(p.tpmDir)) fs.cpSync(p.tpmDir, path.join(partial, 'tpm'), { recursive: true, filter: (f) => !/\.(sock|pid)$/.test(f) });
    }
    const manifest = { vm: spec, backup: { createdAt: new Date().toISOString(), live, compressed: compress, engine: spec.engine || 'qemu' } };
    manifest.backup.sizeBytes = dirSize(partial);
    fs.writeFileSync(path.join(partial, 'vm.json'), JSON.stringify(manifest, null, 2));
    await onDisk(partial); // older backups are deleted below
    fs.renameSync(partial, final);
    job.progress = 100;
    job.phase = 'done';
    job.result = { path: path.relative(dest, final), sizeBytes: manifest.backup.sizeBytes, live };
    prune(vmFolder, keep);
    job.state = 'done';
  };
  // a VM that's off must stay off until its disks are copied, or the backup would be a mix of old and new
  const off = !(spec.engine === 'tart' ? tart : qemu).status(id).running;
  (off ? withVm(id, 'being backed up', copy, { shared: true }) : copy()).catch((e) => {
    job.state = 'error';
    job.error = e.message;
    fs.rmSync(partial, { recursive: true, force: true });
  }).finally(() => {
    job.finishedAt = new Date().toISOString();
    activeByVm.delete(id);
    setTimeout(() => jobs.delete(job.id), 3600_000).unref();
  });
  return job;
}

function prune(vmFolder, keep) {
  const n = Math.max(1, parseInt(keep, 10) || 7);
  const sets = fs.readdirSync(vmFolder).filter((d) => !d.endsWith('.partial') && fs.existsSync(path.join(vmFolder, d, 'vm.json'))).sort();
  for (const old of sets.slice(0, Math.max(0, sets.length - n))) fs.rmSync(path.join(vmFolder, old), { recursive: true, force: true });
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
  if (!/^\w[\w.\-]*\/\w[\w.\-]*$/.test(rel || '')) throw Object.assign(new Error('bad backup path'), { status: 400 });
  const p = path.join(dest, rel);
  if (path.relative(dest, p).startsWith('..')) throw Object.assign(new Error('bad backup path'), { status: 400 });
  if (!fs.existsSync(path.join(p, 'vm.json'))) throw Object.assign(new Error('backup not found'), { status: 404 });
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

/** Restore a backup as a NEW VM (spec.id is the new id); the original VM is never touched. */
export async function restoreBackup(dest, rel, spec) {
  const set = resolveSet(dest, rel);
  const dir = fs.existsSync(path.join(set, 'vm.tvm'))
    ? (fs.mkdirSync(vmDir(spec.id)), vmDir(spec.id)) // macOS VMs live in Tart's own storage
    : createVmDir(spec.id, { location: spec.location || null, name: spec.name });
  try {
    const need = dirSize(set);
    const free = fs.existsSync(path.join(set, 'vm.tvm')) ? null : freeBytes(dir);
    if (free != null && free < need) {
      const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
      throw Object.assign(new Error(`Not enough free space to restore this backup: it needs ${gb(need)}, ${gb(free)} is free`), { status: 409 });
    }
    if (fs.existsSync(path.join(set, 'vm.tvm'))) {
      await run(which('tart'), ['import', path.join(set, 'vm.tvm'), `vmm-${spec.id}`]);
      fs.writeFileSync(path.join(dir, 'tart-state.json'), JSON.stringify({ state: 'ready' }));
      return { ok: true };
    }
    for (const f of fs.readdirSync(set)) {
      if (f === 'disk.qcow2' || /^disk-d[1-8]\.qcow2$/.test(f)) await fs.promises.copyFile(path.join(set, f), path.join(dir, f));
    }
    if (!fs.existsSync(path.join(dir, 'disk.qcow2'))) throw new Error('This backup has no disk.qcow2');
    for (const f of ['efi-vars.fd', 'efi-code.fd', 'efi-firmware.txt', 'cidata.iso', 'encryption.json']) {
      if (fs.existsSync(path.join(set, f))) fs.copyFileSync(path.join(set, f), path.join(dir, f));
    }
    if (fs.existsSync(path.join(set, 'tpm'))) fs.cpSync(path.join(set, 'tpm'), path.join(dir, 'tpm'), { recursive: true });
  } catch (e) {
    removeVmDir(spec.id);
    throw e;
  }
  return { ok: true };
}
