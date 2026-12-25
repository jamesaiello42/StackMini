// The ready copy that file checks wake from: when it may be used, and what happens to its files.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as ready from '../src/readycopy.js';
import * as fc from '../src/filecheck.js';
import * as isolation from '../src/isolation.js';
import { buildArgs, copyHash, paths } from '../src/qemu.js';
import { netdevFor } from '../src/network.js';
import { identity } from '../src/disguise.js';

const LIST = path.join(process.env.VMM_DATA_DIR, 'filecheck', 'ready.json');
const list = () => JSON.parse(fs.readFileSync(LIST, 'utf8'));
const edit = (fn) => fs.writeFileSync(LIST, JSON.stringify(list().map(fn)));
function vmFolder(id, files) {
  fs.mkdirSync(paths(id).dir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(paths(id).dir, f), f);
}
const template = (id, network = 'none') => ({ network, template: { id, name: 'win', spec: { id, name: 'win', os: 'windows', arch: 'aarch64', engine: 'qemu', cpus: 4, memoryMB: 64, tpm: true } } });
/** A finished ready copy, as files only. */
async function made(templateId, network, key) {
  const rec = await ready.begin(templateId, network, key);
  vmFolder(rec.id, ['disk.qcow2', 'suspend-state.bin', 'suspend.json']);
  edit((x) => (x.id === rec.id ? { ...x, state: 'ready' } : x));
  return rec;
}

test('ready copy: a check has the same hardware as the copy it wakes from, and no other', () => {
  const args = (id, looksLike, network = 'fakenet', more = {}) => {
    const spec = isolation.lockDown({ ...fc.checkSpec({ ...template('tplrdy01', network), id }), looksLike, ...more });
    return buildArgs(spec, { p: paths(id), accel: 'hvf', fwCode: '/fw/code.fd', tpm: true, net: netdevFor(spec.network, 'net0', '', id) });
  };
  const saved = args('fcr11111111', null);
  const hash = copyHash(saved, 'fcr11111111');
  assert.equal(copyHash(args('fck22222222', 'fcr11111111'), 'fck22222222'), hash);
  assert.notDeepEqual(args('fck22222222', 'fcr11111111'), saved, 'its files, sockets and network port are its own');
  assert.notEqual(copyHash(args('fck22222222', null), 'fck22222222'), hash, 'other serial numbers: Windows has already read the first ones');
  assert.notEqual(copyHash(args('fck22222222', 'fcr11111111', 'none'), 'fck22222222'), hash, 'no network card');
  assert.notEqual(copyHash(args('fck22222222', 'fcr11111111', 'fakenet', { memoryMB: 8192 }), 'fck22222222'), hash, 'other memory');
  assert.doesNotThrow(() => isolation.checkArgs(args('fck22222222', 'fcr11111111')), 'a woken copy is as isolated as any check');
  assert.deepEqual(identity({ id: 'fck22222222', arch: 'aarch64', looksLike: 'fcr11111111' }), identity({ id: 'fcr11111111', arch: 'aarch64' }));
  assert.equal(fc.checkSpec({ ...template('tplrdy01'), id: 'fck22222222' }).looksLike, null, "a template's settings can't choose it");
});

test("ready copy: used only while the template's files, its settings and the scripts are the same", async () => {
  vmFolder('tplrdy02', ['disk.qcow2']);
  const spec = (id, more) => ({ ...fc.checkSpec({ ...template('tplrdy02'), id }), ...more });
  const key = ready.keyOf(spec('fck00000001'), 'tplrdy02', ['a']);
  assert.equal(ready.keyOf(spec('fck00000002'), 'tplrdy02', ['a']), key, 'the same for every check');
  assert.notEqual(ready.keyOf(spec('fck00000001', { cpus: 2 }), 'tplrdy02', ['a']), key);
  assert.notEqual(ready.keyOf(spec('fck00000001'), 'tplrdy02', ['b']), key);

  const rec = await made('tplrdy02', 'none', key);
  assert.equal(ready.find('tplrdy02', 'none', key)?.id, rec.id);
  assert.equal(ready.find('tplrdy02', 'fakenet', key), null);
  assert.equal(ready.wanted('tplrdy02', 'none', key, { memoryMB: 1 }), false, 'there is one');
  fs.appendFileSync(paths('tplrdy02').disk, 'changed');
  const next = ready.keyOf(spec('fck00000001'), 'tplrdy02', ['a']);
  assert.notEqual(next, key);
  assert.equal(ready.find('tplrdy02', 'none', next), null);

  const newer = await ready.begin('tplrdy02', 'none', next);
  assert.ok(!fs.existsSync(paths(rec.id).dir), 'the old one goes when a new one is made');
  assert.equal(ready.find('tplrdy02', 'none', next), null, 'not before it is finished');
  fs.rmSync(paths('tplrdy02').disk);
  await ready.forget(newer);
});

test("ready copy: one that couldn't be made or didn't wake is tried again a day later", async () => {
  vmFolder('tplrdy03', ['disk.qcow2']);
  const rec = await made('tplrdy03', 'none', 'k');
  await ready.failed(rec, 'no luck');
  assert.ok(!fs.existsSync(paths(rec.id).dir), 'its files are gone');
  assert.equal(ready.find('tplrdy03', 'none', 'k'), null);
  assert.equal(ready.wanted('tplrdy03', 'none', 'k', { memoryMB: 1 }), false);
  assert.equal(ready.wanted('tplrdy03', 'none', 'k', { memoryMB: 1 }, Date.now() + 25 * 3600e3), true);
  assert.equal(ready.wanted('tplrdy03', 'none', 'other', { memoryMB: 1 }), true, 'something changed: worth a try now');
  assert.equal(ready.wanted('tplrdy03', 'none', 'other', { memoryMB: 1e12 }), false, 'no room for its memory');
  await ready.drop('tplrdy03');
});

test('ready copy: it goes with its template, when nobody uses it, and when it was left half made', async () => {
  for (const id of ['tplrdy04', 'tplrdy05', 'tplrdy06']) vmFolder(id, ['disk.qcow2']);
  const a = await made('tplrdy04', 'none', 'k');
  const b = await made('tplrdy04', 'fakenet', 'k');
  const c = await made('tplrdy05', 'none', 'k');
  const half = await ready.begin('tplrdy06', 'none', 'k');
  vmFolder(half.id, ['disk.qcow2']);
  await fc.dropReady('tplrdy04');
  assert.deepEqual([a, b, c].map((x) => fs.existsSync(paths(x.id).dir)), [false, false, true]);
  await ready.tidy();
  assert.ok(!fs.existsSync(paths(half.id).dir), 'the runner stopped while it was being made');
  assert.equal(ready.find('tplrdy05', 'none', 'k')?.id, c.id);
  await ready.tidy(Date.now() + 31 * 24 * 3600e3);
  assert.ok(!fs.existsSync(paths(c.id).dir));
  assert.deepEqual(list(), []);
});

test('ready copy: a template that is changed or deleted loses its ready copies first', () => {
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const next of ['.setTemplate(m[1]', '.remove(m[1])', 'qemu.remove(m[1], { trash:']) {
    const at = src.indexOf(next);
    assert.ok(at > 0, next);
    assert.match(src.slice(at - 200, at), /await filecheck\.dropReady\(m\[1\]\);/, next);
  }
});

test('ready copy: a woken Windows gets a fresh address on the fake internet, and Defender is asked again', () => {
  assert.match(fc.wokenScript('fakenet'), /ipconfig\.exe -ArgumentList '\/renew'/);
  assert.doesNotMatch(fc.wokenScript('none'), /ipconfig/);
  for (const n of ['none', 'fakenet']) assert.ok(fc.wokenScript(n).endsWith(fc.DEFENDER_READY_SCRIPT));
});
