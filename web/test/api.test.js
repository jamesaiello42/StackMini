// The web app's API: signing in, and VMs from creating to deleting them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WEB_SOURCE, BASE, calls, cloneBusy, uploads, bodies, startFails, noFiles, trashed, locked, api, waitFor, dataDir, cookie, busyPorts } from './web-app.js';

test('rejects anonymous requests and bad passwords', async () => {
  assert.equal((await fetch(`${BASE}/api/vms`)).status, 401);
  assert.equal((await api('POST', '/api/login', { username: 'admin', password: 'nope' })).status, 401);
});

test('login sets an httpOnly session cookie', async () => {
  const r = await api('POST', '/api/login', { username: 'admin', password: 'secret' });
  assert.equal(r.status, 200);
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/i);
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { cookie: set.split(';')[0] } })).status, 200);
});

test('state-changing requests need the CSRF header', async () => {
  const r = await fetch(`${BASE}/api/vms`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

let vmId;

test('create, update, start and stop a VM', async () => {
  let r = await api('POST', '/api/vms', { name: 'ci-vm', os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 1024, diskGB: 8, iso: 'test.iso' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  vmId = vm.id;
  assert.ok(calls.includes(`POST /api/vms/${vmId}/prepare`));
  r = await api('PATCH', `/api/vms/${vmId}`, { cpus: 4, autostart: true });
  assert.equal((await r.json()).cpus, 4);
  r = await api('POST', `/api/vms/${vmId}/start`);
  assert.equal((await r.json()).status.running, true);
  r = await api('PATCH', `/api/vms/${vmId}`, { cpus: 1 });
  assert.equal(r.status, 409, 'hardware changes are refused while running');
  await api('POST', `/api/vms/${vmId}/stop`);
  assert.ok(calls.includes(`POST /api/vms/${vmId}/stop`));
  for (const bad of ['explode', 'start;rm', 'START']) {
    assert.equal((await api('POST', `/api/vms/${vmId}/${bad}`)).status, 404, `unknown action ${bad}`);
    assert.ok(!calls.includes(`POST /api/vms/${vmId}/${bad}`), `${bad} never reaches the runner`);
  }
  assert.equal((await api('POST', `/api/vms/${vmId}/usb/explode`, {})).status, 404, 'unknown USB action');
});

test('input validation', async () => {
  for (const body of [
    { name: '../evil', os: 'linux' },
    { name: 'x', os: 'linux', cpus: 999 },
    { name: 'x', os: 'linux', iso: '../../etc/passwd' },
    { name: 'x', os: 'linux', iso: 'missing.iso' },
  ]) {
    assert.equal((await api('POST', '/api/vms', body)).status, 400, JSON.stringify(body));
  }
});

test('API tokens: create, use, revoke', async () => {
  const t = await (await api('POST', '/api/tokens', { name: 'ci' })).json();
  assert.match(t.token, /^vmm_/);
  const asToken = (url, opts = {}) => fetch(BASE + url, { ...opts, headers: { authorization: `Bearer ${t.token}`, ...(opts.headers || {}) } });
  assert.equal((await asToken('/api/vms')).status, 200);
  assert.equal((await asToken(`/api/vms/${vmId}/start`, { method: 'POST' })).status, 200, 'no CSRF header needed with a token');
  const list = await (await api('GET', '/api/tokens')).json();
  assert.ok(list.every((x) => !('hash' in x) && !('token' in x)), 'secrets are never listed');
  await api('DELETE', `/api/tokens/${t.id}`);
  assert.equal((await asToken('/api/vms')).status, 401);
  // creating and revoking a token are in the audit log, never the token itself
  const raw = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(!raw.includes(t.token), 'the token is never logged');
  const log = raw.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.tokenId === t.id);
  assert.deepEqual(log.map((e) => e.action), ['token-create', 'token-revoke']);
  assert.equal(log[0].prefix, t.token.slice(0, 10));
});

test('clone assigns fresh forwarded ports', async () => {
  await api('POST', `/api/vms/${vmId}/stop`);
  await api('PATCH', `/api/vms/${vmId}`, { portForwards: [{ proto: 'tcp', host: 2222, guest: 22 }] });
  const r = await api('POST', `/api/vms/${vmId}/clone`, { name: 'ci-vm copy' });
  const c = await r.json();
  assert.equal(r.status, 200, JSON.stringify(c));
  assert.equal(c.portForwards[0].host, 2223);
  // a VM can't start with a port that another program on the Mac has
  busyPorts.push(2224, 2225);
  try {
    const next = await (await api('POST', `/api/vms/${vmId}/clone`, { name: 'ci-vm copy 2' })).json();
    assert.equal(next.portForwards[0].host, 2226);
  } finally { busyPorts.length = 0; }
});

test('a port forward that is half filled in is refused, not dropped', async () => {
  const save = (portForwards) => api('PATCH', `/api/vms/${vmId}`, { portForwards });
  const good = { proto: 'tcp', host: 2222, guest: 22 };
  for (const wrong of [{ host: '8080', guest: '' }, { host: '', guest: '80' }, { host: 70000, guest: 80 }, { host: 'x', guest: 80 }]) {
    const r = await save([good, wrong]);
    assert.equal(r.status, 400, JSON.stringify(wrong));
    assert.match((await r.json()).error, /host port and a guest port/);
  }
  const twice = await save([good, { proto: 'tcp', host: 2222, guest: 80 }]);
  assert.equal(twice.status, 400, "QEMU can't listen on one port twice, so the VM wouldn't start");
  assert.match((await twice.json()).error, /2222 \(tcp\) is in the list twice/);
  assert.equal((await save([good, { proto: 'udp', host: 2222, guest: 22 }])).status, 200, 'TCP and UDP are apart');
  const r = await save([good, { proto: 'tcp', host: '', guest: '' }]);
  assert.deepEqual((await r.json()).portForwards, [good], 'an empty row is nothing');
});

test('Quick create: two at the same moment get different SSH ports', async () => {
  const make = async (name) => (await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', name, cloudInit: { username: 'dev', password: 'x' } })).json();
  const both = await Promise.all([make('one of two'), make('two of two')]);
  const ports = both.map((vm) => vm.portForwards?.find((f) => f.guest === 22)?.host);
  assert.ok(ports.every((p) => p >= 2222), JSON.stringify(both));
  assert.notEqual(ports[0], ports[1]);
  for (const vm of both) await api('DELETE', `/api/vms/${vm.id}`);
});

test('uploads: a .json file that is sent as application/json arrives whole', async () => {
  const text = '{"a": 1}\n';
  const put = (p) => fetch(BASE + p, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(5000) });
  assert.equal((await put('/api/isos/upload?name=from-a-script.img')).status, 200);
  assert.equal(bodies['PUT /api/isos/upload'], text);
  assert.equal((await api('DELETE', '/api/isos/from-a-script.img')).status, 200);
  const vm = await (await api('POST', '/api/vms', { name: 'takes-files', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await put(`/api/vms/${vm.id}/files?dir=/tmp&name=a.json`)).status, 200);
  assert.equal(bodies[`PUT /api/vms/${vm.id}/files`], text);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('Quick create validates cloud-init input', async () => {
  let r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev' } });
  assert.equal(r.status, 400, 'needs a key or a password');
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'Root!', password: 'x' } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev', sshKeys: ['not a key'] } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev', password: 'x' }, portForwards: 1 });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /portForwards/);
});

test('importing a disk image provisions in the background', async () => {
  const r = await api('POST', '/api/vms', { name: 'imported', os: 'linux', arch: 'aarch64', sourceImage: 'disk.qcow2' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.ok(vm.status.pending);
});

test('ISO names cannot escape the library', async () => {
  const r = await fetch(`${BASE}/api/isos/upload?name=..%2F..%2Fevil.iso`, { method: 'PUT', headers: { cookie, 'x-vmm': '1' }, body: 'x' });
  const j = await r.json();
  assert.ok(!fs.existsSync(path.join(dataDir, '..', 'evil.iso')));
  assert.ok(!j.name || !j.name.includes('/'));
});

test('cloning a VM that is busy for a moment waits for it', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'busy-src', os: 'linux' })).json();
  cloneBusy.set(vm.id, 1);
  const copy = await (await api('POST', `/api/vms/${vm.id}/clone`, { name: 'busy-copy' })).json();
  let now;
  assert.ok(await waitFor(async () => { now = await (await api('GET', `/api/vms/${copy.id}`)).json(); return !now.pending || now.pending.stage === 'error'; }), 'it ends');
  assert.equal(now.pending, undefined, JSON.stringify(now.pending));
  assert.equal(calls.filter((c) => c === `POST /api/vms/${vm.id}/clone`).length, 2);
  for (const { id } of [vm, copy]) await api('DELETE', `/api/vms/${id}`);
});

test('templates: lock, deploy linked clones, protect the base', async () => {
  let r = await api('POST', '/api/vms', { name: 'tpl-base', os: 'linux', arch: 'aarch64', diskGB: 8 });
  const base = await r.json();
  r = await api('POST', `/api/vms/${base.id}/template`, { on: true });
  assert.equal(r.status, 200);
  assert.ok(calls.includes(`POST /api/vms/${base.id}/template`));
  assert.equal((await api('POST', `/api/vms/${base.id}/start`)).status, 409, 'templates cannot start');
  r = await api('POST', `/api/vms/${base.id}/deploy`, { name: 'tpl-child', linked: true, start: false });
  const child = await r.json();
  assert.equal(r.status, 200, JSON.stringify(child));
  assert.equal(child.baseTemplate, base.id);
  assert.ok(!child.template);
  assert.equal((await api('DELETE', `/api/vms/${base.id}`)).status, 409, 'cannot delete a template with linked VMs');
  assert.equal((await api('POST', `/api/vms/${base.id}/template`, { on: false })).status, 409, 'cannot un-template with linked VMs');
  assert.equal((await api('POST', `/api/vms/${base.id}/deploy`, { name: '../x' })).status, 400);
  // without a name it gets the template's and four characters, also when that name is as long as names can be
  assert.equal((await api('PATCH', `/api/vms/${base.id}`, { name: 'n'.repeat(64) })).status, 200);
  const unnamed = await (await api('POST', `/api/vms/${base.id}/deploy`, { linked: false, start: false })).json();
  assert.match(unnamed.name || unnamed.error, /^n{59}-\w{1,4}$/);
  await api('PATCH', `/api/vms/${base.id}`, { name: base.name });
  await api('DELETE', `/api/vms/${child.id}`);
  assert.equal((await api('DELETE', `/api/vms/${base.id}`)).status, 200);
});

test('backups: settings, back up now, list, restore as new VM', async () => {
  let r = await api('PUT', '/api/settings', { backupDir: '/Volumes/Backup/VMs', compress: true });
  assert.equal(r.status, 200);
  assert.equal((await api('PUT', '/api/settings', { backupDir: 'relative/path' })).status, 400);
  r = await api('PATCH', `/api/vms/${vmId}`, { backup: { schedule: 'weekly', time: '03:30', weekday: 0, keep: 4 } });
  assert.deepEqual((await r.json()).backup, { schedule: 'weekly', time: '03:30', weekday: 0, keep: 4 });
  assert.equal((await api('PATCH', `/api/vms/${vmId}`, { backup: { schedule: 'hourly' } })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vmId}/backup`)).status, 200);
  let vm;
  for (let i = 0; i < 40 && !vm?.lastBackup; i++) {
    await new Promise((res) => setTimeout(res, 250));
    vm = await (await api('GET', `/api/vms/${vmId}`)).json();
  }
  assert.equal(vm.lastBackup?.ok, true, JSON.stringify(vm.lastBackup));
  const list = await (await api('GET', '/api/backups')).json();
  assert.equal(list.backups[0].vmExists, false);
  r = await api('POST', '/api/backups/restore', { path: list.backups[0].path, name: 'restored' });
  const restored = await r.json();
  assert.equal(r.status, 200, JSON.stringify(restored));
  assert.notEqual(restored.id, vmId);
  for (const bad of ['../../etc', '../vms', './x', 'a/..', 'a/b/c', '']) {
    assert.equal((await api('POST', '/api/backups/restore', { path: bad, name: 'x' })).status, 400, bad);
    assert.equal((await api('DELETE', `/api/backups?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
  // a folder that can't be one is said before anything is made: the VM would stay "Restoring" or "Cloning" for good
  const before = (await (await api('GET', '/api/vms')).json()).map((v) => v.id);
  assert.equal((await api('POST', '/api/backups/restore', { path: list.backups[0].path, location: 'VMs' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${before[0]}/clone`, { location: '~/VMs' })).status, 400);
  assert.deepEqual((await (await api('GET', '/api/vms')).json()).map((v) => v.id), before);
});

test('file transfer: proxied to the runner, QEMU VMs only, CSRF protected', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'ft1', os: 'linux' })).json();
  let r = await api('GET', `/api/vms/${vm.id}/files?path=/home`);
  assert.equal(r.status, 200);
  r = await fetch(`${BASE}/api/vms/${vm.id}/files?dir=/tmp&name=a.txt`, { method: 'PUT', headers: { cookie, 'content-type': 'application/octet-stream' }, body: 'hello' });
  assert.equal(r.status, 403, 'uploads need the CSRF header');
  r = await fetch(`${BASE}/api/vms/${vm.id}/files?dir=/tmp&name=a.txt`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'hello' });
  assert.equal(r.status, 200);
  assert.equal(uploads.at(-1), 'hello', 'the body reaches the runner unchanged');
  r = await fetch(`${BASE}/api/vms/${vm.id}/files/download?path=/tmp/a.txt`, { headers: { cookie } });
  assert.equal(await r.text(), 'file-bytes');
  assert.match(r.headers.get('content-disposition'), /attachment/);
});

test('backup schedule: daily, weekly, missed runs', async () => {
  const { backupDue } = await import('../src/schedule.js');
  const at = (s) => new Date(s);
  const daily = { backup: { schedule: 'daily', time: '03:00' } };
  assert.equal(backupDue(daily, at('2026-03-10T02:59:00')), false, 'not before the time');
  assert.equal(backupDue(daily, at('2026-03-10T03:00:00')), true);
  assert.equal(backupDue(daily, at('2026-03-10T15:00:00')), true, 'missed run catches up later that day');
  assert.equal(backupDue({ ...daily, lastBackup: { at: '2026-03-10T03:01:00' } }, at('2026-03-10T15:00:00')), false, 'once per day');
  assert.equal(backupDue({ ...daily, lastBackup: { at: '2026-03-09T03:01:00' } }, at('2026-03-10T03:05:00')), true);
  const weekly = { backup: { schedule: 'weekly', time: '01:30', weekday: 0 } }; // Sunday
  assert.equal(backupDue(weekly, at('2026-03-08T02:00:00')), true, 'Sunday');
  assert.equal(backupDue(weekly, at('2026-03-09T02:00:00')), false, 'Monday');
  assert.equal(backupDue({ ...daily, template: true }, at('2026-03-10T04:00:00')), false, 'templates are skipped');
  assert.equal(backupDue({ backup: { schedule: 'off' } }, at('2026-03-10T04:00:00')), false);
});

test('a backup missed by a Mac that was asleep is made the next day', async () => {
  const { backupDue } = await import('../src/schedule.js');
  process.env.DATA_DIR = path.join(dataDir, 'backup-test');
  const { validateVm } = await import('../src/vm-fields.js');
  assert.ok(fs.existsSync(path.join(dataDir, 'backup-test', 'vms')), 'not in the real data folder');
  const at = (s) => new Date(s);
  const night = { backup: { schedule: 'daily', time: '23:00' }, backupSetAt: '2026-03-01T12:00:00', lastBackup: { at: '2026-03-08T23:00:05' } };
  assert.equal(backupDue(night, at('2026-03-09T22:00:00')), false, 'the last one was made');
  assert.equal(backupDue(night, at('2026-03-10T08:00:00')), true, 'asleep at 23:00');
  assert.equal(backupDue({ ...night, lastBackup: { at: '2026-03-10T08:00:05' } }, at('2026-03-10T08:01:00')), false, 'once');
  assert.equal(backupDue({ ...night, backupSetAt: '2026-03-10T07:00:00' }, at('2026-03-10T08:00:00')), false, 'set after 23:00: starts tonight');
  const old = { ...night, backupSetAt: undefined };
  assert.equal(backupDue(old, at('2026-03-10T08:00:00')), false, 'an older record that never ran on schedule waits');
  assert.equal(backupDue({ ...old, lastBackup: { ...night.lastBackup, reason: 'scheduled' } }, at('2026-03-10T08:00:00')), true);
  const weekly = { ...night, backup: { schedule: 'weekly', time: '23:00', weekday: 0 }, lastBackup: { at: '2026-03-01T23:00:05' } }; // Sunday
  assert.equal(backupDue(weekly, at('2026-03-08T22:00:00')), false);
  assert.equal(backupDue(weekly, at('2026-03-11T08:00:00')), true, 'missed on Sunday, made on Wednesday');
  assert.equal(backupDue({ ...weekly, lastBackup: undefined }, at('2026-03-15T22:00:00')), true, 'missed a whole week');
  // changing only how many to keep doesn't start the schedule anew
  const set = validateVm({ backup: { schedule: 'daily', time: '22:00', keep: 3 } }, { ...night, id: 'aaaa0001', name: 'night', engine: 'qemu' });
  assert.ok(Date.parse(set.backupSetAt) > Date.parse(night.backupSetAt));
  assert.equal(validateVm({ backup: { ...set.backup, keep: 5 } }, { ...set, backupSetAt: 'before' }).backupSetAt, 'before');
});

test('tags and notes: cleaned, validated, searchable data on the VM', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-tags', os: 'linux', tags: [' Dev ', 'games', 'dev', '', 'C++ #1'], notes: 'x'.repeat(12000) })).json();
  assert.deepEqual(vm.tags, ['Dev', 'games', 'C++ #1'], 'trimmed, duplicates (any case) dropped');
  assert.equal(vm.notes.length, 10000);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: ['<script>'] })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: 'dev' })).status, 400, 'must be a list');
  const r = await (await api('PATCH', `/api/vms/${vm.id}`, { tags: null })).json();
  assert.deepEqual(r.tags, []);
  // tags and notes can change while the VM runs
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { tags: ['live'], notes: 'hi' })).status, 200);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('pause, resume, suspend, discard; a suspended VM keeps its hardware', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-susp', os: 'linux' })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  let r = await (await api('POST', `/api/vms/${vm.id}/pause`)).json();
  assert.equal(r.status.paused, true);
  r = await (await api('POST', `/api/vms/${vm.id}/resume`)).json();
  assert.equal(r.status.paused, false);
  r = await (await api('POST', `/api/vms/${vm.id}/suspend`)).json();
  assert.equal(r.status.suspended, true);
  assert.equal(r.savedBytes, 1234);
  assert.equal(r.lastAction.action, 'suspend');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 409);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { iso: 'test.iso' })).status, 409);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { notes: 'still fine' })).status, 200, 'notes and tags are not hardware');
  r = await (await api('DELETE', `/api/vms/${vm.id}/suspend`)).json();
  assert.equal(r.status.suspended, false);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 200);
});

test('guest passwords: only a SHA-512 crypt hash is kept and sent to the runner; the API never shows it', async () => {
  const r = await api('POST', '/api/vms', { name: 'pw-vm', os: 'linux', cloudInit: { username: 'dev', password: 'hunter2 secret' } });
  assert.equal(r.status, 200);
  const vm = await r.json();
  assert.equal(vm.cloudInit.hasPassword, true);
  assert.equal(vm.cloudInit.password, undefined);
  assert.equal(vm.cloudInit.passwordHash, undefined);
  const listed = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(listed.cloudInit.passwordHash, undefined);
  assert.doesNotMatch(JSON.stringify(listed), /hunter2/);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === vm.id);
  assert.match(stored.cloudInit.passwordHash, /^\$6\$[^$]+\$[./0-9A-Za-z]{86}$/);
  assert.equal(stored.cloudInit.password, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8'), /hunter2/);
  assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.cloudInit.passwordHash, stored.cloudInit.passwordHash);
  assert.equal(spec.cloudInit.password, undefined);
  await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
});

test('import an appliance (.ova) from the library', async () => {
  fs.writeFileSync(path.join(dataDir, 'isos', 'vbox.ova'), 'x');
  const lib = await (await api('GET', '/api/isos')).json();
  assert.equal(lib.isos.find((i) => i.name === 'vbox.ova').kind, 'appliance');
  assert.equal((await api('POST', '/api/appliances/import', { name: 'test.iso' })).status, 400);
  const r = await api('POST', '/api/appliances/import', { name: 'vbox.ova', location: '/Volumes/X' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.name, 'From VirtualBox');
  assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
  const done = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual([done.os, done.arch, done.firmware, done.cpus, done.memoryMB, done.diskGB, done.diskBus, done.nic], ['windows', 'x86_64', 'uefi', 2, 4096, 40, 'nvme', 'e1000e']);
  assert.deepEqual(done.disks.map((d) => [d.id, d.sizeGB]), [['d1', 10]]);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/import-appliance`]), { name: 'vbox.ova', location: '/Volumes/X', vmName: 'From VirtualBox' });
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('import an appliance with an old Windows: the hardware it knows, and enough memory to start', async () => {
  const r = await api('POST', '/api/appliances/import', { name: 'old.ova' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.deepEqual([vm.winVersion, vm.firmware, vm.memoryMB, vm.diskBus, vm.nic], ['xp', 'bios', 256, undefined, undefined]);
  assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('export, move and compact a VM', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'Exp Me', os: 'linux', arch: 'aarch64' })).json();
  let r = await api('POST', `/api/vms/${vm.id}/export`, {});
  assert.equal(r.status, 200);
  assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${vm.id}`)).json()).exportJob?.state === 'done'));
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/export`]).fileName, 'Exp-Me.ova');
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/export`]).spec.id, vm.id);
  r = await api('POST', `/api/vms/${vm.id}/move`, { location: '/Volumes/Big/VMs' });
  assert.equal((await r.json()).status.pending.stage, 'moving');
  assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${vm.id}`)).json()).lastMove?.ok));
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/move`]), { location: '/Volumes/Big/VMs', name: 'Exp Me' });
  r = await api('POST', `/api/vms/${vm.id}/compact`);
  assert.equal((await r.json()).compact.savedBytes, 5);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('POST', `/api/vms/${vm.id}/move`, { location: '/x' })).status, 409, 'running VMs are not moved');
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('a live snapshot restore sends the spec, so a stopped VM can start from it', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'snappy', os: 'linux', arch: 'aarch64' })).json();
  const r = await api('POST', `/api/vms/${vm.id}/snapshots/s1/restore`);
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/snapshots/s1/restore`]).spec.id, vm.id);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test("a template's snapshots are left alone: its linked VMs stand on that disk", async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'tpl-snaps', os: 'linux', arch: 'aarch64' })).json();
  await api('POST', `/api/vms/${vm.id}/template`, { on: true });
  for (const [method, p] of [['POST', ''], ['POST', '/s1/restore'], ['DELETE', '/s1']]) {
    const r = await api(method, `/api/vms/${vm.id}/snapshots${p}`, method === 'POST' ? { name: 's2' } : undefined);
    assert.equal(r.status, 409, `${method} ${p}`);
    assert.match((await r.json()).error, /Convert the template back/);
    assert.ok(!calls.includes(`${method} /api/vms/${vm.id}/snapshots${p}`), 'the runner is not asked');
  }
  await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  assert.equal((await api('POST', `/api/vms/${vm.id}/snapshots`, { name: 's2' })).status, 200);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('a snapshot from before a disk was made bigger brings its old size back, and it can grow again', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'shrunk', os: 'linux', arch: 'aarch64', diskGB: 8 })).json();
  await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 2 });
  await api('PATCH', `/api/vms/${vm.id}`, { diskGB: 20 });
  await api('PATCH', `/api/vms/${vm.id}/disks/d1`, { sizeGB: 5 });
  assert.equal((await api('POST', `/api/vms/${vm.id}/snapshots/older/restore`)).status, 200);
  const now = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual([now.diskGB, now.disks[0].sizeGB], [8, 2]);
  await api('PATCH', `/api/vms/${vm.id}`, { diskGB: 20 });
  assert.equal(calls.filter((c) => c === `POST /api/vms/${vm.id}/resize`).length, 3, 'the same size as before is a change again');
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('a disk image that is bigger than the size asked for: the VM shows its real size', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'big image', os: 'linux', arch: 'aarch64', diskGB: 5, sourceImage: 'disk.qcow2' })).json();
  const now = async () => (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.ok(await waitFor(async () => !(await now()).pending));
  assert.equal((await now()).diskGB, 12);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('a locked VM: copying, backing up and exporting ask for its password at once, and leave nothing behind', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'locked', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'long enough', confirm: 'long enough' })).status, 200);
  locked.add(vm.id);
  const count = async () => (await (await api('GET', '/api/vms')).json()).length;
  const before = await count();
  for (const what of ['clone', 'backup', 'export']) assert.equal((await api('POST', `/api/vms/${vm.id}/${what}`, {})).status, 423, what);
  assert.equal(await count(), before);
  // StackMini restarted while this one was being encrypted, so only the runner knows
  const other = await (await api('POST', '/api/vms', { name: 'locked meanwhile', os: 'linux', arch: 'aarch64' })).json();
  locked.add(other.id);
  assert.equal((await api('POST', `/api/vms/${other.id}/clone`, {})).status, 423);
  await api('DELETE', `/api/vms/${other.id}`);
  locked.delete(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/backup`, {})).status, 200);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('library files download through the runner', async () => {
  const r = await api('GET', '/api/isos/test.iso/download');
  assert.equal(r.status, 200);
  assert.ok(calls.includes('GET /api/isos/test.iso/download'));
  assert.equal((await api('GET', '/api/isos/..%2Fx.iso/download')).status, 400);
});

test('encryption: passwords must match, wrong unlock is refused, state is kept', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'secret', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'short', confirm: 'short' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'right password', confirm: 'other password' })).status, 400);
  let r = await api('POST', `/api/vms/${vm.id}/encrypt`, { password: 'right password', confirm: 'right password' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).encrypted, true);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/encrypt`]), { password: 'right password' });
  assert.equal((await api('POST', `/api/vms/${vm.id}/unlock`, { password: 'nope nope' })).status, 403);
  assert.equal((await api('POST', `/api/vms/${vm.id}/unlock`, { password: 'right password' })).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/password`, { oldPassword: 'right password', newPassword: 'new password', confirm: 'typo password' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/password`, { oldPassword: 'right password', newPassword: 'new password', confirm: 'new password' })).status, 200);
  r = await api('POST', `/api/vms/${vm.id}/decrypt`, {});
  assert.equal((await r.json()).encrypted, false);
  // encrypt, password change and decrypt are in the audit log, never a password
  const raw = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  for (const pw of ['right password', 'new password']) assert.ok(!raw.includes(pw), 'no password in the audit log');
  const acts = raw.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.vmId === vm.id).map((e) => e.action);
  assert.deepEqual(acts.filter((a) => ['encrypt', 'password-change', 'decrypt'].includes(a)), ['encrypt', 'password-change', 'decrypt']);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('Windows local account: only the name is saved, the password goes to the runner once', async () => {
  for (const name of ['Administrator', 'a@b', 'x'.repeat(21)]) {
    assert.equal((await api('POST', '/api/vms', { name: 'w-bad', os: 'windows', localAccount: { name } })).status, 400, name);
  }
  const r = await api('POST', '/api/vms', { name: 'w-local', os: 'windows', arch: 'aarch64', localAccount: { name: 'vmtest', password: 'pw-secret-1' } });
  assert.equal(r.status, 200);
  const vm = await r.json();
  assert.deepEqual(vm.localAccount, { name: 'vmtest' });
  const prep = JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]);
  assert.deepEqual(prep.localAccount, { name: 'vmtest', password: 'pw-secret-1' });
  const saved = fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8');
  assert.match(saved, /"vmtest"/);
  assert.doesNotMatch(saved, /pw-secret-1/);
  await api('POST', `/api/vms/${vm.id}/start`);
  const start = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.deepEqual(start.localAccount, { name: 'vmtest' });
  // default user name when it's left empty; Linux VMs ignore it
  const d = await (await api('POST', '/api/vms', { name: 'w-default', os: 'windows', localAccount: { name: '' } })).json();
  assert.deepEqual(d.localAccount, { name: 'user' });
  const l = await (await api('POST', '/api/vms', { name: 'l-local', os: 'linux', localAccount: { name: 'vmtest' } })).json();
  assert.equal(l.localAccount, undefined);
});

test('templates: never erased while a linked clone in Recently deleted still needs them', async () => {
  const mk = async (name) => (await (await api('POST', '/api/vms', { name, os: 'linux', arch: 'aarch64', cpus: 1, memoryMB: 512, diskGB: 4 })).json());
  const settled = async (id) => { for (let i = 0; i < 50; i++) { const v = await (await api('GET', `/api/vms/${id}`)).json(); if (!v.pending) return v; await new Promise((r) => setTimeout(r, 40)); } };
  const tpl = await mk('base-tpl');
  assert.equal((await api('POST', `/api/vms/${tpl.id}/template`, { on: true })).status, 200);
  const child = await (await api('POST', `/api/vms/${tpl.id}/deploy`, { name: 'linked-child', linked: true, start: false })).json();
  assert.equal((await settled(child.id)).baseTemplate, tpl.id);
  const keyOf = async (id) => (await (await api('GET', '/api/trash')).json()).items.find((i) => i.id === id)?.key;
  assert.equal((await api('DELETE', `/api/vms/${child.id}`)).status, 200);
  let r = await api('DELETE', `/api/vms/${tpl.id}?permanent=1`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /linked-child/);
  assert.equal((await api('POST', `/api/vms/${tpl.id}/template`, { on: false })).status, 409, 'its disk must not become writable either');
  // both can go to Recently deleted; then the template can't be erased first, and it is restored first
  assert.equal((await api('DELETE', `/api/vms/${tpl.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/trash/${await keyOf(tpl.id)}`)).status, 409);
  r = await api('POST', `/api/trash/${await keyOf(child.id)}/restore`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /base-tpl.*Restore the template first/);
  assert.equal((await api('POST', `/api/trash/${await keyOf(tpl.id)}/restore`)).status, 200);
  assert.equal((await api('POST', `/api/trash/${await keyOf(child.id)}/restore`)).status, 200);
  for (const id of [child.id, tpl.id]) assert.equal((await api('DELETE', `/api/vms/${id}?permanent=1`)).status, 200);
});

test('start: a locked VM asks for its password and is not shown as a failed start', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'locked-start', os: 'linux', arch: 'aarch64', cpus: 1, memoryMB: 512, diskGB: 4 })).json();
  for (const [status, shown] of [[500, true], [423, false]]) {
    startFails.set(vm.id, status);
    assert.equal((await api('POST', `/api/vms/${vm.id}/start`, {})).status, status);
    const v = await (await api('GET', `/api/vms/${vm.id}`)).json();
    assert.equal(!!v.status.startError, shown, `after ${status}`);
  }
  startFails.delete(vm.id);
  await api('DELETE', `/api/vms/${vm.id}?permanent=1`);
});

test("restore from Recently deleted: ports that another VM has now are moved", async () => {
  const make = async (name, more) => (await api('POST', '/api/vms', { name, os: 'windows', diskGB: 4, ...more })).json();
  const old = await make('ports-old', { portForwards: [{ proto: 'tcp', host: 24680, guest: 80 }, { proto: 'udp', host: 24681, guest: 81 }], rdp: { enabled: true } });
  assert.equal((await api('DELETE', `/api/vms/${old.id}`)).status, 200);
  const now = await make('ports-now', { portForwards: [{ proto: 'tcp', host: 24680, guest: 80 }, { proto: 'tcp', host: old.rdp.port, guest: 90 }] });
  assert.equal(now.portForwards.length, 2);
  const { key } = (await (await api('GET', '/api/trash')).json()).items.find((i) => i.id === old.id);
  const back = await (await api('POST', `/api/trash/${key}/restore`)).json();
  assert.deepEqual(back.portForwards.map((f) => f.host), [24681, 24681], 'tcp moved to the next one, udp kept');
  assert.notEqual(back.rdp.port, old.rdp.port);
  assert.deepEqual(back.movedPorts, [{ from: 24680, to: 24681 }, { from: old.rdp.port, to: back.rdp.port }]);
  for (const vm of [old, now]) await api('DELETE', `/api/vms/${vm.id}?permanent=1`);
});

test('delete: a copy that failed, and a VM whose first delete lost its answer, leave the list', async () => {
  const src = await (await api('POST', '/api/vms', { name: 'half-gone', os: 'linux', diskGB: 4 })).json();
  noFiles.add(src.id);
  const copy = await (await api('POST', `/api/vms/${src.id}/clone`, { name: 'failed-copy' })).json();
  assert.ok(await waitFor(async () => (await (await api('GET', `/api/vms/${copy.id}`)).json()).pending?.stage === 'error'));
  // a copy that isn't there yet: a snapshot would make its folder, and the copy then stopped with "target exists"
  for (const [method, p] of [['POST', ''], ['POST', '/s1/restore'], ['DELETE', '/s1'], ['PUT', '/s1/note']]) {
    const no = await api(method, `/api/vms/${copy.id}/snapshots${p}`, method === 'DELETE' ? undefined : { name: 's1', note: '' });
    assert.equal(no.status, 409, `${method} ${p}`);
    assert.match((await no.json()).error, /still being set up/);
  }
  noFiles.add(copy.id);
  assert.equal((await api('DELETE', `/api/vms/${copy.id}`)).status, 200);
  assert.equal((await api('GET', `/api/vms/${copy.id}`)).status, 404);
  // the files of a VM that worked: not dropped silently
  const r = await api('DELETE', `/api/vms/${src.id}`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /files are gone/);
  trashed.push({ key: `${src.id}-1767225600001`, id: src.id, name: 'half-gone', deletedAt: '2026-01-01T00:00:00.000Z', available: true, bytes: 1, entry: {} });
  assert.equal((await api('DELETE', `/api/vms/${src.id}`)).status, 200);
  assert.equal((await api('GET', `/api/vms/${src.id}`)).status, 404);
  trashed.length = 0;
});

test('delete: to Recently deleted by default, restore, permanent delete, empty, all in the audit log', async () => {
  const mk = async (name) => (await (await api('POST', '/api/vms', { name, os: 'linux', diskGB: 4 })).json());
  const a = await mk('trash-a');
  let r = await api('DELETE', `/api/vms/${a.id}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, permanent: false });
  assert.ok(calls.includes(`POST /api/vms/${a.id}/trash`), 'a normal delete goes to the trash');
  assert.ok(!calls.includes(`DELETE /api/vms/${a.id}`), 'and does not erase');
  assert.equal(JSON.parse(bodies[`POST /api/vms/${a.id}/trash`]).entry.name, 'trash-a', 'the saved settings go with it');
  assert.equal((await api('GET', `/api/vms/${a.id}`)).status, 404);
  let t = await (await api('GET', '/api/trash')).json();
  const item = t.items.find((i) => i.id === a.id);
  assert.equal(item.name, 'trash-a');
  assert.equal(item.os, 'linux');
  assert.equal(item.entry, undefined, 'the saved settings are not sent to the page');
  // restore brings it back, not autostarting
  r = await api('POST', `/api/trash/${item.key}/restore`);
  assert.equal(r.status, 200);
  const back = await r.json();
  assert.equal(back.id, a.id);
  assert.equal(back.name, 'trash-a');
  assert.equal(back.autostart, false);
  assert.equal((await api('GET', `/api/vms/${a.id}`)).status, 200);
  assert.equal((await api('POST', '/api/trash/../../x/restore')).status, 404);
  // permanent delete skips the trash
  r = await api('DELETE', `/api/vms/${a.id}?permanent=1`);
  assert.deepEqual(await r.json(), { ok: true, permanent: true });
  assert.ok(calls.includes(`DELETE /api/vms/${a.id}`));
  // delete from the trash, and empty it
  const b = await mk('trash-b'), c = await mk('trash-c');
  await api('DELETE', `/api/vms/${b.id}`);
  await api('DELETE', `/api/vms/${c.id}`);
  t = await (await api('GET', '/api/trash')).json();
  const kb = t.items.find((i) => i.id === b.id).key;
  assert.equal((await api('DELETE', `/api/trash/${kb}`)).status, 200);
  r = await (await api('DELETE', '/api/trash')).json();
  assert.ok(r.erased >= 1, 'other tests\' deleted VMs are in there too');
  assert.deepEqual(r.errors, []);
  assert.equal((await (await api('GET', '/api/trash')).json()).items.length, 0);
  // the audit log has every step, who did it and from where
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mine = log.filter((e) => [a.id, b.id, c.id].includes(e.vmId));
  assert.deepEqual(mine.map((e) => [e.action, e.vmName]), [
    ['delete', 'trash-a'], ['restore-from-trash', 'trash-a'], ['delete-permanent', 'trash-a'],
    ['delete', 'trash-b'], ['delete', 'trash-c'], ['delete-permanent', 'trash-b'], ['delete-permanent', 'trash-c'],
  ]);
  assert.match(mine[0].source, /web session/);
  assert.ok(mine[0].ip);
  assert.ok(mine[0].restorableUntil);
  assert.equal(mine[5].from, 'Recently deleted');
  assert.equal(mine[6].from, 'Empty Recently deleted');
});

test('every route after the sign-in check refuses a request without a session', async () => {
  const routes = [...WEB_SOURCE.matchAll(/^(\w+)\.(get|post|put|patch|delete)\('(\/api\/[^']+)'/gm)]
    .filter(([, , , p]) => !/^\/api\/(share\/|device-login|login$|logout$)/.test(p));
  assert.ok(routes.length > 80, `found the routes (${routes.length})`);
  for (const [, , method, p] of routes) {
    const r = await fetch(BASE + p.replace(/:\w+/g, 'x'), { method: method.toUpperCase(), headers: { 'x-vmm': '1' } });
    assert.equal(r.status, 401, `${method.toUpperCase()} ${p}`);
  }
});

test('the generated admin password is never printed to the log', () => {
  for (const line of WEB_SOURCE.split('\n').filter((l) => /console\.(log|error|warn)\(/.test(l))) {
    assert.ok(!/\$\{\s*ADMIN_PASSWORD\s*\}/.test(line), `logs the password: ${line.trim()}`);
  }
});

test('image library: a download gets the name people read in its address, and half an address is refused', async () => {
  const r = await api('POST', '/api/isos/download', { url: 'https://example.com/files/My%20disk%20(1).iso' });
  assert.equal((await r.json()).name, 'My_disk_1_.iso');
  const bad = await api('POST', '/api/isos/download', { url: 'http://' });
  assert.equal(bad.status, 400);
});
