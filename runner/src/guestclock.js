// A VM's clock stands still while the VM does: when it's paused or suspended, in a live snapshot, and
// while the Mac sleeps. Its system doesn't know, so it goes on with the old time until its own time
// service looks again, and until then web sites' certificates can look wrong. So StackMini sets it.
import * as qemu from './qemu.js';
import { withAgent, exec, isWindows } from './guestagent.js';

const SLACK_MS = 60 * 60e3;
const SMALL_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sets the VM's clock to this Mac's. Linux: with date, because the agent's own command needs hwclock, which small systems don't have. */
export async function setClock(a, os) {
  const byAgent = () => a.cmd('guest-set-time', { time: Date.now() * 1e6 }, 20000);
  if (os === 'windows') return byAgent();
  const res = await exec(a, '/bin/sh', ['-c', 'date -u -s "@$1"', 'sh', String(Math.round(Date.now() / 1000))], { timeoutMs: 20000 })
    .catch((e) => { if (e.status !== 501) throw e; return byAgent().then(() => ({ code: 0 })); }); // Fedora's agent may not run commands
  if (res.code) throw new Error(`its clock couldn't be set: ${String(res.err || res.out).trim().slice(0, 200)}`);
}

/**
 * Sets the clock when it's late because the VM stood still since then (ms since 1970). One that is
 * ahead, or later than that explains, was set by its owner and stays. True when it was set.
 */
export async function catchUp(a, since) {
  const late = Date.now() - (await a.cmd('guest-get-time')) / 1e6;
  if (!(late > SMALL_MS && late < Date.now() - since + SLACK_MS)) return false;
  await setClock(a, isWindows(await a.cmd('guest-get-osinfo').catch(() => null)) ? 'windows' : 'linux');
  return true;
}

/** After VM id went on again: catchUp() as soon as its agent answers. In the background; without an agent nothing happens. */
export async function wentOn(id, since, { tries = 8, everyMs = 4000 } = {}) {
  if (!Number.isFinite(since)) return false;
  for (let i = 0; i < tries; i++) {
    if (!qemu.status(id).running) return false;
    try {
      return await withAgent(qemu.paths(id).qga, (a) => catchUp(a, since));
    } catch (e) {
      if (e.status !== 503) { console.error(`vm ${id}: its clock wasn't set: ${e.message}`); return false; }
    }
    await sleep(everyMs);
  }
  return false;
}

/** Calls woke(when it fell asleep) after the Mac slept: a look at the clock that comes far too late. */
export function watchSleep(woke, { everyMs = 5000, longMs = 15_000, now = Date.now } = {}) {
  let at = now();
  const t = setInterval(() => {
    const was = at;
    at = now();
    if (at - was > everyMs + longMs) woke(was);
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
