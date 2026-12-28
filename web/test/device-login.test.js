// Signing in with a code from another device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, api, dataDir, cookie } from './web-app.js';

test('sign in with a code: off by default, one use, approved by a signed-in admin only', async () => {
  const anon = (method, url, body, headers = {}) => fetch(BASE + url, { method, headers: { 'content-type': 'application/json', 'x-vmm': '1', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1', ...headers }, body: body ? JSON.stringify(body) : undefined });
  // off: every endpoint is 404, for strangers and for the admin
  assert.equal((await anon('GET', '/api/device-login')).status, 404);
  assert.equal((await anon('POST', '/api/device-login/start', {})).status, 404);
  assert.equal((await api('POST', '/api/device-login/lookup', { code: 'ABCD-EFGH' })).status, 404);
  assert.equal((await (await api('GET', '/api/settings')).json()).deviceLogin, false);
  assert.equal((await api('PUT', '/api/settings', { deviceLogin: true })).status, 200);
  assert.equal((await anon('GET', '/api/device-login')).status, 200);
  // a new device asks for a code
  assert.equal((await anon('POST', '/api/device-login/start', {}, { 'x-vmm': '' })).status, 403, 'CSRF header needed');
  const start = await (await anon('POST', '/api/device-login/start', {})).json();
  assert.match(start.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.ok(start.expiresIn > 290 && start.expiresIn <= 300);
  // knowing the code doesn't let a stranger approve it
  assert.equal((await anon('POST', '/api/device-login/approve', { code: start.code, approve: true })).status, 401);
  // the admin looks it up (any spelling) and sees which device asks
  const look = await (await api('POST', '/api/device-login/lookup', { code: start.code.toLowerCase().replace('-', ' ') })).json();
  assert.equal(look.device, 'Safari on an iPhone');
  assert.ok(look.ip);
  assert.equal((await fetch(`${BASE}/api/device-login/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ code: start.code, approve: true }) })).status, 403, 'CSRF header needed to approve');
  assert.equal((await api('POST', '/api/device-login/approve', { code: start.code, approve: true })).status, 200);
  // the waiting device gets a session that works
  const p = await anon('POST', '/api/device-login/poll', { poll: start.poll });
  assert.equal((await p.json()).state, 'approved');
  const session = p.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { cookie: session } })).status, 200);
  // single use
  assert.equal((await (await anon('POST', '/api/device-login/poll', { poll: start.poll })).json()).state, 'expired');
  assert.equal((await api('POST', '/api/device-login/lookup', { code: start.code })).status, 404);
  // a device that is still waiting gets its answer a second after the approval, not with the next question
  const s3 = await (await anon('POST', '/api/device-login/start', {})).json();
  const waiting = anon('POST', '/api/device-login/poll', { poll: s3.poll }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 1300));
  await api('POST', '/api/device-login/approve', { code: s3.code, approve: true });
  assert.equal((await waiting).state, 'approved');
  // deny
  const s2 = await (await anon('POST', '/api/device-login/start', {})).json();
  assert.equal((await api('POST', '/api/device-login/approve', { code: s2.code, approve: false })).status, 200);
  const d = await anon('POST', '/api/device-login/poll', { poll: s2.poll });
  assert.equal((await d.json()).state, 'denied');
  assert.equal(d.headers.get('set-cookie'), null);
  // audited, without the code
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, /device-code-create/);
  assert.match(log, /device-code-approve/);
  assert.match(log, /device-code-deny/);
  assert.ok(!log.includes(start.code) && !log.includes(start.code.replace('-', '')), 'codes never reach the log');
  // creating codes is rate-limited
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) limited = (await anon('POST', '/api/device-login/start', {})).status === 429;
  assert.ok(limited);
  assert.equal((await api('PUT', '/api/settings', { deviceLogin: false })).status, 200);
  assert.equal((await anon('GET', '/api/device-login')).status, 404);
});

test('sign-in codes: no look-alike characters, expire after 5 minutes, stored only as hashes', async () => {
  const { DeviceCodes, newCode, normalizeCode, ALPHABET } = await import('../src/devicelogin.js');
  for (const ch of '0O1IL') assert.ok(!ALPHABET.includes(ch));
  for (let i = 0; i < 200; i++) assert.ok(normalizeCode(newCode()));
  assert.equal(normalizeCode('abcd-efg'), null);
  assert.equal(normalizeCode('ABCD-EFG0'), null);
  let t = 1000;
  const expired = [];
  const dc = new DeviceCodes({ now: () => t, onExpire: (e) => expired.push(e) });
  const c = dc.create({ ip: '10.0.0.2', ua: 'Mozilla/5.0 (Macintosh) Firefox/140.0' });
  assert.equal(dc.find(c.code).device, 'Firefox on a Mac');
  assert.ok(!JSON.stringify([...dc.byCode.values()]).includes(c.code.replace('-', '')), 'only hashes are kept');
  assert.ok(!JSON.stringify([...dc.byCode.values()]).includes(c.poll));
  t += 5 * 60 * 1000;
  assert.equal(dc.find(c.code), null);
  assert.equal(expired.length, 1);
  assert.equal(dc.status(c.poll), 'expired');
});
