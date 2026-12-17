// Login protection and HTTPS.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { execFileSync } from 'node:child_process';

// ---------- wrong-password limit ----------

/**
 * Slows down password guessing. Per client address: after `maxFails` wrong passwords within
 * `windowMs`, logins from that address are refused for `baseLockMs`, doubling with each
 * further wrong password, up to `maxLockMs`. Across all addresses, `globalMax` wrong
 * passwords within the window lock new logins for `maxLockMs` (guessing from many addresses).
 * People who are already signed in are not affected: only new logins are refused.
 */
export class LoginLimiter {
  constructor({ maxFails = 5, windowMs = 15 * 60e3, baseLockMs = 60e3, maxLockMs = 15 * 60e3, globalMax = 100, now = Date.now } = {}) {
    Object.assign(this, { maxFails, windowMs, baseLockMs, maxLockMs, globalMax, now });
    this.clients = new Map(); // ip -> { fails: [times], lockedUntil }
    this.global = [];
    this.globalLockedUntil = 0;
  }

  /** null if a login may be tried now, else the milliseconds to wait. */
  retryAfter(ip) {
    const t = this.now();
    const wait = Math.max(this.globalLockedUntil, this.clients.get(ip)?.lockedUntil || 0) - t;
    return wait > 0 ? wait : null;
  }

  /** Record a wrong password; returns the lock it caused in ms, or 0. */
  fail(ip) {
    const t = this.now();
    this.prune(t);
    const c = this.clients.get(ip) || { fails: [], lockedUntil: 0 };
    c.fails = c.fails.filter((x) => t - x < this.windowMs);
    c.fails.push(t);
    let lock = 0;
    if (c.fails.length >= this.maxFails) {
      lock = Math.min(this.maxLockMs, this.baseLockMs * 2 ** (c.fails.length - this.maxFails));
      c.lockedUntil = t + lock;
    }
    this.clients.set(ip, c);
    this.global = this.global.filter((x) => t - x < this.windowMs);
    this.global.push(t);
    if (this.global.length >= this.globalMax) {
      this.globalLockedUntil = t + this.maxLockMs;
      lock = Math.max(lock, this.maxLockMs);
    }
    return lock;
  }

  /** A correct password clears that address's record. */
  succeed(ip) {
    this.clients.delete(ip);
  }

  prune(t) {
    if (this.clients.size < 1000) return;
    for (const [ip, c] of this.clients) {
      if (c.lockedUntil < t && !c.fails.some((x) => t - x < this.windowMs)) this.clients.delete(ip);
    }
  }
}

export function minutesText(ms) {
  const m = Math.ceil(ms / 60e3);
  return m <= 1 ? 'a minute' : `${m} minutes`;
}

// ---------- HTTPS ----------

/** Names and addresses for the certificate: localhost plus TLS_HOSTNAMES (comma-separated). */
export function certNames(extra = '') {
  const names = ['localhost', '127.0.0.1', '::1'];
  for (const raw of String(extra).split(',')) {
    const n = raw.trim();
    if (!n) continue;
    if (!net.isIP(n) && !/^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(n)) {
      throw new Error(`TLS_HOSTNAMES: not a host name or IP address: ${n}`);
    }
    if (!names.includes(n)) names.push(n);
  }
  return names;
}

const san = (names) => names.map((n) => (net.isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(',');

/**
 * TLS settings for the web server, or null for plain HTTP.
 *   TLS_CERT + TLS_KEY: your own certificate files (PEM).
 *   HTTPS=on: a self-signed certificate, made once in <data>/tls and remade when the names change.
 */
export function tlsOptions({ dataDir, https = process.env.HTTPS, certFile = process.env.TLS_CERT, keyFile = process.env.TLS_KEY,
  hostnames = process.env.TLS_HOSTNAMES, openssl = 'openssl' } = {}) {
  if (certFile || keyFile) {
    if (!certFile || !keyFile) throw new Error('Set both TLS_CERT and TLS_KEY (or neither)');
    const cert = fs.readFileSync(certFile);
    return { cert, key: fs.readFileSync(keyFile), source: 'files', fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
  }
  if (!/^(on|true|1|yes|self-signed)$/i.test(String(https || ''))) return null;
  const names = certNames(hostnames);
  const dir = path.join(dataDir, 'tls');
  const certPath = path.join(dir, 'cert.pem');
  const keyPath = path.join(dir, 'key.pem');
  const namesPath = path.join(dir, 'names.txt');
  let reuse = false;
  try {
    const x = new crypto.X509Certificate(fs.readFileSync(certPath));
    const fresh = new Date(x.validTo).getTime() - Date.now() > 30 * 86400e3;
    reuse = fresh && fs.readFileSync(namesPath, 'utf8') === names.join(',') && fs.existsSync(keyPath);
  } catch {}
  if (!reuse) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 825 days: the longest validity Apple platforms accept for TLS server certificates
    execFileSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '825', '-subj', '/CN=VM Manager',
      '-addext', `subjectAltName=${san(names)}`, '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'basicConstraints=critical,CA:FALSE'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
    fs.chmodSync(keyPath, 0o600);
    fs.writeFileSync(namesPath, names.join(','));
  }
  const cert = fs.readFileSync(certPath);
  return { cert, key: fs.readFileSync(keyPath), source: reuse ? 'self-signed' : 'self-signed (new)', names,
    fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
}
