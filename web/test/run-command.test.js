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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'hunter2-in-a-command';
const VMS = { cccc0001: {}, cccc0002: {}, cccc0003: {}, cccc0004: { isolated: true, network: { mode: 'none' } }, cccc0005: { template: true }, cccc0006: { engine: 'tart', os: 'macos' } };
const started = [];
let runner, web, dataDir, cookie, polls = 0;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-run-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: Object.entries(VMS).map(([id, vm]) => ({
    id, name: `vm ${id}`, os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, portForwards: [], createdAt: '2026-01-01T00:00:00.000Z', ...vm })) }));
  runner = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [, id, pid] = req.url.match(/^\/api\/vms\/(\w+)\/exec(?:\/(\d+))?$/) || [];
      let status = 200, out = { running: true };
      if (id && !pid) { started.push([id, JSON.parse(body).command]); out = { pid: 5 }; }
      if (id === 'cccc0003') { status = 503; out = { error: 'The guest agent is not answering' }; }
      if (id && pid) out = id === 'cccc0001' && ++polls < 3 ? { done: false } : { done: true, code: id === 'cccc0002' ? 100 : 0, output: `from ${id}`, truncated: false };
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
