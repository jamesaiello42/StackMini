// Sandbox runs, isolated VMs, test templates and file checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BASE, running, crashed, autoSignIns, sandboxRuns, uploads, bodies, api, waitFor, dataDir, cookie, answers, fileChecks } from './web-app.js';

test('sandbox: needs a Linux template, resolves it by name, sends a locked-down spec, protects the template', async () => {
  let r = await api('POST', '/api/sandbox/runs', { command: 'npm test', source: { type: 'folder', path: '/tmp' }, template: 'nope' });
  assert.equal(r.status, 400);
  const vm = await (await api('POST', '/api/vms', { name: 'sbx-base', os: 'linux', cloudInit: { username: 'coder', password: 'pw' } })).json();
  { const t = await api('POST', `/api/vms/${vm.id}/template`, { on: true }); assert.equal(t.status, 200, await t.text()); }
  const tpls = await (await api('GET', '/api/sandbox/templates')).json();
  assert.ok(tpls.some((t) => t.id === vm.id && t.user === 'coder'));
  r = await api('POST', '/api/sandbox/runs', { command: 'npm test', source: { type: 'folder', path: '/tmp' }, template: 'sbx-base', network: 'none', keep: 'on-failure', timeoutSec: 60 });
  assert.equal(r.status, 200);
  const sent = JSON.parse(bodies['POST /api/sandbox/runs']);
  assert.equal(sent.template.id, vm.id);
  assert.equal(sent.template.spec.id, vm.id, 'the template spec goes to the runner');
  assert.equal(sent.user, 'coder');
  assert.deepEqual([sent.command, sent.network, sent.keep, sent.timeoutSec], ['npm test', 'none', 'on-failure', 60]);
  const run = await r.json();
  // the template can't be converted back or deleted while a run uses it
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 409);
  assert.equal((await api('DELETE', `/api/vms/${vm.id}`)).status, 409);
  // re-run repeats the request
  delete bodies['POST /api/sandbox/runs'];
  assert.equal((await api('POST', `/api/sandbox/runs/${run.id}/rerun`)).status, 200);
  assert.equal(JSON.parse(bodies['POST /api/sandbox/runs']).command, 'npm test');
  sandboxRuns.push({ ...run, id: 'sbxgone1', template: { id: 'gone0001', name: 'old one' }, final: true });
  r = await api('POST', '/api/sandbox/runs/sbxgone1/rerun');
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /old one/);
  sandboxRuns.pop();
  for (const x of sandboxRuns) await api('POST', `/api/sandbox/runs/${x.id}/cancel`);
  // a file check makes its copy from a template too
  fileChecks.push({ id: 'fck00000001', state: 'running', final: false, template: { id: vm.id, name: 'sbx-base' } });
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 409);
  r = await api('DELETE', `/api/vms/${vm.id}`);
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /file check is using this template/);
  fileChecks[0].final = true;
  assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: false })).status, 200, 'free again once runs are done');
  // default template setting
  await api('POST', `/api/vms/${vm.id}/template`, { on: true });
  assert.equal((await api('PUT', '/api/sandbox/settings', { template: vm.id })).status, 200);
  assert.equal((await api('PUT', '/api/sandbox/settings', { template: 'zzzz9999' })).status, 400);
});

test('sandbox: a run that kept its VM puts it on the Machines page', async () => {
  const tpl = (await (await api('GET', '/api/sandbox/templates')).json())[0];
  sandboxRuns.push({ id: 'sbxkept0001', state: 'failed', final: true, command: 'pytest', network: 'internet', template: { id: tpl.id, name: tpl.name },
    keptVm: { id: 'sbxkept0001', name: 'sandbox-kept0001', spec: { os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20, secureBoot: true, cloudInit: { username: 'coder' } } } });
  await api('GET', '/api/sandbox/runs');
  const vms = await (await api('GET', '/api/vms')).json();
  const kept = vms.find((v) => v.id === 'sbxkept0001');
  assert.ok(kept, 'kept VM listed');
  assert.deepEqual(kept.tags, ['sandbox', 'isolated']);
  assert.deepEqual([kept.isolated, kept.network], [true, { mode: 'none' }], 'also when its run had internet');
  assert.equal(kept.secureBoot, true, 'its disk was started with it');
  assert.equal(kept.baseTemplate, tpl.id, 'linked to the template, which then stays locked');
  await api('GET', '/api/sandbox/runs');
  assert.equal((await (await api('GET', '/api/vms')).json()).filter((v) => v.id === 'sbxkept0001').length, 1, 'added once');
});

test('sandbox: a VM kept from a run without internet stays isolated', async () => {
  const tpl = (await (await api('GET', '/api/sandbox/templates')).json())[0];
  sandboxRuns.push({ id: 'sbxkept0002', state: 'failed', final: true, command: 'pytest', network: 'none', template: { id: tpl.id, name: tpl.name },
    keptVm: { id: 'sbxkept0002', name: 'sandbox-kept0002', spec: { os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20 } } });
  await api('GET', '/api/sandbox/runs');
  const kept = (await (await api('GET', '/api/vms')).json()).find((v) => v.id === 'sbxkept0002');
  assert.equal(kept.isolated, true);
  assert.deepEqual(kept.network, { mode: 'none' }, 'no NAT: it held untrusted code');
  assert.deepEqual(kept.tags, ['sandbox', 'isolated']);
  assert.equal((await api('PATCH', '/api/vms/sbxkept0002', { network: { mode: 'nat' } })).status, 400);
});

test("sandbox: a bigger disk of a kept VM isn't the template's, and a default template that is gone isn't asked for", async () => {
  const make = async (name) => {
    const vm = await (await api('POST', '/api/vms', { name, os: 'linux', arch: 'aarch64' })).json();
    assert.equal((await api('POST', `/api/vms/${vm.id}/disks`, { sizeGB: 5 })).status, 200);
    assert.equal((await api('POST', `/api/vms/${vm.id}/template`, { on: true })).status, 200);
    return vm;
  };
  const diskOf = async (id) => (await (await api('GET', `/api/vms/${id}`)).json()).disks[0].sizeGB;
  const tpl = await make('sbx-disks');
  sandboxRuns.push({ id: 'sbxkept0003', state: 'failed', final: true, command: 'pytest', network: 'none', template: { id: tpl.id, name: tpl.name },
    keptVm: { id: 'sbxkept0003', name: 'sandbox-kept0003', spec: { os: 'linux', arch: 'aarch64', cpus: 2, memoryMB: 2048, diskGB: 20 } } });
  await api('GET', '/api/sandbox/runs');
  assert.equal((await api('PATCH', '/api/vms/sbxkept0003/disks/d1', { sizeGB: 9 })).status, 200);
  assert.deepEqual([await diskOf('sbxkept0003'), await diskOf(tpl.id)], [9, 5]);
  const gone = await make('sbx-gone');
  assert.equal((await api('PUT', '/api/sandbox/settings', { template: gone.id })).status, 200);
  const run = async () => (await api('POST', '/api/sandbox/runs', { command: 'true', source: { type: 'folder', path: '/tmp' } })).status;
  assert.equal(await run(), 200);
  assert.equal(JSON.parse(bodies['POST /api/sandbox/runs']).template.id, gone.id, 'the default one');
  for (const x of sandboxRuns) await api('POST', `/api/sandbox/runs/${x.id}/cancel`);
  assert.equal((await api('DELETE', `/api/vms/${gone.id}?permanent=1`)).status, 200);
  assert.equal(await run(), 200, 'another template instead');
  for (const x of sandboxRuns) await api('POST', `/api/sandbox/runs/${x.id}/cancel`);
});

test('isolated VM: turning it on switches off everything that reaches the Mac, and it stays on', async () => {
  let r = await api('POST', '/api/vms', { name: 'shady', os: 'windows', arch: 'aarch64', network: { mode: 'nat' }, clipboard: true, audio: 'hda' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  r = await api('PATCH', `/api/vms/${vm.id}`, { isolated: true });
  const iso = await r.json();
  assert.equal(r.status, 200, JSON.stringify(iso));
  assert.equal(iso.isolated, true);
  assert.deepEqual(iso.network, { mode: 'none' });
  assert.equal(iso.clipboard, false);
  assert.equal(iso.audio, 'off');
  for (const [k, v] of [['network', { mode: 'nat' }], ['network', { mode: 'bridged', iface: 'en0' }], ['nics', [{ mode: 'nat' }]],
    ['shares', [{ tag: 'home', path: '/Users/x' }]], ['usb', [{ vendorId: '05ac', productId: '12a8' }]], ['portForwards', [{ host: 2222, guest: 22 }]],
    ['clipboard', true], ['audio', 'hda'], ['rdp', { enabled: true }], ['isolated', false]]) {
    r = await api('PATCH', `/api/vms/${vm.id}`, { [k]: v });
    assert.equal(r.status, 400, `${k} refused`);
  }
  r = await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'internal', name: 'lab' } });
  assert.equal(r.status, 200, 'an internal network is allowed');
  await api('POST', `/api/vms/${vm.id}/start`);
  const spec = JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).spec || JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]);
  assert.equal(spec.isolated, true, 'the runner is told, so it locks the VM down too');
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('file checks: need a test template, refuse fake internet until it is set up, stream the file to the runner', async () => {
  let r = await fetch(`${BASE}/api/filechecks?name=a.exe`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'MZ' });
  assert.equal(r.status, 400, 'no test template yet');
  r = await api('POST', '/api/vms', { name: 'fc-tpl', os: 'linux', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  running.add(vm.id);
  answers.readiness = { os: 'linux', ready: true, items: [] };
  await api('GET', `/api/vms/${vm.id}/check-readiness`);
  running.delete(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 200);
  const put = (q) => fetch(`${BASE}/api/filechecks?${new URLSearchParams(q)}`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'MZ-bytes' });
  r = await put({ template: vm.id, name: 'a.exe', network: 'fakenet' });
  assert.equal(r.status, 409, 'fake internet must be set up first');
  r = await put({ template: vm.id, name: 'a.exe', durationSec: '120' });
  assert.equal(r.status, 200, await r.clone().text());
  const created = JSON.parse(bodies['POST /api/filechecks']);
  assert.equal(created.template.id, vm.id);
  assert.equal(created.template.spec.isolated, true);
  assert.equal(created.network, 'none');
  assert.equal(created.handsOn, false);
  assert.equal(created.fileName, 'a.exe');
  assert.ok(uploads.some((u) => String(u) === 'MZ-bytes'), 'the file went to the runner');
  await put({ template: vm.id, name: `Invoice.pdf${' '.repeat(220)}.exe` });
  assert.match(JSON.parse(bodies['POST /api/filechecks']).fileName, /\.exe$/, 'a long name keeps its ending');
  await put({ template: vm.id, name: 'a.exe', handsOn: '1' });
  assert.equal(JSON.parse(bodies['POST /api/filechecks']).handsOn, true);
  await api('POST', '/api/filechecks/fck00000001/time', { addSec: 300, other: 1 });
  assert.deepEqual(JSON.parse(bodies['POST /api/filechecks/fck00000001/time']), { addSec: 300 });
  for (const [m, what] of [['GET', 'live'], ['POST', 'takeover']]) {
    assert.equal((await api(m, `/api/filechecks/fck00000001/${what}`)).status, 200, what);
    assert.equal((await api(m, `/api/filechecks/fckzz/${what}`)).status, 400, what);
  }
  const screen = await (await api('GET', '/api/filechecks/fck00000001/console')).json();
  assert.deepEqual([screen.clipboard, screen.files, screen.usb, screen.audio], [false, false, false, false], 'nothing is shared with the file');
  assert.equal((await api('GET', '/api/filechecks/../x')).status, 404);
  assert.equal((await api('GET', '/api/filechecks/fckzz/log')).status, 400);
  await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 200);
  assert.ok((await (await api('GET', '/api/check-templates')).json()).some((t) => t.id === vm.id), 'a former test template can be made one again');
  await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('test templates: checked while running, made while shut down, isolated for good', async () => {
  let r = await api('POST', '/api/vms', { name: 'check-win', os: 'windows', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not before a readiness check');
  assert.equal((await api('GET', `/api/vms/${vm.id}/check-readiness`)).status, 409, 'the check needs the VM running');
  running.add(vm.id);
  answers.readiness = { os: 'windows', ready: false, items: [{ id: 'exec', ok: false, blocking: true, label: 'PowerShell runs in the VM' }] };
  r = await api('GET', `/api/vms/${vm.id}/check-readiness`);
  assert.equal((await r.json()).ready, false);
  running.delete(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not while something blocking is missing');
  running.add(vm.id);
  answers.readiness = { os: 'windows', ready: true, items: [{ id: 'agent', ok: true, blocking: false, label: 'The guest agent answers' }] };
  assert.equal((await (await api('GET', `/api/vms/${vm.id}/check-readiness`)).json()).ready, true);
  assert.equal((await api('POST', `/api/vms/${vm.id}/check-template`)).status, 409, 'not while it runs');
  running.delete(vm.id);
  r = await api('POST', `/api/vms/${vm.id}/check-template`);
  const tpl = await r.json();
  assert.equal(r.status, 200, JSON.stringify(tpl));
  assert.equal(tpl.template, true);
  assert.equal(tpl.isolated, true);
  assert.equal(tpl.network.mode, 'none');
  assert.ok(tpl.tags.includes('test-template'));
  const list = await (await api('GET', '/api/check-templates')).json();
  assert.ok(list.some((t) => t.id === vm.id && t.os === 'windows'));
  const sbx = await (await api('GET', '/api/sandbox/templates')).json();
  assert.ok(!sbx.some((t) => t.id === vm.id), 'not offered for code test runs, which may need internet');
  r = await api('POST', `/api/vms/${vm.id}/template`, { on: false });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  r = await api('GET', `/api/vms/${vm.id}`);
  const back = await r.json();
  assert.equal(back.checkTemplate, undefined, 'the test-template flag is cleared');
  assert.ok(!(back.tags || []).includes('test-template'), 'the test-template tag is removed');
  assert.equal(back.isolated, true, 'isolation stays on: that part is one-way');
  const cleared = await (await api('GET', '/api/check-templates')).json();
  assert.ok(!cleared.some((t) => t.id === vm.id), 'no longer listed as a test template');
  await api('DELETE', `/api/vms/${vm.id}`);
});

test('fake internet: the helper sets itself up, then lives only on the fakenet network', async () => {
  const { fakenetUserData, FAKENET_UP, INETSIM_CONF } = await import('../src/fakenet.js');
  const ud = fakenetUserData();
  assert.ok(ud.startsWith('#cloud-config\n'));
  assert.match(ud, /packages: \[inetsim, dnsmasq-base, iptables, qemu-guest-agent\]/);
  assert.match(ud, /power_state:\n  mode: poweroff/, 'it shuts down when set up');
  assert.match(ud, /touch \/etc\/fakenet\/ready/);
  assert.match(ud, /  condition: test -f \/etc\/fakenet\/ready\n/, 'but only when everything installed');
  assert.doesNotMatch(ud, /\t/, 'YAML has no tabs');
  assert.match(FAKENET_UP, /--to-destination 10\.66\.0\.1/);
  assert.match(FAKENET_UP, /ip_forward=0/, 'the helper never routes anything on');
  assert.match(INETSIM_CONF, /^service_bind_address 10\.66\.0\.1$/m);
  assert.match(FAKENET_UP, /^dnsmasq .*--address=\/#\/10\.66\.0\.1 /m, 'every name resolves to the helper');
  assert.doesNotMatch(INETSIM_CONF, /start_service dns/, "INetSim's DNS dies with Ubuntu 24.04's Net::DNS");
  assert.match(INETSIM_CONF, /^http_default_fakefile sample\.html text\/html$/m, 'any address gets a page, not a 404');
  assert.match(INETSIM_CONF, /^https_default_fakefile sample\.html text\/html$/m);
  assert.match(ud, /mask, systemd-networkd-wait-online\.service/, 'starts without waiting for a network');

  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'none');
  assert.equal((await api('POST', '/api/fake-internet/finish')).status, 404);
  // the Ubuntu cloud image is already in the library, so the helper doesn't wait for a download
  for (const a of ['arm64', 'amd64']) fs.writeFileSync(path.join(dataDir, 'isos', `ubuntu-24.04-server-cloudimg-${a}.img`), 'img');
  let r = await api('POST', '/api/fake-internet');
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.deepEqual(vm.tags, ['fake-internet']);
  assert.deepEqual(vm.portForwards, [], 'nobody logs in, so no SSH forward');
  assert.equal(vm.network.mode, 'nat', 'it needs the internet once, to install its tools');
  assert.equal((await api('POST', '/api/fake-internet')).status, 409, 'only one helper');
  assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
  running.add(vm.id);
  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'setting-up');
  assert.equal((await api('POST', '/api/fake-internet/finish')).status, 409, 'not while it is still setting up');
  running.delete(vm.id);
  crashed.add(vm.id); // the Mac went off halfway
  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'setup-done', 'a crash is no finished setup');
  running.add(vm.id);
  crashed.delete(vm.id);
  await api('POST', `/api/vms/${vm.id}/stop`); // someone turned it off halfway: it may not have everything
  assert.equal((await (await api('GET', '/api/fake-internet')).json()).state, 'setup-done', 'not finished by itself');
  r = await api('POST', '/api/fake-internet/finish');
  const done = await r.json();
  assert.equal(r.status, 200, JSON.stringify(done));
  assert.equal(done.isolated, true);
  assert.equal(done.network.mode, 'internal');
  assert.equal(done.network.name, 'fakenet');
  const f = await (await api('GET', '/api/fake-internet')).json();
  assert.equal(f.state, 'ready');
  assert.equal(f.address, '10.66.0.1');
  assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { network: { mode: 'nat' } })).status, 400, 'it never gets real internet again');
  r = await api('POST', '/api/vms/quick', { image: 'ubuntu-24.04', cloudInit: { username: 'dev', password: 'x' }, extra: { isolated: false, fakenet: { stage: 'ready' } } });
  const plain = await r.json();
  assert.equal(plain.fakenet, undefined, 'a request body can not set fields only StackMini sets');
  await api('DELETE', `/api/vms/${plain.id}`);
  await api('DELETE', `/api/vms/${vm.id}`);
  for (const a of ['arm64', 'amd64']) fs.rmSync(path.join(dataDir, 'isos', `ubuntu-24.04-server-cloudimg-${a}.img`), { force: true });
});

test('fake internet: one click sets it up, a file check turns it on, and it goes off when no check needs it', async () => {
  const state = async () => (await (await api('GET', '/api/fake-internet')).json()).state;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const images = ['arm64', 'amd64'].map((a) => path.join(dataDir, 'isos', `ubuntu-24.04-server-cloudimg-${a}.img`));
  for (const f of images) fs.writeFileSync(f, 'img');
  const vm = await (await api('POST', '/api/fake-internet')).json();
  assert.ok(await waitFor(async () => running.has(vm.id)), 'it starts by itself');
  assert.equal(await state(), 'setting-up');
  running.delete(vm.id); // everything installed, so it powered itself off
  assert.equal(await state(), 'ready', 'no second click');
  const saved = await (await api('GET', `/api/vms/${vm.id}`)).json();
  assert.deepEqual([saved.isolated, saved.network.mode, saved.network.name], [true, 'internal', 'fakenet']);

  // turned on by hand, it stays on
  running.add(vm.id);
  await pause(3500);
  assert.ok(running.has(vm.id), 'nobody asked StackMini to turn it off');
  running.delete(vm.id);

  const tpl = await (await api('POST', '/api/vms', { name: 'fn-tpl', os: 'linux', arch: 'aarch64', network: { mode: 'nat' } })).json();
  running.add(tpl.id);
  answers.readiness = { os: 'linux', ready: true, items: [] };
  await api('GET', `/api/vms/${tpl.id}/check-readiness`);
  running.delete(tpl.id);
  assert.equal((await api('POST', `/api/vms/${tpl.id}/check-template`)).status, 200);
  const check = { id: 'fck0000000a', state: 'running', final: false, network: 'fakenet', template: { id: tpl.id, name: 'fn-tpl' } };
  fileChecks.push(check);
  const r = await fetch(`${BASE}/api/filechecks?${new URLSearchParams({ template: tpl.id, name: 'a.exe', network: 'fakenet' })}`, { method: 'PUT', headers: { cookie, 'x-vmm': '1', 'content-type': 'application/octet-stream' }, body: 'MZ' });
  assert.equal(r.status, 200, await r.clone().text());
  assert.ok(running.has(vm.id), 'the check turned it on');
  await pause(3500);
  assert.ok(running.has(vm.id), 'on for as long as the check runs');
  check.final = true;
  // another running VM on its network keeps it on too
  const other = await (await api('POST', '/api/vms', { name: 'fn-other', os: 'linux', arch: 'aarch64', network: { mode: 'internal', name: 'fakenet' } })).json();
  running.add(other.id);
  await pause(3500);
  assert.ok(running.has(vm.id), 'on while another VM uses it');
  running.delete(other.id);
  assert.ok(await waitFor(async () => !running.has(vm.id)), 'off when nothing needs it');
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${vm.id}/stop`]), { force: false }, 'shut down, never forced');

  fileChecks.splice(fileChecks.indexOf(check), 1);
  for (const id of [other.id, tpl.id, vm.id]) assert.equal((await api('DELETE', `/api/vms/${id}`)).status, 200);
  for (const f of images) fs.rmSync(f, { force: true });
});

test('auto sign-in: a running Windows VM, with the account and its password', async () => {
  let r = await api('POST', '/api/vms', { name: 'as-win', os: 'windows', arch: 'aarch64', network: { mode: 'nat' } });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  const body = { user: 'tester', password: 'p@ss word' };
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, body)).status, 409, 'the VM must run');
  running.add(vm.id);
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, { user: 'tester' })).status, 400, 'a password is needed');
  assert.equal((await api('POST', `/api/vms/${vm.id}/auto-signin`, { user: '', password: 'x' })).status, 400, 'an account is needed');
  answers.readiness = { os: 'windows', ready: true, items: [{ id: 'autosignin', ok: false, blocking: false, label: 'Windows signs in by itself', hint: 'h' }] };
  await api('GET', `/api/vms/${vm.id}/check-readiness`);
  const before = autoSignIns.length;
  r = await api('POST', `/api/vms/${vm.id}/auto-signin`, body);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { on: true, user: 'tester' }, 'the password is not sent back');
  assert.deepEqual(autoSignIns.slice(before), [body]);
  assert.equal((await (await api('GET', `/api/vms/${vm.id}`)).json()).checkReadiness, undefined, 'the old readiness is dropped: check again');
  r = await api('POST', `/api/vms/${vm.id}/auto-signin`, { off: true });
  assert.equal(r.status, 200, 'off needs no account or password');
  assert.deepEqual(autoSignIns.at(-1), { off: true }, 'only off is sent');
  r = await api('POST', `/api/vms/${vm.id}/auto-signin`, { fromSetup: true, user: 'x', password: 'y' });
  assert.equal(r.status, 200, 'the account from setup needs nothing typed');
  assert.deepEqual(autoSignIns.at(-1), { fromSetup: true }, 'nothing typed is passed on');
  running.delete(vm.id);
  const linux = await (await api('POST', '/api/vms', { name: 'as-linux', os: 'linux', arch: 'aarch64' })).json();
  running.add(linux.id);
  assert.equal((await api('POST', `/api/vms/${linux.id}/auto-signin`, body)).status, 400, 'Windows only');
  running.delete(linux.id);
  await api('DELETE', `/api/vms/${vm.id}`);
  await api('DELETE', `/api/vms/${linux.id}`);
});

test('virustotal: off without a key, and says how to turn it on', async () => {
  assert.deepEqual(await (await api('GET', '/api/virustotal')).json(), { configured: false });
  assert.equal((await api('POST', '/api/filechecks/zz/virustotal')).status, 400);
});

test('sandbox command line: no internet unless asked for, and --git says it needs it', async () => {
  const { execFile } = await import('node:child_process');
  const token = (await (await api('POST', '/api/tokens', { name: 'sandbox-cli' })).json()).token;
  const cli = (...args) => new Promise((resolve) => {
    const child = execFile(process.execPath, [path.join(import.meta.dirname, '../../scripts/vmm-sandbox.mjs'), ...args],
      { env: { ...process.env, VMM_URL: BASE, VMM_TOKEN: token }, timeout: 20_000 }, (e, stdout, stderr) => resolve({ code: child.exitCode, stderr }));
  });
  // the run goes to the fake runner, which never ends it: cancel it as soon as it's there
  const sentBy = async (...args) => {
    const before = sandboxRuns.length;
    const done = cli(...args);
    await waitFor(() => sandboxRuns.length > before);
    const run = sandboxRuns.at(-1);
    await api('POST', `/api/sandbox/runs/${run.id}/cancel`);
    await done;
    sent = run.command;
    return run.network;
  };
  let sent;
  assert.equal(await sentBy('--', 'npm', 'test'), 'none');
  assert.equal(sent, 'npm test');
  await sentBy('--', 'npm ci && npm test');
  assert.equal(sent, 'npm ci && npm test', 'one text is a shell line');
  await sentBy('pytest', '-k', "a or b's");
  assert.equal(sent, `pytest -k 'a or b'\\''s'`, 'words stay words');
  assert.equal(await sentBy('--no-internet', '--', 'npm', 'test'), 'none', 'older scripts still work');
  assert.equal(await sentBy('--internet', '--', 'npm', 'ci'), 'internet');
  const git = await cli('--git', 'https://github.com/a/b.git', '--', 'make', 'test');
  assert.equal(git.code, 125);
  assert.match(git.stderr, /add --internet/);
});

test('sandbox command line: all output of a long log, also to a slow reader and past a StackMini restart', async () => {
  const { spawn } = await import('node:child_process');
  const lines = Array.from({ length: 6000 }, (_, i) => `line ${i} ${'x'.repeat(40)}\n`).join('');
  const log = Buffer.from(`▸ Running as root\n${lines}1 test failed\n`);
  let polls = 0;
  const server = http.createServer((req, res) => {
    const json = (o) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (req.method === 'POST') return json({ id: 'r1', template: { name: 't' } });
    const from = new URL(req.url, 'http://x').searchParams.get('from');
    if (from !== null) {
      const next = Math.min(log.length, Number(from) + 100_000);
      return json({ text: log.toString('utf8', Number(from), next), next, size: log.length });
    }
    if (++polls === 1) return req.socket.destroy();
    if (polls === 2) return res.writeHead(502).end();
    json({ id: 'r1', state: 'failed', final: true, exitCode: 3, network: 'internet', durationSec: 1 });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '../../scripts/vmm-sandbox.mjs'), '--', 'npm', 'test'],
      { env: { ...process.env, VMM_URL: `http://127.0.0.1:${server.address().port}`, VMM_TOKEN: 'x' }, stdio: ['ignore', 'pipe', 'ignore'] });
    const ended = new Promise((r) => child.once('close', r));
    await new Promise((r) => setTimeout(r, 6000)); // nobody reads it yet
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    assert.equal(await ended, 3);
    assert.equal(out, `${lines}1 test failed\n`);
  } finally { server.close(); server.closeAllConnections(); }
});
