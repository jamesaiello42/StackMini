// Remote Desktop in the web app: tickets, the network switch, its page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, calls, lanFails, bodies, api, busyPorts, dataDir, cookie } from './web-app.js';

test('Remote Desktop: Windows on NAT only, a free loopback port, kept across edits', async () => {
  let r = await api('POST', '/api/vms', { name: 'rdp-win', os: 'windows', arch: 'aarch64', rdp: { enabled: true }, portForwards: [{ proto: 'tcp', host: 33890, guest: 80 }] });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.rdp.enabled, true);
  assert.ok(vm.rdp.port > 33890, 'skips the port another forward uses');
  r = await api('POST', '/api/vms', { name: 'rdp-win2', os: 'windows', arch: 'aarch64', rdp: true });
  const vm2 = await r.json();
  assert.notEqual(vm2.rdp.port, vm.rdp.port, 'two VMs never share a port');
  // an edit that doesn't touch it keeps the port
  await api('PATCH', `/api/vms/${vm.id}`, { cpus: 3 });
  let after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rdp.port, vm.rdp.port);
  for (const bad of [
    { name: 'rdp-lx', os: 'linux', arch: 'aarch64', rdp: true },
    { name: 'rdp-br', os: 'windows', arch: 'aarch64', rdp: true, network: { mode: 'bridged', iface: 'en0' } },
  ]) assert.equal((await api('POST', '/api/vms', bad)).status, 400, bad.name);
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  after = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === vm.id);
  assert.equal(after.rdp.enabled, false);
  assert.equal(after.rdp.port, undefined);
  r = await api('GET', `/api/vms/${vm.id}/rdp/file`);
  assert.equal(r.status, 400, 'no .rdp file while it is off');
  await api('DELETE', `/api/vms/${vm.id}`);
  await api('DELETE', `/api/vms/${vm2.id}`);
});

test('Remote Desktop: when another program has its port, the VM starts with the next free one', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 't-rdpport', os: 'windows', rdp: true })).json();
  const { port } = vm.rdp;
  busyPorts.push(port, port + 1);
  try {
    const r = await api('POST', `/api/vms/${vm.id}/start`);
    assert.equal(r.status, 200);
    const now = await r.json();
    assert.equal(now.rdp.port, port + 2);
    assert.match(now.start.warning, new RegExp(`uses port ${port}, so Remote Desktop has port ${port + 2} now`));
  } finally { busyPorts.splice(-2); }
  await api('POST', `/api/vms/${vm.id}/stop`, { force: true });
});

test('Remote Desktop tickets: password in the body only, Windows VMs with RDP on, never logged', async () => {
  const vm = await (await api('POST', '/api/vms', { name: 'rdp-tk', os: 'windows', arch: 'aarch64', rdp: { enabled: true } })).json();
  const r = await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'pw-not-in-logs-123' });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'pw-not-in-logs-123' });
  assert.equal((await fetch(`${BASE}/api/vms/${vm.id}/rdp/ticket`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403, 'CSRF header needed');
  const lx = await (await api('POST', '/api/vms', { name: 'rdp-tk-lx', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${lx.id}/rdp/ticket`, {})).status, 409);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8').includes('pw-not-in-logs-123'));
  // "Remember password": only true/false go to the runner, which keeps the password in the Keychain
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'pw-remember-456', remember: true })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'pw-remember-456', remember: true });
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { useSaved: true, remember: true })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { useSaved: true });
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/ticket`, { username: 'me', password: 'x', remember: 'yes', useSaved: 1 })).status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/ticket`]), { username: 'me', password: 'x' }, 'only real booleans count');
  const saved = await api('GET', `/api/vms/${vm.id}/rdp/saved`);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { available: false, username: null });
  assert.equal((await api('DELETE', `/api/vms/${vm.id}/rdp/saved`)).status, 200);
  assert.ok(calls.includes(`DELETE /api/vms/${vm.id}/rdp/saved`));
  const alog = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(alog, new RegExp(`"action":"rdp-open","vmId":"${vm.id}","vmName":"rdp-tk","user":"\\(saved\\)","saved":true`));
  assert.match(alog, new RegExp(`"action":"rdp-forget","vmId":"${vm.id}"`));
  assert.ok(!alog.includes('pw-remember-456'));
});

test('Remote Desktop from my network: off by default, its own audited switch, signed-in browser only', async () => {
  let vm = await (await api('POST', '/api/vms', { name: 'rdp-lan', os: 'windows', arch: 'aarch64', rdp: { enabled: true, lan: true } })).json();
  assert.equal(vm.rdp.lan, undefined, 'creating or editing a VM never opens it to the network');
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: true, lan: true } });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, undefined);
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: 'yes' })).status, 400);
  assert.equal((await fetch(`${BASE}/api/vms/${vm.id}/rdp/lan`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"on":true}' })).status, 403, 'CSRF header needed');
  let r = await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: true });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/lan`]), { on: true });
  vm = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.equal(vm.rdp.lan, true);
  const port = vm.rdp.port;
  // a settings change keeps it, and the runner gets it in the VM's spec
  await api('PATCH', `/api/vms/${vm.id}`, { cpus: 2 });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, true);
  r = await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: false });
  assert.equal(r.status, 200);
  vm = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual(vm.rdp, { enabled: true, port });
  const log = fs.readFileSync(path.join(dataDir, 'audit.log'), 'utf8');
  assert.match(log, new RegExp(`"action":"rdp-lan-on","vmId":"${vm.id}"`));
  assert.match(log, new RegExp(`"action":"rdp-lan-off","vmId":"${vm.id}"`));
  // one that fails isn't kept: the next start would open it to the network after all
  lanFails.add(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: true })).status, 502);
  lanFails.delete(vm.id);
  assert.deepEqual((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp, { enabled: true, port });
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/rdp/lan`]), { on: false }, 'and the runner is told to close it');
  // turning Remote Desktop off forgets it; Linux VMs and RDP-off VMs can't have it
  await api('POST', `/api/vms/${vm.id}/rdp/lan`, { on: true });
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: false } });
  await api('PATCH', `/api/vms/${vm.id}`, { rdp: { enabled: true } });
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).rdp.lan, undefined);
  const lx = await (await api('POST', '/api/vms', { name: 'rdp-lan-lx', os: 'linux', arch: 'aarch64' })).json();
  assert.equal((await api('POST', `/api/vms/${lx.id}/rdp/lan`, { on: true })).status, 409);
});

test('Remote Desktop page and its Guacamole client are served, with no inline script', async () => {
  const html = await (await fetch(`${BASE}/rdp.html`)).text();
  assert.match(html, /<script type="module" src="\/rdp.js">/);
  assert.ok(!/<script>(?!\s*<\/script>)/.test(html), 'no inline script (CSP)');
  const js = await fetch(`${BASE}/vendor/guacamole/guacamole-common.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /export default Guacamole/);
  const page = await fetch(`${BASE}/rdp.js`);
  assert.equal(page.status, 200);
  const src = await page.text();
  // a dropped or silent link must end in a message, not a frozen picture
  assert.match(src, /tunnel\.onerror = /);
  assert.match(src, /took over this session/);
});

test('Remote Desktop on a phone: desktop shape, predictive typing, and its files are served', async () => {
  const { phoneDesktop, wordChange, keysymOf } = await import('../public/rdp-phone-util.js');
  assert.deepEqual(phoneDesktop(402, 750), { width: 764, height: 1426 }, 'an iPhone gets a tall desktop');
  const wide = phoneDesktop(750, 340);
  assert.ok(wide.width > wide.height && wide.width % 4 === 0, 'turned sideways it is wide; RDP needs a multiple of 4');
  assert.deepEqual(phoneDesktop(820, 1180), { width: 820, height: 1180 }, 'a tablet keeps its own size');
  assert.deepEqual(wordChange('hel', 'hello'), { back: 0, type: 'lo' });
  assert.deepEqual(wordChange('teh', 'the'), { back: 2, type: 'he' });
  assert.deepEqual(wordChange('word', ''), { back: 4, type: '' });
  assert.equal(keysymOf('\n'), 0xff0d);
  assert.equal(keysymOf('\t'), 0xff09, 'a tab in pasted text');
  assert.equal(keysymOf('é'), 0xe9);
  assert.equal(keysymOf('€'), 0x010020ac);
  for (const f of ['rdp-phone.js', 'rdp-phone-util.js', 'console-touch.js']) assert.equal((await fetch(`${BASE}/${f}`)).status, 200, f);
});
