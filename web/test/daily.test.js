// Timers, automatic snapshots, favourites, and the activity list. Real web server, fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snapDue, timerDue } from '../src/schedule.js';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const LONG_AGO = '2026-01-01T00:00:00.000Z';
const ago = (min) => new Date(Date.now() - min * 60e3);
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const auto = (min, extra) => ({ schedule: 'daily', time: hhmm(ago(min)), weekday: 0, keep: 2, savedAt: LONG_AGO, ...extra });
// one that the runner had just taken when StackMini restarted
const HALF = ago(5);
const HALF_NAME = `auto-${HALF.getFullYear()}-${String(HALF.getMonth() + 1).padStart(2, '0')}-${String(HALF.getDate()).padStart(2, '0')}-${hhmm(HALF).replace(':', '-')}`;
const OLD = ['auto-2026-03-01-03-00', 'auto-2026-03-02-03-00'];

// id: [what is saved, what the runner says, its snapshots]
const VMS = {
  dddd0001: [{}, { running: false }], // wants to restart
  dddd0002: [{}, { running: false }], // and can't be started
  eeee0001: [{ timer: { action: 'suspend', at: ago(1).toISOString() } }, { running: true }],
  eeee0002: [{ timer: { action: 'shutdown', at: ago(1).toISOString() }, power: { start: null, stop: hhmm(ago(30)), how: 'suspend', days: [0, 1, 2, 3, 4, 5, 6], savedAt: LONG_AGO }, lastPower: { slot: LONG_AGO } }, { running: true }],
  eeee0003: [{ timer: { action: 'shutdown', at: ago(45).toISOString() } }, { running: true }],
  eeee0004: [{ timer: { action: 'start', at: ago(1).toISOString() } }, { running: false }],
  ffff0001: [{ autoSnap: auto(5), autoSnaps: OLD }, { running: true }, ['mine', 'auto-2020-01-01-00-00', ...OLD]],
  ffff0002: [{ autoSnap: auto(5), autoSnaps: OLD, lastAutoSnap: { slot: LONG_AGO, at: '2026-03-02T03:00:00.000Z', ok: true, off: true, name: OLD[1] }, lastAction: { action: 'start', at: LONG_AGO } }, { running: false }, [...OLD]],
  ffff0003: [{ autoSnap: auto(5), autoSnaps: OLD }, { running: true }, [...OLD]],
  ffff0004: [{ autoSnap: auto(90) }, { running: true }, []],
  ffff0006: [{ autoSnap: auto(5), autoSnaps: OLD }, { running: false, suspended: true }, [...OLD]],
  ffff0007: [{ autoSnap: auto(5), autoSnaps: OLD, lastAutoSnap: { slot: LONG_AGO, at: '2026-03-02T03:00:00.000Z', ok: true, off: true, name: OLD[1] }, lastAction: { action: 'stop', at: LONG_AGO } }, { running: false }, [OLD[0]]],
  ffff0005: [{}, { running: true }, ['mine']],
  ffff0008: [{ autoSnap: { ...auto(5), time: hhmm(HALF) }, autoSnaps: OLD }, { running: true }, [...OLD, HALF_NAME]],
};
let runner, web, dataDir, cookie;
const calls = [];

const restarted = new Set();
let looks = 0;
let webLog = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-daily-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: Object.entries(VMS).map(([id, [vm]]) => ({
    id, name: `vm ${id}`, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: LONG_AGO, ...vm })) }));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, what, name] = req.url.match(/^\/api\/vms\/(\w+)\/(\w+)(?:\/([\w.-]+))?/) || [];
      const vm = VMS[id];
      let status = 200;
      let out = { ok: true };
      if (req.method !== 'GET' && id) calls.push([req.method, id, what, name || JSON.parse(body || '{}').name || JSON.parse(body || '{}').force]);
      if (what === 'status') out = vm[1];
      if (what === 'snapshots') {
        if (req.method === 'GET') out = vm[2].map((n) => ({ name: n }));
        else if (id === 'ffff0003') { status = 409; out = { error: "Couldn't take a live snapshot: the drive is full" }; }
        else if (req.method === 'POST') vm[2].push(JSON.parse(body).name);
        else vm[2].splice(vm[2].indexOf(name), 1);
      }
      if (what === 'backup') out = { id: 'j1', state: 'done', result: { path: 'a/b', sizeBytes: 5, live: true } };
      if (req.url.startsWith('/api/restarts?')) { looks++; out = { ids: ['dddd0001', 'dddd0002'].filter((x) => req.url.includes(x) && !restarted.has(x)) }; if (looks < 3) { status = 500; out = { error: 'disk trouble' }; } }
      if (what === 'start' && id === 'dddd0001') restarted.add(id);
      if (what === 'start' && id === 'dddd0002') { status = 500; out = { error: 'no memory left' }; }
      if (req.url === '/api/isos') out = { isos: [], downloads: [] };
      if (req.url === '/api/info') out = { dataDir: '/data' };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret' },
  });
  web.stderr.on('data', (d) => { webLog += d; });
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
const getVm = async (id) => (await api('GET', `/api/vms/${id}`)).json();
const callsOf = (id) => calls.filter((c) => c[1] === id);
const until = async (what, ok) => {
  for (let i = 0; i < 80; i++) { const r = await ok(); if (r) return r; await new Promise((x) => setTimeout(x, 100)); }
  throw new Error(`waited too long for ${what}`);
};

test('when a timer and an automatic snapshot are due', () => {
  const at = (s) => new Date(s);
  const vm = { timer: { action: 'suspend', at: at('2026-03-10T22:00:00').toISOString() } };
  assert.equal(timerDue(vm, at('2026-03-10T21:59:59')), null);
  assert.deepEqual([timerDue(vm, at('2026-03-10T22:00:00')).action, timerDue(vm, at('2026-03-10T22:00:00')).late], ['stop', false]);
  assert.equal(timerDue(vm, at('2026-03-11T07:00:00')).late, true, 'the Mac slept through it');
  assert.equal(timerDue({ ...vm, template: true }, at('2026-03-10T22:00:00')), null);
  const s = { autoSnap: { schedule: 'weekly', time: '23:55', weekday: 1, keep: 2, savedAt: LONG_AGO } };
  const due = (v, now) => { const d = snapDue(v, at(now)); return d && hhmm(d); };
  assert.equal(due(s, '2026-03-09T23:54:59'), null);
  assert.equal(due(s, '2026-03-09T23:55:00'), '23:55', 'Monday');
  assert.equal(due(s, '2026-03-10T00:30:00'), '23:55', "Monday's, just after midnight");
  assert.equal(due(s, '2026-03-10T00:55:00'), null, 'more than an hour late');
  assert.equal(due(s, '2026-03-10T23:56:00'), null, 'Tuesday');
  assert.equal(due({ ...s, lastAutoSnap: { slot: at('2026-03-09T23:55:00').toISOString() } }, '2026-03-09T23:56:00'), null, 'once');
  assert.equal(due({}, '2026-03-09T23:55:00'), null);
});

test('timers suspend, shut down without force and start; one the Mac slept through is skipped', async () => {
  await until('the timers', async () => (await Promise.all(['eeee0001', 'eeee0002', 'eeee0003', 'eeee0004'].map(getVm))).every((v) => !v.timer));
  assert.deepEqual(callsOf('eeee0001').map((c) => c[2]), ['suspend']);
  assert.deepEqual(callsOf('eeee0002').map((c) => c.slice(2)), [['stop', false]]);
  assert.deepEqual(callsOf('eeee0003'), []);
  assert.deepEqual(callsOf('eeee0004').map((c) => c[2]), ['start']);
  assert.match((await getVm('eeee0003')).lastPower.error, /asleep or off/);
  assert.equal((await getVm('eeee0002')).lastPower.slot, LONG_AGO, "the schedule's own place is kept");
});

test('a timer is set and cancelled, and bad ones are refused', async () => {
  const put = (body) => api('PUT', '/api/vms/eeee0001/timer', body);
  const vm = await (await put({ action: 'shutdown', minutes: 60 })).json();
  assert.ok(Math.abs(Date.parse(vm.timer.at) - Date.now() - 3600e3) < 10_000);
  assert.equal((await (await put({ action: null })).json()).timer, null);
  for (const body of [{}, { action: 'kill', minutes: 5 }, { action: 'start', minutes: 0 }, { action: 'start', minutes: '5' }, { action: 'start', minutes: 1441 }]) assert.equal((await put(body)).status, 400, JSON.stringify(body));
  assert.equal((await api('PUT', '/api/vms/nope/timer', { action: null })).status, 404);
  assert.equal((await api('PUT', '/api/vms/eeee0001/timer', { action: null }, {})).status, 401);
});

test('automatic snapshots: a new one, only the oldest automatic one goes, and nothing without a reason', async () => {
  await until('the snapshots', async () => (await Promise.all(['ffff0001', 'ffff0002', 'ffff0003', 'ffff0006', 'ffff0007', 'ffff0008'].map(getVm))).every((v) => v.lastAutoSnap && v.lastAutoSnap.slot !== LONG_AGO));
  await until('the oldest to go', () => VMS.ffff0001[2].length === 4);
  const [, , left] = VMS.ffff0001;
  assert.deepEqual(left.slice(0, 3), ['mine', 'auto-2020-01-01-00-00', OLD[1]], "the owner's stay, whatever they're called");
  assert.match(left[3], /^auto-\d{4}-\d\d-\d\d-\d\d-\d\d$/);
  assert.deepEqual(callsOf('ffff0002'), [], 'off since the last one: nothing new to keep');
  assert.equal((await getVm('ffff0002')).lastAutoSnap.unchanged, true);
  assert.match((await getVm('ffff0003')).lastAutoSnap.error, /drive is full/);
  assert.deepEqual(VMS.ffff0003[2], OLD, 'nothing is deleted when no new one was made');
  const asleep = (await getVm('ffff0006')).lastAutoSnap;
  assert.deepEqual([callsOf('ffff0006'), asleep.ok, asleep.suspended], [[], true, true], 'suspended: skipped, not failed');
  assert.equal(callsOf('ffff0007').filter((c) => c[0] === 'POST').length, 1, 'the last one was deleted by hand, so a new one is made');
  assert.deepEqual(callsOf('ffff0004'), [], 'missed by more than an hour');
  const half = await getVm('ffff0008');
  assert.deepEqual([half.lastAutoSnap.ok, callsOf('ffff0008').filter((c) => c[0] === 'POST')], [true, []], 'it was there already: not taken again, and no failure');
  assert.ok(half.autoSnaps.includes(HALF_NAME), 'and it is counted, so it goes one day');
});

test('the settings of automatic snapshots and favourites', async () => {
  const patch = (body) => api('PATCH', '/api/vms/ffff0005', body);
  const vm = await (await patch({ autoSnap: { schedule: 'weekly', time: '04:30', weekday: 3, keep: 5 }, favorite: true })).json();
  assert.deepEqual([vm.autoSnap.schedule, vm.autoSnap.time, vm.autoSnap.weekday, vm.autoSnap.keep, vm.favorite], ['weekly', '04:30', 3, 5, true]);
  assert.equal((await (await patch({ autoSnap: null })).json()).autoSnap, null);
  for (const autoSnap of [{ schedule: 'hourly' }, { schedule: 'daily', time: '25:00' }, { schedule: 'daily', keep: 0 }, { schedule: 'daily', keep: 31 }, { schedule: 'weekly', weekday: 7 }]) assert.equal((await patch({ autoSnap })).status, 400, JSON.stringify(autoSnap));
});

test('a group is snapshotted and backed up', async () => {
  for (const action of ['snapshot', 'backup']) {
    let j = await (await api('POST', '/api/groups', { action, ids: ['ffff0005', 'ffff0003'] })).json();
    j = await until(action, async () => { const x = await (await api('GET', '/api/groups/latest')).json(); return x.finished && x; });
    assert.deepEqual(j.vms.map((v) => v.state), action === 'snapshot' ? ['done', 'failed'] : ['done', 'done']);
  }
  assert.match(VMS.ffff0005[2][1], /^group-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d$/);
  await until('both backups', () => calls.filter((c) => c[2] === 'backup').length === 2);
});

test('activity: newest first, of one machine or of all, and only when signed in', async () => {
  await api('POST', '/api/vms/ffff0005/stop');
  const all = await (await api('GET', '/api/activity')).json();
  assert.deepEqual([all[0].action, all[0].vmId], ['stop', 'ffff0005']);
  assert.ok(all.some((e) => e.action === 'timer-start' && e.vmId === 'eeee0004'));
  assert.ok(all.some((e) => e.action === 'timer-stop' && e.vmId === 'eeee0003' && e.error));
  const one = await (await api('GET', '/api/activity?vm=ffff0001')).json();
  assert.deepEqual(one.map((e) => e.action), ['snapshot-delete', 'snapshot']);
  assert.equal((await (await api('GET', '/api/activity?limit=2')).json()).length, 2);
  for (const q of ['limit=0', 'limit=999', 'limit=x', 'vm=../x']) assert.equal((await api('GET', `/api/activity?${q}`)).status, 400, q);
  assert.equal((await api('GET', '/api/activity', undefined, {})).status, 401);
  fs.appendFileSync(path.join(dataDir, 'audit.log'), '{"at":"2026');
  assert.equal((await api('GET', '/api/activity')).status, 200, 'a line that was cut off');
});

test('a VM that ended to restart is started again, once', async () => {
  for (let i = 0; i < 250 && looks < 5; i++) await new Promise((r) => setTimeout(r, 100));
  const starts = (id) => calls.filter((c) => c[1] === id && c[2] === 'start').length;
  assert.deepEqual([starts('dddd0001'), starts('dddd0002')], [1, 1]);
  assert.equal(webLog.split('disk trouble').length - 1, 1, 'a look that failed twice is in the log once');
  const log = await (await fetch(`${BASE}/api/activity`, { headers: { cookie } })).json();
  assert.deepEqual(log.filter((e) => e.action === 'restarted').map((e) => [e.vmId, e.did]).sort(),
    [['dddd0001', undefined], ['dddd0002', "vm dddd0002 didn't start again after its restart"]]);
});
