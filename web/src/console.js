// Consoles: who sets the screen size, what a console may do, and the WebSockets between the browser
// and the runner.
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { RfbInputFilter } from './shares.js';
import { SizeOwners, CLIENT_RE } from './sizeowner.js';
import { RUNNER_URL, RUNNER_TOKEN, findVm, runner, canResize, mouseParam, sameOrigin, wrap, bad } from './core.js';
import { shareGuestRoutes, shares, shareSockets, shareFor, shareRoute, shareRdpAllowed } from './share-links.js';

export const consoleRoutes = express.Router();

// ---------- who sets the VM's screen size when several consoles are open ----------
export const sizeOwners = new SizeOwners();
/** A short name for a console in the "size set by …" note: its device, from the browser. */
export function consoleLabel(req) {
  const ua = String(req.headers['user-agent'] || '');
  return /iPhone/.test(ua) ? 'an iPhone' : /iPad/.test(ua) ? 'an iPad' : /Android/.test(ua) ? 'an Android device' : /Macintosh/.test(ua) ? 'a Mac' : /Windows/.test(ua) ? 'a Windows PC' : 'another device';
}
consoleRoutes.get('/api/vms/:id/console-size', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('VM not found', 404);
  res.json(sizeOwners.state(vm.id, String(req.query.client || '')));
}));
consoleRoutes.post('/api/vms/:id/console-size', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('VM not found', 404);
  const client = String(req.body?.client || '');
  if (!sizeOwners.adminClient(vm.id, client)) throw bad('This console isn\'t connected', 409);
  sizeOwners.take(vm.id, client);
  res.json(sizeOwners.state(vm.id, client));
}));
// on the guest routes: a guest has no session, so these must come before the sign-in check
shareGuestRoutes.get('/api/share/:token/console-size', shareRoute(async (req, res, vm) => {
  res.json(sizeOwners.state(vm.id, String(req.query.client || '')));
}));
shareGuestRoutes.post('/api/share/:token/console-size', shareRoute(async (req, res, vm, share) => {
  const client = String(req.body?.client || '');
  if (share.perm === 'view') return res.status(403).json({ error: 'A view-only link can\'t change the screen size.' });
  if (!sizeOwners.shareClient(vm.id, client, share.id)) throw bad('This console isn\'t connected', 409);
  if (!sizeOwners.take(vm.id, client)) return res.status(409).json({ error: 'The machine\'s owner is setting the screen size.', ...sizeOwners.state(vm.id, client) });
  res.json(sizeOwners.state(vm.id, client));
}));

// console credentials (Tart's VNC server is password-protected)
consoleRoutes.get('/api/vms/:id/console', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  let password = null;
  if (vm.engine === 'tart') {
    const log = await runner('GET', `/api/vms/${vm.id}/log?engine=tart`);
    const m = (log.run || '').match(/vnc:\/\/([^@\s]*)@/);
    if (m) {
      const c = decodeURIComponent(m[1]);
      password = c.includes(':') ? c.slice(c.indexOf(':') + 1) : c;
    }
  }
  const inWindow = vm.engine === 'qemu' && (vm.gpu3d || 'off') !== 'off' && vm.gpu3dDisplay === 'window';
  // an emulated VM (x86-64 on Apple Silicon) is slow to take typed keys: the console types slower
  const hostArch = vm.engine === 'qemu' ? (await runner('GET', '/api/info').catch(() => ({}))).hostArch : null;
  res.json({
    ready: !!st.consoleReady, password, name: vm.name, engine: vm.engine, os: vm.os, arch: vm.arch || null, winVersion: vm.winVersion,
    emulated: !!(hostArch && vm.arch && vm.arch !== hostArch),
    window: inWindow, running: !!st.running,
    monitors: vm.engine === 'qemu' && (vm.display || (vm.os === 'windows' ? 'x' : 'virtio')) === 'virtio' && (vm.gpu3d || 'off') === 'off' ? vm.monitors || 1 : 1,
    audio: vm.engine === 'qemu' && (vm.audio || 'off') !== 'off' && !inWindow,
    // no sound card: the console still shows the button, greyed, saying how to add one
    audioOff: vm.engine === 'qemu' && (vm.audio || 'off') === 'off' && !inWindow,
    clipboard: vm.engine === 'qemu' && vm.clipboard !== false,
    files: vm.engine === 'qemu',
    usb: vm.engine === 'qemu' && !vm.isolated,
    resize: canResize(vm),
    textConsole: !!vm.cloudInit,
  });
}));
export const wss = new WebSocketServer({ noServer: true });
// the runner token goes in a header, not the URL, so it can't end up in a log line
export const RUNNER_WS = { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } };

// Remote Desktop in the browser (the owner's; share links use shareRdpUpgrade): text frames relayed to the runner's tunnel,
// which talks to guacd. The ticket was made by POST /api/vms/:id/rdp/ticket a moment before.
export function rdpUpgrade(req, socket, head, vm) {
  const ticket = new URL(req.url, 'http://x').searchParams.get('ticket') || '';
  if (!/^[\w-]{32}$/.test(ticket)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    client.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the web app
    const upstream = new WebSocket(RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/rdp?ticket=${ticket}`, RUNNER_WS);
    const pending = [];
    upstream.on('open', () => { pending.forEach((d) => upstream.send(d)); pending.length = 0; });
    upstream.on('message', (d) => client.readyState === 1 && client.send(d.toString()));
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.close(1011, 'Remote Desktop unavailable'));
    client.on('message', (d) => (upstream.readyState === 1 ? upstream.send(d.toString()) : pending.push(d.toString())));
    client.on('close', () => upstream.close());
  });
}

// A share guest's console: checked like every share request, filtered (view-only drops input
// here, not just in the page), and closed when the link ends or is turned off.
export function shareUpgrade(req, socket, head, token, kind = 'vnc') {
  const r = shareFor(req, token);
  if (r.error || !sameOrigin(req)) {
    socket.write(`HTTP/1.1 ${r.status === 429 ? '429 Too Many Requests' : '401 Unauthorized'}\r\n\r\n`);
    return socket.destroy();
  }
  const { share, vm } = r;
  wss.handleUpgrade(req, socket, head, (client) => {
    client.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the web app
    if (!shareSockets.has(share.id)) shareSockets.set(share.id, new Set());
    shareSockets.get(share.id).add(client);
    client.vmmAudio = kind === 'audio';
    const sizeClient = kind === 'vnc' && CLIENT_RE.test(new URL(req.url, 'http://x').searchParams.get('client') || '') ? new URL(req.url, 'http://x').searchParams.get('client') : null;
    if (sizeClient) {
      sizeOwners.join(vm.id, sizeClient, { kind: 'share', shareId: share.id, label: share.label || 'Share link' });
      client.on('close', () => sizeOwners.leave(vm.id, sizeClient));
    }
    // a share console that doesn't own the size can't change it, whatever its page sends
    const filter = new RfbInputFilter({ viewOnly: share.perm === 'view', dropResize: () => !sizeClient || !sizeOwners.isOwner(vm.id, sizeClient) });
    const upstream = new WebSocket(RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/${kind}?engine=${vm.engine}&head=0${mouseParam(vm)}`, RUNNER_WS);
    const pending = [];
    upstream.on('open', () => { pending.forEach((d) => upstream.send(d)); pending.length = 0; });
    upstream.on('message', (d, isBinary) => client.readyState === 1 && client.send(d, { binary: isBinary }));
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.close(1011, 'console unavailable'));
    client.on('message', (d) => {
      if (shares.problem(share)) return client.close(4000, 'link ended');
      if (client.vmmAudio) return; // sound only flows to the guest
      const out = filter.push(d);
      for (const b of out.pass) (upstream.readyState === 1 ? upstream.send(b) : pending.push(b));
      if (out.error) client.close(4001, 'unsupported console message');
    });
    client.on('close', () => { upstream.close(); shareSockets.get(share.id)?.delete(client); });
  });
}

// A share guest's Remote Desktop: checked like every share request, and closed when the link ends
// or is turned off (it joins the link's sockets, which revoking closes).
export function shareRdpUpgrade(req, socket, head, token) {
  const r = shareFor(req, token);
  const ticket = new URL(req.url, 'http://x').searchParams.get('ticket') || '';
  if (r.error || !sameOrigin(req) || !shareRdpAllowed(r.vm, r.share) || !/^[\w-]{32}$/.test(ticket)) {
    socket.write(`HTTP/1.1 ${r.status === 429 ? '429 Too Many Requests' : '401 Unauthorized'}\r\n\r\n`);
    return socket.destroy();
  }
  const { share, vm } = r;
  wss.handleUpgrade(req, socket, head, (client) => {
    client.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the web app
    if (!shareSockets.has(share.id)) shareSockets.set(share.id, new Set());
    shareSockets.get(share.id).add(client);
    const upstream = new WebSocket(RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/rdp?ticket=${ticket}`, RUNNER_WS);
    const pending = [];
    upstream.on('open', () => { pending.forEach((d) => upstream.send(d)); pending.length = 0; });
    upstream.on('message', (d) => client.readyState === 1 && client.send(d.toString()));
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.close(1011, 'Remote Desktop unavailable'));
    client.on('message', (d) => {
      if (shares.problem(share)) return client.close(4000, 'link ended');
      upstream.readyState === 1 ? upstream.send(d.toString()) : pending.push(d.toString());
    });
    client.on('close', () => { upstream.close(); shareSockets.get(share.id)?.delete(client); });
  });
}
