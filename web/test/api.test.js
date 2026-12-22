// API integration test: real web server, fake runner. No QEMU needed (runs in CI).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// every file of the web app's server, for the checks on what it may write to the log
const WEB_SOURCE = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8')).join('\n');
const TOKEN = 'test-runner-token-123456';
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let runner, web, dataDir, cookie;
const calls = [];
const running = new Set();
let checkReadiness = { os: 'windows', ready: true, items: [{ id: 'agent', ok: true, blocking: false, label: 'The guest agent answers' }] };
const autoSignIns = [];
const suspended = new Set();
const paused = new Set();
const sandboxRuns = [];
const fileChecks = [];
const uploads = [];
const bodies = {};
const trashed = [];
const startFails = new Map(); // VM id -> status the runner answers a start with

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
        out = { name: 'From VirtualBox', os: 'windows', arch: 'x86_64', firmware: 'uefi', tpm: false, cpus: 2, memoryMB: 4096, disks: [{ file: 'a.vmdk', sizeGB: 40 }], notes: '' };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (/\/import-appliance$/.test(req.url)) out = { ok: true, bootSizeGB: 40, disks: [{ id: 'd1', sizeGB: 10 }] };
      else if (/\/export$/.test(req.url)) out = { ok: true, name: JSON.parse(body).fileName, size: 999 };
      else if (/\/move$/.test(req.url)) out = { ok: true, path: '/Volumes/X/vm', moved: true };
      else if (/\/compact$/.test(req.url)) out = { ok: true, savedBytes: 5, disks: [] };
      else if (/\/migration-info$/.test(req.url)) out = { disks: [{ drive: 'hd0', sizeBytes: 1024 }], uefi: true, qemuVersion: '10.1.0', hostArch: 'aarch64' };
      else if (/\/incoming$/.test(req.url)) out = { ok: true, nbdPort: 5000, migPort: 5001, key: 'ab'.repeat(32), exports: ['hd0'] };
      else if (/\/unlock$/.test(req.url) && JSON.parse(body).password !== 'right password') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Wrong password' })); }
      else if (req.url.startsWith('/api/info')) out = { hostArch: 'aarch64', platform: 'darwin', engines: {}, accel: {}, dataDir };
      else if (req.url.startsWith('/api/usb/devices')) out = { available: true, devices: [{ vendorId: '2341', productId: '0043', name: 'Arduino Uno', vendor: 'Arduino', bus: 2, addr: 3 }] };
      else if (req.url.startsWith('/api/jobs/')) out = { id: 'j1', state: 'done', result: { path: 'ci-vm-x/2026-01-01T00-00-00', sizeBytes: 1234, live: false } };
      else if (req.url.startsWith('/api/backups/manifest')) out = { vm: { name: 'ci-vm', os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 1, memoryMB: 1024, diskGB: 8 } };
      else if (req.url.startsWith('/api/backups')) out = req.method === 'GET' ? [{ path: 'ci-vm-x/2026-01-01T00-00-00', vmId: 'x', vmName: 'ci-vm' }] : { ok: true };
      else if (m && m[2] === 'backup') out = { id: 'j1', state: 'running' };
      else if (m && m[2] === 'files') out = req.method === 'PUT' ? { path: '/tmp/a.txt', bytes: body.length } : { dir: '/home', sep: '/', entries: [] };
      else if (m && m[2] === 'trash' && req.method === 'POST') {
        const entry = JSON.parse(body).entry;
        const t = { key: `${m[1]}-${1767225600000 + trashed.length}`, id: m[1], name: entry?.name, deletedAt: '2026-01-01T00:00:00.000Z', available: true, bytes: 1000, entry };
        trashed.push(t);
        out = { ok: true, trash: t };
      }
      else if (m && m[2] === 'start' && startFails.has(m[1])) { res.writeHead(startFails.get(m[1]), { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'no start' })); }
      else if (m && m[2] === 'start') { running.add(m[1]); suspended.delete(m[1]); }
      else if (m && m[2] === 'stop') running.delete(m[1]);
      else if (m && m[2] === 'pause') paused.add(m[1]);
      else if (m && m[2] === 'resume') paused.delete(m[1]);
      else if (m && m[2] === 'suspend' && req.method === 'POST') { running.delete(m[1]); paused.delete(m[1]); suspended.add(m[1]); out = { ok: true, bytes: 1234 }; }
      else if (m && m[2] === 'suspend' && req.method === 'DELETE') suspended.delete(m[1]);
      else if (m && m[2] === 'disks' && req.method === 'POST') out = { ok: true, sizeGB: JSON.parse(body).sizeGB };
      else if (req.method === 'POST' && req.url === '/api/filechecks') out = { id: 'fck00000001', state: 'uploading' };
      else if (req.url.endsWith('/check-readiness')) out = checkReadiness;
      else if (req.url.endsWith('/auto-signin')) { const b = JSON.parse(body); autoSignIns.push(b); out = b.off ? { on: false } : { on: true, user: b.user }; }
      else if (m && m[2] === 'status') out = { running: running.has(m[1]), pid: running.has(m[1]) ? 42 : null, paused: paused.has(m[1]), suspended: suspended.has(m[1]) };
      else if (m && m[2] === 'gpu') out = req.method === 'GET' ? { active: false, installed: false, testSigning: false } : { ok: true, rebooting: true };
      else if (m && m[2] === 'usb') out = req.method === 'GET' ? [] : { ok: true, id: 'usbh-2341-0043-b2-a3' };
      else if (m && m[2] === 'snapshots') out = req.method === 'GET' ? [] : { ok: true };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0);
  await new Promise((r) => runner.on('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: TOKEN, ADMIN_PASSWORD: 'secret' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
});

after(() => {
  web?.kill();
  runner?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = (method, url, body, headers = {}) => fetch(BASE + url, {
  method,
  headers: { 'content-type': 'application/json', 'x-vmm': '1', ...(cookie ? { cookie } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

test('rejects anonymous requests and bad passwords', async () => {
  assert.equal((await fetch(`${BASE}/api/vms`)).status, 401);
  assert.equal((await api('POST', '/api/login', { username: 'admin', password: 'nope' })).status, 401);
});

test('login sets an httpOnly session cookie', async () => {
  const r = await api('POST', '/api/login', { username: 'admin', password: 'secret' });
  assert.equal(r.status, 200);
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/i);
  cookie = set.split(';')[0];
});

test('state-changing requests need the CSRF header', async () => {
  const r = await fetch(`${BASE}/api/vms`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

let vmId;
test('create, update, start and stop a VM', async () => {
  let r = await api('POST', '/api/vms', { name: 'ci-vm', os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 1024, diskGB: 8, iso: 'test.iso' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  vmId = vm.id;
  assert.ok(calls.includes(`POST /api/vms/${vmId}/prepare`));
  r = await api('PATCH', `/api/vms/${vmId}`, { cpus: 4, autostart: true });
  assert.equal((await r.json()).cpus, 4);
  r = await api('POST', `/api/vms/${vmId}/start`);
  assert.equal((await r.json()).status.running, true);
  r = await api('PATCH', `/api/vms/${vmId}`, { cpus: 1 });
  assert.equal(r.status, 409, 'hardware changes are refused while running');
  await api('POST', `/api/vms/${vmId}/stop`);
  assert.ok(calls.includes(`POST /api/vms/${vmId}/stop`));
  for (const bad of ['explode', 'start;rm', 'START']) {
    assert.equal((await api('POST', `/api/vms/${vmId}/${bad}`)).status, 404, `unknown action ${bad}`);
    assert.ok(!calls.includes(`POST /api/vms/${vmId}/${bad}`), `${bad} never reaches the runner`);
  }
  assert.equal((await api('POST', `/api/vms/${vmId}/usb/explode`, {})).status, 404, 'unknown USB action');
});

test('input validation', async () => {
  for (const body of [
    { name: '../evil', os: 'linux' },
    { name: 'x', os: 'linux', cpus: 999 },
    { name: 'x', os: 'linux', iso: '../../etc/passwd' },
    { name: 'x', os: 'linux', iso: 'missing.iso' },
  ]) {
    assert.equal((await api('POST', '/api/vms', body)).status, 400, JSON.stringify(body));
  }
});

test('API tokens: create, use, revoke', async () => {
  const t = await (await api('POST', '/api/tokens', { name: 'ci' })).json();
  assert.match(t.token, /^vmm_/);
  const asToken = (url, opts = {}) => fetch(BASE + url, { ...opts, headers: { authorization: `Bearer ${t.token}`, ...(opts.headers || {}) } });
  assert.equal((await asToken('/api/vms')).status, 200);
  assert.equal((await asToken(`/api/vms/${vmId}/start`, { method: 'POST' })).status, 200, 'no CSRF header needed with a token');
  const list = await (await api('GET', '/api/tokens')).json();
  assert.ok(list.every((x) => !('hash' in x) && !('token' in x)), 'secrets are never listed');
  await api('DELETE', `/api/tokens/${t.id}`);
  assert.equal((await asToken('/api/vms')).status, 401);
  // creating and revoking a token are in the audit log, never the token itself
  const raw = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(!raw.includes(t.token), 'the token is never logged');
  const log = raw.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.tokenId === t.id);
  assert.deepEqual(log.map((e) => e.action), ['token-create', 'token-revoke']);
  assert.equal(log[0].prefix, t.token.slice(0, 10));
});

test('clone assigns fresh forwarded ports', async () => {
  await api('POST', `/api/vms/${vmId}/stop`);
  await api('PATCH', `/api/vms/${vmId}`, { portForwards: [{ proto: 'tcp', host: 2222, guest: 22 }] });
  const r = await api('POST', `/api/vms/${vmId}/clone`, { name: 'ci-vm copy' });
  const c = await r.json();
  assert.equal(r.status, 200, JSON.stringify(c));
  assert.equal(c.portForwards[0].host, 2223);
});

test('Quick create validates cloud-init input', async () => {
  let r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev' } });
  assert.equal(r.status, 400, 'needs a key or a password');
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'Root!', password: 'x' } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev', sshKeys: ['not a key'] } });
  assert.equal(r.status, 400);
});

test('x86 apps (Rosetta): a Linux VM on Tart, with its limits', async () => {
  // the fake runner has no Tart, so Quick create says what's missing
  let r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', rosetta: true, cloudInit: { username: 'dev', password: 'x' } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Tart/);
  r = await api('POST', '/api/vms', { name: 'rosetta-lx', os: 'linux', arch: 'aarch64', rosetta: true });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.engine, 'tart');
  assert.equal(vm.os, 'linux', 'stays Linux (Tart VMs are otherwise macOS)');
  assert.equal(vm.rosetta, true);
  for (const bad of [
    { name: 'r-win', os: 'windows', rosetta: true },
    { name: 'r-x86', os: 'linux', arch: 'x86_64', rosetta: true },
    { name: 'r-pf', os: 'linux', rosetta: true, portForwards: [{ proto: 'tcp', host: 2299, guest: 22 }] },
    { name: 'r-int', os: 'linux', rosetta: true, network: { mode: 'internal', name: 'lab' } },
  ]) assert.equal((await api('POST', '/api/vms', bad)).status, 400, bad.name);
  // Rosetta (and with it the engine) can't be switched off later
  await api('PATCH', `/api/vms/${vm.id}`, { rosetta: false, cpus: 3 });
  const after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rosetta, true);
  assert.equal(after.engine, 'tart');
  assert.equal(after.cpus, 3);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('Windows 7 and XP: x86-64 only, BIOS, no TPM, no answer file', async () => {
  let r = await api('POST', '/api/vms', { name: 'xp-box', os: 'windows', winVersion: 'xp', tpm: true, firmware: 'uefi', localAccount: { name: 'joe' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.arch, 'x86_64', 'XP takes the x86-64 CPU type by itself');
  assert.equal(vm.firmware, 'bios');
  assert.equal(vm.tpm, false);
  assert.equal(vm.localAccount, undefined, "XP's Setup doesn't read the answer file");
  r = await api('POST', '/api/vms', { name: 'seven-arm', os: 'windows', arch: 'aarch64', winVersion: '7' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'win-95', os: 'windows', arch: 'x86_64', winVersion: '95' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'ten-box', os: 'windows', arch: 'x86_64', winVersion: '10' });
  const ten = await r.json();
  assert.equal(ten.winVersion, '10');
  assert.equal(ten.firmware, 'uefi', 'Windows 10 keeps UEFI');
});

test('Windows 95, 98 and Me: x86-64, BIOS, one CPU, at most 512 MB; an existing VM can be switched', async () => {
  let r = await api('POST', '/api/vms', { name: 'nine-box', os: 'windows', winVersion: '9x', cpus: 4, memoryMB: 4096 });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.deepEqual([vm.arch, vm.firmware, vm.tpm, vm.cpus, vm.memoryMB], ['x86_64', 'bios', false, 1, 512]);
  r = await api('PATCH', `/api/vms/${vm.id}`, { usb: [{ vendorId: '2341', productId: '0043' }] });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'wrong-version', os: 'windows', arch: 'x86_64', winVersion: '11', cpus: 2, memoryMB: 1024, firmware: 'uefi' });
  const wrong = await r.json();
  r = await api('PATCH', `/api/vms/${wrong.id}`, { winVersion: '9x', memoryMB: 1024, cpus: 2, firmware: 'uefi', tpm: true });
  const fixed = await r.json();
  assert.equal(r.status, 200, JSON.stringify(fixed));
  assert.deepEqual([fixed.winVersion, fixed.firmware, fixed.tpm, fixed.cpus, fixed.memoryMB], ['9x', 'bios', false, 1, 512]);
  r = await api('POST', '/api/vms', { name: 'nine-arm', os: 'windows', arch: 'aarch64', winVersion: '9x' });
  assert.equal(r.status, 400);
});

test('Remote Desktop: Windows on NAT only, a free loopback port, kept across edits', async () => {
  let r = await api('POST', '/api/vms', { name: 'rdp-win', os: 'windows', arch: 'aarch64', rdp: { enabled: true }, portForwards: [{ proto: 'tcp', host: 33890, guest: 80 }] });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.rdp.enabled, true);
  assert.ok(vm.rdp.port > 33890, 'skips the port another forward uses');
  r = await api('POST', '/api/vms', { name: 'rdp-win2', os: 'windows', arch: 'aarch64', rdp: true });
  const vm2 = await r.json();
  assert.notEqual(vm2.rdp.port, vm.rdp.port, 'two VMs never share a port');
  // an edit that doesn't touch it keeps the port
  await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 });
  let after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rdp.port, vm.rdp.port);
  for (const bad of [
    { name: 'rdp-lx', os: 'linux', arch: 'aarch64', rdp: true },
    { name: 'rdp-br', os: 'windows', arch: 'aarch64', rdp: true, network: { mode: 'bridged', iface: 'en0' } },
  ]) assert.equal((await api('POST', '/api/vms', bad)).status, 400, bad.name);
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rdp.enabled, false);
  assert.equal(after.rdp.port, undefined);
  r = await api('GET', `/api/vms/${vm.id}/rdp/file`);
  assert.equal(r.status, 400, 'no .rdp file while it is off');
  await api('DELETE', `/api/vms/${vm.id}`);
  await api('DELETE', `/api/vms/${vm2.id}`);
});

test('importing a disk image provisions in the background', async () => {
  const r = await api('POST', '/api/vms', { name: 'imported', os: 'linux', arch: 'aarch64', sourceImage: 'disk.qcow2' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.ok(vm.status.pending);
});

test('ISO names cannot escape the library', async () => {
  const r = await fetch(`${BASE}/api/isos/upload?name=..%2F..%2Fevil.iso`, { method: 'PUT', headers: { cookie, 'x-vmm': '1' }, body: 'x' });
  const j = await r.json();
  assert.ok(!fs.existsSync(path.join(dataDir, '..', 'evil.iso')));
  assert.ok(!j.name || !j.name.includes('/'));
});

test('templates: lock, deploy linked clones, protect the base', async () => {
  let r = await api('POST', '/api/vms', { name: 'tpl-base', os: 'linux', arch: 'aarch64', diskGB: 8 });
  const base = await r.json();
  r = await api('POST', `/api/vms/${base.id}/template`, { on: true });
  assert.equal(r.status, 200);
  assert.ok(calls.includes(`POST /api/vms/${base.id}/template`));
  assert.equal((await api('POST', `/api/vms/${base.id}/start`)).status, 409, 'templates cannot start');
  r = await api('POST', `/api/vms/${base.id}/deploy`, { name: 'tpl-child', linked: true, start: false });
  const child = await r.json();
  assert.equal(r.status, 200, JSON.stringify(child));
  assert.equal(child.baseTemplate, base.id);
  assert.ok(!child.template);
  assert.equal((await api('DELETE', `/api/vms/${base.id}`)).status, 409, 'cannot delete a template with linked VMs');
  assert.equal((await api('POST', `/api/vms/${base.id}/template`, { on: false })).status, 409, 'cannot un-template with linked VMs');
  assert.equal((await api('POST', `/api/vms/${base.id}/deploy`, { name: '../x' })).status, 400);
  await api('DELETE', `/api/vms/${child.id}`);
  assert.equal((await api('DELETE', `/api/vms/${base.id}`)).status, 200);
});

test('network: bridged mode is validated', async () => {
  assert.equal((await api('POST', '/api/vms', { name: 'n1', os: 'linux', network: { mode: 'wifi' } })).status, 400);
  assert.equal((await api('POST', '/api/vms', { name: 'n2', os: 'linux', network: { mode: 'bridged', iface: 'en0; rm' } })).status, 400);
  const r = await api('POST', '/api/vms', { name: 'n3', os: 'linux', network: { mode: 'bridged', iface: 'en0' } });
  assert.deepEqual((await r.json()).network, { mode: 'bridged', iface: 'en0' });
});

test('backups: settings, back up now, list, restore as new VM', async () => {
  let r = await api('PUT', '/api/settings', { backupDir: '/Volumes/Backup/VMs', compress: true });
  assert.equal(r.status, 200);
  assert.equal((await api('PUT', '/api/settings', { backupDir: 'relative/path' })).status, 400);
  r = await api('PATCH', `/api/vms/${vmId}`, { backup: { schedule: 'weekly', time: '03:30', weekday: 0, keep: 4 } });
  assert.deepEqual((await r.json()).backup, { schedule: 'weekly', time: '03:30', weekday: 0, keep: 4 });
  assert.equal((await api('PATCH', `/api/vms/${vmId}`, { backup: { schedule: 'hourly' } })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vmId}/backup`)).status, 200);
  let vm;
  for (let i = 0; i < 40 && !vm?.lastBackup; i++) {
    await new Promise((res) => setTimeout(res, 250));
    vm = await (await api('GET', `/api/vms/${vmId}`)).json();
  }
  assert.equal(vm.lastBackup?.ok, true, JSON.stringify(vm.lastBackup));
  const list = await (await api('GET', '/api/backups')).json();
  assert.equal(list.backups[0].vmExists, false);
  r = await api('POST', '/api/backups/restore', { path: list.backups[0].path, name: 'restored' });
  const restored = await r.json();
  assert.equal(r.status, 200, JSON.stringify(restored));
  assert.notEqual(restored.id, vmId);
  for (const bad of ['../../etc', '../vms', './x', 'a/..', 'a/b/c', '']) {
    assert.equal((await api('POST', '/api/backups/restore', { path: bad, name: 'x' })).status, 400, bad);
    assert.equal((await api('DELETE', `/api/backups?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
});

test('sound: validated, off unless chosen, needs the VM stopped to change', async () => {
  assert.equal((await api('POST', '/api/vms', { name: 's1', os: 'linux', audio: 'loud' })).status, 400);
  let r = await api('POST', '/api/vms', { name: 's2', os: 'linux' });
  const lin = await r.json();
  assert.ok(!lin.audio || lin.audio === 'off', 'Linux VMs have no sound card unless chosen');
  fs.writeFileSync(path.join(dataDir, 'isos', 'ubuntu-26.04.1-desktop-arm64.iso'), 'x');
  r = await api('POST', '/api/vms', { name: 's2d', os: 'linux', iso: 'ubuntu-26.04.1-desktop-arm64.iso' });
  assert.equal((await r.json()).audio, 'auto', 'a Linux desktop ISO brings a sound card');
  r = await api('POST', '/api/vms', { name: 's2e', os: 'linux', iso: 'ubuntu-26.04.1-desktop-arm64.iso', audio: 'off' });
  assert.equal((await r.json()).audio, 'off', 'unless sound was turned off');
  r = await api('POST', '/api/vms', { name: 's3', os: 'windows' });
  assert.equal((await r.json()).audio, 'auto', 'new Windows VMs get sound');
  await api('POST', `/api/vms/${lin.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).status, 409);
  await api('POST', `/api/vms/${lin.id}/stop`);
  assert.equal((await (await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).json()).audio, 'auto');
  const c = await (await api('GET', `/api/vms/${lin.id}/console`)).json();
  assert.equal(c.audio, true);
});

test('console info: an emulated VM (x86-64 on an ARM64 Mac) says so, so typing slows down', async () => {
  const x = await (await api('POST', '/api/vms', { name: 'emu-x64', os: 'windows', arch: 'x86_64' })).json();
  const a = await (await api('POST', '/api/vms', { name: 'native-arm', os: 'windows', arch: 'aarch64' })).json();
  const cx = await (await api('GET', `/api/vms/${x.id}/console`)).json();
  const ca = await (await api('GET', `/api/vms/${a.id}/console`)).json();
  assert.equal(cx.arch, 'x86_64');
  assert.equal(cx.emulated, true);
  assert.equal(ca.emulated, false);
});

test('shared folders: validated, checked on the host, need the VM stopped', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'sh1', os: 'linux' })).json();
  for (const shares of [
    [{ tag: 'bad tag', path: '/x' }],
    [{ tag: 'a', path: 'relative' }],
    [{ tag: 'a', path: '/x/../etc' }],
    [{ tag: 'a', path: '/x' }, { tag: 'a', path: '/y' }],
    Array.from({ length: 9 }, (_, i) => ({ tag: `t${i}`, path: '/x' })),
  ]) assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { shares })).status, 400, JSON.stringify(shares));
  const r = await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] });
  assert.deepEqual((await r.json()).shares, [{ tag: 'code', path: '/Users/me/code', readonly: true, slot: 0 }]);
  assert.ok(calls.includes('POST /api/shares/check'), 'the runner checks the folder exists');
  // Windows VMs (and macOS ones) still need to be stopped; Linux VMs change them live (next test)
  const win = await (await api('POST', '/api/vms', { name: 'sh1w', os: 'windows' })).json();
  await api('PATCH', `/api/vms/${win.id}`, { shares: [{ tag: 'code', path: '/Users/me/code' }] });
  await api('POST', `/api/vms/${win.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${win.id}`, { shares: [] })).status, 409);
  await api('POST', `/api/vms/${win.id}/stop`);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/code/mount`, {})).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/nope/mount`, {})).status, 404);
  const c = await (await api('GET', `/api/vms/${vm.id}/console`)).json();
  assert.equal(c.clipboard, true);
  assert.equal(c.files, true);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('shared folders: a running Linux VM changes them live, each keeping its slot', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'sh2', os: 'linux' })).json();
  await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] });
  // a share keeps its PCI slot; a new one takes the first free slot
  let sh = (await (await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'docs', path: '/Users/me/docs' }, { tag: 'code', path: '/Users/me/code', readonly: true }] })).json()).shares;
  assert.deepEqual(sh.map((x) => [x.tag, x.slot]), [['docs', 1], ['code', 0]]);
  sh = (await (await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] })).json()).shares;
  assert.deepEqual(sh.map((x) => [x.tag, x.slot]), [['code', 0]]);
  await api('POST', `/api/vms/${vm.id}/start`);
  // running: the runner changes them live, with the old and the new folders
  const r = await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }, { tag: 'docs', path: '/Users/me/docs' }] });
  assert.equal(r.status, 200);
  const sent = JSON.parse(bodies[`POST /api/vms/${vm.id}/shares/live`]);
  assert.deepEqual(sent.oldShares.map((x) => x.tag), ['code']);
  assert.deepEqual(sent.spec.shares.map((x) => [x.tag, x.slot]), [['code', 0], ['docs', 1]]);
  // only the order changed: nothing to do live
  const before = calls.filter((c) => c.endsWith('/shares/live')).length;
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }, { tag: 'docs', path: '/Users/me/docs' }] })).status, 200);
  assert.equal(calls.filter((c) => c.endsWith('/shares/live')).length, before);
  // other hardware still needs the VM stopped
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 409);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('file transfer: proxied to the runner, QEMU VMs only, CSRF protected', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'ft1', os: 'linux' })).json();
  let r = await api('GET', `/api/vms/${vm.id}/files?path=/home`);
  assert.equal(r.status, 200);
  r = await fetch(`${BASE}/api/vms/${vm.id}/files?dir=/tmp&name=a.txt`, { method: 'PUT', headers: { cookie, 'content-type': 'application/octet-stream' }, body: 'hello' });
  assert.equal(r.status, 403, 'uploads need the CSRF header');
  r = await fetch(`${BASE}/api/vms/${vm.id}/files?dir=/tmp&name=a.txt`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'hello' });
  assert.equal(r.status, 200);
  assert.equal(uploads.at(-1), 'hello', 'the body reaches the runner unchanged');
  r = await fetch(`${BASE}/api/vms/${vm.id}/files/download?path=/tmp/a.txt`, { headers: { cookie } });
  assert.equal(await r.text(), 'file-bytes');
  assert.match(r.headers.get('content-disposition'), /attachment/);
});

test('backup schedule: daily, weekly, missed runs', async () => {
  const { backupDue } = await import('../src/schedule.js');
  const at = (s) => new Date(s);
  const daily = { backup: { schedule: 'daily', time: '03:00' } };
  assert.equal(backupDue(daily, at('2026-03-10T02:59:00')), false, 'not before the time');
  assert.equal(backupDue(daily, at('2026-03-10T03:00:00')), true);
  assert.equal(backupDue(daily, at('2026-03-10T15:00:00')), true, 'missed run catches up later that day');
  assert.equal(backupDue({ ...daily, lastBackup: { at: '2026-03-10T03:01:00' } }, at('2026-03-10T15:00:00')), false, 'once per day');
  assert.equal(backupDue({ ...daily, lastBackup: { at: '2026-03-09T03:01:00' } }, at('2026-03-10T03:05:00')), true);
  const weekly = { backup: { schedule: 'weekly', time: '01:30', weekday: 0 } }; // Sunday
  assert.equal(backupDue(weekly, at('2026-03-08T02:00:00')), true, 'Sunday');
  assert.equal(backupDue(weekly, at('2026-03-09T02:00:00')), false, 'Monday');
  assert.equal(backupDue({ ...daily, template: true }, at('2026-03-10T04:00:00')), false, 'templates are skipped');
  assert.equal(backupDue({ backup: { schedule: 'off' } }, at('2026-03-10T04:00:00')), false);
});

test('USB: validated, editable while running, attach/detach proxied', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'usb1', os: 'linux' })).json();
  for (const usb of [
    [{ vendorId: 'zzzz', productId: '0043' }],
    [{ vendorId: '2341', productId: '43' }],
    'nope',
    Array.from({ length: 9 }, (_, i) => ({ vendorId: '2341', productId: `000${i}` })),
  ]) assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { usb })).status, 400, JSON.stringify(usb));
  await api('POST', `/api/vms/${vm.id}/start`);
  // saved devices can change while running (they apply at the next start)
  let r = await api('PATCH', `/api/vms/${vm.id}`, { usb: [{ vendorId: '2341', productId: '0043', name: 'Arduino' }, { vendorId: '2341', productId: '0043' }] });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).usb, [{ vendorId: '2341', productId: '0043', name: 'Arduino' }], 'duplicates dropped');
  const host = await (await api('GET', '/api/usb/devices')).json();
  assert.equal(host.devices[0].name, 'Arduino Uno');
  assert.equal((await api('GET', `/api/vms/${vm.id}/usb`)).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/attach`, { vendorId: '2341', productId: '0043', bus: 2, addr: 3 }, { 'x-vmm': '' })).status, 403, 'CSRF header required');
  r = await api('POST', `/api/vms/${vm.id}/usb/attach`, { vendorId: '2341', productId: '0043', bus: 2, addr: 3, evil: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/usb/attach`]), { vendorId: '2341', productId: '0043', bus: 2, addr: 3 });
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/detach`, { id: 'usbh-2341-0043-b2-a3' })).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/zap`, {})).status, 404);
  const c = await (await api('GET', `/api/vms/${vm.id}/console`)).json();
  assert.equal(c.usb, true);
  await api('POST', `/api/vms/${vm.id}/stop`);
  // the saved device goes to the runner when the VM starts
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).usb, [{ vendorId: '2341', productId: '0043', name: 'Arduino' }]);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('3D: validated per OS, needs the VM stopped, sent to the runner, driver routes', async () => {
  for (const body of [
    { name: 'g1', os: 'linux', gpu3d: 'directx' },
    { name: 'g2', os: 'windows', arch: 'aarch64', gpu3d: 'opengl' },
    { name: 'g3', os: 'linux', arch: 'aarch64', gpu3d: 'neptune' },
    { name: 'g4', os: 'windows', arch: 'x86_64', gpu3d: 'vulkan' },
    { name: 'g5', os: 'linux', gpu3d: 'opengl', gpu3dHostmemMB: 99999 },
    { name: 'g6', os: 'linux', gpu3d: 'opengl', gpu3dDisplay: 'tv' },
  ]) assert.equal((await api('POST', '/api/vms', body)).status, 400, JSON.stringify(body));
  const lin = await (await api('POST', '/api/vms', { name: 'g-lin', os: 'linux', arch: 'aarch64', gpu3d: 'opengl', gpu3dDisplay: 'window' })).json();
  assert.equal(lin.gpu3d, 'opengl');
  await api('POST', `/api/vms/${lin.id}/start`);
  const spec = JSON.parse(bodies[`POST /api/vms/${lin.id}/start`]);
  assert.deepEqual([spec.gpu3d, spec.gpu3dDisplay, spec.gpu3dHostmemMB], ['opengl', 'window', 1024]);
  assert.equal((await api('PATCH', `/api/vms/${lin.id}`, { gpu3d: 'off' })).status, 409, 'hardware change needs the VM stopped');
  const c = await (await api('GET', `/api/vms/${lin.id}/console`)).json();
  assert.equal(c.window, true);
  assert.equal(c.audio, false, 'sound plays on the Mac in window mode');
  assert.equal((await api('POST', `/api/vms/${lin.id}/gpu-driver`, {})).status, 400, 'the driver is for Windows VMs');
  await api('POST', `/api/vms/${lin.id}/stop`);
  // existing VMs without the setting start with 3D off
  const plain = await (await api('POST', '/api/vms', { name: 'g-plain', os: 'linux' })).json();
  await api('POST', `/api/vms/${plain.id}/start`);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${plain.id}/start`]).gpu3d, 'off');
  await api('POST', `/api/vms/${plain.id}/stop`);
  const win = await (await api('POST', '/api/vms', { name: 'g-win', os: 'windows', arch: 'aarch64', gpu3d: 'neptune' })).json();
  assert.equal((await api('GET', `/api/vms/${win.id}/gpu-driver`)).status, 200);
  assert.equal((await api('POST', `/api/vms/${win.id}/gpu-driver`, { reboot: true, mode: 'evil' })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${win.id}/gpu-driver`]), { mode: 'neptune', reboot: true }, 'the mode comes from the VM, not the request');
});

test('tags and notes: cleaned, validated, searchable data on the VM', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-tags', os: 'linux', tags: [' Dev ', 'games', 'dev', '', 'C++ #1'], notes: 'x'.repeat(12000) })).json();
  assert.deepEqual(vm.tags, ['Dev', 'games', 'C++ #1'], 'trimmed, duplicates (any case) dropped');
  assert.equal(vm.notes.length, 10000);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: ['<script>'] })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: 'dev' })).status, 400, 'must be a list');
  const r = await (await api('PATCH', `/api/vms/${vm.id}`, { tags: null })).json();
  assert.deepEqual(r.tags, []);
  // tags and notes can change while the VM runs
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: ['live'], notes: 'hi' })).status, 200);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('extra disks: add, grow, remove; sent to the runner at start; QEMU only', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-disks', os: 'linux' })).json();
  let r = await (await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 20 })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/disks`]), { diskId: 'd1', sizeGB: 20, source: null });
  r = await (await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 5, source: 'disk.qcow2' })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/disks`]), { diskId: 'd2', sizeGB: 5, source: 'isos/disk.qcow2' });
  assert.deepEqual(r.disks.map((d) => [d.id, d.sizeGB, d.source || null]), [['d1', 20, null], ['d2', 5, 'disk.qcow2']]);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { source: 'missing.qcow2' })).status, 404);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { source: '../vms.json' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 0 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}/disks/d1`, { sizeGB: 10 })).status, 400, 'no shrinking');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}/disks/d1`, { sizeGB: 30 })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/resize`]), { diskGB: 30, diskId: 'd1' });
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/disks/d2`)).status, 200);
  assert.ok(calls.includes(`DELETE /api/vms/${vm.id}/disks/d2`));
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/disks/d7`)).status, 404);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).disks, [{ id: 'd1', sizeGB: 30 }]);
  await api('POST', `/api/vms/${vm.id}/stop`);
  // the freed slot is reused
  r = await (await api('POST', `/api/vms/${vm.id}/disks`, {})).json();
  assert.deepEqual(r.disks.map((d) => d.id), ['d1', 'd2']);
  const mac = await (await api('POST', '/api/vms', { name: 't-mac', os: 'macos' })).json();
  assert.equal((await api('POST', `/api/vms/${mac.id}/disks`, {})).status, 400);
  assert.equal((await api('POST', `/api/vms/${mac.id}/pause`)).status, 400);
});

test('discs: changed live while running, saved for the next start while stopped', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-media', os: 'linux' })).json();
  delete bodies[`POST /api/vms/${vm.id}/media`];
  let r = await (await api('PATCH', `/api/vms/${vm.id}`, { iso: 'test.iso' })).json();
  assert.equal(r.iso, 'test.iso');
  assert.equal(bodies[`POST /api/vms/${vm.id}/media`], undefined, 'stopped: nothing to change live');
  await api('POST', `/api/vms/${vm.id}/start`);
  r = await (await api('PATCH', `/api/vms/${vm.id}`, { extraIso: 'test.iso' })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/media`]), { slot: 1, iso: 'isos/test.iso' });
  r = await (await api('PATCH', `/api/vms/${vm.id}`, { iso: null })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/media`]), { slot: 0, iso: null });
  assert.equal(r.iso, null);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { iso: 'nope.iso' })).status, 400);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('pause, resume, suspend, discard; a suspended VM keeps its hardware', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-susp', os: 'linux' })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  let r = await (await api('POST', `/api/vms/${vm.id}/pause`)).json();
  assert.equal(r.status.paused, true);
  r = await (await api('POST', `/api/vms/${vm.id}/resume`)).json();
  assert.equal(r.status.paused, false);
  r = await (await api('POST', `/api/vms/${vm.id}/suspend`)).json();
  assert.equal(r.status.suspended, true);
  assert.equal(r.savedBytes, 1234);
  assert.equal(r.lastAction.action, 'suspend');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 409);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { iso: 'test.iso' })).status, 409);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { notes: 'still fine' })).status, 200, 'notes and tags are not hardware');
  r = await (await api('DELETE', `/api/vms/${vm.id}/suspend`)).json();
  assert.equal(r.status.suspended, false);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 200);
});

test('guest passwords: only a SHA-512 crypt hash is kept and sent to the runner; the API never shows it', async () => {
  const r = await api('POST', '/api/vms', { name: 'pw-vm', os: 'linux', cloudInit: { username: 'dev', password: 'hunter2 secret' } });
  assert.equal(r.status, 200);
  const vm = await r.json();
  assert.equal(vm.cloudInit.hasPassword, true);
  assert.equal(vm.cloudInit.password, undefined);
  assert.equal(vm.cloudInit.passwordHash, undefined);
  const listed = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(listed.cloudInit.passwordHash, undefined);
  assert.doesNotMatch(JSON.stringify(listed), /hunter2/);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === vm.id);
  assert.match(stored.cloudInit.passwordHash, /^\$6\$[^$]+\$[./0-9A-Za-z]{86}$/);
  assert.equal(stored.cloudInit.password, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8'), /hunter2/);
  assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.cloudInit.passwordHash, stored.cloudInit.passwordHash);
  assert.equal(spec.cloudInit.password, undefined);
  await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
});

test('sandbox: needs a Linux template, resolves it by name, sends a locked-down spec, protects the template', async () => {
  let r = await api('POST', '/api/sandbox/runs', { command: 'npm test', source: { type: 'folder', path: '/tmp' }, template: 'nope' });
  assert.equal(r.status, 400);
  const vm = await (await api('POST', '/api/vms', { name: 'sbx-base', os: 'linux', cloudInit: { username: 'coder', password: 'pw' } })).json();
  { const t = await api('POST', `/api/vms/${vm.id}/template`, { on: true }); assert.equal(t.status, 200, await t.text()); }
  const tpls = await (await api('GET', '/api/sandbox/templates')).json();
  assert.ok(tpls.some((t) => t.id === vm.id && t.user === 'coder'));
  r = await api('POST', '/api/sandbox/runs', { command: 'npm test', source: { type: 'folder', path: '/tmp' }, template: 'sbx-base', network: 'none', keep: 'on-failure', timeoutSec: 60 });
  assert.equal(r.status, 200);
  const sent = JSON.parse(bodies['POST /api/sandbox/runs']);
  assert.equal(sent.template.id, vm.id);
  assert.equal(sent.template.spec.id, vm.id, 'the template spec goes to the runner');
  assert.equal(sent.user, 'coder');
  assert.deepEqual([sent.command, sent.network, sent.keep, sent.timeoutSec], ['npm test', 'none', 'on-failure', 60]);
  const run = await r.json();
  // the template can't be converted back or deleted while a run uses it
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 409);
  assert.equal((await api('DELETE', `/api/vms/${vm.id}`)).status, 409);
  // re-run repeats the request
  delete bodies['POST /api/sandbox/runs'];
  assert.equal((await api('POST', `/api/sandbox/runs/${run.id}/rerun`)).status, 200);
  assert.equal(JSON.parse(bodies['POST /api/sandbox/runs']).command, 'npm test');
  for (const x of sandboxRuns) await api('POST', `/api/sandbox/runs/${x.id}/cancel`);
  // a file check makes its copy from a template too
  fileChecks.push({ id: 'fck00000001', state: 'running', final: false, template: { id: vm.id, name: 'sbx-base' } });
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 409);
  r = await api('DELETE', `/api/vms/${vm.id}`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /file check is using this template/);
  fileChecks[0].final = true;
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 200, 'free again once runs are done');
  // default template setting
  await api('POST', `/api/vms/${vm.id}/template`, { on: true });
  assert.equal((await api('PUT', '/api/sandbox/settings', { template: vm.id })).status, 200);
  assert.equal((await api('PUT', '/api/sandbox/settings', { template: 'zzzz9999' })).status, 400);
});

test('sandbox: a run that kept its VM puts it on the Machines page', async () => {
  const tpl = (await (await api('GET', '/api/sandbox/templates')).json())[0];
  sandboxRuns.push({ id: 'sbxkept0001', state: 'failed', final: true, command: 'pytest', template: { id: tpl.id, name: tpl.name },
    keptVm: { id: 'sbxkept0001', name: 'sandbox-kept0001', spec: { os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, cloudInit: { username: 'coder' } } } });
  await api('GET', '/api/sandbox/runs');
  const vms = await (await api('GET', '/api/vms')).json();
  const kept = vms.find((v) => v.id === 'sbxkept0001');
  assert.ok(kept, 'kept VM listed');
  assert.deepEqual(kept.tags, ['sandbox']);
  assert.equal(kept.baseTemplate, tpl.id, 'linked to the template, which then stays locked');
  await api('GET', '/api/sandbox/runs');
  assert.equal((await (await api('GET', '/api/vms')).json()).filter((v) => v.id === 'sbxkept0001').length, 1, 'added once');
});

test('sandbox: a VM kept from a run without internet stays isolated', async () => {
  const tpl = (await (await api('GET', '/api/sandbox/templates')).json())[0];
  sandboxRuns.push({ id: 'sbxkept0002', state: 'failed', final: true, command: 'pytest', network: 'none', template: { id: tpl.id, name: tpl.name },
    keptVm: { id: 'sbxkept0002', name: 'sandbox-kept0002', spec: { os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20 } } });
  await api('GET', '/api/sandbox/runs');
  const kept = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === 'sbxkept0002');
  assert.equal(kept.isolated, true);
  assert.deepEqual(kept.network, { mode: 'none' }, 'no NAT: it held untrusted code');
  assert.deepEqual(kept.tags, ['sandbox', 'isolated']);
  assert.equal((await api('PATCH', '/api/vms/sbxkept0002', { network: { mode: 'nat' } })).status, 400);
});

test('isolated VM: turning it on switches off everything that reaches the Mac, and it stays on', async () => {
  let r = await api('POST', '/api/vms', { name: 'shady', os: 'windows', arch: 'aarch64', network: { mode: 'nat' }, clipboard: true, audio: 'hda' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  r = await api('PATCH', `/api/vms/${vm.id}`, { isolated: true });
  const iso = await r.json();
  assert.equal(r.status, 200, JSON.stringify(iso));
  assert.equal(iso.isolated, true);
  assert.deepEqual(iso.network, { mode: 'none' });
  assert.equal(iso.clipboard, false);
  assert.equal(iso.audio, 'off');
  for (const [k, v] of [['network', { mode: 'nat' }], ['network', { mode: 'bridged', iface: 'en0' }], ['nics', [{ mode: 'nat' }]],
    ['shares', [{ tag: 'home', path: '/Users/x' }]], ['usb', [{ vendorId: '05ac', productId: '12a8' }]], ['portForwards', [{ host: 2222, guest: 22 }]],
    ['clipboard', true], ['audio', 'hda'], ['rdp', { enabled: true }], ['isolated', false]]) {
    r = await api('PATCH', `/api/vms/${vm.id}`, { [k]: v });
    assert.equal(r.status, 400, `${k} refused`);
  }
  r = await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'internal', name: 'lab' } });
  assert.equal(r.status, 200, 'an internal network is allowed');
  await api('POST', `/api/vms/${vm.id}/start`);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).spec || JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.isolated, true, 'the runner is told, so it locks the VM down too');
  await api('DELETE', `/api/vms/${vm.id}`);
});

// ---------- 4.0: storage locations, appliances, move, export, networking ----------
const waitFor = async (fn, ms = 5000) => {
  for (let i = 0; i < ms / 50; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

test('file checks: need a test template, refuse fake internet until it is set up, stream the file to the runner', async () => {
  let r = await fetch(`${BASE}/api/filechecks?name=a.exe`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'MZ' });
  assert.equal(r.status, 400, 'no test template yet');
  r = await api('POST', '/api/vms', { name: 'fc-tpl', os: 'linux', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  running.add(vm.id);
  checkReadiness = { os: 'linux', ready: true, items: [] };
  await api('GET', `/api/vms/${vm.id}/check-readiness`);
  running.delete(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 200);
  const put = (q) => fetch(`${BASE}/api/filechecks?${new URLSearchParams(q)}`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'MZ-bytes' });
  r = await put({ template: vm.id, name: 'a.exe', network: 'fakenet' });
  assert.equal(r.status, 409, 'fake internet must be set up first');
  r = await put({ template: vm.id, name: 'a.exe', durationSec: '120' });
  assert.equal(r.status, 200, await r.clone().text());
  const created = JSON.parse(bodies['POST /api/filechecks']);
  assert.equal(created.template.id, vm.id);
  assert.equal(created.template.spec.isolated, true);
  assert.equal(created.network, 'none');
  assert.equal(created.fileName, 'a.exe');
  assert.ok(uploads.some((u) => String(u) === 'MZ-bytes'), 'the file went to the runner');
  assert.equal((await api('GET', '/api/filechecks/../x')).status, 404);
  assert.equal((await api('GET', '/api/filechecks/fckzz/log')).status, 400);
  await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 200);
  assert.ok((await (await api('GET', '/api/check-templates')).json()).some((t) => t.id === vm.id), 'a former test template can be made one again');
  await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('test templates: checked while running, made while shut down, isolated for good', async () => {
  let r = await api('POST', '/api/vms', { name: 'check-win', os: 'windows', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not before a readiness check');
  assert.equal((await api('GET', `/api/vms/${vm.id}/check-readiness`)).status, 409, 'the check needs the VM running');
  running.add(vm.id);
  checkReadiness = { os: 'windows', ready: false, items: [{ id: 'exec', ok: false, blocking: true, label: 'PowerShell runs in the VM' }] };
  r = await api('GET', `/api/vms/${vm.id}/check-readiness`);
  assert.equal((await r.json()).ready, false);
  running.delete(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not while something blocking is missing');
  running.add(vm.id);
  checkReadiness = { os: 'windows', ready: true, items: [{ id: 'agent', ok: true, blocking: false, label: 'The guest agent answers' }] };
  assert.equal((await (await api('GET', `/api/vms/${vm.id}/check-readiness`)).json()).ready, true);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not while it runs');
  running.delete(vm.id);
  r = await api('POST', `/api/vms/${vm.id}/check-template`);
  const tpl = await r.json();
  assert.equal(r.status, 200, JSON.stringify(tpl));
  assert.equal(tpl.template, true);
  assert.equal(tpl.isolated, true);
  assert.equal(tpl.network.mode, 'none');
  assert.ok(tpl.tags.includes('test-template'));
  const list = await (await api('GET', '/api/check-templates')).json();
  assert.ok(list.some((t) => t.id === vm.id && t.os === 'windows'));
  const sbx = await (await api('GET', '/api/sandbox/templates')).json();
  assert.ok(!sbx.some((t) => t.id === vm.id), 'not offered for code test runs, which may need internet');
  r = await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  r = await api('GET', `/api/vms/${vm.id}`);
  const back = await r.json();
  assert.equal(back.checkTemplate, undefined, 'the test-template flag is cleared');
  assert.ok(!(back.tags || []).includes('test-template'), 'the test-template tag is removed');
  assert.equal(back.isolated, true, 'isolation stays on: that part is one-way');
  const cleared = await (await api('GET', '/api/check-templates')).json();
  assert.ok(!cleared.some((t) => t.id === vm.id), 'no longer listed as a test template');
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('fake internet: the helper sets itself up, then lives only on the fakenet network', async () => {
  const { fakenetUserData, FAKENET_UP, INETSIM_CONF } = await import('../src/fakenet.js');
  const ud = fakenetUserData();
  assert.ok(ud.startsWith('#cloud-config\n'));
  assert.match(ud, /packages: \[inetsim, dnsmasq-base, iptables, qemu-guest-agent\]/);
  assert.match(ud, /power_state:\n  mode: poweroff/, 'it shuts down when set up');
  assert.match(ud, /touch \/etc\/fakenet\/ready/);
  assert.doesNotMatch(ud, /\t/, 'YAML has no tabs');
  assert.match(FAKENET_UP, /--to-destination 10\.66\.0\.1/);
  assert.match(FAKENET_UP, /ip_forward=0/, 'the helper never routes anything on');
  assert.match(INETSIM_CONF, /^service_bind_address 10\.66\.0\.1$/m);
  assert.match(FAKENET_UP, /^dnsmasq .*--address=\/#\/10\.66\.0\.1 /m, 'every name resolves to the helper');
  assert.doesNotMatch(INETSIM_CONF, /start_service dns/, "INetSim's DNS dies with Ubuntu 24.04's Net::DNS");
  assert.match(INETSIM_CONF, /^http_default_fakefile sample\.html text\/html$/m, 'any address gets a page, not a 404');
  assert.match(INETSIM_CONF, /^https_default_fakefile sample\.html text\/html$/m);
  assert.match(ud, /mask, systemd-networkd-wait-online\.service/, 'starts without waiting for a network');

  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'none');
  assert.equal((await api('POST', '/api/fake-internet/finish')).status, 404);
  // the Ubuntu cloud image is already in the library, so the helper doesn't wait for a download
  for (const a of ['arm64', 'amd64']) fs.writeFileSync(path.join(dataDir, 'isos', `ubuntu-24.04-server-cloudimg-${a}.img`), 'img');
  let r = await api('POST', '/api/fake-internet');
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.deepEqual(vm.tags, ['fake-internet']);
  assert.deepEqual(vm.portForwards, [], 'nobody logs in, so no SSH forward');
  assert.equal(vm.network.mode, 'nat', 'it needs the internet once, to install its tools');
  assert.equal((await api('POST', '/api/fake-internet')).status, 409, 'only one helper');
  assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
  running.add(vm.id);
  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'setting-up');
  assert.equal((await api('POST', '/api/fake-internet/finish')).status, 409, 'not while it is still setting up');
  running.delete(vm.id); // it powered itself off
  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'setup-done');
  r = await api('POST', '/api/fake-internet/finish');
  const done = await r.json();
  assert.equal(r.status, 200, JSON.stringify(done));
  assert.equal(done.isolated, true);
  assert.equal(done.network.mode, 'internal');
  assert.equal(done.network.name, 'fakenet');
  const f = await (await api('GET', '/api/fake-internet')).json();
  assert.equal(f.state, 'ready');
  assert.equal(f.address, '10.66.0.1');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'nat' } })).status, 400, 'it never gets real internet again');
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev', password: 'x' }, extra: { isolated: false, fakenet: { stage: 'ready' } } });
  const plain = await r.json();
  assert.equal(plain.fakenet, undefined, 'a request body can not set fields only StackMini sets');
  await api('DELETE', `/api/vms/${plain.id}`);
  await api('DELETE', `/api/vms/${vm.id}`);
  for (const a of ['arm64', 'amd64']) fs.rmSync(path.join(dataDir, 'isos', `ubuntu-24.04-server-cloudimg-${a}.img`), { force: true });
});


test('storage locations are kept by the runner; paths are checked', async () => {
  let r = await api('PUT', '/api/storage', { vmsDir: '/Volumes/External/VMs', isoDir: '/Volumes/External/ISOs', moveIsos: true });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies['PUT /api/storage']), { vmsDir: '/Volumes/External/VMs', isoDir: '/Volumes/External/ISOs', moveIsos: true });
  for (const bad of ['relative/path', '/a/../b']) assert.equal((await api('PUT', '/api/storage', { vmsDir: bad })).status, 400, bad);
  r = await api('PUT', '/api/storage', { vmsDir: '' });
  assert.deepEqual(JSON.parse(bodies['PUT /api/storage']), { vmsDir: null }, 'empty means the default');
  assert.equal((await api('GET', '/api/storage')).status, 200);
});

test('a new VM can be created in its own folder', async () => {
  const r = await api('POST', '/api/vms', { name: 'located', os: 'linux', arch: 'aarch64', location: '/Volumes/Fast/VMs' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]).location, '/Volumes/Fast/VMs');
  assert.equal((await api('POST', '/api/vms', { name: 'bad', os: 'linux', location: 'nope' })).status, 400);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('network modes: internal network and no network; macOS VMs only NAT/bridged', async () => {
  let r = await api('POST', '/api/vms', { name: 'lab1', os: 'linux', arch: 'aarch64', network: { mode: 'internal', name: 'lab' }, bootMenu: true });
  const vm = await r.json();
  assert.deepEqual(vm.network, { mode: 'internal', iface: null, name: 'lab' });
  assert.equal(vm.bootMenu, true);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]).bootMenu, true);
  r = await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'none' } });
  assert.deepEqual((await r.json()).network, { mode: 'none', iface: null });
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'internal', name: 'bad name!' } })).status, 400);
  assert.equal((await api('POST', '/api/vms', { name: 'mac', os: 'macos', network: { mode: 'internal' } })).status, 400);
  // cable: live, QEMU only
  await api('POST', `/api/vms/${vm.id}/start`);
  r = await api('POST', `/api/vms/${vm.id}/cable`, { connected: false });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/link`]), { up: false });
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('import an appliance (.ova) from the library', async () => {
  fs.writeFileSync(path.join(dataDir, 'isos', 'vbox.ova'), 'x');
  const lib = await (await api('GET', '/api/isos')).json();
  assert.equal(lib.isos.find((i) => i.name === 'vbox.ova').kind, 'appliance');
  assert.equal((await api('POST', '/api/appliances/import', { name: 'test.iso' })).status, 400);
  const r = await api('POST', '/api/appliances/import', { name: 'vbox.ova', location: '/Volumes/X' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.name, 'From VirtualBox');
  assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
  const done = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual([done.os, done.arch, done.firmware, done.cpus, done.memoryMB, done.diskGB, done.diskBus, done.nic], ['windows', 'x86_64', 'uefi', 2, 4096, 40, 'nvme', 'e1000e']);
  assert.deepEqual(done.disks.map((d) => [d.id, d.sizeGB]), [['d1', 10]]);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/import-appliance`]), { name: 'vbox.ova', location: '/Volumes/X', vmName: 'From VirtualBox' });
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('export, move and compact a VM', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'Exp Me', os: 'linux', arch: 'aarch64' })).json();
  let r = await api('POST', `/api/vms/${vm.id}/export`, {});
  assert.equal(r.status, 200);
  assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${vm.id}`)).json()).exportJob?.state === 'done'));
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/export`]).fileName, 'Exp-Me.ova');
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/export`]).spec.id, vm.id);
  r = await api('POST', `/api/vms/${vm.id}/move`, { location: '/Volumes/Big/VMs' });
  assert.equal((await r.json()).status.pending.stage, 'moving');
  assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${vm.id}`)).json()).lastMove?.ok));
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/move`]), { location: '/Volumes/Big/VMs', name: 'Exp Me' });
  r = await api('POST', `/api/vms/${vm.id}/compact`);
  assert.equal((await r.json()).compact.savedBytes, 5);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('POST', `/api/vms/${vm.id}/move`, { location: '/x' })).status, 409, 'running VMs are not moved');
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('a live snapshot restore sends the spec, so a stopped VM can start from it', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'snappy', os: 'linux', arch: 'aarch64' })).json();
  const r = await api('POST', `/api/vms/${vm.id}/snapshots/s1/restore`);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/snapshots/s1/restore`]).spec.id, vm.id);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('library files download through the runner', async () => {
  const r = await api('GET', '/api/isos/test.iso/download');
  assert.equal(r.status, 200);
  assert.ok(calls.includes('GET /api/isos/test.iso/download'));
  assert.equal((await api('GET', '/api/isos/..%2Fx.iso/download')).status, 400);
});

test('hardware: CPU limit, priority, extra network cards and monitors are validated; the CPU limit changes live', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'hw', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpuCap: 5 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpuPriority: 'realtime' })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { monitors: 5 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'nat' }, { mode: 'nat' }, { mode: 'nat' }, { mode: 'nat' }] })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'nat', model: 'evil' }] })).status, 400);
  let r = await (await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'internal', name: 'lab' }, { mode: 'nat', model: 'e1000' }], monitors: 2 })).json();
  assert.equal(r.nics.length, 2);
  assert.equal(r.monitors, 2);
  await api('POST', `/api/vms/${vm.id}/start`);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.nics.length, 2);
  assert.equal(spec.monitors, 2);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { monitors: 1 })).status, 409, 'hardware needs a stop');
  r = await api('PATCH', `/api/vms/${vm.id}`, { cpuCap: 50, cpuPriority: 'low' });
  assert.equal(r.status, 200, 'the CPU limit changes while running');
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/cpu-limit`]), { cap: 50, priority: 'low' });
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('encryption: passwords must match, wrong unlock is refused, state is kept', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'secret', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'short', confirm: 'short' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'right password', confirm: 'other password' })).status, 400);
  let r = await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'right password', confirm: 'right password' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).encrypted, true);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/encrypt`]), { password: 'right password' });
  assert.equal((await api('POST', `/api/vms/${vm.id}/unlock`, { password: 'nope nope' })).status, 403);
  assert.equal((await api('POST', `/api/vms/${vm.id}/unlock`, { password: 'right password' })).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/password`, { oldPassword: 'right password', newPassword: 'new password', confirm: 'typo password' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/password`, { oldPassword: 'right password', newPassword: 'new password', confirm: 'new password' })).status, 200);
  r = await api('POST', `/api/vms/${vm.id}/decrypt`, {});
  assert.equal((await r.json()).encrypted, false);
  // encrypt, password change and decrypt are in the audit log, never a password
  const raw = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  for (const pw of ['right password', 'new password']) assert.ok(!raw.includes(pw), 'no password in the audit log');
  const acts = raw.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.vmId === vm.id).map((e) => e.action);
  assert.deepEqual(acts.filter((a) => ['encrypt', 'password-change', 'decrypt'].includes(a)), ['encrypt', 'password-change', 'decrypt']);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('live migration: source drives the other Mac; destination accepts with an API token', async () => {
  // a fake "other Mac" that records what it's asked
  const seen = [];
  const other = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/host') return res.end(JSON.stringify({ connected: true, hostname: 'other-mac', hostArch: 'aarch64' }));
      if (req.url === '/api/migrations/incoming') return res.end(JSON.stringify({ ok: true, nbdPort: 6000, migPort: 6001, key: 'cd'.repeat(32), exports: ['hd0'] }));
      res.end('{"ok":true}');
    });
  }).listen(0);
  await new Promise((r) => other.on('listening', r));
  try {
    const vm = await (await api('POST', '/api/vms', { name: 'mover', os: 'linux', arch: 'aarch64', cpus: 2 })).json();
    const url = `http://127.0.0.1:${other.address().port}`;
    assert.equal((await api('POST', `/api/vms/${vm.id}/migrate`, { url, token: 'vmm_abc' })).status, 409, 'must be running');
    await api('POST', `/api/vms/${vm.id}/start`);
    assert.equal((await api('POST', `/api/vms/${vm.id}/migrate`, { url: 'ftp://x', token: 'vmm_abc' })).status, 400);
    assert.equal((await api('POST', `/api/vms/${vm.id}/migrate`, { url, token: 'nope' })).status, 400);
    assert.equal((await (await api('PATCH', `/api/vms/${vm.id}`, { restartOnCrash: true })).json()).restartOnCrash, true);
    const r = await api('POST', `/api/vms/${vm.id}/migrate`, { url, token: 'vmm_abc' });
    assert.equal(r.status, 200);
    assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${vm.id}`)).json()).migration?.state === 'done'));
    assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).restartOnCrash, false, 'the old copy must never start by itself');
    const inc = seen.find((x) => x.url === '/api/migrations/incoming');
    assert.equal(inc.auth, 'Bearer vmm_abc');
    assert.equal(inc.body.id, vm.id);
    assert.equal(inc.body.vm.cpus, 2);
    assert.equal(inc.body.info.disks[0].drive, 'hd0');
    assert.ok(seen.some((x) => x.url === `/api/migrations/${vm.id}/finish`));
    const out = JSON.parse(bodies[`POST /api/vms/${vm.id}/migrate-out`]);
    assert.deepEqual(out.target, { ok: true, nbdPort: 6000, migPort: 6001, key: 'cd'.repeat(32), exports: ['hd0'], host: '127.0.0.1' });
    const after = await (await api('GET', `/api/vms/${vm.id}`)).json();
    assert.equal(after.autostart, false, 'the old copy never starts by itself');
    await api('POST', `/api/vms/${vm.id}/stop`);
    await api('DELETE', `/api/vms/${vm.id}`);

    // destination side, with an API token
    const t = await (await api('POST', '/api/tokens', { name: 'mig' })).json();
    const bearer = { authorization: `Bearer ${t.token}` };
    const call = (u, b) => fetch(BASE + u, { method: 'POST', headers: { 'content-type': 'application/json', ...bearer }, body: JSON.stringify(b) });
    let d = await call('/api/migrations/incoming', { id: 'abcd0001', vm: { name: 'arrived', os: 'linux', arch: 'aarch64', cpus: 3, memoryMB: 2048, diskGB: 8, disks: [{ id: 'd1', sizeGB: 2 }] }, info: { hostArch: 'aarch64', disks: [{ drive: 'hd0', sizeBytes: 8 << 30 }] } });
    assert.equal(d.status, 200);
    assert.equal((await d.json()).migPort, 5001);
    let v = await (await api('GET', '/api/vms/abcd0001')).json();
    assert.equal(v.status.pending.stage, 'migrating');
    assert.equal(v.cpus, 3);
    assert.equal((await call('/api/migrations/incoming', { id: 'abcd0001', vm: { name: 'again' } })).status, 409, 'ids are unique');
    assert.equal((await call('/api/migrations/incoming', { id: 'abcd0002', vm: { name: 'x86' }, info: { hostArch: 'x86_64' } })).status, 409, 'same kind of Mac only');
    d = await call('/api/migrations/abcd0001/finish', {});
    assert.equal(d.status, 200);
    v = await (await api('GET', '/api/vms/abcd0001')).json();
    assert.equal(v.pending, undefined);
    assert.equal((await call('/api/migrations/abcd0001/abort', {})).status, 404, 'an arrived VM is not aborted');
    await api('DELETE', '/api/vms/abcd0001');
    await api('DELETE', `/api/tokens/${t.id}`);
  } finally {
    other.close();
  }
});

test('console typing: shifted characters press Shift with the right physical key', async () => {
  const { keyEvents, typeInto } = await import('../public/typekeys.js');
  assert.deepEqual(keyEvents(':'), [[0xffe1, 'ShiftLeft', true], [0x3a, 'Semicolon', true], [0x3a, 'Semicolon', false], [0xffe1, 'ShiftLeft', false]]);
  assert.deepEqual(keyEvents(';'), [[0x3b, 'Semicolon', true], [0x3b, 'Semicolon', false]]);
  assert.deepEqual(keyEvents('B').map((e) => e[1]), ['ShiftLeft', 'KeyB', 'KeyB', 'ShiftLeft']);
  assert.deepEqual(keyEvents('(').map((e) => e[1]), ['ShiftLeft', 'Digit9', 'Digit9', 'ShiftLeft']);
  assert.deepEqual(keyEvents('\n'), [[0xff0d, 'Enter', true], [0xff0d, 'Enter', false]]);
  assert.deepEqual(keyEvents('\t')[0], [0xff09, 'Tab', true]);
  const sent = [];
  await typeInto({ sendKey: (...a) => sent.push(a) }, 'a:B"?');
  const downs = sent.filter((e) => e[2]).map((e) => e[1]);
  assert.deepEqual(downs, ['KeyA', 'ShiftLeft', 'Semicolon', 'ShiftLeft', 'KeyB', 'ShiftLeft', 'Quote', 'ShiftLeft', 'Slash']);
  assert.equal(sent.filter((e) => e[1] === 'ShiftLeft' && e[2]).length, sent.filter((e) => e[1] === 'ShiftLeft' && !e[2]).length);
  // QEMU keeps a short queue of keys and drops what doesn't fit: long text needs a wait after every key event
  const many = [], from = Date.now();
  await typeInto({ sendKey: () => many.push(Date.now() - from) }, 'abcdefghij');
  assert.ok(many.at(-1) >= 19 * 10, `20 key events in ${many.at(-1)} ms`);
  // an emulated guest gets each key held and more time between keys, with the same key presses
  const slow = [], at = [];
  const t0 = Date.now();
  await typeInto({ sendKey: (...a) => { slow.push(a); at.push(Date.now() - t0); } }, 'ab', { slow: true });
  assert.deepEqual(slow, [...keyEvents('a'), ...keyEvents('b')]);
  assert.ok(at[1] - at[0] >= 25, `key held ${at[1] - at[0]} ms`);
  assert.ok(at[2] - at[1] >= 45, `gap ${at[2] - at[1]} ms`);
});

test('Windows local account: only the name is saved, the password goes to the runner once', async () => {
  for (const name of ['Administrator', 'a@b', 'x'.repeat(21)]) {
    assert.equal((await api('POST', '/api/vms', { name: 'w-bad', os: 'windows', localAccount: { name } })).status, 400, name);
  }
  const r = await api('POST', '/api/vms', { name: 'w-local', os: 'windows', arch: 'aarch64', localAccount: { name: 'vmtest', password: 'pw-secret-1' } });
  assert.equal(r.status, 200);
  const vm = await r.json();
  assert.deepEqual(vm.localAccount, { name: 'vmtest' });
  const prep = JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]);
  assert.deepEqual(prep.localAccount, { name: 'vmtest', password: 'pw-secret-1' });
  const saved = fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8');
  assert.match(saved, /"vmtest"/);
  assert.doesNotMatch(saved, /pw-secret-1/);
  await api('POST', `/api/vms/${vm.id}/start`);
  const start = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.deepEqual(start.localAccount, { name: 'vmtest' });
  // default user name when it's left empty; Linux VMs ignore it
  const d = await (await api('POST', '/api/vms', { name: 'w-default', os: 'windows', localAccount: { name: '' } })).json();
  assert.deepEqual(d.localAccount, { name: 'user' });
  const l = await (await api('POST', '/api/vms', { name: 'l-local', os: 'linux', localAccount: { name: 'vmtest' } })).json();
  assert.equal(l.localAccount, undefined);
});

test('templates: never erased while a linked clone in Recently deleted still needs them', async () => {
  const mk = async (name) => (await (await api('POST', '/api/vms', { name, os: 'linux', arch: 'aarch64', cpus: 1, memoryMB: 512, diskGB: 4 })).json());
  const settled = async (id) => { for (let i = 0; i < 50; i++) { const v = await (await api('GET', `/api/vms/${id}`)).json(); if (!v.pending) return v; await new Promise((r) => setTimeout(r, 40)); } };
  const tpl = await mk('base-tpl');
  assert.equal((await api('POST', `/api/vms/${tpl.id}/template`, { on: true })).status, 200);
  const child = await (await api('POST', `/api/vms/${tpl.id}/deploy`, { name: 'linked-child', linked: true, start: false })).json();
  assert.equal((await settled(child.id)).baseTemplate, tpl.id);
  const keyOf = async (id) => (await (await api('GET', '/api/trash')).json()).items.find((i) => i.id === id)?.key;
  assert.equal((await api('DELETE', `/api/vms/${child.id}`)).status, 200);
  let r = await api('DELETE', `/api/vms/${tpl.id}?permanent=1`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /linked-child/);
  assert.equal((await api('POST', `/api/vms/${tpl.id}/template`, { on: false })).status, 409, 'its disk must not become writable either');
  // both can go to Recently deleted; then the template can't be erased first, and it is restored first
  assert.equal((await api('DELETE', `/api/vms/${tpl.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/trash/${await keyOf(tpl.id)}`)).status, 409);
  r = await api('POST', `/api/trash/${await keyOf(child.id)}/restore`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /base-tpl.*Restore the template first/);
  assert.equal((await api('POST', `/api/trash/${await keyOf(tpl.id)}/restore`)).status, 200);
  assert.equal((await api('POST', `/api/trash/${await keyOf(child.id)}/restore`)).status, 200);
  for (const id of [child.id, tpl.id]) assert.equal((await api('DELETE', `/api/vms/${id}?permanent=1`)).status, 200);
});

test('start: a locked VM asks for its password and is not shown as a failed start', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'locked-start', os: 'linux', arch: 'aarch64', cpus: 1, memoryMB: 512, diskGB: 4 })).json();
  for (const [status, shown] of [[500, true], [423, false]]) {
    startFails.set(vm.id, status);
    assert.equal((await api('POST', `/api/vms/${vm.id}/start`, {})).status, status);
    const v = await (await api('GET', `/api/vms/${vm.id}`)).json();
    assert.equal(!!v.status.startError, shown, `after ${status}`);
  }
  startFails.delete(vm.id);
  await api('DELETE', `/api/vms/${vm.id}?permanent=1`);
});

test('delete: to Recently deleted by default, restore, permanent delete, empty, all in the audit log', async () => {
  const mk = async (name) => (await (await api('POST', '/api/vms', { name, os: 'linux', diskGB: 4 })).json());
  const a = await mk('trash-a');
  let r = await api('DELETE', `/api/vms/${a.id}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, permanent: false });
  assert.ok(calls.includes(`POST /api/vms/${a.id}/trash`), 'a normal delete goes to the trash');
  assert.ok(!calls.includes(`DELETE /api/vms/${a.id}`), 'and does not erase');
  assert.equal(JSON.parse(bodies[`POST /api/vms/${a.id}/trash`]).entry.name, 'trash-a', 'the saved settings go with it');
  assert.equal((await api('GET', `/api/vms/${a.id}`)).status, 404);
  let t = await (await api('GET', '/api/trash')).json();
  const item = t.items.find((i) => i.id === a.id);
  assert.equal(item.name, 'trash-a');
  assert.equal(item.os, 'linux');
  assert.equal(item.entry, undefined, 'the saved settings are not sent to the page');
  // restore brings it back, not autostarting
  r = await api('POST', `/api/trash/${item.key}/restore`);
  assert.equal(r.status, 200);
  const back = await r.json();
  assert.equal(back.id, a.id);
  assert.equal(back.name, 'trash-a');
  assert.equal(back.autostart, false);
  assert.equal((await api('GET', `/api/vms/${a.id}`)).status, 200);
  assert.equal((await api('POST', '/api/trash/../../x/restore')).status, 404);
  // permanent delete skips the trash
  r = await api('DELETE', `/api/vms/${a.id}?permanent=1`);
  assert.deepEqual(await r.json(), { ok: true, permanent: true });
  assert.ok(calls.includes(`DELETE /api/vms/${a.id}`));
  // delete from the trash, and empty it
  const b = await mk('trash-b'), c = await mk('trash-c');
  await api('DELETE', `/api/vms/${b.id}`);
  await api('DELETE', `/api/vms/${c.id}`);
  t = await (await api('GET', '/api/trash')).json();
  const kb = t.items.find((i) => i.id === b.id).key;
  assert.equal((await api('DELETE', `/api/trash/${kb}`)).status, 200);
  r = await (await api('DELETE', '/api/trash')).json();
  assert.ok(r.erased >= 1, 'other tests\' deleted VMs are in there too');
  assert.deepEqual(r.errors, []);
  assert.equal((await (await api('GET', '/api/trash')).json()).items.length, 0);
  // the audit log has every step, who did it and from where
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mine = log.filter((e) => [a.id, b.id, c.id].includes(e.vmId));
  assert.deepEqual(mine.map((e) => [e.action, e.vmName]), [
    ['delete', 'trash-a'], ['restore-from-trash', 'trash-a'], ['delete-permanent', 'trash-a'],
    ['delete', 'trash-b'], ['delete', 'trash-c'], ['delete-permanent', 'trash-b'], ['delete-permanent', 'trash-c'],
  ]);
  assert.match(mine[0].source, /web session/);
  assert.ok(mine[0].ip);
  assert.ok(mine[0].restorableUntil);
  assert.equal(mine[5].from, 'Recently deleted');
  assert.equal(mine[6].from, 'Empty Recently deleted');
});

test('ISO catalog: the newest point release wins, whatever digits the architecture has', async () => {
  const { versionKey } = await import('../src/catalog.js');
  const newest = (names) => [...names].sort((a, b) => versionKey(a).localeCompare(versionKey(b))).pop();
  assert.equal(newest(['ubuntu-26.04.1-live-server-arm64.iso', 'ubuntu-26.04-live-server-arm64.iso']), 'ubuntu-26.04.1-live-server-arm64.iso');
  assert.equal(newest(['ubuntu-24.04.10-live-server-amd64.iso', 'ubuntu-24.04.9-live-server-amd64.iso']), 'ubuntu-24.04.10-live-server-amd64.iso');
  assert.equal(newest(['debian-13.10.0-arm64-netinst.iso', 'debian-13.8.0-arm64-netinst.iso']), 'debian-13.10.0-arm64-netinst.iso');
  assert.equal(newest(['alpine-virt-3.25.1-aarch64.iso', 'alpine-virt-3.9.0-aarch64.iso']), 'alpine-virt-3.25.1-aarch64.iso');
});

test('ISO catalog: every Linux ISO for x86-64 has an ARM64 one too, listed first', async () => {
  // An x86-64 desktop on Apple Silicon is emulated and many times slower, so the
  // native ISO must exist and come before it
  const { CATALOG } = await import('../src/catalog.js');
  for (const [i, c] of CATALOG.entries()) {
    if (c.os !== 'linux' || c.arch !== 'x86_64') continue;
    const arm = CATALOG.findIndex((o) => o.name === c.name && o.arch === 'aarch64');
    assert.ok(arm >= 0, `${c.name} has an ARM64 ISO`);
    assert.ok(arm < i, `${c.name}: ARM64 comes first`);
  }
  const ubuntu = CATALOG.find((c) => c.id === 'ubuntu-2604-desktop-arm64');
  assert.ok(ubuntu.resolve.pattern.test('ubuntu-26.04.1-desktop-arm64.iso'));
  assert.ok(!ubuntu.resolve.pattern.test('ubuntu-26.04.1-desktop-amd64.iso'));
  const kali = CATALOG.find((c) => c.id === 'kali-installer-arm64');
  assert.ok(kali.resolve.pattern.test('kali-linux-2026.3-installer-arm64.iso'));
  assert.ok(kali.resolve.pattern.test('kali-linux-2026.3a-installer-arm64.iso'));
  assert.ok(!kali.resolve.pattern.test('kali-linux-2026.3-installer-netinst-arm64.iso'), 'the full installer, not netinst');
  assert.ok(!kali.resolve.pattern.test('kali-linux-2026.3-installer-amd64.iso'));
});

test('ISO catalog: a listing that redirects resolves the file against the page it landed on', async () => {
  const { CATALOG, resolveEntry } = await import('../src/catalog.js');
  const kali = CATALOG.find((c) => c.id === 'kali-installer-arm64');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, url: 'https://mirror.example/base-images/kali-2026.3/',
    text: async () => '<a href="kali-linux-2026.3-installer-arm64.iso">x</a> <a href="kali-linux-2026.3-installer-amd64.iso">y</a>' });
  try {
    const r = await resolveEntry(kali);
    assert.equal(r.filename, 'kali-linux-2026.3-installer-arm64.iso');
    assert.equal(r.url, 'https://mirror.example/base-images/kali-2026.3/kali-linux-2026.3-installer-arm64.iso');
  } finally { globalThis.fetch = realFetch; }
});

test('share links: store checks time, opens and revoking; only the hash is kept', async () => {
  const { ShareStore } = await import('../src/shares.js');
  let now = Date.parse('2026-06-01T12:00:00Z');
  const file = path.join(dataDir, 'shares-unit.json');
  const store = new ShareStore(file, { now: () => now });
  assert.throws(() => store.create('vm1', { minutes: 0 }), /Duration/);
  assert.throws(() => store.create('vm1', { minutes: 10, perm: 'root' }), /permission/);
  assert.throws(() => store.create('vm1', { minutes: 10, maxOpens: 0 }), /Max opens/);
  const { token, share } = store.create('vm1', { minutes: 30, maxOpens: 2, perm: 'view', label: 'Sam' });
  assert.match(token, /^[\w-]{43}$/);
  assert.equal(share.hash, undefined, 'the public view has no hash');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token), 'the token itself is never written');
  assert.equal(store.check('x'.repeat(43)).error, 'This link is not valid.');
  assert.ok(store.check(token, { open: true }).share);
  assert.ok(store.check(token, { open: true }).share);
  assert.match(store.check(token, { open: true }).error, /as many times/);
  assert.ok(store.check(token).share, 'used up opens still let the open visits continue');
  now += 31 * 60_000;
  assert.equal(store.check(token).error, 'This link has expired.');
  assert.equal(store.newlyExpired().length, 1);
  assert.equal(store.newlyExpired().length, 0, 'reported once');
  const b = store.create('vm2', { minutes: 60 });
  assert.equal(store.active().length, 1);
  store.revoke(b.share.id);
  assert.equal(store.check(b.token).error, 'This link was turned off.');
  assert.equal(new ShareStore(file).list.length, 2, 'kept on disk');
});

test('share links: view-only consoles drop keys, mouse and clipboard; unknown messages end it', async () => {
  const { RfbInputFilter } = await import('../src/shares.js');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([2]), Buffer.alloc(16, 9), Buffer.from([1])]);
  const fbur = Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0]);
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  const ptr = Buffer.from([5, 1, 0, 10, 0, 10]);
  const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc')]);
  const qkey = Buffer.from([255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 30]);
  const all = Buffer.concat([hand, fbur, key, ptr, cut, qkey, fbur]);
  const view = new RfbInputFilter({ viewOnly: true });
  // fed in odd-sized pieces, as a socket might deliver it
  const out = [];
  for (let i = 0; i < all.length; i += 7) out.push(...view.push(all.subarray(i, i + 7)).pass);
  assert.deepEqual(Buffer.concat(out), Buffer.concat([hand, fbur, fbur]));
  const use = new RfbInputFilter({ viewOnly: false });
  assert.deepEqual(Buffer.concat(use.push(all).pass), all, 'a console link passes everything');
  const odd = new RfbInputFilter({ viewOnly: true });
  const r = odd.push(Buffer.concat([hand, Buffer.from([77, 1, 2, 3])]));
  assert.match(r.error, /unknown VNC message/);
  assert.match(new RfbInputFilter({ viewOnly: true }).push(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([30])])).error, /security type/);
});

test('share links: guest gets one VM only, view-only input never reaches the VM, revoking disconnects', async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const vm = await (await api('POST', '/api/vms', { name: 'share-me', os: 'linux', diskGB: 4 })).json();
  const other = await (await api('POST', '/api/vms', { name: 'not-shared', os: 'linux', diskGB: 4 })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  // the fake runner's console: records what reaches the "VM"
  const got = [];
  const upgrades = [];
  const wss = new WebSocketServer({ noServer: true });
  runner.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    upgrades.push({ url: req.url, auth: req.headers.authorization });
    ws.on('message', (d) => got.push(Buffer.from(d)));
  }));

  assert.equal((await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 0 })).status, 400);
  let r = await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm: 'view', maxOpens: 1, label: 'Sam' });
  assert.equal(r.status, 200);
  const made = await r.json();
  const token = made.path.split('/').pop();
  assert.equal(made.hash, undefined);

  // the API needs the visit cookie the page sets
  assert.equal((await fetch(`${BASE}/api/share/${token}`)).status, 403);
  r = await fetch(`${BASE}/share/${token}`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /initConsoleTools/, 'the share page is the console page, limited by the link');
  const guest = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${BASE}/share/${token}`)).status, 410, 'max opens reached for a new browser');
  assert.equal((await fetch(`${BASE}/share/${token}`, { headers: { cookie: guest } })).status, 200, 'a reload of the same visit is fine');

  const g = (method, url) => fetch(BASE + url, { method, headers: { cookie: guest, 'x-vmm': '1' } });
  r = await g('GET', `/api/share/${token}`);
  const info = await r.json();
  assert.equal(info.name, 'share-me');
  assert.equal(info.perm, 'view');
  assert.equal(info.running, true);
  assert.equal((await g('GET', '/api/vms')).status, 401, 'no access to the rest of StackMini');
  r = await g('GET', `/api/share/${token}/console-size?client=guestclient1`);
  assert.equal(r.status, 200, 'the guest\'s console can ask who sets the screen size');
  assert.equal(typeof (await r.json()).owner, 'boolean');
  assert.equal((await g('POST', `/api/share/${token}/console-size`)).status, 403, 'a view link can\'t take the size over');
  assert.equal((await fetch(`${BASE}/api/share/${token}/console-size`)).status, 403, 'only for a browser that opened the link');
  assert.equal((await g('GET', `/api/vms/${other.id}`)).status, 401);
  assert.equal((await g('POST', `/api/share/${token}/stop`)).status, 403, 'a view link can\'t power off');
  assert.ok(running.has(vm.id));

  // console: input from a view-only guest is dropped on the server
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${token}`, { headers: { cookie: guest } });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  await waitFor(() => upgrades.length > 0);
  assert.equal(upgrades[0].auth, `Bearer ${TOKEN}`, 'the runner token goes in a header');
  assert.doesNotMatch(upgrades[0].url, /token=/, 'and never in the URL');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]);
  ws.send(hand);
  ws.send(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61])); // key
  ws.send(Buffer.from([5, 1, 0, 10, 0, 10])); // mouse
  ws.send(Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])); // picture request
  for (let i = 0; i < 50 && Buffer.concat(got).length < hand.length + 10; i++) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(Buffer.concat(got), Buffer.concat([hand, Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])]));
  const noCookie = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${token}`);
  await assert.rejects(new Promise((res, rej) => { noCookie.on('open', res); noCookie.on('error', rej); }), 'the console needs the visit cookie too');

  // the owner's lists
  const list = await (await api('GET', `/api/shares?vm=${vm.id}`)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].opens, 1);
  assert.equal(list[0].live, 1);
  assert.equal(list[0].hash, undefined);

  // revoking ends the open console at once, and the link
  const closed = new Promise((res) => ws.on('close', (code) => res(code)));
  assert.equal((await api('DELETE', `/api/shares/${made.id}`)).status, 200);
  assert.equal(await closed, 4000);
  assert.equal((await g('GET', `/api/share/${token}`)).status, 410);
  assert.equal((await fetch(`${BASE}/share/${token}`, { headers: { cookie: guest } })).status, 410);

  // a power link can start and stop; revoke all
  const p = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 60, perm: 'power' })).json();
  const pt = p.path.split('/').pop();
  const pc = (await fetch(`${BASE}/share/${pt}`)).headers.get('set-cookie').split(';')[0];
  const pg = (method, url) => fetch(BASE + url, { method, headers: { cookie: pc, 'x-vmm': '1' } });
  assert.equal((await fetch(`${BASE}/api/share/${pt}/stop`, { method: 'POST', headers: { cookie: pc } })).status, 403, 'CSRF header needed');
  assert.equal((await pg('POST', `/api/share/${pt}/stop`)).status, 200);
  assert.ok(!running.has(vm.id));
  assert.equal((await pg('POST', `/api/share/${pt}/start`)).status, 200);
  assert.ok(running.has(vm.id));
  assert.equal((await pg('POST', `/api/share/${pt}/kill`)).status, 401, 'only start, stop and restart; anything else needs a login');
  assert.ok(running.has(vm.id));
  r = await api('POST', '/api/shares/revoke-all', {});
  assert.equal((await r.json()).revoked, 1);
  assert.equal((await pg('GET', `/api/share/${pt}`)).status, 410);

  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  for (const a of ['share-create', 'share-open', 'share-revoke', 'share-stop', 'share-start']) assert.ok(log.includes(`"action":"${a}"`), a);
  assert.ok(log.includes('share link \\"Sam\\"') || log.includes('share link'), 'guest actions name the link');
  assert.ok(!log.includes(token) && !log.includes(pt), 'tokens are never logged');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'shares.json'), 'utf8').includes(token));
  ws.close();
  wss.close();
});

test('share links: QR codes pick the smallest version and refuse text that is too long', async () => {
  const { qrMatrix, qrSvg } = await import('../public/qr.js');
  // sizes 21 (version 1) to 57 (version 10); checked by decoding in a browser when written
  assert.equal(qrMatrix('hello').length, 21);
  assert.equal(qrMatrix(`http://192.168.1.50:8080/share/${'A'.repeat(43)}`).length, 33, 'a LAN share link fits version 4');
  assert.equal(qrMatrix('x'.repeat(271)).length, 57);
  assert.throws(() => qrMatrix('x'.repeat(272)), /Too long/);
  const m = qrMatrix('finder check');
  const finder = [[1, 1, 1, 1, 1, 1, 1], [1, 0, 0, 0, 0, 0, 1], [1, 0, 1, 1, 1, 0, 1]];
  for (const [r0, c0] of [[0, 0], [0, m.length - 7], [m.length - 7, 0]]) {
    finder.forEach((row, r) => assert.deepEqual(m[r0 + r].slice(c0, c0 + 7), row));
  }
  assert.match(qrSvg('hi'), /^<svg [^>]*viewBox="0 0 29 29"/);
});

test('share links: a failed guest request does not write the token to the log', async () => {
  const lines = WEB_SOURCE.split('\n').filter((l) => l.includes('console.error(req.method'));
  assert.ok(lines.length, 'request errors are logged somewhere');
  for (const line of lines) assert.match(line, /replace\(\/\\\/share\\\/\[\\w-\]\+\//, 'request errors are logged with the share token removed');
});

test('share links: a view-only console never asks for the VM\'s clipboard; a console link does', async () => {
  const { RfbInputFilter } = await import('../src/shares.js');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]);
  const encodings = (...list) => {
    const b = Buffer.alloc(4 + list.length * 4);
    b[0] = 2;
    b.writeUInt16BE(list.length, 2);
    list.forEach((e, i) => b.writeInt32BE(e, 4 + i * 4));
    return b;
  };
  const CLIPBOARD = 0xc0a1e5ce | 0;
  const view = new RfbInputFilter({ viewOnly: true });
  assert.deepEqual(Buffer.concat(view.push(Buffer.concat([hand, encodings(7, CLIPBOARD, 0, -223)])).pass),
    Buffer.concat([hand, encodings(7, 0, -223)]));
  const use = new RfbInputFilter({ viewOnly: false });
  assert.deepEqual(Buffer.concat(use.push(Buffer.concat([hand, encodings(7, CLIPBOARD)])).pass), Buffer.concat([hand, encodings(7, CLIPBOARD)]));
});

test('share links: console tools follow the link; file copy only with "Allow file transfer", never for view-only', async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const vm = await (await api('POST', '/api/vms', { name: 'tools-share', os: 'linux', diskGB: 4 })).json();
  const other = await (await api('POST', '/api/vms', { name: 'tools-other', os: 'linux', diskGB: 4 })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  runner.removeAllListeners('upgrade');
  const wss = new WebSocketServer({ noServer: true });
  const upstreams = [];
  runner.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    upstreams.push({ url: req.url, got: [] });
    const u = upstreams.at(-1);
    ws.on('message', (d) => u.got.push(Buffer.from(d)));
  }));
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm: 'view', files: true })).status, 400, 'view-only links can\'t copy files');

  const open = async (body) => {
    const made = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, ...body })).json();
    const t = made.path.split('/').pop();
    const cookie = (await fetch(`${BASE}/share/${t}`)).headers.get('set-cookie').split(';')[0];
    const g = (method, url, extra = {}) => fetch(BASE + url, { method, ...extra, headers: { cookie, 'x-vmm': '1', ...(extra.headers || {}) } });
    return { made, t, cookie, g };
  };
  const view = await open({ perm: 'view' });
  const plain = await open({ perm: 'use' });
  const files = await open({ perm: 'power', files: true, label: 'files' });
  assert.equal(files.made.files, true);

  const info = async (l) => (await l.g('GET', `/api/share/${l.t}`)).json();
  let i = await info(view);
  assert.equal(i.clipboard, false);
  assert.equal(i.files, false);
  assert.equal(i.usb, false);
  i = await info(plain);
  assert.equal(i.clipboard, true);
  assert.equal(i.files, false);
  i = await info(files);
  assert.equal(i.files, true);
  assert.equal(i.usb, false, 'USB is never offered to a link');

  // file copy: refused unless the link allows it, checked on the server
  for (const l of [view, plain]) {
    assert.equal((await l.g('GET', `/api/share/${l.t}/guest`)).status, 403);
    assert.equal((await l.g('GET', `/api/share/${l.t}/files?path=/home`)).status, 403);
    assert.equal((await l.g('GET', `/api/share/${l.t}/files/download?path=/tmp/a.txt`)).status, 403);
    const before = uploads.length;
    assert.equal((await l.g('PUT', `/api/share/${l.t}/files?dir=/tmp&name=x.txt`, { body: 'nope', headers: { 'content-type': 'application/octet-stream' } })).status, 403);
    assert.equal(uploads.length, before, 'nothing reaches the VM');
  }
  let r = await files.g('GET', `/api/share/${files.t}/files?path=/home`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).dir, '/home');
  r = await files.g('PUT', `/api/share/${files.t}/files?dir=/tmp&name=b.txt`, { body: 'from guest', headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
  assert.equal(uploads.at(-1), 'from guest');
  assert.equal((await fetch(`${BASE}/api/share/${files.t}/files?dir=/tmp&name=c.txt`, { method: 'PUT', headers: { cookie: files.cookie }, body: 'x' })).status, 403, 'CSRF header needed');
  r = await files.g('GET', `/api/share/${files.t}/files/download?path=/tmp/a.txt`);
  assert.equal(await r.text(), 'file-bytes');
  // the link reaches its own machine only
  assert.equal((await files.g('GET', `/api/vms/${other.id}/files?path=/home`)).status, 401);
  assert.equal((await files.g('GET', `/api/vms/${vm.id}/files?path=/home`)).status, 401);
  assert.equal((await files.g('GET', '/api/usb/devices')).status, 401);

  // sound: plays for any link, carries nothing back to the VM, isn't counted as a viewer, and ends with the link
  const audio = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${view.t}/audio`, { headers: { cookie: view.cookie } });
  await new Promise((res, rej) => { audio.on('open', res); audio.on('error', rej); });
  for (let n = 0; n < 50 && !upstreams.length; n++) await new Promise((res) => setTimeout(res, 20));
  assert.match(upstreams.at(-1).url, new RegExp(`/api/vms/${vm.id}/audio`));
  audio.send(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]));
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(upstreams.at(-1).got.length, 0);
  const list = await (await api('GET', `/api/shares?vm=${vm.id}`)).json();
  assert.equal(list.find((s) => s.id === view.made.id).live, 0);
  const closed = new Promise((res) => audio.on('close', (code) => res(code)));
  await api('DELETE', `/api/shares/${view.made.id}`);
  assert.equal(await closed, 4000);

  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(log.includes('"action":"share-upload"') && log.includes('"action":"share-download"'));
  for (const l of [view, plain, files]) assert.ok(!log.includes(l.t));
  await api('POST', '/api/shares/revoke-all', { vmId: vm.id });
  wss.close();
});

test('VM screen size: start size is checked, sent to the runner, and needs a restart; Retina only for macOS', async () => {
  let r = await api('POST', '/api/vms', { name: 'screen-vm', os: 'linux', arch: 'aarch64', diskGB: 8, screen: '1920x1080' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.screen, '1920x1080');
  for (const screen of ['1920x1080@2x', '100x100', '9999x9999', '1920*1080', '1920x1080;rm', 1920]) {
    r = await api('PATCH', `/api/vms/${vm.id}`, { screen });
    assert.equal(r.status, 400, `refused: ${screen}`);
  }
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: '2560x1440' });
  assert.equal((await r.json()).screen, '2560x1440');
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).screen, '2560x1440');
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: '1280x800' });
  assert.equal(r.status, 409, 'a new start size needs the VM shut down');
  await api('POST', `/api/vms/${vm.id}/stop`);
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: null });
  assert.equal((await r.json()).screen, null);
  r = await api('POST', '/api/vms', { name: 'screen-mac', os: 'macos', engine: 'tart', screen: '1440x900@2x' });
  const mac = await r.json();
  assert.equal(r.status, 200, JSON.stringify(mac));
  assert.equal(mac.screen, '1440x900@2x');
  for (const id of [vm.id, mac.id]) await api('DELETE', `/api/vms/${id}?permanent=1`);
});

test('console: the VM follows the window (VirtIO GPU), or says where its size is set', async () => {
  const { targetSize, cannotResize, PRESETS } = await import('../public/console-resize.js');
  assert.deepEqual(targetSize('fit', { w: 1023, h: 701 }), { w: 1022, h: 700 }, 'even sizes');
  assert.deepEqual(targetSize('fit-hidpi', { w: 800, h: 600 }, 2), { w: 1600, h: 1200 }, 'device pixels for HiDPI');
  assert.deepEqual(targetSize('fit', { w: 300, h: 200 }), { w: 640, h: 480 }, 'never tiny (a phone in portrait)');
  assert.deepEqual(targetSize('fit', { w: 375, h: 756 }), { w: 640, h: 1290 }, 'a phone held upright: the window\'s shape, filled');
  assert.deepEqual(targetSize('fit', { w: 375, h: 756 }, 1, false), { w: 640, h: 756 }, 'the fallback when the guest refuses to grow');
  assert.deepEqual(targetSize('fit-hidpi', { w: 3000, h: 2000 }, 3), { w: 5120, h: 2880 }, 'never huge');
  assert.deepEqual(targetSize('1920x1080', { w: 10, h: 10 }), { w: 1920, h: 1080 });
  assert.equal(targetSize('keep', { w: 800, h: 600 }), null);
  assert.equal(targetSize('fit', { w: 0, h: 0 }), null, 'hidden console: leave the VM alone');
  assert.equal(targetSize('1920x1080;x', {}), null);
  assert.ok(PRESETS.some(([w, h]) => w === 1920 && h === 1080));
  assert.equal(cannotResize({ engine: 'qemu', os: 'linux' }, true), null);
  assert.equal(cannotResize({ engine: 'qemu', os: 'linux', perm: 'view' }, false), null, 'no settings advice on a view-only share link');
  assert.match(cannotResize({ engine: 'tart', os: 'macos' }, false), /settings/);
  assert.doesNotMatch(cannotResize({ engine: 'tart', os: 'linux' }, false), /macOS/);
  assert.match(cannotResize({ engine: 'qemu', os: 'windows' }, false), /firmware/);
  assert.match(cannotResize({ engine: 'qemu', os: 'windows', arch: 'aarch64' }, false), /ramfb/);
  // x86-64 Windows has no ramfb: its size is set in Windows
  const x64 = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64' }, false);
  assert.match(x64, /Display resolution/);
  assert.doesNotMatch(x64, /ramfb|ARM/);
  // Windows 95, 98 and Me (winVersion '9x') use the old Control Panel; every other Windows version keeps its text
  const win9x = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64', winVersion: '9x' }, false);
  const win10 = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64', winVersion: '10' }, false);
  assert.deepEqual([win9x.includes('Screen area'), win10.includes('Display resolution'), !win9x.includes('Display resolution'), !win10.includes('Screen area')], [true, true, true, true], 'Windows 9x uses the old Control Panel path; Windows 10 keeps the Settings path');
  assert.match(cannotResize({ engine: 'qemu', os: 'linux' }, false), /VirtIO GPU/);
  // QEMU's VNC offers SetDesktopSize for every display: the server says which ones follow it
  const mk = async (body) => (await (await api('POST', '/api/vms', { arch: 'aarch64', diskGB: 8, ...body })).json()).id;
  const lin = await mk({ name: 'rs-linux', os: 'linux' });
  const win = await mk({ name: 'rs-win', os: 'windows' });
  const winVirtio = await mk({ name: 'rs-win-virtio', os: 'windows', display: 'virtio' });
  assert.equal((await (await api('GET', `/api/vms/${lin}/console`)).json()).resize, true);
  assert.equal((await (await api('GET', `/api/vms/${win}/console`)).json()).resize, false, 'ramfb has one size');
  assert.equal((await (await api('GET', `/api/vms/${winVirtio}/console`)).json()).resize, true);
  for (const x of [lin, win, winVirtio]) await api('DELETE', `/api/vms/${x}?permanent=1`);
  const src = await (await api('GET', '/console-resize.js')).text();
  assert.match(src, /info\(\)\?\.resize !== false/);
  const html = await (await api('GET', '/console.html')).text();
  assert.match(html, /initResize\(/);
  assert.match(html, /canSend: \(\) => !viewOnly\(\) && !head/, 'view-only links and extra monitors never resize the VM');
});

test('every route after the sign-in check refuses a request without a session', async () => {
  const routes = [...WEB_SOURCE.matchAll(/^(\w+)\.(get|post|put|patch|delete)\('(\/api\/[^']+)'/gm)]
    .filter(([, , , p]) => !/^\/api\/(share\/|device-login|login$|logout$)/.test(p));
  assert.ok(routes.length > 80, `found the routes (${routes.length})`);
  for (const [, , method, p] of routes) {
    const r = await fetch(BASE + p.replace(/:\w+/g, 'x'), { method: method.toUpperCase(), headers: { 'x-vmm': '1' } });
    assert.equal(r.status, 401, `${method.toUpperCase()} ${p}`);
  }
});

test('the generated admin password is never printed to the log', () => {
  for (const line of WEB_SOURCE.split('\n').filter((l) => /console\.(log|error|warn)\(/.test(l))) {
    assert.ok(!/\$\{\s*ADMIN_PASSWORD\s*\}/.test(line), `logs the password: ${line.trim()}`);
  }
});

test('console size: one console sets it, the next in line gets it, share links never take it from an admin', async () => {
  const { SizeOwners } = await import('../src/sizeowner.js');
  const o = new SizeOwners();
  o.join('vm1', 'macclient01', { kind: 'admin', label: 'a Mac' });
  o.join('vm1', 'phoneclient1', { kind: 'admin', label: 'an iPhone' });
  assert.equal(o.state('vm1', 'macclient01').owner, true, 'the first console sets the size');
  assert.equal(o.state('vm1', 'phoneclient1').owner, false);
  assert.equal(o.state('vm1', 'phoneclient1').ownerLabel, 'a Mac');
  assert.equal(o.take('vm1', 'phoneclient1'), true, 'another admin console can take over');
  assert.equal(o.isOwner('vm1', 'macclient01'), false);
  o.join('vm1', 'guestclient1', { kind: 'share', shareId: 's1', label: 'Sam' });
  assert.equal(o.take('vm1', 'guestclient1'), false, 'a share link cannot take it from an admin');
  assert.equal(o.state('vm1', 'guestclient1').canTake, false);
  // a reconnect (new connection before the old one closed) keeps the place
  o.join('vm1', 'phoneclient1', { kind: 'admin' });
  o.leave('vm1', 'phoneclient1');
  assert.equal(o.isOwner('vm1', 'phoneclient1'), true);
  o.leave('vm1', 'phoneclient1');
  assert.equal(o.isOwner('vm1', 'macclient01'), true, 'passes to the longest-connected admin console');
  o.leave('vm1', 'macclient01');
  assert.equal(o.isOwner('vm1', 'guestclient1'), true, 'with no admin left, the share link gets it');
  o.leave('vm1', 'guestclient1');
  assert.equal(o.state('vm1', 'nobody1234').consoles, 0);
  o.join('vm1', 'bad id!', { kind: 'admin' });
  assert.equal(o.state('vm1', 'x').consoles, 0, 'malformed ids are ignored');
  // a share console that doesn't own the size has its resize requests dropped
  const { RfbInputFilter } = await import('../src/shares.js');
  let own = false;
  const f = new RfbInputFilter({ viewOnly: false, dropResize: () => !own });
  const hello = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1]), Buffer.from([1])]);
  const resize = Buffer.alloc(24); resize[0] = 251; resize[6] = 1;
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]);
  let out = f.push(Buffer.concat([hello, resize, key]));
  assert.equal(out.pass.length, 4, 'handshake and key pass, the resize is dropped');
  own = true;
  out = f.push(resize);
  assert.equal(out.pass.length, 1, 'the size owner can resize');
  const r = await api('GET', '/api/vms/nosuchvm/console-size?client=abcdefgh1');
  assert.equal(r.status, 404);
});

test('sign in with a code: off by default, one use, approved by a signed-in admin only', async () => {
  const anon = (method, url, body, headers = {}) => fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-vmm': '1', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1', ...headers }, body: body ? JSON.stringify(body) : undefined });
  // off: every endpoint is 404, for strangers and for the admin
  assert.equal((await anon('GET', '/api/device-login')).status, 404);
  assert.equal((await anon('POST', '/api/device-login/start', {})).status, 404);
  assert.equal((await api('POST', '/api/device-login/lookup', { code: 'ABCD-EFGH' })).status, 404);
  assert.equal((await (await api('GET', '/api/settings')).json()).deviceLogin, false);
  assert.equal((await api('PUT', '/api/settings', { deviceLogin: true })).status, 200);
  assert.equal((await anon('GET', '/api/device-login')).status, 200);
  // a new device asks for a code
  assert.equal((await anon('POST', '/api/device-login/start', {}, { 'x-vmm': '' })).status, 403, 'CSRF header needed');
  const start = await (await anon('POST', '/api/device-login/start', {})).json();
  assert.match(start.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.ok(start.expiresIn > 290 && start.expiresIn <= 300);
  // knowing the code doesn't let a stranger approve it
  assert.equal((await anon('POST', '/api/device-login/approve', { code: start.code, approve: true })).status, 401);
  // the admin looks it up (any spelling) and sees which device asks
  const look = await (await api('POST', '/api/device-login/lookup', { code: start.code.toLowerCase().replace('-', ' ') })).json();
  assert.equal(look.device, 'Safari on an iPhone');
  assert.ok(look.ip);
  assert.equal((await fetch(`${BASE}/api/device-login/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ code: start.code, approve: true }) })).status, 403, 'CSRF header needed to approve');
  assert.equal((await api('POST', '/api/device-login/approve', { code: start.code, approve: true })).status, 200);
  // the waiting device gets a session that works
  const p = await anon('POST', '/api/device-login/poll', { poll: start.poll });
  assert.equal((await p.json()).state, 'approved');
  const session = p.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { cookie: session } })).status, 200);
  // single use
  assert.equal((await (await anon('POST', '/api/device-login/poll', { poll: start.poll })).json()).state, 'expired');
  assert.equal((await api('POST', '/api/device-login/lookup', { code: start.code })).status, 404);
  // deny
  const s2 = await (await anon('POST', '/api/device-login/start', {})).json();
  assert.equal((await api('POST', '/api/device-login/approve', { code: s2.code, approve: false })).status, 200);
  const d = await anon('POST', '/api/device-login/poll', { poll: s2.poll });
  assert.equal((await d.json()).state, 'denied');
  assert.equal(d.headers.get('set-cookie'), null);
  // audited, without the code
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, /device-code-create/);
  assert.match(log, /device-code-approve/);
  assert.match(log, /device-code-deny/);
  assert.ok(!log.includes(start.code) && !log.includes(start.code.replace('-', '')), 'codes never reach the log');
  // creating codes is rate-limited
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) limited = (await anon('POST', '/api/device-login/start', {})).status === 429;
  assert.ok(limited);
  assert.equal((await api('PUT', '/api/settings', { deviceLogin: false })).status, 200);
  assert.equal((await anon('GET', '/api/device-login')).status, 404);
});

test('sign-in codes: no look-alike characters, expire after 5 minutes, stored only as hashes', async () => {
  const { DeviceCodes, newCode, normalizeCode, ALPHABET } = await import('../src/devicelogin.js');
  for (const ch of '0O1IL') assert.ok(!ALPHABET.includes(ch));
  for (let i = 0; i < 200; i++) assert.ok(normalizeCode(newCode()));
  assert.equal(normalizeCode('abcd-efg'), null);
  assert.equal(normalizeCode('ABCD-EFG0'), null);
  let t = 1000;
  const expired = [];
  const dc = new DeviceCodes({ now: () => t, onExpire: (e) => expired.push(e) });
  const c = dc.create({ ip: '10.0.0.2', ua: 'Mozilla/5.0 (Macintosh) Firefox/140.0' });
  assert.equal(dc.find(c.code).device, 'Firefox on a Mac');
  assert.ok(!JSON.stringify([...dc.byCode.values()]).includes(c.code.replace('-', '')), 'only hashes are kept');
  assert.ok(!JSON.stringify([...dc.byCode.values()]).includes(c.poll));
  t += 5 * 60 * 1000;
  assert.equal(dc.find(c.code), null);
  assert.equal(expired.length, 1);
  assert.equal(dc.status(c.poll), 'expired');
});

test('Remote Desktop tickets: password in the body only, Windows VMs with RDP on, never logged', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'rdp-tk', os: 'windows', arch: 'aarch64', rdp: { enabled: true } })).json();
  const r = await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'pw-not-in-logs-123' });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'pw-not-in-logs-123' });
  assert.equal((await fetch(`${BASE}/api/vms/${vm.id}/rdp/ticket`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403, 'CSRF header needed');
  const lx = await (await api('POST', '/api/vms', { name: 'rdp-tk-lx', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${lx.id}/rdp/ticket`, {})).status, 409);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').includes('pw-not-in-logs-123'));
  // "Remember password": only true/false go to the runner, which keeps the password in the Keychain
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'pw-remember-456', remember: true })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'pw-remember-456', remember: true });
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { useSaved: true, remember: true })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { useSaved: true });
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'x', remember: 'yes', useSaved: 1 })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'x' }, 'only real booleans count');
  const saved = await api('GET', `/api/vms/${vm.id}/rdp/saved`);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { available: false, username: null });
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/rdp/saved`)).status, 200);
  assert.ok(calls.includes(`DELETE /api/vms/${vm.id}/rdp/saved`));
  const alog = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(alog, new RegExp(`"action":"rdp-open","vmId":"${vm.id}","vmName":"rdp-tk","user":"\\(saved\\)","saved":true`));
  assert.match(alog, new RegExp(`"action":"rdp-forget","vmId":"${vm.id}"`));
  assert.ok(!alog.includes('pw-remember-456'));
});

test('Remote Desktop from my network: off by default, its own audited switch, signed-in browser only', async () => {
  let vm = await (await api('POST', '/api/vms', { name: 'rdp-lan', os: 'windows', arch: 'aarch64', rdp: { enabled: true, lan: true } })).json();
  assert.equal(vm.rdp.lan, undefined, 'creating or editing a VM never opens it to the network');
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: true, lan: true } });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, undefined);
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: 'yes' })).status, 400);
  assert.equal((await fetch(`${BASE}/api/vms/${vm.id}/rdp/lan`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"on":true}' })).status, 403, 'CSRF header needed');
  let r = await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: true });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/lan`]), { on: true });
  vm = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.equal(vm.rdp.lan, true);
  const port = vm.rdp.port;
  // a settings change keeps it, and the runner gets it in the VM's spec
  await api('PATCH', `/api/vms/${vm.id}`, { cpus: 2 });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, true);
  r = await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: false });
  assert.equal(r.status, 200);
  vm = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual(vm.rdp, { enabled: true, port });
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, new RegExp(`"action":"rdp-lan-on","vmId":"${vm.id}"`));
  assert.match(log, new RegExp(`"action":"rdp-lan-off","vmId":"${vm.id}"`));
  // turning Remote Desktop off forgets it; Linux VMs and RDP-off VMs can't have it
  await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: true });
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: true } });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, undefined);
  const lx = await (await api('POST', '/api/vms', { name: 'rdp-lan-lx', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${lx.id}/rdp/lan`, { on: true })).status, 409);
});

test('Remote Desktop through share links: console and full-use links only, the guest signs in themselves, audited', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'rdp-share', os: 'windows', arch: 'aarch64', rdp: { enabled: true } })).json();
  const open = async (perm) => {
    const made = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm })).json();
    const token = made.path.split('/').pop();
    const r = await fetch(`${BASE}/share/${token}`);
    const guest = r.headers.get('set-cookie').split(';')[0];
    const g = (method, url, body) => fetch(BASE + url, { method, headers: { cookie: guest, 'x-vmm': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { token, g, guest };
  };
  const con = await open('use');
  assert.equal((await (await con.g('GET', `/api/share/${con.token}`)).json()).rdp, true);
  let r = await con.g('POST', `/api/share/${con.token}/rdp/ticket`, { username: 'guest', password: 'guest-pw-not-logged' });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'guest', password: 'guest-pw-not-logged' });
  // a share link can never use or change the owner's saved password
  assert.equal((await con.g('POST', `/api/share/${con.token}/rdp/ticket`, { useSaved: true, remember: true, username: 'guest', password: 'p2' })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'guest', password: 'p2' });
  assert.equal((await con.g('GET', `/api/vms/${vm.id}/rdp/saved`)).status, 401, 'the saved-password routes need the owner');
  assert.equal((await con.g('DELETE', `/api/vms/${vm.id}/rdp/saved`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/share/${con.token}/rdp/ticket`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: '{}' })).status, 403, 'needs the visit cookie');
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, new RegExp(`"action":"share-rdp-open","vmId":"${vm.id}","vmName":"rdp-share","shareId":"[^"]+","user":"guest"`));
  assert.ok(!log.includes('guest-pw-not-logged'));
  const view = await open('view');
  assert.equal((await (await view.g('GET', `/api/share/${view.token}`)).json()).rdp, false);
  assert.equal((await view.g('POST', `/api/share/${view.token}/rdp/ticket`, { username: 'guest', password: 'x' })).status, 403);
  // a guest's Remote Desktop socket needs the link's visit cookie and a well-formed ticket
  const { WebSocket } = await import('ws');
  const noCookie = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${con.token}/rdp?ticket=${'a'.repeat(32)}`);
  await assert.rejects(new Promise((res, rej) => { noCookie.on('open', res); noCookie.on('error', rej); }), 'needs the visit cookie');
  const viewWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${view.token}/rdp?ticket=${'a'.repeat(32)}`, { headers: { cookie: view.guest } });
  await assert.rejects(new Promise((res, rej) => { viewWs.on('open', res); viewWs.on('error', rej); }), 'not for view-only links');
  // with Remote Desktop off for the VM, links don't offer it
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  assert.equal((await (await con.g('GET', `/api/share/${con.token}`)).json()).rdp, false);
  assert.equal((await con.g('POST', `/api/share/${con.token}/rdp/ticket`, {})).status, 403);
});

test('Remote Desktop page and its Guacamole client are served, with no inline script', async () => {
  const html = await (await fetch(`${BASE}/rdp.html`)).text();
  assert.match(html, /<script type="module" src="\/rdp.js">/);
  assert.ok(!/<script>(?!\s*<\/script>)/.test(html), 'no inline script (CSP)');
  const js = await fetch(`${BASE}/vendor/guacamole/guacamole-common.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /export default Guacamole/);
  const page = await fetch(`${BASE}/rdp.js`);
  assert.equal(page.status, 200);
  const src = await page.text();
  // a dropped or silent link must end in a message, not a frozen picture
  assert.match(src, /tunnel\.onerror = /);
  assert.match(src, /took over this session/);
});

test('Remote Desktop on a phone: desktop shape, predictive typing, and its files are served', async () => {
  const { phoneDesktop, wordChange, keysymOf } = await import('../public/rdp-phone-util.js');
  assert.deepEqual(phoneDesktop(402, 750), { width: 764, height: 1426 }, 'an iPhone gets a tall desktop');
  const wide = phoneDesktop(750, 340);
  assert.ok(wide.width > wide.height && wide.width % 4 === 0, 'turned sideways it is wide; RDP needs a multiple of 4');
  assert.deepEqual(phoneDesktop(820, 1180), { width: 820, height: 1180 }, 'a tablet keeps its own size');
  assert.deepEqual(wordChange('hel', 'hello'), { back: 0, type: 'lo' });
  assert.deepEqual(wordChange('teh', 'the'), { back: 2, type: 'he' });
  assert.deepEqual(wordChange('word', ''), { back: 4, type: '' });
  assert.equal(keysymOf('\n'), 0xff0d);
  assert.equal(keysymOf('é'), 0xe9);
  assert.equal(keysymOf('€'), 0x010020ac);
  for (const f of ['rdp-phone.js', 'rdp-phone-util.js', 'console-touch.js']) assert.equal((await fetch(`${BASE}/${f}`)).status, 200, f);
});

test('auto sign-in: a running Windows VM, with the account and its password', async () => {
  let r = await api('POST', '/api/vms', { name: 'as-win', os: 'windows', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  const body = { user: 'tester', password: 'p@ss word' };
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, body)).status, 409, 'the VM must run');
  running.add(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, { user: 'tester' })).status, 400, 'a password is needed');
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, { user: '', password: 'x' })).status, 400, 'an account is needed');
  checkReadiness = { os: 'windows', ready: true, items: [{ id: 'autosignin', ok: false, blocking: false, label: 'Windows signs in by itself', hint: 'h' }] };
  await api('GET', `/api/vms/${vm.id}/check-readiness`);
  const before = autoSignIns.length;
  r = await api('POST', `/api/vms/${vm.id}/auto-signin`, body);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { on: true, user: 'tester' }, 'the password is not sent back');
  assert.deepEqual(autoSignIns.slice(before), [body]);
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).checkReadiness, undefined, 'the old readiness is dropped: check again');
  r = await api('POST', `/api/vms/${vm.id}/auto-signin`, { off: true });
  assert.equal(r.status, 200, 'off needs no account or password');
  assert.deepEqual(autoSignIns.at(-1), { off: true }, 'only off is sent');
  running.delete(vm.id);
  const linux = await (await api('POST', '/api/vms', { name: 'as-linux', os: 'linux', arch: 'aarch64' })).json();
  running.add(linux.id);
  assert.equal((await api('POST', `/api/vms/${linux.id}/auto-signin`, body)).status, 400, 'Windows only');
  running.delete(linux.id);
  await api('DELETE', `/api/vms/${vm.id}`);
  await api('DELETE', `/api/vms/${linux.id}`);
});

test('virustotal: off without a key, and says how to turn it on', async () => {
  assert.deepEqual(await (await api('GET', '/api/virustotal')).json(), { configured: false });
  assert.equal((await api('POST', '/api/filechecks/zz/virustotal')).status, 400);
});
