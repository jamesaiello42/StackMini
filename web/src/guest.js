// Inside a running VM: files, shared folders, Remote Desktop and USB devices.
import express from 'express';
import { saveDb, runner, actionOf, wrap, bad, audit, qemuVm, runnerStream } from './core.js';

export const guestRoutes = express.Router();

// Files in and out of a running VM, for the owner here and for a share link in share-links.js.
export const guestInfo = (vm) => runner('GET', `/api/vms/${vm.id}/guest`, null, 30000);
export const listFiles = (vm, req) => runner('GET', `/api/vms/${vm.id}/files?path=${encodeURIComponent(req.query.path || '')}`, null, 60000);
/** Where an upload goes: the folder and the name in its address. */
export const uploadPlace = (req) => ({ dir: String(req.query.dir || ''), name: String(req.query.name || 'file') });
export const uploadFile = (vm, req, res) => runnerStream('PUT', `/api/vms/${vm.id}/files?${new URLSearchParams(uploadPlace(req))}`, req, res);
export const downloadFile = (vm, req, res) => runnerStream('GET', `/api/vms/${vm.id}/files/download?path=${encodeURIComponent(req.query.path || '')}`, null, res);

guestRoutes.get('/api/vms/:id/guest', wrap(async (req, res) => {
  res.json(await guestInfo(qemuVm(req)));
}));
guestRoutes.get('/api/vms/:id/files', wrap(async (req, res) => {
  res.json(await listFiles(qemuVm(req), req));
}));
guestRoutes.put('/api/vms/:id/files', wrap(async (req, res) => {
  await uploadFile(qemuVm(req), req, res);
}));
guestRoutes.get('/api/vms/:id/files/download', wrap(async (req, res) => {
  await downloadFile(qemuVm(req), req, res);
}));
guestRoutes.post('/api/vms/:id/shares/:tag/mount', wrap(async (req, res) => {
  const vm = qemuVm(req);
  const sh = (vm.shares || []).find((x) => x.tag === req.params.tag);
  if (!sh) throw bad('no such shared folder', 404);
  const mountpoint = String(req.body?.mountpoint || `/mnt/${sh.tag}`);
  res.json(await runner('POST', `/api/vms/${vm.id}/shares/mount`, { tag: sh.tag, mountpoint, readonly: sh.readonly }, 60000));
}));
// Remote Desktop (Windows): status, turning it on in Windows, and a .rdp file for this Mac
guestRoutes.get('/api/vms/:id/rdp', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  res.json({ enabled: !!vm.rdp?.enabled, port: vm.rdp?.enabled ? vm.rdp.port : null, lan: !!vm.rdp?.lan, ...(await runner('GET', `/api/vms/${vm.id}/rdp`, null, 30000)) });
}));
// a one-time ticket for the browser's Remote Desktop: the Windows password goes in this body,
// never in a URL, and the runner keeps it in memory for a minute at most. Never logged.
guestRoutes.post('/api/vms/:id/rdp/ticket', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows' || !vm.rdp?.enabled) throw bad('Turn on Remote Desktop for this VM first', 409);
  if (req.viaToken) throw bad('Remote Desktop opens from a signed-in browser', 403);
  const { username, password, domain, width, height, dpi } = req.body || {};
  // "Remember password": kept in the Mac's Keychain by the runner; only true/false cross here
  const useSaved = req.body?.useSaved === true, remember = !useSaved && req.body?.remember === true;
  const r = await runner('POST', `/api/vms/${vm.id}/rdp/ticket`, { username, password, domain, width, height, dpi, ...(useSaved ? { useSaved } : {}), ...(remember ? { remember } : {}) });
  audit(req, 'rdp-open', vm, { user: useSaved ? '(saved)' : typeof username === 'string' ? username.slice(0, 64) : '', ...(useSaved ? { saved: true } : {}), ...(remember ? { remembered: true } : {}) });
  res.json({ ticket: r.ticket });
}));
// the saved Remote Desktop sign-in: its user name only, never the password
guestRoutes.get('/api/vms/:id/rdp/saved', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  const r = await runner('GET', `/api/vms/${vm.id}/rdp/saved`);
  res.json({ available: !!r.available, username: typeof r.username === 'string' ? r.username : null });
}));
guestRoutes.delete('/api/vms/:id/rdp/saved', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (req.viaToken) throw bad('The saved Remote Desktop password is removed from a signed-in browser', 403);
  await runner('DELETE', `/api/vms/${vm.id}/rdp/saved`);
  audit(req, 'rdp-forget', vm, {});
  res.json({ ok: true });
}));
guestRoutes.post('/api/vms/:id/rdp/enable', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  const r = await runner('POST', `/api/vms/${vm.id}/rdp/enable`, {}, 90000);
  audit(req, 'rdp-enable', vm, { edition: r.edition });
  res.json(r);
}));
// "Allow Remote Desktop from my network": the VM's forward also listens on the Mac's LAN address,
// so RDP apps on other devices can connect. Off by default; Windows' password and NLA are then the
// only protection. Signed-in browser only, audited, and closed at once on a running VM.
guestRoutes.post('/api/vms/:id/rdp/lan', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows' || !vm.rdp?.enabled) throw bad('Turn on Remote Desktop for this VM first', 409);
  if (req.viaToken) throw bad('Remote Desktop from your network is changed from a signed-in browser', 403);
  if (typeof req.body?.on !== 'boolean') throw bad('on must be true or false');
  const on = req.body.on;
  const before = vm.rdp;
  vm.rdp = on ? { ...vm.rdp, lan: true } : { enabled: true, port: vm.rdp.port };
  saveDb();
  let r = { live: false, address: null };
  try {
    r = await runner('POST', `/api/vms/${vm.id}/rdp/lan`, { on });
  } catch (e) {
    audit(req, on ? 'rdp-lan-on' : 'rdp-lan-off', vm, { port: vm.rdp.port, error: e.message.slice(0, 200) });
    if (on && !before.lan) {
      // said to have failed, so the next start must not open it to the network after all
      vm.rdp = { ...vm.rdp };
      delete vm.rdp.lan;
      saveDb();
      await runner('POST', `/api/vms/${vm.id}/rdp/lan`, { on: false }).catch(() => {}); // no answer in time isn't a no
    }
    throw e;
  }
  audit(req, on ? 'rdp-lan-on' : 'rdp-lan-off', vm, { port: vm.rdp.port, address: r.address || null, live: !!r.live });
  res.json({ lan: on, port: vm.rdp.port, address: r.address || null, live: !!r.live });
}));
guestRoutes.get('/api/vms/:id/rdp/file', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (!vm.rdp?.enabled) throw bad('Turn on Remote Desktop for this VM first');
  const user = String(req.query.user || vm.localAccount?.name || '').replace(/[^\w.\-@\\ ]/g, '').slice(0, 64);
  const { file } = await runner('GET', `/api/rdp-file?port=${vm.rdp.port}&user=${encodeURIComponent(user)}`);
  res.setHeader('content-type', 'application/x-rdp');
  res.setHeader('content-disposition', `attachment; filename="${vm.name.replace(/[^\w.\-]+/g, '_')}.rdp"`);
  res.send(file);
}));
// USB passthrough
guestRoutes.get('/api/usb/devices', wrap(async (req, res) => res.json(await runner('GET', '/api/usb/devices', null, 15000))));
guestRoutes.get('/api/vms/:id/usb', wrap(async (req, res) => {
  const vm = qemuVm(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/usb`));
}));
guestRoutes.post('/api/vms/:id/usb/:action', actionOf('attach', 'detach'), wrap(async (req, res) => {
  const vm = qemuVm(req);
  const b = req.body || {};
  const body = req.params.action === 'attach'
    ? { vendorId: String(b.vendorId || '').toLowerCase(), productId: String(b.productId || '').toLowerCase(),
        bus: Number.isInteger(b.bus) ? b.bus : undefined, addr: Number.isInteger(b.addr) ? b.addr : undefined }
    : { id: String(b.id || '') };
  res.json(await runner('POST', `/api/vms/${vm.id}/usb/${req.params.action}`, body, 30000));
}));
guestRoutes.post('/api/shares/check', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/shares/check', { path: String(req.body?.path || '') }));
}));
