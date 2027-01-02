// A VM's disks: snapshots, extra disks, moving and compacting.
import express from 'express';
import { LONG, OLD_WINDOWS, db, saveDb, vmOf, runner, specFor, wrap, bad, audit, qemuVmFor, rememberSizes, startWith, changeDisks } from './core.js';
import { ISO_RE, cleanLocation, DISK_RE } from './names.js';
import { refreshLibrary, inLibrary } from './library.js';
import { withStatus } from './provision.js';
import { stamp } from './schedule.js';
import { refuseIfProtected } from './protect.js';
import { noteOf, setNote } from './snap-notes.js';
import { forgetUpdates } from './os-updates.js';

export const vmDisksRoutes = express.Router();

// ---------- snapshots ----------
/** A copy that is still being made has no disk yet, and a folder made for its snapshots would stop the copy. */
function refuseIfPending(vm) {
  if (vm.pending) throw bad('This VM is still being set up', 409);
}
/** A template's disk is read-only, and going back on it would break the linked VMs. (macOS copies stand on their own.) */
function refuseIfTemplate(vm) {
  if (vm.template && vm.engine === 'qemu') throw bad("A template's disk is locked, so its snapshots can't be changed or used. Convert the template back to a VM first.", 409);
}
vmDisksRoutes.get('/api/vms/:id/snapshots', wrap(async (req, res) => {
  const vm = vmOf(req);
  if (vm.pending) return res.json([]);
  const snaps = await runner('GET', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`);
  res.json(snaps.map((s) => (noteOf(vm, s.name) ? { ...s, note: noteOf(vm, s.name) } : s)));
}));
vmDisksRoutes.post('/api/vms/:id/snapshots', wrap(async (req, res) => {
  const vm = vmOf(req);
  refuseIfPending(vm);
  refuseIfTemplate(vm);
  const name = String(req.body?.name || '').trim() || stamp();
  const r = await runner('POST', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`, { name }, LONG);
  setNote(vm, name, req.body?.note);
  audit(req, 'snapshot', vm, { snapshot: name });
  res.json(r);
}));
vmDisksRoutes.put('/api/vms/:id/snapshots/:name/note', wrap(async (req, res) => {
  const vm = vmOf(req);
  refuseIfPending(vm);
  if (typeof req.body?.note !== 'string') throw bad('note must be text');
  const snaps = await runner('GET', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`);
  if (!snaps.some((s) => s.name === req.params.name)) throw bad('No such snapshot', 404);
  setNote(vm, req.params.name, req.body.note);
  res.json({ ok: true, note: noteOf(vm, req.params.name) });
}));
vmDisksRoutes.post('/api/vms/:id/snapshots/:name/restore', wrap(async (req, res) => {
  const vm = vmOf(req);
  refuseIfPending(vm);
  refuseIfTemplate(vm);
  refuseIfProtected(vm, 'put back to a snapshot');
  // a live snapshot of a shut-down VM is restored by starting the VM from it
  const body = vm.engine === 'qemu' ? { spec: specFor(vm), ...(req.body?.disksOnly === true ? { disksOnly: true } : {}) } : {};
  const r = await startWith(vm, { path: `/snapshots/${encodeURIComponent(req.params.name)}/restore?engine=${vm.engine}`, body, timeout: LONG, what: 'going back to a snapshot' });
  audit(req, 'snapshot-restore', vm, { snapshot: req.params.name });
  // a disk that was made bigger after the snapshot has its old size again
  rememberSizes(vm, r.sizes);
  forgetUpdates(vm);
  if (r.started) {
    delete vm.startError;
    vm.lastAction = { action: 'start', at: new Date().toISOString() };
  }
  saveDb();
  res.json(r);
}));
vmDisksRoutes.delete('/api/vms/:id/snapshots/:name', wrap(async (req, res) => {
  const vm = vmOf(req);
  refuseIfPending(vm);
  refuseIfTemplate(vm);
  const r = await runner('DELETE', `/api/vms/${vm.id}/snapshots/${encodeURIComponent(req.params.name)}?engine=${vm.engine}`, undefined, LONG);
  setNote(vm, req.params.name, '');
  audit(req, 'snapshot-delete', vm, { snapshot: req.params.name });
  res.json(r);
}));

vmDisksRoutes.post('/api/vms/:id/disks', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const disks = vm.disks || [];
  const free = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8'].filter((x) => !disks.some((d) => d.id === x));
  if (!free.length) throw bad('A VM can have up to 8 extra disks', 409);
  if (disks.length && vm.os === 'windows' && OLD_WINDOWS.includes(vm.winVersion)) throw bad('Windows 7 and older VMs use IDE, which has room for one extra disk', 409);
  const b = req.body || {};
  const sizeGB = parseInt(b.sizeGB ?? 16, 10);
  if (!(sizeGB >= 1 && sizeGB <= 4096)) throw bad('sizeGB must be between 1 and 4096');
  let source = null;
  if (b.source) {
    if (typeof b.source !== 'string' || !ISO_RE.test(b.source) || !DISK_RE.test(b.source)) throw bad('Disk images must be .qcow2, .img, .vmdk, .vdi, .vhdx or .raw');
    await refreshLibrary({ strict: true });
    if (!inLibrary(b.source)) throw bad(`Image not found: ${b.source}`, 404);
    source = `isos/${b.source}`;
  }
  await changeDisks(vm, 'getting another disk', async () => {
    let diskId;
    let r;
    while (!r) {
      diskId = free.shift();
      r = await runner('POST', `/api/vms/${vm.id}/disks`, { diskId, sizeGB, source }, LONG).catch((e) => {
        // a disk that was being added while StackMini stopped left its file: take the next place
        if (!free.length || !/^That disk already exists/.test(e.message)) throw e;
      });
    }
    vm.disks = [...(vm.disks || []), { id: diskId, sizeGB: r.sizeGB || sizeGB, ...(b.source ? { source: b.source } : {}), addedAt: new Date().toISOString() }];
    saveDb();
  });
  res.json(await withStatus(vm));
}));

vmDisksRoutes.patch('/api/vms/:id/disks/:diskId', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const d = (vm.disks || []).find((x) => x.id === req.params.diskId);
  if (!d) throw bad('No such disk', 404);
  const sizeGB = parseInt(req.body?.sizeGB, 10);
  if (!(sizeGB >= 1 && sizeGB <= 4096)) throw bad('sizeGB must be between 1 and 4096');
  if (sizeGB < d.sizeGB) throw bad('Disks can only grow, not shrink');
  if (sizeGB > d.sizeGB) await runner('POST', `/api/vms/${vm.id}/resize`, { diskGB: sizeGB, diskId: d.id });
  d.sizeGB = sizeGB;
  saveDb();
  res.json(await withStatus(vm));
}));

vmDisksRoutes.delete('/api/vms/:id/disks/:diskId', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  if (!(vm.disks || []).some((x) => x.id === req.params.diskId)) throw bad('No such disk', 404);
  if (db.vms.some((v) => v.baseTemplate === vm.id)) throw bad('Linked VMs depend on this VM\'s disks', 409);
  refuseIfProtected(vm, 'separated from its disk');
  await changeDisks(vm, 'losing a disk', async () => {
    await runner('DELETE', `/api/vms/${vm.id}/disks/${req.params.diskId}`);
    audit(req, 'disk-delete', vm, { disk: req.params.diskId });
    vm.disks = vm.disks.filter((x) => x.id !== req.params.diskId);
    saveDb();
  });
  res.json(await withStatus(vm));
}));

// ---------- move a VM to another folder or drive ----------
vmDisksRoutes.post('/api/vms/:id/move', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  const location = cleanLocation(req.body?.location);
  const st = await withStatus(vm);
  if (st.status.running) throw bad('Shut the VM down before you move it', 409);
  if (vm.exportJob?.state === 'running') throw bad('Wait for the export to finish', 409);
  vm.pending = { stage: 'moving' };
  saveDb();
  (async () => {
    try {
      const r = await runner('POST', `/api/vms/${vm.id}/move?engine=${vm.engine}`, { location, name: vm.name }, LONG);
      vm.lastMove = { ok: true, at: new Date().toISOString(), path: r.path };
    } catch (e) {
      console.error(`moving ${vm.name}:`, e.message);
      vm.lastMove = { ok: false, at: new Date().toISOString(), error: e.message };
    }
    delete vm.pending;
    saveDb();
  })();
  res.json(await withStatus(vm));
}));

// ---------- compact disks ----------
vmDisksRoutes.post('/api/vms/:id/compact', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const r = await runner('POST', `/api/vms/${vm.id}/compact`, {}, LONG);
  res.json({ ...(await withStatus(vm)), compact: r });
}));
