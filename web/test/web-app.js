// For the tests of the web app's API: the real web server in a scratch folder, signed in, with a
// fake runner behind it. Importing this file starts both. No QEMU needed.
import { before, after } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// every file of the web app's server, for the checks on what it may write to the log
export const WEB_SOURCE = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8')).join('\n');
export const TOKEN = 'test-runner-token-123456';
export const PORT = await freePort(); // the test files run at the same time, each with its own web app
export const BASE = `http://127.0.0.1:${PORT}`;
export let runner; // the fake one's HTTP server
let web;
export let dataDir; // the web app's scratch folder
export let cookie; // the signed-in owner's
export const calls = [];
export const running = new Set();
/** What the runner says about a test template; a test can change it. */
export const answers = { readiness: { os: 'windows', ready: true, items: [{ id: 'agent', ok: true, blocking: false, label: 'The guest agent answers' }] } };
export const autoSignIns = [];
export const busyPorts = []; // what other programs on the Mac have
export const suspended = new Set();
export const crashed = new Set();
export const locked = new Set(); // encrypted, and their password isn't known
const paused = new Set();
export const sandboxRuns = [];
export const fileChecks = [];
export const uploads = [];
export const bodies = {};
export const trashed = [];
export const cloneBusy = new Map(); // VM id -> how many more times the runner says it's busy when it is cloned
export const lanFails = new Set(); // VMs whose Remote Desktop the runner can't open to the network
export const diskFiles = new Set(); // "<VM id> <disk id>" of disk files that the VM list doesn't know
export const noFiles = new Set(); // VM ids whose folder isn't there
export const startFails = new Map(); // VM id -> status the runner answers a start with
export const discFails = new Set(); // VM ids whose second CD drive takes no disc

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-test-'));
  fs.mkdirSync(path.join(dataDir, 'isos'));
  fs.writeFileSync(path.join(dataDir, 'isos', 'test.iso'), 'x');
  fs.writeFileSync(path.join(dataDir, 'isos', 'disk.qcow2'), 'x');
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end('{}'); }
      calls.push(`${req.method} ${req.url.split('?')[0]}`);
      bodies[`${req.method} ${req.url.split('?')[0]}`] = body;
      if (req.url.includes('/files/download')) { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="a.txt"' }); return res.end('file-bytes'); }
      if (req.method === 'PUT' && /\/files\?/.test(req.url)) uploads.push(body);
      if (req.method === 'PUT' && /^\/api\/filechecks\/fck\w+\/file$/.test(req.url)) uploads.push(body);
      const m = req.url.match(/\/api\/vms\/(\w+)\/(\w+)/);
      let out = { ok: true };
      if (req.url === '/api/ports/busy') out = { busy: JSON.parse(body).ports.filter((p) => busyPorts.includes(p)) };
      if (req.method === 'GET' && req.url === '/api/filechecks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(fileChecks)); }
      if (req.url.startsWith('/api/sandbox/runs')) {
        const id = req.url.match(/runs\/(sbx\w+)/)?.[1];
        if (req.method === 'POST' && !id) {
          const b = JSON.parse(body);
          const run = { id: `sbx${String(sandboxRuns.length).padStart(8, '0')}`, ...b, template: { id: b.template.id, name: b.template.name }, state: 'running', final: false, createdAt: new Date().toISOString() };
          sandboxRuns.push(run);
          out = run;
        } else if (req.method === 'GET' && !id) {
          const t = new URL(req.url, 'http://x').searchParams.get('template');
          out = sandboxRuns.filter((r) => !t || r.template.id === t);
        } else if (req.url.endsWith('/cancel')) {
          const r = sandboxRuns.find((x) => x.id === id);
          Object.assign(r, { state: 'cancelled', final: true });
          out = r;
        } else out = sandboxRuns.find((x) => x.id === id) || {};
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      // image library, kept by the runner
      if (req.url.startsWith('/api/isos')) {
        const lib = path.join(dataDir, 'isos');
        const u = new URL(req.url, 'http://x');
        if (req.method === 'GET' && u.pathname === '/api/isos') {
          out = { dir: lib, available: true, downloads: [], isos: fs.readdirSync(lib).filter((n) => !n.startsWith('.')).map((n) => ({ name: n, size: fs.statSync(path.join(lib, n)).size, kind: /\.iso$/.test(n) ? 'iso' : /\.ova$/.test(n) ? 'appliance' : 'disk' })) };
        } else if (req.method === 'PUT' && u.pathname === '/api/isos/upload') {
          const name = u.searchParams.get('name');
          if (fs.existsSync(path.join(lib, name))) { res.writeHead(409, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: `${name} already exists` })); }
          fs.writeFileSync(path.join(lib, name), body);
          out = { ok: true, name };
        } else if (req.method === 'POST' && u.pathname === '/api/isos/download') {
          out = { id: 'd1', ...JSON.parse(body), state: 'downloading', received: 0, total: 0 };
        } else if (req.method === 'DELETE' && /^\/api\/isos\/[\w.\-]+$/.test(u.pathname)) {
          fs.rmSync(path.join(lib, decodeURIComponent(u.pathname.split('/').pop())), { force: true });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (req.url.startsWith('/api/trash')) {
        const key = req.url.match(/^\/api\/trash\/([\w-]+)/)?.[1];
        const item = trashed.find((t) => t.key === key);
        if (req.method === 'GET') out = { days: 7, items: trashed, totalBytes: trashed.length * 1000 };
        else if (!item) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not in Recently deleted' })); }
        else if (req.url.endsWith('/restore')) { trashed.splice(trashed.indexOf(item), 1); out = { ok: true, id: item.id, entry: item.entry }; }
        else if (req.method === 'DELETE') { trashed.splice(trashed.indexOf(item), 1); out = { ok: true, id: item.id, name: item.name }; }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (req.url.startsWith('/api/storage')) {
        out = req.method === 'GET' ? { vmsDir: `${dataDir}/vms`, isoDir: `${dataDir}/isos`, custom: { vmsDir: false, isoDir: false } } : { ok: true, ...(body ? JSON.parse(body) : {}) };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (req.url.startsWith('/api/appliances/inspect')) {
        out = { name: 'From VirtualBox', os: 'windows', arch: 'x86_64', firmware: 'uefi', tpm: false, cpus: 2, memoryMB: 4096, disks: [{ file: 'a.vmdk', sizeGB: 40 }], notes: '', ...(/name=old/.test(req.url) ? { winVersion: 'xp', firmware: 'bios', memoryMB: 128 } : {}) };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (/\/import-appliance$/.test(req.url)) out = { ok: true, bootSizeGB: 40, disks: [{ id: 'd1', sizeGB: 10 }] };
      else if (/\/export$/.test(req.url)) out = { ok: true, name: JSON.parse(body).fileName, size: 999 };
      else if (/\/move$/.test(req.url)) out = { ok: true, path: '/Volumes/X/vm', moved: true };
      else if (/\/compact$/.test(req.url)) out = { ok: true, savedBytes: 5, disks: [] };
      else if (/\/unlock$/.test(req.url) && JSON.parse(body).password !== 'right password') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Wrong password' })); }
      else if (req.url.startsWith('/api/info')) out = { hostArch: 'aarch64', platform: 'darwin', engines: {}, accel: {}, dataDir };
      else if (req.url.startsWith('/api/usb/devices')) out = { available: true, devices: [{ vendorId: '2341', productId: '0043', name: 'Arduino Uno', vendor: 'Arduino', bus: 2, addr: 3 }] };
      else if (req.url.startsWith('/api/jobs/')) out = { id: 'j1', state: 'done', result: { path: 'ci-vm-x/2026-01-01T00-00-00', sizeBytes: 1234, live: false } };
      else if (req.url.startsWith('/api/backups/manifest')) out = { vm: { name: 'ci-vm', os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 1, memoryMB: 1024, diskGB: 8 } };
      else if (req.url.startsWith('/api/backups')) out = req.method === 'GET' ? [{ path: 'ci-vm-x/2026-01-01T00-00-00', vmId: 'x', vmName: 'ci-vm' }] : { ok: true };
      else if (m && m[2] === 'prepare' && JSON.parse(body).name === 'big image') out = { ok: true, sizes: { boot: 12 } };
      else if (m && m[2] === 'backup') out = { id: 'j1', state: 'running' };
      else if (m && m[2] === 'files') out = req.method === 'PUT' ? { path: '/tmp/a.txt', bytes: body.length } : { dir: '/home', sep: '/', entries: [] };
      else if (m && ['trash', 'clone'].includes(m[2]) && noFiles.has(m[1])) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'VM not found' })); }
      else if (m && m[2] === 'trash' && req.method === 'POST') {
        const entry = JSON.parse(body).entry;
        const t = { key: `${m[1]}-${1767225600000 + trashed.length}`, id: m[1], name: entry?.name, deletedAt: '2026-01-01T00:00:00.000Z', available: true, bytes: 1000, entry };
        trashed.push(t);
        out = { ok: true, trash: t };
      }
      else if (m && m[2] === 'clone' && cloneBusy.get(m[1]) > 0) {
        cloneBusy.set(m[1], cloneBusy.get(m[1]) - 1);
        res.writeHead(409, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: "This VM is busy: it's taking a snapshot. Try again when that has finished." }));
      }
      else if (m && req.url.endsWith('/rdp/lan') && lanFails.has(m[1]) && JSON.parse(body).on) { res.writeHead(502, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'no network' })); }
      else if (/\/media$/.test(req.url) && [...discFails].some((id) => req.url.includes(id)) && JSON.parse(body).slot === 1) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'The drive is jammed' })); }
      else if (m && m[2] === 'start' && startFails.has(m[1])) { res.writeHead(startFails.get(m[1]), { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'no start' })); }
      else if (m && m[2] === 'start' && busyPorts.includes(JSON.parse(body || '{}').rdp?.port)) { res.writeHead(409, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: `Port ${JSON.parse(body).rdp.port} is used by another program or VM. Choose another port under Forwarded ports.` })); }
      else if (m && m[2] === 'start') { running.add(m[1]); suspended.delete(m[1]); }
      else if (m && m[2] === 'stop') running.delete(m[1]);
      else if (m && m[2] === 'pause') paused.add(m[1]);
      else if (m && m[2] === 'resume') paused.delete(m[1]);
      else if (m && m[2] === 'suspend' && req.method === 'POST') { running.delete(m[1]); paused.delete(m[1]); suspended.add(m[1]); out = { ok: true, bytes: 1234 }; }
      else if (m && m[2] === 'suspend' && req.method === 'DELETE') suspended.delete(m[1]);
      else if (m && m[2] === 'disks' && req.method === 'POST' && diskFiles.has(`${m[1]} ${JSON.parse(body).diskId}`)) { res.writeHead(409, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'That disk already exists' })); }
      else if (m && m[2] === 'disks' && req.method === 'POST') out = { ok: true, sizeGB: JSON.parse(body).sizeGB };
      else if (req.method === 'POST' && req.url === '/api/filechecks') out = { id: 'fck00000001', state: 'uploading' };
      else if (req.url.endsWith('/check-readiness')) out = answers.readiness;
      else if (req.url.endsWith('/auto-signin')) { const b = JSON.parse(body); autoSignIns.push(b); out = b.off ? { on: false } : { on: true, user: b.user }; }
      else if (m && m[2] === 'status') out = { running: running.has(m[1]), pid: running.has(m[1]) ? 42 : null, paused: paused.has(m[1]), suspended: suspended.has(m[1]), ...(crashed.has(m[1]) ? { crashed: true } : {}), encryption: { encrypted: locked.has(m[1]), locked: locked.has(m[1]) } };
      else if (m && m[2] === 'gpu') out = req.method === 'GET' ? { active: false, installed: false, testSigning: false } : { ok: true, rebooting: true };
      else if (m && m[2] === 'usb') out = req.method === 'GET' ? [] : { ok: true, id: 'usbh-2341-0043-b2-a3' };
      else if (req.url.includes('/snapshots/older/restore')) out = { ok: true, sizes: { boot: 8, d1: 2 } };
      else if (m && m[2] === 'snapshots') out = req.method === 'GET' ? [] : { ok: true };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0);
  await new Promise((r) => runner.on('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: TOKEN, ADMIN_PASSWORD: 'secret', VMM_FAKENET_IDLE_SEC: '1' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const r = await api('POST', '/api/login', { username: 'admin', password: 'secret' });
  cookie = r.headers.get('set-cookie').split(';')[0];
});

after(() => {
  web?.kill();
  runner?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

export const api = (method, url, body, headers = {}) => fetch(BASE + url, {
  method,
  headers: { 'content-type': 'application/json', 'x-vmm': '1', ...(cookie ? { cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

/** Asks again until fn says yes; false when it never does. */
export const waitFor = async (fn, ms = 5000) => {
  for (let i = 0; i < ms / 50; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
