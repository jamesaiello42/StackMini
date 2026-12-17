import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { CATALOG, PROFILES, resolveEntry } from './catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const RUNNER_URL = (process.env.RUNNER_URL || 'http://host.docker.internal:7070').replace(/\/$/, '');
const RUNNER_TOKEN = process.env.RUNNER_TOKEN || '';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ISO_DIR = path.join(DATA_DIR, 'isos');
const DB_FILE = path.join(DATA_DIR, 'vms.json');

fs.mkdirSync(ISO_DIR, { recursive: true });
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
  console.log(`No ADMIN_PASSWORD set. Log in as "${ADMIN_USER}" with: ${ADMIN_PASSWORD}  (stored in ${DATA_DIR}/.admin-password)`);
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
function saveDb() {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
const findVm = (id) => db.vms.find((v) => v.id === id);

// ---------- runner client ----------
async function runner(method, p, body) {
  let res;
  try {
    res = await fetch(RUNNER_URL + p, {
      method,
      headers: { authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === 'GET' ? 5000 : 120000),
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

function specFor(vm) {
  const { id, name, engine, os, arch, cpus, memoryMB, diskGB, iso, extraIso, firmware, tpm, nic, display,
    diskBus, cdBus, portForwards, bootFromCd, tart } = vm;
  return { id, name, engine, os, arch, cpus, memoryMB, diskGB, firmware, tpm, nic, display, diskBus, cdBus,
    portForwards, bootFromCd, tart,
    iso: iso ? `isos/${iso}` : null, extraIso: extraIso ? `isos/${extraIso}` : null };
}

// ---------- auth ----------
function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
function makeSession() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const v = `${ADMIN_USER}.${exp}`;
  return `${v}.${sign(v)}`;
}
function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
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
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
app.use('/api', express.json({ limit: '1mb' }));

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(req.method, req.path, e.message);
  res.status(e.status || 500).json({ error: e.message });
});
function bad(msg, status = 400) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

app.post('/api/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASSWORD)) {
    await new Promise((r) => setTimeout(r, 800));
    throw bad('Wrong username or password', 401);
  }
  res.cookie('vmm_session', makeSession(), { httpOnly: true, sameSite: 'strict', maxAge: 7 * 24 * 3600 * 1000,
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https' });
  res.json({ ok: true, user: ADMIN_USER });
}));
app.post('/api/logout', (req, res) => {
  res.clearCookie('vmm_session');
  res.json({ ok: true });
});

// everything below requires a session; state-changing calls also need a custom header (CSRF guard)
app.use('/api', (req, res, next) => {
  if (!validSession(req)) return res.status(401).json({ error: 'login required' });
  if (req.method !== 'GET' && req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  next();
});

app.get('/api/me', (req, res) => res.json({ user: ADMIN_USER }));

app.get('/api/host', wrap(async (req, res) => {
  try {
    res.json({ connected: true, runnerUrl: RUNNER_URL, ...(await runner('GET', '/api/info')) });
  } catch (e) {
    res.json({ connected: false, runnerUrl: RUNNER_URL, error: e.message });
  }
}));

app.get('/api/catalog', (req, res) => {
  res.json({ profiles: PROFILES, catalog: CATALOG.map(({ resolve, ...rest }) => ({ ...rest, auto: !!(resolve || rest.url) })) });
});

// ---------- VMs ----------
const NAME_RE = /^[\w .\-()]{1,64}$/;
const ISO_RE = /^[\w.\-]+\.(iso|img)$/i;

function validateVm(input, existing = {}) {
  const vm = { ...existing };
  const str = (k, re) => {
    if (input[k] === undefined) return;
    if (input[k] === null || input[k] === '') { vm[k] = null; return; }
    if (typeof input[k] !== 'string' || (re && !re.test(input[k]))) throw bad(`invalid ${k}`);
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
  oneOf('nic', ['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'usb-net']);
  oneOf('display', ['virtio', 'ramfb', 'std']);
  oneOf('diskBus', ['virtio', 'nvme']);
  oneOf('cdBus', ['scsi', 'usb', 'ide']);
  if (input.tpm !== undefined) vm.tpm = !!input.tpm;
  if (input.bootFromCd !== undefined) vm.bootFromCd = !!input.bootFromCd;
  if (input.notes !== undefined) vm.notes = String(input.notes).slice(0, 2000);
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
  if (!vm.name) throw bad('name is required');
  if (vm.os === 'macos') vm.engine = 'tart';
  if (vm.engine === 'tart') { vm.arch = 'aarch64'; vm.os = 'macos'; }
  for (const k of ['iso', 'extraIso']) {
    if (vm[k] && !fs.existsSync(path.join(ISO_DIR, vm[k]))) throw bad(`ISO not found: ${vm[k]}`);
  }
  return vm;
}

async function withStatus(vm) {
  try {
    const st = await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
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
  const os = req.body?.os || 'linux';
  const base = { ...(PROFILES[os] || PROFILES.other), os, bootFromCd: true, portForwards: [] };
  const vm = validateVm(req.body || {}, base);
  vm.arch = vm.arch || 'aarch64';
  vm.id = crypto.randomBytes(4).toString('hex');
  vm.createdAt = new Date().toISOString();
  await runner('POST', `/api/vms/${vm.id}/prepare`, specFor(vm));
  db.vms.push(vm);
  saveDb();
  res.json(await withStatus(vm));
}));

app.patch('/api/vms/:id', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const { engine, arch, os, ...changes } = req.body || {};
  const next = validateVm(changes, vm);
  const hwChanged = ['cpus', 'memoryMB', 'diskGB', 'firmware', 'nic', 'display', 'diskBus', 'cdBus', 'tpm', 'portForwards']
    .some((k) => changes[k] !== undefined && JSON.stringify(changes[k]) !== JSON.stringify(vm[k]));
  const st = await withStatus(vm);
  if (hwChanged && st.status.running) throw bad('Stop the VM before changing its hardware', 409);
  if (next.diskGB < vm.diskGB) throw bad('Disks can only grow, not shrink');
  if (next.diskGB > vm.diskGB && vm.engine === 'qemu') await runner('POST', `/api/vms/${vm.id}/resize`, { diskGB: next.diskGB });
  Object.assign(vm, next);
  saveDb();
  res.json(await withStatus(vm));
}));

app.delete('/api/vms/:id', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  await runner('DELETE', `/api/vms/${vm.id}?engine=${vm.engine}`);
  db.vms = db.vms.filter((v) => v.id !== vm.id);
  saveDb();
  res.json({ ok: true });
}));

app.post('/api/vms/:id/:action(start|stop|kill|reset)', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  const a = req.params.action;
  if (a === 'start') {
    if (vm.iso && !fs.existsSync(path.join(ISO_DIR, vm.iso))) throw bad(`ISO ${vm.iso} no longer exists; detach it in settings`);
    await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
  } else if (a === 'stop' || a === 'kill') {
    await runner('POST', `/api/vms/${vm.id}/stop?engine=${vm.engine}`, { force: a === 'kill' });
  } else {
    await runner('POST', `/api/vms/${vm.id}/reset?engine=${vm.engine}`, {});
  }
  vm.lastAction = { action: a, at: new Date().toISOString() };
  saveDb();
  res.json(await withStatus(vm));
}));

app.get('/api/vms/:id/log', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  res.json(await runner('GET', `/api/vms/${vm.id}/log?engine=${vm.engine}`));
}));

// console credentials (Tart's VNC server is password-protected)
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
  res.json({ ready: !!st.consoleReady, password, name: vm.name });
}));

// ---------- ISO library ----------
const downloads = new Map();

function listIsos() {
  return fs.readdirSync(ISO_DIR).filter((f) => ISO_RE.test(f)).map((f) => {
    const st = fs.statSync(path.join(ISO_DIR, f));
    return { name: f, size: st.size, modified: st.mtime, usedBy: db.vms.filter((v) => v.iso === f || v.extraIso === f).map((v) => v.name) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

app.get('/api/isos', (req, res) => {
  res.json({
    isos: listIsos(),
    downloads: [...downloads.values()].map(({ controller, ...d }) => d),
  });
});

function cleanName(name) {
  const n = String(name || '').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '');
  if (!ISO_RE.test(n)) throw bad('File name must end in .iso or .img');
  return n;
}

function startDownload(url, filename) {
  if (!/^https?:\/\//i.test(url)) throw bad('Only http(s) URLs are supported');
  const name = cleanName(filename || new URL(url).pathname.split('/').pop());
  if (fs.existsSync(path.join(ISO_DIR, name))) throw bad(`${name} already exists`, 409);
  if ([...downloads.values()].some((d) => d.name === name && d.state === 'downloading')) throw bad('Already downloading', 409);
  const id = crypto.randomBytes(4).toString('hex');
  const controller = new AbortController();
  const d = { id, name, url, received: 0, total: 0, state: 'downloading', startedAt: Date.now(), controller };
  downloads.set(id, d);
  const part = path.join(ISO_DIR, `.${name}.part`);
  (async () => {
    try {
      const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      d.total = Number(res.headers.get('content-length')) || 0;
      const body = Readable.fromWeb(res.body);
      body.on('data', (c) => { d.received += c.length; });
      await pipeline(body, fs.createWriteStream(part));
      fs.renameSync(part, path.join(ISO_DIR, name));
      d.state = 'done';
    } catch (e) {
      d.state = controller.signal.aborted ? 'cancelled' : 'error';
      d.error = e.message;
      fs.rmSync(part, { force: true });
    }
    setTimeout(() => downloads.delete(id), 60_000);
  })();
  return d;
}

app.post('/api/isos/download', wrap(async (req, res) => {
  const { url, filename, catalogId } = req.body || {};
  let target = { url, filename };
  if (catalogId) {
    const entry = CATALOG.find((c) => c.id === catalogId);
    if (!entry) throw bad('unknown catalog entry');
    target = await resolveEntry(entry);
  }
  const { controller, ...d } = startDownload(target.url, target.filename);
  res.json(d);
}));

app.delete('/api/isos/downloads/:id', (req, res) => {
  const d = downloads.get(req.params.id);
  if (d && d.state === 'downloading') d.controller.abort();
  res.json({ ok: true });
});

// raw streaming upload: PUT /api/isos/upload?name=foo.iso  (body = file bytes)
app.put('/api/isos/upload', wrap(async (req, res) => {
  const name = cleanName(req.query.name);
  const dest = path.join(ISO_DIR, name);
  if (fs.existsSync(dest)) throw bad(`${name} already exists`, 409);
  const part = path.join(ISO_DIR, `.${name}.upload`);
  try {
    await pipeline(req, fs.createWriteStream(part));
    fs.renameSync(part, dest);
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  res.json({ ok: true, name });
}));

app.delete('/api/isos/:name', wrap(async (req, res) => {
  const name = cleanName(req.params.name);
  const users = db.vms.filter((v) => v.iso === name || v.extraIso === name);
  if (users.length) throw bad(`In use by: ${users.map((v) => v.name).join(', ')}`, 409);
  fs.rmSync(path.join(ISO_DIR, name), { force: true });
  res.json({ ok: true });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  res.status(err.status || err.statusCode || 500).json({ error: err.type === 'entity.parse.failed' ? 'invalid JSON' : 'server error' });
});

// ---------- static frontend ----------
app.use('/vendor/novnc', express.static(path.join(__dirname, '..', 'node_modules', '@novnc', 'novnc')));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- console WebSocket proxy: browser <-> web app <-> runner <-> VM VNC ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const m = req.url.match(/^\/ws\/console\/([a-z0-9]+)/);
  const vm = m && findVm(m[1]);
  const origin = req.headers.origin;
  const originOk = !origin || new URL(origin).host === req.headers.host;
  if (!vm || !validSession(req) || !originOk) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    const upstreamUrl = RUNNER_URL.replace(/^http/, 'ws') + `/api/vms/${vm.id}/vnc?engine=${vm.engine}&token=${encodeURIComponent(RUNNER_TOKEN)}`;
    const upstream = new WebSocket(upstreamUrl);
    const pending = [];
    upstream.on('open', () => { pending.forEach((d) => upstream.send(d)); pending.length = 0; });
    upstream.on('message', (d) => client.readyState === 1 && client.send(d));
    upstream.on('close', () => client.close());
    upstream.on('error', () => client.close(1011, 'console unavailable'));
    client.on('message', (d) => (upstream.readyState === 1 ? upstream.send(d) : pending.push(d)));
    client.on('close', () => upstream.close());
  });
});

server.listen(PORT, () => {
  console.log(`VM Manager web UI on http://0.0.0.0:${PORT}  (runner: ${RUNNER_URL})`);
  if (!RUNNER_TOKEN) console.warn('WARNING: RUNNER_TOKEN is not set; the runner will reject requests.');
});
