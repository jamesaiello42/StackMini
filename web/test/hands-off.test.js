// Saved commands, the storage page, suspending idle machines, the start order and Linux updates.
// Real web server, fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isIdle } from '../src/idle-watch.js';
import { inOrder, pauseAfter } from '../src/start-order.js';
import { CHECK, INSTALL, asShown, readCheck, readProgress } from '../src/updates-script.js';
import { freePort } from './free-port.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const LONG_AGO = '2026-01-01T00:00:00.000Z';
const STEP = 5 * 60e3;
const now = Date.now();
const quiet = (cpu = 1, net = 0.001) => Array.from({ length: 40 }, (_, i) => [Math.floor(now / STEP) * STEP - (40 - i) * STEP, cpu, 900, 10, net]);
const IDLE = { idle: { hours: 2, savedAt: LONG_AGO } };

// id: [what is saved, what the runner says, its usage]
const VMS = {
  aaaa0001: [IDLE, { running: true }, quiet()],
  aaaa0002: [IDLE, { running: true }, quiet(30)], // busy
  aaaa0003: [IDLE, { running: true, backup: { phase: 'copying', progress: 1 } }, quiet()],
  aaaa0004: [{}, { running: true }, quiet()], // not asked for
  aaaa0005: [IDLE, { running: true }, quiet()], // and it can't be suspended
  bbbb0001: [{ order: { n: 2, wait: 0 } }, { running: false }],
  bbbb0002: [{ order: { n: 1, wait: 1 }, autostart: true }, { running: false }],
  bbbb0003: [{ autostart: true }, { running: false }],
  bbbb0004: [{ autostart: true, template: true, order: { n: 1, wait: 0 } }, { running: false }], // made a template since
  cccc0001: [{ os: 'linux' }, { running: true }],
  cccc0002: [{ os: 'windows' }, { running: true }],
  cccc0004: [{ os: 'linux' }, { running: true }], // and it can't take a snapshot
  cccc0003: [{ os: 'linux', isolated: true, network: { mode: 'none' } }, { running: true }],
};
const calls = [];
const scripts = []; // what was run in cccc0001
let waiting = 3; // its updates
let polls = 0;
let checkCode = 0;
let started = {}; // what the runner adds when it starts one
let agentRestarts = false; // right after an installation started
let runner, web, dataDir, cookie, token;

function execAnswer(command) {
  scripts.push(command);
  if (command.includes('manager=apt')) return { code: checkCode, output: checkCode ? 'Could not get lock' : `manager=apt\ncount=${waiting}\nsecurity=${waiting && 1}\nreboot=yes` };
  if (command.includes('run.sh')) return { code: 0, output: '' };
  if (++polls < 2) return { code: 0, output: 'running\nUnpacking…' };
  waiting = 0;
  return { code: 0, output: '0\nAll done' };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-hands-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: Object.entries(VMS).map(([id, [vm]]) => ({
    id, name: `vm ${id}`, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: LONG_AGO, lastAction: { action: 'start', at: LONG_AGO }, ...vm })) }));
  fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify(Object.fromEntries(Object.entries(VMS).filter(([, v]) => v[2]).map(([id, v]) => [id, v[2]]))));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, what, more] = req.url.match(/^\/api\/vms\/(\w+)\/(\w+)(?:\/([\w.-]+))?/) || [];
      let status = 200;
      let out = { ok: true };
      if (req.method !== 'GET' && id) calls.push([id, what, Date.now(), body && JSON.parse(body)]);
      if (what === 'status') out = VMS[id][1];
      if (what === 'start') { VMS[id][1].running = true; out = { ok: true, ...started }; }
      if (what === 'stop') setTimeout(() => { VMS[id][1].running = false; }, 1500);
      if (what === 'suspend' && id === 'aaaa0005') { status = 500; out = { error: 'the drive is full' }; }
      if (what === 'snapshots' && req.method === 'GET') out = id === 'cccc0001' ? [{ name: 'a', memoryBytes: 500 }, { name: 'b', memoryBytes: 0 }] : [];
      if (what === 'snapshots' && req.method === 'POST' && id === 'cccc0004') { status = 409; out = { error: "Couldn't take a live snapshot" }; }
      if (what === 'exec' && !more) { execResult = execAnswer(JSON.parse(body).command); out = { pid: 7 }; }
      if (what === 'exec' && more) out = { done: true, truncated: false, ...execResult };
      if (what === 'exec' && more && agentRestarts && scripts.at(-1).includes('run.sh')) { status = 404; out = { error: 'the VM or its guest agent was restarted' }; }
      if (req.url.startsWith('/api/stats')) out = { host: {}, vms: { cccc0001: { diskBytes: 5000 }, cccc0002: { diskBytes: 9000 } } };
      if (req.url.startsWith('/api/isos')) out = { isos: [{ name: 'a.iso', size: 100 }], downloads: [] };
      if (req.url.startsWith('/api/backups?')) out = [{ vmId: 'cccc0001', vmName: 'one', sizeBytes: 30 }, { vmId: 'cccc0001', vmName: 'one', sizeBytes: 40 }, { vmId: 'gone0001', vmName: 'old', sizeBytes: 90 }];
      if (req.url === '/api/trash') { status = 500; out = { error: 'no answer' }; }
      if (req.url === '/api/storage') out = { vmsDir: '/v', isoDir: '/i', freeBytes: { vmsDir: 777, isoDir: 1 } };
      if (req.url === '/api/info') out = { dataDir: '/data' };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  let execResult;
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret', UPDATES_POLL_MS: '50' },
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
  token = (await (await api('POST', '/api/tokens', { name: 't' })).json()).token;
});

after(() => {
  web?.kill();
  runner?.closeAllConnections();
  runner?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = (method, p, body, headers = { cookie, 'x-vmm': '1' }) => fetch(BASE + p, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const get = async (p) => (await api('GET', p)).json();
const until = async (what, ok) => {
  for (let i = 0; i < 100; i++) { const r = await ok(); if (r) return r; await new Promise((x) => setTimeout(x, 100)); }
  throw new Error(`waited too long for ${what}`);
};
const did = (id) => calls.filter((c) => c[0] === id).map((c) => c[1]);

test('idle: on and quiet for all of the hours, with nothing unknown in between', () => {
  const vm = { createdAt: LONG_AGO, lastAction: { at: LONG_AGO }, ...IDLE };
  const t = quiet().at(-1)[0] + STEP;
  const ago = (min) => new Date(t - min * 60e3).toISOString();
  assert.equal(isIdle(vm, quiet(), t), true);
  assert.equal(isIdle({ ...vm, idle: null }, quiet(), t), false);
  assert.equal(isIdle(vm, quiet(6), t), false, 'busy');
  assert.equal(isIdle(vm, quiet(1, 2), t), false, 'network');
  assert.equal(isIdle(vm, quiet().map((r) => r.slice(0, 4)), t), true, 'no agent, so no network figure');
  assert.equal(isIdle(vm, quiet().map((r, i) => (i === 30 ? [r[0], 60, ...r.slice(2)] : r)), t), false, 'five busy minutes');
  assert.equal(isIdle(vm, quiet().map((r, i) => (i === 30 ? [r[0], null, null, 10] : r)), t), false, 'it was off');
  assert.equal(isIdle(vm, quiet().filter((_, i) => i < 25 || i > 32), t), false, 'the Mac slept');
  assert.equal(isIdle(vm, quiet().slice(-15), t), false, 'not known for that long');
  for (const x of [{ lastAction: { at: ago(100) } }, { createdAt: ago(100) }, { lastIdle: { at: ago(100) } }, { idle: { hours: 2, savedAt: ago(100) } }]) assert.equal(isIdle({ ...vm, ...x }, quiet(), t), false, JSON.stringify(x));
});

test('an idle machine is suspended; a busy one, one being backed up, and one that never asked for it are not', async () => {
  await until('the suspend', () => did('aaaa0001').includes('suspend'));
  await until('the failure', async () => (await get('/api/vms/aaaa0005')).lastIdle);
  const vm = await get('/api/vms/aaaa0001');
  assert.deepEqual([vm.lastAction.action, vm.lastIdle.ok], ['suspend', true]);
  assert.deepEqual(['aaaa0002', 'aaaa0003', 'aaaa0004'].map(did), [[], [], []]);
  assert.match((await get('/api/vms/aaaa0005')).lastIdle.error, /drive is full/);
  const log = await get('/api/activity');
  assert.deepEqual(log.filter((e) => e.action === 'idle-suspend').map((e) => [e.vmId, e.error || null]).sort(), [['aaaa0001', null], ['aaaa0005', 'the drive is full']]);
  assert.equal((await api('PATCH', '/api/vms/aaaa0004', { idle: { hours: 5 } })).status, 400);
  assert.equal((await (await api('PATCH', '/api/vms/aaaa0004', { idle: { hours: 4 } })).json()).idle.hours, 4);
});

test('the start order: by number, the rest last, and back to front when stopping', async () => {
  const vms = [{ id: 'x' }, { id: 'b', order: { n: 2, wait: 9 } }, { id: 'y' }, { id: 'a', order: { n: 1, wait: 5 } }];
  assert.deepEqual(inOrder(vms, 'start').map((v) => v.id), ['a', 'b', 'x', 'y']);
  assert.deepEqual(inOrder(vms, 'stop').map((v) => v.id), ['x', 'y', 'b', 'a']);
  assert.deepEqual([pauseAfter(vms[3], vms[1]), pauseAfter(vms[0], vms[2]), pauseAfter(vms[3], undefined)], [5000, 0, 0]);
  // with the Mac: number 1, its wait, then the one without a number
  const [first, second] = await until('the machines that start with the Mac', () => { const s = calls.filter((c) => c[1] === 'start'); return s.length >= 2 && s; });
  assert.deepEqual([first[0], second[0]], ['bbbb0002', 'bbbb0003']);
  assert.ok(!calls.some(([id, what]) => id === 'bbbb0004' && what === 'start'), "a template isn't started: linked VMs stand on its disk");
  assert.equal((await (await api('PATCH', '/api/vms/bbbb0004', { autostart: true })).json()).autostart, false);
  assert.ok(second[2] - first[2] >= 950, `after ${second[2] - first[2]} ms`);
  // together: the last one stops first, and the next waits until it's off
  VMS.bbbb0001[1].running = true;
  const from = calls.length;
  await api('POST', '/api/groups', { action: 'stop', ids: ['bbbb0002', 'bbbb0001', 'bbbb0003'] });
  await until('the group', async () => (await get('/api/groups/latest')).finished);
  const stops = calls.slice(from).filter((c) => c[1] === 'stop');
  assert.deepEqual(stops.map((c) => [c[0], c[3].force]), [['bbbb0003', false], ['bbbb0001', false], ['bbbb0002', false]]);
  assert.ok(stops[1][2] - stops[0][2] >= 1400 && stops[2][2] - stops[1][2] >= 1400);
  for (const order of [{ n: 0 }, { n: 1, wait: 601 }, { n: '1' }, {}]) assert.equal((await api('PATCH', '/api/vms/bbbb0001', { order })).status, 400);
  assert.equal((await (await api('PATCH', '/api/vms/bbbb0001', { order: null })).json()).order, null);
});

test('saved commands: kept by name, removed again, and not for API tokens', async () => {
  const one = await (await api('POST', '/api/commands', { name: ' Disk  space ', command: 'df -h' })).json();
  assert.equal(one.name, 'Disk space');
  await api('POST', '/api/commands', { name: 'A first', command: 'uptime' });
  assert.equal((await (await api('POST', '/api/commands', { name: 'disk space', command: 'df' })).json()).id, one.id, 'the same name replaces it');
  assert.deepEqual((await get('/api/commands')).map((c) => [c.name, c.command]), [['A first', 'uptime'], ['disk space', 'df']]);
  for (const b of [{ name: '', command: 'x' }, { name: 'x', command: ' ' }, { name: 'x', command: 'x'.repeat(4001) }, { name: 'x'.repeat(61), command: 'x' }]) assert.equal((await api('POST', '/api/commands', b)).status, 400);
  for (const p of ['/api/commands', '/api/vms/cccc0001/updates']) assert.equal((await api('GET', p, undefined, { authorization: `Bearer ${token}` })).status, 403, p);
  assert.equal((await api('GET', '/api/commands', undefined, {})).status, 401);
  assert.equal((await api('DELETE', `/api/commands/${one.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/commands/${one.id}`)).status, 404);
});

test('what takes up space: biggest first, and one part that fails leaves the others', async () => {
  const s = await get('/api/space');
  assert.equal(s.freeBytes, 777);
  assert.deepEqual(s.machines.items.slice(0, 2).map((m) => [m.id, m.bytes, m.snapshots, m.snapshotMemoryBytes]), [['cccc0002', 9000, 0, 0], ['cccc0001', 5000, 2, 500]]);
  assert.equal(s.machines.bytes, 14000);
  assert.deepEqual(s.backups.items.map((b) => [b.name, b.count, b.bytes, b.exists]), [['old', 1, 90, false], ['one', 2, 70, true]]);
  assert.deepEqual([s.images.bytes, s.trash.bytes, s.trash.error], [100, 0, 'no answer']);
});

test('Linux updates: counted, a snapshot first, installed, and counted again', async () => {
  const url = '/api/vms/cccc0001/updates';
  const done = () => until('the job', async () => { const u = await get(url); return ['done', 'failed'].includes(u.job?.state) && u; });
  await api('POST', `${url}/check`, {});
  assert.deepEqual((({ at, ...u }) => u)((await done()).updates), { manager: 'apt', count: 3, security: 1, reboot: true, stale: false });
  assert.equal((await api('POST', `${url}/install`, { snapshot: true })).status, 200);
  assert.equal((await api('POST', `${url}/install`, {})).status, 409, 'one at a time');
  const after = await done();
  assert.deepEqual([after.job.state, after.job.did, after.job.log, after.updates.count], ['done', 'It is up to date', 'All done', 0]);
  const order = calls.filter((c) => c[0] === 'cccc0001').map((c) => (c[1] === 'exec' ? (c[3].command.includes('run.sh') ? 'install' : 'exec') : c[1]));
  assert.ok(order.indexOf('snapshots') < order.indexOf('install') && order.includes('snapshots'), order.join());
  assert.equal(Object.values(JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'cccc0001').snapNotes)[0], 'Before 3 updates');
  [waiting, polls, agentRestarts] = [1, 0, true];
  await api('POST', `${url}/install`, { snapshot: false });
  const quick = await done();
  assert.deepEqual([quick.job.state, quick.updates.count], ['done', 0], quick.job.error);
  agentRestarts = false;
  await api('POST', '/api/vms/cccc0004/updates/install', {});
  const failed = await until('the failure', async () => { const u = await get('/api/vms/cccc0004/updates'); return u.job?.state === 'failed' && u; });
  assert.match(failed.job.error, /live snapshot/);
  assert.ok(!did('cccc0004').includes('exec'), 'without its snapshot nothing is installed');
  // the restart that the updates asked for: done by a start or a reset, but not by going on after a suspend
  for (const [action, says, left] of [['start', { resumed: true }, true], ['start', { already: true }, true], ['start', {}, false], ['reset', {}, false]]) {
    await api('POST', `${url}/check`, {});
    assert.equal((await done()).updates.reboot, true);
    started = says;
    assert.equal((await api('POST', `/api/vms/cccc0001/${action}`, {})).status, 200);
    assert.equal((await get(url)).updates.reboot, left, `${action} ${JSON.stringify(says)}`);
  }
  started = {};
  checkCode = 3;
  await api('POST', `${url}/check`, {});
  assert.match((await done()).job.error, /Could not get lock/);
  // going back to a snapshot from before the updates: they wait again, so it isn't called up to date
  assert.equal((await api('POST', '/api/vms/cccc0001/snapshots/a/restore', {})).status, 200);
  assert.deepEqual((({ updates, job }) => ({ updates, job }))(await get(url)), { updates: null, job: null });
  for (const id of ['cccc0002', 'cccc0003']) assert.ok([400, 409].includes((await api('POST', `/api/vms/${id}/updates/install`, {})).status), id);
  assert.ok(scripts.every((s) => s.length < 4000), 'the runner takes commands of up to 4000 characters');
});

test('what the update scripts print', () => {
  assert.throws(() => readCheck({ code: 4, output: '' }), /apt or dnf/);
  assert.throws(() => readCheck({ code: 0, output: 'nonsense' }), /couldn't look/);
  const long = ['E: The first line, which is too much', ...Array.from({ length: 5 }, (_, i) => `E: Failed to fetch number ${i} of the lists ${'x'.repeat(40)}`)].join('\n');
  assert.throws(() => readCheck({ code: 3, output: long }), (e) => e.message.startsWith("The machine couldn't look for updates: E: Failed to fetch"), 'whole lines');
  assert.deepEqual(readCheck({ code: 0, output: 'manager=dnf\ncount=0' }), { manager: 'dnf', count: 0, security: null, reboot: false, stale: false });
  assert.deepEqual(readProgress('running\nline 1\nline 2'), { done: false, log: 'line 1\nline 2' });
  assert.deepEqual(readProgress('100\nE: broken'), { done: true, code: 100, log: 'E: broken' });
  assert.deepEqual(readProgress('gone'), { done: true, code: null, log: '' });
  assert.match(INSTALL, /systemd-run .*--property=RefuseManualStop=yes /, 'an updated library has Ubuntu restart services, and not the one that installs');
  // apt writes its progress over the same line, which a web page shows as one long row
  assert.equal(readProgress('running\nA\n(Reading ... \r(Reading ... 5%\r(Reading ... 100%\r(Reading ... 65087 files)\nB').log, 'A\n(Reading ... 65087 files)\nB');
  assert.equal(asShown('one\r\ntwo\r\r\n\u001b[1;32mgreen\u001b[0m 50%\r'), 'one\r\ntwo\r\r\ngreen 50%\r', 'Windows line ends and a last unfinished line stay');
});

test('updates: a machine that is still being set up is not called up to date', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bin-'));
  const tool = (name, script) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const check = () => {
    const r = spawnSync('/bin/sh', ['-c', CHECK], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
    return readCheck({ code: r.status, output: r.stdout });
  };
  try {
    tool('apt-get', `case "$*" in *upgrade*) echo 'Inst bash [1] (2 Ubuntu:24.04/noble-security [amd64])';; esac`);
    tool('cloud-init', "echo 'status: running'");
    assert.throws(check, /still being set up/);
    tool('cloud-init', "echo 'status: done'");
    assert.deepEqual([check().count, check().security], [1, 1]);
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});
