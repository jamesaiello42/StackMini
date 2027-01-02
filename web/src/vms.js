// VMs: list, create, clone, change, start, stop and delete.
import express from 'express';
import crypto from 'node:crypto';
import { PROFILES } from './catalog.js';
import {
  RUNNER_URL, RUNNER_TOKEN, LONG, OLD_WINDOWS, db, saveDb, vmOf, runner, specFor, actionOf, wrap, bad,
  audit, qemuVmFor, refuseIfLocked, isBusy, SUSPEND_MS, statusOf, startWith, refuseWhileStarting,
} from './core.js';
import { NAME_RE, NAME_MSG, cleanLocation } from './names.js';
import { library, refreshLibrary, inLibrary, ensureVirtioDrivers, VIRTIO_WAIT } from './library.js';
import { cleanLocalAccount, validateVm, takenPorts, freePort } from './vm-fields.js';
import { copyOf } from './vm-copy.js';
import { provision, withStatus, quickCreate } from './provision.js';
import { refuseIfSandboxBusy } from './sandbox.js';
import { refuseIfNeededInTrash } from './trash.js';
import { refuseIfProtected } from './protect.js';
import { describeChanges } from './changes.js';

export const vmsRoutes = express.Router();

vmsRoutes.get('/api/vms', wrap(async (req, res) => {
  res.json(await Promise.all(db.vms.map(withStatus)));
}));

vmsRoutes.get('/api/vms/:id', wrap(async (req, res) => {
  const vm = vmOf(req);
  res.json(await withStatus(vm));
}));

vmsRoutes.post('/api/vms', wrap(async (req, res) => {
  await refreshLibrary();
  const location = cleanLocation(req.body?.location);
  const os = req.body?.os || 'linux';
  const base = { ...(PROFILES[os] || PROFILES.other), os, bootFromCd: true, portForwards: [] };
  const vm = validateVm(req.body || {}, base);
  vm.arch = vm.arch || 'aarch64';
  // a Linux desktop (Ubuntu Desktop, Fedora Workstation) gets a sound card unless one was chosen
  if (os === 'linux' && req.body?.audio === undefined && /desktop|workstation/i.test(vm.iso || '')) vm.audio = 'auto';
  vm.id = crypto.randomBytes(4).toString('hex');
  vm.createdAt = new Date().toISOString();
  // only the name is saved; the password goes to the runner once, for the setup answer file
  // 7 and older don't read this answer file (their Setup asks for the account itself)
  const account = os === 'windows' && !vm.sourceImage && !OLD_WINDOWS.includes(vm.winVersion) ? cleanLocalAccount(req.body?.localAccount) : null;
  if (account) vm.localAccount = { name: account.name };
  if (vm.sourceImage) {
    // converting an imported disk can take minutes: do it in the background
    vm.bootFromCd = false;
    vm.pending = { stage: 'preparing' };
    db.vms.push(vm);
    saveDb();
    provision(vm, { start: !!req.body.start, location });
    return res.json(await withStatus(vm));
  }
  await runner('POST', `/api/vms/${vm.id}/prepare`, { ...specFor(vm), location, ...(account ? { localAccount: account } : {}) });
  db.vms.push(vm);
  saveDb();
  const fetchingDrivers = await ensureVirtioDrivers(vm);
  if (req.body.start) {
    await startWith(vm).catch((e) => { vm.startError = e.message; saveDb(); });
  }
  res.json({ ...(await withStatus(vm)), ...(fetchingDrivers ? { warning: VIRTIO_WAIT } : {}) });
}));

// Quick Create: cloud image + cloud-init => a ready-to-SSH Linux VM
vmsRoutes.post('/api/vms/quick', wrap(async (req, res) => res.json(await quickCreate(req.body || {}, req))));

vmsRoutes.post('/api/vms/:id/clone', wrap(async (req, res) => {
  const src = vmOf(req);
  if (src.pending) throw bad('That VM is still being set up', 409);
  const st = await statusOf(src);
  if (st.running) throw bad('Shut the VM down before you clone it', 409);
  if (st.install && st.install !== 'ready') throw bad('That VM is still being set up', 409); // macOS that is being installed
  await refuseIfLocked(src);
  const name = String(req.body?.name || `${src.name} copy`).slice(0, 64);
  if (!NAME_RE.test(name)) throw bad(NAME_MSG);
  const location = cleanLocation(req.body?.location);
  const used = await takenPorts([...(src.portForwards || []).map((f) => f.host + 1), ...(src.rdp?.port ? [33890] : [])]);
  const vm = {
    ...copyOf(src), name, id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), clonedFrom: src.id,
    autostart: false, sourceImage: null, pending: { stage: 'cloning' },
    fakenet: undefined, // there is one fake internet helper: the original
    baseTemplate: null, // a full copy needs no template, even when it's a copy of a linked clone
    ...(src.rdp?.port ? { rdp: { ...src.rdp, port: freePort(33890, used) } } : {}),
    // forwarded host ports must be unique, so the copy gets the next free ones
    portForwards: (src.portForwards || []).map((f) => ({ ...f, host: freePort(f.host + 1, used, f.proto) })),
  };
  db.vms.push(vm);
  saveDb();
  provision(vm, { cloneFrom: src.id, location });
  res.json(await withStatus(vm));
}));

// ---------- templates ----------
vmsRoutes.post('/api/vms/:id/template', wrap(async (req, res) => {
  const vm = vmOf(req);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  const on = req.body?.on !== false;
  if (!on) {
    const children = db.vms.filter((v) => v.baseTemplate === vm.id);
    if (children.length) throw bad(`Linked VMs depend on this template: ${children.map((v) => v.name).join(', ')}`, 409);
    if (vm.template) refuseIfNeededInTrash(vm.id, await runner('GET', '/api/trash'));
    await refuseIfSandboxBusy(vm);
  }
  await runner('POST', `/api/vms/${vm.id}/template?engine=${vm.engine}`, { on });
  vm.template = on;
  if (on) {
    vm.autostart = false;
    vm.power = null;
    vm.timer = null;
    vm.autoSnap = null;
    vm.bootFromCd = false;
    vm.backup = { ...(vm.backup || {}), schedule: 'off' };
  } else {
    // a template that goes back to a normal VM stops being a test template;
    // it stays isolated, on purpose: isolation is one-way (see check-templates.js)
    delete vm.checkTemplate;
    if (vm.tags) vm.tags = vm.tags.filter((t) => t !== 'test-template');
  }
  saveDb();
  res.json(await withStatus(vm));
}));

vmsRoutes.post('/api/vms/:id/deploy', wrap(async (req, res) => {
  const tpl = vmOf(req);
  if (!tpl.template) throw bad('That VM is not a template', 400);
  await refuseIfLocked(tpl);
  const b = req.body || {};
  const location = cleanLocation(b.location);
  await refreshLibrary();
  const linked = b.linked !== false && tpl.engine === 'qemu';
  const used = await takenPorts((tpl.portForwards || []).map((f) => f.host + 1));
  const { autostart: _on, notes: _notes, ...rest } = copyOf(tpl); // the template's notes are about the template
  const overrides = {
    name: b.name || `${tpl.name.slice(0, 59)}-${Math.random().toString(36).slice(2, 6)}`,
    cpus: b.cpus, memoryMB: b.memoryMB, diskGB: b.diskGB, autostart: b.autostart, network: b.network,
  };
  if (tpl.cloudInit || b.cloudInit) overrides.cloudInit = { ...(tpl.cloudInit || {}), ...(b.cloudInit || {}) };
  const vm = validateVm(overrides, { ...rest, sourceImage: null });
  if (vm.diskGB < tpl.diskGB) throw bad(`Disk can't be smaller than the template's ${tpl.diskGB} GB`);
  Object.assign(vm, {
    id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), fromTemplate: tpl.id,
    baseTemplate: linked ? tpl.id : null, template: false, backup: { schedule: 'off' }, pending: { stage: 'cloning' },
    portForwards: (vm.network?.mode || 'nat') !== 'nat' ? [] : (tpl.portForwards || []).map((f) => ({ ...f, host: freePort(f.host + 1, used, f.proto) })),
  });
  db.vms.push(vm);
  saveDb();
  provision(vm, { cloneFrom: tpl.id, linked, start: b.start !== false, location });
  res.json(await withStatus(vm));
}));

// ---------- live screen thumbnail & stats ----------
vmsRoutes.get('/api/vms/:id/screenshot', wrap(async (req, res) => {
  const vm = vmOf(req);
  const r = await fetch(`${RUNNER_URL}/api/vms/${vm.id}/screenshot?engine=${vm.engine}`, {
    headers: { authorization: `Bearer ${RUNNER_TOKEN}` }, signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!r || !r.ok) return res.status(204).end();
  res.set({ 'content-type': 'image/png', 'cache-control': 'no-store' });
  res.end(Buffer.from(await r.arrayBuffer()));
}));

vmsRoutes.get('/api/stats', wrap(async (req, res) => {
  const ids = db.vms.filter((v) => !v.pending).map((v) => `${v.engine}:${v.id}`).join(',');
  res.json(await runner('GET', `/api/stats?ids=${ids}`));
}));

// What a VM has when nothing is saved for it: made by an older version, or through the API. The page
// sends these written out, and that isn't new hardware, which would need the VM to be off.
const HARDWARE_DEFAULTS = {
  tpm: false, clipboard: true, bootMenu: false, audio: 'off', monitors: 1, nics: [], network: { mode: 'nat' }, portForwards: [], shares: [],
  isolated: false, reachMac: false,
};
const asText = (value) => JSON.stringify(value, (k, v) => (v === null ? undefined : v)); // { iface: null } is the same as no iface
const orDefault = (vm, k, value) => value ?? (k === 'secureBoot' ? vm.os === 'windows' : HARDWARE_DEFAULTS[k] ?? null);

vmsRoutes.patch('/api/vms/:id', wrap(async (req, res) => {
  const vm = vmOf(req);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  // the engine (and with it Rosetta) is chosen when the VM is made
  const { engine, arch, os, sourceImage, cloudInit, rosetta, ...changes } = req.body || {};
  if (changes.iso !== undefined || changes.extraIso !== undefined) await refreshLibrary();
  const before = structuredClone(vm);
  const next = validateVm(changes, vm);
  const changed = (k) => changes[k] !== undefined && asText(orDefault(vm, k, next[k])) !== asText(orDefault(vm, k, vm[k]));
  const newHardware = ['cpus', 'memoryMB', 'diskGB', 'firmware', 'nic', 'display', 'diskBus', 'cdBus', 'tpm', 'secureBoot', 'portForwards', 'network', 'audio', 'clipboard', 'bootMenu', 'nics', 'monitors', 'screen', 'rdp', 'winVersion', 'isolated', 'reachMac']
    .filter(changed);
  // shared folders can change while a Linux VM runs (the runner says when they can't)
  const sharesChanged = changed('shares') && JSON.stringify((next.shares || []).map(({ tag, path: p, readonly }) => [tag, p, !!readonly])) !== JSON.stringify((vm.shares || []).map(({ tag, path: p, readonly }) => [tag, p, !!readonly]));
  // new shared folders must exist on the host (checked by the runner, which sees the host's disk)
  for (const sh of next.shares || []) {
    if (!(vm.shares || []).some((o) => o.path === sh.path)) await runner('POST', '/api/shares/check', { path: sh.path });
  }
  const st = await withStatus(vm);
  if (newHardware.length && st.status.running) throw bad('Stop the VM before changing its hardware', 409);
  if (sharesChanged && st.status.suspended) throw bad('This VM is suspended. Start it (or discard its saved state) before you change its shared folders.', 409);
  if (next.diskGB < vm.diskGB) throw bad('Disks can only grow, not shrink');
  if (next.diskGB > vm.diskGB && vm.template) throw bad('Convert the template back to a VM to grow its disk');
  let live = null;
  // what a running VM already has is saved at once: a later step can fail
  const done = (...keys) => { for (const k of keys) vm[k] = next[k]; saveDb(); };
  if (sharesChanged && st.status.running) {
    if (vm.engine !== 'qemu') throw bad("macOS and Rosetta VMs (Tart) get their shared folders when they start. Shut the VM down to change them.", 409);
    if (vm.os === 'windows') throw bad('Windows has no driver for this kind of shared folder. Shut the VM down to change them.', 409);
    live = await runner('POST', `/api/vms/${vm.id}/shares/live`, { spec: specFor({ ...vm, ...next }), oldShares: specFor(vm).shares }, SUSPEND_MS);
    audit(req, 'shares-live', vm, { added: (live.added || []).map((a) => a.tag), removed: live.removed || [] });
    // the runner may move a new folder to another slot (a removed one's stays taken until restart)
    for (const sh of next.shares || []) if (Number.isInteger(live.slots?.[sh.tag])) sh.slot = live.slots[sh.tag];
    done('shares');
  }
  const mediaChanged = ['iso', 'extraIso'].filter((k) => changes[k] !== undefined && (next[k] || null) !== (vm[k] || null));
  const usbChanged = changes.usb !== undefined && JSON.stringify(next.usb) !== JSON.stringify(vm.usb);
  // what would keep it from going on can change: a disc that's gone from the library, a port that another
  // program has now, and the Mac's network connection that it's bridged to
  const sameNetwork = asText({ ...vm.network, iface: null }) === asText({ ...next.network, iface: null });
  if (st.status.suspended && (newHardware.some((k) => k !== 'portForwards' && !(k === 'network' && sameNetwork)) || mediaChanged.some((k) => next[k]) || usbChanged)) {
    throw bad('This VM is suspended. Start it (or discard its saved state) before you change its hardware or discs.', 409);
  }
  const forNextStart = !st.status.running && (newHardware.length || sharesChanged || mediaChanged.length);
  if (forNextStart) refuseWhileStarting(vm);
  // a running QEMU VM gets the new disc right away
  if (st.status.running && vm.engine === 'qemu') {
    for (const k of mediaChanged) {
      await runner('POST', `/api/vms/${vm.id}/media`, { slot: k === 'extraIso' ? 1 : 0, iso: next[k] ? `isos/${next[k]}` : null });
      done(k);
    }
  }
  // the CPU limit changes on a running VM right away
  const cpuChanged = ['cpuCap', 'cpuPriority'].some((k) => changes[k] !== undefined && next[k] !== vm[k]);
  if (cpuChanged && st.status.running && vm.engine === 'qemu') {
    await runner('POST', `/api/vms/${vm.id}/cpu-limit`, { cap: next.cpuCap || 100, priority: next.cpuPriority || 'normal' });
    done('cpuCap', 'cpuPriority');
  }
  if (next.diskGB > vm.diskGB && vm.engine === 'qemu') {
    await runner('POST', `/api/vms/${vm.id}/resize`, { diskGB: next.diskGB });
    done('diskGB');
    if (forNextStart) refuseWhileStarting(vm); // since then
  }
  // only what this request changed: a backup or another page may have changed the rest meanwhile
  for (const k of Object.keys(next)) if (JSON.stringify(next[k]) !== JSON.stringify(before[k])) vm[k] = next[k];
  saveDb();
  const said = describeChanges(before, next);
  if (said.length) audit(req, 'settings', vm, { changes: said });
  res.json({ ...(await withStatus(vm)), ...(live?.changed ? { sharesLive: live } : {}) });
}));

// ---------- pause / resume / suspend ----------
vmsRoutes.post('/api/vms/:id/:action', actionOf('pause', 'resume', 'suspend'), wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const a = req.params.action;
  const r = await runner('POST', `/api/vms/${vm.id}/${a}`, {}, a === 'suspend' ? SUSPEND_MS : undefined);
  vm.lastAction = { action: a, at: new Date().toISOString() };
  saveDb();
  audit(req, a, vm);
  res.json({ ...(await withStatus(vm)), ...(a === 'suspend' ? { savedBytes: r.bytes } : {}) });
}));

vmsRoutes.delete('/api/vms/:id/suspend', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  refuseIfProtected(vm, 'made to forget its saved state');
  await runner('DELETE', `/api/vms/${vm.id}/suspend`);
  vm.lastAction = { action: 'discard-state', at: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
}));

vmsRoutes.delete('/api/vms/:id', wrap(async (req, res) => {
  const vm = vmOf(req);
  refuseIfProtected(vm, 'deleted');
  if (vm.pending && !['error'].includes(vm.pending.stage)) throw bad('Wait for setup to finish before deleting', 409);
  const children = db.vms.filter((v) => v.baseTemplate === vm.id);
  if (children.length) throw bad(`These VMs are linked to this template: ${children.map((v) => v.name).join(', ')}. Delete them first.`, 409);
  if (vm.template) await refuseIfSandboxBusy(vm);
  const permanent = ['1', 'true'].includes(String(req.query.permanent || '')) || vm.engine === 'tart';
  if (permanent) {
    if (vm.template) refuseIfNeededInTrash(vm.id, await runner('GET', '/api/trash'));
    await runner('DELETE', `/api/vms/${vm.id}?engine=${vm.engine}`);
    audit(req, 'delete-permanent', vm);
  } else {
    const { status, timer, ...entry } = vm;
    const r = await runner('POST', `/api/vms/${vm.id}/trash`, { engine: vm.engine, entry }, LONG).catch(async (e) => {
      if (e.status !== 404) throw e;
      // no files: a copy that failed has none, and those of a delete whose answer got lost are in Recently deleted
      const trash = (await runner('GET', '/api/trash')).items.find((i) => i.id === vm.id && i.available);
      if (!trash && !vm.pending) throw bad("This VM's files are gone. To take it off the list, tick Delete permanently.", 409);
      return { trash };
    });
    const deletedAt = Date.parse(r?.trash?.deletedAt || '') || Date.now();
    audit(req, 'delete', vm, { trash: r?.trash?.key || null, restorableUntil: new Date(deletedAt + 7 * 86400000).toISOString() });
  }
  db.vms = db.vms.filter((v) => v.id !== vm.id);
  saveDb();
  res.json({ ok: true, permanent });
}));

/** Start a VM, from its page or on its schedule. Returns what the page should say about it. */
export async function startVm(vm) {
  // with the Mac, from a shared link…: whatever asks, it would write to the disk that linked VMs stand on
  if (vm.template) throw bad('Templates can\'t be started. Deploy a VM from it instead.', 409);
  if (vm.exportJob?.state === 'running') throw bad('The VM is being exported. Wait for the export to finish before starting it.', 409);
  await refreshLibrary();
  const gone = library.known && [vm.iso, vm.extraIso].find((f) => f && !inLibrary(f));
  if (gone) throw bad(`ISO ${gone} no longer exists; detach it in settings`);
  const fetchingDrivers = vm.iso && vm.bootFromCd !== false ? await ensureVirtioDrivers(vm) : false;
  const start = () => startWith(vm);
  let started;
  let newPort = null;
  try {
    started = await start().catch(async (e) => {
      // nobody can choose the port of Remote Desktop: StackMini did, so it finds another one
      const { port } = vm.rdp || {};
      if (!vm.rdp?.enabled || !port || !e.message.startsWith(`Port ${port} is used`)) throw e;
      vm.rdp = { ...vm.rdp, port: freePort(port + 1, await takenPorts([port + 1])) };
      saveDb();
      newPort = `Another program uses port ${port}, so Remote Desktop has port ${vm.rdp.port} now. Download the .rdp file again if you use one.`;
      return start();
    });
  } catch (e) {
    // locked is not a failure: the page asks for the password and starts the VM again. Nor is busy: just too early
    if (e.status === 423) delete vm.startError; else if (!isBusy(e)) vm.startError = e.message;
    saveDb();
    throw e;
  }
  delete vm.startError;
  vm.lastAction = { action: 'start', at: new Date().toISOString() };
  if (!started?.already && !started?.resumed) restarted(vm);
  return { warning: [newPort, fetchingDrivers ? VIRTIO_WAIT : started?.warning].filter(Boolean).join(' ') || null };
}

/** Its system started anew, so the restart that its updates asked for is done. */
function restarted(vm) {
  if (vm.updates?.reboot) vm.updates = { ...vm.updates, reboot: false };
}

vmsRoutes.post('/api/vms/:id/:action', actionOf('start', 'stop', 'kill', 'reset'), wrap(async (req, res) => {
  const vm = vmOf(req);
  const a = req.params.action;
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (a === 'kill' || a === 'reset') refuseIfProtected(vm, a === 'kill' ? 'forced off' : 'reset');
  if (a === 'start') {
    res.locals.startInfo = await startVm(vm);
  } else if (a === 'stop' || a === 'kill') {
    const stopped = await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: a === 'kill' });
    if (stopped?.note) res.locals.stopInfo = { note: stopped.note };
  } else {
    await runner('POST', `/api/vms/${vm.id}/reset?engine=${vm.engine}`, {});
    restarted(vm);
  }
  vm.lastAction = { action: a, at: new Date().toISOString() };
  saveDb();
  audit(req, a, vm);
  res.json({ ...(await withStatus(vm)), ...(res.locals.startInfo ? { start: res.locals.startInfo } : {}),
    ...(res.locals.stopInfo ? { stop: res.locals.stopInfo } : {}) });
}));

vmsRoutes.get('/api/vms/:id/log', wrap(async (req, res) => {
  const vm = vmOf(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/log?engine=${vm.engine}`));
}));

// ---------- network cable ----------
vmsRoutes.post('/api/vms/:id/cable', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  await runner('POST', `/api/vms/${vm.id}/link`, { up: req.body?.connected !== false });
  res.json(await withStatus(vm));
}));
