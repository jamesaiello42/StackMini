// Does a running VM still answer? Asked for VMs that have the health check on (web/src/health.js).
import http from 'node:http';
import { withAgent, agentBusy } from './guestagent.js';

const TIMEOUT_MS = 10_000;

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

/** ok: null means that it can't be told right now. */
export async function checkAgent(sock) {
  // a file copy or a command has it: neither good nor bad
  if (agentBusy(sock)) return { ok: null, why: 'The guest agent is busy' };
  try {
    await withAgent(sock, (a) => a.cmd('guest-ping', null, TIMEOUT_MS), { syncTimeout: TIMEOUT_MS });
    return { ok: true };
  } catch {
    return { ok: false, why: "The guest agent didn't answer" };
  }
}

/** check: { kind: 'agent' } or { kind: 'web', port, path, forward }. forward: the Mac's port that leads to it (NAT). */
export async function checkHealth(st, sock, { kind, port, path, forward }) {
  if (!st.running || st.paused) return { ok: null, why: 'The VM is off or paused' };
  if (kind === 'agent') return checkAgent(sock);
  if (forward) return checkWeb('127.0.0.1', forward, path);
  if (!st.ip) return { ok: null, why: "The VM's address isn't known" };
  return checkWeb(st.ip, port, path);
}
