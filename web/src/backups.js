// Backups, and the settings they share a page with.
import express from 'express';
import crypto from 'node:crypto';
import { backupDue } from './schedule.js';
import { db, saveDb, findVm, runner, refuseIfLocked, isBusy, wrap, bad, audit, deviceLoginOn, ensureBackupDir } from './core.js';
import { alertOwner } from './alerts.js';
import { NAME_RE, NAME_MSG, cleanLocation } from './names.js';
import { takenPorts, freePort, validateSaved } from './vm-fields.js';
import { copyOf } from './vm-copy.js';
import { provision, withStatus } from './provision.js';

export const backupsRoutes = express.Router();

const backupQueue = [];
let backupRunning = false;
let current = null; // the VM being backed up: still due until it's done, but not to be queued again
const TICK_MS = parseInt(process.env.BACKUP_TICK_MS, 10) || 60_000;
const RETRY_FOR_MS = 3600_000;
const MISSES = 5; // answers in a row the runner may miss while it copies
// Scheduled backups that something passing got in the way of: VM id -> when that began. They are
// tried again every minute for an hour, or tonight's backup would just be missing.
const again = new Map();
const passing = (e) => isBusy(e) || e.status === 502 || e.interrupted;
const BACKUP_PATH_RE = /^\w[\w.\-]*\/\w[\w.\-]*$/; // <vm folder>/<timestamp>, never . or ..
export function queueBackup(vm, reason) {
  if (current === vm.id || backupQueue.some((q) => q.vm.id === vm.id)) return;
  backupQueue.push({ vm, reason });
  pumpBackups();
}
async function pumpBackups() {
  if (backupRunning) return;
  const next = backupQueue.shift();
  if (!next) return;
  backupRunning = true;
  const { vm, reason } = next;
  if (!findVm(vm.id)) { // deleted while it waited its turn
    again.delete(vm.id);
    backupRunning = false;
    return pumpBackups();
  }
  current = vm.id;
  const started = new Date().toISOString();
  try {
    const dest = await ensureBackupDir();
    const { id, status, pending, lastBackup, ...record } = vm;
    const job = await runner('POST', `/api/vms/${vm.id}/backup`, {
      spec: { ...record, id }, dest, keep: vm.backup?.keep || 7, compress: db.settings.compress !== false,
    });
    let j = job;
    for (let missed = 0; j.state === 'running';) {
      await new Promise((r) => setTimeout(r, Math.min(2000, TICK_MS)));
      try {
        j = await runner('GET', `/api/jobs/${job.id}`);
        missed = 0;
      } catch (e) {
        if (e.status === 404) throw Object.assign(bad('The runner restarted during the backup'), { interrupted: true });
        if (++missed >= MISSES) throw e;
      }
    }
    if (j.state !== 'done') throw Object.assign(new Error(j.error || 'backup failed'), { status: j.errorStatus });
    again.delete(vm.id);
    vm.lastBackup = { at: started, ok: true, reason, path: j.result.path, sizeBytes: j.result.sizeBytes, live: j.result.live };
    console.log(`backup: ${vm.name} -> ${j.result.path}`);
    audit(null, 'backup', vm, { reason });
  } catch (e) {
    console.error(`backup: ${vm.name}: ${e.message}`);
    if (reason === 'scheduled' && passing(e)) {
      if (!again.has(vm.id)) again.set(vm.id, Date.now());
      if (Date.now() - again.get(vm.id) < RETRY_FOR_MS) return;
    }
    again.delete(vm.id);
    vm.lastBackup = { at: started, ok: false, reason, error: e.message };
    audit(null, 'backup', vm, { reason, error: e.message });
    if (reason === 'scheduled') alertOwner('failed', `Backup of ${vm.name} failed`, e.message, { vm });
  } finally {
    if (findVm(vm.id)) saveDb();
    backupRunning = false;
    current = null;
    pumpBackups();
  }
}

setInterval(() => {
  for (const vm of db.vms) {
    if (again.has(vm.id) && (vm.template || !vm.backup || vm.backup.schedule === 'off')) again.delete(vm.id); // turned off since
    if (backupDue(vm) || (again.has(vm.id) && !vm.pending)) queueBackup(vm, 'scheduled');
  }
}, TICK_MS).unref();

backupsRoutes.post('/api/vms/:id/backup', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  await refuseIfLocked(vm);
  await ensureBackupDir();
  queueBackup(vm, 'manual');
  res.json({ ok: true, queued: backupQueue.length + (backupRunning ? 1 : 0) });
}));

backupsRoutes.get('/api/backups', wrap(async (req, res) => {
  const dest = await ensureBackupDir();
  const list = await runner('GET', `/api/backups?dest=${encodeURIComponent(dest)}`);
  res.json({ dest, queue: backupQueue.map((q) => q.vm.id), backups: list.map((b) => ({ ...b, vmExists: !!findVm(b.vmId) })) });
}));

backupsRoutes.delete('/api/backups', wrap(async (req, res) => {
  if (!BACKUP_PATH_RE.test(String(req.query.path || ''))) throw bad('invalid backup path');
  const r = await runner('DELETE', `/api/backups?dest=${encodeURIComponent(await ensureBackupDir())}&path=${encodeURIComponent(req.query.path || '')}`);
  audit(req, 'backup-delete', null, { backup: req.query.path });
  res.json(r);
}));

backupsRoutes.post('/api/backups/restore', wrap(async (req, res) => {
  const dest = await ensureBackupDir();
  const rel = String(req.body?.path || '');
  const location = cleanLocation(req.body?.location);
  if (!BACKUP_PATH_RE.test(rel)) throw bad('invalid backup path');
  const m = await runner('GET', `/api/backups/manifest?dest=${encodeURIComponent(dest)}&path=${encodeURIComponent(rel)}`);
  const saved = copyOf(m.vm);
  const name = String(req.body?.name || `${saved.name} (restored)`).slice(0, 64);
  if (!NAME_RE.test(name)) throw bad(NAME_MSG);
  const rest = validateSaved({ ...saved, name });
  const used = await takenPorts([...(rest.portForwards || []).map((f) => f.host), ...(rest.rdp?.port ? [rest.rdp.port] : [])]);
  const vm = {
    ...rest, name, id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), restoredFrom: rel,
    template: false, baseTemplate: null, autostart: false, sourceImage: null, backup: { schedule: 'off' }, pending: { stage: 'restoring' },
    portForwards: (rest.portForwards || []).map((f) => ({ ...f, host: freePort(f.host, used, f.proto) })),
    ...(rest.rdp?.port ? { rdp: { ...rest.rdp, port: freePort(rest.rdp.port, used) } } : {}),
  };
  db.vms.push(vm);
  saveDb();
  provision(vm, { restoreFrom: rel, location });
  res.json(await withStatus(vm));
}));

backupsRoutes.get('/api/settings', wrap(async (req, res) => {
  res.json({ backupDir: await ensureBackupDir(), compress: db.settings.compress !== false, deviceLogin: deviceLoginOn(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}));
backupsRoutes.put('/api/settings', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.backupDir !== undefined) {
    const dir = String(b.backupDir).trim();
    if (dir && (!dir.startsWith('/') || dir.split('/').includes('..'))) throw bad('backup folder must be an absolute path, e.g. /Volumes/Backup/VMs');
    if (dir) await runner('POST', '/api/backups/check', { dest: dir });
    db.settings.backupDir = dir || undefined;
  }
  if (b.compress !== undefined) db.settings.compress = !!b.compress;
  if (b.deviceLogin !== undefined) {
    db.settings.deviceLogin = b.deviceLogin === true;
    audit(req, db.settings.deviceLogin ? 'device-login-on' : 'device-login-off', null);
  }
  saveDb();
  res.json({ ok: true, backupDir: await ensureBackupDir(), compress: db.settings.compress !== false, deviceLogin: deviceLoginOn() });
}));
backupsRoutes.post('/api/settings/check-backup-dir', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/backups/check', { dest: String(req.body?.dest || '') }));
}));
