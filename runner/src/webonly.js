// The only way out for a sandbox run that was given internet: web pages and downloads, never
// the Mac or the home network.
//
// The VM's network card is cut off (QEMU's restrict=on). One address inside it, 10.0.2.100:3128,
// leads to the small web proxy below, on a socket file in the VM's folder. The proxy looks each
// name up itself, refuses every address that isn't on the public internet, and connects to the
// very address it checked, so a name that changes its answer in between gains nothing.
// Programs find it through the usual settings (http_proxy and so on, see SETUP).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import dns from 'node:dns/promises';
import { which, err } from './util.js';

const AT = '10.0.2.100:3128';
const PORTS = [80, 443];
const MAX_CONNECTIONS = 200;
const IDLE_MS = 5 * 60_000;

const closed = new net.BlockList();
for (const [a, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) closed.addSubnet(a, bits, 'ipv4');
// IPv6: these carry an IPv4 address inside, or are examples
for (const [a, bits] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]) closed.addSubnet(a, bits, 'ipv6');
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

/** Is this address on the public internet, and not this computer or its own network? */
export function isPublic(address, interfaces = os.networkInterfaces()) {
  const family = net.isIP(address);
  if (!family) return false;
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (family === 6 && !global6.check(address, type)) return false;
  if (closed.check(address, type)) return false;
  // devices at home can have public addresses too, IPv6 ones above all: a provider gives a home up to a /48
  const own = new net.BlockList();
  for (const a of Object.values(interfaces).flat()) {
    if (a.family === 'IPv6') { if (global6.check(a.address, 'ipv6')) own.addSubnet(a.address, 48, 'ipv6'); }
    else own.addSubnet(a.address, Number(a.cidr?.split('/')[1] ?? 32), 'ipv4');
  }
  return !own.check(address, type);
}

const refuse = (message) => err(403, message);

/** The checked address for a host and port. Throws when it isn't a web address on the public internet. */
export async function publicAddress(host, port, lookup = (h) => dns.lookup(h, { all: true })) {
  const name = String(host).replace(/^\[(.*)\]$/, '$1');
  if (!/^[A-Za-z0-9._:-]{1,253}$/.test(name)) throw refuse('not a valid address');
  if (!PORTS.includes(port)) throw refuse(`port ${port} is closed for sandbox runs (only ${PORTS.join(' and ')} are open)`);
  const found = net.isIP(name) ? [{ address: name }] : await lookup(name).catch(() => { throw err(502, 'name not found'); });
  // one address is tried: IPv4 first, because a Mac can have IPv6 addresses without a way out over it
  const open = found.filter((a) => isPublic(a.address));
  const ok = open.find((a) => net.isIPv4(a.address)) || open[0];
  if (!ok) throw refuse('it is on this Mac or a private network');
  return ok.address;
}

/** When one of two joined connections closes, so does the other, after what is still on its way to it: a slow VM is behind with reading. */
export function closeTogether(a, b) {
  a.on('close', () => b.destroySoon());
  b.on('close', () => a.destroySoon());
}

/** Start the proxy on a socket file. `onRefused(text)` hears what was refused. Returns close(). */
export async function openWeb(file, { onRefused = () => {}, lookup } = {}) {
  const told = new Set();
  const failed = (host, port, e) => {
    const what = `${String(host).slice(0, 100)}:${port}: ${e.message}`.replace(/[^\x20-\x7e]/g, '?');
    if (e.status === 403 && told.size < 20 && !told.has(what)) { told.add(what); onRefused(what); }
    return e.status || 502;
  };
  const sockets = new Set();
  const track = (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => s.destroy()); s.setTimeout(IDLE_MS, () => s.destroy()); };

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url); } catch {}
    if (url?.protocol !== 'http:') { res.writeHead(400); return res.end('StackMini sandbox: use this as a web proxy\n'); }
    const port = Number(url.port) || 80;
    try {
      const host = await publicAddress(url.hostname, port, lookup);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/^(proxy-.*|connection|keep-alive|te|trailer|upgrade)$/.test(k)));
      const out = http.request({ host, port, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host, connection: 'close' } }, (answer) => {
        const { connection, 'keep-alive': keep, ...rest } = answer.headers;
        res.writeHead(answer.statusCode, rest);
        answer.on('error', () => res.destroy());
        answer.pipe(res);
      });
      out.on('socket', track);
      out.on('error', () => {
        if (res.headersSent) return res.destroy(); // cut off halfway: the program has to notice
        res.writeHead(502);
        res.end();
      });
      res.on('close', () => out.destroy());
      req.pipe(out);
    } catch (e) {
      res.writeHead(failed(url.hostname, port, e), { 'content-type': 'text/plain' });
      res.end(`StackMini sandbox: ${e.message}\n`);
    }
  });
  server.on('connect', async (req, client, head) => {
    const m = /^(\[[0-9a-fA-F:.]+\]|[^:]+):(\d{1,5})$/.exec(req.url) || [];
    try {
      const host = await publicAddress(m[1] || '', Number(m[2]), lookup);
      if (client.destroyed) return;
      const out = net.connect(Number(m[2]), host);
      track(out);
      out.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) out.write(head);
        out.pipe(client);
        client.pipe(out);
      });
      closeTogether(out, client);
    } catch (e) {
      client.end(`HTTP/1.1 ${failed(m[1] || req.url, m[2] || '?', e)} Refused\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nStackMini sandbox: ${e.message}\n`);
    }
  });
  server.on('connection', track);
  server.maxConnections = MAX_CONNECTIONS;
  fs.rmSync(file, { force: true });
  await new Promise((resolve, reject) => server.once('error', reject).listen(file, resolve));
  fs.chmodSync(file, 0o600);
  return () => {
    for (const s of sockets) s.destroy();
    server.close();
    fs.rmSync(file, { force: true });
  };
}

/** The part of QEMU's network option that leads the VM's 10.0.2.100:3128 to the proxy's socket file. */
export function webForward(file) {
  const nc = which('nc');
  if (!nc) throw new Error('nc (netcat) not found on the host. A sandbox run with internet needs it.');
  if (/['"\\\n]/.test(file)) throw new Error("A sandbox run with internet can't use a data folder with quotes in its name");
  return `,guestfwd=tcp:${AT}-cmd:${nc} -U '${file}'`.replace(/,(?!guestfwd=)/g, ',,');
}

const VARS = { http_proxy: `http://${AT}`, https_proxy: `http://${AT}`, no_proxy: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' };
/** Shell lines that make programs use the proxy. */
export const EXPORTS = Object.entries(VARS).map(([k, v]) => `export ${k}='${v}'${k.endsWith('_proxy') ? ` ${k.toUpperCase()}='${v}'` : ''}; `).join('');
/** Run once in the VM, as root: sudo and apt, which ignore or drop those settings. */
export const SETUP = `mkdir -p /etc/sudoers.d /etc/apt/apt.conf.d
printf 'Defaults env_keep += "http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY NODE_USE_ENV_PROXY"\\n' > /etc/sudoers.d/stackmini-web && chmod 440 /etc/sudoers.d/stackmini-web
printf 'Acquire::http::Proxy "http://${AT}";\\nAcquire::https::Proxy "http://${AT}";\\n' > /etc/apt/apt.conf.d/99stackmini-web`;
