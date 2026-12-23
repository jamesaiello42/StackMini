// A port for a test's own web server. The test files run at the same time, so each process takes
// its ports from its own twenty, below the ones the system hands out by itself, and skips one that
// something else has.
import net from 'node:net';

let next = 11000 + (process.pid % 1000) * 20; // not 10080: browsers refuse it
const isFree = (port) => new Promise((r) => {
  const s = net.createServer().once('error', () => r(false));
  s.listen(port, '0.0.0.0', () => s.close(() => r(true)));
});

/** Never the same one twice in a process: another test's server could answer there. */
export async function freePort() {
  while (!await isFree(next)) next++;
  return next++;
}
