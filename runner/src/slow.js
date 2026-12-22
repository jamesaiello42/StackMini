// Says in the runner's log when it stood still, or was slow to answer. While it stands still (a file
// call waits for a drive that has to spin up, a long calculation) it answers nobody, and the web app
// says "Cannot reach the VM runner".
import { performance } from 'node:perf_hooks';

const EVERY_MS = 500;
const STALL_MS = 1500;
const SLOW_MS = 2000;
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const say = (msg) => console.error(`${new Date().toISOString()} ${msg}`);

const open = new Set(); // the requests being answered now
let last = null; // the newest one that was answered

/** Look at the clock twice a second: a look that comes late means that nothing else ran either. */
export function watchStalls({ everyMs = EVERY_MS, stallMs = STALL_MS, log = say } = {}) {
  let at = performance.now();
  let cpu = process.cpuUsage();
  const t = setInterval(() => {
    const late = performance.now() - at - everyMs;
    const used = process.cpuUsage(cpu);
    if (late > stallMs) {
      const busy = [...open].map((r) => r.name).join(', ') || (last ? `nothing; the last was ${last}` : 'nothing');
      log(`The runner stood still for ${secs(late)}, or the Mac slept (processor time used: ${secs((used.user + used.system) / 1000)}). Being answered: ${busy}`);
    }
    at = performance.now();
    cpu = process.cpuUsage();
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}

/** Run a request's handler; a question (GET) that takes long is logged. The name has no query: that can hold a token. */
export async function timed(name, fn, { slowMs = SLOW_MS, log = say } = {}) {
  const r = { name };
  const began = performance.now();
  open.add(r);
  try {
    return await fn();
  } finally {
    open.delete(r);
    last = name;
    const took = performance.now() - began;
    if (took > slowMs && name.startsWith('GET ')) log(`Slow answer: ${name} took ${secs(took)}`);
  }
}
