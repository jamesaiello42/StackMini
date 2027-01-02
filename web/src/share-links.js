// Share links: a guest without a login gets one VM, until the link ends.
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ShareStore, RateLimiter } from './shares.js';
import { refuseIfProtected } from './protect.js';
import { startVm } from './vms.js';
import { guestInfo, listFiles, uploadPlace, uploadFile, downloadFile } from './guest.js';
import {
  DATA_DIR, saveDb, findVm, vmOf, runner, canResize, vncPassword, parseCookies, actionOf, wrap, bad, audit, clientIp,
  statusOf,
} from './core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** For guests: used before the sign-in check. */
export const shareGuestRoutes = express.Router();
/** For the owner: used after it. */
export const shareOwnerRoutes = express.Router();

// ---------- share links (guest side: no login, one VM, until the link ends) ----------
export const shares = new ShareStore(path.join(DATA_DIR, 'shares.json'));
const shareLimiter = new RateLimiter({ limit: 120, windowMs: 60_000 });
export const shareSockets = new Map(); // share id -> Set of console WebSockets
// Short codes can be guessed, so few can be tried: per address, and by everyone together.
const codeLimiter = new RateLimiter({ limit: 20, windowMs: 60_000 });
const allCodesLimiter = new RateLimiter({ limit: 100, windowMs: 60_000 });
const visitCookie = (s) => `vmm_share_${s.id}`;

/** The share a guest request belongs to, checked again on every call; or { status, error }. */
export function shareFor(req, token) {
  if (!shareLimiter.allow(clientIp(req))) return { status: 429, error: 'Too many requests. Wait a minute and try again.' };
  const { share, error } = shares.check(token);
  if (error) return { status: share ? 410 : 404, error };
  const visit = parseCookies(req.headers.cookie)[visitCookie(share)];
  if (!shares.hasVisit(share, visit)) return { status: 403, error: 'Open the link again to continue.' };
  const vm = findVm(share.vmId);
  if (!vm) return { status: 410, error: 'The machine behind this link no longer exists.' };
  return { share, vm };
}
export const shareRoute = (fn) => wrap(async (req, res) => {
  const r = shareFor(req, req.params.token);
  if (r.error) return res.status(r.status).json({ error: r.error });
  req.share = r.share;
  if (req.method !== 'GET' && req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  return fn(req, res, r.vm, r.share);
});
const sharePage = (status, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StackMini</title><link rel="stylesheet" href="/styles.css"><body class="share-msg"><main><h1>StackMini</h1><p>${String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p></main></body>`;

// the short address, to type in a browser: goes on to the link itself
shareGuestRoutes.get('/s/:code', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const page = (status, text) => res.status(status).type('html').send(sharePage(status, text));
  if (!codeLimiter.allow(clientIp(req)) || !allCodesLimiter.allow('all')) return page(429, 'Too many links tried. Wait a minute and try again.');
  const share = await shares.findCode(req.params.code);
  if (!share) return page(404, 'There is no link with this code. Check what you typed and try again.');
  const why = shares.problem(share);
  if (why) return page(410, why);
  const visited = shares.hasVisit(share, parseCookies(req.headers.cookie)[visitCookie(share)]);
  if (!visited && share.maxOpens != null && share.opens >= share.maxOpens) return page(410, 'This link has been used as many times as allowed.');
  res.redirect(302, `/share/${shares.addToken(share)}`);
}));

shareGuestRoutes.get('/share/:token', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!shareLimiter.allow(clientIp(req))) return res.status(429).type('html').send(sharePage(429, 'Too many requests. Wait a minute and try again.'));
  const known = shares.check(req.params.token);
  if (known.error) return res.status(known.share ? 410 : 404).type('html').send(sharePage(410, known.error));
  // a page reload with a live visit doesn't use up another open
  const old = parseCookies(req.headers.cookie)[visitCookie(known.share)];
  if (!shares.hasVisit(known.share, old)) {
    const { share, error } = shares.check(req.params.token, { open: true });
    if (error) return res.status(410).type('html').send(sharePage(410, error));
    const visit = crypto.randomBytes(16).toString('base64url');
    shares.addVisit(share, visit);
    res.cookie(visitCookie(share), visit, { httpOnly: true, sameSite: 'lax', path: '/', expires: new Date(share.expiresAt),
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https' });
    req.share = share;
    audit(req, 'share-open', findVm(share.vmId), { shareId: share.id, opens: share.opens, maxOpens: share.maxOpens });
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'console.html'));
});

shareGuestRoutes.get('/api/share/:token', shareRoute(async (req, res, vm, share) => {
  let st = {};
  try { st = await statusOf(vm); } catch (e) { st = { error: e.message }; }
  // Tart's VNC server only listens on the Mac itself; without an answer there is no console yet
  const password = st.running ? await vncPassword(vm).catch(() => null) : null;
  const qemu = vm.engine === 'qemu';
  const input = share.perm !== 'view';
  res.json({
    name: vm.name, os: vm.os, winVersion: vm.winVersion, engine: vm.engine, perm: share.perm, label: share.label, expiresAt: share.expiresAt, now: new Date().toISOString(),
    running: !!st.running, ready: !!st.consoleReady, locked: !!st.encryption?.locked, password,
    unavailable: st.error ? 'The Mac running this machine is not answering.' : null,
    // console tools: the same as the owner's console, limited by what the link allows
    monitors: 1, usb: false, resize: input && canResize(vm), textConsole: !!vm.cloudInit,
    audio: qemu && (vm.audio || 'off') !== 'off',
    clipboard: input && qemu && vm.clipboard !== false,
    files: input && qemu && !!share.files,
    // Remote Desktop: the guest signs in to Windows themselves; the owner's password is never used
    rdp: shareRdpAllowed(vm, share),
  });
}));

// Remote Desktop through a share link: console and full-use links, Windows VMs with it on
export const shareRdpAllowed = (vm, share) => share.perm !== 'view' && vm.engine === 'qemu' && vm.os === 'windows' && !!vm.rdp?.enabled;
shareGuestRoutes.post('/api/share/:token/rdp/ticket', shareRoute(async (req, res, vm, share) => {
  if (!shareRdpAllowed(vm, share)) return res.status(403).json({ error: share.perm === 'view' ? 'This link is view only.' : 'Remote Desktop is off for this machine.' });
  // only these fields go on: never useSaved or remember, so a share link can't use or change the owner's saved password
  const { username, password, domain, width, height, dpi } = req.body || {};
  const r = await runner('POST', `/api/vms/${vm.id}/rdp/ticket`, { username, password, domain, width, height, dpi });
  audit(req, 'share-rdp-open', vm, { shareId: share.id, user: typeof username === 'string' ? username.slice(0, 64) : '' });
  res.json({ ticket: r.ticket });
}));

// file copy into and out of the VM, only for links made with "Allow file transfer"
const shareFiles = (fn) => shareRoute(async (req, res, vm, share) => {
  if (share.perm === 'view' || !share.files) return res.status(403).json({ error: 'This link can\'t copy files.' });
  if (vm.engine !== 'qemu') return res.status(409).json({ error: 'File copy works with QEMU machines only.' });
  return fn(req, res, vm, share);
});
shareGuestRoutes.get('/api/share/:token/guest', shareFiles(async (req, res, vm) => {
  res.json(await guestInfo(vm));
}));
shareGuestRoutes.get('/api/share/:token/files', shareFiles(async (req, res, vm) => {
  res.json(await listFiles(vm, req));
}));
shareGuestRoutes.put('/api/share/:token/files', shareFiles(async (req, res, vm, share) => {
  audit(req, 'share-upload', vm, { shareId: share.id, ...uploadPlace(req) });
  await uploadFile(vm, req, res);
}));
shareGuestRoutes.get('/api/share/:token/files/download', shareFiles(async (req, res, vm, share) => {
  audit(req, 'share-download', vm, { shareId: share.id, path: String(req.query.path || '') });
  await downloadFile(vm, req, res);
}));

shareGuestRoutes.post('/api/share/:token/:action', actionOf('start', 'stop', 'reset'), shareRoute(async (req, res, vm, share) => {
  if (share.perm !== 'power') return res.status(403).json({ error: 'This link can\'t start or stop the machine.' });
  const a = req.params.action;
  if (vm.pending || vm.template) throw bad('This machine can\'t be started or stopped right now.', 409);
  const st = await statusOf(vm);
  if (a === 'start') {
    if (st.encryption?.locked) throw bad('This machine is locked. Ask its owner to unlock it.', 423);
    if (!st.running) { await startVm(vm); saveDb(); }
  } else if (a === 'stop') {
    if (st.running) await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: false });
    vm.lastAction = { action: 'stop', at: new Date().toISOString() };
    saveDb();
  } else {
    if (!st.running) throw bad('The machine is not running.', 409);
    refuseIfProtected(vm, 'reset');
    await runner('POST', `/api/vms/${vm.id}/reset?engine=${vm.engine}`, {});
  }
  audit(req, `share-${a}`, vm, { shareId: share.id });
  res.json({ ok: true });
}));

function closeShareSockets(id, reason) {
  for (const ws of shareSockets.get(id) || []) ws.close(4000, reason);
  shareSockets.delete(id);
}
// links end on time even while someone is connected
/** What comes by itself: a full drive that keeps the links from being saved must not end the web app. */
const every = (ms, fn) => setInterval(() => { try { fn(); } catch (e) { console.error(`share links: ${e.message}`); } }, ms).unref();
every(5000, () => {
  for (const s of shares.newlyExpired()) {
    closeShareSockets(s.id, 'link expired');
    audit(null, 'share-expire', findVm(s.vmId), { shareId: s.id, label: s.label });
  }
  for (const id of shareSockets.keys()) {
    const s = shares.list.find((x) => x.id === id);
    const why = shares.problem(s);
    if (why) closeShareSockets(id, why);
  }
});
every(3600_000, () => shares.prune());

// ---------- share links (owner side) ----------
shareOwnerRoutes.get('/api/shares', (req, res) => {
  const vmId = req.query.vm ? String(req.query.vm) : null;
  res.json(shares.active(vmId).map((s) => ({ ...s, vmName: findVm(s.vmId)?.name ?? null, live: [...(shareSockets.get(s.id) || [])].filter((ws) => !ws.vmmAudio).length })));
});
shareOwnerRoutes.post('/api/vms/:id/shares', wrap(async (req, res) => {
  const vm = vmOf(req);
  if (vm.template) throw bad('Templates can\'t be shared. Deploy a VM from it first.', 409);
  let made;
  try { made = shares.create(vm.id, req.body || {}); } catch (e) { throw bad(e.message); }
  audit(req, 'share-create', vm, { shareId: made.share.id, perm: made.share.perm, label: made.share.label, expiresAt: made.share.expiresAt, maxOpens: made.share.maxOpens });
  res.json({ ...made.share, path: `/share/${made.token}`, shortPath: `/s/${made.code}` });
}));
shareOwnerRoutes.delete('/api/shares/:sid', wrap(async (req, res) => {
  const s = shares.revoke(req.params.sid);
  if (!s) throw bad('No such active link', 404);
  closeShareSockets(s.id, 'link turned off');
  audit(req, 'share-revoke', findVm(s.vmId), { shareId: s.id, label: s.label });
  res.json({ ok: true });
}));
shareOwnerRoutes.post('/api/shares/revoke-all', wrap(async (req, res) => {
  const vmId = req.body?.vmId ? String(req.body.vmId) : null;
  const ids = shares.active(vmId).map((s) => s.id);
  for (const id of ids) {
    const s = shares.revoke(id);
    closeShareSockets(id, 'link turned off');
    audit(req, 'share-revoke', findVm(s.vmId), { shareId: id, label: s.label });
  }
  res.json({ ok: true, revoked: ids.length });
}));
