// App servers: the list of apps, what the server gets at its first start, and the API around it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BASE, cookie, bodies, running, runner, waitFor } from './web-app.js';
import { APPS, publicApps } from '../src/app-catalog.js';
import { appSetup } from '../src/app-setup.js';
import { readLook, cleanApps, MAX_APPS } from '../src/app-rules.js';
import { copyOf } from '../src/vm-copy.js';

const api = (method, p, body, headers = {}) => fetch(BASE + p, { method, headers: { cookie, 'x-vmm': '1', 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });

test('every app: its own ports, and a Compose file that publishes them', () => {
  const ports = APPS.flatMap((a) => [a.port, ...(a.ports || [])]);
  assert.equal(new Set(ports).size, ports.length, 'two apps use the same port');
  assert.equal(new Set(APPS.map((a) => a.id)).size, APPS.length);
  for (const a of APPS) {
    assert.match(a.id, /^[a-z0-9][a-z0-9-]*$/, 'the id is used in shell commands and as a folder');
    assert.ok(a.name && a.about && a.category && a.memoryMB > 0, a.id);
    for (const p of [a.port, ...(a.ports || [])]) assert.ok(a.compose.includes(`- "${p}:`), `${a.id} doesn't publish ${p}`);
    const services = a.compose.match(/^ {4}image: \S+$/gm).length;
    assert.equal(a.compose.match(/^ {4}restart: unless-stopped$/gm).length, services, `${a.id}: every container comes back after a restart`);
    assert.deepEqual([...new Set([...a.compose.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]))].filter((s) => !(a.secrets || []).includes(s)), [], `${a.id}: a password nobody makes`);
    if (a.login) assert.ok(a.secrets.includes(a.login.secret), a.id);
    assert.doesNotMatch(a.compose, /\t|undefined/, a.id);
  }
  assert.ok(!JSON.stringify(publicApps()).includes('image:'), 'the page gets no Compose files');
});

/** Runs the server's setup script in a folder, with stand-ins for Docker and the system's commands. */
function setUp(dir, ids, { failing = '' } = {}) {
  const at = (p) => path.join(dir, p);
  for (const f of appSetup(ids).files) {
    fs.mkdirSync(path.dirname(at(f.path)), { recursive: true });
    fs.writeFileSync(at(f.path), f.content.replace(/\/(opt\/apps|var\/lib\/stackmini-apps|usr\/local\/share\/stackmini-apps|srv\/media|etc\/systemd|etc\/resolv)/g, (_, p) => at(p)));
  }
  fs.mkdirSync(at('etc/systemd'), { recursive: true });
  fs.mkdirSync(at('bin'), { recursive: true });
  const fake = (name, text) => fs.writeFileSync(at(`bin/${name}`), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  fake('docker', `echo "$(basename "$PWD") $*" >> ${at('calls')}\n[ "$1 $2" = "compose pull" ] && [ "$(basename "$PWD")" = "${failing}" ] && exit 1\nexit 0`);
  for (const n of ['systemctl', 'chown', 'apt-get']) fake(n, 'exit 0');
  let code = 0;
  try { execFileSync('bash', [at('usr/local/sbin/stackmini-apps')], { env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}` }, stdio: 'ignore' }); } catch (e) { code = e.status; }
  const calls = fs.readFileSync(at('calls'), 'utf8');
  fs.rmSync(at('calls'));
  return { code, calls, read: (p) => fs.readFileSync(at(p), 'utf8'), at };
}

test('the setup: a failed download is tried again, and an app that ran is left alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-apps-'));
  try {
    const ids = ['grafana', 'jellyfin', 'nextcloud'];
    const one = setUp(dir, ids, { failing: 'jellyfin' });
    assert.equal(one.code, 1, 'systemd tries again after a failure');
    assert.equal(one.read('var/lib/stackmini-apps/jellyfin').trim(), 'failed');
    assert.equal(one.read('var/lib/stackmini-apps/nextcloud').trim(), 'done', 'the others go on');
    const env = one.read('opt/apps/nextcloud/.env');
    assert.match(env, /^PASSWORD=[A-Za-z0-9]{24}\nDB_PASSWORD=[A-Za-z0-9]{24}\n$/);
    assert.notEqual(env.match(/^PASSWORD=(.*)/m)[1], env.match(/DB_PASSWORD=(.*)/)[1]);
    assert.equal(fs.statSync(one.at('opt/apps/nextcloud/.env')).mode & 0o777, 0o600, 'only root reads the passwords');
    fs.appendFileSync(one.at('opt/apps/grafana/compose.yaml'), '# mine\n');
    const two = setUp(dir, ids);
    assert.equal(two.code, 0);
    assert.doesNotMatch(two.calls, /^(grafana|nextcloud) compose (pull|up)/m, 'apps that ran are not started again');
    assert.match(two.calls, /^jellyfin compose up/m);
    assert.match(two.read('opt/apps/grafana/compose.yaml'), /# mine/, 'a changed file stays changed');
    assert.equal(two.read('opt/apps/nextcloud/.env'), env, 'the passwords stay the same');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what a server says about its apps', () => {
  assert.deepEqual(readLook('docker done\njellyfin done 1 1\nnextcloud done 2 1\nimmich installing 0 0\ngitea failed 0 0\nplex waiting 0 0\nnot-an-app done 1 1\n'),
    { docker: 'done', apps: { jellyfin: 'running', nextcloud: 'stopped', immich: 'installing', gitea: 'failed', plex: 'waiting' } });
  assert.deepEqual(readLook(''), { docker: 'waiting', apps: {} });
});

test('which servers can have apps', () => {
  const ok = { image: 'ubuntu-26.04', network: 'nat' };
  assert.deepEqual(cleanApps(undefined, ok), []);
  assert.deepEqual(cleanApps(['jellyfin', 'jellyfin'], ok), ['jellyfin']);
  for (const wrong of ['jellyfin', ['nope'], ['$(reboot)'], [1], APPS.slice(0, MAX_APPS + 1).map((a) => a.id)]) assert.throws(() => cleanApps(wrong, ok), { status: 400 });
  for (const other of [{ image: 'fedora' }, { rosetta: true }, { network: 'none' }, { customUserData: '#cloud-config' }]) assert.throws(() => cleanApps(['jellyfin'], { ...ok, ...other }), { status: 400 });
});

test('making a server with apps: free ports, the setup in its first start, and its passwords only when asked for', async () => {
  const handlers = runner.listeners('request');
  runner.removeAllListeners('request');
  const commands = [];
  let old = true;
  runner.on('request', (req, res) => {
    const say = (out) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
    const exec = req.url.match(/\/exec(\/\d+)?$/);
    if (req.url === '/api/info') return say({ hostArch: 'aarch64', engines: {}, ...(old ? {} : { apps: true }) });
    if (req.url === '/api/isos' && req.method === 'GET') return say({ isos: [{ name: 'ubuntu-26.04-server-cloudimg-arm64.img', size: 1, kind: 'disk' }], downloads: [] });
    if (req.url !== '/api/ports/busy' && !exec) return handlers.forEach((h) => h(req, res));
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      if (req.url === '/api/ports/busy') return say({ busy: JSON.parse(body).ports.filter((p) => [2222, 8096].includes(p)) });
      if (exec[1]) return say({ done: true, code: 0, output: /^sed/.test(commands.at(-1)) ? 'made-in-the-server\n' : 'docker done\njellyfin done 1 1\ngrafana done 1 1\n' });
      commands.push(JSON.parse(body).command);
      say({ pid: 5 });
    });
  });
  try {
    const wanted = { image: 'ubuntu-26.04', name: 'Apps', apps: ['jellyfin', 'grafana'], cloudInit: { username: 'dev', password: 'x' } };
    const refused = await api('POST', '/api/vms/quick', wanted);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /Restart the runner/, 'an older runner would leave the apps out');
    old = false;
    const vm = await (await api('POST', '/api/vms/quick', wanted)).json();
    assert.deepEqual(vm.apps, ['jellyfin', 'grafana']);
    const to = (guest) => vm.portForwards.find((f) => f.guest === guest)?.host;
    assert.equal(to(8096), 8097, "8096 is another program's");
    assert.equal(to(3000), 3000);
    assert.equal(to(22), 2223, 'and so is 2222');
    assert.ok(!JSON.stringify(vm).includes('compose.yaml'), 'the list of VMs stays small');
    assert.ok(await waitFor(() => bodies[`POST /api/vms/${vm.id}/prepare`]));
    const { cloudInit } = JSON.parse(bodies[`POST /api/vms/${vm.id}/prepare`]);
    assert.ok(cloudInit.files.some((f) => f.path.endsWith('/jellyfin/compose.yaml') && f.content.includes('jellyfin/jellyfin')));
    assert.ok(cloudInit.commands.some((c) => c.includes('stackmini-apps.service')));
    assert.deepEqual(copyOf(vm).apps, vm.apps, 'a copy has the same apps');

    assert.ok(await waitFor(async () => !(await (await api('GET', `/api/vms/${vm.id}`)).json()).pending));
    running.add(vm.id);
    assert.deepEqual(await (await api('GET', `/api/vms/${vm.id}/apps`)).json(), { answers: true, docker: 'done', apps: { jellyfin: 'running', grafana: 'running' } });
    assert.deepEqual(await (await api('POST', `/api/vms/${vm.id}/apps/grafana/password`, {})).json(), { user: 'admin', password: 'made-in-the-server' });
    assert.match(commands.at(-1), /\/opt\/apps\/grafana\/\.env$/);
    assert.equal((await api('POST', `/api/vms/${vm.id}/apps/jellyfin/password`, {})).status, 404, 'it asks for one itself');
    assert.equal((await api('POST', `/api/vms/${vm.id}/apps/gitea/password`, {})).status, 404, 'not on this server');
    const activity = JSON.stringify(await (await api('GET', `/api/activity?vm=${vm.id}`)).json());
    assert.ok(activity.includes('app-password') && !activity.includes('made-in-the-server'));
    assert.equal((await api('PATCH', `/api/vms/${vm.id}`, { apps: ['gitea'] })).status, 200);
    assert.deepEqual((await (await api('GET', `/api/vms/${vm.id}`)).json()).apps, ['jellyfin', 'grafana'], "apps can't be changed as a setting");
    const { token } = await (await api('POST', '/api/tokens', { name: 'script' })).json();
    assert.equal((await api('POST', `/api/vms/${vm.id}/apps/grafana/password`, {}, { cookie: '', authorization: `Bearer ${token}` })).status, 403);
  } finally {
    runner.removeAllListeners('request');
    handlers.forEach((h) => runner.on('request', h));
  }
});
