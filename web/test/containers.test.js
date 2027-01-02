// Your own containers on a Linux machine: what is sent, what it says back, its ports, and the API.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';

process.env.CONTAINERS_POLL_MS = '20';
const { api, bodies, busyPorts, calls, dataDir, running, runner, waitFor, BASE } = await import('./web-app.js');
const { deployCommands, look, readLook, NAME_RE, removal } = await import('../src/container-script.js');

const COMPOSE = 'services:\n  jellyfin:\n    image: jellyfin/jellyfin:latest\n    ports:\n      - "8096:8096"\n';
const json = async (r) => ({ status: r.status, ...(await (await r).json()) });
const box = (state, ports, { code = 0, mode = 'bridge', exposed = null } = {}) => JSON.stringify([state, code, mode, ports, exposed]);
const JELLYFIN = box('running', { '8096/tcp': [{ HostIp: '0.0.0.0', HostPort: '8096' }, { HostIp: '::', HostPort: '8096' }], '7359/udp': [{ HostIp: '', HostPort: '7359' }], '9/tcp': null, '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5432' }] });

test('what is sent: short commands that are valid shell, and the files arrive whole', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-containers-'));
  try {
    // text that doesn't pack well, and would do harm as a part of a command
    const big = `# '$(touch ${dir}/harm)' "\`\n${Array.from({ length: 400 }, (_, i) => `# ${Math.sin(i)} ${Math.cos(i)}`).join('\n')}\n`;
    const commands = deployCommands('jellyfin', { 'compose.yaml': COMPOSE + big, '.env': 'A=1\n' });
    assert.ok(commands.length > 2);
    fs.mkdirSync(`${dir}/bin`);
    fs.writeFileSync(`${dir}/bin/systemctl`, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    fs.writeFileSync(`${dir}/bin/systemd-run`, `#!/bin/sh\necho "$@" > ${dir}/started\n`, { mode: 0o755 });
    for (const c of commands) {
      assert.ok(c.length <= 4000, 'the runner takes 4000 characters');
      execFileSync('/bin/sh', ['-c', c.replaceAll('/run/stackmini-containers', `${dir}/run`)], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } });
    }
    assert.equal(fs.readFileSync(`${dir}/run/jellyfin/new/compose.yaml`, 'utf8'), COMPOSE + big);
    assert.equal(fs.readFileSync(`${dir}/run/jellyfin/new/.env`, 'utf8'), 'A=1\n');
    assert.equal(fs.statSync(`${dir}/run/jellyfin/new/.env`).mode & 0o777, 0o600, 'only root reads the passwords');
    assert.match(fs.readFileSync(`${dir}/started`, 'utf8'), /^(?=.*--property=RefuseManualStop=yes ).*run\.sh jellyfin$/m);
    assert.ok(!fs.existsSync(`${dir}/harm`));
    execFileSync('bash', ['-n', `${dir}/run/jellyfin/run.sh`]);
    for (const c of [look(['a', 'b']), removal('a', true), removal('a', false)]) assert.equal(spawnSync('/bin/sh', ['-n', '-c', c]).status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  for (const name of ['../x', 'a b', 'A', '', '-rf', 'a;b', 'x'.repeat(41), 'a\nb']) assert.ok(!NAME_RE.test(name), name);
});

test('a container whose file has a mistake can be removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-containers-'));
  try {
    fs.mkdirSync(`${dir}/bin`);
    // like Docker: a file with a mistake stops every command that reads it
    fs.writeFileSync(`${dir}/bin/docker`, `#!/bin/sh
case "$*" in *' -f '*) file=compose.yaml ;; *) [ -e compose.yaml ] && file=compose.yaml ;; esac
[ -n "$file" ] && grep -q mistake $file && { echo 'yaml: line 1' >&2; exit 15; }
case "$*" in *' down '*) echo "$@" >> ${dir}/log ;; esac
exit 0
`, { mode: 0o755 });
    const remove = (data) => spawnSync('/bin/sh', ['-c', removal('web', data).replaceAll('/opt/apps', dir)], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, encoding: 'utf8' });
    for (const [text, data, down] of [['mistake', true, 'compose -p web down --remove-orphans --volumes'], ['mistake', false, 'compose -p web down --remove-orphans'], ['services: {}', true, 'compose -p web -f compose.yaml down --remove-orphans --volumes']]) {
      fs.mkdirSync(`${dir}/web`, { recursive: true });
      fs.writeFileSync(`${dir}/web/.stackmini-container`, '');
      fs.writeFileSync(`${dir}/web/compose.yaml`, text);
      const r = remove(data);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(fs.readFileSync(`${dir}/log`, 'utf8').trim().split('\n').at(-1), down);
      assert.equal(fs.existsSync(`${dir}/web`), !data);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what a machine says about its containers: their state and the ports that others can reach', () => {
  const seen = readLook(['@jellyfin', JELLYFIN, '@host', box('running', {}, { mode: 'host', exposed: { '8123/tcp': {} } }), '@once', box('exited', {}), box('running', {}),
    '@half', box('running', {}), box('exited', {}, { code: 1 }), '@loop', box('restarting', {}), '@gone', 'WARNING: something'].join('\n'));
  assert.deepEqual(seen.jellyfin, { state: 'running', ports: [{ proto: 'tcp', port: 8096, inside: 8096 }, { proto: 'udp', port: 7359, inside: 7359 }] }, 'not the database that only the machine itself reaches');
  assert.deepEqual(seen.host.ports, [{ proto: 'tcp', port: 8123, inside: 8123 }]);
  assert.deepEqual(['once', 'half', 'loop', 'gone'].map((n) => seen[n].state), ['running', 'partly', 'restarting', 'stopped']);
});

// a made-up machine that answers through its guest agent
const machine = { ran: [], code: '0', out: '@jellyfin', live: 200, alive: true };
before(() => {
  const handlers = runner.listeners('request');
  runner.removeAllListeners('request');
  runner.on('request', (req, res) => {
    const say = (out, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
    const exec = req.url.match(/\/exec(\/\d+)?$/);
    if (!exec && !(req.url.endsWith('/forwards/live') && machine.live !== 200)) return handlers.forEach((h) => h(req, res));
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      if (!exec) return say({ error: 'not found' }, machine.live);
      if (!machine.alive) return say({ error: 'The guest agent is not answering' }, 503);
      if (!exec[1]) { machine.ran.push(JSON.parse(body).command); return say({ pid: machine.ran.length }); }
      const c = machine.ran[Number(exec[1].slice(1)) - 1];
      say({ done: true, code: 0, output: /cat code/.test(c) ? `${machine.code}\nthe log` : /docker inspect/.test(c) ? machine.out
        : /gzip -c/.test(c) ? `compose.yaml ${gzipSync(COMPOSE).toString('base64')}` : '' });
    });
  });
});
const make = async (name, more = {}) => {
  const vm = await json(await api('POST', '/api/vms', { name, os: 'linux', cpus: 1, memoryMB: 1024, diskGB: 8, ...more }));
  assert.ok(await waitFor(async () => !(await json(await api('GET', `/api/vms/${vm.id}`))).pending));
  return vm.id;
};
const saved = async (id) => json(await api('GET', `/api/vms/${id}`));
const finished = (id) => waitFor(async () => ['done', 'failed'].includes((await json(await api('GET', `/api/vms/${id}/containers`))).job?.state));

test('deploying Jellyfin: its ports open while the machine runs, and close when it is removed', async () => {
  const id = await make('Docker box', { portForwards: [{ proto: 'tcp', host: 2299, guest: 22 }] });
  const url = `/api/vms/${id}/containers`;
  const ask = { name: 'jellyfin', compose: COMPOSE, env: 'SECRET=in-the-machine-only' };
  assert.match((await json(await api('POST', url, ask))).error, /Start the machine first/);
  running.add(id);
  busyPorts.push(8096); // another program on the Mac has it
  machine.out = `@jellyfin\n${JELLYFIN}`;
  assert.equal((await api('POST', url, ask)).status, 200);
  assert.ok(await finished(id));
  const now = await json(await api('GET', url));
  assert.equal(now.job.state, 'done', now.job.error);
  assert.deepEqual(now.containers[0], { name: 'jellyfin', kind: 'compose', state: 'running', ports: [{ proto: 'tcp', port: 8096, inside: 8096, ready: true }, { proto: 'udp', port: 7359, inside: 7359, ready: true }] });
  const vm = await saved(id);
  assert.deepEqual(vm.portForwards.slice(1), [{ proto: 'tcp', guest: 8096, host: 8097 }, { proto: 'udp', guest: 7359, host: 7359 }]);
  assert.deepEqual(JSON.parse(bodies[`POST /api/vms/${id}/forwards/live`]).add, vm.portForwards.slice(1));
  const asForm = vm.portForwards.map(({ proto, host, guest }) => ({ proto, host, guest }));
  assert.equal((await api('PATCH', `/api/vms/${id}`, { notes: 'x', portForwards: asForm })).status, 200, 'Settings can be saved while it runs');
  // a port that was closed by hand isn't opened again
  const before = calls.length;
  await api('GET', url);
  assert.ok(!calls.slice(before).some((c) => c.includes('forwards/live')));

  assert.match((await json(await api('POST', url, ask))).error, /already has a container called jellyfin/);
  assert.equal((await json(await api('GET', `${url}/jellyfin`))).compose, COMPOSE);
  assert.equal((await api('GET', `${url}/other`)).status, 404);
  for (const f of ['vms.json', 'audit.log']) assert.ok(!fs.readFileSync(path.join(dataDir, f), 'utf8').includes('in-the-machine-only'), `${f} has no secrets`);

  assert.equal((await api('DELETE', `${url}/jellyfin`, { data: false })).status, 200);
  assert.doesNotMatch(machine.ran.at(-1), /rm -rf|--volumes/, 'its data stays unless you say so');
  const left = await saved(id);
  assert.deepEqual(left.portForwards, vm.portForwards.slice(0, 1), 'SSH stays');
  assert.deepEqual(left.containers, []);
  busyPorts.length = 0;
});

test('a port that an edited file no longer has is closed again', async () => {
  const id = await make('Edited box', { portForwards: [{ proto: 'tcp', host: 2298, guest: 9001 }] });
  const url = `/api/vms/${id}/containers`;
  running.add(id);
  const shows = (state, ...ports) => { machine.out = `@edited\n${box(state, Object.fromEntries(ports.map((p) => [`${p}/tcp`, [{ HostIp: '0.0.0.0', HostPort: String(p) }]])))}`; };
  const deploy = async () => {
    assert.equal((await api('POST', url, { name: 'edited', compose: COMPOSE, replace: true })).status, 200);
    assert.ok(await finished(id));
    return (await saved(id)).portForwards.map((f) => f.guest);
  };
  shows('running', 9001, 9002);
  assert.deepEqual(await deploy(), [9001, 9002]);
  shows('restarting');
  assert.deepEqual(await deploy(), [9001, 9002], 'one that is not up shows no ports, so nothing is closed');
  shows('running', 9003);
  assert.deepEqual(await deploy(), [9001, 9003], 'your own forward stays');
  shows('running', 9002);
  assert.deepEqual(await deploy(), [9001, 9002], 'and it opens when the file has it again');
});

test('a Dockerfile, a failure, and an older runner say what is going on', async () => {
  const id = await make('Second box');
  const url = `/api/vms/${id}/containers`;
  running.add(id);
  machine.code = '1';
  await api('POST', url, { name: 'web', kind: 'dockerfile', dockerfile: 'FROM nginx\nEXPOSE 80 443/tcp \\\n  9000-9002/udp\n' });
  assert.ok(await finished(id));
  const packed = [...machine.ran.join('\n').matchAll(/printf %s '([^']+)' >> \S+\/web\/new\/compose\.yaml\.b64/g)].map((m) => m[1]).join('');
  const file = gunzipSync(Buffer.from(packed, 'base64')).toString();
  assert.deepEqual(file.match(/"\d+:.*(?=")/g), ['"80:80', '"443:443/tcp', '"9000:9000/udp', '"9001:9001/udp', '"9002:9002/udp'], 'also a range, and a line that goes on');
  assert.match(file, /^services:\n {2}"web":\n/, 'a name like 123 stays text');
  let now = await json(await api('GET', url));
  assert.match(now.containers[0].error, /The log says why/);
  assert.equal(now.job.log, 'the log');

  machine.code = '0';
  machine.live = 404;
  machine.out = `@web\n${box('running', { '80/tcp': [{ HostIp: '', HostPort: '80' }] })}`;
  await api('POST', url, { name: 'web', kind: 'dockerfile', dockerfile: 'FROM nginx\n', port: '80', replace: true });
  assert.ok(await finished(id));
  now = await json(await api('GET', url));
  assert.match(now.portsError, /Restart the runner/);
  assert.equal((await saved(id)).portForwards.length, 0, 'nothing is saved that is not open');
  machine.live = 200;
  now = await json(await api('GET', url));
  assert.equal(now.portsError, undefined);
  assert.deepEqual(now.portForwards, [{ proto: 'tcp', guest: 80, host: 8080 }], 'low ports move up');

  const { token } = await json(await api('POST', '/api/tokens', { name: 'script' }));
  assert.equal((await fetch(BASE + url, { headers: { authorization: `Bearer ${token}` } })).status, 403);
});

test('what is refused before anything is sent', async () => {
  const id = await make('Third box');
  running.add(id);
  const url = `/api/vms/${id}/containers`;
  const before = machine.ran.length;
  for (const [what, why] of [[{ name: '$(reboot)', compose: COMPOSE }, /Names use/], [{ name: 'a', compose: 'hello' }, /services:/], [{ name: 'a', compose: 'FROM nginx\n' }, /Choose Dockerfile/],
    [{ name: 'a', kind: 'dockerfile', dockerfile: 'RUN x' }, /FROM/], [{ name: 'a', kind: 'dockerfile', dockerfile: 'FROM x', port: '99999' }, /Ports look like/],
    [{ name: 'a', compose: `services:\n${'#'.repeat(70000)}` }, /64 KB/]]) {
    const r = await json(await api('POST', url, what));
    assert.equal(r.status, 400);
    assert.match(r.error, why);
  }
  assert.equal(machine.ran.length, before);
  const alone = await make('No internet', { network: { mode: 'internal' } });
  assert.match((await json(await api('POST', `/api/vms/${alone}/containers`, { name: 'a', compose: COMPOSE }))).error, /needs the internet/);
  assert.equal((await api('GET', '/api/apps/pihole/compose')).status, 404, 'it needs changes to the server itself');
  const start = await json(await api('GET', '/api/apps/immich/compose'));
  assert.match(start.env, /^DB_PASSWORD=[0-9a-f]{36}$/m);
  // from version 18 on, PostgreSQL doesn't start with its data one folder deeper
  const { APPS } = await import('../src/app-catalog.js');
  for (const { id, compose } of APPS) {
    if (Number(/image: \S*postgres:(\d+)/.exec(compose)?.[1]) >= 18) assert.match(compose, /:\/var\/lib\/postgresql$/m, id);
  }
});
