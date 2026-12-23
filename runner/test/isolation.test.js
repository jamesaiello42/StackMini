// Isolated VMs and sandbox runs: nothing in them reaches the Mac.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildArgs } from '../src/qemu.js';
import { p } from './qemu-args.js';

test('sandbox: validateRequest checks commands, sources, refs and users', async () => {
  const { validateRequest, DEFAULT_EXCLUDES } = await import('../src/sandbox.js');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(os.default.tmpdir() + '/vmm-sbx-');
  const template = { id: 'tpl1', name: 'Ubuntu', spec: { engine: 'qemu', arch: 'x86_64' } };
  const ok = validateRequest({ command: 'npm test', source: { type: 'folder', path: dir }, template });
  assert.equal(ok.user, 'root');
  assert.equal(ok.network, 'none', 'no internet unless the run asks');
  assert.equal(validateRequest({ command: 'x', source: { type: 'folder', path: dir }, template, network: 'Internet please' }).network, 'none');
  assert.equal(ok.keep, 'never');
  assert.equal(ok.timeoutSec, 900);
  assert.deepEqual(ok.source.exclude, DEFAULT_EXCLUDES);
  const on = validateRequest({ command: 'x', source: { type: 'git', url: 'https://github.com/a/b.git', ref: 'v1.2' }, template, network: 'internet', keep: 'on-failure', user: 'dev' });
  assert.equal(on.network, 'internet');
  assert.equal(on.keep, 'on-failure');
  const bad = [
    { command: '', source: { type: 'folder', path: dir }, template },
    { command: 'x', source: { type: 'folder', path: 'relative/dir' }, template },
    { command: 'x', source: { type: 'folder', path: dir + '/../etc' }, template },
    { command: 'x', source: { type: 'folder', path: dir + '/missing' }, template },
    { command: 'x', source: { type: 'git', url: 'https://github.com/a/b.git' }, template }, // can't be cloned without internet
    { command: 'x', source: { type: 'git', url: 'file:///etc' }, template, network: 'internet' },
    { command: 'x', source: { type: 'git', url: 'https://h/x', ref: '--upload-pack=evil' }, template, network: 'internet' },
    { command: 'x', source: { type: 'folder', path: dir }, template, user: 'root; rm -rf /' },
    { command: 'x', source: { type: 'folder', path: dir }, template, timeoutSec: 5 },
    { command: 'x', source: { type: 'folder', path: dir }, template: { id: 'tpl1', spec: { engine: 'tart' } } },
    { command: 'x', source: { type: 'folder', path: dir, exclude: ['a b'] }, template },
  ];
  for (const b of bad) assert.throws(() => validateRequest(b), (e) => e.status === 400, JSON.stringify(b));
  fs.rmSync(dir, { recursive: true });
});

test('isolated VM: locked down to no network, no shares, USB, clipboard, sound or forwards', async () => {
  const isolation = await import('../src/isolation.js');
  const loose = {
    id: 'abcd1234', name: 'vm', os: 'windows', arch: 'aarch64', cpus: 2, memoryMB: 2048, isolated: true,
    network: { mode: 'none' }, nics: [{ mode: 'internal', name: 'lab' }],
    shares: [{ tag: 'home', path: '/Users/x', slot: 0 }], usb: [{ vendorId: '05ac', productId: '12a8' }],
    clipboard: true, audio: 'hda', portForwards: [{ host: 2222, guest: 22 }], rdp: { enabled: true, port: 3389, lan: true },
  };
  const spec = isolation.lockDown(loose);
  assert.deepEqual([spec.shares, spec.usb, spec.portForwards], [[], [], []]);
  assert.equal(spec.clipboard, false);
  assert.equal(spec.audio, 'off');
  assert.deepEqual(spec.rdp, { enabled: false });
  assert.deepEqual(spec.network, { mode: 'none' });
  assert.deepEqual(spec.nics, [{ mode: 'internal', name: 'lab' }]);
  const a = buildArgs(spec, { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false, vdagent: true });
  isolation.checkArgs(a); // nothing that reaches the host
  const s = a.join(' ');
  assert.doesNotMatch(s, /user,id=|hostfwd|qemu-vdagent|virtio-9p|usb-host|bridge,|socket,id=net/);
  assert.match(s, /dgram,id=net1,.*remote\.host=127\.0\.0\.1/, 'the internal network stays');
});

test('isolated VM: NAT and bridged are refused, not quietly changed', async () => {
  const isolation = await import('../src/isolation.js');
  const base = { id: 'abcd1234', isolated: true };
  for (const mode of ['nat', 'bridged', undefined]) {
    assert.throws(() => isolation.lockDown({ ...base, network: mode ? { mode } : undefined }), /isolated/);
  }
  assert.throws(() => isolation.lockDown({ ...base, network: { mode: 'none' }, nics: [{ mode: 'bridged', iface: 'en0' }] }), /bridged/);
  assert.throws(() => isolation.lockDown({ ...base, network: { mode: 'nat', restrict: true } }), /nat/);
});

test('isolated VM: the last check catches anything that reaches the host on the command line', async () => {
  const { checkArgs } = await import('../src/isolation.js');
  const ok = ['-nic', 'none', '-device', 'virtio-net-pci,netdev=net1', '-netdev', 'dgram,id=net1,local.type=inet,local.host=127.0.0.1,local.port=40001,remote.type=inet,remote.host=127.0.0.1,remote.port=20001'];
  checkArgs(ok);
  const bad = [
    ['-netdev', 'user,id=net0,restrict=on'],
    ['-netdev', 'socket,id=net0,fd=3'],
    ['-netdev', 'bridge,id=net0,br=br0'],
    ['-netdev', 'dgram,id=net1,remote.type=inet,remote.host=192.168.1.5,remote.port=20001'],
    ['-device', 'usb-host,vendorid=0x05ac'],
    ['-device', 'virtio-9p-pci,id=share0'],
    ['-fsdev', 'local,id=fs0,path=/Users/x'],
    ['-chardev', 'qemu-vdagent,id=vdagent0,clipboard=on'],
    ['-virtfs', 'local,path=/x'],
  ];
  for (const b of bad) assert.throws(() => checkArgs([...ok, ...b]), /isolated/, b.join(' '));
});

test('isolated VM: a marker in its folder refuses USB, shared folders and downloads', async () => {
  const isolation = await import('../src/isolation.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-iso-'));
  isolation.refuseIfIsolated(dir, 'USB devices');
  isolation.mark(dir, true);
  assert.throws(() => isolation.refuseIfIsolated(dir, 'USB devices'), (e) => e.status === 409 && /isolated.*USB/.test(e.message));
  isolation.mark(dir, false);
  isolation.refuseIfIsolated(dir, 'USB devices');
  fs.rmSync(dir, { recursive: true });
});
