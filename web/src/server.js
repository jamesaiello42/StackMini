import express from 'express';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { CATALOG, PROFILES, CLOUD_IMAGES, resolveEntry, resolveCloudImage } from './catalog.js';
import { FAKENET, fakenetUserData } from './fakenet.js';
import { backupDue } from './schedule.js';
import { LoginLimiter, minutesText, tlsOptions } from './security.js';
import { ShareStore, RfbInputFilter, RateLimiter } from './shares.js';
import { DeviceCodes } from './devicelogin.js';
import { contentSecurityPolicy } from './csp.js';
import { sha512crypt, isSha512Crypt } from './sha512crypt.js';
import { SizeOwners, CLIENT_RE } from './sizeowner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '8080', 10);
// Address to listen on. In Docker leave it at 0.0.0.0 and use WEB_BIND in .env instead.
const LISTEN_HOST = process.env.LISTEN_HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const RUNNER_URL = (process.env.RUNNER_URL || 'http://host.docker.internal:7070').replace(/\/$/, '');
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || '';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const DB_FILE = path.join(DATA_DIR, 'vms.json');
const TOKENS_FILE = path.join(DATA_DIR, 'api-tokens.json');
const LONG = 12 * 3600 * 1000; // disk conversions can take a while
const OLD_WINDOWS = ['7', 'xp', '9x']; // x86 only, on an older emulated PC; 9x = 95, 98 and Me

fs.mkdirSync(path.join(DATA_DIR, 'vms'), { recursive: true });

function persistentSecret(file, gen) {
  const p = path.join(DATA_DIR, file);
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch {
    const v = gen();
    fs.writeFileSync(p, v, { mode: 0o600 });
    return v;
  }
}
const SESSION_SECRET = persistentSecret('.session-secret', () => crypto.randomBytes(32).toString('hex'));
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = persistentSecret('.admin-password', () => crypto.randomBytes(9).toString('base64url'));
  // never print the password itself: container logs are kept and can be read by anyone with Docker access
  console.log(`No ADMIN_PASSWORD set. Log in as "${ADMIN_USER}" with the password in .admin-password in your StackMini data folder (on the Mac: cat "$VMM_DATA_DIR/.admin-password").`);
}

// ---------- tiny JSON "database" ----------
function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return { vms: [] };
  }
}
let db = loadDb();
db.settings ||= {};
/** Older versions kept the guest password in plain text: keep only its hash. */
function hashStoredPassword(ci) {
  if (!ci || typeof ci !== 'object' || !ci.password) return false;
  ci.passwordHash = sha512crypt(String(ci.password));
  delete ci.password;
  return true;
}
function saveDb() {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
const findVm = (id) => db.vms.find((v) => v.id === id);
if (db.vms.map((v) => hashStoredPassword(v.cloudInit)).some(Boolean)) saveDb();

// ---------- runner client ----------
async function runner(method, p, body, timeoutMs) {
  let res;
  try {
    res = await fetch(RUNNER_URL + p, {
      method,
      headers: { authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs || (method === 'GET' ? 8000 : 120000)),
    });
  } catch (e) {
    const err = new Error(`Cannot reach the VM runner at ${RUNNER_URL}. Is it running on the host?`);
    err.status = 502;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `runner error ${res.status}`);
    err.status = res.status === 401 ? 502 : res.status;
    if (res.status === 401) err.message = 'Runner rejected our token: RUNNER_TOKEN must match on both sides';
    throw err;
  }
  return data;
}

/** Can the console change this VM's screen size? Only the VirtIO GPU follows VNC SetDesktopSize
 * (QEMU's VNC server offers it for every display, but ramfb and VGA ignore it). */
function canResize(vm) {
  if (vm.engine !== 'qemu' || (vm.gpu3d || 'off') !== 'off') return false;
  return (vm.display || (vm.os === 'windows' ? 'ramfb' : 'virtio')) === 'virtio';
}

function specFor(vm) {
  const { id, name, engine, os, arch, cpus, memoryMB, diskGB, iso, extraIso, firmware, tpm, secureBoot, nic, display,
    diskBus, cdBus, portForwards, bootFromCd, tart, cloudInit, sourceImage, network, audio, shares, clipboard, usb, gpu3d, gpu3dDisplay, gpu3dHostmemMB, disks, bootMenu, nics, monitors, cpuCap, cpuPriority, localAccount, screen, rosetta, rdp, winVersion } = vm;
  return { id, name, engine, os, arch, ...(vm.isolated ? { isolated: true } : {}), ...(winVersion ? { winVersion } : {}), cpus, memoryMB, diskGB, firmware, tpm, rosetta: !!rosetta, ...(typeof secureBoot === 'boolean' ? { secureBoot } : {}), nic, display, diskBus, cdBus, bootMenu: !!bootMenu, nics: nics || [], monitors: monitors || 1, cpuCap: cpuCap || 100, cpuPriority: cpuPriority || 'normal',
    screen: screen || null,
    rdp: rdp?.enabled ? { enabled: true, port: rdp.port, ...(rdp.lan ? { lan: true } : {}) } : { enabled: false },
    portForwards, bootFromCd, tart, cloudInit, network: network || { mode: 'nat' }, audio: audio || 'off', shares: shares || [], clipboard: clipboard !== false, usb: usb || [],
    gpu3d: gpu3d || 'off', gpu3dDisplay: gpu3dDisplay || 'browser', gpu3dHostmemMB: gpu3dHostmemMB || 1024,
    disks: (disks || []).map((d) => ({ id: d.id, sizeGB: d.sizeGB })),
    ...(localAccount?.name ? { localAccount: { name: localAccount.name } } : {}),
    sourceImage: sourceImage ? `isos/${sourceImage}` : null,
    iso: iso ? `isos/${iso}` : null, extraIso: extraIso ? `isos/${extraIso}` : null };
}

// ---------- auth ----------
// The key includes the password, so changing ADMIN_PASSWORD signs out every existing session.
const SESSION_KEY = crypto.createHmac('sha256', SESSION_SECRET).update(`password:${ADMIN_PASSWORD}`).digest();
function sign(value) {
  return crypto.createHmac('sha256', SESSION_KEY).update(value).digest('base64url');
}
function makeSession() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const v = `${ADMIN_USER}.${exp}`;
  return `${v}.${sign(v)}`;
}
// A malformed value (a stray "%") must not throw: in the WebSocket upgrade handler that would
// stop the whole server.
const decodeCookie = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
function parseCookies(header = '') {
  return Object.fromEntries(String(header).split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeCookie(v.join('='))]));
}
/** A browser's WebSocket must come from this site; a missing Origin (scripts) is fine, junk is not. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function validSession(req) {
  const c = parseCookies(req.headers.cookie).vmm_session;
  if (!c) return false;
  const i = c.lastIndexOf('.');
  const v = c.slice(0, i), sig = c.slice(i + 1);
  const expected = sign(v);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(v.split('.').pop()) > Date.now();
}
// ---------- API tokens (for scripts, CI, Home Assistant, …) ----------
let tokens = (() => { try { return JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch { return []; } })();
const saveTokens = () => fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
function tokenAuth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(vmm_[\w-]+)$/);
  if (!m) return null;
  const h = hashToken(m[1]);
  const t = tokens.find((x) => x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
  if (t) {
    t.lastUsedAt = new Date().toISOString();
    clearTimeout(tokenAuth.saveTimer);
    tokenAuth.saveTimer = setTimeout(saveTokens, 5000);
  }
  return t || null;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const app = express();
app.disable('x-powered-by');
const CSP = contentSecurityPolicy([path.join(__dirname, '..', 'public', 'console.html'), path.join(__dirname, '..', 'public', 'index.html')]);
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', CSP);
  next();
});
app.use('/api', express.json({ limit: '1mb' }));
// Express 5 leaves req.body undefined when a request has no JSON body; handlers expect an object.
app.use('/api', (req, _res, next) => { if (req.body === undefined) req.body = {}; next(); });
// Express 5 routes can't list allowed values in the path (":action(a|b)"); check them here instead.
const actionOf = (...names) => (req, _res, next) => (names.includes(req.params.action) ? next() : next('route'));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(req.method, req.path.replace(/\/share\/[\w-]+/, '/share/…'), e.message); // never log a share token
  res.status(e.status || 500).json({ error: e.message });
});
function bad(msg, status = 400) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

// ---------- audit log ----------
// Every destructive action goes to the web log and to <data>/audit.log (append-only, one JSON
// object per line): when, what, which VM, and who (the signed-in user or an API token) from where.
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
function audit(req, action, vm, extra = {}) {
  const who = req?.share ? `share link${req.share.label ? ` "${req.share.label}"` : ''}` : req?.viaToken ? `API token "${req.tokenName}"` : req ? `web session (${ADMIN_USER})` : 'web app';
  const entry = { at: new Date().toISOString(), action, vmId: vm?.id ?? null, vmName: vm?.name ?? null, ...extra, source: who, ip: req ? (req.ip || req.socket?.remoteAddress || null) : null };
  const line = JSON.stringify(entry);
  console.log(`audit: ${line}`);
  try { fs.appendFileSync(AUDIT_FILE, line + '\n', { mode: 0o600 }); } catch (e) { console.error('audit log:', e.message); }
}

// Behind a reverse proxy, set TRUST_PROXY (e.g. "loopback" or a hop count) so client
// addresses come from X-Forwarded-For.
if (process.env.TRUST_PROXY) {
  app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
}
const loginLimiter = new LoginLimiter();
app.post('/api/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  const ip = req.ip || req.socket.remoteAddress || '?';
  // checked before the password, so a locked-out guesser learns nothing
  const wait = loginLimiter.retryAfter(ip);
  if (wait) {
    res.set('Retry-After', String(Math.ceil(wait / 1000)));
    throw bad(`Too many wrong passwords. Try again in ${minutesText(wait)}.`, 429);
  }
  if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASSWORD)) {
    const lock = loginLimiter.fail(ip);
    console.warn(`login: wrong username or password from ${ip}${lock ? `; new logins refused for ${minutesText(lock)}` : ''}`);
    await new Promise((r) => setTimeout(r, 800));
    throw bad('Wrong username or password', 401);
  }
  loginLimiter.succeed(ip);
  res.cookie('vmm_session', makeSession(), sessionCookie(req));
  res.json({ ok: true, user: ADMIN_USER });
}));
app.post('/api/logout', (req, res) => {
  res.clearCookie('vmm_session');
  res.json({ ok: true });
});

// ---------- sign in with a code (new device side: no session yet) ----------
// Off unless turned on in Settings; while off, every endpoint answers 404.
const deviceLoginOn = () => db.settings.deviceLogin === true;
const deviceCodes = new DeviceCodes({ onExpire: (e) => audit(null, 'device-code-expire', null, { device: e.device, requestIp: e.ip }) });
setInterval(() => deviceCodes.sweep(), 30_000).unref();
const codeCreateLimiter = new RateLimiter({ limit: 10, windowMs: 10 * 60_000 });
const codeEntryLimiter = new RateLimiter({ limit: 10, windowMs: 60_000 });
const sessionCookie = (req) => ({ httpOnly: true, sameSite: 'strict', maxAge: 7 * 24 * 3600 * 1000, secure: req.secure || req.headers['x-forwarded-proto'] === 'https' });
const deviceRoute = (fn) => wrap(async (req, res) => {
  if (!deviceLoginOn()) return res.status(404).json({ error: 'not found' });
  if (req.method !== 'GET' && req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  return fn(req, res);
});
app.get('/api/device-login', deviceRoute(async (req, res) => res.json({ enabled: true })));
app.post('/api/device-login/start', deviceRoute(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || '?';
  if (!codeCreateLimiter.allow(ip)) throw bad('Too many sign-in codes from this device. Try again in a few minutes.', 429);
  const r = deviceCodes.create({ ip, ua: req.headers['user-agent'] });
  audit(req, 'device-code-create', null, { device: deviceCodes.find(r.code).device });
  res.json({ code: r.code, poll: r.poll, expiresIn: Math.round((r.expiresAt - Date.now()) / 1000) });
}));
// long poll: answers as soon as the code is approved or denied, or after 25 s
app.post('/api/device-login/poll', deviceRoute(async (req, res) => {
  const poll = String(req.body?.poll || '');
  let gone = false;
  req.on('close', () => { gone = true; });
  for (let i = 0; i < 25 && !gone; i++) {
    const st = deviceCodes.status(poll);
    if (st === 'approved') {
      res.cookie('vmm_session', makeSession(), sessionCookie(req));
      return res.json({ state: 'approved', user: ADMIN_USER });
    }
    if (st !== 'waiting') return res.json({ state: st });
    await new Promise((r) => setTimeout(r, 1000));
  }
  res.json({ state: 'waiting' });
}));

// ---------- share links (guest side: no login, one VM, until the link ends) ----------
const shares = new ShareStore(path.join(DATA_DIR, 'shares.json'));
const shareLimiter = new RateLimiter({ limit: 120, windowMs: 60_000 });
const shareVisits = new Map(); // share id -> Set of visit ids (one per counted open)
const shareSockets = new Map(); // share id -> Set of console WebSockets
const visitCookie = (s) => `vmm_share_${s.id}`;
const clientIp = (req) => req.ip || req.socket?.remoteAddress || '?';

/** The share a guest request belongs to, checked again on every call; or { status, error }. */
function shareFor(req, token) {
  if (!shareLimiter.allow(clientIp(req))) return { status: 429, error: 'Too many requests. Wait a minute and try again.' };
  const { share, error } = shares.check(token);
  if (error) return { status: share ? 410 : 404, error };
  const visit = parseCookies(req.headers.cookie)[visitCookie(share)];
  if (!visit || !shareVisits.get(share.id)?.has(visit)) return { status: 403, error: 'Open the link again to continue.' };
  const vm = findVm(share.vmId);
  if (!vm) return { status: 410, error: 'The machine behind this link no longer exists.' };
  return { share, vm };
}
const shareRoute = (fn) => wrap(async (req, res) => {
  const r = shareFor(req, req.params.token);
  if (r.error) return res.status(r.status).json({ error: r.error });
  req.share = r.share;
  if (req.method !== 'GET' && req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  return fn(req, res, r.vm, r.share);
});
const sharePage = (status, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StackMini</title><link rel="stylesheet" href="/styles.css"><body class="share-msg"><main><h1>StackMini</h1><p>${String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p></main></body>`;

app.get('/share/:token', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!shareLimiter.allow(clientIp(req))) return res.status(429).type('html').send(sharePage(429, 'Too many requests. Wait a minute and try again.'));
  const known = shares.check(req.params.token);
  if (known.error) return res.status(known.share ? 410 : 404).type('html').send(sharePage(410, known.error));
  // a page reload with a live visit doesn't use up another open
  const old = parseCookies(req.headers.cookie)[visitCookie(known.share)];
  if (!(old && shareVisits.get(known.share.id)?.has(old))) {
    const { share, error } = shares.check(req.params.token, { open: true });
    if (error) return res.status(410).type('html').send(sharePage(410, error));
    const visit = crypto.randomBytes(16).toString('base64url');
    if (!shareVisits.has(share.id)) shareVisits.set(share.id, new Set());
    shareVisits.get(share.id).add(visit);
    res.cookie(visitCookie(share), visit, { httpOnly: true, sameSite: 'lax', path: '/', expires: new Date(share.expiresAt),
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https' });
    req.share = share;
    audit(req, 'share-open', findVm(share.vmId), { shareId: share.id, opens: share.opens, maxOpens: share.maxOpens });
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'console.html'));
});

app.get('/api/share/:token', shareRoute(async (req, res, vm, share) => {
  let st = {};
  try { st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`); } catch (e) { st = { error: e.message }; }
  let password = null; // Tart's VNC password; its VNC server only listens on the Mac itself
  if (vm.engine === 'tart' && st.running) {
    try {
      const m = ((await runner('GET', `/api/vms/${vm.id}/log?engine=tart`)).run || '').match(/vnc:\/\/([^@\s]*)@/);
      if (m) { const c = decodeURIComponent(m[1]); password = c.includes(':') ? c.slice(c.indexOf(':') + 1) : c; }
    } catch { /* no console yet */ }
  }
  const qemu = vm.engine === 'qemu';
  const inWindow = qemu && (vm.gpu3d || 'off') !== 'off' && vm.gpu3dDisplay === 'window';
  const input = share.perm !== 'view';
  res.json({
    name: vm.name, os: vm.os, engine: vm.engine, perm: share.perm, label: share.label, expiresAt: share.expiresAt, now: new Date().toISOString(),
    running: !!st.running, ready: !!st.consoleReady, locked: !!st.encryption?.locked, password,
    unavailable: st.error ? 'The Mac running this machine is not answering.' : null,
    // console tools: the same as the owner's console, limited by what the link allows
    window: inWindow, monitors: 1, usb: false, resize: input && canResize(vm), textConsole: !!vm.cloudInit,
    audio: qemu && (vm.audio || 'off') !== 'off' && !inWindow,
    clipboard: input && qemu && vm.clipboard !== false,
    files: input && qemu && !!share.files,
    // Remote Desktop: the guest signs in to Windows themselves; the owner's password is never used
    rdp: shareRdpAllowed(vm, share),
  });
}));

// Remote Desktop through a share link: console and full-use links, Windows VMs with it on
const shareRdpAllowed = (vm, share) => share.perm !== 'view' && vm.engine === 'qemu' && vm.os === 'windows' && !!vm.rdp?.enabled;
app.post('/api/share/:token/rdp/ticket', shareRoute(async (req, res, vm, share) => {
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
app.get('/api/share/:token/guest', shareFiles(async (req, res, vm) => {
  res.json(await runner('GET', `/api/vms/${vm.id}/guest`, null, 30000));
}));
app.get('/api/share/:token/files', shareFiles(async (req, res, vm) => {
  res.json(await runner('GET', `/api/vms/${vm.id}/files?path=${encodeURIComponent(req.query.path || '')}`, null, 60000));
}));
app.put('/api/share/:token/files', shareFiles(async (req, res, vm, share) => {
  const q = new URLSearchParams({ dir: String(req.query.dir || ''), name: String(req.query.name || 'file') });
  audit(req, 'share-upload', vm, { shareId: share.id, dir: q.get('dir'), name: q.get('name') });
  await runnerStream('PUT', `/api/vms/${vm.id}/files?${q}`, req, res);
}));
app.get('/api/share/:token/files/download', shareFiles(async (req, res, vm, share) => {
  audit(req, 'share-download', vm, { shareId: share.id, path: String(req.query.path || '') });
  await runnerStream('GET', `/api/vms/${vm.id}/files/download?path=${encodeURIComponent(req.query.path || '')}`, null, res);
}));

app.post('/api/share/:token/:action', actionOf('start', 'stop', 'reset'), shareRoute(async (req, res, vm, share) => {
  if (share.perm !== 'power') return res.status(403).json({ error: 'This link can\'t start or stop the machine.' });
  const a = req.params.action;
  if (vm.pending || vm.template) throw bad('This machine can\'t be started right now.', 409);
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  if (a === 'start') {
    if (st.encryption?.locked) throw bad('This machine is locked. Ask its owner to unlock it.', 423);
    if (!st.running) await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
  } else if (a === 'stop') {
    if (st.running) await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: false });
  } else {
    if (!st.running) throw bad('The machine is not running.', 409);
    await runner('POST', `/api/vms/${vm.id}/reset?engine=${vm.engine}`, {});
  }
  audit(req, `share-${a}`, vm, { shareId: share.id });
  res.json({ ok: true });
}));

function closeShareSockets(id, reason) {
  for (const ws of shareSockets.get(id) || []) ws.close(4000, reason);
  shareSockets.delete(id);
  shareVisits.delete(id);
}
// links end on time even while someone is connected
setInterval(() => {
  for (const s of shares.newlyExpired()) {
    closeShareSockets(s.id, 'link expired');
    audit(null, 'share-expire', findVm(s.vmId), { shareId: s.id, label: s.label });
  }
  for (const id of shareSockets.keys()) {
    const s = shares.list.find((x) => x.id === id);
    const why = shares.problem(s);
    if (why) closeShareSockets(id, why);
  }
}, 5000).unref();
setInterval(() => shares.prune(), 3600_000).unref();

// everything below requires a session; state-changing calls also need a custom header (CSRF guard)
app.use('/api', (req, res, next) => {
  if (req.headers.authorization) {
    // bearer tokens are not sent automatically by browsers, so no CSRF header is needed
    const t = tokenAuth(req);
    if (!t) return res.status(401).json({ error: 'invalid API token' });
    req.viaToken = true;
    req.tokenName = t.name;
    return next();
  }
  if (!validSession(req)) return res.status(401).json({ error: 'login required' });
  if (req.method !== 'GET' && req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  next();
});

app.get('/api/me', (req, res) => res.json({ user: ADMIN_USER }));

// ---------- sign in with a code (signed-in side: look the code up, then approve or deny) ----------
const deviceAdmin = (fn) => deviceRoute(async (req, res) => {
  if (req.viaToken) throw bad('Approve sign-ins from a signed-in browser, not with an API token', 403);
  const ip = req.ip || req.socket.remoteAddress || '?';
  if (!codeEntryLimiter.allow(ip)) throw bad('Too many codes tried. Wait a minute.', 429);
  const e = deviceCodes.find(req.body?.code);
  if (!e) throw bad('No device is waiting with that code. Codes last 5 minutes and work once.', 404);
  return fn(req, res, e);
});
app.post('/api/device-login/lookup', deviceAdmin(async (req, res, e) => {
  res.json({ device: e.device, ip: e.ip, createdAt: new Date(e.createdAt).toISOString(), expiresIn: Math.max(0, Math.round((e.expiresAt - Date.now()) / 1000)) });
}));
app.post('/api/device-login/approve', deviceAdmin(async (req, res, e) => {
  const approve = req.body?.approve === true;
  deviceCodes.decide(req.body.code, approve);
  audit(req, approve ? 'device-code-approve' : 'device-code-deny', null, { device: e.device, requestIp: e.ip });
  res.json({ ok: true, approved: approve });
}));

// ---------- share links (owner side) ----------
app.get('/api/shares', (req, res) => {
  const vmId = req.query.vm ? String(req.query.vm) : null;
  res.json(shares.active(vmId).map((s) => ({ ...s, vmName: findVm(s.vmId)?.name ?? null, live: [...(shareSockets.get(s.id) || [])].filter((ws) => !ws.vmmAudio).length })));
});
app.post('/api/vms/:id/shares', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.template) throw bad('Templates can\'t be shared. Deploy a VM from it first.', 409);
  let made;
  try { made = shares.create(vm.id, req.body || {}); } catch (e) { throw bad(e.message); }
  audit(req, 'share-create', vm, { shareId: made.share.id, perm: made.share.perm, label: made.share.label, expiresAt: made.share.expiresAt, maxOpens: made.share.maxOpens });
  res.json({ ...made.share, path: `/share/${made.token}` });
}));
app.delete('/api/shares/:sid', wrap(async (req, res) => {
  const s = shares.revoke(req.params.sid);
  if (!s) throw bad('No such active link', 404);
  closeShareSockets(s.id, 'link turned off');
  audit(req, 'share-revoke', findVm(s.vmId), { shareId: s.id, label: s.label });
  res.json({ ok: true });
}));
app.post('/api/shares/revoke-all', wrap(async (req, res) => {
  const vmId = req.body?.vmId ? String(req.body.vmId) : null;
  const ids = shares.active(vmId).map((s) => s.id);
  for (const id of ids) {
    const s = shares.revoke(id);
    closeShareSockets(id, 'link turned off');
    audit(req, 'share-revoke', findVm(s.vmId), { shareId: id, label: s.label });
  }
  res.json({ ok: true, revoked: ids.length });
}));

app.get('/api/host', wrap(async (req, res) => {
  try {
    res.json({ connected: true, runnerUrl: RUNNER_URL, ...(await runner('GET', '/api/info')) });
  } catch (e) {
    res.json({ connected: false, runnerUrl: RUNNER_URL, error: e.message });
  }
}));

app.get('/api/catalog', (req, res) => {
  res.json({
    profiles: PROFILES,
    catalog: CATALOG.map(({ resolve, ...rest }) => ({ ...rest, auto: !!(resolve || rest.url) })),
    cloudImages: CLOUD_IMAGES.map(({ id, name, family, urls }) => ({ id, name, family, arches: urls ? Object.keys(urls) : ['aarch64', 'x86_64'] })),
  });
});

app.get('/api/tokens', (req, res) => {
  res.json(tokens.map(({ hash, ...t }) => t));
});
app.post('/api/tokens', wrap(async (req, res) => {
  if (req.viaToken) throw bad('Create tokens from the web UI', 403);
  const name = String(req.body?.name || '').trim().slice(0, 60) || 'token';
  const secret = `vmm_${crypto.randomBytes(24).toString('base64url')}`;
  const t = { id: crypto.randomBytes(4).toString('hex'), name, prefix: secret.slice(0, 10), createdAt: new Date().toISOString(), lastUsedAt: null, hash: hashToken(secret) };
  tokens.push(t);
  saveTokens();
  audit(req, 'token-create', null, { tokenId: t.id, tokenName: name, prefix: t.prefix });
  const { hash, ...pub } = t;
  res.json({ ...pub, token: secret });
}));
app.delete('/api/tokens/:id', wrap(async (req, res) => {
  const gone = tokens.find((t) => t.id === req.params.id);
  tokens = tokens.filter((t) => t.id !== req.params.id);
  saveTokens();
  if (gone) audit(req, 'token-revoke', null, { tokenId: gone.id, tokenName: gone.name, prefix: gone.prefix });
  res.json({ ok: true });
}));

// import public SSH keys from a GitHub profile (https://github.com/<user>.keys)
app.get('/api/github-keys/:user', wrap(async (req, res) => {
  const user = req.params.user;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(user)) throw bad('Not a valid GitHub username');
  const r = await fetch(`https://github.com/${user}.keys`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (!r) throw bad('Could not reach github.com', 502);
  if (r.status === 404) throw bad(`GitHub user "${user}" not found`, 404);
  if (!r.ok) throw bad(`GitHub returned ${r.status}`, 502);
  const keys = (await r.text()).split('\n').map((k) => k.trim()).filter((k) => /^(ssh-|ecdsa-|sk-)/.test(k)).map((k) => `${k} github:${user}`);
  if (!keys.length) throw bad(`${user} has no public SSH keys on GitHub`, 404);
  res.json({ keys });
}));

// ---------- VMs ----------
const NAME_RE = /^[\w .\-()]{1,64}$/;
const NAME_MSG = 'Names use letters, numbers, spaces and . _ - ( ) (up to 64)';
const ISO_RE = /^[\w.\-]+\.(iso|img|qcow2|vmdk|vdi|vhdx|raw)$/i;
// everything the image library can hold: discs, disk images and appliances (.ova)
const LIB_RE = /^[\w.\-]+\.(iso|img|qcow2|vmdk|vdi|vhdx|raw|ova)$/i;

/** A VM's folder location chosen by the user: an absolute host path, or null for the default. */
function cleanLocation(x) {
  if (x === undefined || x === null || x === '') return null;
  const p = String(x).trim();
  if (!p.startsWith('/') || p.length > 1024 || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw bad('Location must be an absolute folder path, e.g. /Volumes/External/VMs');
  return p;
}

// ---------- image library (kept by the runner, which can reach any folder on the host) ----------
let library = { isos: [], downloads: [], known: false };
async function refreshLibrary({ strict = false } = {}) {
  try {
    library = { ...(await runner('GET', '/api/isos')), known: true };
  } catch (e) {
    if (strict) throw e;
    library = { ...library, known: false };
  }
  return library;
}
const inLibrary = (name) => library.isos.some((i) => i.name === name);

// Windows needs the VirtIO drivers to get network (and VirtIO disks) during Setup: the runner puts
// them on a disc Setup reads by itself, taken from virtio-win.iso. Fetch that ISO for the first
// Windows VM, so it's there without anyone having to know about it.
async function ensureVirtioDrivers(vm) {
  if (vm.os !== 'windows' || !library.known) return false;
  if (library.isos.some((i) => /^virtio-win.*\.iso$/i.test(i.name))) return false;
  if (library.downloads.some((d) => /^virtio-win/i.test(d.name) && d.state === 'downloading')) return true;
  const entry = CATALOG.find((c) => c.id === 'virtio-win');
  try {
    await runner('POST', '/api/isos/download', { url: entry.url, name: 'virtio-win.iso' });
    return true;
  } catch (e) {
    console.error('virtio-win download:', e.message);
    return false;
  }
}
const VIRTIO_WAIT = 'The VirtIO drivers for Windows are downloading to the Image library. Windows Setup needs them for its network: once the download finishes, shut the VM down and start it again (before installing) so Setup picks them up.';
const DISK_RE = /\.(img|qcow2|vmdk|vdi|vhdx|raw)$/i;

const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._+#-]{0,23}$/u;
/** Up to 12 short tags, trimmed, duplicates (any case) removed. */
function cleanTags(input) {
  if (input === null) return [];
  if (!Array.isArray(input) || input.length > 12) throw bad('Up to 12 tags');
  const out = [];
  for (const raw of input) {
    const t = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!t) continue;
    if (!TAG_RE.test(t)) throw bad(`Tags use letters, numbers, spaces and . _ + # - (up to 24): ${t.slice(0, 30)}`);
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

// Windows local account made by the setup disc's answer file (runner/src/windrivers.js has the same rules)
const WIN_RESERVED_USERS = ['administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', 'system', 'none', 'user$',
  'everyone', 'users', 'administrators', 'guests', 'local', 'network', 'service', 'batch', 'interactive', 'defaultuser0', 'defaultuser100000'];
function cleanLocalAccount(input) {
  if (!input) return null;
  const name = input.name === undefined || input.name === '' ? 'user' : input.name;
  if (typeof name !== 'string' || !/^[^/\\[\]:;|=,+*?<>@"\u0000-\u001f]{1,20}$/.test(name)) throw bad('The Windows user name must be 1-20 characters, without / \\ [ ] : ; | = , + * ? < > @ or "');
  if (name !== name.trim() || name.endsWith('.')) throw bad('The Windows user name can\'t start or end with a space or end with a dot');
  if (WIN_RESERVED_USERS.includes(name.toLowerCase())) throw bad(`Windows keeps the name "${name}" for itself; choose another`);
  const password = input.password ?? '';
  if (typeof password !== 'string' || password.length > 127 || /[\u0000-\u001f]/.test(password)) throw bad('The Windows password must be up to 127 characters');
  return { name, password };
}

function validateVm(input, existing = {}) {
  const vm = { ...existing };
  const str = (k, re) => {
    if (input[k] === undefined) return;
    if (input[k] === null || input[k] === '') { vm[k] = null; return; }
    if (typeof input[k] !== 'string' || (re && !re.test(input[k]))) throw bad(re === NAME_RE ? NAME_MSG : `invalid ${k}`);
    vm[k] = input[k];
  };
  const int = (k, min, max) => {
    if (input[k] === undefined) return;
    const n = parseInt(input[k], 10);
    if (!(n >= min && n <= max)) throw bad(`${k} must be between ${min} and ${max}`);
    vm[k] = n;
  };
  const oneOf = (k, list) => {
    if (input[k] === undefined) return;
    if (input[k] === null || input[k] === '') { vm[k] = null; return; }
    if (!list.includes(input[k])) throw bad(`invalid ${k}`);
    vm[k] = input[k];
  };
  str('name', NAME_RE);
  oneOf('os', ['linux', 'windows', 'macos', 'other']);
  oneOf('engine', ['qemu', 'tart']);
  oneOf('arch', ['aarch64', 'x86_64']);
  int('cpus', 1, 64);
  int('memoryMB', 256, 262144);
  int('diskGB', 1, 4096);
  str('iso', ISO_RE);
  str('extraIso', ISO_RE);
  oneOf('firmware', ['uefi', 'bios']);
  oneOf('nic', ['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'pcnet', 'usb-net']);
  oneOf('display', ['virtio', 'ramfb', 'std']);
  if (input.screen !== undefined) {
    // the screen size at start: "1920x1080", or "1440x900@2x" (Retina, macOS VMs only)
    if (input.screen === null || input.screen === '') vm.screen = null;
    else {
      const m = /^(\d{3,4})x(\d{3,4})(@2x)?$/.exec(String(input.screen));
      if (!m || +m[1] < 640 || +m[1] > 5120 || +m[2] < 480 || +m[2] > 2880) throw bad('Screen size must look like 1920x1080 (640x480 to 5120x2880)');
      if (m[3] && (input.os || vm.os) !== 'macos') throw bad('Retina (HiDPI) sizes are for macOS VMs');
      vm.screen = m[0];
    }
  }
  oneOf('diskBus', ['virtio', 'nvme']);
  oneOf('cdBus', ['scsi', 'usb', 'ide']);
  oneOf('audio', ['off', 'auto', 'hda', 'usb']);
  // experimental 3D (see runner/src/gpu3d.js)
  oneOf('gpu3d', ['off', 'opengl', 'vulkan', 'neptune']);
  oneOf('gpu3dDisplay', ['browser', 'window']);
  int('gpu3dHostmemMB', 256, 8192);
  if (input.clipboard !== undefined) vm.clipboard = !!input.clipboard;
  if (input.usb !== undefined) {
    // USB devices that attach whenever the VM starts (matched by vendor:product)
    if (!Array.isArray(input.usb) || input.usb.length > 8) throw bad('up to 8 USB devices');
    vm.usb = input.usb.map((d) => {
      const vendorId = String(d?.vendorId || '').toLowerCase();
      const productId = String(d?.productId || '').toLowerCase();
      if (!/^[0-9a-f]{4}$/.test(vendorId) || !/^[0-9a-f]{4}$/.test(productId)) throw bad('USB devices need a 4-digit hex vendor and product ID');
      return { vendorId, productId, name: String(d.name || 'USB device').slice(0, 80) };
    }).filter((d, i, all) => all.findIndex((x) => x.vendorId === d.vendorId && x.productId === d.productId) === i);
  }
  if (input.shares !== undefined) {
    if (!Array.isArray(input.shares) || input.shares.length > 8) throw bad('up to 8 shared folders');
    const tags = new Set();
    vm.shares = input.shares.map((sh) => {
      const tag = String(sh?.tag || '');
      const p = String(sh?.path || '').trim();
      if (!/^[A-Za-z0-9_-]{1,31}$/.test(tag)) throw bad('Share names use letters, digits, - and _ (up to 31)');
      if (tags.has(tag)) throw bad(`Two shared folders are named ${tag}`);
      tags.add(tag);
      if (!p.startsWith('/') || p.length > 1024 || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw bad(`Shared folder path must be absolute: ${p || '(empty)'}`);
      return { tag, path: p, readonly: !!sh.readonly };
    });
    // each share keeps its PCI slot (0-7) for as long as it exists, so the others never move
    // (that is what lets a running VM add or remove one: see runner/src/liveshares.js)
    const prev = new Map((existing.shares || []).filter((o) => Number.isInteger(o.slot)).map((o) => [o.tag, o.slot]));
    const used = new Set();
    for (const sh of vm.shares) if (prev.has(sh.tag) && !used.has(prev.get(sh.tag))) { sh.slot = prev.get(sh.tag); used.add(sh.slot); }
    for (const sh of vm.shares) {
      if (Number.isInteger(sh.slot)) continue;
      let k = 0;
      while (used.has(k)) k++;
      sh.slot = k;
      used.add(k);
    }
  }
  if (input.tpm !== undefined) vm.tpm = !!input.tpm;
  if (input.secureBoot !== undefined) vm.secureBoot = input.secureBoot === null || input.secureBoot === 'auto' ? undefined : !!input.secureBoot;
  if (input.autostart !== undefined) vm.autostart = !!input.autostart;
  if (input.network !== undefined) vm.network = cleanNetwork(input.network);
  if (input.nics !== undefined) {
    // network cards 2-4
    if (input.nics !== null && (!Array.isArray(input.nics) || input.nics.length > 3)) throw bad('up to 3 extra network cards');
    vm.nics = (input.nics || []).map((n) => {
      const c = cleanNetwork(n, { extra: true });
      if (n?.model) {
        if (!['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'pcnet', 'usb-net'].includes(n.model)) throw bad('invalid network card model');
        c.model = n.model;
      }
      return c;
    });
  }
  if (input.bootMenu !== undefined) vm.bootMenu = !!input.bootMenu;
  // Windows 7 and older run on an older emulated PC (BIOS, IDE; see runner/src/qemu.js)
  oneOf('winVersion', ['11', '10', ...OLD_WINDOWS]);
  if (OLD_WINDOWS.includes(vm.winVersion) && vm.os === 'windows') {
    if (!vm.arch && input.arch === undefined) vm.arch = 'x86_64';
    if (vm.arch !== 'x86_64') throw bad('Windows 7 and older need the x86-64 CPU type');
    if ((vm.disks || []).length > 1) throw bad('Windows 7 and older VMs use IDE, which has room for one extra disk');
    vm.firmware = 'bios';
    vm.tpm = false;
    delete vm.secureBoot;
  }
  if (vm.winVersion === '9x' && vm.os === 'windows') {
    // 95, 98 and Me: one CPU and at most 512 MB, the same limits the runner starts them with
    vm.cpus = 1;
    vm.memoryMB = Math.min(vm.memoryMB || 256, 512);
    if ((vm.usb || []).length) throw bad("Windows 95, 98 and Me VMs can't have USB devices");
    if (vm.sourceImage && !vm.display) vm.display = 'std';
  }
  int('monitors', 1, 4);
  int('cpuCap', 10, 100);
  oneOf('cpuPriority', ['normal', 'low']);
  if (input.backup !== undefined) {
    const b = input.backup || {};
    if (!['off', 'daily', 'weekly'].includes(b.schedule || 'off')) throw bad('backup.schedule must be off, daily or weekly');
    if (b.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) throw bad('backup.time must be HH:MM');
    vm.backup = {
      schedule: b.schedule || 'off', time: b.time || '03:00',
      weekday: Math.min(6, Math.max(0, parseInt(b.weekday ?? 0, 10) || 0)),
      keep: Math.min(365, Math.max(1, parseInt(b.keep ?? 7, 10) || 7)),
    };
  }
  str('sourceImage', ISO_RE);
  if (vm.sourceImage && !DISK_RE.test(vm.sourceImage)) throw bad('Disk images must be .qcow2, .img, .vmdk, .vdi, .vhdx or .raw');
  if (input.cloudInit !== undefined) vm.cloudInit = input.cloudInit ? validateCloudInit(input.cloudInit) : null;
  if (input.bootFromCd !== undefined) vm.bootFromCd = !!input.bootFromCd;
  if (input.notes !== undefined) vm.notes = String(input.notes ?? '').slice(0, 10000);
  if (input.tags !== undefined) vm.tags = cleanTags(input.tags);
  if (input.portForwards !== undefined) {
    if (!Array.isArray(input.portForwards) || input.portForwards.length > 20) throw bad('invalid portForwards');
    vm.portForwards = input.portForwards.map((f) => ({
      proto: f.proto === 'udp' ? 'udp' : 'tcp',
      host: parseInt(f.host, 10), guest: parseInt(f.guest, 10),
    })).filter((f) => f.host > 0 && f.host < 65536 && f.guest > 0 && f.guest < 65536);
  }
  if (input.tart !== undefined) {
    const t = input.tart || {};
    vm.tart = {
      source: t.source === 'image' ? 'image' : 'ipsw',
      image: typeof t.image === 'string' && /^[\w.\-/:@]{1,200}$/.test(t.image) ? t.image : undefined,
      ipsw: typeof t.ipsw === 'string' && /^(latest|https:\/\/[\w.\-/%]+\.ipsw)$/.test(t.ipsw) ? t.ipsw : 'latest',
    };
  }
  if (input.rosetta !== undefined) vm.rosetta = !!input.rosetta;
  if (!vm.name) throw bad('name is required');
  if (vm.rosetta) {
    // x86 apps (Rosetta): a Linux VM run by Virtualization.framework (through Tart), because
    // only that gives the guest Apple's Rosetta
    if (vm.os !== 'linux') throw bad('x86 apps (Rosetta) are for Linux VMs');
    if (vm.arch && vm.arch !== 'aarch64') throw bad('Rosetta runs x86 programs inside an ARM64 Linux VM; pick ARM64');
    vm.engine = 'tart';
  }
  if (vm.os === 'macos') vm.engine = 'tart';
  if (vm.engine === 'tart') {
    const what = vm.rosetta ? 'Linux VMs with Rosetta' : 'macOS VMs';
    vm.arch = 'aarch64';
    if (!vm.rosetta) vm.os = 'macos';
    if (['internal', 'none'].includes(vm.network?.mode)) throw bad(`${what} support NAT and bridged networking`);
    if ((vm.nics || []).length) throw bad(`${what} have one network card`);
    if (vm.rosetta) {
      if ((vm.portForwards || []).length) throw bad('Linux VMs with Rosetta have no port forwards: reach them at their own address from this Mac, or use bridged networking');
      if ((vm.shares || []).length) throw bad('Shared folders are not available yet for Linux VMs with Rosetta');
      if ((vm.disks || []).length) throw bad('Linux VMs with Rosetta have one disk');
      if (vm.tpm) throw bad('Linux VMs with Rosetta have no TPM');
    }
  }
  if (input.rdp !== undefined) {
    const on = typeof input.rdp === 'object' && input.rdp !== null ? !!input.rdp.enabled : !!input.rdp;
    // "from my network" is changed only by POST /api/vms/:id/rdp/lan (audited), never here
    vm.rdp = on ? { enabled: true, port: vm.rdp?.port || null, ...(vm.rdp?.lan ? { lan: true } : {}) } : { enabled: false };
  }
  if (vm.rdp?.enabled) {
    // Remote Desktop: a forward from the Mac's loopback (127.0.0.1 only) to the guest's 3389
    if (vm.os !== 'windows' || (vm.engine && vm.engine !== 'qemu')) throw bad('Remote Desktop is for Windows VMs');
    if ((vm.network?.mode || 'nat') !== 'nat') throw bad('Remote Desktop needs the NAT network for now (it reaches the VM through a forward on this Mac)');
    const used = usedHostPorts(existing.id);
    for (const f of vm.portForwards || []) used.add(`${f.proto || 'tcp'}:${f.host}`); // and this VM's own
    if (!vm.rdp.port || used.has(`tcp:${vm.rdp.port}`)) vm.rdp = { ...vm.rdp, enabled: true, port: freePort(33890, used) };
  }
  if (vm.gpu3d && vm.gpu3d !== 'off') {
    if (vm.engine !== 'qemu') throw bad('3D acceleration is for QEMU VMs');
    if (vm.os === 'windows' && vm.gpu3d === 'opengl') throw bad('Windows VMs use the "vulkan" or "neptune" 3D mode (they come with the viogpu3d driver)');
    if (vm.gpu3d === 'neptune' && (vm.os !== 'windows' || vm.arch !== 'aarch64')) throw bad('Neptune (Direct3D 11) is for Windows on ARM VMs');
    if (vm.os === 'windows' && vm.arch !== 'aarch64') throw bad('3D for Windows needs a Windows on ARM (ARM64) VM');
  }
  // Isolated VMs (for files you don't trust): no network to the Mac, LAN or internet, and
  // nothing shared with the Mac. The runner enforces it too (runner/src/isolation.js).
  if (input.isolated !== undefined) {
    if (existing.isolated && !input.isolated) throw bad("An isolated VM stays isolated. Delete it when you're done with it.");
    if (input.isolated && !existing.isolated) {
      // turning it on switches off everything that reaches the Mac
      Object.assign(vm, { isolated: true, shares: [], usb: [], portForwards: [], clipboard: false, audio: 'off', gpu3d: 'off', rdp: { enabled: false } });
      if (vm.network?.mode !== 'internal') vm.network = { mode: 'none' };
      vm.nics = (vm.nics || []).filter((n) => n.mode === 'internal');
    }
  }
  if (vm.isolated) {
    if ([vm.network || { mode: 'nat' }, ...(vm.nics || [])].some((n) => !['none', 'internal'].includes(n.mode || 'nat'))) {
      throw bad('An isolated VM can only have "No network" or an internal network');
    }
    const loose = [(vm.shares || []).length && 'shared folders', (vm.usb || []).length && 'USB devices', (vm.portForwards || []).length && 'port forwards',
      vm.clipboard !== false && 'a shared clipboard', (vm.audio || 'off') !== 'off' && 'sound', (vm.gpu3d || 'off') !== 'off' && '3D', vm.rdp?.enabled && 'Remote Desktop'].filter(Boolean);
    if (loose.length) throw bad(`An isolated VM can't have ${loose.join(', ')}`);
  }
  // checked against the library as last read (refreshLibrary() first); skipped if it couldn't be read
  for (const k of ['iso', 'extraIso', ...(vm.pending ? [] : ['sourceImage'])]) {
    if (input[k] !== undefined && vm[k] && library.known && !inLibrary(vm[k])) throw bad(`ISO not found: ${vm[k]}`);
  }
  return vm;
}

/** One network card's settings: { mode, iface?, name? }. */
function cleanNetwork(input, { extra = false } = {}) {
  const n = input || {};
  const modes = extra ? ['nat', 'bridged', 'internal'] : ['nat', 'bridged', 'internal', 'none'];
  if (!modes.includes(n.mode || 'nat')) throw bad(`network mode must be ${modes.join(', ')}`);
  if (n.iface && !/^[\w.\-]{1,32}$/.test(n.iface)) throw bad('invalid network interface');
  const name = n.mode === 'internal' ? String(n.name || 'intnet').trim() : null;
  if (name !== null && !/^[\w.\-]{1,32}$/.test(name)) throw bad('Internal network names use letters, numbers, . _ - (up to 32)');
  return { mode: n.mode || 'nat', iface: n.mode === 'bridged' ? n.iface || null : null, ...(name ? { name } : {}) };
}

function validateCloudInit(ci) {
  const username = String(ci.username || 'dev').trim();
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username) || ['root', 'daemon', 'bin', 'sys'].includes(username)) throw bad('Username: lowercase letters, digits, _ or -');
  const sshKeys = (Array.isArray(ci.sshKeys) ? ci.sshKeys : String(ci.sshKeys || '').split('\n'))
    .map((k) => String(k).trim()).filter(Boolean);
  for (const k of sshKeys) if (!/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/=]+( .*)?$/.test(k)) throw bad(`That doesn't look like an SSH public key: ${k.slice(0, 40)}…`);
  // the guest password is kept only as a SHA-512 crypt hash, which cloud-init writes to /etc/shadow
  const passwordHash = ci.password ? sha512crypt(String(ci.password)) : isSha512Crypt(ci.passwordHash) ? ci.passwordHash : '';
  if (!sshKeys.length && !passwordHash) throw bad('Add an SSH key or a password so you can log in');
  const packages = (Array.isArray(ci.packages) ? ci.packages : String(ci.packages || '').split(/[\s,]+/)).filter((x) => /^[\w.+\-]{1,64}$/.test(x));
  const customUserData = ci.customUserData ? String(ci.customUserData).slice(0, 64000) : '';
  if (customUserData && !customUserData.startsWith('#cloud-config')) throw bad('Custom user-data must start with #cloud-config');
  return { username, sshKeys, ...(passwordHash ? { passwordHash } : {}), packages, customUserData };
}

function usedHostPorts(exceptId) {
  return new Set(db.vms.filter((v) => v.id !== exceptId).flatMap((v) => [
    ...(v.portForwards || []).map((f) => `${f.proto}:${f.host}`),
    ...(v.rdp?.enabled && v.rdp.port ? [`tcp:${v.rdp.port}`] : []),
  ]));
}
function freePort(start, used, proto = 'tcp') {
  let p = start;
  while (used.has(`${proto}:${p}`)) p++;
  used.add(`${proto}:${p}`);
  return p;
}

function hostAddress(req) {
  return (req.headers.host || 'localhost').replace(/:\d+$/, '');
}

// ---------- background provisioning (image download -> disk conversion -> optional start) ----------
async function waitForDownload(name, vm) {
  for (;;) {
    await refreshLibrary({ strict: true });
    if (inLibrary(name)) return;
    const d = [...library.downloads].reverse().find((x) => x.name === name);
    if (!d) throw new Error(`Download of ${name} is not running`);
    if (d.state === 'error' || d.state === 'cancelled') throw new Error(`Download failed: ${d.error || d.state}`);
    vm.pending = { ...vm.pending, stage: 'downloading', received: d.received, total: d.total };
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function provision(vm, { start = false, cloneFrom = null, linked = false, restoreFrom = null, appliance = null, location = null } = {}) {
  try {
    if (vm.pending?.downloadName) await waitForDownload(vm.pending.downloadName, vm);
    vm.pending = { stage: restoreFrom ? 'restoring' : cloneFrom ? 'cloning' : appliance ? 'importing' : 'preparing' };
    const spec = { ...specFor(vm), location };
    if (restoreFrom) await runner('POST', '/api/backups/restore', { dest: backupDir(), path: restoreFrom, spec }, LONG);
    else if (cloneFrom) await runner('POST', `/api/vms/${cloneFrom}/clone${linked ? '?linked=1' : ''}`, spec, LONG);
    else if (appliance) {
      const r = await runner('POST', `/api/vms/${vm.id}/import-appliance`, { name: appliance, location, vmName: vm.name }, LONG);
      vm.diskGB = r.bootSizeGB;
      vm.disks = r.disks.map((d) => ({ ...d, addedAt: new Date().toISOString() }));
      await runner('POST', `/api/vms/${vm.id}/prepare`, specFor(vm), LONG);
    } else await runner('POST', `/api/vms/${vm.id}/prepare`, spec, LONG);
    delete vm.pending;
    saveDb();
  } catch (e) {
    console.error(`provisioning ${vm.name}:`, e.message);
    vm.pending = { stage: 'error', error: e.message };
    saveDb();
    return;
  }
  // The VM exists now: a failed first start is not a failed setup, and the VM can still be
  // started again (from its page, after fixing whatever stopped it).
  if (start) {
    try {
      await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
      delete vm.startError;
    } catch (e) {
      console.error(`starting ${vm.name}:`, e.message);
      vm.startError = e.message;
    }
    saveDb();
  }
}

/** A VM as the API shows it: the guest password hash stays on the server. */
function publicVm(vm) {
  if (!vm.cloudInit) return vm;
  const { passwordHash, password, ...ci } = vm.cloudInit;
  return { ...vm, cloudInit: { ...ci, hasPassword: !!(passwordHash || password) } };
}
async function withStatus(vm) {
  vm = publicVm(vm);
  if (vm.pending) return { ...vm, status: { running: false, pending: vm.pending } };
  try {
    const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
    if (vm.startError && !st.running) st.startError = vm.startError;
    return { ...vm, status: st };
  } catch (e) {
    return { ...vm, status: { running: false, error: e.message } };
  }
}

app.get('/api/vms', wrap(async (req, res) => {
  res.json(await Promise.all(db.vms.map(withStatus)));
}));

app.get('/api/vms/:id', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  res.json(await withStatus(vm));
}));

app.post('/api/vms', wrap(async (req, res) => {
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
    await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm)).catch((e) => { vm.startError = e.message; saveDb(); });
  }
  res.json({ ...(await withStatus(vm)), ...(fetchingDrivers ? { warning: VIRTIO_WAIT } : {}) });
}));

// Quick Create: cloud image + cloud-init => a ready-to-SSH Linux VM
app.post('/api/vms/quick', wrap(async (req, res) => res.json(await quickCreate(req.body || {}, req))));

/** extra: fields only StackMini itself sets (never from a request body), e.g. the fake internet helper's */
async function quickCreate(b, req, extra = null) {
  const entry = CLOUD_IMAGES.find((c) => c.id === b.image);
  if (!entry) throw bad('Pick a cloud image');
  const location = cleanLocation(b.location);
  await refreshLibrary({ strict: true });
  const host = await runner('GET', '/api/info');
  const arch = b.arch || host.hostArch;
  if (!['aarch64', 'x86_64'].includes(arch)) throw bad('invalid arch');
  const rosetta = !!b.rosetta;
  if (rosetta) {
    if (arch !== 'aarch64') throw bad('Rosetta runs x86 programs inside an ARM64 Linux VM; pick ARM64');
    if (!host.engines?.tart?.available) throw bad('x86 apps (Rosetta) need Tart on an Apple Silicon Mac: brew install cirruslabs/cli/tart');
    if (!host.engines.tart.rosetta) throw bad('Rosetta is not installed on this Mac. Install it in Terminal: softwareupdate --install-rosetta');
  }
  const used = usedHostPorts();
  // no port forwards outside NAT, nor for Rosetta VMs (Virtualization.framework's NAT has none)
  const bridged = (b.network?.mode || 'nat') !== 'nat';
  const noForward = bridged || rosetta;
  const sshPort = noForward ? null : b.sshPort ? parseInt(b.sshPort, 10) : freePort(2222, used);
  if (!noForward && !(sshPort > 1023 && sshPort < 65536)) throw bad('SSH port must be 1024-65535');
  if (!noForward && b.sshPort && used.has(`tcp:${sshPort}`)) throw bad(`Port ${sshPort} is already forwarded by another VM`);
  const ci = { ...(b.cloudInit || {}) };
  {
    // the guest agent lets StackMini copy files in and out, mount shared folders and read a bridged VM's IP
    const pk = Array.isArray(ci.packages) ? ci.packages : String(ci.packages || '').split(/[\s,]+/).filter(Boolean);
    ci.packages = [...new Set([...pk, 'qemu-guest-agent'])];
  }
  const base = { ...PROFILES.linux, os: 'linux', arch, cpus: 2, memoryMB: 2048, diskGB: 20, bootFromCd: false };
  const vm = validateVm({
    name: b.name || entry.name, cpus: b.cpus, memoryMB: b.memoryMB, diskGB: b.diskGB, autostart: b.autostart,
    cloudInit: ci, network: b.network || { mode: 'nat' }, shares: b.shares, rosetta,
    portForwards: noForward ? [] : [{ proto: 'tcp', host: sshPort, guest: 22 }, ...(b.portForwards || [])],
  }, base);
  const target = await resolveCloudImage(entry, arch);
  const name = cleanName(target.filename);
  vm.id = crypto.randomBytes(4).toString('hex');
  vm.createdAt = new Date().toISOString();
  vm.sourceImage = name;
  vm.cloudImage = entry.id;
  vm.pending = { stage: 'downloading' };
  if (!inLibrary(name)) {
    const existing = library.downloads.find((d) => d.name === name && d.state === 'downloading');
    if (!existing) await runner('POST', '/api/isos/download', { url: target.url, name });
    vm.pending.downloadName = name;
  }
  if (extra) Object.assign(vm, extra);
  db.vms.push(vm);
  saveDb();
  provision(vm, { start: b.start !== false, location });
  return { ...(await withStatus(vm)), ssh: noForward ? `ssh ${vm.cloudInit.username}@<vm-ip>` : `ssh -p ${sshPort} ${vm.cloudInit.username}@${hostAddress(req)}` };
}

// ---------- fake internet: a helper VM that answers isolated VMs on the "fakenet" network ----------
// See fakenet.js. Set up once with internet (it powers itself off when done), then "finish"
// moves it to the internal network and isolates it for good.
const fakenetVm = () => db.vms.find((v) => v.fakenet);
app.get('/api/fake-internet', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) return res.json({ state: 'none', ...FAKENET });
  const st = await withStatus(vm);
  const state = vm.fakenet.stage === 'ready' ? 'ready' : vm.pending || st.status?.running ? 'setting-up' : 'setup-done';
  res.json({ state, ...FAKENET, vm: { id: vm.id, name: vm.name, running: !!st.status?.running } });
}));
app.post('/api/fake-internet', wrap(async (req, res) => {
  if (fakenetVm()) throw bad('The fake internet helper already exists', 409);
  const r = await quickCreate({
    image: 'ubuntu-24.04', name: 'fake-internet', cpus: 1, memoryMB: 1024, diskGB: 10, network: { mode: 'nat' },
    // nobody logs in (the cloud-config has no users); the password only satisfies Quick Create
    cloudInit: { customUserData: fakenetUserData(), password: crypto.randomBytes(24).toString('base64url') },
  }, req, { fakenet: { stage: 'setup' }, tags: ['fake-internet'], portForwards: [],
    notes: 'Fake internet for isolated VMs: answers on the internal network "fakenet" (10.66.0.1). Set up once with internet; it powers itself off when done. Then click Finish setup on the Sandbox page.' });
  res.json(r);
}));
app.post('/api/fake-internet/finish', wrap(async (req, res) => {
  const vm = fakenetVm();
  if (!vm) throw bad('Set up the fake internet helper first', 404);
  if (vm.fakenet.stage === 'ready') return res.json(await withStatus(vm));
  if (vm.pending) throw bad('The helper is still being created', 409);
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
  if (st.running) throw bad('The helper is still setting itself up. It shuts down by itself when done (a few minutes).', 409);
  // from now on it only ever sees the fakenet network
  const next = validateVm({ network: { mode: 'internal', name: FAKENET.network }, isolated: true }, { ...vm, portForwards: [] });
  Object.assign(vm, next, { fakenet: { stage: 'ready' }, autostart: false });
  saveDb();
  res.json(await withStatus(vm));
}));

app.post('/api/vms/:id/clone', wrap(async (req, res) => {
  const src = findVm(req.params.id);
  if (!src) throw bad('not found', 404);
  if (src.pending) throw bad('That VM is still being set up', 409);
  const st = await runner('GET', `/api/vms/${src.id}/status?engine=${src.engine}`);
  if (st.running) throw bad('Shut the VM down before you clone it', 409);
  const name = String(req.body?.name || `${src.name} copy`).slice(0, 64);
  if (!NAME_RE.test(name)) throw bad(NAME_MSG);
  const used = usedHostPorts();
  const { id, createdAt, lastAction, status, pending, template, lastBackup, backup, ...rest } = src;
  const vm = {
    ...rest, name, id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), clonedFrom: src.id,
    autostart: false, sourceImage: null, pending: { stage: 'cloning' },
    // forwarded host ports must be unique, so the copy gets the next free ones
    portForwards: (src.portForwards || []).map((f) => ({ ...f, host: freePort(f.host + 1, used, f.proto) })),
  };
  db.vms.push(vm);
  saveDb();
  provision(vm, { cloneFrom: src.id, location: cleanLocation(req.body?.location) });
  res.json(await withStatus(vm));
}));

// ---------- templates ----------
app.post('/api/vms/:id/template', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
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
    vm.bootFromCd = false;
    vm.backup = { ...(vm.backup || {}), schedule: 'off' };
  }
  saveDb();
  res.json(await withStatus(vm));
}));

app.post('/api/vms/:id/deploy', wrap(async (req, res) => {
  const tpl = findVm(req.params.id);
  if (!tpl) throw bad('not found', 404);
  if (!tpl.template) throw bad('That VM is not a template', 400);
  const b = req.body || {};
  const location = cleanLocation(b.location);
  await refreshLibrary();
  const linked = b.linked !== false && tpl.engine === 'qemu';
  const used = usedHostPorts();
  const { id, createdAt, lastAction, status, pending, template, lastBackup, backup, autostart, notes, ...rest } = tpl;
  const overrides = {
    name: b.name || `${tpl.name}-${Math.random().toString(36).slice(2, 6)}`,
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

// ---------- sandbox: test code in a throwaway VM ----------
const sandboxTemplates = () => db.vms.filter((v) => v.template && v.engine === 'qemu' && ['linux', 'other'].includes(v.os) && !v.pending);
const sandboxUser = (tpl) => tpl.cloudInit?.username || (tpl.cloudInit ? 'dev' : 'root');

async function refuseIfSandboxBusy(tpl) {
  const runs = await runner('GET', `/api/sandbox/runs?template=${tpl.id}`).catch(() => []);
  if (runs.some((r) => !r.final)) throw bad('Sandbox runs are using this template right now. Wait for them to finish or cancel them.', 409);
}

/** A run that kept its VM: add that VM to the Machines page (once). */
function adoptKept(run) {
  const k = run.keptVm;
  if (!k || findVm(k.id)) return;
  const tpl = findVm(run.template.id);
  db.vms.push({
    id: k.id, name: k.name, engine: 'qemu', os: k.spec.os || 'linux', arch: k.spec.arch, cpus: k.spec.cpus, memoryMB: k.spec.memoryMB,
    diskGB: k.spec.diskGB, firmware: k.spec.firmware, tpm: k.spec.tpm, nic: k.spec.nic, display: k.spec.display,
    diskBus: k.spec.diskBus, cdBus: k.spec.cdBus, disks: tpl?.disks || [], cloudInit: k.spec.cloudInit, portForwards: [], shares: [], usb: [],
    // kept from a run without internet: it stays without any network (it held untrusted code)
    clipboard: false, audio: 'off', bootFromCd: false, autostart: false,
    ...(run.network === 'none' ? { isolated: true, network: { mode: 'none' } } : { network: { mode: 'nat' } }),
    baseTemplate: run.template.id, template: false, tags: run.network === 'none' ? ['sandbox', 'isolated'] : ['sandbox'], backup: { schedule: 'off' },
    notes: `Kept from sandbox run ${run.id} (${run.state}).\nCommand: ${run.command}\nThe project is in /work.`,
    createdAt: new Date().toISOString(),
  });
  saveDb();
}

async function syncSandbox() {
  const runs = await runner('GET', '/api/sandbox/runs').catch(() => null);
  if (!Array.isArray(runs)) return null;
  runs.forEach(adoptKept);
  return runs;
}
setInterval(() => syncSandbox().catch(() => {}), 10000).unref();

app.get('/api/sandbox/templates', (req, res) => {
  res.json(sandboxTemplates().map((t) => ({ id: t.id, name: t.name, user: sandboxUser(t), default: t.id === db.settings.sandboxTemplate })));
});

function sandboxRequest(b) {
  const tpls = sandboxTemplates();
  const want = b.template || db.settings.sandboxTemplate;
  const tpl = want ? tpls.find((t) => t.id === want || t.name === want) : tpls[0];
  if (!tpl) {
    throw bad(want ? `No Linux template called "${want}". Templates: ${tpls.map((t) => t.name).join(', ') || 'none'}`
      : 'Make a Linux template first: Quick create Ubuntu, install your tools (git, node, python…), shut it down, then "Make template…".', 400);
  }
  return {
    template: { id: tpl.id, name: tpl.name, spec: specFor(tpl) }, user: sandboxUser(tpl),
    source: b.source, command: b.command, timeoutSec: b.timeoutSec, network: b.network, keep: b.keep, label: b.label,
  };
}

app.post('/api/sandbox/runs', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/sandbox/runs', sandboxRequest(req.body || {}), 60000));
}));
app.get('/api/sandbox/runs', wrap(async (req, res) => res.json(await syncSandbox() || [])));
app.get('/api/sandbox/runs/:id', wrap(async (req, res) => {
  const run = await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`);
  adoptKept(run);
  res.json(run);
}));
app.get('/api/sandbox/runs/:id/log', wrap(async (req, res) => {
  res.json(await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}/log?from=${parseInt(req.query.from, 10) || 0}`));
}));
app.post('/api/sandbox/runs/:id/cancel', wrap(async (req, res) => {
  res.json(await runner('POST', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}/cancel`, {}));
}));
app.post('/api/sandbox/runs/:id/rerun', wrap(async (req, res) => {
  const old = await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`);
  const body = { template: old.template.id, source: old.source, command: old.command, timeoutSec: old.timeoutSec, network: old.network, keep: old.keep, label: old.label };
  res.json(await runner('POST', '/api/sandbox/runs', sandboxRequest(body), 60000));
}));
app.delete('/api/sandbox/runs/:id', wrap(async (req, res) => {
  res.json(await runner('DELETE', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`));
}));
app.put('/api/sandbox/settings', wrap(async (req, res) => {
  const id = req.body?.template || null;
  if (id && !sandboxTemplates().some((t) => t.id === id)) throw bad('Not a Linux template');
  db.settings.sandboxTemplate = id || undefined;
  saveDb();
  res.json({ ok: true, template: id });
}));

// ---------- backups ----------
let defaultBackupDir = null;
function backupDir() {
  return db.settings.backupDir || defaultBackupDir;
}
async function ensureBackupDir() {
  if (!backupDir()) {
    const info = await runner('GET', '/api/info');
    defaultBackupDir = `${info.dataDir}/backups`;
  }
  return backupDir();
}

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
  } finally {
    if (findVm(vm.id)) saveDb();
    backupRunning = false;
    pumpBackups();
  }
}

setInterval(() => {
  for (const vm of db.vms) if (backupDue(vm)) queueBackup(vm, 'scheduled');
}, 60_000).unref();

app.post('/api/vms/:id/backup', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  await ensureBackupDir();
  queueBackup(vm, 'manual');
  res.json({ ok: true, queued: backupQueue.length + (backupRunning ? 1 : 0) });
}));

app.get('/api/backups', wrap(async (req, res) => {
  const dest = await ensureBackupDir();
  const list = await runner('GET', `/api/backups?dest=${encodeURIComponent(dest)}`);
  res.json({ dest, queue: backupQueue.map((q) => q.vm.id), backups: list.map((b) => ({ ...b, vmExists: !!findVm(b.vmId) })) });
}));

app.delete('/api/backups', wrap(async (req, res) => {
  if (!BACKUP_PATH_RE.test(String(req.query.path || ''))) throw bad('invalid backup path');
  const r = await runner('DELETE', `/api/backups?dest=${encodeURIComponent(await ensureBackupDir())}&path=${encodeURIComponent(req.query.path || '')}`);
  audit(req, 'backup-delete', null, { backup: req.query.path });
  res.json(r);
}));

app.post('/api/backups/restore', wrap(async (req, res) => {
  const dest = await ensureBackupDir();
  const rel = String(req.body?.path || '');
  if (!BACKUP_PATH_RE.test(rel)) throw bad('invalid backup path');
  const m = await runner('GET', `/api/backups/manifest?dest=${encodeURIComponent(dest)}&path=${encodeURIComponent(rel)}`);
  const used = usedHostPorts();
  const { id, status, pending, lastBackup, template, baseTemplate, ...rest } = m.vm;
  const name = String(req.body?.name || `${rest.name} (restored)`).slice(0, 64);
  if (!NAME_RE.test(name)) throw bad(NAME_MSG);
  const vm = {
    ...rest, name, id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), restoredFrom: rel,
    template: false, baseTemplate: null, autostart: false, sourceImage: null, backup: { schedule: 'off' }, pending: { stage: 'restoring' },
    portForwards: (rest.portForwards || []).map((f) => ({ ...f, host: freePort(f.host, used, f.proto) })),
  };
  db.vms.push(vm);
  saveDb();
  provision(vm, { restoreFrom: rel, location: cleanLocation(req.body?.location) });
  res.json(await withStatus(vm));
}));

app.get('/api/settings', wrap(async (req, res) => {
  res.json({ backupDir: await ensureBackupDir(), compress: db.settings.compress !== false, deviceLogin: deviceLoginOn(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}));
app.put('/api/settings', wrap(async (req, res) => {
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
app.post('/api/settings/check-backup-dir', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/backups/check', { dest: String(req.body?.dest || '') }));
}));

// ---------- snapshots ----------
app.get('/api/vms/:id/snapshots', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) return res.json([]);
  res.json(await runner('GET', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`));
}));
app.post('/api/vms/:id/snapshots', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const name = String(req.body?.name || '').trim() || new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  res.json(await runner('POST', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`, { name }, LONG));
}));
app.post('/api/vms/:id/snapshots/:name/restore', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is busy', 409);
  // a live snapshot of a shut-down VM is restored by starting the VM from it
  const body = vm.engine === 'qemu' && !vm.template ? { spec: specFor(vm) } : {};
  const r = await runner('POST', `/api/vms/${vm.id}/snapshots/${encodeURIComponent(req.params.name)}/restore?engine=${vm.engine}`, body, LONG);
  audit(req, 'snapshot-restore', vm, { snapshot: req.params.name });
  if (r.started) {
    delete vm.startError;
    vm.lastAction = { action: 'start', at: new Date().toISOString() };
    saveDb();
  }
  res.json(r);
}));
app.delete('/api/vms/:id/snapshots/:name', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const r = await runner('DELETE', `/api/vms/${vm.id}/snapshots/${encodeURIComponent(req.params.name)}?engine=${vm.engine}`, undefined, LONG);
  audit(req, 'snapshot-delete', vm, { snapshot: req.params.name });
  res.json(r);
}));

// ---------- live screen thumbnail & stats ----------
app.get('/api/vms/:id/screenshot', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const r = await fetch(`${RUNNER_URL}/api/vms/${vm.id}/screenshot?engine=${vm.engine}`, {
    headers: { authorization: `Bearer ${RUNNER_TOKEN}` }, signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!r || !r.ok) return res.status(204).end();
  res.set({ 'content-type': 'image/png', 'cache-control': 'no-store' });
  res.end(Buffer.from(await r.arrayBuffer()));
}));

app.get('/api/stats', wrap(async (req, res) => {
  const ids = db.vms.filter((v) => !v.pending).map((v) => `${v.engine}:${v.id}`).join(',');
  res.json(await runner('GET', `/api/stats?ids=${ids}`));
}));

app.patch('/api/vms/:id', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  // the engine (and with it Rosetta) is chosen when the VM is made
  const { engine, arch, os, sourceImage, cloudInit, rosetta, ...changes } = req.body || {};
  if (changes.iso !== undefined || changes.extraIso !== undefined) await refreshLibrary();
  const next = validateVm(changes, vm);
  const changed = (k) => changes[k] !== undefined && JSON.stringify(next[k]) !== JSON.stringify(vm[k]);
  const hwChanged = ['cpus', 'memoryMB', 'diskGB', 'firmware', 'nic', 'display', 'diskBus', 'cdBus', 'tpm', 'secureBoot', 'portForwards', 'network', 'audio', 'clipboard', 'gpu3d', 'gpu3dDisplay', 'gpu3dHostmemMB', 'bootMenu', 'nics', 'monitors', 'screen', 'rdp', 'winVersion', 'isolated']
    .some(changed);
  // shared folders can change while a Linux VM runs (the runner says when they can't)
  const sharesChanged = changed('shares') && JSON.stringify((next.shares || []).map(({ tag, path: p, readonly }) => [tag, p, !!readonly])) !== JSON.stringify((vm.shares || []).map(({ tag, path: p, readonly }) => [tag, p, !!readonly]));
  // new shared folders must exist on the host (checked by the runner, which sees the host's disk)
  for (const sh of next.shares || []) {
    if (!(vm.shares || []).some((o) => o.path === sh.path)) await runner('POST', '/api/shares/check', { path: sh.path });
  }
  const st = await withStatus(vm);
  if (hwChanged && st.status.running) throw bad('Stop the VM before changing its hardware', 409);
  if (sharesChanged && st.status.suspended) throw bad('This VM is suspended. Start it (or discard its saved state) before you change its shared folders.', 409);
  if (next.diskGB < vm.diskGB) throw bad('Disks can only grow, not shrink');
  if (next.diskGB > vm.diskGB && vm.template) throw bad('Convert the template back to a VM to grow its disk');
  let live = null;
  if (sharesChanged && st.status.running) {
    if (vm.engine !== 'qemu') throw bad("macOS and Rosetta VMs (Tart) get their shared folders when they start. Shut the VM down to change them.", 409);
    if (vm.os === 'windows') throw bad('Windows has no driver for this kind of shared folder. Shut the VM down to change them.', 409);
    live = await runner('POST', `/api/vms/${vm.id}/shares/live`, { spec: specFor({ ...vm, ...next }), oldShares: specFor(vm).shares }, 6 * 60e3);
    audit(req, 'shares-live', vm, { added: (live.added || []).map((a) => a.tag), removed: live.removed || [] });
    // the runner may move a new folder to another slot (a removed one's stays taken until restart)
    for (const sh of next.shares || []) if (Number.isInteger(live.slots?.[sh.tag])) sh.slot = live.slots[sh.tag];
  }
  const mediaChanged = ['iso', 'extraIso'].filter((k) => changes[k] !== undefined && (next[k] || null) !== (vm[k] || null));
  const usbChanged = changes.usb !== undefined && JSON.stringify(next.usb) !== JSON.stringify(vm.usb);
  if (st.status.suspended && (hwChanged || mediaChanged.length || usbChanged)) {
    throw bad('This VM is suspended. Start it (or discard its saved state) before you change its hardware or discs.', 409);
  }
  // a running QEMU VM gets the new disc right away
  if (st.status.running && vm.engine === 'qemu') {
    for (const k of mediaChanged) await runner('POST', `/api/vms/${vm.id}/media`, { slot: k === 'extraIso' ? 1 : 0, iso: next[k] ? `isos/${next[k]}` : null });
  }
  // the CPU limit changes on a running VM right away
  const cpuChanged = ['cpuCap', 'cpuPriority'].some((k) => changes[k] !== undefined && next[k] !== vm[k]);
  if (cpuChanged && st.status.running && vm.engine === 'qemu') {
    await runner('POST', `/api/vms/${vm.id}/cpu-limit`, { cap: next.cpuCap || 100, priority: next.cpuPriority || 'normal' });
  }
  if (next.diskGB < vm.diskGB) throw bad('Disks can only grow, not shrink');
  if (next.diskGB > vm.diskGB && vm.template) throw bad('Convert the template back to a VM to grow its disk');
  if (next.diskGB > vm.diskGB && vm.engine === 'qemu') await runner('POST', `/api/vms/${vm.id}/resize`, { diskGB: next.diskGB });
  Object.assign(vm, next);
  saveDb();
  res.json({ ...(await withStatus(vm)), ...(live?.changed ? { sharesLive: live } : {}) });
}));

// ---------- extra disks ----------
function qemuVmFor(req, { template = false } = {}) {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (vm.engine !== 'qemu') throw bad('This works for QEMU VMs (Linux, Windows, other), not macOS VMs', 400);
  if (vm.template && !template) throw bad('Convert the template back to a VM first', 409);
  return vm;
}

app.post('/api/vms/:id/disks', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const disks = vm.disks || [];
  const diskId = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8'].find((x) => !disks.some((d) => d.id === x));
  if (!diskId) throw bad('A VM can have up to 8 extra disks', 409);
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
  const r = await runner('POST', `/api/vms/${vm.id}/disks`, { diskId, sizeGB, source }, LONG);
  vm.disks = [...disks, { id: diskId, sizeGB: r.sizeGB || sizeGB, ...(b.source ? { source: b.source } : {}), addedAt: new Date().toISOString() }];
  saveDb();
  res.json(await withStatus(vm));
}));

app.patch('/api/vms/:id/disks/:diskId', wrap(async (req, res) => {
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

app.delete('/api/vms/:id/disks/:diskId', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  if (!(vm.disks || []).some((x) => x.id === req.params.diskId)) throw bad('No such disk', 404);
  if (db.vms.some((v) => v.baseTemplate === vm.id)) throw bad('Linked VMs depend on this VM\'s disks', 409);
  await runner('DELETE', `/api/vms/${vm.id}/disks/${req.params.diskId}`);
  audit(req, 'disk-delete', vm, { disk: req.params.diskId });
  vm.disks = vm.disks.filter((x) => x.id !== req.params.diskId);
  saveDb();
  res.json(await withStatus(vm));
}));

// ---------- pause / resume / suspend ----------
app.post('/api/vms/:id/:action', actionOf('pause', 'resume', 'suspend'), wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const a = req.params.action;
  const r = await runner('POST', `/api/vms/${vm.id}/${a}`, {}, a === 'suspend' ? 6 * 60e3 : undefined);
  vm.lastAction = { action: a, at: new Date().toISOString() };
  saveDb();
  res.json({ ...(await withStatus(vm)), ...(a === 'suspend' ? { savedBytes: r.bytes } : {}) });
}));

app.delete('/api/vms/:id/suspend', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  await runner('DELETE', `/api/vms/${vm.id}/suspend`);
  vm.lastAction = { action: 'discard-state', at: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
}));

app.delete('/api/vms/:id', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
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
    const { status, ...entry } = vm;
    const r = await runner('POST', `/api/vms/${vm.id}/trash`, { engine: vm.engine, entry }, LONG);
    const deletedAt = Date.parse(r?.trash?.deletedAt || '') || Date.now();
    audit(req, 'delete', vm, { trash: r?.trash?.key || null, restorableUntil: new Date(deletedAt + 7 * 86400000).toISOString() });
  }
  db.vms = db.vms.filter((v) => v.id !== vm.id);
  saveDb();
  res.json({ ok: true, permanent });
}));

// ---------- Recently deleted (the runner keeps deleted VMs for 7 days) ----------
const TRASH_KEY_RE = /^[a-z0-9]{4,32}-\d{13}$/;
const trashItem = (key, list) => list.items.find((i) => i.key === key);
// a linked clone's disk only has its changes: without its template's disk it is lost
function refuseIfNeededInTrash(templateId, list) {
  const need = (list.items || []).filter((i) => i.entry?.baseTemplate === templateId);
  if (need.length) throw bad(`Machines in Recently deleted are linked to this template: ${need.map((i) => i.name || i.id).join(', ')}. They can't be restored without it, so delete them permanently first.`, 409);
}
app.get('/api/trash', wrap(async (req, res) => {
  const t = await runner('GET', '/api/trash');
  res.json({ ...t, items: t.items.map(({ entry, ...i }) => ({ ...i, os: entry?.os || null, engine: entry?.engine || null })) });
}));
app.post('/api/trash/:key/restore', wrap(async (req, res) => {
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
  vm.restoredAt = new Date().toISOString();
  db.vms.push(vm);
  saveDb();
  audit(req, 'restore-from-trash', vm, { trash: req.params.key });
  res.json(await withStatus(vm));
}));
app.delete('/api/trash/:key', wrap(async (req, res) => {
  if (!TRASH_KEY_RE.test(req.params.key)) throw bad('not found', 404);
  const list = await runner('GET', '/api/trash');
  const item = trashItem(req.params.key, list);
  if (item?.entry?.template) refuseIfNeededInTrash(item.id, list);
  const r = await runner('DELETE', `/api/trash/${req.params.key}`);
  audit(req, 'delete-permanent', { id: r.id, name: r.name }, { from: 'Recently deleted' });
  res.json({ ok: true });
}));
app.delete('/api/trash', wrap(async (req, res) => {
  const t = await runner('GET', '/api/trash');
  const errors = [];
  let erased = 0;
  for (const it of t.items) {
    try {
      await runner('DELETE', `/api/trash/${it.key}`);
      audit(req, 'delete-permanent', { id: it.id, name: it.name }, { from: 'Empty Recently deleted' });
      erased++;
    } catch (e) {
      errors.push(`${it.name || it.id}: ${e.message}`);
    }
  }
  res.json({ ok: !errors.length, erased, errors });
}));

app.post('/api/vms/:id/:action', actionOf('start', 'stop', 'kill', 'reset'), wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const a = req.params.action;
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (vm.template && a === 'start') throw bad('Templates can\'t be started. Deploy a VM from it instead.', 409);
  if (a === 'start') {
    if (vm.exportJob?.state === 'running') throw bad('The VM is being exported. Wait for the export to finish before starting it.', 409);
    await refreshLibrary();
    if (vm.iso && library.known && !inLibrary(vm.iso)) throw bad(`ISO ${vm.iso} no longer exists; detach it in settings`);
    const fetchingDrivers = vm.iso && vm.bootFromCd !== false ? await ensureVirtioDrivers(vm) : false;
    let started;
    try {
      started = await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
    } catch (e) {
      // locked is not a failure: the page asks for the password and starts the VM again
      if (e.status === 423) delete vm.startError; else vm.startError = e.message;
      saveDb();
      throw e;
    }
    delete vm.startError;
    res.locals.startInfo = { usbCapture: !!started?.usbCapture, warning: (fetchingDrivers ? VIRTIO_WAIT : started?.warning) || null };
  } else if (a === 'stop' || a === 'kill') {
    await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: a === 'kill' });
  } else {
    await runner('POST', `/api/vms/${vm.id}/reset?engine=${vm.engine}`, {});
  }
  vm.lastAction = { action: a, at: new Date().toISOString() };
  saveDb();
  res.json({ ...(await withStatus(vm)), ...(res.locals.startInfo ? { start: res.locals.startInfo } : {}) });
}));

app.get('/api/vms/:id/log', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  res.json(await runner('GET', `/api/vms/${vm.id}/log?engine=${vm.engine}`));
}));

// console credentials (Tart's VNC server is password-protected)
// ---------- who sets the VM's screen size when several consoles are open ----------
const sizeOwners = new SizeOwners();
/** A short name for a console in the "size set by …" note: its device, from the browser. */
function consoleLabel(req) {
  const ua = String(req.headers['user-agent'] || '');
  return /iPhone/.test(ua) ? 'an iPhone' : /iPad/.test(ua) ? 'an iPad' : /Android/.test(ua) ? 'an Android device' : /Macintosh/.test(ua) ? 'a Mac' : /Windows/.test(ua) ? 'a Windows PC' : 'another device';
}
app.get('/api/vms/:id/console-size', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('VM not found', 404);
  res.json(sizeOwners.state(vm.id, String(req.query.client || '')));
}));
app.post('/api/vms/:id/console-size', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('VM not found', 404);
  const client = String(req.body?.client || '');
  if (!sizeOwners.adminClient(vm.id, client)) throw bad('This console isn\'t connected', 409);
  sizeOwners.take(vm.id, client);
  res.json(sizeOwners.state(vm.id, client));
}));
app.get('/api/share/:token/console-size', shareRoute(async (req, res, vm) => {
  res.json(sizeOwners.state(vm.id, String(req.query.client || '')));
}));
app.post('/api/share/:token/console-size', shareRoute(async (req, res, vm, share) => {
  const client = String(req.body?.client || '');
  if (share.perm === 'view') return res.status(403).json({ error: 'A view-only link can\'t change the screen size.' });
  if (!sizeOwners.shareClient(vm.id, client, share.id)) throw bad('This console isn\'t connected', 409);
  if (!sizeOwners.take(vm.id, client)) return res.status(409).json({ error: 'The machine\'s owner is setting the screen size.', ...sizeOwners.state(vm.id, client) });
  res.json(sizeOwners.state(vm.id, client));
}));

app.get('/api/vms/:id/console', wrap(async (req, res) => {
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
    ready: !!st.consoleReady, password, name: vm.name, engine: vm.engine, os: vm.os, arch: vm.arch || null,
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

// ---------- image library ----------
async function listIsos() {
  const lib = await refreshLibrary({ strict: true });
  return {
    ...lib,
    isos: lib.isos.map((i) => ({
      ...i,
      usedBy: db.vms.filter((v) => v.iso === i.name || v.extraIso === i.name || (v.pending && v.sourceImage === i.name)).map((v) => v.name),
    })),
  };
}

app.get('/api/isos', wrap(async (req, res) => {
  const { known, ...lib } = await listIsos();
  res.json(lib);
}));

function cleanName(name) {
  const n = String(name || '').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '');
  if (!LIB_RE.test(n)) throw bad('File name must end in .iso, .img, .qcow2, .vmdk, .vdi, .vhdx, .raw or .ova');
  return n;
}

app.post('/api/isos/download', wrap(async (req, res) => {
  const { url, filename, catalogId } = req.body || {};
  let target = { url, filename };
  if (catalogId) {
    const entry = CATALOG.find((c) => c.id === catalogId);
    if (!entry) throw bad('unknown catalog entry');
    target = await resolveEntry(entry);
  }
  if (!/^https?:\/\//i.test(String(target.url || ''))) throw bad('Only http(s) URLs are supported');
  const name = cleanName(target.filename || new URL(target.url).pathname.split('/').pop());
  res.json(await runner('POST', '/api/isos/download', { url: target.url, name }));
}));

app.delete('/api/isos/downloads/:id', wrap(async (req, res) => {
  if (!/^[a-f0-9]{1,16}$/.test(req.params.id)) throw bad('bad download id');
  res.json(await runner('DELETE', `/api/isos/downloads/${req.params.id}`));
}));

app.get('/api/isos/:name/download', wrap(async (req, res) => {
  const name = String(req.params.name);
  if (!LIB_RE.test(name) || name.startsWith('.')) throw bad('bad file name');
  await runnerStream('GET', `/api/isos/${encodeURIComponent(name)}/download`, null, res);
}));

// ---------- storage locations ----------
app.get('/api/storage', wrap(async (req, res) => res.json(await runner('GET', '/api/storage'))));
app.put('/api/storage', wrap(async (req, res) => {
  const b = req.body || {};
  const body = {};
  if (b.vmsDir !== undefined) body.vmsDir = cleanLocation(b.vmsDir);
  if (b.isoDir !== undefined) body.isoDir = cleanLocation(b.isoDir);
  if (body.isoDir !== undefined && b.moveIsos) {
    if (db.vms.some((v) => v.pending && v.pending.stage !== 'error')) throw bad('Wait for machines that are being set up to finish first', 409);
    body.moveIsos = true;
  }
  res.json(await runner('PUT', '/api/storage', body, LONG));
}));
app.post('/api/storage/check', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/storage/check', { path: cleanLocation(req.body?.path) || '' }));
}));

// ---------- move a VM to another folder or drive ----------
app.post('/api/vms/:id/move', wrap(async (req, res) => {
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
app.post('/api/vms/:id/compact', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const r = await runner('POST', `/api/vms/${vm.id}/compact`, {}, LONG);
  res.json({ ...(await withStatus(vm)), compact: r });
}));

// ---------- folder browser for the 📁 Browse buttons (lists folders on the host) ----------
app.get('/api/fs/list', wrap(async (req, res) => {
  const q = new URLSearchParams();
  for (const k of ['path', 'files', 'hidden', 'ext']) if (typeof req.query[k] === 'string') q.set(k, req.query[k]);
  res.json(await runner('GET', `/api/fs/list?${q}`));
}));
app.post('/api/fs/mkdir', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/fs/mkdir', { parent: String(req.body?.parent || ''), name: String(req.body?.name || '') }));
}));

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

app.post('/api/vms/:id/migrate', wrap(async (req, res) => {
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
app.post('/api/migrations/incoming', wrap(async (req, res) => {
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

app.post('/api/migrations/:id/finish', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm || vm.pending?.stage !== 'migrating') throw bad('No migration of this VM is waiting here', 404);
  await runner('POST', `/api/vms/${vm.id}/incoming/finish`, {});
  delete vm.pending;
  vm.migratedIn = { ...(vm.migratedIn || {}), finishedAt: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
}));

app.post('/api/migrations/:id/abort', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm || vm.pending?.stage !== 'migrating') throw bad('No migration of this VM is waiting here', 404);
  await runner('POST', `/api/vms/${vm.id}/incoming/abort`, {});
  db.vms = db.vms.filter((v) => v.id !== vm.id);
  saveDb();
  res.json({ ok: true });
}));

// ---------- encryption (QEMU VMs: disks + TPM, password to unlock) ----------
const pwOf = (v) => (typeof v === 'string' ? v : '');
app.post('/api/vms/:id/unlock', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  await runner('POST', `/api/vms/${vm.id}/unlock`, { password: pwOf(req.body?.password) });
  res.json(await withStatus(vm));
}));
app.post('/api/vms/:id/lock', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  await runner('POST', `/api/vms/${vm.id}/lock`, {});
  res.json(await withStatus(vm));
}));
app.post('/api/vms/:id/encrypt', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const password = pwOf(req.body?.password);
  if (password.length < 8) throw bad('The password must be at least 8 characters');
  if (password !== pwOf(req.body?.confirm)) throw bad("The passwords don't match");
  await runner('POST', `/api/vms/${vm.id}/encrypt`, { password }, LONG);
  audit(req, 'encrypt', vm);
  // the disks were rewritten as full copies: a linked clone no longer needs its template
  if (vm.baseTemplate) vm.baseTemplate = null;
  vm.encrypted = true;
  saveDb();
  res.json(await withStatus(vm));
}));
app.post('/api/vms/:id/decrypt', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  await runner('POST', `/api/vms/${vm.id}/decrypt`, { password: pwOf(req.body?.password) || null }, LONG);
  audit(req, 'decrypt', vm);
  vm.encrypted = false;
  saveDb();
  res.json(await withStatus(vm));
}));
app.post('/api/vms/:id/password', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const b = req.body || {};
  if (pwOf(b.newPassword).length < 8) throw bad('The new password must be at least 8 characters');
  if (pwOf(b.newPassword) !== pwOf(b.confirm)) throw bad("The new passwords don't match");
  await runner('POST', `/api/vms/${vm.id}/password`, { oldPassword: pwOf(b.oldPassword), newPassword: pwOf(b.newPassword) }, LONG);
  audit(req, 'password-change', vm);
  res.json(await withStatus(vm));
}));

// ---------- network cable ----------
app.post('/api/vms/:id/cable', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  await runner('POST', `/api/vms/${vm.id}/link`, { up: req.body?.connected !== false });
  res.json(await withStatus(vm));
}));

// ---------- appliances (.ova): export and import ----------
app.post('/api/vms/:id/export', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  if (vm.exportJob?.state === 'running') throw bad('This VM is already being exported', 409);
  const st = await withStatus(vm);
  if (st.status.running || st.status.suspended) throw bad('Shut the VM down before you export it', 409);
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

app.get('/api/appliances/inspect', wrap(async (req, res) => {
  const name = cleanName(req.query.name);
  res.json(await runner('GET', `/api/appliances/inspect?name=${encodeURIComponent(name)}`, null, 60000));
}));

app.post('/api/appliances/import', wrap(async (req, res) => {
  const b = req.body || {};
  const file = cleanName(b.name);
  if (!/\.ova$/i.test(file)) throw bad('Pick an .ova file from the image library');
  const location = cleanLocation(b.location);
  const info = await runner('GET', `/api/appliances/inspect?name=${encodeURIComponent(file)}`, null, 60000);
  const os = ['linux', 'windows', 'other'].includes(info.os) ? info.os : 'other';
  const name = String(b.vmName || info.name || file.replace(/\.ova$/i, '')).replace(/[^\w .\-()]+/g, '_').trim().slice(0, 64) || 'Imported VM';
  const base = { ...(PROFILES[os] || PROFILES.other), os, bootFromCd: false, portForwards: [] };
  const vm = validateVm({
    name, arch: info.arch, firmware: info.firmware, tpm: info.tpm,
    cpus: b.cpus ?? info.cpus, memoryMB: b.memoryMB ?? info.memoryMB, diskGB: Math.min(4096, Math.max(1, info.disks?.[0]?.sizeGB || 1)),
    notes: info.notes ? String(info.notes).slice(0, 10000) : undefined,
  }, base);
  // VirtualBox and VMware guests have drivers for these, not for VirtIO (Windows)
  if (os === 'windows') Object.assign(vm, { diskBus: 'nvme', nic: 'e1000e' });
  Object.assign(vm, { engine: 'qemu', id: crypto.randomBytes(4).toString('hex'), createdAt: new Date().toISOString(), importedFrom: file, pending: { stage: 'importing' } });
  db.vms.push(vm);
  saveDb();
  provision(vm, { appliance: file, location, start: !!b.start });
  res.json(await withStatus(vm));
}));

// raw streaming upload: PUT /api/isos/upload?name=foo.iso  (body = file bytes)
// ---------- guest integration: files in and out of a running VM, shared folders ----------
function qemuVm(req) {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.engine !== 'qemu') throw bad('File transfer works with QEMU VMs (Linux, Windows). For macOS VMs use a shared folder.');
  return vm;
}

/** Stream a request body to the runner and/or a runner response back (uploads, downloads). */
function runnerStream(method, p, req, res) {
  return new Promise((resolve) => {
    const up = http.request(new URL(RUNNER_URL + p), {
      method,
      headers: {
        authorization: `Bearer ${RUNNER_TOKEN}`,
        ...(req ? { 'content-type': 'application/octet-stream' } : {}),
        ...(req?.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
      },
    }, (r) => {
      res.status(r.statusCode === 401 ? 502 : r.statusCode);
      for (const h of ['content-type', 'content-disposition', 'cache-control']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      r.pipe(res);
      r.on('end', resolve);
      r.on('error', resolve);
    });
    up.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: `Cannot reach the VM runner at ${RUNNER_URL}` });
      else res.destroy();
      resolve();
    });
    res.on('close', () => up.destroy());
    if (req) req.pipe(up);
    else up.end();
  });
}

app.get('/api/vms/:id/guest', wrap(async (req, res) => {
  const vm = qemuVm(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/guest`, null, 30000));
}));
app.get('/api/vms/:id/files', wrap(async (req, res) => {
  const vm = qemuVm(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/files?path=${encodeURIComponent(req.query.path || '')}`, null, 60000));
}));
app.put('/api/vms/:id/files', wrap(async (req, res) => {
  const vm = qemuVm(req);
  const q = new URLSearchParams({ dir: String(req.query.dir || ''), name: String(req.query.name || 'file') });
  await runnerStream('PUT', `/api/vms/${vm.id}/files?${q}`, req, res);
}));
app.get('/api/vms/:id/files/download', wrap(async (req, res) => {
  const vm = qemuVm(req);
  await runnerStream('GET', `/api/vms/${vm.id}/files/download?path=${encodeURIComponent(req.query.path || '')}`, null, res);
}));
app.post('/api/vms/:id/shares/:tag/mount', wrap(async (req, res) => {
  const vm = qemuVm(req);
  const sh = (vm.shares || []).find((x) => x.tag === req.params.tag);
  if (!sh) throw bad('no such shared folder', 404);
  const mountpoint = String(req.body?.mountpoint || `/mnt/${sh.tag}`);
  res.json(await runner('POST', `/api/vms/${vm.id}/shares/mount`, { tag: sh.tag, mountpoint, readonly: sh.readonly }, 60000));
}));
// Remote Desktop (Windows): status, turning it on in Windows, and a .rdp file for this Mac
app.get('/api/vms/:id/rdp', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  res.json({ enabled: !!vm.rdp?.enabled, port: vm.rdp?.enabled ? vm.rdp.port : null, lan: !!vm.rdp?.lan, ...(await runner('GET', `/api/vms/${vm.id}/rdp`, null, 30000)) });
}));
// a one-time ticket for the browser's Remote Desktop: the Windows password goes in this body,
// never in a URL, and the runner keeps it in memory for a minute at most. Never logged.
app.post('/api/vms/:id/rdp/ticket', wrap(async (req, res) => {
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
app.get('/api/vms/:id/rdp/saved', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  const r = await runner('GET', `/api/vms/${vm.id}/rdp/saved`);
  res.json({ available: !!r.available, username: typeof r.username === 'string' ? r.username : null });
}));
app.delete('/api/vms/:id/rdp/saved', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (req.viaToken) throw bad('The saved Remote Desktop password is removed from a signed-in browser', 403);
  await runner('DELETE', `/api/vms/${vm.id}/rdp/saved`);
  audit(req, 'rdp-forget', vm, {});
  res.json({ ok: true });
}));
app.post('/api/vms/:id/rdp/enable', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows') throw bad('Remote Desktop is for Windows VMs');
  const r = await runner('POST', `/api/vms/${vm.id}/rdp/enable`, {}, 90000);
  audit(req, 'rdp-enable', vm, { edition: r.edition });
  res.json(r);
}));
// "Allow Remote Desktop from my network": the VM's forward also listens on the Mac's LAN address,
// so RDP apps on other devices can connect. Off by default; Windows' password and NLA are then the
// only protection. Signed-in browser only, audited, and closed at once on a running VM.
app.post('/api/vms/:id/rdp/lan', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows' || !vm.rdp?.enabled) throw bad('Turn on Remote Desktop for this VM first', 409);
  if (req.viaToken) throw bad('Remote Desktop from your network is changed from a signed-in browser', 403);
  if (typeof req.body?.on !== 'boolean') throw bad('on must be true or false');
  const on = req.body.on;
  vm.rdp = on ? { ...vm.rdp, lan: true } : { enabled: true, port: vm.rdp.port };
  saveDb();
  let r = { live: false, address: null };
  try {
    r = await runner('POST', `/api/vms/${vm.id}/rdp/lan`, { on });
  } catch (e) {
    audit(req, on ? 'rdp-lan-on' : 'rdp-lan-off', vm, { port: vm.rdp.port, error: e.message.slice(0, 200) });
    throw e;
  }
  audit(req, on ? 'rdp-lan-on' : 'rdp-lan-off', vm, { port: vm.rdp.port, address: r.address || null, live: !!r.live });
  res.json({ lan: on, port: vm.rdp.port, address: r.address || null, live: !!r.live });
}));
app.get('/api/vms/:id/rdp/file', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (!vm.rdp?.enabled) throw bad('Turn on Remote Desktop for this VM first');
  const user = String(req.query.user || vm.localAccount?.name || '').replace(/[^\w.\-@\\ ]/g, '').slice(0, 64);
  const { file } = await runner('GET', `/api/rdp-file?port=${vm.rdp.port}&user=${encodeURIComponent(user)}`);
  res.setHeader('content-type', 'application/x-rdp');
  res.setHeader('content-disposition', `attachment; filename="${vm.name.replace(/[^\w.\-]+/g, '_')}.rdp"`);
  res.send(file);
}));
// Windows 3D driver (viogpu3d), installed through the guest agent
app.get('/api/vms/:id/gpu-driver', wrap(async (req, res) => {
  const vm = qemuVm(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/gpu-driver`, null, 60000));
}));
app.post('/api/vms/:id/gpu-driver', wrap(async (req, res) => {
  const vm = qemuVm(req);
  if (vm.os !== 'windows' || !['vulkan', 'neptune'].includes(vm.gpu3d)) throw bad('Turn on 3D (Vulkan or Neptune) for this Windows VM first');
  res.json(await runner('POST', `/api/vms/${vm.id}/gpu-driver`, { mode: vm.gpu3d, reboot: !!req.body?.reboot }, 600000));
}));

// USB passthrough
app.get('/api/usb/devices', wrap(async (req, res) => res.json(await runner('GET', '/api/usb/devices', null, 15000))));
app.get('/api/vms/:id/usb', wrap(async (req, res) => {
  const vm = qemuVm(req);
  res.json(await runner('GET', `/api/vms/${vm.id}/usb`));
}));
app.post('/api/vms/:id/usb/:action', actionOf('attach', 'detach'), wrap(async (req, res) => {
  const vm = qemuVm(req);
  const b = req.body || {};
  const body = req.params.action === 'attach'
    ? { vendorId: String(b.vendorId || '').toLowerCase(), productId: String(b.productId || '').toLowerCase(),
        bus: Number.isInteger(b.bus) ? b.bus : undefined, addr: Number.isInteger(b.addr) ? b.addr : undefined }
    : { id: String(b.id || '') };
  res.json(await runner('POST', `/api/vms/${vm.id}/usb/${req.params.action}`, body, 30000));
}));
app.post('/api/shares/check', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/shares/check', { path: String(req.body?.path || '') }));
}));

app.put('/api/isos/upload', wrap(async (req, res) => {
  const name = cleanName(req.query.name);
  await runnerStream('PUT', `/api/isos/upload?name=${encodeURIComponent(name)}`, req, res);
}));

app.delete('/api/isos/:name', wrap(async (req, res) => {
  const name = cleanName(req.params.name);
  const users = db.vms.filter((v) => v.iso === name || v.extraIso === name || (v.pending && v.sourceImage === name));
  if (users.length) throw bad(`In use by: ${users.map((v) => v.name).join(', ')}`, 409);
  res.json(await runner('DELETE', `/api/isos/${encodeURIComponent(name)}`));
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  res.status(err.status || err.statusCode || 500).json({ error: err.type === 'entity.parse.failed' ? 'invalid JSON' : 'server error' });
});

// ---------- static frontend ----------
app.use('/vendor/novnc', express.static(path.join(__dirname, '..', 'node_modules', '@novnc', 'novnc')));
app.use('/vendor/guacamole', express.static(path.join(__dirname, '..', 'node_modules', 'guacamole-common-js', 'dist', 'esm')));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- console WebSocket proxy: browser <-> web app <-> runner <-> VM VNC ----------
const TLS = tlsOptions({ dataDir: DATA_DIR });
const server = TLS ? https.createServer({ cert: TLS.cert, key: TLS.key }, app) : http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
// the runner token goes in a header, not the URL, so it can't end up in a log line
const RUNNER_WS = { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } };
server.on('upgrade', (req, socket, head) => {
  const sm = req.url.match(/^\/ws\/share\/([\w-]{43})(\/audio)?(?:\?|$)/);
  if (sm) return shareUpgrade(req, socket, head, sm[1], sm[2] ? 'audio' : 'vnc');
  const sr = req.url.match(/^\/ws\/share\/([\w-]{43})\/rdp(?:\?|$)/);
  if (sr) return shareRdpUpgrade(req, socket, head, sr[1]);
  const m = req.url.match(/^\/ws\/(console|audio|rdp)\/([a-z0-9]+)/);
  const vm = m && findVm(m[2]);
  if (!vm || !validSession(req) || !sameOrigin(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  if (m[1] === 'rdp') return rdpUpgrade(req, socket, head, vm);
  wss.handleUpgrade(req, socket, head, (client) => {
    const params = new URL(req.url, 'http://x').searchParams;
    const head = Math.max(0, Math.min(3, parseInt(params.get('head'), 10) || 0));
    // the main screen's console takes part in "who sets the VM's size"
    const sizeClient = m[1] === 'console' && head === 0 && CLIENT_RE.test(params.get('client') || '') ? params.get('client') : null;
    if (sizeClient) {
      sizeOwners.join(vm.id, sizeClient, { kind: 'admin', label: consoleLabel(req) });
      client.on('close', () => sizeOwners.leave(vm.id, sizeClient));
    }
    const upstreamUrl = RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/${m[1] === 'audio' ? 'audio' : 'vnc'}?engine=${vm.engine}&head=${head}`;
    const upstream = new WebSocket(upstreamUrl, RUNNER_WS);
    const pending = [];
    upstream.on('open', () => { pending.forEach((d) => upstream.send(d)); pending.length = 0; });
    upstream.on('message', (d, isBinary) => client.readyState === 1 && client.send(d, { binary: isBinary }));
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.close(1011, `${m[1]} unavailable`));
    client.on('message', (d) => (upstream.readyState === 1 ? upstream.send(d) : pending.push(d)));
    client.on('close', () => upstream.close());
  });
});

// Remote Desktop in the browser (the owner's; share links use shareRdpUpgrade): text frames relayed to the runner's tunnel,
// which talks to guacd. The ticket was made by POST /api/vms/:id/rdp/ticket a moment before.
function rdpUpgrade(req, socket, head, vm) {
  const ticket = new URL(req.url, 'http://x').searchParams.get('ticket') || '';
  if (!/^[\w-]{32}$/.test(ticket)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (client) => {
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
function shareUpgrade(req, socket, head, token, kind = 'vnc') {
  const r = shareFor(req, token);
  if (r.error || !sameOrigin(req)) {
    socket.write(`HTTP/1.1 ${r.status === 429 ? '429 Too Many Requests' : '401 Unauthorized'}\r\n\r\n`);
    return socket.destroy();
  }
  const { share, vm } = r;
  wss.handleUpgrade(req, socket, head, (client) => {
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
    const upstream = new WebSocket(RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/${kind}?engine=${vm.engine}&head=0`, RUNNER_WS);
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
function shareRdpUpgrade(req, socket, head, token) {
  const r = shareFor(req, token);
  const ticket = new URL(req.url, 'http://x').searchParams.get('ticket') || '';
  if (r.error || !sameOrigin(req) || !shareRdpAllowed(r.vm, r.share) || !/^[\w-]{32}$/.test(ticket)) {
    socket.write(`HTTP/1.1 ${r.status === 429 ? '429 Too Many Requests' : '401 Unauthorized'}\r\n\r\n`);
    return socket.destroy();
  }
  const { share, vm } = r;
  wss.handleUpgrade(req, socket, head, (client) => {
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

// On boot: finish interrupted provisioning and start VMs marked "autostart"
async function onBoot() {
  for (const vm of db.vms.filter((v) => v.pending && v.pending.stage !== 'error')) {
    vm.pending = { stage: 'error', error: 'Interrupted by a restart; delete this VM and try again' };
  }
  // Before 3.8.1 a failed first start was saved as a failed setup, which left the VM unusable.
  // Its disk was made, so let it be started again.
  for (const vm of db.vms.filter((v) => v.pending?.stage === 'error' && /^qemu-system-\S+ failed:/.test(v.pending.error || '')
    && fs.existsSync(path.join(DATA_DIR, 'vms', v.id, 'disk.qcow2')))) {
    vm.startError = vm.pending.error;
    delete vm.pending;
  }
  saveDb();
  const auto = db.vms.filter((v) => v.autostart && !v.pending);
  if (!auto.length) return;
  for (let i = 0; i < 60; i++) {
    try {
      await runner('GET', '/api/info');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  for (const vm of auto) {
    try {
      const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
      if (!st.running) {
        await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
        console.log(`autostart: started ${vm.name}`);
      }
    } catch (e) {
      console.error(`autostart: ${vm.name}: ${e.message}`);
    }
  }
}

server.listen(PORT, LISTEN_HOST, () => {
  onBoot();
  console.log(`StackMini web UI on ${TLS ? 'https' : 'http'}://${LISTEN_HOST}:${PORT}  (runner: ${RUNNER_URL})`);
  if (TLS) console.log(`HTTPS: ${TLS.source} certificate, SHA-256 fingerprint ${TLS.fingerprint}`);
  if (!RUNNER_TOKEN) console.warn('WARNING: RUNNER_TOKEN is not set; the runner will reject requests.');
});
