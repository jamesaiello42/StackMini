// Alerts: when one is due, what is sent, and the settings. Real web server, fake runner and receiver.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AlertWatch } from '../src/alert-watch.js';
import { RestartLimit, wantsRestart } from '../src/crash-restart.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const GB = 1024 ** 3;
const EVENTS = ['crash', 'failed', 'disk', 'runner'];

let runner, receiver, web, dataDir, cookie, hook;
let refuse = false;
const got = [];
const listen = (fn) => new Promise((r) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => r(s)); });

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-alerts-'));
  const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const two = new Date(Date.now() - 2 * 60e3);
  receiver = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/moved') { res.writeHead(302, { location: '/hook' }); return res.end(); }
      if (refuse) { res.writeHead(500); return res.end('secret details'); }
      got.push([req.url, JSON.parse(body)]);
      res.end('{}');
    });
  });
  hook = `http://127.0.0.1:${receiver.address().port}`;
  // its scheduled start fails as soon as the web app is up
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({
    settings: { alerts: { on: true, kind: 'webhook', url: `${hook}/hook`, events: EVENTS } },
    vms: [{ id: 'cccc0001', name: 'Locked', os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: '2026-01-01T00:00:00.000Z',
      power: { start: hhmm(two), stop: null, how: 'suspend', days: [0, 1, 2, 3, 4, 5, 6], savedAt: '2026-01-01T00:00:00.000Z' } }] }));
  runner = await listen((req, res) => {
    const start = req.url.endsWith('/start');
    res.writeHead(start ? 423 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(start ? { error: 'locked' } : req.url.includes('/status') ? { running: false } : { isos: [], downloads: [], storage: { freeBytes: { vmsDir: 500 * GB } } }));
  });
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret' },
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
});

after(() => {
  web?.kill();
  for (const s of [runner, receiver]) { s?.closeAllConnections(); s?.close(); }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};

test('a VM that crashed is told once; one that was turned off is not', () => {
  const now = Date.parse('2026-03-10T12:00:00Z');
  const on = { running: true };
  const dead = { running: false, crashed: true };
  const run = (vm, ...states) => {
    const w = new AlertWatch();
    return states.flatMap((status, i) => w.check({ runnerOk: true, vms: [{ vm: { id: 'a', name: 'dev', ...vm }, status }], free: [] }, now + i * 30_000)).map((a) => a.title);
  };
  assert.deepEqual(run({}, on, dead, dead, dead), ['dev crashed']);
  assert.deepEqual(run({}, on, dead, on, dead, dead), ['dev crashed'], 'started again at once, then really gone');
  assert.deepEqual(run({}, on, null, dead, dead), ['dev crashed'], 'one answer missing');
  assert.deepEqual(run({}, on, { running: false, crashed: false }, dead), [], 'shut down from inside');
  assert.deepEqual(run({}, on, { ...dead, suspended: true }, { ...dead, suspended: true }), [], 'suspended');
  assert.deepEqual(run({}, dead, dead), [], 'was already off when StackMini started');
  assert.deepEqual(run({ lastAction: { action: 'kill', at: new Date(now - 5000).toISOString() } }, on, dead, dead), [], 'Force off');
  assert.deepEqual(run({ lastAction: { action: 'start', at: new Date(now - 5000).toISOString() } }, on, dead, dead), ['dev crashed']);
  assert.deepEqual(run({ lastAction: { action: 'stop', at: new Date(now - 24 * 3600e3).toISOString() } }, on, dead, dead), ['dev crashed'], 'a stop it ignored yesterday');
});

test('starting again after a crash: only VMs that want it, and 3 times in an hour', () => {
  const l = new RestartLimit();
  const min = 60e3;
  assert.deepEqual([0, 5, 10, 15, 59].map((m) => l.allow('a', m * min)), [true, true, true, false, false]);
  assert.equal(l.allow('b', 15 * min), true, 'each VM has its own count');
  assert.equal(l.allow('a', 61 * min), true, 'the first one is over an hour ago');
  l.undo('a');
  assert.equal(l.allow('a', 62 * min), true, 'a start that did not happen is not counted');
  const vm = { engine: 'qemu', restartOnCrash: true };
  assert.equal(wantsRestart(vm), true);
  for (const no of [{ restartOnCrash: false }, { restartOnCrash: undefined }, { restartOnCrash: 'yes' }, { engine: 'tart' }, { template: true }, { pending: {} }, { migration: { state: 'running' } }]) assert.equal(wantsRestart({ ...vm, ...no }), false, JSON.stringify(no));
});

test('a VM frozen by a full drive is told once, and again only after it went on', () => {
  const w = new AlertWatch();
  const see = (status) => w.check({ runnerOk: true, vms: [{ vm: { id: 'a', name: 'dev' }, status }], free: [] }).map((a) => `${a.event}: ${a.title}`);
  const full = { running: true, paused: true, diskError: 'full' };
  assert.deepEqual([see({ running: true }), see(full), see(full), see(null), see(full)].flat(), ['disk: dev is frozen']);
  assert.deepEqual([see({ running: true }), see(full)].flat(), ['disk: dev is frozen']);
});

test('the runner and the disk: told once, and again only after all was well', () => {
  const w = new AlertWatch();
  const see = (runnerOk, gb) => w.check({ runnerOk, vms: [], free: gb == null ? [null] : [gb * GB, 900 * GB] }).map((a) => a.title.replace('StackMini: ', ''));
  assert.deepEqual([see(false), see(false), see(false)].flat(), [], 'a restart for an update');
  assert.deepEqual(see(true, 500), []);
  assert.deepEqual([see(false), see(false), see(false), see(false), see(false)].flat(), ['the runner is offline']);
  assert.deepEqual(see(true, 500), ['the runner is back']);
  assert.deepEqual([see(true, 19), see(true, 18), see(true, 21), see(true, 19)].flat(), ['the disk is nearly full']);
  assert.deepEqual([see(true, null), see(true, 30), see(true, 19)].flat(), ['the disk is nearly full']);
});

test('a scheduled start that fails is sent to the webhook, and not repeated', async () => {
  for (let i = 0; i < 80 && !got.length; i++) await new Promise((r) => setTimeout(r, 100));
  const [url, a] = got[0];
  assert.equal(url, '/hook');
  assert.deepEqual([a.app, a.event, a.title, a.vm], ['StackMini', 'failed', "Locked didn't start on schedule", { id: 'cccc0001', name: 'Locked' }]);
  assert.match(a.message, /locked/);
  assert.equal(got.length, 1);
});

test('settings, a test alert through ntfy, and errors that never repeat the address', async () => {
  assert.equal((await api('PUT', '/api/alerts', { on: true, kind: 'ntfy', url: `${hook}/sub/my-Topic_1`, events: ['disk', 'crash'] })).status, 200);
  assert.deepEqual((await api('GET', '/api/alerts')).body.events, ['crash', 'disk']);
  got.length = 0;
  assert.equal((await api('POST', '/api/alerts/test', {})).body.last.ok, true);
  assert.equal(got[0][0], '/sub/', "JSON goes to the server's address, with the topic inside");
  assert.equal(got[0][1].topic, 'my-Topic_1');
  assert.equal(got[0][1].title, 'StackMini alerts work');

  refuse = true;
  const r = await api('POST', '/api/alerts/test', {});
  refuse = false;
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'The address answered with error 500');
  await api('PUT', '/api/alerts', { on: true, kind: 'webhook', url: `${hook}/moved`, events: EVENTS });
  got.length = 0;
  const moved = await api('POST', '/api/alerts/test', {});
  assert.deepEqual([moved.status, got.length], [502, 0], 'never follows a redirect');
  assert.doesNotMatch(moved.body.error, /moved|127/);

  for (const wrong of [{ url: '' }, { url: 'ntfy.sh/x' }, { url: 'file:///etc/passwd' }, { url: 'https://me:pw@example.com/x' }, { url: 'https://ntfy.sh/' }, { url: 'https://ntfy.sh/a b' }, { events: [] }, { events: ['other'] }]) {
    assert.equal((await api('PUT', '/api/alerts', { on: true, kind: 'ntfy', url: 'https://ntfy.sh/topic', events: EVENTS, ...wrong })).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await api('PUT', '/api/alerts', { on: false, kind: 'ntfy', url: '', events: EVENTS })).body.on, false);
  assert.equal((await api('POST', '/api/alerts/test', {})).status, 409, 'off: nothing is sent');
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8'), /my-Topic_1|moved/);
});

test('alerts need a sign-in', async () => {
  assert.equal((await fetch(`${BASE}/api/alerts`)).status, 401);
});
