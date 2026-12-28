// Appliances (.ova): export and import.
import express from 'express';
import crypto from 'node:crypto';
import { PROFILES } from './catalog.js';
import { LONG, OLD_WINDOWS, db, saveDb, findVm, runner, wrap, bad, qemuVmFor, refuseIfLocked } from './core.js';
import { cleanLocation, cleanName } from './names.js';
import { refreshLibrary, inLibrary } from './library.js';
import { validateVm } from './vm-fields.js';
import { provision, withStatus } from './provision.js';

export const appliancesRoutes = express.Router();

// ---------- appliances (.ova): export and import ----------
appliancesRoutes.post('/api/vms/:id/export', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  if (vm.exportJob?.state === 'running') throw bad('This VM is already being exported', 409);
  const st = await withStatus(vm);
  if (st.status.running || st.status.suspended) throw bad('Shut the VM down before you export it', 409);
  await refuseIfLocked(vm);
  const base = String(vm.name).replace(/[^\w.\-]+/g, '-').replace(/^[.\-]+|[.\-]+$/g, '') || vm.id;
  const fileName = req.body?.fileName ? cleanName(String(req.body.fileName).replace(/(\.ova)?$/i, '.ova')) : `${base}.ova`;
  if (!/\.ova$/i.test(fileName)) throw bad('The file name must end in .ova');
  await refreshLibrary();
  if (inLibrary(fileName)) throw bad(`${fileName} already exists in the image library`, 409);
  vm.exportJob = { state: 'running', file: fileName, startedAt: new Date().toISOString() };
  saveDb();
  (async () => {
    try {
      const { id, status, pending, lastBackup, exportJob, ...record } = vm;
      const r = await runner('POST', `/api/vms/${vm.id}/export`, { spec: { ...record, id }, fileName }, LONG);
      vm.exportJob = { state: 'done', file: r.name, size: r.size, at: new Date().toISOString() };
    } catch (e) {
      console.error(`exporting ${vm.name}:`, e.message);
      vm.exportJob = { state: 'error', file: fileName, error: e.message, at: new Date().toISOString() };
    }
    if (findVm(vm.id)) saveDb();
  })();
  res.json(await withStatus(vm));
}));

appliancesRoutes.get('/api/appliances/inspect', wrap(async (req, res) => {
  const name = cleanName(req.query.name);
  res.json(await runner('GET', `/api/appliances/inspect?name=${encodeURIComponent(name)}`, null, 60000));
}));

appliancesRoutes.post('/api/appliances/import', wrap(async (req, res) => {
  const b = req.body || {};
  const file = cleanName(b.name);
  if (!/\.ova$/i.test(file)) throw bad('Pick an .ova file from the image library');
  const location = cleanLocation(b.location);
  const info = await runner('GET', `/api/appliances/inspect?name=${encodeURIComponent(file)}`, null, 60000);
  const os = ['linux', 'windows', 'other'].includes(info.os) ? info.os : 'other';
  const name = String(b.vmName || info.name || file.replace(/\.ova$/i, '')).replace(/[^\w .\-()]+/g, '_').trim().slice(0, 64) || 'Imported VM';
  const base = { ...(PROFILES[os] || PROFILES.other), os, bootFromCd: false, portForwards: [] };
  const vm = validateVm({
    name, arch: info.arch, winVersion: info.winVersion, firmware: info.firmware, tpm: info.tpm,
    cpus: b.cpus ?? info.cpus, memoryMB: b.memoryMB ?? Math.min(262144, Math.max(256, info.memoryMB)), diskGB: Math.min(4096, Math.max(1, info.disks?.[0]?.sizeGB || 1)),
    notes: info.notes ? String(info.notes).slice(0, 10000) : undefined,
  }, base);
  // VirtualBox and VMware guests have drivers for these, not for VirtIO (Windows)
  if (os === 'windows' && !OLD_WINDOWS.includes(vm.winVersion)) Object.assign(vm, { diskBus: 'nvme', nic: 'e1000e' });
  if (vm.winVersion === '9x') vm.display = 'std'; // like any imported disk with 95, 98 or Me
  Object.assign(vm, { engine: 'qemu', id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), importedFrom: file, pending: { stage: 'importing' } });
  db.vms.push(vm);
  saveDb();
  provision(vm, { appliance: file, location, start: !!b.start });
  res.json(await withStatus(vm));
}));
