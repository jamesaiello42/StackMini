// Live migration to another Mac running StackMini.
import express from 'express';
import { PROFILES } from './catalog.js';
import { LONG, db, hashStoredPassword, saveDb, findVm, runner, specFor, wrap, bad, audit } from './core.js';
import { validateVm } from './vm-fields.js';
import { withStatus } from './provision.js';

export const migrateRoutes = express.Router();

// ---------- live migration to another Mac running StackMini ----------
// The source's web app drives it: it asks the destination's web app (with an API token made
// there) to get ready, has its runner copy disks + memory straight to the destination's QEMU
// (TLS with a one-time key), then tells the destination it's done.
const MIGRATE_FIELDS = ['name', 'os', 'arch', 'cpus', 'memoryMB', 'diskGB', 'firmware', 'tpm', 'secureBoot', 'nic', 'display', 'diskBus', 'cdBus', 'bootMenu',
  'nics', 'monitors', 'cpuCap', 'cpuPriority', 'network', 'audio', 'clipboard', 'portForwards', 'notes', 'screen', 'isolated'];

function migrationBlocker(vm) {
  if (vm.engine !== 'qemu') return 'macOS VMs can\'t be live-migrated (Apple\'s framework doesn\'t allow it). Shut it down and use a backup or Tart to copy it.';
  if (vm.template) return 'Templates can\'t be migrated';
  if (!vm.status?.running) return 'Only a running VM can be live-migrated. Start it first.';
  if (vm.status?.paused) return 'Resume the VM first';
  if ((vm.usb || []).length) return 'Detach the USB devices first (they belong to this Mac)';
  if ((vm.shares || []).length) return 'Remove the shared folders first (they are folders on this Mac)';
  if ((vm.gpu3d || 'off') !== 'off') return 'VMs with 3D acceleration can\'t be migrated';
  if (vm.status?.encryption?.encrypted) return 'Encrypted VMs can\'t be live-migrated yet';
  return null;
}

async function remote(base, token, method, p, body, timeoutMs = 300000) {
  let res;
  try {
    res = await fetch(new URL(p, base), {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw bad(`Can't reach ${base}: ${e.cause?.code || e.message}`, 502);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw bad('The other Mac refused the API token', 502);
  if (!res.ok) throw bad(`The other Mac: ${data.error || res.status}`, 502);
  return data;
}

migrateRoutes.post('/api/vms/:id/migrate', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (vm.migration?.state === 'running') throw bad('This VM is already being migrated', 409);
  const b = req.body || {};
  let base;
  try { base = new URL(String(b.url || '')); } catch { throw bad('Enter the other Mac\'s StackMini address, like http://mac-mini.local:8080'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw bad('The address must start with http:// or https://');
  const token = String(b.token || '');
  if (!/^vmm_[\w-]+$/.test(token)) throw bad('Enter an API token made on the other Mac (Settings → API tokens)');
  const full = await withStatus(vm);
  const why = migrationBlocker(full);
  if (why) throw bad(why, 409);
  const target = `${base.protocol}//${base.host}`;
  // the destination must not be this Mac
  const here = await remote(target, token, 'GET', '/api/host', null, 15000);
  if (!here.connected) throw bad('StackMini on the other Mac can\'t reach its runner', 502);
  const mine = await runner('GET', '/api/info');
  if (here.hostname && mine.hostname && here.hostname === mine.hostname && here.dataDir === mine.dataDir) throw bad('That address is this Mac');
  vm.migration = { state: 'running', to: target, phase: 'preparing', startedAt: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
  (async () => {
    let prepared = false;
    try {
      const info = await runner('GET', `/api/vms/${vm.id}/migration-info`);
      const record = Object.fromEntries(MIGRATE_FIELDS.filter((k) => vm[k] !== undefined).map((k) => [k, vm[k]]));
      const t = await remote(target, token, 'POST', '/api/migrations/incoming', {
        id: vm.id, vm: { ...record, disks: (vm.disks || []).map((d) => ({ id: d.id, sizeGB: d.sizeGB })), cloudInit: vm.cloudInit || null }, info,
      });
      prepared = true;
      vm.migration.phase = 'copying';
      saveDb();
      await runner('POST', `/api/vms/${vm.id}/migrate-out`, { target: { ...t, host: base.hostname.replace(/^\[|\]$/g, '') } }, LONG);
      await remote(target, token, 'POST', `/api/migrations/${vm.id}/finish`, {});
      vm.migration = { state: 'done', to: target, at: new Date().toISOString() };
      // this copy is now stale: never start it by itself
      vm.autostart = false;
      vm.power = null;
      if (b.deleteSource) {
        await runner('DELETE', `/api/vms/${vm.id}?engine=qemu`).catch(() => {});
        db.vms = db.vms.filter((v) => v.id !== vm.id);
        audit(req, 'delete-permanent', vm, { reason: `moved to ${target} by live migration` });
      }
    } catch (e) {
      if (prepared) await remote(target, token, 'POST', `/api/migrations/${vm.id}/abort`, {}).catch(() => {});
      vm.migration = { state: 'error', to: target, error: e.message, at: new Date().toISOString() };
    }
    saveDb();
  })();
}));

// the destination side (called by the other Mac with an API token)
migrateRoutes.post('/api/migrations/incoming', wrap(async (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '');
  if (!/^[a-z0-9]{4,32}$/.test(id)) throw bad('bad id');
  if (findVm(id)) throw bad('A VM with this id is already on this Mac', 409);
  const host = await runner('GET', '/api/info');
  const info = b.info || {};
  const input = b.vm || {};
  if (info.hostArch && host.hostArch && info.hostArch !== host.hostArch) throw bad(`This Mac is ${host.hostArch} and the VM's is ${info.hostArch}: live migration needs the same kind of Mac`, 409);
  const os = ['linux', 'windows', 'other'].includes(input.os) ? input.os : 'other';
  const vm = validateVm(Object.fromEntries(MIGRATE_FIELDS.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])), { ...(PROFILES[os] || PROFILES.other), os });
  vm.engine = 'qemu';
  vm.arch = ['aarch64', 'x86_64'].includes(input.arch) ? input.arch : host.hostArch;
  vm.id = id;
  vm.disks = (Array.isArray(input.disks) ? input.disks : []).filter((d) => /^d[1-8]$/.test(d?.id)).map((d) => ({ id: d.id, sizeGB: parseInt(d.sizeGB, 10) || 1 }));
  if (input.cloudInit && typeof input.cloudInit === 'object') {
    vm.cloudInit = input.cloudInit;
    hashStoredPassword(vm.cloudInit);
  }
  vm.createdAt = new Date().toISOString();
  vm.migratedIn = { at: vm.createdAt };
  vm.pending = { stage: 'migrating' };
  db.vms.push(vm);
  saveDb();
  try {
    const disks = (Array.isArray(info.disks) ? info.disks : []).map((d) => ({ drive: String(d.drive), sizeBytes: parseInt(d.sizeBytes, 10) }));
    const r = await runner('POST', `/api/vms/${id}/incoming`, { spec: specFor(vm), disks, qemuVersion: info.qemuVersion || null }, 600000);
    res.json(r);
  } catch (e) {
    db.vms = db.vms.filter((v) => v.id !== id);
    saveDb();
    throw e;
  }
}));

migrateRoutes.post('/api/migrations/:id/finish', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm || vm.pending?.stage !== 'migrating') throw bad('No migration of this VM is waiting here', 404);
  await runner('POST', `/api/vms/${vm.id}/incoming/finish`, {});
  delete vm.pending;
  vm.migratedIn = { ...(vm.migratedIn || {}), finishedAt: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
}));

migrateRoutes.post('/api/migrations/:id/abort', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm || vm.pending?.stage !== 'migrating') throw bad('No migration of this VM is waiting here', 404);
  await runner('POST', `/api/vms/${vm.id}/incoming/abort`, {});
  db.vms = db.vms.filter((v) => v.id !== vm.id);
  saveDb();
  res.json({ ok: true });
}));
