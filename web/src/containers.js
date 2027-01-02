// Your own containers on a Linux machine: a Compose file or a Dockerfile, deployed through its guest
// agent (container-script.js). StackMini keeps their names and ports; the files, which can hold
// passwords, stay in the machine.
import express from 'express';
import crypto from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { saveDb, findVm, vmOf, runner, wrap, bad, audit, statusOf, sleep } from './core.js';
import { vmForRun, runInVm } from './run-command.js';
import { usedHostPorts, freePort } from './vm-fields.js';
import { appById } from './app-catalog.js';
import { readProgress } from './updates-script.js';
import { alertOwner } from './alerts.js';
import { NAME_RE, deployCommands, progress, look, readLook, readFiles, logOf, removal } from './container-script.js';

const POLL_MS = parseInt(process.env.CONTAINERS_POLL_MS, 10) || 3000;
const LONGEST_MS = 2 * 3600e3;
const MAX = 20, MAX_FILE = 64 * 1024, MAX_FORWARDS = 20;
const jobs = new Map(); // VM id -> { name, state: waiting | installing | done | failed, log?, error? }
const BUSY = ['waiting', 'installing'];
const opening = new Map(); // VM id -> the promise of its ports being opened
const key = (p) => `${p.proto}:${p.port ?? p.guest}`;

// ---------- what was asked for ----------
function text(input, what, max = MAX_FILE) {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string' || input.includes('\0')) throw bad(`${what} isn't plain text`);
  const out = input.replace(/\r\n?/g, '\n');
  if (Buffer.byteLength(out) > max) throw bad(`${what} can be at most ${max / 1024} KB`);
  return out && !out.endsWith('\n') ? `${out}\n` : out;
}

const MAX_RANGE = 20; // a container can't have more ports opened than that anyway
/** The ports a Dockerfile EXPOSEs, as it writes them (80, 53/udp). A range becomes its ports. */
function exposed(dockerfile) {
  const lines = dockerfile.replace(/\\[ \t]*\n/g, ' ');
  return [...lines.matchAll(/^\s*EXPOSE\s+(.+)$/gim)].flatMap((m) => m[1].trim().split(/\s+/)).flatMap((p) => {
    const m = /^(\d+)(?:-(\d+))?(\/(?:tcp|udp))?$/i.exec(p);
    if (!m) return [];
    const [from, to] = [Number(m[1]), Number(m[2] || m[1])];
    return Array.from({ length: Math.min(Math.max(to - from + 1, 0), MAX_RANGE) }, (_, i) => `${from + i}${m[3] || ''}`);
  });
}

/** The Compose file around a Dockerfile: its ports are the ones given, or those it says it EXPOSEs. */
function composeFor(name, dockerfile, port) {
  const given = String(port ?? '').trim();
  const found = given ? given.split(/[\s,]+/) : exposed(dockerfile);
  const ports = [...new Set(found)].map((p) => {
    const m = /^(\d{1,5})(?::(\d{1,5}))?(\/(?:tcp|udp))?$/i.exec(p);
    const [outside, inside] = m ? [Number(m[1]), Number(m[2] || m[1])] : [];
    if (![outside, inside].every((n) => n > 0 && n < 65536)) throw bad('Ports look like 8080, or 8080:80 when the program listens on another one');
    return `      - "${outside}:${inside}${(m[3] || '').toLowerCase()}"\n`;
  });
  return `services:\n  "${name}":\n    build: .\n${ports.length ? `    ports:\n${ports.join('')}` : ''}    restart: unless-stopped\n`;
}

function cleanRequest(b, vm) {
  const name = String(b.name ?? '').trim();
  if (!NAME_RE.test(name)) throw bad('Names use lowercase letters, digits, - and _, such as jellyfin');
  if (vm.apps?.includes(name)) throw bad(`This server already has ${appById(name)?.name || name} from the app list. Choose another name.`);
  const kind = b.kind === 'dockerfile' ? 'dockerfile' : 'compose';
  const files = {};
  if (kind === 'dockerfile') {
    files.Dockerfile = text(b.dockerfile, 'The Dockerfile');
    if (!/^\s*FROM\s+\S/im.test(files.Dockerfile)) throw bad('A Dockerfile needs a line that starts with FROM');
    files['compose.yaml'] = composeFor(name, files.Dockerfile, b.port);
  } else {
    files['compose.yaml'] = text(b.compose, 'The Compose file');
    if (/^\s*FROM\s+\S/im.test(files['compose.yaml']) && !/^services:/m.test(files['compose.yaml'])) throw bad('This looks like a Dockerfile. Choose Dockerfile above.');
    if (!/^(services|include):/m.test(files['compose.yaml'])) throw bad('A Compose file needs a line that says services:');
  }
  const env = text(b.env, 'The .env file', 16 * 1024);
  if (env.trim()) files['.env'] = env;
  return { name, kind, files, port: kind === 'dockerfile' ? String(b.port ?? '').trim() : '' };
}

function linuxVm(id) {
  const vm = findVm(id);
  if (!vm) throw bad('not found', 404);
  if (vm.os !== 'linux' || vm.engine !== 'qemu') throw bad('Containers can be deployed on Linux machines, but not on ones with Rosetta');
  if (vm.template) throw bad("It's a template. Make a machine from it first.");
  if (vm.isolated) throw bad("It's isolated, so nothing is run in it from here");
  if (!['nat', 'bridged'].includes(vm.network?.mode || 'nat')) throw bad('Containers are downloaded, so the machine needs the internet: use NAT or Bridged');
  return vm;
}
const isNat = (vm) => (vm.network?.mode || 'nat') === 'nat';

// ---------- ports ----------
/** Opens the containers' new ports on the Mac, while the machine runs. A port is opened once: closed by hand, it stays closed. */
async function openNew(vm, seen) {
  const forwards = vm.portForwards || [];
  const add = [];
  const used = usedHostPorts();
  const news = [];
  for (const c of vm.containers || []) {
    for (const p of seen[c.name]?.ports || []) {
      if ((c.ports || []).some((o) => key(o) === key(p)) || news.some((n) => n.c === c && key(n.p) === key(p))) continue;
      news.push({ c, p });
      const there = [...forwards, ...add].some((f) => f.proto === p.proto && f.guest === p.port);
      if (isNat(vm) && !there) add.push({ proto: p.proto, guest: p.port, host: freePort(p.port < 1024 ? p.port + 8000 : p.port, used, p.proto) });
    }
  }
  if (!news.length) return;
  if (forwards.length + add.length > MAX_FORWARDS) throw bad(`A machine can have ${MAX_FORWARDS} forwarded ports. Remove some under Settings, Network, or publish fewer in the file.`);
  if (add.length) {
    for (let i = 0; ; i++) { // ports of other programs on the Mac
      const { busy } = await runner('POST', '/api/ports/busy', { ports: add.filter((f) => f.proto === 'tcp').map((f) => f.host) });
      if (!busy.length) break;
      if (i >= 20) throw bad("Couldn't find free ports on the Mac");
      for (const f of add) if (f.proto === 'tcp' && busy.includes(f.host)) f.host = freePort(f.host + 1, used);
    }
    await runner('POST', `/api/vms/${vm.id}/forwards/live`, { add }).catch((e) => {
      throw e.status === 404 ? bad('Restart the runner on the Mac: the one that runs now is older and can\'t open ports while a machine runs') : e;
    });
    // in the order of validateVm: another one counts as a change when Settings is saved
    vm.portForwards = [...(vm.portForwards || []), ...add.map(({ proto, host, guest }) => ({ proto, host, guest }))];
  }
  for (const { c, p } of news) c.ports = [...(c.ports || []), { ...p, ...(add.some((f) => key(f) === key(p)) ? { opened: true } : {}) }];
  saveDb();
}
function openPorts(vm, seen) {
  if (!opening.has(vm.id)) opening.set(vm.id, openNew(vm, seen).then(() => null, (e) => e.message).finally(() => opening.delete(vm.id)));
  return opening.get(vm.id);
}

/** Closes the ports that were opened for these containers and that no other one uses. */
async function closePorts(vm, ports) {
  const others = new Set((vm.containers || []).flatMap((c) => (c.ports || []).map(key)));
  const gone = new Set(ports.filter((p) => p.opened && !others.has(key(p))).map(key));
  const remove = (vm.portForwards || []).filter((f) => gone.has(key({ proto: f.proto, port: f.guest })));
  if (!remove.length) return;
  try {
    await runner('POST', `/api/vms/${vm.id}/forwards/live`, { remove });
    vm.portForwards = vm.portForwards.filter((f) => !remove.includes(f));
    saveDb();
  } catch (e) { console.error(`containers: ${vm.name}: its ports stay open: ${e.message}`); }
}

// ---------- deploying ----------
/** A machine that was just made takes a while until its guest agent answers. */
async function untilItAnswers(id) {
  const vm = findVm(id);
  const patience = Date.now() - Date.parse(vm?.createdAt || 0) < 3600e3 ? 45 * 60e3 : 2 * 60e3;
  for (const end = Date.now() + patience; ;) {
    const now = findVm(id);
    if (!now) throw new Error('The machine was deleted');
    if (now.pending?.stage === 'error') throw new Error("The machine couldn't be set up");
    if (now.startError) throw new Error("The machine didn't start");
    try {
      vmForRun(id);
      await runInVm(id, 'true');
      return;
    } catch (e) {
      if (e.status === 501 || Date.now() > end) throw e;
    }
    await sleep(POLL_MS);
  }
}

async function follow(vm, entry, job) {
  job.state = 'installing';
  let missed = 0;
  for (const end = Date.now() + LONGEST_MS; ; await sleep(POLL_MS)) {
    let now;
    try {
      now = readProgress((await runInVm(vm.id, progress(entry.name))).output);
      missed = 0;
    } catch (e) {
      if (!findVm(vm.id)) throw new Error('The machine was deleted');
      if (++missed >= 15) throw new Error(`The machine stopped answering (${e.message}). It may still be going on in it.`);
      continue;
    }
    job.log = now.log;
    if (now.done && now.code === null) throw new Error('The machine restarted before this was finished. Deploy it again.');
    if (now.done && now.code !== 0) throw new Error("It didn't start. The log says why.");
    if (now.done) break;
    if (Date.now() > end) throw new Error('Still going on after 2 hours. StackMini stopped waiting, but it goes on in the machine.');
  }
  const seen = readLook((await runInVm(vm.id, look([entry.name]))).output);
  await openPorts(vm, seen);
  // the ones that an edited file no longer has; a container that isn't up shows none, so that says nothing
  const now = seen[entry.name];
  if (now?.state !== 'running') return;
  const left = (entry.ports || []).filter((p) => !now.ports.some((o) => key(o) === key(p)));
  if (!left.length) return;
  entry.ports = entry.ports.filter((p) => !left.includes(p));
  await closePorts(vm, left);
}

async function send(vm, entry, files) {
  await untilItAnswers(vm.id);
  for (const command of deployCommands(entry.name, files)) {
    const r = await runInVm(vm.id, command);
    if (r.code !== 0) throw new Error(r.output || `The files couldn't be sent (${r.code})`);
  }
  entry.deploying = 'installing';
  saveDb();
}

function begin(req, vm, entry, work) {
  const job = { name: entry.name, state: 'waiting' };
  jobs.set(vm.id, job);
  work(job).then(() => {
    job.state = 'done';
    delete entry.error;
  }, (e) => {
    Object.assign(job, { state: 'failed', error: e.message });
    entry.error = e.message;
    console.error(`containers: ${vm.name}: ${entry.name}: ${e.message}`);
    alertOwner('failed', `${entry.name} couldn't be deployed on ${vm.name}`, e.message, { vm });
  }).finally(() => {
    delete entry.deploying;
    if (findVm(vm.id)) saveDb();
    audit(req, 'container-deploy', vm, { did: entry.name, ...(job.error ? { error: job.error } : {}) });
  });
}

/** StackMini restarted while something was being deployed: go on watching it. */
function pickUp(vm) {
  if (jobs.has(vm.id)) return;
  const entry = (vm.containers || []).find((c) => c.deploying);
  if (!entry) return;
  if (entry.deploying === 'installing') return begin(null, vm, entry, (job) => follow(vm, entry, job));
  delete entry.deploying;
  entry.error = 'StackMini restarted before the file was sent. Deploy it again.';
  saveDb();
}

// ---------- the API ----------
export const containersRoutes = express.Router();
containersRoutes.use('/api/vms/:id/containers', (req, res, next) => (req.viaToken ? res.status(403).json({ error: 'Containers are looked after from a signed-in browser, not with an API token' }) : next()));

/** An app of the list as a start for your own file, with new passwords. */
containersRoutes.get('/api/apps/:app/compose', wrap(async (req, res) => {
  const app = appById(req.params.app);
  if (!app || app.freesDns) throw bad('not found', 404);
  const env = (app.secrets || []).map((s) => `${s}=${crypto.randomBytes(18).toString('hex')}\n`).join('');
  res.json({ name: app.id, compose: app.compose, env });
}));

containersRoutes.get('/api/vms/:id/containers', wrap(async (req, res) => {
  const vm = vmOf(req);
  pickUp(vm);
  const list = vm.containers || [];
  const job = jobs.get(vm.id) || null;
  const out = { job, answers: false, portForwards: vm.portForwards || [], containers: list.map(({ name, kind, ports, error }) => ({ name, kind, ports: ports || [], error })) };
  if (!list.length) return res.json(out);
  try {
    vmForRun(vm.id);
    const seen = readLook((await runInVm(vm.id, look(list.map((c) => c.name)))).output);
    out.answers = true;
    const portsError = BUSY.includes(job?.state) ? null : await openPorts(vm, seen);
    if (portsError) out.portsError = portsError;
    out.containers = (vm.containers || []).map(({ name, kind, ports, error }) => ({ name, kind, error, state: seen[name]?.state || 'stopped',
      // the ones it has now; "opened" is for closing them again
      ports: (seen[name]?.ports || []).map((p) => ({ ...p, ready: (ports || []).some((o) => key(o) === key(p)) })) }));
    out.portForwards = vm.portForwards || [];
  } catch { /* it's off, or still starting */ }
  res.json(out);
}));

containersRoutes.post('/api/vms/:id/containers', wrap(async (req, res) => {
  const vm = linuxVm(req.params.id);
  const b = req.body || {};
  const { name, kind, files, port } = cleanRequest(b, vm);
  if (BUSY.includes(jobs.get(vm.id)?.state)) throw bad(`This machine is busy with ${jobs.get(vm.id).name}. Try again when that is done.`, 409);
  const old = (vm.containers || []).find((c) => c.name === name);
  if (old && b.replace !== true) throw bad(`This machine already has a container called ${name}. Choose another name, or use Edit… on it.`, 409);
  if (!old && (vm.containers || []).length >= MAX) throw bad(`Up to ${MAX} of your own containers on one machine`);
  if (!vm.pending && !(await statusOf(vm)).running) throw bad('Start the machine first', 409);
  if (BUSY.includes(jobs.get(vm.id)?.state)) throw bad('This machine is busy with another container', 409); // asked twice at once
  const entry = old || { name, ports: [] };
  Object.assign(entry, { kind, port, deploying: 'waiting' });
  delete entry.error;
  if (!old) vm.containers = [...(vm.containers || []), entry];
  saveDb();
  begin(req, vm, entry, async (job) => { await send(vm, entry, files); await follow(vm, entry, job); });
  res.json({ job: jobs.get(vm.id) });
}));

function entryOf(req) {
  const vm = linuxVm(req.params.id);
  const entry = (vm.containers || []).find((c) => c.name === req.params.name);
  if (!entry) throw bad('not found', 404);
  vmForRun(vm.id);
  return { vm, entry };
}

containersRoutes.get('/api/vms/:id/containers/:name', wrap(async (req, res) => {
  const { vm, entry } = entryOf(req);
  const r = await runInVm(vm.id, readFiles(entry.name));
  // a first deployment that failed early left no files
  const files = r.code !== 0 ? {} : Object.fromEntries(r.output.split('\n').map((l) => l.trim().split(' ')).filter((l) => l.length === 2)
    .map(([f, packed]) => [f, gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: 1 << 20 }).toString('utf8')]));
  res.json({ name: entry.name, kind: entry.kind, port: entry.port || '', compose: files['compose.yaml'] || '', dockerfile: files.Dockerfile || '', env: files['.env'] || '' });
}));

containersRoutes.get('/api/vms/:id/containers/:name/log', wrap(async (req, res) => {
  const { vm, entry } = entryOf(req);
  const r = await runInVm(vm.id, logOf(entry.name));
  res.json({ log: r.output.replace(/\u001b\[[\d;]*m/g, '') }); // without the colours some apps write
}));

containersRoutes.delete('/api/vms/:id/containers/:name', wrap(async (req, res) => {
  const { vm, entry } = entryOf(req);
  if (BUSY.includes(jobs.get(vm.id)?.state)) throw bad(`This machine is busy with ${jobs.get(vm.id).name}. Try again when that is done.`, 409);
  const data = req.body?.data === true;
  const r = await runInVm(vm.id, removal(entry.name, data));
  if (r.code !== 0) throw bad(`It couldn't be removed: ${r.output.slice(-400) || r.code}`, 500);
  vm.containers = vm.containers.filter((c) => c !== entry);
  if (jobs.get(vm.id)?.name === entry.name) jobs.delete(vm.id);
  saveDb();
  await closePorts(vm, entry.ports || []);
  audit(req, 'container-remove', vm, { did: data ? `${entry.name}, with its data` : entry.name });
  res.json({ ok: true });
}));
