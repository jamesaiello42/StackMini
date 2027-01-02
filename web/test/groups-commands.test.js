// One command on several VMs: who may, where it may run, and how results come back. Real web server, fake runner.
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
const SECRET = 'hunter2-in-a-command';
const STATUS = { dddd0001: { running: true }, dddd0002: { running: true, backup: { phase: 'copying', progress: 5 } }, dddd0003: { running: true, paused: true }, dddd0004: { running: false }, dddd0005: { running: false, encryption: { encrypted: true, locked: true } } };
const VMS = { ...Object.fromEntries(Object.keys(STATUS).map((id) => [id, {}])), cccc0001: {}, cccc0002: {}, cccc0003: {}, cccc0004: { isolated: true, network: { mode: 'none' } }, cccc0005: { template: true }, cccc0006: { engine: 'tart', os: 'macos' }, cccc0007: {} };
VMS.dddd0005.encrypted = true;
const started = [];
const actions = [];
let runner, web, dataDir, cookie, polls = 0, slow = true;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-run-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: Object.entries(VMS).map(([id, vm]) => ({
    id, name: `vm ${id}`, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: '2026-01-01T00:00:00.000Z', ...vm })) }));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, pid, name] = req.url.match(/^\/api\/vms\/(\w+)\/exec(?:\/(\d+)(?:\/(\w+))?)?$/) || [];
      let status = 200, out = { running: true };
      if (id && !pid) { started.push([id, JSON.parse(body).command]); out = { pid: 5, ...(JSON.parse(body).apart ? { apart: 'ab12' } : {}) }; }
      if (id === 'cccc0003') { status = 503; out = { error: 'The guest agent is not answering' }; }
      if (id && pid) out = id === 'cccc0001' && ++polls < 3 ? { done: false } : { done: true, code: id === 'cccc0002' ? 100 : 0, output: `from ${id}`, truncated: false };
      if (id && pid && name !== 'ab12') status = 404; // asked for without the name that it got
      if (id === 'cccc0007' && pid && slow) out = { done: false };
      const [, on, what] = req.url.match(/^\/api\/vms\/(dddd\w+)\/(\w+)/) || [];
      if (what === 'status') out = STATUS[on];
      else if (on) {
        actions.push([on, what, JSON.parse(body || '{}').force]);
        if (on === 'dddd0004' && what === 'start') out = { ok: true, warning: 'It started without its TPM' };
        if (on === 'dddd0005') { status = 423; out = { error: 'locked' }; }
      }
      if (req.url === '/api/isos') out = { isos: [], downloads: [] };
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, stdio: ['ignore', fs.openSync(path.join(dataDir, 'log'), 'w'), 'ignore'],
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
  runner?.closeAllConnections();
  runner?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const api = (method, p, body, headers = { cookie, 'x-vmm': '1' }) => fetch(BASE + p, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('runs in each VM and reports every result, also when one fails', async () => {
  let run = await (await api('POST', '/api/runs', { command: `echo ${SECRET}`, ids: ['cccc0001', 'cccc0002', 'cccc0003', 'cccc0001'] })).json();
  assert.equal(run.vms.length, 3, 'the same VM only once');
  for (let i = 0; i < 100 && run.vms.some((r) => ['waiting', 'running'].includes(r.state)); i++) {
    await new Promise((r) => setTimeout(r, 100));
    run = await (await api('GET', `/api/runs/${run.id}`)).json();
  }
  assert.deepEqual(run.vms.map((r) => [r.state, r.code, r.output, r.error]), [
    ['done', 0, 'from cccc0001', undefined], ['done', 100, 'from cccc0002', undefined], ['failed', undefined, undefined, 'The guest agent is not answering'],
  ]);
  assert.equal((await (await api('GET', '/api/runs/latest')).json()).id, run.id);
  assert.equal((await api('GET', '/api/runs/nope')).status, 404);
  // logged that it ran, never what: a command can hold a password
  const everything = fs.readdirSync(dataDir).filter((f) => fs.statSync(path.join(dataDir, f)).isFile()).map((f) => fs.readFileSync(path.join(dataDir, f), 'utf8')).join('\n');
  assert.match(everything, /run-command/);
  assert.ok(!everything.includes(SECRET));
});

test('a command that is still running keeps its place when others are started', async () => {
  const start = async (id) => (await (await api('POST', '/api/runs', { command: 'id', ids: [id] })).json()).id;
  const get = (id) => api('GET', `/api/runs/${id}`);
  const settle = async (id) => {
    let run;
    for (let i = 0; i < 100; i++) {
      run = await (await get(id)).json();
      if (!run.vms || !['waiting', 'running'].includes(run.vms[0].state)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return run;
  };
  const long = await start('cccc0007');
  const short = [];
  for (let i = 0; i < 6; i++) { short.push(await start('cccc0002')); await settle(short[i]); }
  assert.equal((await get(long)).status, 200);
  assert.equal((await get(short[0])).status, 404, 'the oldest finished results make room');
  slow = false;
  assert.equal((await settle(long)).vms[0].output, 'from cccc0007');
});

test('refused: isolated VMs, templates, macOS VMs, bad input, API tokens and visitors', async () => {
  const before = started.length;
  const status = async (body, headers) => (await api('POST', '/api/runs', body, headers)).status;
  // one refused VM stops the whole run before anything starts
  for (const id of ['cccc0004', 'cccc0005', 'cccc0006']) assert.equal(await status({ command: 'id', ids: ['cccc0001', id] }), 409, id);
  assert.equal(await status({ command: 'id', ids: ['nope'] }), 404);
  for (const body of [{ command: ' ', ids: ['cccc0001'] }, { command: 'x'.repeat(4001), ids: ['cccc0001'] }, { command: 'a\0', ids: ['cccc0001'] }, { command: 5, ids: ['cccc0001'] }, { command: 'id', ids: [] }, { command: 'id', ids: 'cccc0001' }, { command: 'id', ids: [{}] }]) {
    assert.equal(await status(body), 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(await status({ command: 'id', ids: ['cccc0001'] }, {}), 401);
  assert.equal(await status({ command: 'id', ids: ['cccc0001'] }, { cookie }), 403, 'without the header that stops other sites');
  const { token } = await (await api('POST', '/api/tokens', { name: 't' })).json();
  const bearer = { authorization: `Bearer ${token}` };
  assert.equal(await status({ command: 'id', ids: ['cccc0001'] }, bearer), 403);
  assert.equal((await api('GET', '/api/runs/latest', undefined, bearer)).status, 403);
  assert.equal(started.length, before);
});

test('usage history: only for VMs that exist, in the two ranges', async () => {
  const day = await (await api('GET', '/api/history/host')).json();
  assert.equal(day.step, 300000);
  assert.equal((await (await api('GET', '/api/history/cccc0001?range=week')).json()).step, 1800000);
  assert.equal((await api('GET', '/api/history/cccc0001?range=constructor')).status, 400);
  assert.equal((await api('GET', '/api/history/constructor')).status, 404);
  assert.equal((await api('GET', '/api/history/host', undefined, {})).status, 401);
});

test('a group: each VM as it is now, one after another, and never forced off', async () => {
  const ids = Object.keys(STATUS);
  const group = async (action) => {
    actions.length = 0;
    const r = await api('POST', '/api/groups', { action, ids });
    assert.equal(r.status, 200);
    assert.equal((await api('POST', '/api/groups', { action, ids })).status, 409, 'one group at a time');
    let j = await r.json();
    for (let i = 0; i < 100 && !j.finished; i++) {
      await new Promise((ok) => setTimeout(ok, 50));
      j = await (await api('GET', '/api/groups/latest')).json();
    }
    return j.vms.map((x) => [x.state, x.error || x.note]);
  };
  assert.deepEqual(await group('stop'), [['done', undefined], ['failed', "It's being backed up, so it was left on"], ['failed', "It's paused, so it was left as it is"], ['done', 'It was already off.'], ['done', 'It was already off.']]);
  assert.deepEqual(actions, [['dddd0001', 'stop', false]]);
  assert.equal((await (await api('GET', '/api/vms/dddd0001')).json()).lastAction.action, 'stop', 'so no crash alert is sent for it');
  const start = await group('start');
  assert.deepEqual(start.map((x) => x[0]), ['done', 'done', 'done', 'done', 'failed']);
  assert.deepEqual(start.slice(0, 3).map((x) => x[1]), ['It was already on.', 'It was already on.', 'It was already on, but paused. Resume it by itself.']);
  assert.match(start[4][1], /encrypted and locked/);
  assert.deepEqual(actions.map((a) => a.slice(0, 2)), [['dddd0004', 'start'], ['dddd0005', 'start']]);
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.group);
  assert.deepEqual(log.map((l) => [l.action, l.vmId]), [['stop', 'dddd0001'], ['start', 'dddd0004']], 'only what was done, also with a warning');
  await api('PUT', '/api/settings', { backupDir: '/Volumes/Backup' });
  assert.match((await group('backup'))[4][1] || '', /locked/, 'a locked machine is not called done');
  const mac = await api('POST', '/api/vms/cccc0006/backup', {});
  assert.deepEqual([mac.status, /Shut the VM down before/.test((await mac.json()).error)], [409, true], 'a macOS VM that is on: said at once, not once its turn comes');
  for (const body of [{ action: 'kill', ids }, { action: 'stop', ids: [] }, { action: 'stop', ids: [5] }, {}]) assert.equal((await api('POST', '/api/groups', body)).status, 400);
  assert.equal((await api('POST', '/api/groups', { action: 'stop', ids: ['nope'] })).status, 404);
  assert.equal((await api('POST', '/api/groups', { action: 'stop', ids }, {})).status, 401);
});
