// Quiet hours for alerts: whether "now" is inside a night window, and that the window's two times
// are checked. Pure: a wall-clock time, no server and no VM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuiet, quietWindow, stamp } from '../src/schedule.js';

const at = (s) => new Date(s);
const quiet = (from, to, now) => isQuiet(from, to, at(now));

test('a window that runs all one night', () => {
  assert.equal(quiet('22:00', '07:00', '2026-03-10T21:59:59'), false, 'the minute before the start');
  assert.equal(quiet('22:00', '07:00', '2026-03-10T22:00:00'), true, 'inclusive of the start');
  assert.equal(quiet('22:00', '07:00', '2026-03-10T23:59:59'), true, 'the night');
  assert.equal(quiet('22:00', '07:00', '2026-03-11T00:00:00'), true, 'just after midnight');
  assert.equal(quiet('22:00', '07:00', '2026-03-11T06:59:59'), true, 'the morning');
  assert.equal(quiet('22:00', '07:00', '2026-03-11T07:00:00'), false, 'exclusive of the end');
  assert.equal(quiet('22:00', '07:00', '2026-03-11T12:00:00'), false, 'the middle of the day');
});

test('a window that does not run past midnight', () => {
  assert.equal(quiet('08:00', '12:00', '2026-03-10T07:59:59'), false, 'before');
  assert.equal(quiet('08:00', '12:00', '2026-03-10T08:00:00'), true, 'inclusive of the start');
  assert.equal(quiet('08:00', '12:00', '2026-03-10T11:59:59'), true, 'inside');
  assert.equal(quiet('08:00', '12:00', '2026-03-10T12:00:00'), false, 'exclusive of the end');
  assert.equal(quiet('08:00', '12:00', '2026-03-10T12:00:01'), false, 'after');
});

test('off: no window, or one that starts and ends at the same time', () => {
  assert.equal(isQuiet(null, null), false, 'no window at all');
  assert.equal(isQuiet('22:00', null), false, 'one time missing');
  assert.equal(isQuiet(null, '07:00'), false, 'one time missing');
  assert.equal(quiet('22:00', '22:00', '2026-03-10T23:00:00'), false, 'a start and end that are equal');
  assert.equal(quiet('02:05', '02:05', '2026-03-10T02:30:00'), false, 'equal, written two ways');
});

test('a window is checked: two times of the day, and start not equal to end', () => {
  assert.deepEqual(quietWindow('08:00', '12:00'), { from: '08:00', to: '12:00' });
  assert.deepEqual(quietWindow('8:00', '12:00'), { from: '08:00', to: '12:00' }, 'pads to HH:MM');
  assert.deepEqual(quietWindow('23:59', '00:01'), { from: '23:59', to: '00:01' }, 'a small window past midnight');
  // a start and end that are the same time is refused, even written two ways
  for (const same of [['08:00', '08:00'], ['8:00', '08:00'], ['23:00', '23:00']]) {
    assert.throws(() => quietWindow(same[0], same[1]), (e) => /same time/.test(e.message), JSON.stringify(same));
  }
  // a time that is not a time of the day is refused
  for (const bad of [['25:00', '08:00'], ['08:00', '25:00'], ['08:60', '12:00'], [undefined, '08:00'], ['08:00', undefined], ['08:00', ''], ['', '08:00'], ['0800', '12:00']]) {
    assert.throws(() => quietWindow(bad[0], bad[1]), JSON.stringify(bad));
  }
});

test("a snapshot's name has the day it is here, not the one in UTC", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = 'America/Chicago';
    assert.equal(stamp(new Date('2026-12-26T01:30:05Z')), '2026-12-25-19-30-05');
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});
