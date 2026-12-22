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
