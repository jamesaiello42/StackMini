// StackMini web app: sign-in, sessions and API tokens, then the routes in the other files.
import express from 'express';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CATALOG, PROFILES, CLOUD_IMAGES } from './catalog.js';
import { LoginLimiter, minutesText, tlsOptions } from './security.js';
import { RateLimiter } from './shares.js';
import { DeviceCodes } from './devicelogin.js';
import { contentSecurityPolicy } from './csp.js';
import { writeWhole } from './whole-file.js';
import {
  DATA_DIR, RUNNER_URL, RUNNER_TOKEN, ADMIN_USER, db, saveDb, findVm, runner, isBusy, parseCookies,
  sameOrigin, wrap, bad, audit, deviceLoginOn, statusOf,
} from './core.js';
import { consoleRoutes, refuseUpgrade, consoleUpgrade, checkUpgrade, rdpUpgrade, shareUpgrade, shareRdpUpgrade } from './console.js';
import { libraryRoutes } from './library.js';
import { sandboxRoutes } from './sandbox.js';
import { trashRoutes } from './trash.js';
import { vmsRoutes, startVm } from './vms.js';
import { fakeInternetRoutes, startFakenetWatch } from './fake-internet.js';
import { checkTemplateRoutes } from './check-templates.js';
import { fileCheckRoutes } from './filechecks.js';
import { virusTotalRoutes } from './virustotal.js';
import { backupsRoutes } from './backups.js';
import { vmDisksRoutes } from './vm-disks.js';
import { alertsRoutes, startAlerts } from './alerts.js';
import { runCommandRoutes } from './run-command.js';
import { groupRoutes } from './group-actions.js';
import { savedCommandRoutes } from './saved-commands.js';
import { spaceRoutes } from './space.js';
import { updatesRoutes } from './os-updates.js';
import { appsRoutes } from './apps.js';
import { containersRoutes } from './containers.js';
import { publicApps } from './app-catalog.js';
import { MAX_APPS } from './app-rules.js';
import { startIdle } from './idle.js';
import { inOrder, pauseAfter } from './start-order.js';
import { historyRoutes, startHistory } from './history.js';
import { startPowerSchedule, powerRoutes } from './power.js';
import { startAutoSnapshots } from './auto-snapshots.js';
import { activityRoutes } from './activity.js';
import { healthRoutes, startHealth } from './health.js';
import { batteryRoutes, startBattery } from './battery.js';
import { startReboots } from './reboots.js';
import { metricsRoutes } from './metrics.js';
import { encryptionRoutes } from './encryption.js';
import { appliancesRoutes } from './appliances.js';
import { guestRoutes } from './guest.js';
import { shareGuestRoutes, shareOwnerRoutes } from './share-links.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '8080', 10);
// Address to listen on. In Docker leave it at 0.0.0.0 and use WEB_BIND in .env instead.
const LISTEN_HOST = process.env.LISTEN_HOST || '0.0.0.0';
const TOKENS_FILE = path.join(DATA_DIR, 'api-tokens.json');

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
const saveTokens = () => writeWhole(TOKENS_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
function tokenAuth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(vmm_[\w-]+)$/);
  if (!m) return null;
  const h = hashToken(m[1]);
  const t = tokens.find((x) => x.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
  if (t) {
    t.lastUsedAt = new Date().toISOString();
    clearTimeout(tokenAuth.saveTimer);
    tokenAuth.saveTimer = setTimeout(() => { try { saveTokens(); } catch (e) { console.error(`API tokens: ${e.message}`); } }, 5000);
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
// a file that is sent up goes on to the runner as it is, also a .json one that a script calls application/json
const UPLOAD = /^\/(isos\/upload|filechecks|(vms|share)\/[^/]+\/files)\/?$/;
app.use('/api', express.json({ limit: '1mb', type: (req) => !(req.method === 'PUT' && UPLOAD.test(req.path)) && !!req.is('application/json') }));
// Express 5 leaves req.body undefined when a request has no JSON body; handlers expect an object.
app.use('/api', (req, _res, next) => { if (req.body === undefined) req.body = {}; next(); });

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
  if (req.headers['x-vmm'] !== '1') return res.status(403).json({ error: 'missing x-vmm header' });
  res.clearCookie('vmm_session');
  res.json({ ok: true });
});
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
  res.on('close', () => { gone = true; }); // the request itself is "closed" as soon as its body was read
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

// guests of a share link have no session, so their routes come first
app.use(shareGuestRoutes);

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
    apps: publicApps(),
    maxApps: MAX_APPS,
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

app.use(shareOwnerRoutes);
app.use(libraryRoutes);
app.use(sandboxRoutes);
app.use(trashRoutes);
app.use(healthRoutes); // before the VM actions, which take any POST
app.use(vmsRoutes);
app.use(fakeInternetRoutes);
app.use(checkTemplateRoutes);
app.use(fileCheckRoutes);
app.use(virusTotalRoutes);
app.use(backupsRoutes);
app.use(vmDisksRoutes);
app.use(consoleRoutes);
app.use(alertsRoutes);
app.use(historyRoutes);
app.use(powerRoutes);
app.use(activityRoutes);
app.use(batteryRoutes);
app.use(metricsRoutes);
app.use(groupRoutes);
app.use(runCommandRoutes);
app.use(savedCommandRoutes);
app.use(spaceRoutes);
app.use(updatesRoutes);
app.use(appsRoutes);
app.use(containersRoutes);
app.use(encryptionRoutes);
app.use(appliancesRoutes);
app.use(guestRoutes);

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
server.requestTimeout = 0; // an upload of a big ISO or file takes longer than Node's 5 minutes
server.on('upgrade', (req, socket, head) => {
  const sm = req.url.match(/^\/ws\/share\/([\w-]{43})(\/audio)?(?:\?|$)/);
  if (sm) return shareUpgrade(req, socket, head, sm[1], sm[2] ? 'audio' : 'vnc');
  const sr = req.url.match(/^\/ws\/share\/([\w-]{43})\/rdp(?:\?|$)/);
  if (sr) return shareRdpUpgrade(req, socket, head, sr[1]);
  const fc = req.url.match(/^\/ws\/filecheck\/(fck[a-f0-9]{8})(?:\?|$)/);
  if (fc) return validSession(req) && sameOrigin(req) ? checkUpgrade(req, socket, head, fc[1]) : refuseUpgrade(socket, '401 Unauthorized');
  const m = req.url.match(/^\/ws\/(console|audio|rdp)\/([a-z0-9]+)/);
  const vm = m && findVm(m[2]);
  if (!vm || !validSession(req) || !sameOrigin(req)) return refuseUpgrade(socket, '401 Unauthorized');
  if (m[1] === 'rdp') return rdpUpgrade(req, socket, head, vm);
  consoleUpgrade(req, socket, head, vm, m[1]);
});

// On boot: finish interrupted provisioning and start VMs marked "autostart"
const START_TRIES = 24;
/** The runner can still be busy with a VM, or away, just after the Mac started. */
async function startWhenFree(vm) {
  for (let i = 1; ; i++) {
    try {
      return await startVm(vm);
    } catch (e) {
      if (i >= START_TRIES || !(isBusy(e) || e.status === 502)) throw e;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** The Mac works this out from its clock, which can be set a little meanwhile. */
const sameBoot = (a, b) => !!a && !!b && Math.abs(a - b) < 60_000;

async function onBoot() {
  for (const vm of db.vms) {
    // a move changes nothing about the VM itself, and the runner finishes it on its own
    if (vm.pending?.stage === 'moving') delete vm.pending;
    // nobody waits for this export any more; left as it was, it would keep the VM from starting for good
    if (vm.exportJob?.state === 'running') {
      vm.exportJob = { state: 'error', file: vm.exportJob.file, error: `StackMini restarted during the export. Look for ${vm.exportJob.file} in the image library: if it isn't there in a while, export it again`, at: new Date().toISOString() };
    }
  }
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
  const auto = inOrder(db.vms.filter((v) => v.autostart && !v.template && !v.pending));
  let bootedAt = null;
  for (let i = 0; i < 60; i++) {
    try {
      ({ bootedAt } = await runner('GET', '/api/info'));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  // only StackMini restarted (an update, for one): what is off now was shut down by someone
  if (sameBoot(bootedAt, db.settings.bootedAt)) return;
  for (const [i, vm] of auto.entries()) {
    try {
      const st = await statusOf(vm);
      if (!st.running) {
        await startWhenFree(vm);
        saveDb();
        console.log(`autostart: started ${vm.name}`);
        await new Promise((r) => setTimeout(r, pauseAfter(vm, auto[i + 1])));
      }
    } catch (e) {
      console.error(`autostart: ${vm.name}: ${e.message}`);
    }
  }
  if (!bootedAt) return;
  db.settings.bootedAt = bootedAt;
  saveDb();
}

server.listen(PORT, LISTEN_HOST, () => {
  onBoot();
  startPowerSchedule();
  startAutoSnapshots();
  startHealth();
  startReboots();
  startBattery();
  startAlerts();
  startHistory();
  startIdle();
  startFakenetWatch();
  console.log(`StackMini web UI on ${TLS ? 'https' : 'http'}://${LISTEN_HOST}:${PORT}  (runner: ${RUNNER_URL})`);
  if (TLS) console.log(`HTTPS: ${TLS.source} certificate, SHA-256 fingerprint ${TLS.fingerprint}`);
  if (!RUNNER_TOKEN) console.warn('WARNING: RUNNER_TOKEN is not set; the runner will reject requests.');
});
