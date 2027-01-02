// Downloads that pass through the web app from the runner: what happens when one side goes away.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const listen = (handler) => new Promise((done) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => done(server));
  after(() => { server.close(); server.closeAllConnections(); });
});
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

const asked = [];
const runner = await listen((req, res) => {
  asked.push(req.url);
  if (req.url === '/whole') return res.writeHead(200, { 'content-length': 8 }).end('an image');
  res.writeHead(200, { 'content-type': 'application/octet-stream' }); // no length: only the end tells that it's all there
  res.write('the first half');
  setTimeout(() => res.destroy(), 50);
});
// the web app's files make their data folder when they are loaded: a scratch one, never the real one
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-cut-off-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, { DATA_DIR: dir, RUNNER_URL: urlOf(runner), RUNNER_TOKEN: crypto.randomUUID(), ADMIN_PASSWORD: 'secret' });
const { runnerStream } = await import('../src/core.js');

const patched = (handler) => listen((req, res) => {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => res.end(JSON.stringify(body));
  handler(req, res);
});

test('a download that is cut off halfway fails in the browser, instead of waiting forever', { timeout: 10_000 }, async () => {
  const web = await patched((req, res) => runnerStream('GET', '/file', null, res));
  const r = await fetch(`${urlOf(web)}/`);
  assert.equal(r.status, 200);
  await assert.rejects(r.text());
});

test('a browser that left before the transfer began ends it', { timeout: 10_000 }, async () => {
  let ended;
  const over = new Promise((done) => { ended = done; });
  const web = await patched((req, res) => {
    res.once('close', () => ended(runnerStream('PUT', '/left', req, res)));
    res.destroy();
  });
  await assert.rejects(fetch(`${urlOf(web)}/`, { method: 'PUT', body: 'x' }));
  await over;
  assert.ok(!asked.includes('/left'));
});

test('the browser hears how long a download is, so it can show how far it is', { timeout: 10_000 }, async () => {
  const web = await patched((req, res) => runnerStream('GET', '/whole', null, res));
  const r = await fetch(`${urlOf(web)}/`);
  assert.equal(r.headers.get('content-length'), '8');
  assert.equal(await r.text(), 'an image');
});
