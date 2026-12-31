// The power schedule: when a start or stop is due, and what the web app then asks the runner to do.
// Real web server, fake runner, made-up VMs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { powerDue } from '../src/schedule.js';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const LONG_AGO = '2026-01-01T00:00:00.000Z';

const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const minutesAgo = (n) => hhmm(new Date(Date.now() - n * 60e3));
const plan = (p) => ({ start: null, stop: null, how: 'suspend', days: EVERY_DAY, savedAt: LONG_AGO, ...p });

// id: [what is saved, what the runner says]
const VMS = {
  bbbb0001: [{ name: 'Starts', power: plan({ start: minutesAgo(2) }) }, { running: false }],
  bbbb0002: [{ name: 'Suspends', power: plan({ stop: minutesAgo(2) }) }, { running: true }],
  bbbb0003: [{ name: 'Shuts down', power: plan({ stop: minutesAgo(2), how: 'shutdown' }) }, { running: true }],
  bbbb0004: [{ name: 'Backing up', power: plan({ stop: minutesAgo(2) }) }, { running: true, backup: { phase: 'copying', progress: 5 } }],
  bbbb0005: [{ name: 'Locked', power: plan({ start: minutesAgo(2) }) }, { running: false }],
  bbbb0006: [{ name: 'Already on', power: plan({ start: minutesAgo(2) }) }, { running: true }],
  bbbb000a: [{ name: 'Paused', power: plan({ start: minutesAgo(2) }) }, { running: true, paused: true }],
  bbbb0007: [{ name: 'Missed', power: plan({ stop: minutesAgo(30) }) }, { running: true }],
  bbbb0009: [{ name: 'Busy', power: plan({ start: minutesAgo(2) }) }, { running: false }],
  bbbb0008: [{ name: 'No schedule' }, { running: true }],
};
let runner, web, dataDir, cookie;
const calls = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-power-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: Object.entries(VMS).map(([id, [vm]]) => ({
    id, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: LONG_AGO, ...vm })) }));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, what] = req.url.match(/^\/api\/vms\/(\w+)\/(\w+)/) || [];
      let status = 200;
      let out = { ok: true };
      if (what === 'status') out = VMS[id]?.[1] || { running: false };
      else if (id) calls.push([req.method, id, what, body]);
      if (id === 'bbbb0005' && what === 'start') { status = 423; out = { error: 'locked' }; }
      if (id === 'bbbb0009' && what === 'start') { status = 409; out = { error: "This VM is busy: it's being backed up. Try again when that has finished." }; }
      if (req.url === '/api/isos') out = { isos: [], downloads: [] };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret' },
    stdio: 'ignore',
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

const api = (method, p, body) => fetch(BASE + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const getVm = async (id) => (await api('GET', `/api/vms/${id}`)).json();

test('when a start or stop is due', () => {
  const at = (s) => new Date(s);
  const due = (vm, now) => { const d = powerDue(vm, at(now)); return d && `${d.action} ${hhmm(d.at)}`; };
  const both = { power: plan({ start: '08:00', stop: '23:55' }) };
  assert.equal(due(both, '2026-03-10T07:59:59'), null, 'not before the time');
  assert.equal(due(both, '2026-03-10T08:00:00'), 'start 08:00');
  assert.equal(due(both, '2026-03-10T08:09:59'), 'start 08:00', 'a little late is fine');
  assert.equal(due(both, '2026-03-10T08:10:00'), null, 'too late: skipped');
  assert.equal(due(both, '2026-03-11T00:02:00'), 'stop 23:55', 'just after midnight');
  assert.equal(due({ ...both, lastPower: { slot: at('2026-03-10T08:00:00').toISOString() } }, '2026-03-10T08:01:00'), null, 'once');
  assert.equal(due({ ...both, lastPower: { slot: at('2026-03-09T08:00:00').toISOString() } }, '2026-03-10T08:01:00'), 'start 08:00', 'again the next day');
  assert.equal(due({ power: { ...both.power, savedAt: at('2026-03-10T08:01:00').toISOString() } }, '2026-03-10T08:02:00'), null, 'saving a schedule never acts on a time that just passed');
  assert.equal(due({ power: plan({ start: '08:00', stop: '08:05' }) }, '2026-03-10T08:06:00'), 'stop 08:05', 'the latest one wins');
  const weekdays = { power: plan({ start: '08:00', stop: '23:55', days: [1, 2, 3, 4, 5] }) };
  assert.equal(due(weekdays, '2026-03-08T08:00:00'), null, 'Sunday');
  assert.equal(due(weekdays, '2026-03-09T08:00:00'), 'start 08:00', 'Monday');
  assert.equal(due(weekdays, '2026-03-14T00:01:00'), 'stop 23:55', "Friday's stop, just after midnight");
  assert.equal(due({ ...both, template: true }, '2026-03-10T08:00:00'), null);
  assert.equal(due({ ...both, pending: { stage: 'cloning' } }, '2026-03-10T08:00:00'), null);
  assert.equal(due({}, '2026-03-10T08:00:00'), null);
  assert.equal(due({ power: null }, '2026-03-10T08:00:00'), null);
});

test('the web app starts, suspends and shuts down VMs on their schedule, and nothing else', async () => {
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms;
  const handled = ['bbbb0001', 'bbbb0002', 'bbbb0003', 'bbbb0005', 'bbbb0006', 'bbbb000a'];
  for (let i = 0; i < 80 && !handled.every((id) => saved().find((v) => v.id === id).lastPower); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(calls.map(([m, id, what]) => `${m} ${id} ${what}`).sort(), [
    'POST bbbb0001 start', 'POST bbbb0002 suspend', 'POST bbbb0003 stop', 'POST bbbb0005 start', 'POST bbbb0009 start', 'POST bbbb000a resume']);
  assert.deepEqual(JSON.parse(calls.find((c) => c[2] === 'stop')[3]), { force: false }, 'never forced');
  const last = async (id) => { const { ok, did, error } = (await getVm(id)).lastPower; return ok ? did : error; };
  assert.equal(await last('bbbb0001'), 'started');
  assert.equal(await last('bbbb0002'), 'suspended');
  assert.equal(await last('bbbb0003'), 'asked to shut down');
  assert.match(await last('bbbb0005'), /locked/);
  assert.equal(await last('bbbb0006'), 'already running');
  assert.equal(await last('bbbb000a'), 'resumed', 'paused is not running');
  assert.equal((await getVm('bbbb0004')).lastPower, undefined, 'a backup is running: it tries again later');
  const busy = await getVm('bbbb0009');
  assert.equal(busy.lastPower, undefined, 'another job has it: it tries again later');
  assert.equal(busy.startError, undefined, 'and that is not a failed start');
  assert.equal((await getVm('bbbb0007')).lastPower, undefined, 'half an hour late: skipped');
});

test('saving a schedule, and what is refused', async () => {
  const patch = (power) => api('PATCH', '/api/vms/bbbb0008', { power });
  let vm = await (await patch({ start: '08:00', stop: '23:00', how: 'shutdown', days: [5, 1, 1] })).json();
  const { savedAt, ...power } = vm.power;
  assert.deepEqual(power, { start: '08:00', stop: '23:00', how: 'shutdown', days: [1, 5] });
  assert.ok(Date.now() - Date.parse(savedAt) < 10000);
  for (const wrong of [{ start: '25:00' }, { start: '08:00', stop: '08:00' }, { stop: '23:00', how: 'kill' }, { start: '08:00', days: [] }, { start: '08:00', days: [7] }, { start: '08:00', days: 'all' }]) {
    assert.equal((await patch(wrong)).status, 400, JSON.stringify(wrong));
  }
  vm = await (await api('PATCH', '/api/vms/bbbb0008', { notes: 'hello' })).json();
  assert.equal(vm.power.stop, '23:00', 'saving something else keeps it');
  vm = await (await patch({ start: null, stop: null })).json();
  assert.equal(vm.power, null, 'no times: off');
});

test('a copy, and a template, have no schedule', async () => {
  const copy = await (await api('POST', '/api/vms/bbbb0001/clone', { name: 'Copy' })).json();
  assert.ok(copy.id);
  assert.equal(copy.power, undefined);
  assert.equal(copy.lastPower, undefined);
  const tpl = await (await api('POST', '/api/vms/bbbb0005/template', { on: true })).json();
  assert.equal(tpl.template, true);
  assert.equal(tpl.power, null);
});
