import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catchUp, watchSleep } from '../src/guestclock.js';
import { FULL_PATH } from '../src/guestagent.js';

const HOUR = 3600e3;
/** A guest agent whose clock is `late` ms behind; what it was asked is in `said`. */
const agent = (late, { windows = false, noExec = false } = {}) => {
  const said = [];
  return { said, cmd: async (name, args) => {
    said.push(name);
    if (name === 'guest-get-time') return (Date.now() - late) * 1e6;
    if (name === 'guest-get-osinfo') return windows ? { id: 'mswindows' } : { id: 'alpine' };
    if (name === 'guest-exec') {
      if (noExec) throw Object.assign(new Error('guest agent: disabled'), { status: 501 });
      assert.equal(args.arg[1], `${FULL_PATH}date -u -s "@$1"`);
      assert.ok(Math.abs(args.arg.at(-1) - Date.now() / 1000) < 5);
      return { pid: 1 };
    }
    if (name === 'guest-set-time') return assert.ok(Math.abs(args.time / 1e6 - Date.now()) < 5000);
    return { exited: true, exitcode: 0 };
  } };
};

test("a VM that stood still gets the Mac's time", async () => {
  const slept = () => Date.now() - 8 * HOUR;
  const linux = agent(8 * HOUR);
  assert.equal(await catchUp(linux, slept()), true);
  assert.ok(linux.said.includes('guest-exec'));
  for (const a of [agent(8 * HOUR, { windows: true }), agent(8 * HOUR, { noExec: true })]) {
    assert.equal(await catchUp(a, slept()), true);
    assert.equal(a.said.at(-1), 'guest-set-time');
  }
  // right already, ahead, or on a date its owner chose: left alone
  for (const late of [100, -HOUR, 5000 * HOUR]) {
    const a = agent(late);
    assert.equal(await catchUp(a, slept()), false);
    assert.deepEqual(a.said, ['guest-get-time']);
  }
});

test("the Mac's sleep is noticed", async () => {
  let clock = 1_000_000;
  const woke = [];
  const stop = watchSleep((since) => woke.push(since), { everyMs: 5, now: () => clock });
  const looks = () => new Promise((r) => setTimeout(r, 40));
  await looks();
  assert.deepEqual(woke, []);
  clock += HOUR;
  await looks();
  stop();
  assert.deepEqual(woke, [1_000_000]);
});
