// Forwarded ports of app servers, taken by the runner instead of QEMU.
//
// QEMU's NAT listens with room for one waiting connection. A browser opens several at once, and
// macOS resets the ones that don't fit, so web pages often didn't load. The runner listens on the
// port with plenty of room ("front"), and hands the connections one at a time to QEMU, which has the
// forward on a free port of the Mac's loopback only. The apps see 10.0.2.2 as the visitor's address.
import fs from 'node:fs';
import net from 'node:net';
import { paths } from './qemu-paths.js';
import { sleep, vmProcessAlive } from './util.js';

const KEEP = 64 * 1024; // of what a visitor sent first, for another try
const WAITS = [20, 50, 100, 200, 400]; // ms before each new try
export const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;

/** The forwards of a VM that get a front: an app server's TCP ports, except SSH. */
export function frontedForwards(spec) {
  if (!spec.steadyForwards || (spec.network?.mode || 'nat') !== 'nat' || spec.network?.restrict) return [];
  return (spec.portForwards || [])
    .filter((f) => f.proto !== 'udp')
    .map((f) => ({ port: parseInt(f.host, 10), guest: parseInt(f.guest, 10) }))
    .filter((f) => validPort(f.port) && validPort(f.guest) && f.guest !== 22);
}

/** Give each one a free loopback port (`inner`) for QEMU. */
export async function withInnerPorts(forwards) {
  const held = [];
  try {
    for (const f of forwards) {
      const s = net.createServer();
      held.push(s); // all stay taken until the last one is found, so none is given twice
      await new Promise((resolve, reject) => s.once('error', reject).listen(0, '127.0.0.1', resolve));
      f.inner = s.address().port;
    }
  } finally {
    await Promise.all(held.map((s) => new Promise((resolve) => s.close(resolve))));
  }
  return forwards;
}

/** QEMU's arguments as they'd be without fronts: the free ports differ at every start, the VM's hardware doesn't. */
export function withoutFronts(args, fronts) {
  if (!fronts.length) return args;
  return args.map((a) => fronts.reduce((s, f) => s.replace(`hostfwd=tcp:127.0.0.1:${f.inner}-:${f.guest}`, `hostfwd=tcp::${f.port}-:${f.guest}`), a));
}

/**
 * May these first bytes be sent again after a reset, when nothing came back? A page or file being
 * asked for, or the start of an encrypted connection. Never a POST: the app could have done it already.
 */
export const repeatable = (bytes) => bytes.length === 0 || (bytes[0] === 0x16 && bytes[1] === 3) || /^(GET|HEAD|OPTIONS) /.test(bytes.subarray(0, 8).toString('latin1'));

/** Pass one visitor's connection on. `connect` gives a connected socket, or null when that failed. */
async function pass(client, connect) {
  let kept = []; // what was sent so far; null once it can't be sent again
  let size = 0;
  let ended = false;
  let answered = false;
  let up = null;
  client.setNoDelay(true);
  client.on('data', (d) => {
    if (kept && (size += d.length) <= KEEP) kept.push(d);
    else kept = null;
    if (!up.write(d)) client.pause();
  });
  client.on('end', () => { ended = true; up?.end(); });
  client.on('drain', () => up?.resume());
  client.on('error', () => {}); // 'close' follows
  client.on('close', () => up?.destroy());
  client.pause(); // until there's something to pass it on to

  for (let i = 0; ; i++) {
    const next = await connect();
    if (client.destroyed) return next?.destroy();
    if (next) {
      const again = await new Promise((resolve) => {
        up = next;
        up.setNoDelay(true);
        up.on('data', (d) => {
          answered = true;
          kept = null;
          if (!client.write(d)) up.pause();
        });
        up.on('drain', () => client.resume());
        up.on('end', () => client.end());
        let failed = false;
        up.on('error', () => { failed = true; });
        up.on('close', () => {
          client.pause();
          resolve(failed && !answered && !!kept && repeatable(Buffer.concat(kept)));
        });
        for (const d of kept) up.write(d);
        up.resume();
        if (ended) up.end();
        client.resume();
      });
      if (!again) {
        // everything was passed on, or the connection broke
        if (client.writableEnded) client.resume();
        else client.resetAndDestroy();
        return;
      }
    }
    if (client.destroyed || i >= WAITS.length) return client.destroy();
    await sleep(WAITS[i]);
  }
}

/** Listen on `port` and pass connections on to 127.0.0.1:`inner`. */
export function openFront({ port, inner }) {
  let last = Promise.resolve();
  const connectNow = () => new Promise((resolve) => {
    const s = net.connect({ port: inner, host: '127.0.0.1', allowHalfOpen: true });
    const done = (r) => { clearTimeout(timer); s.off('error', fail); resolve(r); };
    const fail = () => { s.destroy(); done(null); };
    const timer = setTimeout(fail, 10_000);
    s.once('error', fail);
    s.once('connect', () => { s.pause(); done(s); });
  });
  // one at a time, with a moment for QEMU to take it
  const connect = () => {
    const mine = last.then(connectNow);
    last = mine.then(() => sleep(2));
    return mine;
  };
  const clients = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    pass(client, connect).catch(() => client.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(Object.assign(new Error(e.code === 'EADDRINUSE' ? `Port ${port} is used by another program or VM. Choose another port under Forwarded ports.` : `Port ${port} couldn't be opened: ${e.message}`), { status: 409 })));
    server.listen({ port, host: '0.0.0.0', backlog: 511 }, () => {
      server.on('error', (e) => console.error(`forwarded port ${port}:`, e.message));
      server.unref(); // the runner's HTTP server keeps it running
      resolve({ close: () => { server.close(); for (const c of clients) c.destroy(); } });
    });
  });
}

// ---------- the fronts of running VMs ----------
const open = new Map(); // VM id -> { list, fronts, starting }
let timer = null;
const running = (id) => vmProcessAlive(paths(id).pid, id);

export function closeFronts(id) {
  const o = open.get(id);
  open.delete(id);
  for (const f of o?.fronts || []) f.close();
}

/** Close those of VMs that ended. */
export function sweepFronts() {
  for (const [id, o] of open) if (!o.starting && !running(id)) closeFronts(id);
  if (!open.size) { clearInterval(timer); timer = null; }
}

/** Open a VM's fronts, just before QEMU starts. Call frontsReady() once it runs, or closeFronts() when it didn't start. */
export async function openFronts(id, list) {
  closeFronts(id);
  sweepFronts(); // the port may be one of a VM that has only just ended
  if (!list.length) return;
  const o = { list, fronts: [], starting: true };
  open.set(id, o);
  try {
    for (const f of list) o.fronts.push(await openFront(f));
  } catch (e) {
    closeFronts(id);
    throw e;
  }
  timer ||= setInterval(sweepFronts, 2000).unref();
}
/** One more port of a VM that runs already. */
export async function addFront(id, f) {
  sweepFronts();
  const o = open.get(id) || { list: [], fronts: [], starting: false };
  const front = await openFront(f);
  o.list.push(f);
  o.fronts.push(front);
  open.set(id, o);
  timer ||= setInterval(sweepFronts, 2000).unref();
}
export function dropFront(id, port) {
  const o = open.get(id);
  const i = o ? o.list.findIndex((f) => f.port === port) : -1;
  if (i < 0) return;
  o.fronts[i].close();
  o.fronts.splice(i, 1);
  o.list.splice(i, 1);
}
export const frontsReady = (id) => { const o = open.get(id); if (o) o.starting = false; };

/** Runner restarted: open the fronts of the VMs that kept running (from their net.json). */
export async function restoreFronts(ids) {
  for (const id of ids) {
    if (!running(id)) continue;
    let list = [];
    try { list = JSON.parse(fs.readFileSync(paths(id).net, 'utf8')).fronts || []; } catch {}
    list = list.filter((f) => validPort(f.port) && validPort(f.inner));
    if (!list.length) continue;
    await openFronts(id, list).then(() => frontsReady(id)).catch((e) => console.error(`VM ${id}, forwarded ports:`, e.message));
  }
}
