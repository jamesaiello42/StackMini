// Backups, and the settings they share a page with.
import express from 'express';
import crypto from 'node:crypto';
import { backupDue } from './schedule.js';
import { db, saveDb, findVm, runner, wrap, bad, audit, deviceLoginOn, ensureBackupDir } from './core.js';
import { alertOwner } from './alerts.js';
import { NAME_RE, NAME_MSG, cleanLocation } from './names.js';
import { usedHostPorts, freePort } from './vm-fields.js';
import { provision, withStatus } from './provision.js';

export const backupsRoutes = express.Router();

const backupQueue = [];
let backupRunning = false;
const BACKUP_PATH_RE = /^\w[\w.\-]*\/\w[\w.\-]*$/; // <vm folder>/<timestamp>, never . or ..
function queueBackup(vm, reason) {
  if (backupQueue.some((q) => q.vm.id === vm.id)) return;
  backupQueue.push({ vm, reason });
  pumpBackups();
}
async function pumpBackups() {
  if (backupRunning) return;
  const next = backupQueue.shift();
  if (!next) return;
  backupRunning = true;
  const { vm, reason } = next;
  const started = new Date().toISOString();
  try {
    const dest = await ensureBackupDir();
    const { id, status, pending, lastBackup, ...record } = vm;
    const job = await runner('POST', `/api/vms/${vm.id}/backup`, {
      spec: { ...record, id }, dest, keep: vm.backup?.keep || 7, compress: db.settings.compress !== false,
    });
    let j = job;
    while (j.state === 'running') {
      await new Promise((r) => setTimeout(r, 2000));
      j = await runner('GET', `/api/jobs/${job.id}`);
    }
    if (j.state !== 'done') throw new Error(j.error || 'backup failed');
    vm.lastBackup = { at: started, ok: true, reason, path: j.result.path, sizeBytes: j.result.sizeBytes, live: j.result.live };
    console.log(`backup: ${vm.name} -> ${j.result.path}`);
  } catch (e) {
    vm.lastBackup = { at: started, ok: false, reason, error: e.message };
    console.error(`backup: ${vm.name}: ${e.message}`);
    if (reason === 'scheduled') alertOwner('failed', `Backup of ${vm.name} failed`, e.message, { vm });
  } finally {
    if (findVm(vm.id)) saveDb();
    backupRunning = false;
    pumpBackups();
  }
}

setInterval(() => {
  for (const vm of db.vms) if (backupDue(vm)) queueBackup(vm, 'scheduled');
}, 60_000).unref();

backupsRoutes.post('/api/vms/:id/backup', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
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
  if (!BACKUP_PATH_RE.test(rel)) throw bad('invalid backup path');
  const m = await runner('GET', `/api/backups/manifest?dest=${encodeURIComponent(dest)}&path=${encodeURIComponent(rel)}`);
  const used = usedHostPorts();
  const { id, status, pending, lastBackup, power, lastPower, template, baseTemplate, ...rest } = m.vm;
  const name = String(req.body?.name || `${rest.name} (restored)`).slice(0, 64);
  if (!NAME_RE.test(name)) throw bad(NAME_MSG);
  const vm = {
    ...rest, name, id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), restoredFrom: rel,
    template: false, baseTemplate: null, autostart: false, sourceImage: null, backup: { schedule: 'off' }, pending: { stage: 'restoring' },
    portForwards: (rest.portForwards || []).map((f) => ({ ...f, host: freePort(f.host, used, f.proto) })),
    ...(rest.rdp?.port ? { rdp: { ...rest.rdp, port: freePort(rest.rdp.port, used) } } : {}),
  };
  db.vms.push(vm);
  saveDb();
  provision(vm, { restoreFrom: rel, location: cleanLocation(req.body?.location) });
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
