// Consoles: who sets the screen size, what a console may do, and the WebSockets between the browser
// and the runner.
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { RfbInputFilter } from './shares.js';
import { SizeOwners, CLIENT_RE } from './sizeowner.js';
import { RUNNER_URL, RUNNER_TOKEN, findVm, runner, canResize, vncPassword, mouseParam, sameOrigin, wrap, bad } from './core.js';
import { shareGuestRoutes, shares, shareSockets, shareFor, shareRoute, shareRdpAllowed } from './share-links.js';

export const consoleRoutes = express.Router();

// ---------- who sets the VM's screen size when several consoles are open ----------
const sizeOwners = new SizeOwners();
/** A short name for a console in the "size set by …" note: its device, from the browser. */
function consoleLabel(req) {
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
  const password = await vncPassword(vm);
  // an emulated VM (x86-64 on Apple Silicon) is slow to take typed keys: the console types slower
  const hostArch = vm.engine === 'qemu' ? (await runner('GET', '/api/info').catch(() => ({}))).hostArch : null;
  res.json({
    ready: !!st.consoleReady, password, name: vm.name, engine: vm.engine, os: vm.os, arch: vm.arch || null, winVersion: vm.winVersion,
    emulated: !!(hostArch && vm.arch && vm.arch !== hostArch),
    running: !!st.running,
    monitors: vm.engine === 'qemu' && (vm.display || (vm.os === 'windows' ? 'x' : 'virtio')) === 'virtio' ? vm.monitors || 1 : 1,
    audio: vm.engine === 'qemu' && (vm.audio || 'off') !== 'off',
    // no sound card: the console still shows the button, greyed, saying how to add one
    audioOff: vm.engine === 'qemu' && (vm.audio || 'off') === 'off',
    clipboard: vm.engine === 'qemu' && vm.clipboard !== false,
    files: vm.engine === 'qemu',
    usb: vm.engine === 'qemu' && !vm.isolated && !(vm.os === 'windows' && vm.winVersion === '9x'),
    resize: canResize(vm),
    textConsole: !!vm.cloudInit,
  });
}));

// ---------- WebSockets: browser <-> web app <-> runner <-> the VM ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 ** 2 });
const MAX_PENDING = 1024 ** 2;
// the runner token goes in a header, not the URL, so it can't end up in a log line
const RUNNER_WS = { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } };
const TICKET_RE = /^[\w-]{32}$/;
const queryOf = (req) => new URL(req.url, 'http://x').searchParams;

export function refuseUpgrade(socket, status) {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
}

function accept(req, socket, head, onClient) {
  wss.handleUpgrade(req, socket, head, (client) => {
    client.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the web app
    onClient(client);
  });
}

const open = new Map(); // VM id -> how many screens, sounds and Remote Desktops of it are open
export const consoleOpen = (id) => (open.get(id) || 0) > 0;

/**
 * Passes everything between the browser and one of the VM's streams on the runner. `text`: Remote
 * Desktop's frames are text. `fromBrowser`: what goes on to the VM of a message, as a list.
 */
function relay(client, vm, stream, { unavailable, text = false, fromBrowser = (d) => [d] }) {
  const upstream = new WebSocket(`${RUNNER_URL.replace(/^http/, 'ws')}/api/vms/${vm.id}/${stream}`, RUNNER_WS);
  const pending = []; // typed before the runner answered
  let waiting = 0; // bytes in it
  const send = (d) => upstream.send(text ? d.toString() : d);
  upstream.on('open', () => { pending.forEach(send); pending.length = 0; });
  upstream.on('message', (d, isBinary) => client.readyState === 1 && (text ? client.send(d.toString()) : client.send(d, { binary: isBinary })));
  upstream.on('close', () => client.close());
  upstream.on('error', () => client.close(1011, unavailable));
  client.on('message', (d) => {
    for (const m of fromBrowser(d)) {
      if (upstream.readyState === 1) send(m);
      else if ((waiting += m.length) > MAX_PENDING) return client.close(1009, 'too much at once');
      else pending.push(m);
    }
  });
  open.set(vm.id, (open.get(vm.id) || 0) + 1);
  client.on('close', () => { open.set(vm.id, open.get(vm.id) - 1); upstream.close(); });
}

const screenOf = (vm, kind, head) => `${kind}?engine=${vm.engine}&head=${head}${mouseParam(vm)}`;

/** The console joins "who sets the VM's size" with the id its page made up, if it sent one. */
function joinSizes(req, client, vm, who) {
  const id = queryOf(req).get('client') || '';
  if (!CLIENT_RE.test(id)) return null;
  sizeOwners.join(vm.id, id, who);
  client.on('close', () => sizeOwners.leave(vm.id, id));
  return id;
}

/** The owner's console: its picture ('console') or its sound ('audio'). */
export function consoleUpgrade(req, socket, head, vm, kind) {
  accept(req, socket, head, (client) => {
    const screen = Math.max(0, Math.min(3, parseInt(queryOf(req).get('head'), 10) || 0));
    // only the main screen's console can set the size
    if (kind === 'console' && screen === 0) joinSizes(req, client, vm, { kind: 'admin', label: consoleLabel(req) });
    relay(client, vm, screenOf(vm, kind === 'audio' ? 'audio' : 'vnc', screen), { unavailable: `${kind} unavailable` });
  });
}

/** A running file check's live screen (web/src/filechecks.js): its VM isn't in the VM list. */
export function checkUpgrade(req, socket, head, id) {
  accept(req, socket, head, (client) => relay(client, { id }, 'vnc?engine=qemu&head=0', { unavailable: 'console unavailable' }));
}

// Remote Desktop in the browser (the owner's; share links use shareRdpUpgrade): the runner's tunnel
// talks to guacd. The ticket was made by POST /api/vms/:id/rdp/ticket a moment before.
export function rdpUpgrade(req, socket, head, vm) {
  const ticket = queryOf(req).get('ticket') || '';
  if (!TICKET_RE.test(ticket)) return refuseUpgrade(socket, '403 Forbidden');
  accept(req, socket, head, (client) => relay(client, vm, `rdp?ticket=${ticket}`, { text: true, unavailable: 'Remote Desktop unavailable' }));
}

const refuseShare = (socket, r) => refuseUpgrade(socket, r.status === 429 ? '429 Too Many Requests' : '401 Unauthorized');

/** The link's sockets: they are closed when it ends or is turned off. */
function joinShare(share, client) {
  if (!shareSockets.has(share.id)) shareSockets.set(share.id, new Set());
  shareSockets.get(share.id).add(client);
  client.on('close', () => shareSockets.get(share.id)?.delete(client));
}
/** Has the link ended since the socket was opened? Then this ends the connection too. */
function shareEnded(share, client) {
  if (!shares.problem(share)) return false;
  client.close(4000, 'link ended');
  return true;
}

// A share guest's console: checked like every share request, and filtered (view-only drops input
// here, not just in the page).
export function shareUpgrade(req, socket, head, token, kind = 'vnc') {
  const r = shareFor(req, token);
  if (r.error || !sameOrigin(req)) return refuseShare(socket, r);
  const { share, vm } = r;
  accept(req, socket, head, (client) => {
    joinShare(share, client);
    client.vmmAudio = kind === 'audio';
    const sizeClient = kind === 'vnc' ? joinSizes(req, client, vm, { kind: 'share', shareId: share.id, label: share.label || 'Share link' }) : null;
    // a share console that doesn't own the size can't change it, whatever its page sends
    const filter = new RfbInputFilter({ viewOnly: share.perm === 'view', dropResize: () => !sizeClient || !sizeOwners.isOwner(vm.id, sizeClient) });
    relay(client, vm, screenOf(vm, kind, 0), {
      unavailable: 'console unavailable',
      fromBrowser: (d) => {
        if (shareEnded(share, client) || client.vmmAudio) return []; // sound only flows to the guest
        const out = filter.push(d);
        if (out.error) client.close(4001, 'unsupported console message');
        return out.pass;
      },
    });
  });
}

// A share guest's Remote Desktop: checked like every share request.
export function shareRdpUpgrade(req, socket, head, token) {
  const r = shareFor(req, token);
  const ticket = queryOf(req).get('ticket') || '';
  if (r.error || !sameOrigin(req) || !shareRdpAllowed(r.vm, r.share) || !TICKET_RE.test(ticket)) return refuseShare(socket, r);
  const { share, vm } = r;
  accept(req, socket, head, (client) => {
    joinShare(share, client);
    relay(client, vm, `rdp?ticket=${ticket}`, {
      text: true, unavailable: 'Remote Desktop unavailable', fromBrowser: (d) => (shareEnded(share, client) ? [] : [d]),
    });
  });
}
