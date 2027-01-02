// What the rest of the web app builds on: its settings, the saved VM list, the client for the
// runner on the Mac, small helpers for the routes, and the audit log.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { sha512crypt } from './sha512crypt.js';
import { appSetup } from './app-setup.js';
import { writeWhole } from './whole-file.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
export const RUNNER_URL = (process.env.RUNNER_URL || 'http://host.docker.internal:7070').replace(/\/$/, '');
export const RUNNER_TOKEN = process.env.RUNNER_TOKEN || '';
export const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const DB_FILE = path.join(DATA_DIR, 'vms.json');
export const LONG = 12 * 3600 * 1000; // disk conversions can take a while
export const SUSPEND_MS = 40 * 60e3; // the runner gives saving a VM's memory 30 minutes
export const OLD_WINDOWS = ['7', 'xp', '9x']; // x86 only, on an older emulated PC; 9x = 95, 98 and Me

fs.mkdirSync(path.join(DATA_DIR, 'vms'), { recursive: true });

// ---------- tiny JSON "database" ----------
const BACKUP_FILE = DB_FILE + '.bak'; // the list as it was before the last save

function readDb(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(d?.vms)) throw new Error('it has no list of VMs');
  return d;
}
/**
 * The saved list. Only a list that was never saved starts empty: one that can't be read must not
 * be taken for empty, because the next save would write that over it.
 */
function loadDb(log = console.error) {
  try {
    return readDb(DB_FILE);
  } catch (e) {
    if (e.code === 'ENOENT' && !fs.existsSync(BACKUP_FILE)) return { vms: [] };
    let d;
    try { d = readDb(BACKUP_FILE); } catch {
      throw new Error(`The saved list of VMs (${DB_FILE}) can't be read: ${e.message}. StackMini stops here so it isn't overwritten. The VMs themselves are not affected.`);
    }
    if (e.code !== 'ENOENT') fs.copyFileSync(DB_FILE, `${DB_FILE}.damaged-${Date.now()}`);
    log(`The saved list of VMs can't be read (${e.message}): using the copy from before the last change.`);
    return d;
  }
}
export let db = loadDb();
db.settings ||= {};
/** Older versions kept the guest password in plain text: keep only its hash. */
function hashStoredPassword(ci) {
  if (!ci || typeof ci !== 'object' || !ci.password) return false;
  ci.passwordHash = sha512crypt(String(ci.password));
  delete ci.password;
  return true;
}
const SAVE_AGAIN_MS = parseInt(process.env.SAVE_AGAIN_MS, 10) || 10_000;
let saveAgain = null;
/**
 * Saves the list. When that can't be done, on a full drive for one, StackMini goes on with the list it
 * has in memory and tries again: it is what makes room, by deleting a VM or a backup.
 */
export function saveDb() {
  try {
    writeWhole(DB_FILE, JSON.stringify(db, null, 2), {
      before: () => { try { readDb(DB_FILE); fs.copyFileSync(DB_FILE, BACKUP_FILE); } catch {} }, // never keep a damaged one as the copy
    });
    clearTimeout(saveAgain);
    saveAgain = null;
  } catch (e) {
    if (!saveAgain) console.error(`The list of VMs can't be saved now: ${e.message}. Trying again every ${SAVE_AGAIN_MS / 1000} seconds.`);
    clearTimeout(saveAgain);
    saveAgain = setTimeout(saveDb, SAVE_AGAIN_MS).unref();
  }
}
export const findVm = (id) => db.vms.find((v) => v.id === id);
/** The VM that a request's :id names. */
export function vmOf(req) {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  return vm;
}
if (db.vms.map((v) => hashStoredPassword(v.cloudInit)).some(Boolean)) {
  saveDb();
  saveDb(); // twice, so the copy has no plain password either
}

// ---------- runner client ----------
/**
 * A JSON request that waits for its answer as long as timeoutMs says. (fetch gives up after 5
 * minutes without an answer, whatever its signal says, and copying a disk takes longer.)
 */
function requestJson(url, { method = 'GET', headers = {}, body, timeoutMs, agent = false, signal }) {
  return new Promise((resolve, reject) => {
    const text = body ? JSON.stringify(body) : null;
    const u = new URL(url);
    const timeout = AbortSignal.timeout(timeoutMs);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method, agent: u.protocol === 'http:' && agent,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': text ? Buffer.byteLength(text) : 0 },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, data });
      });
    });
    req.on('error', (e) => {
      // the runner closed the kept connection just then: ask on a new one
      if (agent && req.reusedSocket && e.code === 'ECONNRESET') return resolve(requestJson(url, { method, headers, body, timeoutMs, signal }));
      reject(e);
    });
    req.end(text);
  });
}

/** The runner has another job for this VM (runner/src/vmlock.js): it may work in a moment. */
export const isBusy = (e) => e.status === 409 && /^This VM is busy/.test(e.message);

const ASK_AGAIN_MS = 2500;
const MAX_TRIES = 3;
// Questions share a few connections that stay open: each new one is another that can get lost.
const kept = new http.Agent({ keepAlive: true, maxFreeSockets: 8 });
/**
 * A short question to the runner. Docker now and then loses a new connection to the Mac: the runner
 * never sees it, and nothing says so. Without an answer in ASK_AGAIN_MS it is asked again on a new
 * connection, and the first good answer counts. Only for questions (GET): a job must never be
 * started twice.
 */
async function ask(url, opts, label) {
  const tries = [];
  const settled = new AbortController(); // then the tries that are still waiting can stop
  const good = (asked, n) => asked.then((r) => { if (!r.ok) throw Object.assign(new Error('not a good answer'), { answer: r }); return { r, n }; });
  for (let n = 1; ; n++) {
    tries.push(good(requestJson(url, { ...opts, timeoutMs: opts.timeoutMs - (n - 1) * ASK_AGAIN_MS, agent: n === 1 && kept, signal: settled.signal }), n));
    let timer;
    const end = await Promise.race([
      Promise.any(tries).catch((e) => ({ errors: e.errors })),
      ...(n < MAX_TRIES ? [new Promise((r) => { timer = setTimeout(r, ASK_AGAIN_MS); })] : []),
    ]);
    clearTimeout(timer);
    if (!end) continue;
    settled.abort();
    if (end.errors) {
      const answered = end.errors.find((x) => x.answer);
      if (answered) return answered.answer; // it did answer: with an error
      throw end.errors[0];
    }
    if (end.n > 1) console.warn(`${label}: the runner didn't answer within ${(end.n - 1) * ASK_AGAIN_MS} ms; asked again, and it did`);
    return end.r;
  }
}

export async function runner(method, p, body, timeoutMs) {
  let res;
  const began = Date.now();
  try {
    const opts = { method, body, headers: { authorization: `Bearer ${RUNNER_TOKEN}` }, timeoutMs: timeoutMs || (method === 'GET' ? 8000 : 120000) };
    // a question with its own time limit is a slow one, which a second one would only hold up
    res = method === 'GET' && !timeoutMs ? await ask(RUNNER_URL + p, opts, `${method} ${p.split('?')[0]}`) : await requestJson(RUNNER_URL + p, opts);
  } catch (e) {
    const err = new Error(`Cannot reach the VM runner at ${RUNNER_URL}. Is it running on the host?`);
    err.status = 502;
    err.why = `${e.code || e.name} after ${Date.now() - began} ms`; // for the log: nobody answered in time, or the connection was refused
    throw err;
  }
  const data = res.data;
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
export function canResize(vm) {
  if (vm.engine !== 'qemu') return false;
  return (vm.display || (vm.os === 'windows' ? 'ramfb' : 'virtio')) === 'virtio';
}

/** The password of a macOS or Rosetta VM's console: Tart makes one for every start and prints it in its log. */
export async function vncPassword(vm) {
  if (vm.engine !== 'tart') return null;
  const log = await runner('GET', `/api/vms/${vm.id}/log?engine=tart`);
  const m = (log.run || '').match(/vnc:\/\/([^@\s]*)@/);
  if (!m) return null;
  const c = decodeURIComponent(m[1]);
  return c.includes(':') ? c.slice(c.indexOf(':') + 1) : c;
}

/** For the runner's console address: Windows 95, 98 and Me need their mouse moves worked out (runner/src/win9x-mouse.js). */
export const mouseParam = (vm) => (vm.engine === 'qemu' && vm.os === 'windows' && vm.winVersion === '9x' ? '&mouse=9x' : '');

export function specFor(vm) {
  const { id, name, engine, os, arch, cpus, memoryMB, diskGB, iso, extraIso, firmware, tpm, secureBoot, nic, display,
    diskBus, cdBus, portForwards, bootFromCd, tart, cloudInit, sourceImage, network, audio, shares, clipboard, usb, disks, bootMenu, nics, monitors, cpuCap, cpuPriority, localAccount, screen, rosetta, rdp, winVersion } = vm;
  return { id, name, engine, os, arch,
    ...(vm.isolated ? { isolated: true } : {}), ...(vm.reachMac ? { reachMac: true } : {}), ...(winVersion ? { winVersion } : {}),
    cpus, memoryMB, diskGB, firmware, tpm, rosetta: !!rosetta, ...(typeof secureBoot === 'boolean' ? { secureBoot } : {}),
    nic, display, diskBus, cdBus, bootMenu: !!bootMenu, nics: nics || [], monitors: monitors || 1, cpuCap: cpuCap || 100, cpuPriority: cpuPriority || 'normal',
    screen: screen || null,
    rdp: rdp?.enabled ? { enabled: true, port: rdp.port, ...(rdp.lan ? { lan: true } : {}) } : { enabled: false },
    portForwards, ...(vm.apps?.length || vm.containers?.length ? { steadyForwards: true } : {}), bootFromCd, tart, cloudInit: cloudInit && vm.apps?.length ? { ...cloudInit, ...appSetup(vm.apps) } : cloudInit, network: network || { mode: 'nat' }, audio: audio || 'off', shares: shares || [], clipboard: clipboard !== false, usb: usb || [],
    disks: (disks || []).map((d) => ({ id: d.id, sizeGB: d.sizeGB })),
    ...(localAccount?.name ? { localAccount: { name: localAccount.name } } : {}),
    sourceImage: sourceImage ? `isos/${sourceImage}` : null,
    iso: iso ? `isos/${iso}` : null, extraIso: extraIso ? `isos/${extraIso}` : null };
}

const starting = new Set(); // { id, what }: VMs that the runner is starting, and why
const changing = new Set(); // the same for VMs whose disks it is adding or deleting
const isNow = (list, vm) => {
  const now = [...list].find((x) => x.id === vm.id);
  if (now) throw bad(`This VM is busy: it's ${now.what}. Try again when that has finished.`, 409);
};
/** Has the runner start a VM with its settings as they are now. */
export async function startWith(vm, { path = '/start', body = specFor(vm), timeout, what = 'being started' } = {}) {
  isNow(changing, vm); // it would start with the disks it had before
  const mine = { id: vm.id, what };
  starting.add(mine);
  try { return await runner('POST', `/api/vms/${vm.id}${path}`, body, timeout); } finally { starting.delete(mine); }
}
/** Saved now, hardware would differ from what the VM is getting, and it couldn't go on any more after a suspend. */
export const refuseWhileStarting = (vm) => isNow(starting, vm);
/** Runs fn(), which adds or deletes a disk and notes that in the VM. Nobody starts the VM in between. */
export async function changeDisks(vm, what, fn) {
  isNow(starting, vm);
  const mine = { id: vm.id, what };
  changing.add(mine);
  try { return await fn(); } finally { changing.delete(mine); }
}

// A malformed value (a stray "%") must not throw: in the WebSocket upgrade handler that would
// stop the whole server.
const decodeCookie = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
export function parseCookies(header = '') {
  return Object.fromEntries(String(header).split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeCookie(v.join('='))]));
}
/** A browser's WebSocket must come from this site; a missing Origin (scripts) is fine, junk is not. */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
// Express 5 routes can't list allowed values in the path (":action(a|b)"); check them here instead.
export const actionOf = (...names) => (req, _res, next) => (names.includes(req.params.action) ? next() : next('route'));

export const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(req.method, req.path.replace(/\/share\/[\w-]+/i, '/share/…').replace(/^\/s\/.+/i, '/s/…'), e.message, ...(e.why ? [`(${e.why})`] : [])); // never log a share token or code
  res.status(e.status || 500).json({ error: e.message });
});
export function bad(msg, status = 400) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

// ---------- audit log ----------
// Every destructive action, and what starts and stops VMs, goes to the web log and to <data>/audit.log (append-only, one JSON
// object per line): when, what, which VM, and who (the signed-in user or an API token) from where.
export const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
/** Does the file end in half a line (a crash, a full drive)? The next line would be lost in it. */
function cutOff(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; } // the first entry
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
  } finally { fs.closeSync(fd); }
}
export function audit(req, action, vm, extra = {}) {
  const who = req?.share ? `share link${req.share.label ? ` "${req.share.label}"` : ''}` : req?.viaToken ? `API token "${req.tokenName}"` : req ? `web session (${ADMIN_USER})` : 'web app';
  const entry = { at: new Date().toISOString(), action, vmId: vm?.id ?? null, vmName: vm?.name ?? null, ...extra, source: who, ip: req ? (req.ip || req.socket?.remoteAddress || null) : null };
  const line = JSON.stringify(entry);
  console.log(`audit: ${line}`);
  try { fs.appendFileSync(AUDIT_FILE, `${cutOff(AUDIT_FILE) ? '\n' : ''}${line}\n`, { mode: 0o600 }); } catch (e) { console.error('audit log:', e.message); }
}

// ---------- sign in with a code (new device side: no session yet) ----------
// Off unless turned on in Settings; while off, every endpoint answers 404.
export const deviceLoginOn = () => db.settings.deviceLogin === true;
export const clientIp = (req) => req.ip || req.socket?.remoteAddress || '?';

// ---------- backups ----------
let defaultBackupDir = null;
export function backupDir() {
  return db.settings.backupDir || defaultBackupDir;
}
export async function ensureBackupDir() {
  if (!backupDir()) {
    const info = await runner('GET', '/api/info');
    defaultBackupDir = `${info.dataDir}/backups`;
  }
  return backupDir();
}

// ---------- extra disks ----------
export function qemuVmFor(req, { template = false } = {}) {
  const vm = vmOf(req);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (vm.engine !== 'qemu') throw bad('This works for QEMU VMs (Linux, Windows, other), not macOS VMs', 400);
  if (vm.template && !template) throw bad('Convert the template back to a VM first', 409);
  return vm;
}

/** Whether the VM runs, and more, as the runner sees it now. */
export const statusOf = (vm) => runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Keeps the disks' real sizes, when the runner tells them ({ boot, d1, … } in GB). */
export function rememberSizes(vm, sizes) {
  if (sizes?.boot) vm.diskGB = sizes.boot;
  for (const d of vm.disks || []) if (sizes?.[d.id]) d.sizeGB = sizes[d.id];
}

/** Copies, backups and exports need the password: said at once (the page then asks for it), not by a job that fails later. */
export async function refuseIfLocked(vm) {
  if (vm.engine !== 'qemu') return;
  // the runner knows: StackMini may have restarted while the VM was being encrypted
  const st = await statusOf(vm);
  if (st.encryption?.locked) throw bad('This VM is encrypted and locked. Unlock it with its password first.', 423);
}

/** Says at once why it can't be backed up now, and not only once its turn in the queue has come. */
export async function refuseBackup(vm) {
  await refuseIfLocked(vm);
  if (vm.engine === 'tart' && (await statusOf(vm)).running) throw bad('Shut the VM down before you back it up: macOS and Rosetta VMs can only be backed up while they are off', 409);
}

// raw streaming upload: PUT /api/isos/upload?name=foo.iso  (body = file bytes)
// ---------- guest integration: files in and out of a running VM, shared folders ----------
export function qemuVm(req) {
  const vm = vmOf(req);
  if (vm.engine !== 'qemu') throw bad('File transfer works with QEMU VMs (Linux, Windows). For macOS VMs use a shared folder.');
  return vm;
}

/** Stream a request body to the runner and/or a runner response back (uploads, downloads). */
export function runnerStream(method, p, req, res) {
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
      // the length too: without it the browser can't show how far a big download is
      for (const h of ['content-type', 'content-length', 'content-disposition', 'cache-control']) if (r.headers[h]) res.setHeader(h, r.headers[h]);
      r.pipe(res);
      r.on('end', resolve);
      // it was cut off halfway: end it here too, or the browser waits forever for the rest
      r.on('error', () => { res.destroy(); resolve(); });
    });
    up.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: `Cannot reach the VM runner at ${RUNNER_URL}` });
      else res.destroy();
      resolve();
    });
    res.on('close', () => up.destroy());
    if (res.destroyed) up.destroy(); // the browser left before this began
    else if (req) req.pipe(up);
    else up.end();
  });
}
