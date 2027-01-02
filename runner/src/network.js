// Bridged networking: VMs get their own address on the LAN.
//  macOS: socket_vmnet (https://github.com/lima-vm/socket_vmnet) running as root, so QEMU itself
//         stays unprivileged. Set up with runner/scripts/enable-bridged-macos.sh.
// It also discovers VM IP addresses (guest agent first, then the host's ARP table).
import fs from 'node:fs';
import { withAgent } from './guestagent.js';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import net from 'node:net';
import crypto from 'node:crypto';
import { which, run } from './util.js';
import { webForward } from './webonly.js';

const VMNET_DIRS = ['/var/run', '/opt/homebrew/var/run', '/usr/local/var/run'];
const VMNET_CLIENTS = ['/opt/socket_vmnet/bin/socket_vmnet_client', '/opt/homebrew/opt/socket_vmnet/bin/socket_vmnet_client',
  '/usr/local/opt/socket_vmnet/bin/socket_vmnet_client'];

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

/** Which of these TCP ports another program on this computer already has. */
export async function busyPorts(ports) {
  const free = (port, host) => new Promise((resolve) => {
    // no IPv6 here is not a taken port
    const s = net.createServer().once('error', (e) => resolve(e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL')).listen({ port, host, ipv6Only: true }, () => s.close(() => resolve(true)));
  });
  const busy = [];
  for (const p of ports) if (!(await free(p, '0.0.0.0') && await free(p, '127.0.0.1') && await free(p, '::'))) busy.push(p);
  return busy;
}

export function bridgedInfo() {
  if (process.platform !== 'darwin') return { available: false, interfaces: [], tartInterfaces: [], hint: 'Bridged networking needs a Mac' };
  const socks = vmnetSockets();
  const client = VMNET_CLIENTS.find((p) => fs.existsSync(p));
  const ifaces = Object.keys(socks);
  return {
    available: !!client && ifaces.length > 0,
    interfaces: ifaces,
    // Tart (macOS guests) bridges natively without socket_vmnet
    tartInterfaces: physicalInterfaces(),
    hint: !client ? 'Run ./runner/scripts/enable-bridged-macos.sh once (asks for your password)'
      : !ifaces.length ? "The bridging service isn't ready. Check that the Mac is connected to your network and wait a minute; if that doesn't help, run ./runner/scripts/enable-bridged-macos.sh again" : null,
  };
}

function physicalInterfaces() {
  return Object.entries(os.networkInterfaces())
    .filter(([n, addrs]) => /^(en|eth|wl)/.test(n) && addrs.some((a) => a.family === 'IPv4' && !a.internal))
    .map(([n]) => n);
}

/** The interface for "Automatic": en0 when it has an address, else the first one that does (Wi-Fi, when no cable is in). */
export function autoInterface(ifaces = os.networkInterfaces()) {
  const up = Object.entries(ifaces)
    .filter(([n, addrs]) => /^en\d/.test(n) && addrs.some((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))) // 169.254: nothing gave it an address
    .map(([n]) => n);
  return up.includes('en0') ? 'en0' : up[0] || 'en0';
}

/**
 * QEMU networking for a VM. Returns { netdev, wrap } where wrap (macOS bridged)
 * is a command prefix that hands QEMU a connected socket as fd 3.
 */
export function qemuNetwork(spec, forwards) {
  return netdevFor(spec.network, 'net0', forwards, spec.id);
}

/** The netdev for one network card (net0 is the first; forwards, and a network of its own, only apply to NAT). */
export function netdevFor(net, id, forwards = '', vmId = '') {
  const want = net?.mode;
  if (want === 'none') return { netdev: null, wrap: null };
  if (want === 'internal') {
    const hub = internalPorts(net?.name, vmId, id);
    return { netdev: internalNetdev(net?.name, id, vmId), wrap: null, hub };
  }
  const mode = want === 'bridged' ? 'bridged' : 'nat';
  // restrict=on: the VM can't reach the host or the internet (sandbox runs without internet)
  // webSocket: ... except web pages, through the runner's proxy (sandbox runs with internet)
  if (mode === 'nat') return { netdev: `user,id=${id}${net?.restrict ? `,restrict=on${net.webSocket ? webForward(net.webSocket) : ''}` : ''}${forwards}`, wrap: null };
  const info = bridgedInfo();
  const iface = net.iface || info.interfaces[0];
  if (!info.available || !info.interfaces.includes(iface)) {
    throw new Error(`Bridged networking on "${iface || '?'}" is not set up on this host. ${info.hint || ''}`.trim());
  }
  // socket_vmnet hands QEMU one connected socket as fd 3, so a VM has at most one bridged card
  const client = VMNET_CLIENTS.find((p) => fs.existsSync(p));
  return { netdev: `socket,id=${id},fd=3`, wrap: [client, vmnetSockets()[iface]] };
}

/**
 * Internal network (VirtualBox "Internal network", VMware "LAN segment"): VMs that use the same
 * network name can reach each other and nothing else. There's no DHCP server: give the VMs static
 * addresses (e.g. 10.10.0.1/24, 10.10.0.2/24…), or run one in a VM.
 *
 * Each network card sends its Ethernet frames as UDP datagrams on the host's loopback to a small
 * hub in the runner (one per network name), which passes them on to the other cards on that
 * network. QEMU's multicast mode can't be used: on macOS a socket bound to a multicast group
 * can't send (EADDRNOTAVAIL), so VMs never heard each other. No root and no host interface needed.
 */
const portOf = (text, base) => base + (crypto.createHash('sha1').update(text).digest().readUInt16BE(0) % 20000);
/** { port: the network's hub, peer: this card's own port } */
export function internalPorts(name, vmId = '', id = 'net0') {
  return { port: portOf(`vmm-intnet:${String(name || 'intnet')}`, 20000), peer: portOf(`vmm-intnet-card:${vmId}:${id}`, 40000) };
}
export function internalNetdev(name, id = 'net0', vmId = '') {
  const { port, peer } = internalPorts(name, vmId, id);
  return `dgram,id=${id},local.type=inet,local.host=127.0.0.1,local.port=${peer},remote.type=inet,remote.host=127.0.0.1,remote.port=${port}`;
}

const hubs = new Map(); // hub port -> { sock, peers: Set<port> }
/** Start the hub for an internal network (if it isn't running) and add a card to it. */
export function internalHub({ port, peer }) {
  let hub = hubs.get(port);
  if (!hub) {
    const sock = dgram.createSocket('udp4');
    hub = { sock, peers: new Set(), ready: null };
    hubs.set(port, hub);
    // a frame from one card goes to every other card on the network (a hub, not a switch)
    sock.on('message', (msg, from) => {
      // only the cards StackMini put on this network: any program on the Mac, and any VM with NAT
      // (through 10.0.2.2), can send to this port too
      if (from.address !== '127.0.0.1' || !hub.peers.has(from.port)) return;
      for (const p of hub.peers) if (p !== from.port) sock.send(msg, p, '127.0.0.1', () => {});
    });
    hub.ready = new Promise((resolve, reject) => {
      sock.on('error', (e) => {
        console.error(`internal network hub on port ${port}:`, e.message);
        hubs.delete(port);
        try { sock.close(); } catch {}
        reject(new Error(`The internal network couldn't start (port ${port}: ${e.message})`)); // no effect once it is ready
      });
      sock.bind(port, '127.0.0.1', resolve);
    });
    sock.unref(); // the runner's HTTP server keeps it running
  }
  if (peer) hub.peers.add(peer);
  return hub.ready;
}
/**
 * Takes a VM's cards off every internal network, before it starts again or when it's deleted. QEMU takes frames
 * from anyone, so a VM that was put on another network would go on hearing what is said on the one from before.
 */
export function leaveInternalNetworks(vmId) {
  const cards = ['net0', 'net1', 'net2', 'net3'].map((id) => internalPorts('', vmId, id).peer);
  for (const hub of hubs.values()) for (const c of cards) hub.peers.delete(c);
}
export function internalHubs() {
  return [...hubs].map(([port, h]) => ({ port, peers: [...h.peers] }));
}
/** Runner restarted: start the hubs again for running VMs' internal network cards (read from their QEMU command lines). */
export function restoreInternalHubs(commandLines) {
  for (const cmd of commandLines) {
    for (const m of String(cmd).matchAll(/local\.port=(\d+),remote\.type=inet,remote\.host=127\.0\.0\.1,remote\.port=(\d+)/g)) {
      internalHub({ port: Number(m[2]), peer: Number(m[1]) }).catch(() => {}); // already in the log
    }
  }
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
    const { stdout } = await run('arp', ['-an']);
    for (const [mac, ip] of parseArpDarwin(stdout)) table.set(mac, ip);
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

/**
 * The VM's address on the network, from what its guest agent lists: that of the card with this MAC (a bridge or bond
 * in the VM has the same one). Not 127.x, nor 169.254.x, which a system gives itself until the router answers.
 */
export function agentAddress(ifs, mac) {
  const usable = (i) => i['ip-addresses']?.find((x) => x['ip-address-type'] === 'ipv4' && !/^(127|169\.254)\./.test(x['ip-address']))?.['ip-address'];
  const mine = ifs.filter((i) => i['hardware-address'] && normMac(i['hardware-address']) === mac);
  return (mine.length ? mine : ifs).map(usable).find(Boolean) || null;
}

/** Ask the QEMU guest agent (if installed in the guest) for its addresses. */
async function guestAgentIp(qgaSock, mac) {
  try {
    const ifs = await withAgent(qgaSock, (a) => a.cmd('guest-network-get-interfaces', null, 3000), { syncTimeout: 1500 });
    return agentAddress(ifs, mac);
  } catch {
    return null;
  }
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
