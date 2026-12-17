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
      const m = req.url.match(/\/api\/vms\/(\w+)\/(\w+)/);
      let out = { ok: true };
      if (req.url.startsWith('/api/info')) out = { hostArch: 'aarch64', platform: 'darwin', engines: {}, accel: {} };
      else if (m && m[2] === 'start') running.add(m[1]);
      else if (m && m[2] === 'stop') running.delete(m[1]);
      else if (m && m[2] === 'status') out = { running: running.has(m[1]), pid: running.has(m[1]) ? 42 : null };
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
