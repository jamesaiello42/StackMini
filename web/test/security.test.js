// Login limit, HTTPS and the listen address. Each server here is separate from api.test.js,
// so a lockout can't affect the other tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LoginLimiter, minutesText, certNames, tlsOptions } from '../src/security.js';
import { inlineScriptHashes, contentSecurityPolicy } from '../src/csp.js';
import { sha512crypt, isSha512Crypt } from '../src/sha512crypt.js';
import net from 'node:net';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('LoginLimiter: 5 wrong passwords lock that address, longer each time, capped', () => {
  let t = 0;
  const l = new LoginLimiter({ now: () => t });
  for (let i = 0; i < 4; i++) assert.equal(l.fail('a'), 0);
  assert.equal(l.retryAfter('a'), null, 'four mistakes are fine');
  assert.equal(l.fail('a'), 60e3, 'the fifth locks for a minute');
  assert.equal(l.retryAfter('a'), 60e3);
  assert.equal(l.retryAfter('b'), null, 'other addresses are unaffected');
  t += 60e3;
  assert.equal(l.retryAfter('a'), null, 'the lock expires');
  assert.equal(l.fail('a'), 120e3, 'another mistake doubles the lock');
  t = 1e9;
  for (let i = 0; i < 20; i++) l.fail('c');
  assert.equal(l.retryAfter('c'), 15 * 60e3, 'capped at 15 minutes');
  l.succeed('c');
  assert.equal(l.retryAfter('c'), null, 'a correct password clears it');
  t += 16 * 60e3;
  assert.equal(l.fail('a'), 0, 'old mistakes are forgotten after the window');
});

test('LoginLimiter: a flood from many addresses locks logins for everyone', () => {
  let t = 0;
  const l = new LoginLimiter({ now: () => t, globalMax: 10 });
  for (let i = 0; i < 10; i++) l.fail(`10.0.0.${i}`);
  assert.equal(l.retryAfter('10.9.9.9'), 15 * 60e3);
  assert.equal(minutesText(1), 'a minute');
  assert.equal(minutesText(90e3), '2 minutes');
});

test('certNames: adds valid names, refuses junk', () => {
  assert.deepEqual(certNames(' my-mac.local, 192.168.1.20 ,,'), ['localhost', '127.0.0.1', '::1', 'my-mac.local', '192.168.1.20']);
  assert.throws(() => certNames('bad name'), /TLS_HOSTNAMES/);
  assert.throws(() => certNames('a/../b'), /TLS_HOSTNAMES/);
});

test('tlsOptions: off by default; self-signed cert is made once, reused, and remade when names change', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-tls-'));
  try {
    assert.equal(tlsOptions({ dataDir: dir, https: undefined, certFile: '', keyFile: '' }), null);
    assert.equal(tlsOptions({ dataDir: dir, https: 'off', certFile: '', keyFile: '' }), null);
    const a = tlsOptions({ dataDir: dir, https: 'on', certFile: '', keyFile: '', hostnames: 'my-mac.local,192.168.1.20' });
    assert.equal(a.source, 'self-signed (new)');
    const x = new crypto.X509Certificate(a.cert);
    assert.match(x.subjectAltName, /DNS:localhost/);
    assert.match(x.subjectAltName, /DNS:my-mac\.local/);
    assert.match(x.subjectAltName, /IP Address:192\.168\.1\.20/);
    assert.ok(x.checkPrivateKey(crypto.createPrivateKey(a.key)));
    assert.equal(fs.statSync(path.join(dir, 'tls', 'key.pem')).mode & 0o777, 0o600, 'the key is private');
    const b = tlsOptions({ dataDir: dir, https: 'on', certFile: '', keyFile: '', hostnames: 'my-mac.local,192.168.1.20' });
    assert.equal(b.source, 'self-signed');
    assert.equal(b.fingerprint, a.fingerprint, 'reused across restarts');
    const c = tlsOptions({ dataDir: dir, https: 'on', certFile: '', keyFile: '', hostnames: 'other.local' });
    assert.notEqual(c.fingerprint, a.fingerprint, 'remade for new names');
    // own certificate files
    const own = tlsOptions({ dataDir: dir, certFile: path.join(dir, 'tls', 'cert.pem'), keyFile: path.join(dir, 'tls', 'key.pem') });
    assert.equal(own.source, 'files');
    assert.throws(() => tlsOptions({ dataDir: dir, certFile: path.join(dir, 'tls', 'cert.pem'), keyFile: '' }), /both/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Start the web server with extra env; resolves once it answers. */
async function startWeb(env, base, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-sec-'))) {
  let log = '';
  const web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, RUNNER_URL: 'http://127.0.0.1:9', RUNNER_TOKEN: 'test-runner-token-123456',
      ADMIN_PASSWORD: 'secret', HTTPS: '', TLS_CERT: '', TLS_KEY: '', LISTEN_HOST: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  web.stdout.on('data', (d) => (log += d));
  web.stderr.on('data', (d) => (log += d));
  for (let i = 0; base && i < 80; i++) {
    try { await get(base + '/'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  return { web, dataDir, log: () => log, stop() { web.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

/** Minimal request helper that also works with a self-signed certificate. */
function get(url, { method = 'GET', body, ca } = {}) {
  if (url.startsWith('http:')) {
    return fetch(url, { method, headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, headers: Object.fromEntries(r.headers), text: await r.text() }));
  }
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, ca, headers: { 'content-type': 'application/json', 'x-vmm': '1' } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

test('web server: wrong passwords get locked out with 429 and Retry-After, even the right one', async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const s = await startWeb({ PORT: String(port) }, base);
  try {
    for (let i = 0; i < 4; i++) assert.equal((await get(base + '/api/login', { method: 'POST', body: { username: 'admin', password: 'x' } })).status, 401);
    assert.equal((await get(base + '/api/login', { method: 'POST', body: { username: 'admin', password: 'x' } })).status, 401, 'the fifth still answers 401');
    const r = await get(base + '/api/login', { method: 'POST', body: { username: 'admin', password: 'secret' } });
    assert.equal(r.status, 429, 'locked: even the right password is refused');
    assert.ok(Number(r.headers['retry-after']) > 0);
    assert.match(r.text, /Too many wrong passwords/);
    assert.match(s.log(), /wrong username or password from .*new logins refused for a minute/);
  } finally {
    s.stop();
  }
});

test('web server: HTTPS=on serves HTTPS with the generated certificate; LISTEN_HOST limits the address', async () => {
  const port = 19500 + Math.floor(Math.random() * 400);
  const base = `https://localhost:${port}`;
  // the CA is the self-signed cert itself, read once the server has made it
  const dataDirProbe = { ca: undefined };
  const s = await startWeb({ PORT: String(port), HTTPS: 'on', TLS_HOSTNAMES: 'test.local', LISTEN_HOST: '127.0.0.1' }, null);
  try {
    // plain HTTP on an HTTPS port fails; wait for the cert file, then connect verifying against it
    const certPath = path.join(s.dataDir, 'tls', 'cert.pem');
    for (let i = 0; i < 50 && !fs.existsSync(certPath); i++) await new Promise((r) => setTimeout(r, 100));
    dataDirProbe.ca = fs.readFileSync(certPath);
    let r;
    for (let i = 0; i < 50; i++) {
      try { r = await get(base + '/api/vms', dataDirProbe); break; } catch { await new Promise((res) => setTimeout(res, 100)); }
    }
    assert.equal(r.status, 401, 'served over verified HTTPS for "localhost"');
    const login = await get(base + '/api/login', { method: 'POST', body: { username: 'admin', password: 'secret' }, ...dataDirProbe });
    assert.equal(login.status, 200);
    assert.match(String(login.headers['set-cookie']), /Secure/i, 'the session cookie is marked Secure');
    assert.match(s.log(), /https:\/\/127\.0\.0\.1:\d+/);
    assert.match(s.log(), /SHA-256 fingerprint [0-9A-F:]{95}/);
    // bound to 127.0.0.1 only: another local address on this machine is refused
    const other = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
    assert.ok(other, 'this test needs a non-loopback address');
    {
      await assert.rejects(get(`https://${other.address}:${port}/`, { ca: dataDirProbe.ca }), /ECONNREFUSED/);
    }
  } finally {
    s.stop();
  }
});

test('CSP: inline scripts are allowed by hash, scripts with src= are not hashed', () => {
  const body = "\n  console.log('hi');\n";
  const want = `'sha256-${crypto.createHash('sha256').update(body).digest('base64')}'`;
  assert.deepEqual(inlineScriptHashes(`<script type="module">${body}</script><script src="/app.js"></script>`), [want]);
  const csp = contentSecurityPolicy([path.join(ROOT, 'public', 'console.html'), path.join(ROOT, 'public', 'index.html')]);
  assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/]{43}='(;|$)/, 'exactly the console page\'s inline script');
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-(inline|eval)/);
  assert.match(csp, /style-src 'self'(;|$)/, 'no inline styles');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
});

test('page markup has no style attributes or <style> blocks (the CSP would block them)', () => {
  for (const f of ['app.js', 'console-tools.js', 'console-touch.js', 'console-resize.js', 'mobile.js', 'rdp.js', 'rdp-phone.js', 'rdp.html', 'qr.js', 'typekeys.js', 'console.html', 'index.html']) {
    const text = fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
    assert.doesNotMatch(text, /<[a-z][^>]*\sstyle\s*=/i, f);
    assert.doesNotMatch(text, /<style\b/i, f);
    assert.doesNotMatch(text, /setAttribute\(\s*['"]style['"]/, f);
  }
});

test('page markup has no inline event handlers (the CSP would block them)', () => {
  for (const f of ['app.js', 'console-tools.js', 'console-touch.js', 'console-resize.js', 'mobile.js', 'rdp.js', 'rdp-phone.js', 'rdp.html', 'console.html', 'index.html']) {
    const text = fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
    assert.doesNotMatch(text, /<[^>]*\son(click|load|error|change|input|submit)\s*=/i, f);
  }
});

/** Send a raw WebSocket upgrade; resolves with the status line. */
function rawUpgrade(port, url, headers) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${url} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
        + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    });
    let data = '';
    sock.on('data', (d) => (data += d));
    sock.on('close', () => resolve(data.split('\r\n')[0]));
    sock.on('error', reject);
  });
}

test('web server: CSP header on pages; junk Origin or cookie on a WebSocket is refused without stopping the server', async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const s = await startWeb({ PORT: String(port) }, base);
  try {
    for (const p of ['/', '/console.html', '/share/' + 'x'.repeat(43)]) {
      const r = await get(base + p);
      assert.match(String(r.headers['content-security-policy']), /script-src 'self' 'sha256-/, p);
    }
    assert.match((await rawUpgrade(port, '/ws/console/abc', { Origin: 'null' })), /401/);
    assert.match((await rawUpgrade(port, '/ws/console/abc', { Cookie: 'vmm_session=%' })), /401/);
    assert.match((await rawUpgrade(port, '/ws/share/' + 'a'.repeat(43), { Origin: '::bad::', Cookie: 'x=%E0' })), /40\d/);
    assert.equal((await get(base + '/api/me')).status, 401, 'the server is still answering');
    assert.equal(s.web.exitCode, null);
  } finally {
    s.stop();
  }
});

test('web server: changing ADMIN_PASSWORD signs out existing sessions', async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-sec-'));
  const me = (cookie) => fetch(base + '/api/me', { headers: { cookie } }).then((r) => r.status);
  let s = await startWeb({ PORT: String(port) }, base, dataDir);
  let cookie;
  try {
    const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret' }) });
    cookie = r.headers.get('set-cookie').split(';')[0];
    assert.equal(await me(cookie), 200);
  } finally {
    s.web.kill();
    await new Promise((r) => s.web.once('exit', r));
  }
  s = await startWeb({ PORT: String(port) }, base, dataDir);
  try {
    assert.equal(await me(cookie), 200, 'same password: still signed in after a restart');
  } finally {
    s.web.kill();
    await new Promise((r) => s.web.once('exit', r));
  }
  s = await startWeb({ PORT: String(port), ADMIN_PASSWORD: 'changed' }, base, dataDir);
  try {
    assert.equal(await me(cookie), 401, 'new password: the old session no longer works');
  } finally {
    s.stop();
  }
});

test('sha512crypt: matches the reference vector and makes random salts', () => {
  assert.equal(sha512crypt('Hello world!', 'saltstring'),
    '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1');
  const a = sha512crypt('pw'), b = sha512crypt('pw');
  assert.ok(isSha512Crypt(a) && isSha512Crypt(b));
  assert.notEqual(a, b, 'a new salt each time');
  assert.equal(sha512crypt('pw', a.split('$')[2]), a);
});

test('web server: a plain guest password saved by an older version is replaced by its hash at start', async () => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-sec-'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: [
    { id: 'old00001', name: 'old', engine: 'qemu', os: 'linux', cloudInit: { username: 'dev', password: 'old plain pw', sshKeys: [] } },
    { id: 'old00002', name: 'keys', engine: 'qemu', os: 'linux', cloudInit: { username: 'dev', sshKeys: ['ssh-ed25519 AAAA x'] } },
  ] }));
  const s = await startWeb({ PORT: String(port) }, base, dataDir);
  try {
    const text = fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8');
    assert.doesNotMatch(text, /old plain pw/);
    const [old, keys] = JSON.parse(text).vms;
    assert.ok(isSha512Crypt(old.cloudInit.passwordHash));
    assert.equal(sha512crypt('old plain pw', old.cloudInit.passwordHash.split('$')[2]), old.cloudInit.passwordHash, 'the same password still works');
    assert.equal(keys.cloudInit.passwordHash, undefined);
  } finally {
    s.stop();
  }
});
