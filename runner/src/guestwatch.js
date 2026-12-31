// How full the drives inside a running VM are, and how much it sends and receives, asked through
// the guest agent. Like guestmem.js: in the background, now and then, never while the agent is busy.
import { withAgent, agentBusy } from './guestagent.js';

const SPACE_MS = 5 * 60_000;
const NET_MS = 55_000; // the usage history asks once a minute
const RETRY_MS = 2 * 60_000; // no agent (yet)
const KEEP_SPACE_MS = 20 * 60_000; // an older answer isn't shown
const KEEP_NET_MS = 3 * 60_000;
const GB = 1024 ** 3;
const MIN_BYTES = 2 * GB; // boot and recovery partitions are small and often full
const NOT_DRIVES = /^(squashfs|iso9660|udf|cdfs|erofs|overlay|tmpfs)$/i;

/** guest-get-fsinfo -> [{ mount, totalBytes, freeBytes, low }], each drive once, fullest first */
export function parseSpace(list) {
  const drives = new Map();
  for (const f of Array.isArray(list) ? list : []) {
    const total = Number(f?.['total-bytes']);
    const used = Number(f?.['used-bytes']);
    if (!(total >= MIN_BYTES) || !(used >= 0) || used > total || NOT_DRIVES.test(f.type || '')) continue;
    const d = { mount: String(f.mountpoint || '').slice(0, 100), totalBytes: total, freeBytes: total - used };
    d.low = d.freeBytes < total * 0.1 && d.freeBytes < 10 * GB;
    // Linux lists a drive for every folder it is mounted on; the shortest one says it best
    const key = `${f.name}:${total}`;
    if (!drives.has(key) || d.mount.length < drives.get(key).mount.length) drives.set(key, d);
  }
  return [...drives.values()].sort((a, b) => a.freeBytes / a.totalBytes - b.freeBytes / b.totalBytes).slice(0, 12);
}

/** guest-network-get-interfaces -> bytes { rx, tx } of the VM's own network cards, or null */
export function parseTraffic(list) {
  const cards = new Map();
  for (const i of Array.isArray(list) ? list : []) {
    const mac = String(i?.['hardware-address'] || '').toLowerCase();
    const s = i?.statistics;
    // StackMini's cards start with 52:54:00, and so do the bridges libvirt makes inside a VM
    if (!mac.startsWith('52:54:00:') || /^(virbr|vnet)/.test(i.name || '') || !s) continue;
    const [rx, tx] = [Number(s['rx-bytes']), Number(s['tx-bytes'])];
    if (!(rx >= 0) || !(tx >= 0)) continue;
    // a bridge or VLAN on top of a card has the card's address and counts the same bytes again
    const c = cards.get(mac) || { rx: 0, tx: 0 };
    cards.set(mac, { rx: Math.max(c.rx, rx), tx: Math.max(c.tx, tx) });
  }
  if (!cards.size) return null;
  return [...cards.values()].reduce((a, c) => ({ rx: a.rx + c.rx, tx: a.tx + c.tx }));
}

/** Two counts -> bytes per second, or null when the counters started again. */
export function rateOf(before, now) {
  const sec = (now.at - before.at) / 1000;
  if (!(sec > 0) || now.rx < before.rx || now.tx < before.tx) return null;
  return { rxBps: Math.round((now.rx - before.rx) / sec), txBps: Math.round((now.tx - before.tx) / sec) };
}

const samples = new Map(); // agent socket -> { pid, space, spaceAt, nextSpace, count, rate, nextNet, asking }

async function ask(sock, s, wantSpace, wantNet) {
  const later = Date.now() + RETRY_MS;
  // before asking: an agent that never answers isn't asked again at once
  if (wantSpace) s.nextSpace = later;
  if (wantNet) s.nextNet = later;
  await withAgent(sock, async (a) => {
    if (wantNet) {
      const n = parseTraffic(await a.cmd('guest-network-get-interfaces', null, 10_000).catch((e) => {
        if (a.closed) throw e;
        return null; // this agent can't say, but it may know the drives
      }));
      const count = n && { ...n, at: Date.now() };
      if (count) {
        s.rate = s.count && count.at - s.count.at < KEEP_NET_MS ? rateOf(s.count, count) : null;
        s.nextNet = count.at + NET_MS;
      }
      s.count = count;
    }
    if (wantSpace) {
      s.space = parseSpace(await a.cmd('guest-get-fsinfo', null, 15_000));
      s.spaceAt = Date.now();
      s.nextSpace = s.spaceAt + SPACE_MS;
    }
  });
}

/** The last answers: { space: [...] or null, net: { rxBps, txBps } or null }. Asks again when it's time. */
export function guestWatch(sock, pid) {
  const now = Date.now();
  let s = samples.get(sock);
  if (!s || s.pid !== pid) samples.set(sock, s = { pid, space: null, spaceAt: 0, nextSpace: 0, count: null, rate: null, nextNet: 0, asking: null });
  const [wantSpace, wantNet] = [now >= s.nextSpace, now >= s.nextNet];
  if ((wantSpace || wantNet) && !s.asking && !agentBusy(sock)) {
    s.asking = ask(sock, s, wantSpace, wantNet).catch(() => {}).finally(() => { s.asking = null; });
  }
  return {
    space: s.space && now - s.spaceAt < KEEP_SPACE_MS ? s.space : null,
    net: s.rate && s.count && now - s.count.at < KEEP_NET_MS ? s.rate : null,
  };
}
