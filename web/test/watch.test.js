// The health check, power cuts and the numbers for other programs. Real web server, fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HealthWatch } from '../src/health-watch.js';
import { BatteryWatch, nextStep } from '../src/battery-watch.js';
import { AlertWatch } from '../src/alert-watch.js';
import { History, samplesFrom } from '../src/history-log.js';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const GB = 1024 ** 3;
const MIN = 60_000;
const YES = { ok: true };
const NO = { ok: false, why: 'nothing' };
const DUNNO = { ok: null };

test('health: told once after the whole wait, and only for a VM that answered before', () => {
  const run = (...results) => {
    const w = new HealthWatch();
    return results.map(([min, r]) => w.check('a', r, 10, min * MIN));
  };
  const every = (from, to, r) => Array.from({ length: to - from + 1 }, (_, i) => [from + i, r]);
  assert.ok(run(...every(0, 60, NO)).every((x) => x === null), 'never answered: still being installed');
  const said = run([0, YES], ...every(1, 30, NO), [31, YES], [32, YES]);
  assert.deepEqual(said.map((x, i) => x && [i, x]).filter(Boolean), [[11, 'down'], [31, 'back']]);
  assert.ok(run([0, YES], ...every(1, 9, NO), [10, YES], ...every(11, 20, NO)).every((x) => x === null), 'an answer starts the wait again');
  assert.equal(run([0, YES], ...every(1, 5, NO), ...every(6, 9, DUNNO), [10, NO], [11, NO]).at(-1), 'down', 'a busy agent changes nothing');
  assert.ok(run([0, YES], [1, NO], [500, NO], [501, NO]).every((x) => x === null), 'the Mac slept');
});

test('health: one restart, and not again until it answered', () => {
  const w = new HealthWatch();
  w.check('a', YES, 3, 0);
  for (let m = 1; m < 4; m++) assert.equal(w.check('a', NO, 3, m * MIN), null);
  assert.equal(w.isDown('a'), false);
  assert.equal(w.check('a', NO, 3, 4 * MIN), 'down');
  assert.equal(w.isDown('a'), true);
  assert.equal(w.mayRestart('a'), true);
  w.restarted('a');
  assert.deepEqual([5, 6, 7, 8, 9].map((m) => w.check('a', NO, 3, m * MIN)), [null, null, null, 'down', null]);
  assert.equal(w.mayRestart('a'), false);
  assert.equal(w.check('a', YES, 3, 10 * MIN), 'back');
  assert.equal(w.mayRestart('a'), true);
});

test('a power cut: after the minutes or when little is left, and back only when it stays', () => {
  const cfg = { minutes: 5, percent: 30 };
  const run = (acted, ...list) => { const w = new BatteryWatch(acted); return list.map(([min, source, percent = 90]) => w.check({ source, percent }, cfg, min * MIN)); };
  assert.deepEqual(run(false, [0, 'mains'], [1, 'ups'], [5, 'ups'], [6, 'ups'], [7, 'ups']), [null, null, null, 'out', null]);
  assert.deepEqual(run(false, [0, 'ups', 30]), ['out']);
  assert.deepEqual(run(false, [0, 'battery'], [4, 'mains'], [5, 'battery'], [9, 'battery']), [null, null, null, null], 'short cuts do not add up');
  assert.deepEqual(run(true, [0, 'battery', 5], [1, 'mains'], [2, 'battery'], [3, 'mains'], [4, 'mains'], [5, 'mains'], [6, 'mains']), [null, null, null, null, null, 'back', null]);
  assert.deepEqual(run(false, [0, 'mains'], [9, 'mains']), [null, null]);
});

test('after a power cut: started, waited for, or left to its owner', () => {
  const step = (x) => nextStep({ how: 'suspend', running: false, touched: false, waited: 0, ...x });
  assert.deepEqual([step({}), step({ touched: true }), step({ running: true }), step({ how: 'stop', running: true }), step({ how: 'stop', running: true, waited: 6 * MIN })], ['start', 'drop', 'drop', 'wait', 'drop']);
});

test('health: time spent in another job does not count', () => {
  const w = new HealthWatch();
  const job = { ok: null, job: true };
  const said = [YES, NO, NO, job, job, job, job, NO, NO, NO, NO].map((r, m) => w.check('a', r, 3, m * MIN));
  assert.equal(said.indexOf('down'), 10, '3 minutes after the job, not after the first silence');
});

test('a drive inside a VM that is nearly full is told once', () => {
  const w = new AlertWatch();
  const see = (freeGB, on = true) => {
    const space = [{ mount: '/', totalBytes: 50 * GB, freeBytes: freeGB * GB, low: freeGB < 5 }, { mount: '/data', totalBytes: 50 * GB, freeBytes: 40 * GB, low: false }];
    return w.check({ runnerOk: true, free: [], vms: [{ vm: { id: 'a', name: 'dev' }, status: { running: on, space: on ? space : undefined } }] }).map((a) => `${a.event}: ${a.title}`);
  };
  assert.deepEqual([see(20), see(4), see(3), see(5.5), see(4), see(4, false), see(4)].flat(), ['space: dev is nearly full']);
  assert.deepEqual([see(20), see(4)].flat(), ['space: dev is nearly full']);
});

test('network traffic in the usage history', () => {
  const vm = { id: 'a', cpus: 1, memoryMB: 1024 };
  const s = (net) => samplesFrom({ vms: { a: { running: true, cpuPct: 1, guestMemoryMB: 1, diskBytes: GB, net } } }, [vm]).a;
  assert.deepEqual(s({ rxBps: 1e6, txBps: 250_000 }), [1, 1, 1, 10]);
  assert.deepEqual(s(null), [1, 1, 1]);
  const h = new History();
  const t0 = Date.parse('2026-03-10T12:00:00Z');
  h.add({ a: [1, 1, 1, 10] }, t0);
  h.add({ a: [1, 1, 1] }, t0 + MIN);
  h.add({ a: [1, 1, 1, 20] }, t0 + 2 * MIN);
  assert.deepEqual(h.read('a', 'day', t0 + 3 * MIN), [[t0, 1, 1, 1, 15]]);
});

// ---------- through the web app ----------
let runner, web, dataDir, cookie;
const calls = [];
const power = { supported: true, source: 'ups', percent: 20, present: true };
const VMS = ['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004'];
const on = { aaaa0001: true, aaaa0002: true, aaaa0003: false, aaaa0004: true };
let healthy = YES;
let busyStarts = 0;
let cantSuspendNow = false; // aaaa0004 is in another job
const flicker = []; // what the next questions about the power hear instead
let stopping = false; // aaaa0002 takes its time to shut down

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-watch-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({
    settings: { battery: { on: true, minutes: 60, percent: 30, resume: true } },
    vms: VMS.map((id, i) => ({ id, name: ['dev', 'can\'t suspend', 'off', 'say "hi"\\'][i], os: i === 3 ? 'windows' : 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20,
      portForwards: i ? [] : [{ proto: 'tcp', host: 8081, guest: 80 }], createdAt: '2026-01-01T00:00:00.000Z' })) }));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, what] = req.url.match(/^\/api\/vms\/(\w+)\/(\w+)/) || [];
      if (req.method === 'POST' && id) calls.push([id, what, JSON.parse(body || '{}')]);
      let status = 200;
      let out = { ok: true };
      if (what === 'status') out = { running: on[id] };
      if (what === 'health') out = healthy;
      if (what === 'suspend') { if (id === 'aaaa0002') { status = 400; out = { error: 'has a USB device' }; } else if (id === 'aaaa0004' && cantSuspendNow) { status = 409; out = { error: "This VM is busy: it's being cloned. Try again when that has finished." }; } else on[id] = false; }
      if (what === 'stop') stopping = true;
      if (what === 'start' && id === 'aaaa0001' && busyStarts++ < 2) { status = 409; out = { error: "This VM is busy: it's being cloned. Try again when that has finished." }; } else if (what === 'start') on[id] = true;
      if (req.url === '/api/power') out = { ...power, source: flicker.shift() || power.source };
      if (req.url === '/api/isos') out = { isos: [], downloads: [] };
      if (req.url === '/api/info') out = { storage: { freeBytes: { vmsDir: 500 * GB } } };
      if (req.url.startsWith('/api/stats')) out = { host: { cpuPct: 12.5, usedMemoryMB: 1024, memoryMB: 4096 }, vms: {
        aaaa0001: { running: true, cpuPct: 50, guestMemoryMB: 512, diskBytes: 7, net: { rxBps: 10, txBps: 20 }, space: [{ mount: 'C:\\', totalBytes: 100, freeBytes: 40 }] }, aaaa0003: { running: false, diskBytes: 9 } } };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret', BATTERY_BACK_MS: '300', BATTERY_TICK_MS: '200' },
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
});

after(() => {
  web?.kill();
  runner?.closeAllConnections();
  runner?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = (method, p, body, headers = { cookie, 'x-vmm': '1' }) => fetch(BASE + p, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('a UPS that runs low: the VMs are suspended, or shut down without force', async () => {
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).settings.batteryAway || [];
  for (let i = 0; i < 80 && saved().length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(saved().map((x) => x.id), ['aaaa0001', 'aaaa0002', 'aaaa0004'], 'remembered, for when the power is back');
  assert.deepEqual(calls.filter((c) => c[1] !== 'health'), [['aaaa0001', 'suspend', {}], ['aaaa0002', 'suspend', {}], ['aaaa0002', 'stop', { force: false }], ['aaaa0004', 'suspend', {}]]);
  const s = await (await api('GET', '/api/host/battery')).json();
  assert.deepEqual([s.on, s.minutes, s.percent, s.resume, s.power.source], [true, 60, 30, true, 'ups']);
  // the power comes back while one is still shutting down, and the runner is busy with another
  calls.length = 0;
  power.source = 'mains';
  const starts = (id) => calls.filter((c) => c[0] === id && c[1] === 'start').length;
  // the list is saved a moment after the runner answered
  for (let i = 0; i < 80 && !(on.aaaa0001 && on.aaaa0004 && saved().length < 2); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([starts('aaaa0001'), starts('aaaa0004'), starts('aaaa0002')], [3, 1, 0]);
  assert.ok(stopping && on.aaaa0002);
  assert.deepEqual(saved().map((x) => x.id), ['aaaa0002'], 'kept until it is really off');
  on.aaaa0002 = false;
  for (let i = 0; i < 80 && saved().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([starts('aaaa0002'), on.aaaa0002, starts('aaaa0003'), saved()], [1, true, 0, []]);
  // out again: the power that comes back for a moment doesn't make it forget a VM that was busy
  cantSuspendNow = true;
  power.source = 'ups';
  for (let i = 0; i < 80 && saved().length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  flicker.push('mains');
  for (let i = 0; i < 80 && flicker.length; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 100));
  cantSuspendNow = false;
  for (let i = 0; i < 30 && saved().length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([saved().map((x) => x.id), on.aaaa0004], [['aaaa0001', 'aaaa0002', 'aaaa0004'], false]);
  on.aaaa0002 = false;
  power.source = 'mains';
  for (let i = 0; i < 80 && saved().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([on.aaaa0001, on.aaaa0002, on.aaaa0004], [true, true, true]);
  const put = (b) => api('PUT', '/api/host/battery', { on: false, minutes: 5, percent: 30, resume: true, ...b });
  for (const b of [{ on: 1 }, { minutes: -1 }, { minutes: 241 }, { percent: 5 }, { percent: '30' }, { resume: null }]) assert.equal((await put(b)).status, 400, JSON.stringify(b));
  assert.equal((await put({})).status, 200);
});

test('health: settings are checked, and saving looks at once', async () => {
  on.aaaa0001 = on.aaaa0004 = true;
  const put = async (id, health) => { const r = await api('PUT', `/api/vms/${id}/health`, { health }); return { status: r.status, ...(await r.json()) }; };
  const web80 = { kind: 'web', port: 80, path: '/ok', action: 'alert', minutes: 10 };
  const r = await put('aaaa0001', web80);
  assert.deepEqual([r.status, r.health, r.now.state], [200, web80, 'ok']);
  assert.deepEqual(calls.at(-1), ['aaaa0001', 'health', { kind: 'web', port: 80, path: '/ok', forward: 8081 }]);
  healthy = NO;
  assert.deepEqual((await put('aaaa0004', { kind: 'agent', action: 'restart', minutes: 60 })).now.state, 'waiting');
  for (const [id, h] of [['aaaa0001', { kind: 'ping' }], ['aaaa0001', { ...web80, port: 81 }], ['aaaa0001', { ...web80, path: 'x' }], ['aaaa0001', { ...web80, path: '/a b' }], ['aaaa0001', { ...web80, minutes: 1 }],
    ['aaaa0001', { ...web80, action: 'delete' }], ['aaaa0004', { kind: 'agent', action: 'restart', minutes: 10 }]]) assert.equal((await put(id, h)).status, 400, JSON.stringify(h));
  // a port forward from before is no way in on an internal network: another VM may have that port now
  const network = async (n) => assert.equal((await api('PATCH', '/api/vms/aaaa0001', { network: n })).status, 200);
  on.aaaa0001 = false; // it can only change while it's off
  await network({ mode: 'internal', name: 'lab' });
  const cut = await put('aaaa0001', web80);
  assert.deepEqual([cut.status, /can't reach a web page/.test(cut.error)], [400, true]);
  await network({ mode: 'nat' });
  on.aaaa0001 = true;
  assert.equal((await put('aaaa0001', null)).now.state, 'off');
  assert.equal((await put('nope0000', null)).status, 404);
  assert.equal((await api('PUT', '/api/vms/aaaa0001/health', { health: null }, {})).status, 401);
});

test('metrics: Prometheus text and JSON, only when signed in', async () => {
  const r = await api('GET', '/api/metrics');
  assert.match(r.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  const text = await r.text();
  for (const line of ['stackmini_up 1', 'stackmini_host_cpu_percent 12.5', 'stackmini_vm_running{id="aaaa0001",name="dev"} 1', 'stackmini_vm_cpu_percent{id="aaaa0001",name="dev"} 25',
    'stackmini_vm_drive_free_bytes{id="aaaa0001",name="dev",mount="C:\\\\"} 40', 'stackmini_vm_running{id="aaaa0004",name="say \\"hi\\"\\\\"} 0', '# TYPE stackmini_vm_running gauge']) assert.ok(text.split('\n').includes(line), line);
  assert.ok(!/undefined|NaN|null/.test(text), text);
  const j = await (await api('GET', '/api/metrics?format=json')).json();
  assert.deepEqual([j.host.memory_total_bytes, j.vms[0].receive_bytes_per_second, j.vms[2].disk_bytes], [4 * GB, 10, 9]);
  assert.equal((await api('GET', '/api/metrics?format=xml')).status, 400);
  assert.equal((await api('GET', '/api/metrics', undefined, {})).status, 401);
});

test('battery: a web app that restarts in the middle puts the rest away too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-watch2-'));
  const file = path.join(dir, 'vms.json');
  const at = '2026-01-01T00:00:00.000Z';
  const vm = (id) => ({ id, name: id, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: at, lastAction: { action: 'suspend', at } });
  fs.writeFileSync(file, JSON.stringify({ vms: ['aaaa0003', 'aaaa0001', 'aaaa0004'].map(vm), settings: { batteryAway: [{ id: 'aaaa0003', at, how: 'suspend' }], batteryLeft: ['aaaa0001'],
    battery: { on: true, minutes: 60, percent: 30, resume: true } } }));
  Object.assign(on, { aaaa0001: true, aaaa0003: false, aaaa0004: true });
  cantSuspendNow = false;
  const before = power.source;
  power.source = 'ups';
  const second = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(await freePort()), DATA_DIR: dir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret', BATTERY_BACK_MS: '300', BATTERY_TICK_MS: '100' } });
  try {
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).settings;
    for (let i = 0; i < 100 && saved().batteryAway.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([saved().batteryAway.map((x) => x.id), saved().batteryLeft], [['aaaa0003', 'aaaa0001'], []]);
    assert.deepEqual([on.aaaa0001, on.aaaa0004], [false, true], 'one that was started again since is left alone');
  } finally {
    second.kill();
    power.source = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
