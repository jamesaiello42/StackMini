// Quiet hours for alerts, through whole nights: real web server with a pretend clock, fake runner and receiver.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const NIGHT = { from: '22:00', to: '07:00' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-quiet-'));
const clock = path.join(dir, 'clock');
const full = new Set(); // names of the VMs whose drive is full: each is one alert
let got = [], refuse = false, slow = 0;
let runner, receiver, hook, web, cookie;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn) {
  for (let i = 0; i < 200; i++) { if (await fn()) return; await pause(40); }
  assert.fail(`Waited for: ${what}. Got ${JSON.stringify(got)}`);
}
/** Long enough for the web app to look several times. */
const looks = () => pause(500);
const listen = (fn) => new Promise((r) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => r(s)); });
function time(iso) {
  fs.writeFileSync(`${clock}.new`, `${Date.now()} ${Date.parse(iso)}`);
  fs.renameSync(`${clock}.new`, clock);
}
const api = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const save = (o = {}) => api('PUT', '/api/alerts', { on: true, kind: 'webhook', url: `${hook}/hook`, events: ['disk'], ...o });
const waiting = async () => (await api('GET', '/api/alerts')).body.waiting;

async function start() {
  web = spawn(process.execPath, ['--import', path.join(ROOT, 'test/fake-clock.js'), 'src/server.js'], { cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, TZ: 'UTC', FAKE_CLOCK: clock, PORT: String(PORT), DATA_DIR: dir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret' } });
  await until('the web app', () => fetch(BASE).then(() => true, () => false));
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
}
async function restart() {
  const gone = new Promise((r) => web.once('exit', r));
  web.kill('SIGKILL');
  await gone;
  await start();
}
/** These drives fill up, one after the other, are noticed, and have room again. */
async function trouble(...names) {
  const n = await waiting();
  for (const [i, name] of names.entries()) { full.add(name); await until(`${name} to be held`, async () => await waiting() === n + i + 1); }
  full.clear();
  await looks();
}

before(async () => {
  receiver = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      if (refuse) { res.writeHead(500); return res.end(); }
      got.push(JSON.parse(body).title.replace(' is frozen', ''));
      await pause(slow);
      res.end('{}');
    });
  });
  hook = `http://127.0.0.1:${receiver.address().port}`;
  const names = { eeee0001: 'one', eeee0002: 'two', eeee0003: 'three' };
  runner = await listen((req, res) => {
    const name = names[req.url.match(/\/vms\/(\w+)\/status/)?.[1]];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(name ? { running: true, ...(full.has(name) ? { paused: true, diskError: 'full' } : {}) } : { isos: [], downloads: [], storage: { freeBytes: { vmsDir: 5e11 } } }));
  });
  fs.writeFileSync(path.join(dir, 'vms.json'), JSON.stringify({ settings: {}, vms: Object.entries(names).map(([id, name]) => (
    { id, name, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 1, memoryMB: 1024, diskGB: 8, portForwards: [], createdAt: '2026-01-01T00:00:00.000Z' })) }));
  time('2026-03-10T12:00:00Z');
  await start();
});

after(() => {
  web?.kill();
  for (const s of [runner, receiver]) { s?.closeAllConnections(); s?.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('saved, kept by a PUT that leaves it out, and refused when it makes no sense', async () => {
  assert.equal((await api('GET', '/api/alerts')).body.quiet, null, 'off by default');
  assert.deepEqual((await save({ quiet: NIGHT })).body.quiet, NIGHT);
  assert.deepEqual((await save()).body.quiet, NIGHT);
  for (const quiet of [{}, 'night', true, { from: '22:00' }, { from: '24:00', to: '07:00' }, { from: '22:60', to: '07:00' }, { from: '22:00', to: '22:00' }]) {
    const r = await save({ quiet });
    assert.equal(r.status, 400, JSON.stringify(quiet));
    assert.match(r.body.error, /time/);
  }
  assert.deepEqual((await api('GET', '/api/alerts')).body.quiet, NIGHT, 'a refused one changes nothing');
});

test('a night: held, kept through a restart, and sent once at the end, oldest first', async () => {
  time('2026-03-10T22:00:00Z');
  await trouble('two', 'one', 'three');
  assert.equal((await api('POST', '/api/alerts/test', {})).status, 200);
  assert.deepEqual(got, ['StackMini alerts work'], 'only a test goes out');
  got = [];
  await restart();
  time('2026-03-11T06:59:30Z');
  await looks();
  assert.deepEqual([got, await waiting()], [[], 3]);
  time('2026-03-11T07:00:00Z');
  await until('all three', async () => await waiting() === 0);
  assert.deepEqual(got, ['two', 'one', 'three']);
  await restart();
  await looks();
  assert.equal(got.length, 3, 'not again after a restart');
});

test('a restart while the held ones go out sends none of the finished ones again', async () => {
  time('2026-03-11T23:00:00Z');
  await trouble('one', 'two', 'three');
  got = [];
  slow = 400;
  time('2026-03-12T07:00:00Z');
  await until('the second one to be under way', () => got.length === 2);
  slow = 0;
  await restart();
  await until('the last one', async () => await waiting() === 0);
  assert.equal(got.filter((n) => n === 'one').length, 1);
  assert.ok(got.includes('three'));
});

test('after the night there is still an hour of tries', async () => {
  time('2026-03-12T23:00:00Z');
  await trouble('one', 'two');
  got = [];
  refuse = true;
  time('2026-03-13T07:00:00Z');
  await looks();
  time('2026-03-13T07:55:00Z');
  await looks();
  assert.equal(await waiting(), 2, 'not given up');
  time('2026-03-13T08:01:00Z');
  await until('the first one to be given up', async () => await waiting() < 2);
  refuse = false;
  await until('nothing to be left', async () => await waiting() === 0);
  assert.ok(!got.includes('one'));
});

test('quiet hours off sends what is held; another address or alerts off throws it away', async () => {
  time('2026-03-13T23:00:00Z');
  await trouble('one');
  got = [];
  await save({ quiet: null });
  await until('the held one', () => got.length === 1);
  await save({ quiet: NIGHT });
  await trouble('one');
  assert.equal((await save({ url: `${hook}/other` })).body.waiting, 0);
  await trouble('two');
  assert.equal((await save({ on: false, url: `${hook}/other` })).body.waiting, 0);
  await save({ url: `${hook}/other` });
  got = [];
  await restart();
  time('2026-03-14T07:00:00Z');
  await looks();
  assert.deepEqual(got, []);
});
