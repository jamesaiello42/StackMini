// Does a running VM still answer? Asked for VMs that have the health check on (web/src/health.js).
import http from 'node:http';
import { withAgent, agentBusy } from './guestagent.js';
import { busyWith, withVm } from './vmlock.js';

const TIMEOUT_MS = 10_000;
const FREE_MS = 20_000;

/** GET a page: any answer below 500 counts, a redirect or a sign-in page too. */
export function checkWeb(host, port, path = '/') {
  return new Promise((resolve) => {
    const done = (r) => { clearTimeout(timer); req.destroy(); resolve(r); };
    const req = http.get({ host, port, path, agent: false, headers: { 'user-agent': 'StackMini' } }, (res) => {
      done(res.statusCode < 500 ? { ok: true } : { ok: false, why: `The web page answered with error ${res.statusCode}` });
    });
    const timer = setTimeout(() => done({ ok: false, why: "The web page didn't answer within 10 seconds" }), TIMEOUT_MS);
    req.on('error', (e) => done({ ok: false, why: `The web page didn't answer${e.code ? ` (${e.code})` : ''}` }));
  });
}

/**
 * ok: null means that it can't be told right now. StackMini's own readings (memory, free space) hold a
 * silent agent for a few seconds, often just when this looks, so wait for them: otherwise a VM that
 * hangs would look busy for ever.
 */
export async function checkAgent(sock, freeMs = FREE_MS) {
  for (const until = Date.now() + freeMs; agentBusy(sock) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
  // a file copy or a command has it: neither good nor bad
  if (agentBusy(sock)) return { ok: null, why: 'The guest agent is busy' };
  try {
    await withAgent(sock, (a) => a.cmd('guest-ping', null, TIMEOUT_MS), { syncTimeout: TIMEOUT_MS });
    return { ok: true };
  } catch {
    return { ok: false, why: "The guest agent didn't answer" };
  }
}

/**
 * The same for VM `id`, but a job (a snapshot, a restore, being suspended) stops the system in it for as
 * long as it takes: then nothing can be told, and `job` says that the silence is no sign of trouble.
 */
export async function checkVm(id, status, sock, check) {
  const before = busyWith(id);
  const r = before ? null : await checkHealth(status(), sock, check);
  const job = before || busyWith(id); // one that began while it was asked counts too
  return job ? { ok: null, job: true, why: `The VM is busy: it's ${job}` } : r;
}

/** The health check's restart: unlike the owner's own Reset, it's refused while another job has the VM. */
export const resetIfFree = (id, reset) => withVm(id, 'being restarted by its health check', reset);

/** check: { kind: 'agent' } or { kind: 'web', port, path, forward }. forward: the Mac's port that leads to it (NAT). */
export async function checkHealth(st, sock, { kind, port, path, forward }) {
  if (!st.running || st.paused) return { ok: null, why: 'The VM is off or paused' };
  if (kind === 'agent') return checkAgent(sock);
  if (forward) return checkWeb('127.0.0.1', forward, path);
  if (!st.ip) return { ok: null, why: "The VM's address isn't known" };
  return checkWeb(st.ip, port, path);
}
