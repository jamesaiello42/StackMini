// Share links: what a guest can and can't do with one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WEB_SOURCE, TOKEN, PORT, BASE, running, uploads, bodies, api, waitFor, dataDir, runner } from './web-app.js';

test('share links: store checks time, opens and revoking; only the hash is kept', async () => {
  const { ShareStore } = await import('../src/shares.js');
  let now = Date.parse('2026-06-01T12:00:00Z');
  const file = path.join(dataDir, 'shares-unit.json');
  const store = new ShareStore(file, { now: () => now });
  assert.throws(() => store.create('vm1', { minutes: 0 }), /Duration/);
  assert.throws(() => store.create('vm1', { minutes: 10, perm: 'root' }), /permission/);
  assert.throws(() => store.create('vm1', { minutes: 10, maxOpens: 0 }), /Max opens/);
  const { token, share } = store.create('vm1', { minutes: 30, maxOpens: 2, perm: 'view', label: 'Sam' });
  assert.match(token, /^[\w-]{43}$/);
  assert.equal(share.hash, undefined, 'the public view has no hash');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token), 'the token itself is never written');
  assert.equal(store.check('x'.repeat(43)).error, 'This link is not valid.');
  assert.ok(store.check(token, { open: true }).share);
  assert.ok(store.check(token, { open: true }).share);
  assert.match(store.check(token, { open: true }).error, /as many times/);
  assert.ok(store.check(token).share, 'used up opens still let the open visits continue');
  now += 31 * 60_000;
  assert.equal(store.check(token).error, 'This link has expired.');
  assert.equal(store.newlyExpired().length, 1);
  assert.equal(store.newlyExpired().length, 0, 'reported once');
  const b = store.create('vm2', { minutes: 60 });
  assert.equal(store.active().length, 1);
  store.revoke(b.share.id);
  assert.equal(store.check(b.token).error, 'This link was turned off.');
  assert.equal(new ShareStore(file).list.length, 2, 'kept on disk');
});

test('share links: view-only consoles drop keys, mouse and clipboard; unknown messages end it', async () => {
  const { RfbInputFilter } = await import('../src/shares.js');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([2]), Buffer.alloc(16, 9), Buffer.from([1])]);
  const fbur = Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0]);
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);
  const ptr = Buffer.from([5, 1, 0, 10, 0, 10]);
  const cut = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 3]), Buffer.from('abc')]);
  const qkey = Buffer.from([255, 0, 0, 1, 0, 0, 0, 0x61, 0, 0, 0, 30]);
  const all = Buffer.concat([hand, fbur, key, ptr, cut, qkey, fbur]);
  const view = new RfbInputFilter({ viewOnly: true });
  // fed in odd-sized pieces, as a socket might deliver it
  const out = [];
  for (let i = 0; i < all.length; i += 7) out.push(...view.push(all.subarray(i, i + 7)).pass);
  assert.deepEqual(Buffer.concat(out), Buffer.concat([hand, fbur, fbur]));
  const use = new RfbInputFilter({ viewOnly: false });
  assert.deepEqual(Buffer.concat(use.push(all).pass), all, 'a console link passes everything');
  const odd = new RfbInputFilter({ viewOnly: true });
  const r = odd.push(Buffer.concat([hand, Buffer.from([77, 1, 2, 3])]));
  assert.match(r.error, /unknown VNC message/);
  assert.match(new RfbInputFilter({ viewOnly: true }).push(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([30])])).error, /security type/);
});

test('share links: a guest can\'t make StackMini hold endless data, or send the VM a power message', async () => {
  const { RfbInputFilter } = await import('../src/shares.js');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]);
  const cut = (n) => { const b = Buffer.alloc(8); b[0] = 6; b.writeInt32BE(n, 4); return b; };
  for (const n of [0x7fffffff, -0x80000000, 5 * 1024 ** 2]) {
    assert.match(new RfbInputFilter({ viewOnly: true }).push(Buffer.concat([hand, cut(n)])).error, /too long/);
  }
  // a long paste still arrives whole, and quickly, in however many pieces
  const f = new RfbInputFilter({ viewOnly: false });
  const paste = Buffer.concat([hand, cut(1024 ** 2), Buffer.alloc(1024 ** 2, 'a')]);
  const out = [];
  const started = Date.now();
  for (let i = 0; i < paste.length; i += 16) out.push(...f.push(paste.subarray(i, i + 16)).pass);
  assert.ok(Buffer.concat(out).equals(paste));
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(new RfbInputFilter({ viewOnly: false }).push(Buffer.concat([hand, Buffer.from([250, 0, 1, 2])])).pass.length, 3, 'only the greeting is passed on');
});

test('share links: guest gets one VM only, view-only input never reaches the VM, revoking disconnects', async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const vm = await (await api('POST', '/api/vms', { name: 'share-me', os: 'linux', diskGB: 4 })).json();
  const other = await (await api('POST', '/api/vms', { name: 'not-shared', os: 'linux', diskGB: 4 })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  // the fake runner's console: records what reaches the "VM"
  const got = [];
  const upgrades = [];
  const wss = new WebSocketServer({ noServer: true });
  runner.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    upgrades.push({ url: req.url, auth: req.headers.authorization });
    ws.on('message', (d) => got.push(Buffer.from(d)));
  }));

  assert.equal((await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 0 })).status, 400);
  let r = await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm: 'view', maxOpens: 1, label: 'Sam' });
  assert.equal(r.status, 200);
  const made = await r.json();
  const token = made.path.split('/').pop();
  assert.equal(made.hash, undefined);

  // the API needs the visit cookie the page sets
  assert.equal((await fetch(`${BASE}/api/share/${token}`)).status, 403);
  r = await fetch(`${BASE}/share/${token}`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /initConsoleTools/, 'the share page is the console page, limited by the link');
  const guest = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${BASE}/share/${token}`)).status, 410, 'max opens reached for a new browser');
  assert.equal((await fetch(`${BASE}/share/${token}`, { headers: { cookie: guest } })).status, 200, 'a reload of the same visit is fine');

  const g = (method, url) => fetch(BASE + url, { method, headers: { cookie: guest, 'x-vmm': '1' } });
  r = await g('GET', `/api/share/${token}`);
  const info = await r.json();
  assert.equal(info.name, 'share-me');
  assert.equal(info.perm, 'view');
  assert.equal(info.running, true);
  assert.equal((await g('GET', '/api/vms')).status, 401, 'no access to the rest of StackMini');
  r = await g('GET', `/api/share/${token}/console-size?client=guestclient1`);
  assert.equal(r.status, 200, 'the guest\'s console can ask who sets the screen size');
  assert.equal(typeof (await r.json()).owner, 'boolean');
  assert.equal((await g('POST', `/api/share/${token}/console-size`)).status, 403, 'a view link can\'t take the size over');
  assert.equal((await fetch(`${BASE}/api/share/${token}/console-size`)).status, 403, 'only for a browser that opened the link');
  assert.equal((await g('GET', `/api/vms/${other.id}`)).status, 401);
  assert.equal((await g('POST', `/api/share/${token}/stop`)).status, 403, 'a view link can\'t power off');
  assert.ok(running.has(vm.id));

  // console: input from a view-only guest is dropped on the server
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${token}`, { headers: { cookie: guest } });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  await waitFor(() => upgrades.length > 0);
  assert.equal(upgrades[0].auth, `Bearer ${TOKEN}`, 'the runner token goes in a header');
  assert.doesNotMatch(upgrades[0].url, /token=/, 'and never in the URL');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]);
  ws.send(hand);
  ws.send(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61])); // key
  ws.send(Buffer.from([5, 1, 0, 10, 0, 10])); // mouse
  ws.send(Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])); // picture request
  for (let i = 0; i < 50 && Buffer.concat(got).length < hand.length + 10; i++) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(Buffer.concat(got), Buffer.concat([hand, Buffer.from([3, 0, 0, 0, 0, 0, 4, 0, 3, 0])]));
  const noCookie = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${token}`);
  await assert.rejects(new Promise((res, rej) => { noCookie.on('open', res); noCookie.on('error', rej); }), 'the console needs the visit cookie too');

  // the owner's lists
  const list = await (await api('GET', `/api/shares?vm=${vm.id}`)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].opens, 1);
  assert.equal(list[0].live, 1);
  assert.equal(list[0].hash, undefined);

  // revoking ends the open console at once, and the link
  const closed = new Promise((res) => ws.on('close', (code) => res(code)));
  assert.equal((await api('DELETE', `/api/shares/${made.id}`)).status, 200);
  assert.equal(await closed, 4000);
  assert.equal((await g('GET', `/api/share/${token}`)).status, 410);
  assert.equal((await fetch(`${BASE}/share/${token}`, { headers: { cookie: guest } })).status, 410);

  // a power link can start and stop; revoke all
  const p = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 60, perm: 'power' })).json();
  const pt = p.path.split('/').pop();
  const pc = (await fetch(`${BASE}/share/${pt}`)).headers.get('set-cookie').split(';')[0];
  const pg = (method, url) => fetch(BASE + url, { method, headers: { cookie: pc, 'x-vmm': '1' } });
  assert.equal((await fetch(`${BASE}/api/share/${pt}/stop`, { method: 'POST', headers: { cookie: pc } })).status, 403, 'CSRF header needed');
  assert.equal((await pg('POST', `/api/share/${pt}/stop`)).status, 200);
  assert.ok(!running.has(vm.id));
  assert.equal((await pg('POST', `/api/share/${pt}/start`)).status, 200);
  assert.ok(running.has(vm.id));
  // or the next automatic snapshot would take it for a machine that stayed off
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).lastAction.action, 'start');
  assert.equal((await pg('POST', `/api/share/${pt}/kill`)).status, 401, 'only start, stop and restart; anything else needs a login');
  assert.ok(running.has(vm.id));
  r = await api('POST', '/api/shares/revoke-all', {});
  assert.equal((await r.json()).revoked, 1);
  assert.equal((await pg('GET', `/api/share/${pt}`)).status, 410);

  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  for (const a of ['share-create', 'share-open', 'share-revoke', 'share-stop', 'share-start']) assert.ok(log.includes(`"action":"${a}"`), a);
  assert.ok(log.includes('share link \\"Sam\\"') || log.includes('share link'), 'guest actions name the link');
  assert.ok(!log.includes(token) && !log.includes(pt), 'tokens are never logged');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'shares.json'), 'utf8').includes(token));
  ws.close();
  wss.close();
});

test('share links: QR codes pick the smallest version and refuse text that is too long', async () => {
  const { qrMatrix, qrSvg } = await import('../public/qr.js');
  // sizes 21 (version 1) to 57 (version 10); checked by decoding in a browser when written
  assert.equal(qrMatrix('hello').length, 21);
  assert.equal(qrMatrix(`http://192.168.1.50:8080/share/${'A'.repeat(43)}`).length, 33, 'a LAN share link fits version 4');
  assert.equal(qrMatrix('x'.repeat(271)).length, 57);
  assert.throws(() => qrMatrix('x'.repeat(272)), /Too long/);
  const m = qrMatrix('finder check');
  const finder = [[1, 1, 1, 1, 1, 1, 1], [1, 0, 0, 0, 0, 0, 1], [1, 0, 1, 1, 1, 0, 1]];
  for (const [r0, c0] of [[0, 0], [0, m.length - 7], [m.length - 7, 0]]) {
    finder.forEach((row, r) => assert.deepEqual(m[r0 + r].slice(c0, c0 + 7), row));
  }
  assert.match(qrSvg('hi'), /^<svg [^>]*viewBox="0 0 29 29"/);
});

test('share links: a short address opens the link, and is good for nothing else', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'short-link', os: 'linux', diskGB: 4 })).json();
  const made = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, maxOpens: 2 })).json();
  assert.match(made.shortPath, /^\/s\/[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}$/);
  const code = made.shortPath.slice(3);
  const open = (p, cookie = '') => fetch(BASE + p, { redirect: 'manual', headers: { cookie } });

  let r = await open(made.shortPath);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const first = r.headers.get('location');
  assert.match(first, /^\/share\/[\w-]{43}$/);
  assert.notEqual(first, made.path, 'the link\'s own token is not kept, so this is another one');
  r = await open(first);
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await open(`/api${first}`, cookie)).json()).name, 'short-link');

  // typed in capitals and without the dash, by the same browser: no second open
  r = await open(`/s/${code.replace('-', '').toUpperCase()}`, cookie);
  assert.equal((await open(r.headers.get('location'), cookie)).status, 200);
  assert.equal((await open(made.path, cookie)).status, 200, 'the long link still works');
  const listed = async () => (await (await api('GET', `/api/shares?vm=${vm.id}`)).json())[0];
  assert.equal((await listed()).opens, 1);
  for (const k of ['hash', 'codeHash', 'typed', 'visits']) assert.equal((await listed())[k], undefined, `${k} stays on the server`);
  const saved = fs.readFileSync(path.join(dataDir, 'shares.json'), 'utf8');
  for (const secret of [code, code.replace('-', ''), first.split('/').pop()]) assert.ok(!saved.includes(secret), 'only hashes are kept');

  // the code is no token
  for (const c of [code, code.replace('-', '')]) {
    assert.equal((await open(`/share/${c}`, cookie)).status, 404);
    assert.equal((await open(`/api/share/${c}`, cookie)).status, 404);
  }
  // the same limits as the link
  assert.equal((await open((await open(made.shortPath)).headers.get('location'))).status, 200, 'second browser');
  assert.equal((await open(made.shortPath)).status, 410, 'no opens left');
  assert.equal((await api('DELETE', `/api/shares/${made.id}`)).status, 200);
  assert.equal((await open(made.shortPath, cookie)).status, 410, 'turned off');
  assert.equal((await open(first, cookie)).status, 410, 'and so is what it opened');

  // guessing stops soon, also with the right code
  assert.equal((await open('/s/2222-2222')).status, 404);
  for (let i = 0; i < 20; i++) r = await open('/s/nonsense');
  assert.equal(r.status, 429);
  assert.equal((await open(made.shortPath, cookie)).status, 429);
});

test('share links: a failed guest request does not write the token to the log', async () => {
  const lines = WEB_SOURCE.split('\n').filter((l) => l.includes('console.error(req.method'));
  assert.ok(lines.length, 'request errors are logged somewhere');
  for (const line of lines) assert.match(line, /replace\(\/\\\/share\\\/\[\\w-\]\+\//, 'request errors are logged with the share token removed');
});

test('share links: a view-only console never asks for the VM\'s clipboard; a console link does', async () => {
  const { RfbInputFilter } = await import('../src/shares.js');
  const hand = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]);
  const encodings = (...list) => {
    const b = Buffer.alloc(4 + list.length * 4);
    b[0] = 2;
    b.writeUInt16BE(list.length, 2);
    list.forEach((e, i) => b.writeInt32BE(e, 4 + i * 4));
    return b;
  };
  const CLIPBOARD = 0xc0a1e5ce | 0;
  const view = new RfbInputFilter({ viewOnly: true });
  assert.deepEqual(Buffer.concat(view.push(Buffer.concat([hand, encodings(7, CLIPBOARD, 0, -223)])).pass),
    Buffer.concat([hand, encodings(7, 0, -223)]));
  const use = new RfbInputFilter({ viewOnly: false });
  assert.deepEqual(Buffer.concat(use.push(Buffer.concat([hand, encodings(7, CLIPBOARD)])).pass), Buffer.concat([hand, encodings(7, CLIPBOARD)]));
});

test('share links: console tools follow the link; file copy only with "Allow file transfer", never for view-only', async () => {
  const { WebSocketServer, WebSocket } = await import('ws');
  const vm = await (await api('POST', '/api/vms', { name: 'tools-share', os: 'linux', diskGB: 4 })).json();
  const other = await (await api('POST', '/api/vms', { name: 'tools-other', os: 'linux', diskGB: 4 })).json();
  await api('POST', `/api/vms/${vm.id}/start`);
  runner.removeAllListeners('upgrade');
  const wss = new WebSocketServer({ noServer: true });
  const upstreams = [];
  runner.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    upstreams.push({ url: req.url, got: [] });
    const u = upstreams.at(-1);
    ws.on('message', (d) => u.got.push(Buffer.from(d)));
  }));
  assert.equal((await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm: 'view', files: true })).status, 400, 'view-only links can\'t copy files');

  const open = async (body) => {
    const made = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, ...body })).json();
    const t = made.path.split('/').pop();
    const cookie = (await fetch(`${BASE}/share/${t}`)).headers.get('set-cookie').split(';')[0];
    const g = (method, url, extra = {}) => fetch(BASE + url, { method, ...extra, headers: { cookie, 'x-vmm': '1', ...(extra.headers || {}) } });
    return { made, t, cookie, g };
  };
  const view = await open({ perm: 'view' });
  const plain = await open({ perm: 'use' });
  const files = await open({ perm: 'power', files: true, label: 'files' });
  assert.equal(files.made.files, true);

  const info = async (l) => (await l.g('GET', `/api/share/${l.t}`)).json();
  let i = await info(view);
  assert.equal(i.clipboard, false);
  assert.equal(i.files, false);
  assert.equal(i.usb, false);
  i = await info(plain);
  assert.equal(i.clipboard, true);
  assert.equal(i.files, false);
  i = await info(files);
  assert.equal(i.files, true);
  assert.equal(i.usb, false, 'USB is never offered to a link');

  // file copy: refused unless the link allows it, checked on the server
  for (const l of [view, plain]) {
    assert.equal((await l.g('GET', `/api/share/${l.t}/guest`)).status, 403);
    assert.equal((await l.g('GET', `/api/share/${l.t}/files?path=/home`)).status, 403);
    assert.equal((await l.g('GET', `/api/share/${l.t}/files/download?path=/tmp/a.txt`)).status, 403);
    const before = uploads.length;
    assert.equal((await l.g('PUT', `/api/share/${l.t}/files?dir=/tmp&name=x.txt`, { body: 'nope', headers: { 'content-type': 'application/octet-stream' } })).status, 403);
    assert.equal(uploads.length, before, 'nothing reaches the VM');
  }
  let r = await files.g('GET', `/api/share/${files.t}/files?path=/home`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).dir, '/home');
  r = await files.g('PUT', `/api/share/${files.t}/files?dir=/tmp&name=b.txt`, { body: 'from guest', headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(r.status, 200);
  assert.equal(uploads.at(-1), 'from guest');
  assert.equal((await fetch(`${BASE}/api/share/${files.t}/files?dir=/tmp&name=c.txt`, { method: 'PUT', headers: { cookie: files.cookie }, body: 'x' })).status, 403, 'CSRF header needed');
  r = await files.g('GET', `/api/share/${files.t}/files/download?path=/tmp/a.txt`);
  assert.equal(await r.text(), 'file-bytes');
  // the link reaches its own machine only
  assert.equal((await files.g('GET', `/api/vms/${other.id}/files?path=/home`)).status, 401);
  assert.equal((await files.g('GET', `/api/vms/${vm.id}/files?path=/home`)).status, 401);
  assert.equal((await files.g('GET', '/api/usb/devices')).status, 401);

  // sound: plays for any link, carries nothing back to the VM, isn't counted as a viewer, and ends with the link
  const audio = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${view.t}/audio`, { headers: { cookie: view.cookie } });
  await new Promise((res, rej) => { audio.on('open', res); audio.on('error', rej); });
  for (let n = 0; n < 50 && !upstreams.length; n++) await new Promise((res) => setTimeout(res, 20));
  assert.match(upstreams.at(-1).url, new RegExp(`/api/vms/${vm.id}/audio`));
  audio.send(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]));
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(upstreams.at(-1).got.length, 0);
  const list = await (await api('GET', `/api/shares?vm=${vm.id}`)).json();
  assert.equal(list.find((s) => s.id === view.made.id).live, 0);
  const closed = new Promise((res) => audio.on('close', (code) => res(code)));
  await api('DELETE', `/api/shares/${view.made.id}`);
  assert.equal(await closed, 4000);

  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.ok(log.includes('"action":"share-upload"') && log.includes('"action":"share-download"'));
  for (const l of [view, plain, files]) assert.ok(!log.includes(l.t));
  await api('POST', '/api/shares/revoke-all', { vmId: vm.id });
  wss.close();
});

test('Remote Desktop through share links: console and full-use links only, the guest signs in themselves, audited', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'rdp-share', os: 'windows', arch: 'aarch64', rdp: { enabled: true } })).json();
  const open = async (perm) => {
    const made = await (await api('POST', `/api/vms/${vm.id}/shares`, { minutes: 30, perm })).json();
    const token = made.path.split('/').pop();
    const r = await fetch(`${BASE}/share/${token}`);
    const guest = r.headers.get('set-cookie').split(';')[0];
    const g = (method, url, body) => fetch(BASE + url, { method, headers: { cookie: guest, 'x-vmm': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { token, g, guest };
  };
  const con = await open('use');
  assert.equal((await (await con.g('GET', `/api/share/${con.token}`)).json()).rdp, true);
  let r = await con.g('POST', `/api/share/${con.token}/rdp/ticket`, { username: 'guest', password: 'guest-pw-not-logged' });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'guest', password: 'guest-pw-not-logged' });
  // a share link can never use or change the owner's saved password
  assert.equal((await con.g('POST', `/api/share/${con.token}/rdp/ticket`, { useSaved: true, remember: true, username: 'guest', password: 'p2' })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'guest', password: 'p2' });
  assert.equal((await con.g('GET', `/api/vms/${vm.id}/rdp/saved`)).status, 401, 'the saved-password routes need the owner');
  assert.equal((await con.g('DELETE', `/api/vms/${vm.id}/rdp/saved`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/share/${con.token}/rdp/ticket`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: '{}' })).status, 403, 'needs the visit cookie');
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, new RegExp(`"action":"share-rdp-open","vmId":"${vm.id}","vmName":"rdp-share","shareId":"[^"]+","user":"guest"`));
  assert.ok(!log.includes('guest-pw-not-logged'));
  const view = await open('view');
  assert.equal((await (await view.g('GET', `/api/share/${view.token}`)).json()).rdp, false);
  assert.equal((await view.g('POST', `/api/share/${view.token}/rdp/ticket`, { username: 'guest', password: 'x' })).status, 403);
  // a guest's Remote Desktop socket needs the link's visit cookie and a well-formed ticket
  const { WebSocket } = await import('ws');
  const noCookie = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${con.token}/rdp?ticket=${'a'.repeat(32)}`);
  await assert.rejects(new Promise((res, rej) => { noCookie.on('open', res); noCookie.on('error', rej); }), 'needs the visit cookie');
  const viewWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws/share/${view.token}/rdp?ticket=${'a'.repeat(32)}`, { headers: { cookie: view.guest } });
  await assert.rejects(new Promise((res, rej) => { viewWs.on('open', res); viewWs.on('error', rej); }), 'not for view-only links');
  // with Remote Desktop off for the VM, links don't offer it
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  assert.equal((await (await con.g('GET', `/api/share/${con.token}`)).json()).rdp, false);
  assert.equal((await con.g('POST', `/api/share/${con.token}/rdp/ticket`, {})).status, 403);
});
