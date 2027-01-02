// Protection, web pages, notes on snapshots, and what the activity list says about settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, cookie, dataDir, calls, running, runner } from './web-app.js';
import { describeChanges } from '../src/changes.js';
import { cleanLinks, parseAddress } from '../src/web-links.js';

const api = (method, p, body) => fetch(BASE + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const make = async (extra = {}) => (await api('POST', '/api/vms', { name: 'everyday', os: 'linux', cpus: 1, memoryMB: 1024, diskGB: 5, ...extra })).json();

test('a protected machine: nothing that could lose its data, until it is unprotected', async () => {
  const vm = await make();
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { protected: 'yes' })).status, 400);
  assert.equal((await (await api('PATCH', `/api/vms/${vm.id}`, { protected: true })).json()).protected, true);
  const from = calls.length;
  for (const [method, p] of [['DELETE', ''], ['DELETE', '?permanent=1'], ['POST', '/kill'], ['POST', '/reset'], ['DELETE', '/suspend'], ['POST', '/snapshots/a/restore']]) {
    const r = await api(method, `/api/vms/${vm.id}${p}`);
    assert.equal(r.status, 409, `${method} ${p}`);
    assert.match((await r.json()).error, /is protected/);
  }
  assert.deepEqual(calls.slice(from).filter((c) => !c.startsWith('GET')), [], 'the runner was asked for nothing');
  running.add(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/stop`)).status, 200, 'shutting down still works');
  assert.equal((await api('POST', `/api/vms/${vm.id}/snapshots`, { name: 'a' })).status, 200);
  running.delete(vm.id);
  await api('PATCH', `/api/vms/${vm.id}`, { protected: false });
  assert.equal((await api('DELETE', `/api/vms/${vm.id}`)).status, 200);
});

test('web pages: a port or an address, and nothing that could run in the page', async () => {
  assert.deepEqual(parseAddress('8080'), { port: 8080, https: false, path: '/' });
  assert.deepEqual(parseAddress(':8123/lovelace?x=1'), { port: 8123, https: false, path: '/lovelace?x=1' });
  assert.deepEqual(parseAddress('https:8443'), { port: 8443, https: true, path: '/' });
  assert.deepEqual(parseAddress('https://nas.example/a'), { url: 'https://nas.example/a' });
  for (const wrong of ['', '0', '70000', 'javascript:alert(1)', 'data:text/html,x', 'ftp://x/', 'http://me:secret@x/', 'some words', null]) assert.throws(() => parseAddress(wrong), undefined, String(wrong));
  assert.deepEqual(cleanLinks([{ name: ' My  app ', address: '80' }, { address: 'https://a.example' }]).map((l) => l.name), ['My app', 'a.example']);
  assert.throws(() => cleanLinks(Array(9).fill({ address: '80' })));
  const vm = await make();
  const save = async (links) => api('PATCH', `/api/vms/${vm.id}`, { links });
  const one = await (await save([{ name: 'App', address: 'https:8443/x' }])).json();
  assert.deepEqual(one.links, [{ name: 'App', port: 8443, https: true, path: '/x' }]);
  assert.deepEqual((await (await save([...one.links, { address: '3000' }])).json()).links.map((l) => l.port), [8443, 3000], 'saved ones can be sent back');
  assert.equal((await save([{ name: 'x', url: 'javascript:alert(1)' }])).status, 400);
});

test('a note on a snapshot is kept with it, and goes when the snapshot does', async () => {
  const vm = await make();
  const handlers = runner.listeners('request');
  runner.removeAllListeners('request');
  let names = [];
  // a runner that remembers its snapshots
  runner.on('request', (req, res) => {
    const m = req.url.match(/\/snapshots(?:\/([\w.-]+))?\?/);
    if (!m) return handlers.forEach((h) => h(req, res));
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      if (req.method === 'POST') names.push(JSON.parse(body).name);
      if (req.method === 'DELETE') names = names.filter((n) => n !== m[1]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'GET' ? names.map((name) => ({ name })) : { ok: true }));
    });
  });
  try {
    const list = async () => (await api('GET', `/api/vms/${vm.id}/snapshots`)).json();
    const note = (name, text) => api('PUT', `/api/vms/${vm.id}/snapshots/${name}/note`, { note: text });
    await api('POST', `/api/vms/${vm.id}/snapshots`, { name: 'one', note: ' before the update ' });
    await api('POST', `/api/vms/${vm.id}/snapshots`, { name: 'constructor' });
    assert.deepEqual(await list(), [{ name: 'one', note: 'before the update' }, { name: 'constructor' }]);
    assert.equal((await note('constructor', 'x'.repeat(400))).status, 200);
    assert.equal((await list())[1].note.length, 300);
    assert.equal((await note('nope', 'x')).status, 404);
    await note('constructor', '');
    await api('DELETE', `/api/vms/${vm.id}/snapshots/one`);
    await api('POST', `/api/vms/${vm.id}/snapshots`, { name: 'one' });
    assert.deepEqual(await list(), [{ name: 'constructor' }, { name: 'one' }], 'a new one with the same name has no old note');
  } finally {
    runner.removeAllListeners('request');
    handlers.forEach((h) => runner.on('request', h));
  }
});

test('the activity list says what changed in the settings, and quotes no notes or secrets', async () => {
  const vm = await make();
  await api('PATCH', `/api/vms/${vm.id}`, { memoryMB: 2048, notes: 'the password is hunter2', tags: ['lab'], autostart: false });
  const [e] = await (await api('GET', `/api/activity?vm=${vm.id}`)).json();
  assert.equal(e.action, 'settings');
  assert.deepEqual(e.changes, ['Memory from 1 GB to 2 GB', 'Tags from none to lab', 'Notes changed']);
  await api('PATCH', `/api/vms/${vm.id}`, { favorite: true, memoryMB: 2048 });
  assert.equal((await (await api('GET', `/api/activity?vm=${vm.id}`)).json()).length, 1, 'a star is not worth a line');
  assert.deepEqual(describeChanges({}, { audio: 'off', clipboard: true, monitors: 1, cpuCap: 100, network: { mode: 'nat' }, autostart: false }), [], 'a default that is now written down');
  const power = (start, days, savedAt) => ({ power: { start, stop: null, how: 'suspend', days, savedAt } });
  assert.deepEqual(describeChanges(power('08:00', [1], 'a'), power('08:00', [1], 'b')), [], 'saved again');
  assert.deepEqual(describeChanges(power('08:00', [1], 'a'), power('08:00', [2], 'b')), ['Schedule changed']);
  assert.deepEqual(describeChanges({ cloudInit: { username: 'a' } }, { cloudInit: { username: 'b' } }), []);
});

test('a running VM saved by an older version: its notes can change, its hardware still needs it off', async () => {
  const vm = await make();
  running.add(vm.id);
  try {
    // what the page sends along with the notes, written out
    const form = { tpm: false, secureBoot: false, clipboard: true, bootMenu: false, audio: 'off', monitors: 1, nics: [], network: { mode: 'nat', iface: null }, portForwards: [] };
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { ...form, notes: 'new' })).status, 200);
    for (const x of [{ audio: 'hda' }, { monitors: 2 }, { network: { mode: 'none' } }, { clipboard: false }, { cpus: 2 }]) assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { ...form, ...x })).status, 409, JSON.stringify(x));
  } finally { running.delete(vm.id); }
});

test('a disc whose drive is away: other settings can be saved and it stays chosen; a new one must exist', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'disc-away', os: 'linux', diskGB: 4, iso: 'test.iso' })).json();
  const file = path.join(dataDir, 'isos', 'test.iso');
  fs.renameSync(file, `${file}.away`);
  try {
    const r = await api('PATCH', `/api/vms/${vm.id}`, { notes: 'hello', iso: 'test.iso' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).iso, 'test.iso');
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { iso: 'other.iso' })).status, 400);
  } finally { fs.renameSync(`${file}.away`, file); }
});

test('a suspended VM whose ISO was deleted, or whose port was taken: change that, and the VM goes on', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'disc-gone', os: 'linux', diskGB: 4, iso: 'test.iso', extraIso: 'test.iso' })).json();
  const file = path.join(dataDir, 'isos', 'test.iso');
  assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/suspend`)).status, 200);
  fs.renameSync(file, `${file}.away`);
  try {
    for (const drive of ['iso', 'extraIso']) {
      const r = await api('POST', `/api/vms/${vm.id}/start`);
      assert.equal(r.status, 400);
      assert.match((await r.json()).error, /test\.iso no longer exists/);
      const ejected = await api('PATCH', `/api/vms/${vm.id}`, { [drive]: null });
      assert.equal(ejected.status, 200);
      assert.equal((await ejected.json()).status.suspended, true, 'its memory is still there');
    }
    const portForwards = [{ proto: 'tcp', host: 24681, guest: 80 }];
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { portForwards })).status, 200);
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { portForwards, memoryMB: 3000 })).status, 409, 'real hardware still waits');
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'bridged', iface: 'en1' } })).status, 409, 'another kind of network too');
    assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
  } finally {
    fs.renameSync(`${file}.away`, file);
    await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
  }
});

test('settings saved while a machine is being started: not its hardware, or it could not go on after a suspend', async () => {
  const vm = await make();
  const handlers = runner.listeners('request');
  runner.removeAllListeners('request');
  let go;
  const held = new Promise((asked) => {
    runner.on('request', (req, res) => {
      const pass = () => handlers.forEach((h) => h(req, res));
      if (!req.url.startsWith(`/api/vms/${vm.id}/start`)) return pass();
      go = pass;
      return asked();
    });
  });
  const save = (changes) => api('PATCH', `/api/vms/${vm.id}`, changes);
  try {
    const start = api('POST', `/api/vms/${vm.id}/start`);
    await held;
    for (const changes of [{ memoryMB: 2048 }, { iso: 'test.iso' }, { diskGB: 6 }]) {
      const r = await save(changes);
      assert.equal(r.status, 409, JSON.stringify(changes));
      assert.match((await r.json()).error, /^This VM is busy: it's being started/);
    }
    assert.equal((await save({ notes: 'on its way' })).status, 200);
    go();
    assert.equal((await start).status, 200);
    const now = await (await api('GET', `/api/vms/${vm.id}`)).json();
    assert.deepEqual([now.memoryMB, now.iso ?? null, now.diskGB, now.notes], [1024, null, 5, 'on its way']);
  } finally {
    runner.removeAllListeners('request');
    for (const h of handlers) runner.on('request', h);
    await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
  }
  assert.equal((await save({ memoryMB: 2048 })).status, 200);
});

test('a machine is not started while it gets or loses a disk: it would not have it, and could not go on after a suspend', async () => {
  const vm = await make();
  const handlers = runner.listeners('request');
  const holding = async (what, ask) => {
    runner.removeAllListeners('request');
    let go;
    const held = new Promise((asked) => {
      runner.on('request', (req, res) => {
        const pass = () => handlers.forEach((h) => h(req, res));
        if (!req.url.startsWith(`/api/vms/${vm.id}/disks`)) return pass();
        go = pass;
        return asked();
      });
    });
    try {
      const change = ask();
      await held;
      const r = await api('POST', `/api/vms/${vm.id}/start`);
      assert.deepEqual([r.status, (await r.json()).error], [409, `This VM is busy: it's ${what}. Try again when that has finished.`]);
      go();
      assert.equal((await change).status, 200);
    } finally {
      runner.removeAllListeners('request');
      for (const h of handlers) runner.on('request', h);
    }
  };
  await holding('getting another disk', () => api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 1 }));
  await holding('losing a disk', () => api('DELETE', `/api/vms/${vm.id}/disks/d1`));
  assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
  await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
});

test("a suspended bridged VM can move to the Mac's other network connection", async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'other-net', os: 'linux', diskGB: 4, network: { mode: 'bridged', iface: 'en0' } })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  await api('POST', `/api/vms/${vm.id}/suspend`);
  const r = await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'bridged', iface: 'en1' } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).network.iface, 'en1');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'nat' } })).status, 409);
});

test('a copied port never goes past 65535', async () => {
  // the web app's files make their data folder when they are loaded: a scratch one, never the real one
  process.env.DATA_DIR = path.join(dataDir, 'ports-test');
  const { freePort } = await import('../src/vm-fields.js');
  assert.equal(freePort(65536, new Set(['tcp:1024'])), 1025);
  assert.equal(freePort(65535, new Set()), 65535);
});
