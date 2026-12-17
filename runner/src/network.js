// Bridged networking: VMs get their own address on the LAN.
//  macOS: socket_vmnet (https://github.com/lima-vm/socket_vmnet) running as root, so QEMU itself
//         stays unprivileged. Set up with runner/scripts/enable-bridged-macos.sh.
//  Linux: an existing bridge (e.g. br0) through qemu-bridge-helper.
// It also discovers VM IP addresses (guest agent first, then the host's ARP table).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { which, run } from './util.js';

const VMNET_DIRS = ['/var/run', '/opt/homebrew/var/run', '/usr/local/var/run'];
const VMNET_CLIENTS = ['/opt/socket_vmnet/bin/socket_vmnet_client', '/opt/homebrew/opt/socket_vmnet/bin/socket_vmnet_client',
  '/usr/local/opt/socket_vmnet/bin/socket_vmnet_client'];
const BRIDGE_HELPERS = ['/usr/lib/qemu/qemu-bridge-helper', '/usr/libexec/qemu-bridge-helper', '/opt/homebrew/libexec/qemu-bridge-helper'];

/** Stable, locally-administered MAC address per VM (QEMU's 52:54:00 prefix). */
export function macFor(id) {
  const h = crypto.createHash('sha1').update(String(id)).digest();
  return ['52', '54', '00', ...[h[0], h[1], h[2]].map((b) => b.toString(16).padStart(2, '0'))].join(':');
}

function vmnetSockets() {
  const out = {};
  for (const dir of VMNET_DIRS) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const m = n.match(/^socket_vmnet\.bridged\.([\w.-]+)$/);
      if (m && !out[m[1]]) out[m[1]] = path.join(dir, n);
    }
  }
  return out;
}

function linuxBridges() {
  try {
    return fs.readdirSync('/sys/class/net').filter((n) => fs.existsSync(`/sys/class/net/${n}/bridge`));
  } catch {
    return [];
  }
}

export function bridgedInfo() {
  if (process.platform === 'darwin') {
    const socks = vmnetSockets();
    const client = VMNET_CLIENTS.find((p) => fs.existsSync(p));
    const ifaces = Object.keys(socks);
    return {
      available: !!client && ifaces.length > 0,
      interfaces: ifaces,
      // Tart (macOS guests) bridges natively without socket_vmnet
      tartInterfaces: physicalInterfaces(),
      hint: !client || !ifaces.length ? 'Run ./runner/scripts/enable-bridged-macos.sh once (asks for your password)' : null,
    };
  }
  const bridges = linuxBridges();
  const helper = BRIDGE_HELPERS.find((p) => fs.existsSync(p));
  return {
    available: bridges.length > 0 && !!helper,
    interfaces: bridges,
    tartInterfaces: [],
    hint: !bridges.length ? 'Create a Linux bridge (e.g. br0) that contains your LAN interface' : !helper ? 'qemu-bridge-helper not found' : null,
  };
}

function physicalInterfaces() {
  return Object.entries(os.networkInterfaces())
    .filter(([n, addrs]) => /^(en|eth|wl)/.test(n) && addrs.some((a) => a.family === 'IPv4' && !a.internal))
    .map(([n]) => n);
}

/**
 * QEMU networking for a VM. Returns { netdev, wrap } where wrap (macOS bridged)
 * is a command prefix that hands QEMU a connected socket as fd 3.
 */
export function qemuNetwork(spec, forwards) {
  const mode = spec.network?.mode === 'bridged' ? 'bridged' : 'nat';
  if (mode === 'nat') return { netdev: `user,id=net0${forwards}`, wrap: null };
  const info = bridgedInfo();
  const iface = spec.network.iface || info.interfaces[0];
  if (!info.available || !info.interfaces.includes(iface)) {
    throw new Error(`Bridged networking on "${iface || '?'}" is not set up on this host. ${info.hint || ''}`.trim());
  }
  if (process.platform === 'darwin') {
    const client = VMNET_CLIENTS.find((p) => fs.existsSync(p));
    return { netdev: 'socket,id=net0,fd=3', wrap: [client, vmnetSockets()[iface]] };
  }
  return { netdev: `bridge,id=net0,br=${iface}`, wrap: null };
}

// ---------- IP discovery ----------
const normMac = (m) => m.toLowerCase().split(':').map((x) => x.padStart(2, '0')).join(':');
let arpCache = { at: 0, table: new Map() };

/** macOS `arp -an` lines look like "? (192.168.1.57) at 52:54:0:ab:cd:e on en0 ifscope [ethernet]" (zeros stripped). */
export function parseArpDarwin(text) {
  return [...text.matchAll(/\(([\d.]+)\) at ([0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5}) /gi)].map((m) => [normMac(m[2]), m[1]]);
}
let lastSweep = 0;

async function arpTable() {
  if (Date.now() - arpCache.at < 3000) return arpCache.table;
  const table = new Map();
  try {
    if (process.platform === 'linux') {
      for (const line of fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length >= 4 && f[3] !== '00:00:00:00:00:00') table.set(normMac(f[3]), f[0]);
      }
    } else {
      const { stdout } = await run('arp', ['-an']);
      for (const [mac, ip] of parseArpDarwin(stdout)) table.set(mac, ip);
    }
  } catch {}
  arpCache = { at: Date.now(), table };
  return table;
}

/** Nudge every address on the bridged subnet so the kernel learns their MACs (cheap: one UDP packet each). */
function sweep(ifaceNames) {
  if (Date.now() - lastSweep < 60_000) return;
  lastSweep = Date.now();
  const all = os.networkInterfaces();
  const sock = dgram.createSocket('udp4');
  sock.on('error', () => {});
  for (const name of ifaceNames) {
    for (const a of all[name] || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const bits = a.cidr ? parseInt(a.cidr.split('/')[1], 10) : 24;
      if (bits < 22) continue; // don't sweep huge networks
      const ip = a.address.split('.').reduce((x, o) => (x << 8) + Number(o), 0) >>> 0;
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      const base = (ip & mask) >>> 0;
      const count = 2 ** (32 - bits);
      for (let i = 1; i < count - 1; i++) {
        const t = (base + i) >>> 0;
        if (t === ip) continue;
        const addr = [t >>> 24, (t >>> 16) & 255, (t >>> 8) & 255, t & 255].join('.');
        sock.send(Buffer.alloc(1), 9, addr, () => {});
      }
    }
  }
  setTimeout(() => sock.close(), 3000);
}

/** Ask the QEMU guest agent (if installed in the guest) for its addresses. */
function guestAgentIp(qgaSock, mac) {
  return new Promise((resolve) => {
    if (!fs.existsSync(qgaSock)) return resolve(null);
    const s = net.connect(qgaSock);
    let buf = '';
    const done = (v) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(null), 1500);
    s.on('error', () => done(null));
    s.on('connect', () => s.write(JSON.stringify({ execute: 'guest-network-get-interfaces' }) + '\n'));
    s.on('data', (d) => {
      buf += d;
      const line = buf.split('\n').find((l) => l.includes('"return"'));
      if (!line) return;
      try {
        const ifs = JSON.parse(line).return || [];
        const nic = ifs.find((i) => i['hardware-address'] && normMac(i['hardware-address']) === mac) || ifs.find((i) => i.name !== 'lo');
        const ip = nic?.['ip-addresses']?.find((a) => a['ip-address-type'] === 'ipv4')?.['ip-address'];
        done(ip || null);
      } catch {
        done(null);
      }
    });
  });
}

const ipCache = new Map(); // id -> { ip, at, busy }

/** Best-effort LAN IP of a bridged VM. Returns the cached value and refreshes in the background. */
export function bridgedIp(id, { qgaSock, iface } = {}) {
  const c = ipCache.get(id) || { ip: null, at: 0, busy: false };
  ipCache.set(id, c);
  if (!c.busy && Date.now() - c.at > (c.ip ? 30_000 : 5_000)) {
    c.busy = true;
    (async () => {
      const mac = macFor(id);
      let ip = qgaSock ? await guestAgentIp(qgaSock, mac) : null;
      if (!ip) {
        ip = (await arpTable()).get(mac) || null;
        if (!ip) sweep(iface ? [iface] : physicalInterfaces());
      }
      Object.assign(c, { ip, at: Date.now(), busy: false });
    })().catch(() => Object.assign(c, { at: Date.now(), busy: false }));
  }
  return c.ip;
}

export function forgetIp(id) {
  ipCache.delete(id);
}

export { which };
