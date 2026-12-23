// The saved VM list and VMs on the move must survive damage, restarts and lost connections.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { freePort } from './free-port.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'resilience-token-123456';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
let runner;
const lost = {}; // address -> [ms, status, body] for each time it's asked; without a status there is never an answer
const asked = [];
let vmStatus = { running: true };
let backupAnswers = []; // [status, body] for each backup request and each question about it

before(async () => {
  runner = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      asked.push(`${req.method} ${req.url.split('?')[0]}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/storage') return req.socket.destroy(); // a lost connection
      if (lost[req.url]?.length) {
        const [ms, code, body] = lost[req.url].shift();
        if (code) setTimeout(() => { res.statusCode = code; res.end(JSON.stringify(body)); }, ms);
        return;
      }
      if (/\/backup$|^\/api\/jobs\//.test(req.url)) {
        const [code, body] = backupAnswers.shift() || [500, { error: 'nothing left' }];
        if (!code) return req.socket.destroy();
        res.statusCode = code;
        return res.end(JSON.stringify(body));
      }
      const out = req.url.endsWith('/migration-info') ? { disks: [] }
        : /\/status/.test(req.url) ? vmStatus
          : req.url === '/api/info' ? { hostArch: 'aarch64', hostname: 'here', engines: {}, dataDir: '/x' } : { ok: true };
      res.end(JSON.stringify(out));
    });
  });
  // every stream says which address was asked for, then sends back what it gets
  const streams = new WebSocketServer({ server: runner });
  streams.on('connection', (ws, req) => {
    ws.send(`${req.url} ${req.headers.authorization === `Bearer ${TOKEN}` ? 'with' : 'without'} the token`);
    ws.on('message', (d, isBinary) => ws.send(d, { binary: isBinary }));
  });
  await new Promise((r) => runner.listen(0, '127.0.0.1', r));
});
after(() => { cleanups.forEach((f) => f()); runner.close(); });

const vm = (id, more = {}) => ({ id, name: id, engine: 'qemu', os: 'linux', arch: 'aarch64', cpus: 1, memoryMB: 1024, diskGB: 8, ...more });

async function webWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-res-'));
  for (const [n, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), typeof text === 'string' ? text : JSON.stringify(text));
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: TOKEN, ADMIN_PASSWORD: 'secret', MIGRATE_RETRY_MS: '10', BACKUP_TICK_MS: '100' } });
  const w = { dir, port, child, err: '', exited: null };
  child.stderr.on('data', (d) => { w.err += d; });
  child.on('exit', (code) => { w.exited = code; });
  cleanups.push(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && w.exited === null; i++) {
    if (await fetch(base).then(() => true, () => false)) break;
    await wait(100);
  }
  if (w.exited !== null) return w;
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
  w.cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  w.api = (method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-vmm': '1', cookie: w.cookie }, body: body ? JSON.stringify(body) : undefined }).then((x) => x.json());
  return w;
}

test('a damaged VM list comes back from the copy; the damaged one is kept', async () => {
  const w = await webWith({ 'vms.json': '{"vms": [{"id"', 'vms.json.bak': { vms: [vm('keep0001')] } });
  assert.deepEqual((await w.api('GET', '/api/vms')).map((v) => v.id), ['keep0001']);
  assert.ok(fs.readdirSync(w.dir).some((n) => n.startsWith('vms.json.damaged-')));
});

test("a damaged VM list with no copy is never overwritten: StackMini doesn't start", async () => {
  const w = await webWith({ 'vms.json': '' });
  assert.notEqual(w.exited, null);
  assert.match(w.err, /saved list of VMs .* can't be read/);
  assert.equal(fs.readFileSync(path.join(w.dir, 'vms.json'), 'utf8'), '');
});

test('a restart during a move leaves a normal VM, not one to delete', async () => {
  const w = await webWith({ 'vms.json': { vms: [vm('move0001', { pending: { stage: 'moving' } }), vm('prep0001', { pending: { stage: 'preparing' } })] } });
  const [moving, preparing] = await w.api('GET', '/api/vms');
  assert.equal(moving.pending, undefined);
  assert.equal(preparing.pending.stage, 'error');
  assert.ok(fs.existsSync(path.join(w.dir, 'vms.json.bak')), 'each save keeps the list from before it');
});

test('StackMini restarted while a VM moves to another Mac: the old copy never starts by itself', async () => {
  const moving = (id) => vm(id, { autostart: true, restartOnCrash: true, timer: { action: 'start', at: '2099-01-01T00:00:00.000Z' }, autoSnap: { schedule: 'daily', time: '03:00', weekday: 0, keep: 3, savedAt: '2026-01-01T00:00:00.000Z' }, migration: { state: 'running', to: 'http://other' } });
  const settled = async (w, id) => {
    for (let i = 0; i < 50; i++) {
      const v = await w.api('GET', `/api/vms/${id}`);
      if (v.migration.state !== 'running') return v;
      await wait(100);
    }
    return assert.fail('still running');
  };
  try {
    vmStatus = { running: true, migration: { phase: 'moving memory' } };
    asked.length = 0;
    let w = await webWith({ 'vms.json': { vms: [moving('out00001'), vm('in000001', { pending: { stage: 'migrating' } })] } });
    assert.equal((await w.api('GET', '/api/vms/out00001')).migration.state, 'running', 'the runner goes on with it');
    assert.equal((await w.api('GET', '/api/vms/in000001')).pending.stage, 'migrating', 'one that is arriving can still be finished');
    assert.match((await w.api('POST', '/api/vms/out00001/start')).error, /moving to another Mac/);
    vmStatus = { running: false, migration: { phase: 'done' } };
    const gone = await settled(w, 'out00001');
    assert.match(gone.migration.error, /Don't start this old copy/);
    assert.ok(!asked.some((x) => /out00001\/start$/.test(x)));
    assert.deepEqual([gone.autostart, gone.restartOnCrash, gone.timer, gone.autoSnap], [false, false, null, null]);

    vmStatus = { running: true, migration: { phase: 'failed' } };
    w = await webWith({ 'vms.json': { vms: [moving('out00002')] } });
    const here = await settled(w, 'out00002');
    assert.match(here.migration.error, /goes on here/);
    assert.equal(here.autostart, true, 'its settings stay');
  } finally { vmStatus = { running: true }; }
});

test("a VM that has moved is never deleted on the other Mac, even when that Mac's answer is lost", async () => {
  const seen = [];
  const other = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.url);
      if (req.url.endsWith('/finish')) return req.socket.destroy();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/api/host' ? { connected: true, hostname: 'other' } : { nbdPort: 1, migPort: 2, key: 'k', exports: [] }));
    });
  });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  cleanups.push(() => other.close());
  const w = await webWith({ 'vms.json': { vms: [vm('gone0001', { autostart: true })] } });
  await w.api('POST', '/api/vms/gone0001/migrate', { url: `http://127.0.0.1:${other.address().port}`, token: 'vmm_abc', deleteSource: true });
  let v;
  for (let i = 0; i < 50; i++) {
    v = await w.api('GET', '/api/vms/gone0001');
    if (v.migration.state !== 'running') break;
    await wait(100);
  }
  assert.equal(v.migration.state, 'error');
  assert.match(v.migration.error, /moved to .* didn't confirm/);
  assert.equal(v.autostart, false);
  assert.ok(seen.filter((u) => u.endsWith('/finish')).length > 1, 'it asks again');
  assert.ok(!seen.some((u) => u.endsWith('/abort')), 'never told to delete it');
  assert.ok(!asked.includes('DELETE /api/vms/gone0001'), 'and this copy stays too');
});

test('a broken WebSocket frame never stops the web app', async () => {
  const w = await webWith({ 'vms.json': { vms: [vm('sock0001')] } });
  await new Promise((resolve) => {
    const c = net.connect(w.port, '127.0.0.1', () => c.write(`GET /ws/console/sock0001 HTTP/1.1\r\nHost: 127.0.0.1:${w.port}\r\nCookie: ${w.cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
    c.once('data', (d) => { assert.match(String(d), /101 Switching/); c.write(Buffer.from([0xff, 0x01, 0x00])); });
    c.on('error', () => {});
    c.on('close', resolve);
    setTimeout(() => c.destroy(), 1500);
  });
  await wait(200);
  assert.equal(w.exited, null);
  assert.equal((await w.api('GET', '/api/vms')).length, 1);
});

test('the console, its sound and Remote Desktop: each reaches its own stream of the VM, both ways', async () => {
  const w = await webWith({ 'vms.json': { vms: [vm('strm0001'), vm('strm0098', { os: 'windows', winVersion: '9x' })] } });
  const ticket = 'a'.repeat(32);
  const input = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  for (const [page, stream, text] of [
    ['console/strm0001?client=ownerclient1', 'strm0001/vnc?engine=qemu&head=0', false],
    ['console/strm0001?head=2', 'strm0001/vnc?engine=qemu&head=2', false],
    ['console/strm0001?head=9', 'strm0001/vnc?engine=qemu&head=3', false],
    ['console/strm0098', 'strm0098/vnc?engine=qemu&head=0&mouse=9x', false],
    ['audio/strm0001', 'strm0001/audio?engine=qemu&head=0', false],
    [`rdp/strm0001?ticket=${ticket}`, `strm0001/rdp?ticket=${ticket}`, true],
  ]) {
    const ws = new WebSocket(`ws://127.0.0.1:${w.port}/ws/${page}`, { headers: { cookie: w.cookie } });
    const got = [];
    ws.on('message', (d, isBinary) => got.push([d, isBinary]));
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(text ? '3.key,2.97,1.1;' : input); // at once: it waits until the runner has answered
    for (let i = 0; i < 100 && got.length < 2; i++) await wait(20);
    assert.equal(String(got[0][0]), `/api/vms/${stream} with the token`);
    assert.deepEqual(got[1], text ? [Buffer.from('3.key,2.97,1.1;'), false] : [input, true], page);
    if (page.includes('client=')) assert.equal((await w.api('GET', '/api/vms/strm0001/console-size?client=ownerclient1')).owner, true, 'the first console sets the size');
    ws.close();
  }
  const bad = new WebSocket(`ws://127.0.0.1:${w.port}/ws/rdp/strm0001?ticket=short`, { headers: { cookie: w.cookie } });
  await assert.rejects(new Promise((resolve, reject) => { bad.on('open', resolve); bad.on('error', reject); }), /403/);
});

test('a scheduled backup is tried again after something passing, and only a real failure is reported', async () => {
  const daily = { backup: { schedule: 'daily', time: '00:00', keep: 3 } };
  const lastOf = async (w, id) => {
    for (let i = 0; i < 100; i++) {
      const { lastBackup } = await w.api('GET', `/api/vms/${id}`);
      if (lastBackup) return lastBackup;
      await wait(50);
    }
    return assert.fail('no backup');
  };
  const running = [200, { id: 'j1', state: 'running' }];
  const done = [200, { id: 'j1', state: 'done', result: { path: 'x/1', sizeBytes: 5, live: false } }];
  backupAnswers = [
    [409, { error: 'This VM is busy: it is being cloned.' }],
    running, [404, { error: 'job not found' }], // the runner restarted halfway
    running, [0], running, done, // one lost answer is no failure
  ];
  const w = await webWith({ 'vms.json': { vms: [vm('back0001', daily)] } });
  const good = await lastOf(w, 'back0001');
  assert.deepEqual([good.ok, good.path, backupAnswers.length], [true, 'x/1', 0]);
  await wait(300);
  assert.equal((await w.api('GET', '/api/vms/back0001')).lastBackup.at, good.at, 'one backup, not a second one right after it');
  w.child.kill();

  backupAnswers = [running, [200, { id: 'j1', state: 'error', error: 'The drive is full' }]];
  const failed = await lastOf(await webWith({ 'vms.json': { vms: [vm('back0002', daily)] } }), 'back0002');
  assert.deepEqual([failed.ok, failed.error], [false, 'The drive is full'], 'not tried again: copying it all once more would fail too');
});

test('when the runner gives no answer, the log says why; the page gets no more than the message', async () => {
  const w = await webWith({ 'vms.json': { vms: [] } });
  const said = await w.api('GET', '/api/space');
  assert.match(said.error, /^Cannot reach the VM runner at \S+ Is it running on the host\?$/);
  assert.match(w.err, /GET \/api\/space Cannot reach the VM runner.*\(ECONNRESET after \d+ ms\)/);
});

test('a question the runner never got is asked once more; the first good answer counts, and a job is never repeated', async () => {
  const w = await webWith({ 'vms.json': { vms: [] } });
  const id = 'fck0000000a';
  Object.assign(lost, {
    '/api/filechecks': [[], [0, 200, ['the second answer']]],
    [`/api/filechecks/${id}`]: [[3000, 200, { state: 'the first, late' }], [0, 404, { error: 'gone' }]],
    [`/api/filechecks/${id}/cancel`]: [[3000, 200, { state: 'cancelled' }], [0, 500, { error: 'twice' }]],
  });
  const [list, one, job] = await Promise.all([w.api('GET', '/api/filechecks'), w.api('GET', `/api/filechecks/${id}`), w.api('POST', `/api/filechecks/${id}/cancel`)]);
  assert.deepEqual([list, one.state, job.state], [['the second answer'], 'the first, late', 'cancelled']);
  assert.equal(asked.filter((a) => a === `POST /api/filechecks/${id}/cancel`).length, 1);
  assert.match(w.err, /GET \/api\/filechecks: the runner didn't answer within 2500 ms; asked again, and it did/);
  assert.doesNotMatch(w.err, new RegExp(id));
});
