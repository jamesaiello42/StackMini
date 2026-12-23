import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyOf } from '../src/vm-copy.js';

test('a copy of a VM keeps its hardware, not its jobs, schedules or state', () => {
  const at = new Date().toISOString();
  const vm = {
    id: 'aaaa0001', name: 'web', os: 'linux', engine: 'qemu', cpus: 2, memoryMB: 2048, tags: ['lab'], notes: 'x', portForwards: [{ host: 2222, guest: 22, proto: 'tcp' }],
    createdAt: at, status: { running: true }, pending: { stage: 'moving' }, lastAction: { action: 'start', at }, startError: 'no',
    template: true, baseTemplate: 'tttt0001', backup: { schedule: 'daily' }, lastBackup: { at, ok: true },
    // copied while it runs, this would say "being exported" for good, and the copy could never start
    exportJob: { state: 'running', file: 'web.ova' }, migration: { state: 'running' },
    power: { start: '08:00' }, lastPower: { at }, timer: { action: 'stop', at }, autoSnap: { keep: 3 }, autoSnaps: ['auto-2026-01-01-03-00'], lastAutoSnap: { at },
    health: { kind: 'agent' }, favorite: true, protected: true, links: [{ name: 'x', port: 80 }], snapNotes: { a: 'b' },
  };
  const before = structuredClone(vm);
  assert.deepEqual(copyOf(vm), { name: 'web', os: 'linux', engine: 'qemu', cpus: 2, memoryMB: 2048, tags: ['lab'], notes: 'x', portForwards: vm.portForwards });
  assert.deepEqual(vm, before, 'the VM itself is left alone');
});

test('a record out of a backup is checked like a request', async () => {
  process.env.RUNNER_TOKEN ||= 'test-runner-token-123456';
  process.env.ADMIN_PASSWORD ||= 'test';
  const { validateSaved } = await import('../src/vm-fields.js');
  const vm = { name: 'web', os: 'linux', engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, firmware: 'uefi', tpm: false, iso: 'gone-by-now.iso',
    network: { mode: 'nat', iface: null }, nics: [{ mode: 'internal', iface: null, name: 'lab' }], shares: [{ tag: 'docs', path: '/tmp/docs', readonly: true, slot: 3 }],
    disks: [{ id: 'd1', sizeGB: 10, addedAt: 'x' }], portForwards: [{ proto: 'tcp', host: 2222, guest: 22 }], tags: ['lab'], notes: 'x', cloudImage: 'ubuntu-26.04' };
  const back = validateSaved(structuredClone(vm));
  for (const k of Object.keys(vm)) assert.deepEqual(back[k], vm[k], k);
  for (const change of [{ nic: 'e1000,romfile=/etc/passwd' }, { diskBus: 'x' }, { cpus: '<b>' }, { iso: '../../x.iso' }, { disks: [{ id: '../x', sizeGB: 1 }] },
    { shares: [{ tag: 'a,b', path: '/tmp' }] }, { network: { mode: 'bridged', iface: 'en0,x=y' } }, { apps: ['x; reboot'] }]) {
    assert.throws(() => validateSaved({ ...vm, ...change }), { status: 400 }, JSON.stringify(change));
  }
});
