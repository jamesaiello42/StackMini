// A VM's hardware: what can be set, on which VM, and when.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { calls, bodies, api, dataDir, running, diskFiles, discFails } from './web-app.js';

test('x86 apps (Rosetta): a Linux VM on Tart, with its limits', async () => {
  // the fake runner has no Tart, so Quick create says what's missing
  let r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', rosetta: true, cloudInit: { username: 'dev', password: 'x' } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Tart/);
  r = await api('POST', '/api/vms', { name: 'rosetta-lx', os: 'linux', arch: 'aarch64', rosetta: true });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.engine, 'tart');
  assert.equal(vm.os, 'linux', 'stays Linux (Tart VMs are otherwise macOS)');
  assert.equal(vm.rosetta, true);
  for (const bad of [
    { name: 'r-win', os: 'windows', rosetta: true },
    { name: 'r-x86', os: 'linux', arch: 'x86_64', rosetta: true },
    { name: 'r-pf', os: 'linux', rosetta: true, portForwards: [{ proto: 'tcp', host: 2299, guest: 22 }] },
    { name: 'r-int', os: 'linux', rosetta: true, network: { mode: 'internal', name: 'lab' } },
  ]) assert.equal((await api('POST', '/api/vms', bad)).status, 400, bad.name);
  // Rosetta (and with it the engine) can't be switched off later
  await api('PATCH', `/api/vms/${vm.id}`, { rosetta: false, cpus: 3 });
  const after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rosetta, true);
  assert.equal(after.engine, 'tart');
  assert.equal(after.cpus, 3);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('Windows 7 and XP: x86-64 only, BIOS, no TPM, no answer file', async () => {
  let r = await api('POST', '/api/vms', { name: 'xp-box', os: 'windows', winVersion: 'xp', tpm: true, firmware: 'uefi', localAccount: { name: 'joe' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.arch, 'x86_64', 'XP takes the x86-64 CPU type by itself');
  assert.equal(vm.firmware, 'bios');
  assert.equal(vm.tpm, false);
  assert.equal(vm.localAccount, undefined, "XP's Setup doesn't read the answer file");
  const disk = () => api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 1 });
  assert.equal((await disk()).status, 200);
  r = await disk();
  assert.equal(r.status, 409, 'with a second one it could not start');
  assert.match((await r.json()).error, /one extra disk/);
  r = await api('POST', '/api/vms', { name: 'seven-arm', os: 'windows', arch: 'aarch64', winVersion: '7' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'win-95', os: 'windows', arch: 'x86_64', winVersion: '95' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'ten-box', os: 'windows', arch: 'x86_64', winVersion: '10' });
  const ten = await r.json();
  assert.equal(ten.winVersion, '10');
  assert.equal(ten.firmware, 'uefi', 'Windows 10 keeps UEFI');
});

test('Windows 95, 98 and Me: x86-64, BIOS, one CPU, at most 512 MB; an existing VM can be switched', async () => {
  let r = await api('POST', '/api/vms', { name: 'nine-box', os: 'windows', winVersion: '9x', cpus: 4, memoryMB: 4096 });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.deepEqual([vm.arch, vm.firmware, vm.tpm, vm.cpus, vm.memoryMB], ['x86_64', 'bios', false, 1, 512]);
  r = await api('PATCH', `/api/vms/${vm.id}`, { audio: 'ac97' });
  assert.equal((await r.json()).audio, 'ac97', 'the card Windows Me knows');
  r = await api('PATCH', `/api/vms/${vm.id}`, { usb: [{ vendorId: '2341', productId: '0043' }] });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/vms', { name: 'wrong-version', os: 'windows', arch: 'x86_64', winVersion: '11', cpus: 2, memoryMB: 1024, firmware: 'uefi' });
  const wrong = await r.json();
  r = await api('PATCH', `/api/vms/${wrong.id}`, { winVersion: '9x', memoryMB: 1024, cpus: 2, firmware: 'uefi', tpm: true });
  const fixed = await r.json();
  assert.equal(r.status, 200, JSON.stringify(fixed));
  assert.deepEqual([fixed.winVersion, fixed.firmware, fixed.tpm, fixed.cpus, fixed.memoryMB], ['9x', 'bios', false, 1, 512]);
  r = await api('POST', '/api/vms', { name: 'nine-arm', os: 'windows', arch: 'aarch64', winVersion: '9x' });
  assert.equal(r.status, 400);
});

test('network: bridged mode is validated', async () => {
  assert.equal((await api('POST', '/api/vms', { name: 'n1', os: 'linux', network: { mode: 'wifi' } })).status, 400);
  assert.equal((await api('POST', '/api/vms', { name: 'n2', os: 'linux', network: { mode: 'bridged', iface: 'en0; rm' } })).status, 400);
  const r = await api('POST', '/api/vms', { name: 'n3', os: 'linux', network: { mode: 'bridged', iface: 'en0' } });
  assert.deepEqual((await r.json()).network, { mode: 'bridged', iface: 'en0' });
});

test('sound: validated, off unless chosen, needs the VM stopped to change', async () => {
  assert.equal((await api('POST', '/api/vms', { name: 's1', os: 'linux', audio: 'loud' })).status, 400);
  let r = await api('POST', '/api/vms', { name: 's2', os: 'linux' });
  const lin = await r.json();
  assert.ok(!lin.audio || lin.audio === 'off', 'Linux VMs have no sound card unless chosen');
  fs.writeFileSync(path.join(dataDir, 'isos', 'ubuntu-26.04.1-desktop-arm64.iso'), 'x');
  r = await api('POST', '/api/vms', { name: 's2d', os: 'linux', iso: 'ubuntu-26.04.1-desktop-arm64.iso' });
  assert.equal((await r.json()).audio, 'auto', 'a Linux desktop ISO brings a sound card');
  r = await api('POST', '/api/vms', { name: 's2e', os: 'linux', iso: 'ubuntu-26.04.1-desktop-arm64.iso', audio: 'off' });
  assert.equal((await r.json()).audio, 'off', 'unless sound was turned off');
  r = await api('POST', '/api/vms', { name: 's3', os: 'windows' });
  assert.equal((await r.json()).audio, 'auto', 'new Windows VMs get sound');
  await api('POST', `/api/vms/${lin.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).status, 409);
  await api('POST', `/api/vms/${lin.id}/stop`);
  assert.equal((await (await api('PATCH', `/api/vms/${lin.id}`, { audio: 'auto' })).json()).audio, 'auto');
  const c = await (await api('GET', `/api/vms/${lin.id}/console`)).json();
  assert.equal(c.audio, true);
});

test('shared folders: validated, checked on the host, need the VM stopped', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'sh1', os: 'linux' })).json();
  for (const shares of [
    [{ tag: 'bad tag', path: '/x' }],
    [{ tag: 'a', path: 'relative' }],
    [{ tag: 'a', path: '/x/../etc' }],
    [{ tag: 'a', path: '/x' }, { tag: 'a', path: '/y' }],
    Array.from({ length: 9 }, (_, i) => ({ tag: `t${i}`, path: '/x' })),
  ]) assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { shares })).status, 400, JSON.stringify(shares));
  const r = await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] });
  assert.deepEqual((await r.json()).shares, [{ tag: 'code', path: '/Users/me/code', readonly: true, slot: 0 }]);
  assert.ok(calls.includes('POST /api/shares/check'), 'the runner checks the folder exists');
  // Windows VMs (and macOS ones) still need to be stopped; Linux VMs change them live (next test)
  const win = await (await api('POST', '/api/vms', { name: 'sh1w', os: 'windows' })).json();
  await api('PATCH', `/api/vms/${win.id}`, { shares: [{ tag: 'code', path: '/Users/me/code' }] });
  await api('POST', `/api/vms/${win.id}/start`);
  assert.equal((await api('PATCH', `/api/vms/${win.id}`, { shares: [] })).status, 409);
  await api('POST', `/api/vms/${win.id}/stop`);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/code/mount`, {})).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares/nope/mount`, {})).status, 404);
  const c = await (await api('GET', `/api/vms/${vm.id}/console`)).json();
  assert.equal(c.clipboard, true);
  assert.equal(c.files, true);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('shared folders: a running Linux VM changes them live, each keeping its slot', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'sh2', os: 'linux' })).json();
  await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] });
  // a share keeps its PCI slot; a new one takes the first free slot
  let sh = (await (await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'docs', path: '/Users/me/docs' }, { tag: 'code', path: '/Users/me/code', readonly: true }] })).json()).shares;
  assert.deepEqual(sh.map((x) => [x.tag, x.slot]), [['docs', 1], ['code', 0]]);
  sh = (await (await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }] })).json()).shares;
  assert.deepEqual(sh.map((x) => [x.tag, x.slot]), [['code', 0]]);
  await api('POST', `/api/vms/${vm.id}/start`);
  // running: the runner changes them live, with the old and the new folders
  const r = await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }, { tag: 'docs', path: '/Users/me/docs' }] });
  assert.equal(r.status, 200);
  const sent = JSON.parse(bodies[`POST /api/vms/${vm.id}/shares/live`]);
  assert.deepEqual(sent.oldShares.map((x) => x.tag), ['code']);
  assert.deepEqual(sent.spec.shares.map((x) => [x.tag, x.slot]), [['code', 0], ['docs', 1]]);
  // only the order changed: nothing to do live
  const before = calls.filter((c) => c.endsWith('/shares/live')).length;
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code', readonly: true }, { tag: 'docs', path: '/Users/me/docs' }] })).status, 200);
  assert.equal(calls.filter((c) => c.endsWith('/shares/live')).length, before);
  // other hardware still needs the VM stopped
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 })).status, 409);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('USB: validated, editable while running, attach/detach proxied', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'usb1', os: 'linux' })).json();
  for (const usb of [
    [{ vendorId: 'zzzz', productId: '0043' }],
    [{ vendorId: '2341', productId: '43' }],
    'nope',
    Array.from({ length: 9 }, (_, i) => ({ vendorId: '2341', productId: `000${i}` })),
  ]) assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { usb })).status, 400, JSON.stringify(usb));
  await api('POST', `/api/vms/${vm.id}/start`);
  // saved devices can change while running (they apply at the next start)
  let r = await api('PATCH', `/api/vms/${vm.id}`, { usb: [{ vendorId: '2341', productId: '0043', name: 'Arduino' }, { vendorId: '2341', productId: '0043' }] });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).usb, [{ vendorId: '2341', productId: '0043', name: 'Arduino' }], 'duplicates dropped');
  const host = await (await api('GET', '/api/usb/devices')).json();
  assert.equal(host.devices[0].name, 'Arduino Uno');
  assert.equal((await api('GET', `/api/vms/${vm.id}/usb`)).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/attach`, { vendorId: '2341', productId: '0043', bus: 2, addr: 3 }, { 'x-vmm': '' })).status, 403, 'CSRF header required');
  r = await api('POST', `/api/vms/${vm.id}/usb/attach`, { vendorId: '2341', productId: '0043', bus: 2, addr: 3, evil: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/usb/attach`]), { vendorId: '2341', productId: '0043', bus: 2, addr: 3 });
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/detach`, { id: 'usbh-2341-0043-b2-a3' })).status, 200);
  assert.equal((await api('POST', `/api/vms/${vm.id}/usb/zap`, {})).status, 404);
  const c = await (await api('GET', `/api/vms/${vm.id}/console`)).json();
  assert.equal(c.usb, true);
  await api('POST', `/api/vms/${vm.id}/stop`);
  // the saved device goes to the runner when the VM starts
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).usb, [{ vendorId: '2341', productId: '0043', name: 'Arduino' }]);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('extra disks: add, grow, remove; sent to the runner at start; QEMU only', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-disks', os: 'linux' })).json();
  let r = await (await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 20 })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/disks`]), { diskId: 'd1', sizeGB: 20, source: null });
  r = await (await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 5, source: 'disk.qcow2' })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/disks`]), { diskId: 'd2', sizeGB: 5, source: 'isos/disk.qcow2' });
  assert.deepEqual(r.disks.map((d) => [d.id, d.sizeGB, d.source || null]), [['d1', 20, null], ['d2', 5, 'disk.qcow2']]);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { source: 'missing.qcow2' })).status, 404);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { source: '../vms.json' })).status, 400);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 0 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}/disks/d1`, { sizeGB: 10 })).status, 400, 'no shrinking');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}/disks/d1`, { sizeGB: 30 })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/resize`]), { diskGB: 30, diskId: 'd1' });
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/disks/d2`)).status, 200);
  assert.ok(calls.includes(`DELETE /api/vms/${vm.id}/disks/d2`));
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/disks/d7`)).status, 404);
  // left by an "add disk" that was cut off: it doesn't keep its place taken for good
  diskFiles.add(`${vm.id} d2`);
  r = await (await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 3 })).json();
  assert.deepEqual(r.disks.map((d) => [d.id, d.sizeGB]), [['d1', 30], ['d3', 3]]);
  for (let i = 3; i <= 8; i++) diskFiles.add(`${vm.id} d${i}`);
  assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 3 })).status, 409);
  diskFiles.clear();
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/disks/d3`)).status, 200);
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).disks, [{ id: 'd1', sizeGB: 30 }]);
  await api('POST', `/api/vms/${vm.id}/stop`);
  // the freed slot is reused
  r = await (await api('POST', `/api/vms/${vm.id}/disks`, {})).json();
  assert.deepEqual(r.disks.map((d) => d.id), ['d1', 'd2']);
  const mac = await (await api('POST', '/api/vms', { name: 't-mac', os: 'macos' })).json();
  assert.equal((await api('POST', `/api/vms/${mac.id}/disks`, {})).status, 400);
  assert.equal((await api('POST', `/api/vms/${mac.id}/pause`)).status, 400);
});

test('discs: changed live while running, saved for the next start while stopped', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-media', os: 'linux' })).json();
  delete bodies[`POST /api/vms/${vm.id}/media`];
  let r = await (await api('PATCH', `/api/vms/${vm.id}`, { iso: 'test.iso' })).json();
  assert.equal(r.iso, 'test.iso');
  assert.equal(bodies[`POST /api/vms/${vm.id}/media`], undefined, 'stopped: nothing to change live');
  await api('POST', `/api/vms/${vm.id}/start`);
  r = await (await api('PATCH', `/api/vms/${vm.id}`, { extraIso: 'test.iso' })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/media`]), { slot: 1, iso: 'isos/test.iso' });
  r = await (await api('PATCH', `/api/vms/${vm.id}`, { iso: null })).json();
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/media`]), { slot: 0, iso: null });
  assert.equal(r.iso, null);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { iso: 'nope.iso' })).status, 400);
  await api('POST', `/api/vms/${vm.id}/stop`);
});

test('what reached a running VM is saved, also when a later part of the same save fails', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-partly', os: 'linux' })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  discFails.add(vm.id);
  const r = await api('PATCH', `/api/vms/${vm.id}`, { shares: [{ tag: 'code', path: '/Users/me/code' }], iso: 'test.iso', extraIso: 'test.iso', notes: 'new' });
  assert.match((await r.json()).error, /jammed/);
  const now = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.deepEqual(now.shares.map((x) => x.tag), ['code']);
  assert.equal(now.iso, 'test.iso');
  assert.deepEqual([now.extraIso ?? null, now.notes || ''], [null, ''], 'the rest is as it was');
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}?permanent=1`);
});

test('storage locations are kept by the runner; paths are checked', async () => {
  let r = await api('PUT', '/api/storage', { vmsDir: '/Volumes/External/VMs', isoDir: '/Volumes/External/ISOs', moveIsos: true });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies['PUT /api/storage']), { vmsDir: '/Volumes/External/VMs', isoDir: '/Volumes/External/ISOs', moveIsos: true });
  for (const bad of ['relative/path', '/a/../b']) assert.equal((await api('PUT', '/api/storage', { vmsDir: bad })).status, 400, bad);
  r = await api('PUT', '/api/storage', { vmsDir: '' });
  assert.deepEqual(JSON.parse(bodies['PUT /api/storage']), { vmsDir: null }, 'empty means the default');
  assert.equal((await api('GET', '/api/storage')).status, 200);
});

test('a new VM can be created in its own folder', async () => {
  const r = await api('POST', '/api/vms', { name: 'located', os: 'linux', arch: 'aarch64', location: '/Volumes/Fast/VMs' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]).location, '/Volumes/Fast/VMs');
  assert.equal((await api('POST', '/api/vms', { name: 'bad', os: 'linux', location: 'nope' })).status, 400);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('network modes: internal network and no network; macOS VMs only NAT/bridged', async () => {
  let r = await api('POST', '/api/vms', { name: 'lab1', os: 'linux', arch: 'aarch64', network: { mode: 'internal', name: 'lab' }, bootMenu: true });
  const vm = await r.json();
  assert.deepEqual(vm.network, { mode: 'internal', iface: null, name: 'lab' });
  assert.equal(vm.bootMenu, true);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]).bootMenu, true);
  r = await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'none' } });
  assert.deepEqual((await r.json()).network, { mode: 'none', iface: null });
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'internal', name: 'bad name!' } })).status, 400);
  assert.equal((await api('POST', '/api/vms', { name: 'mac', os: 'macos', network: { mode: 'internal' } })).status, 400);
  // cable: live, QEMU only
  await api('POST', `/api/vms/${vm.id}/start`);
  r = await api('POST', `/api/vms/${vm.id}/cable`, { connected: false });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/link`]), { up: false });
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('hardware: CPU limit, priority, extra network cards and monitors are validated; the CPU limit changes live', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'hw', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpuCap: 5 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { cpuPriority: 'realtime' })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { monitors: 5 })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'nat' }, { mode: 'nat' }, { mode: 'nat' }, { mode: 'nat' }] })).status, 400);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'nat', model: 'evil' }] })).status, 400);
  let r = await (await api('PATCH', `/api/vms/${vm.id}`, { nics: [{ mode: 'internal', name: 'lab' }, { mode: 'nat', model: 'e1000' }], monitors: 2 })).json();
  assert.equal(r.nics.length, 2);
  assert.equal(r.monitors, 2);
  await api('POST', `/api/vms/${vm.id}/start`);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.nics.length, 2);
  assert.equal(spec.monitors, 2);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { monitors: 1 })).status, 409, 'hardware needs a stop');
  r = await api('PATCH', `/api/vms/${vm.id}`, { cpuCap: 50, cpuPriority: 'low' });
  assert.equal(r.status, 200, 'the CPU limit changes while running');
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/cpu-limit`]), { cap: 50, priority: 'low' });
  await api('POST', `/api/vms/${vm.id}/stop`);
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('"Let it reach this Mac" is off, reaches the runner when it is on, and needs the VM off', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'reach', os: 'linux' })).json();
  const sent = async () => {
    assert.equal((await api('POST', `/api/vms/${vm.id}/start`)).status, 200);
    return JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).reachMac;
  };
  assert.equal(await sent(), undefined);
  running.delete(vm.id);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { reachMac: true })).status, 200);
  assert.equal(await sent(), true);
  running.add(vm.id);
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { reachMac: false })).status, 409);
  running.delete(vm.id);
});
