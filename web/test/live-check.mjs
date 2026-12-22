// The features that work by the clock, tried on a real Linux VM: free space and network traffic,
// automatic snapshots, the health check's restart, and timers. Real web app, runner and QEMU, in a
// scratch folder with ports of its own, so it never sees your own VMs.
//
//     node web/test/live-check.mjs
//     LIVE_ONLY=updates node web/test/live-check.mjs     only the updates of a Linux VM, and back to the snapshot before them
//     LIVE_ONLY=idle node web/test/live-check.mjs        only suspending idle VMs, with a clock that runs faster
//     LIVE_ONLY=everyday node web/test/live-check.mjs    protection, web pages, snapshot notes, activity, sorting, saved commands, storage, start order
//
// It downloads an Ubuntu image (about 600 MB) and takes about 15 minutes on a Mac, because the
// features count in minutes. LIVE_IMAGE=file uses an image that is there already. Needs QEMU.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { sortVms } from '../public/vm-sort.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIN = 60_000;
const t0 = Date.now();
const say = (...a) => console.log(`${((Date.now() - t0) / MIN).toFixed(1)} min`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const dir = fs.mkdtempSync('/tmp/vmm-live-'); // short: a VM's socket paths can't be longer than about 100 characters
const programs = [];
let output = '';
function startProgram(folder, env) {
  const inherited = { ...process.env };
  // settings of the real StackMini on this computer have no place here
  for (const k of Object.keys(inherited)) if (/^(VMM_|RUNNER_|ADMIN_|TLS_|DATA_DIR$|HTTPS$|TRUST_PROXY$|LISTEN_HOST$|PORT$)/.test(k)) delete inherited[k];
  const p = spawn(process.execPath, ['src/server.js'], { cwd: path.join(ROOT, folder), env: { ...inherited, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { output = (output + d).slice(-6000); });
  programs.push(p);
  return p;
}
function cleanUp() {
  for (const p of programs) p.kill();
  // the runner leaves its VMs running when it stops
  const vms = path.join(dir, 'vmm', 'vms');
  for (const id of fs.existsSync(vms) ? fs.readdirSync(vms) : []) {
    try { process.kill(parseInt(fs.readFileSync(path.join(vms, id, 'qemu.pid'), 'utf8'), 10), 'SIGKILL'); } catch { /* it isn't running */ }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.on('SIGINT', () => { cleanUp(); process.exit(1); });

let base, cookie, id;
async function api(method, p, body) {
  const r = await fetch(base + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const out = await r.json();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${out.error}`);
  return out;
}
const vm = () => api('GET', `/api/vms/${id}`);
const did = async (action) => (await api('GET', `/api/activity?vm=${id}`)).filter((e) => e.action === action);
async function until(what, minutes, ok, every = 2000) {
  const from = Date.now();
  for (let last; ; await sleep(every)) {
    try { const r = await ok(); if (r) { say(`ok: ${what} (${((Date.now() - from) / 1000).toFixed(0)} s)`); return r; } } catch (e) { last = e.message; }
    if (Date.now() - from > minutes * MIN) throw new Error(`Waited ${minutes} minutes for: ${what}. ${last || ''}`);
  }
}
/** Runs a command in the VM and returns what it prints. */
async function inVm(command, vmId = id) {
  let r = await api('POST', '/api/runs', { command, ids: [vmId] });
  while (['waiting', 'running'].includes(r.vms[0].state)) { await sleep(500); r = await api('GET', `/api/runs/${r.id}`); }
  if (r.vms[0].error) throw new Error(r.vms[0].error);
  if (r.vms[0].code) throw new Error(`"${command}" ended with ${r.vms[0].code}: ${r.vms[0].output}`);
  return r.vms[0].output.trim();
}
const bootId = (vmId = id) => inVm('cat /proc/sys/kernel/random/boot_id', vmId);
const inMinutes = (n) => { const d = new Date(Date.now() + n * MIN); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
/** The VM gets a small package of its own with an update waiting, whose installation restarts the guest agent halfway. */
const PACKAGE = `cloud-init status --wait > /dev/null 2>&1 || true # it writes the list of sources at the first start
set -e
mkdir -p /srv/repo; cd /srv/repo
for v in 1 2; do
  rm -rf p; mkdir -p p/DEBIAN
  printf 'Package: live-check\\nVersion: %s\\nArchitecture: all\\nMaintainer: Test <test@example.com>\\nDescription: test\\n' $v > p/DEBIAN/control
  [ $v = 1 ] || printf '#!/bin/sh\\nsystemctl restart qemu-guest-agent\\nsleep 5\\n' > p/DEBIAN/postinst
  [ $v = 1 ] || chmod 755 p/DEBIAN/postinst
  dpkg-deb -b p live-check_$v.deb
done
dpkg -i live-check_1.deb
{ cat p/DEBIAN/control; echo "Filename: ./live-check_2.deb"; echo "Size: $(stat -c %s live-check_2.deb)"; echo "SHA256: $(sha256sum live-check_2.deb | cut -d' ' -f1)"; } > Packages
# only this package: the real archive would take long, and change from day to day
mkdir -p /srv/old; mv /etc/apt/sources.list.d/* /srv/old/ || true
echo 'deb [trusted=yes] file:/srv/repo ./' > /etc/apt/sources.list`;

async function checkUpdates({ snapshot }) {
  await inVm(PACKAGE);
  const job = async (what, body = {}) => {
    await api('POST', `/api/vms/${id}/updates/${what}`, body);
    return until(`updates: ${what}`, 15, async () => { const u = await api('GET', `/api/vms/${id}/updates`); return ['done', 'failed'].includes(u.job.state) && u; });
  };
  const found = await job('check');
  assert.equal(found.updates?.count, 1, `${JSON.stringify(found)} ${await inVm('cat /etc/apt/sources.list; ls /etc/apt/sources.list.d; apt-get update 2>&1; apt-cache policy live-check')}`);
  const after = await job('install', { snapshot });
  assert.equal(after.job.state, 'done', JSON.stringify(after.job));
  assert.equal(after.updates.count, 0);
  assert.equal(await inVm("dpkg-query -W -f '${Version} ${Status}' live-check"), '2 install ok installed');
  assert.equal((await snaps()).filter((n) => n.startsWith('before-updates-')).length, snapshot ? 1 : 0);
}
const snaps = async () => (await api('GET', `/api/vms/${id}/snapshots`)).map((s) => s.name);

async function makeVm(name, extra = {}, forwards = []) {
  const made = await api('POST', '/api/vms/quick', { name, image: 'ubuntu-24.04', cpus: 2, memoryMB: 1024, diskGB: 8, sshPort: await freePort(), start: false,
    cloudInit: { username: 'live', password: crypto.randomUUID() }, ...extra });
  const ready = async () => { const v = await api('GET', `/api/vms/${made.id}`); if (v.pending?.stage === 'error') throw new Error(v.pending.error); return !v.pending; };
  await until(`${name} is set up`, 20, ready);
  await api('PATCH', `/api/vms/${made.id}`, { clipboard: false, // before QEMU 10.1 its memory can't be saved otherwise
    portForwards: [...(await api('GET', `/api/vms/${made.id}`)).portForwards, ...forwards] });
  await api('POST', `/api/vms/${made.id}/start`);
  await until(`the guest agent of ${name} answers`, 25, () => bootId(made.id), 5000);
  return made.id;
}

// The shortest idle time is an hour, so for that check the web app's clock runs faster. The VMs, and
// how much CPU and network they use, are real.
const FASTER = 6;
const CLOCK = `const real = Date.now, from = real(), every = setInterval, D = Date;
globalThis.Date = class extends D { constructor(...a) { if (a.length) super(...a); else super(Date.now()); } static now() { return Math.round(from + (real() - from) * ${FASTER}); } };
globalThis.setInterval = (fn, ms, ...a) => every(fn, ms / ${FASTER}, ...a);`;
const HOUR = 60 * MIN / FASTER;

/** A quiet VM, one whose console is open and one that works a little: only the quiet one may be suspended. */
async function checkIdle() {
  const [quiet, watched, working] = [await makeVm('quiet'), await makeVm('watched'), await makeVm('working')];
  id = quiet;
  const on = async (vmId) => { const { status } = await api('GET', `/api/vms/${vmId}`); return status.running && !status.suspended; };
  await inVm("systemd-run sh -c 'while :; do timeout 20 sha1sum /dev/zero; sleep 40; done'", working);
  const boot = await bootId(quiet);
  const screen = new WebSocket(`${base.replace('http', 'ws')}/ws/console/${watched}`, { headers: { cookie, origin: base } });
  await new Promise((resolve, reject) => { screen.once('open', resolve); screen.once('error', reject); });
  for (const x of [quiet, watched, working]) await api('PATCH', `/api/vms/${x}`, { idle: { hours: 1 } });
  const from = Date.now();
  await until('the quiet VM is suspended', 40, async () => {
    assert.ok(await on(watched) && await on(working), 'the wrong one was suspended');
    return (await api('GET', `/api/vms/${quiet}`)).status.suspended;
  }, 5000);
  assert.ok(Date.now() - from >= HOUR, 'it was suspended too early');
  assert.equal(screen.readyState, WebSocket.OPEN, 'the console closed by itself');
  await sleep(HOUR / 3); // the watched one has been just as idle by now
  assert.ok(await on(watched), 'suspended while its console was open');
  screen.close();
  await until('the watched VM is suspended once its console is closed', 20, async () => !(await on(watched)), 5000);
  assert.ok(await on(working), 'the working VM was suspended');
  await api('POST', `/api/vms/${quiet}/start`);
  assert.equal(await until('the quiet VM answers again', 5, bootId), boot, 'it did not carry on where it was');
  await sleep(HOUR / 2);
  assert.ok(await on(quiet), 'it was suspended again right after it was started');
}

const same = (what, a, b) => { assert.deepEqual(a, b, what); say(`ok: ${what}`); };

/** The features used by hand, on two small VMs. restartWeb: ends StackMini's web app and starts it again. */
async function checkEveryday(restartWeb) {
  const host = await freePort();
  const first = await makeVm('first', {}, [{ host, guest: 8080, proto: 'tcp' }]);
  const last = await makeVm('last', { memoryMB: 1536 });
  id = first;
  const patch = (vmId, body) => api('PATCH', `/api/vms/${vmId}`, body);
  const on = async (vmId) => (await api('GET', `/api/vms/${vmId}`)).status.running;
  const refused = async (method, p) => { await assert.rejects(api(method, p), /409 .* is protected/, `${method} ${p}`); };

  // a web page: a port in the VM, forwarded to this computer
  await inVm("mkdir -p /srv/www && echo 'hello from the VM' > /srv/www/index.html && systemd-run python3 -m http.server 8080 -d /srv/www");
  await patch(first, { links: [{ name: 'Hello', address: '8080' }] });
  const [link] = (await vm()).links;
  same('the web page is saved', [link.name, link.port], ['Hello', 8080]);
  await until('the web page opens through its port', 2, async () => (await (await fetch(`http://127.0.0.1:${host}${link.path}`, { signal: AbortSignal.timeout(5000) })).text()).trim() === 'hello from the VM');

  // a snapshot with a note, and protection
  await inVm('echo before > /srv/state; sync');
  await api('POST', `/api/vms/${first}/snapshots`, { name: 'noted', note: 'before the change' });
  same('the snapshot has its note', (await api('GET', `/api/vms/${first}/snapshots`)).map((x) => [x.name, x.note]), [['noted', 'before the change']]);
  await inVm('echo after > /srv/state; sync');
  const boot = await bootId();
  await patch(first, { protected: true });
  for (const [m, p] of [['DELETE', ''], ['DELETE', '?permanent=1'], ['POST', '/kill'], ['POST', '/reset'], ['POST', '/snapshots/noted/restore']]) await refused(m, `/api/vms/${first}${p}`);
  same('protected: still on, and nothing was put back', [await bootId(), await inVm('cat /srv/state')], [boot, 'after']);
  await patch(first, { protected: false });
  await api('POST', `/api/vms/${first}/snapshots/noted/restore`);
  await until('unprotected: it goes back to the snapshot', 5, async () => await inVm('cat /srv/state') === 'before');

  // saved commands, run on both
  const saved = await api('POST', '/api/commands', { name: 'Who', command: 'hostname; id -un' });
  const { command } = (await api('GET', '/api/commands')).find((c) => c.id === saved.id);
  for (const x of [first, last]) assert.match(await inVm(command, x), /\nroot$/);
  await api('DELETE', `/api/commands/${saved.id}`);
  same('a saved command runs on both and can be removed', await api('GET', '/api/commands'), []);

  const space = await api('GET', '/api/space');
  assert.deepEqual([space.machines, space.images, space.backups, space.trash].map((x) => x.error), [undefined, undefined, undefined, undefined]);
  const row = space.machines.items.find((m) => m.id === first);
  assert.ok(row.bytes > 100e6 && row.snapshots === 1 && row.snapshotMemoryBytes > 10e6 && space.freeBytes > 1e9 && space.images.bytes > 100e6, JSON.stringify(space));
  say(`ok: storage: this VM ${(row.bytes / 1e9).toFixed(1)} GB, its snapshot's memory ${(row.snapshotMemoryBytes / 1e6).toFixed(0)} MB, images ${(space.images.bytes / 1e9).toFixed(1)} GB`);

  // the start order: stops back to front, each when the one before is off
  await patch(first, { order: { n: 1, wait: 20 }, autostart: true });
  await patch(last, { order: { n: 2, wait: 0 }, autostart: true });
  const group = async (action) => {
    await api('POST', '/api/groups', { action, ids: [last, first] });
    return until(`the group: ${action}`, 6, async () => { const j = await api('GET', '/api/groups/latest'); return j.finished && j; }, 500);
  };
  let overlap = false;
  const watch = setInterval(async () => { try { if (!(await on(first)) && await on(last)) overlap = true; } catch { /* asked again in a moment */ } }, 1000);
  const stopped = await group('stop').finally(() => clearInterval(watch));
  assert.deepEqual(stopped.vms.map((v) => [v.name, v.state]), [['last', 'done'], ['first', 'done']], JSON.stringify(stopped));
  assert.equal(overlap, false, 'the first one was off while the last one was still on');
  await until('both are off', 3, async () => !(await on(first)) && !(await on(last)));
  const inTurn = async (what, start) => {
    const seen = {};
    await start();
    await until(what, 5, async () => { for (const x of [first, last]) if (!seen[x] && await on(x)) seen[x] = Date.now(); return seen[first] && seen[last]; }, 500);
    assert.ok(seen[last] - seen[first] >= 15_000, `only ${seen[last] - seen[first]} ms between them`);
  };
  await inTurn('they start in order with StackMini', restartWeb);
  await until('the first one answers', 25, bootId, 5000);
  await until('the last one answers', 25, () => bootId(last), 5000);
  for (const x of [first, last]) await inVm('systemctl is-system-running --wait || true', x); // Linux ignores a shutdown while it is still starting
  await group('stop');
  await until('both are off again', 3, async () => !(await on(first)) && !(await on(last)));
  await inTurn('they start in order as a group', () => api('POST', '/api/groups', { action: 'start', ids: [last, first] }));

  const all = await api('GET', '/api/vms');
  same('sorted by memory', sortVms(all, 'memory').map((v) => v.name), ['last', 'first']);
  same('sorted by name', sortVms(all, 'name').map((v) => v.name), ['first', 'last']);
  const changes = (await did('settings')).flatMap((e) => e.changes || []);
  for (const c of changes) say(`  activity: ${c}`);
  assert.ok(changes.length >= 5 && changes.some((c) => /protect/i.test(c)), JSON.stringify(changes));

  for (const x of [first, last]) { await api('POST', `/api/vms/${x}/kill`); await api('DELETE', `/api/vms/${x}?permanent=1`); }
  same('both are deleted', [await api('GET', '/api/vms'), (await api('GET', '/api/space')).machines.items], [[], []]);
}

async function main() {
  const [runnerPort, webPort, sshPort] = [await freePort(), await freePort(), await freePort()];
  const RUNNER_TOKEN = crypto.randomUUID();
  const ADMIN_PASSWORD = crypto.randomUUID();
  if (process.env.LIVE_IMAGE) {
    fs.mkdirSync(path.join(dir, 'vmm', 'isos'), { recursive: true });
    fs.copyFileSync(process.env.LIVE_IMAGE, path.join(dir, 'vmm', 'isos', path.basename(process.env.LIVE_IMAGE)), fs.constants.COPYFILE_FICLONE);
  }
  startProgram('runner', { VMM_DATA_DIR: path.join(dir, 'vmm'), TART_HOME: path.join(dir, 'tart'), RUNNER_PORT: String(runnerPort), RUNNER_TOKEN });
  base = `http://127.0.0.1:${webPort}`;
  await sleep(1500);
  const startWeb = () => startProgram('web', { DATA_DIR: path.join(dir, 'web'), LISTEN_HOST: '127.0.0.1', PORT: String(webPort), RUNNER_URL: `http://127.0.0.1:${runnerPort}`, RUNNER_TOKEN, ADMIN_PASSWORD,
    ...(process.env.LIVE_ONLY === 'idle' ? { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(CLOCK)}` } : {}) });
  let web = startWeb();
  await until('StackMini answers', 1, () => fetch(base), 200);
  const l = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }) });
  cookie = l.headers.get('set-cookie').split(';')[0];

  if (process.env.LIVE_ONLY === 'everyday') {
    await checkEveryday(async () => {
      web.kill();
      await new Promise((r) => web.once('exit', r));
      web = startWeb();
      await until('StackMini is back', 1, () => api('GET', '/api/vms'), 200);
    });
    return say('ALL OK');
  }
  if (process.env.LIVE_ONLY === 'idle') {
    await checkIdle();
    return say('ALL OK');
  }
  if (process.env.LIVE_ONLY === 'updates') {
    id = await makeVm('Live check');
    const boot = await bootId();
    await checkUpdates({ snapshot: true });
    await api('POST', `/api/vms/${id}/snapshots/${(await snaps())[0]}/restore`);
    assert.equal(await until('it is back at the snapshot', 5, bootId), boot);
    assert.equal(await inVm("dpkg-query -W -f '${Version}' live-check"), '1', 'the update is still there');
    return say('ALL OK');
  }

  ({ id } = await api('POST', '/api/vms/quick', { name: 'Live check', image: 'ubuntu-24.04', cpus: 2, memoryMB: 1024, diskGB: 8, sshPort,
    cloudInit: { username: 'live', password: crypto.randomUUID() } }));
  await until('the VM is set up and on', 20, async () => { const v = await vm(); if (v.pending?.stage === 'error') throw new Error(v.pending.error); return v.status.running; });
  await until('its guest agent answers', 25, bootId, 5000);

  const space = await until('the space inside it is known', 6, async () => (await vm()).status.space?.find((d) => d.mount === '/'));
  const real = Number(await inVm("df -B1 --output=avail / | tail -1"));
  say(`  free: StackMini ${(space.freeBytes / 1024 ** 3).toFixed(2)} GB, df ${(real / 1024 ** 3).toFixed(2)} GB of ${(space.totalBytes / 1024 ** 3).toFixed(2)} GB`);
  await until('its network traffic is measured', 5, async () => (await api('GET', '/api/stats')).vms[id].net);

  await api('POST', `/api/vms/${id}/snapshots`, { name: 'by-hand' });
  const boot = await bootId();
  for (const round of [1, 2]) {
    const before = (await vm()).lastAutoSnap?.slot;
    await api('PATCH', `/api/vms/${id}`, { autoSnap: { schedule: 'daily', time: inMinutes(2), weekday: 0, keep: 1 } });
    const s = await until(`automatic snapshot ${round}`, 5, async () => { const x = (await vm()).lastAutoSnap; return x && x.slot !== before && x; });
    assert.ok(s.ok, s.error);
  }
  await until('the first automatic snapshot is deleted', 1, async () => (await snaps()).length === 2);
  assert.ok((await snaps()).includes('by-hand'), 'the snapshot made by hand is gone');
  assert.equal(await bootId(), boot, 'a snapshot restarted the VM');
  await api('PATCH', `/api/vms/${id}`, { autoSnap: null });

  // after a live snapshot a restart is special on a Mac (runner/src/freshrestart.js), from inside too
  await inVm('systemd-run --on-active=2 --timer-property=AccuracySec=1s systemctl reboot');
  const rebooted = await until('it restarts from inside', 6, async () => { const b = await bootId(); return b !== boot && b; }, 5000);
  await api('POST', `/api/vms/${id}/snapshots`, { name: 'by-hand-2' });
  await checkUpdates({ snapshot: true });

  const h = await api('PUT', `/api/vms/${id}/health`, { health: { kind: 'agent', action: 'restart', minutes: 3 } });
  assert.equal(h.now.state, 'ok', JSON.stringify(h.now));
  // the timer's accuracy is a minute unless it's told otherwise
  await inVm('systemd-run --on-active=3 --timer-property=AccuracySec=1s systemctl stop qemu-guest-agent');
  await until('the health check sees that nothing answers', 5, async () => (await api('GET', `/api/vms/${id}/health`)).now.state === 'failing');
  assert.equal((await did('health')).length, 0, 'it did not wait');
  await until('it restarts the VM', 6, async () => (await did('health')).length === 1);
  say(`  ${(await did('health'))[0].did}`);
  await until('the VM answers again', 15, async () => (await api('GET', `/api/vms/${id}/health`)).now.state === 'ok');
  const second = await bootId();
  assert.notEqual(second, rebooted, 'it was not really restarted');
  await api('PUT', `/api/vms/${id}/health`, { health: null });

  await api('PUT', `/api/vms/${id}/timer`, { action: 'suspend', minutes: 1 });
  await until('a timer suspends it', 4, async () => (await vm()).status.suspended);
  await api('PUT', `/api/vms/${id}/timer`, { action: 'start', minutes: 1 });
  await until('a timer starts it', 4, async () => (await vm()).status.running);
  assert.equal(await until('it answers', 3, bootId), second, 'it did not carry on where it was');
  await api('PUT', `/api/vms/${id}/timer`, { action: 'shutdown', minutes: 1 });
  await until('a timer shuts it down', 5, async () => { const s = (await vm()).status; return !s.running && !s.suspended && !s.crashed; });
  await api('DELETE', `/api/vms/${id}?permanent=1`);
  say('ALL OK');
}

try {
  await main();
} catch (e) {
  process.exitCode = 1;
  say(`FAILED: ${e.message}`);
  // the end of what the VM wrote while it started: did it boot at all?
  try { console.log(fs.readFileSync(path.join(dir, 'vmm', 'vms', id, 'serial.log'), 'utf8').slice(-4000)); } catch { /* there is no VM */ }
  if (id) console.log(JSON.stringify(await vm().catch(() => null)), JSON.stringify(await api('GET', `/api/activity?vm=${id}`).catch(() => null)));
  console.log(output);
} finally { cleanUp(); }
