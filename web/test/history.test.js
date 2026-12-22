// Usage history: averaging, thinning out, gaps and what is kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { History, STEP_MS, samplesFrom } from '../src/history-log.js';

const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Math.floor(Date.UTC(2026, 0, 10) / (30 * MIN)) * 30 * MIN;

test('minutes become averages of 5 minutes, and the open step is shown too', () => {
  const h = new History();
  for (let i = 0; i < 5; i++) assert.equal(h.add({ a: [i * 10, 1000, 5] }, T0 + i * MIN), false);
  assert.deepEqual(h.read('a', 'day', T0 + 4 * MIN), [[T0, 20, 1000, 5]]);
  assert.equal(h.add({ a: [50, 2000, 6] }, T0 + 5 * MIN), true, 'time to save');
  assert.deepEqual(h.rows, { a: [[T0, 20, 1000, 5]] });
  assert.deepEqual(h.read('a', 'day', T0 + 5 * MIN), [[T0, 20, 1000, 5], [T0 + STEP_MS, 50, 2000, 6]]);
  assert.deepEqual(h.read('missing', 'day', T0), []);
});

test('time off counts as nothing, not as 0', () => {
  const h = new History();
  h.add({ a: [null, null, 5] }, T0);
  h.add({ a: [40, 800, 5] }, T0 + MIN);
  assert.deepEqual(h.read('a', 'day', T0 + MIN), [[T0, 40, 800, 5]]);
  const off = new History();
  off.add({ a: [null, null, 5] }, T0);
  assert.deepEqual(off.read('a', 'day', T0), [[T0, null, null, 5]]);
});

test('after 10 days: a week is kept, the older part in steps of 30 minutes', () => {
  const h = new History();
  const end = T0 + 10 * 24 * HOUR;
  for (let t = T0; t <= end; t += STEP_MS) h.add({ a: [50, 1000, 5] }, t);
  assert.ok(h.rows.a[0][0] >= end - 7 * 24 * HOUR);
  assert.ok(h.rows.a.length < 620, `${h.rows.a.length} rows`);
  assert.equal(h.read('a', 'week', end).length, 7 * 48 + 1);
  const day = h.read('a', 'day', end);
  assert.equal(day.length, 24 * 12 + 1);
  assert.ok(day.every((r, i) => !i || r[0] - day[i - 1][0] === STEP_MS), 'no holes');
  // a deleted VM's numbers go away by themselves
  h.add({ b: [1, 1, 1] }, end + 8 * 24 * HOUR);
  h.add({ b: [1, 1, 1] }, end + 8 * 24 * HOUR + STEP_MS);
  assert.deepEqual(Object.keys(h.rows), ['b']);
});

test('a damaged file starts an empty history', () => {
  for (const bad of [null, [], 'x', 3]) assert.deepEqual(new History(bad).rows, {});
});

test("what is remembered of the runner's numbers", () => {
  const GB = 1024 ** 3;
  const vms = [{ id: 'on', cpus: 4, memoryMB: 4096 }, { id: 'noagent', cpus: 1, memoryMB: 2048 }, { id: 'off', cpus: 2, memoryMB: 2048 }, { id: 'gone', cpus: 1, memoryMB: 1 }];
  const stats = { host: { cpuPct: 12, usedMemoryMB: 40000 }, vms: {
    on: { running: true, cpuPct: 200, rssMB: 9000, guestMemoryMB: 1500, diskBytes: 10 * GB },
    noagent: { running: true, cpuPct: 130, rssMB: 3000, diskBytes: GB },
    off: { running: false, diskBytes: 2 * GB },
  } };
  assert.deepEqual(samplesFrom(stats, vms), {
    host: [12, 40000, null], on: [50, 1500, 10], noagent: [100, 2048, 1], off: [null, null, 2],
  });
});
