import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runStore } from '../src/runstore.js';

test('run records: saved, listed newest first, the oldest ended ones pruned, never outside their folder', () => {
  const store = runStore({ folder: 'store-test', idRe: /^tst\d$/, final: ['done'], keep: 1 });
  assert.deepEqual(store.all(), [], 'no folder yet');
  for (const [id, state, day] of [['tst1', 'done', 1], ['tst2', 'running', 2], ['tst3', 'done', 3]]) {
    store.save({ id, state, createdAt: `2026-01-0${day}T00:00:00.000Z` });
  }
  assert.deepEqual(store.all().map((r) => r.id), ['tst3', 'tst2', 'tst1']);
  assert.equal(fs.statSync(store.dir('tst1')).mode & 0o777, 0o700, 'only for the Mac user');

  store.prune();
  assert.deepEqual(store.all().map((r) => r.id), ['tst3', 'tst2'], 'one ended run is kept, and the one that still runs');

  assert.throws(() => store.remove('tst2'), { status: 409 });
  const r = store.get('tst2');
  store.setState(r, 'done', { exitCode: 0 });
  assert.equal(store.get('tst2').exitCode, 0);
  assert.ok(store.get('tst2').finishedAt);
  store.remove('tst2');
  assert.throws(() => store.get('tst2'), { status: 404 });

  assert.throws(() => store.dir('../../etc'), { status: 400 });
  assert.equal(store.load('../../etc'), null);
});
