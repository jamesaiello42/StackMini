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
const TOKEN = 'test-runner-token-123456';
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let runner, web, dataDir, cookie;
const calls = [];
const running = new Set();
const suspended = new Set();
const paused = new Set();
const sandboxRuns = [];
const uploads = [];
const bodies = {};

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
      const m = req.url.match(/\/api\/vms\/(\w+)\/(\w+)/);
      let out = { ok: true };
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
      if (req.url.startsWith('/api/info')) out = { hostArch: 'aarch64', platform: 'darwin', engines: {}, accel: {}, dataDir };
      else if (req.url.startsWith('/api/usb/devices')) out = { available: true, devices: [{ vendorId: '2341', productId: '0043', name: 'Arduino Uno', vendor: 'Arduino', bus: 2, addr: 3 }] };
      else if (req.url.startsWith('/api/jobs/')) out = { id: 'j1', state: 'done', result: { path: 'ci-vm-x/2026-01-01T00-00-00', sizeBytes: 1234, live: false } };
      else if (req.url.startsWith('/api/backups/manifest')) out = { vm: { name: 'ci-vm', os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 1, memoryMB: 1024, diskGB: 8 } };
      else if (req.url.startsWith('/api/backups')) out = req.method === 'GET' ? [{ path: 'ci-vm-x/2026-01-01T00-00-00', vmId: 'x', vmName: 'ci-vm' }] : { ok: true };
      else if (m && m[2] === 'backup') out = { id: 'j1', state: 'running' };
      else if (m && m[2] === 'files') out = req.method === 'PUT' ? { path: '/tmp/a.txt', bytes: body.length } : { dir: '/home', sep: '/', entries: [] };
      else if (m && m[2] === 'start') { running.add(m[1]); suspended.delete(m[1]); }
      else if (m && m[2] === 'stop') running.delete(m[1]);
      else if (m && m[2] === 'pause') paused.add(m[1]);
      else if (m && m[2] === 'resume') paused.delete(m[1]);
      else if (m && m[2] === 'suspend' && req.method === 'POST') { running.delete(m[1]); paused.delete(m[1]); suspended.add(m[1]); out = { ok: true, bytes: 1234 }; }
      else if (m && m[2] === 'suspend' && req.method === 'DELETE') suspended.delete(m[1]);
      else if (m && m[2] === 'disks' && req.method === 'POST') out = { ok: true, sizeGB: JSON.parse(body).sizeGB };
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
  r = await api('POST', '/api/vms', { name: 's3', os: 'windows' });
  assert.equal((await r.json()).audio, 'auto', 'new Windows VMs get sound');
  await api('POST', `/api/vms/${lin.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).status, 409);
  await api('POST', `/api/vms/${lin.id}/stop`);
  assert.equal((await (await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).json()).audio, 'auto');
  const c = await (await api('GET', `/api/vms/${lin.id}/console`)).json();
  assert.equal(c.audio, true);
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
  assert.deepEqual((await r.json()).shares, [{ tag: 'code', path: '/Users/me/code', readonly: true }]);
  assert.ok(calls.includes('POST /api/shares/check'), 'the runner checks the folder exists');
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { shares: [] })).status, 409);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/code/mount`, {})).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/nope/mount`, {})).status, 404);
  const c = await (await api('GET', `/api/vms/${vm.id}/console`)).json();
  assert.equal(c.clipboard, true);
  assert.equal(c.files, true);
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
