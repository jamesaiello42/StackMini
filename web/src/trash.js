// Recently deleted VMs.
import express from 'express';
import { db, saveDb, findVm, runner, wrap, bad, audit } from './core.js';
import { withStatus } from './provision.js';
import { usedHostPorts, freePort } from './vm-fields.js';

export const trashRoutes = express.Router();

// ---------- Recently deleted (the runner keeps deleted VMs for 7 days) ----------
const TRASH_KEY_RE = /^[a-z0-9]{4,32}-\d{13}$/;
const trashItem = (key, list) => list.items.find((i) => i.key === key);
// a linked clone's disk only has its changes: without its template's disk it is lost
export function refuseIfNeededInTrash(templateId, list) {
  const need = (list.items || []).filter((i) => i.entry?.baseTemplate === templateId);
  if (need.length) throw bad(`Machines in Recently deleted are linked to this template: ${need.map((i) => i.name || i.id).join(', ')}. They can't be restored without it, so delete them permanently first.`, 409);
}
/** Another VM may have been given one of its ports since: then this one gets the next free port. Returns what moved. */
function movePorts(vm) {
  const used = usedHostPorts();
  const moved = [];
  const free = (port, proto) => {
    const p = freePort(port, used, proto);
    if (p !== port) moved.push({ from: port, to: p });
    return p;
  };
  if (vm.portForwards?.length) vm.portForwards = vm.portForwards.map((f) => ({ ...f, host: free(f.host, f.proto) }));
  if (vm.rdp?.enabled && vm.rdp.port) vm.rdp = { ...vm.rdp, port: free(vm.rdp.port, 'tcp') };
  return moved;
}
trashRoutes.get('/api/trash', wrap(async (req, res) => {
  const t = await runner('GET', '/api/trash');
  res.json({ ...t, items: t.items.map(({ entry, ...i }) => ({ ...i, os: entry?.os || null, engine: entry?.engine || null })) });
}));
trashRoutes.post('/api/trash/:key/restore', wrap(async (req, res) => {
  if (!TRASH_KEY_RE.test(req.params.key)) throw bad('not found', 404);
  const list = await runner('GET', '/api/trash');
  const item = trashItem(req.params.key, list);
  if (!item) throw bad('Not in Recently deleted', 404);
  if (findVm(item.id)) throw bad('A VM with the same id exists; it can\'t be restored over it', 409);
  const base = item.entry?.baseTemplate;
  if (base && !findVm(base)) {
    const tpl = list.items.find((i) => i.id === base);
    throw bad(tpl ? `This machine is linked to the template "${tpl.name || base}", which is also in Recently deleted. Restore the template first.`
      : 'This machine is linked to a template that was deleted permanently, so it can\'t run anymore.', 409);
  }
  const r = await runner('POST', `/api/trash/${req.params.key}/restore`, {});
  const vm = { ...(r.entry || { id: item.id, name: item.name || item.id, os: 'other', engine: 'qemu' }), id: item.id };
  delete vm.pending;
  vm.autostart = false;
  vm.power = null;
  vm.restoredAt = new Date().toISOString();
  const movedPorts = movePorts(vm);
  db.vms.push(vm);
  saveDb();
  audit(req, 'restore-from-trash', vm, { trash: req.params.key, ...(movedPorts.length ? { movedPorts } : {}) });
  res.json({ ...(await withStatus(vm)), movedPorts });
}));
trashRoutes.delete('/api/trash/:key', wrap(async (req, res) => {
  if (!TRASH_KEY_RE.test(req.params.key)) throw bad('not found', 404);
  const list = await runner('GET', '/api/trash');
  const item = trashItem(req.params.key, list);
  if (item?.entry?.template) refuseIfNeededInTrash(item.id, list);
  const r = await runner('DELETE', `/api/trash/${req.params.key}`);
  audit(req, 'delete-permanent', { id: r.id, name: r.name }, { from: 'Recently deleted' });
  res.json({ ok: true });
}));
trashRoutes.delete('/api/trash', wrap(async (req, res) => {
  const t = await runner('GET', '/api/trash');
  const errors = [];
  let erased = 0;
  const left = [...t.items];
  // templates last: a linked clone that can't be erased (its drive isn't connected) still needs its template
  for (const it of [...t.items].sort((a, b) => !!a.entry?.template - !!b.entry?.template)) {
    try {
      if (it.entry?.template) refuseIfNeededInTrash(it.id, { items: left });
      await runner('DELETE', `/api/trash/${it.key}`);
      audit(req, 'delete-permanent', { id: it.id, name: it.name }, { from: 'Empty Recently deleted' });
      left.splice(left.indexOf(it), 1);
      erased++;
    } catch (e) {
      errors.push(`${it.name || it.id}: ${e.message}`);
    }
  }
  res.json({ ok: !errors.length, erased, errors });
}));
