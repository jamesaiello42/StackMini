// Sandbox runs: test code (for example code an AI assistant wrote) in a throwaway VM.
//
// Each run makes a linked clone of a Linux template, boots it, copies a project folder from
// the host into /work (or clones a git repository there), runs a command as the template's
// user, records its output and exit code, and deletes the VM. The host's files are never
// touched: the folder is packed with tar and copied in through the guest agent.
//
// Runs live in <data>/sandbox/<run id>/ (run.json, log.txt) and survive runner restarts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, vmDir, which, run as runCmd, sleep } from './util.js';
import { lexists } from './storage.js';
import * as qemu from './qemu.js';
import { withAgent } from './guestagent.js';

const ROOT = () => path.join(DATA_DIR, 'sandbox');
const KEEP_RUNS = 50;
const LOG_LIMIT = 5 * 1024 * 1024;
const PROJECT_LIMIT = 2 * 1024 ** 3;
const PARALLEL = Math.max(1, parseInt(process.env.VMM_SANDBOX_PARALLEL || '2', 10) || 2);
const FINAL = ['passed', 'failed', 'error', 'timeout', 'cancelled'];
export const DEFAULT_EXCLUDES = ['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'target', '.gradle', '.DS_Store'];

const err = (status, message) => Object.assign(new Error(message), { status });
const runDir = (id) => {
  if (!/^sbx[a-f0-9]{8}$/.test(id || '')) throw err(400, 'bad run id');
  return path.join(ROOT(), id);
};
const vmIdOf = (runId) => runId; // the run's VM has the run's id (sbx…, a valid VM id)

const active = new Map(); // run id -> { cancel: bool }
const queue = [];

function save(r) {
  fs.mkdirSync(runDir(r.id), { recursive: true });
  const tmp = path.join(runDir(r.id), 'run.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, path.join(runDir(r.id), 'run.json'));
}

function load(id) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir(id), 'run.json'), 'utf8')); } catch { return null; }
}

function appendLog(r, text) {
  const f = path.join(runDir(r.id), 'log.txt');
  let size = 0;
  try { size = fs.statSync(f).size; } catch {}
  if (size >= LOG_LIMIT) return;
  const room = LOG_LIMIT - size;
  const buf = Buffer.from(text);
  fs.appendFileSync(f, buf.length > room ? Buffer.concat([buf.subarray(0, room), Buffer.from('\n[log truncated at 5 MB]\n')]) : buf);
}

// a note that can't be written (a full drive) must not end the run halfway
const note = (r, msg) => { try { appendLog(r, `▸ ${msg}\n`); } catch {} };

function setState(r, state, extra = {}) {
  Object.assign(r, { state, ...extra });
  if (FINAL.includes(state)) r.finishedAt = new Date().toISOString();
  save(r);
}

// ---------- validation ----------
export function validateRequest(b) {
  const command = String(b.command || '').trim();
  if (!command || command.length > 4000) throw err(400, 'command is required (up to 4000 characters)');
  const timeoutSec = Math.round(Number(b.timeoutSec ?? 900));
  if (!(timeoutSec >= 10 && timeoutSec <= 6 * 3600)) throw err(400, 'timeoutSec must be between 10 and 21600');
  const s = b.source || {};
  let source;
  if (s.type === 'git') {
    const url = String(s.url || '');
    if (!/^https?:\/\/[\w.\-]+(:\d+)?\/[\w.\-~/%@+]*$/.test(url)) throw err(400, 'Git URL must be an http(s) URL');
    const ref = s.ref ? String(s.ref) : '';
    if (ref && !/^[\w.][\w.\-/]{0,199}$/.test(ref)) throw err(400, 'invalid git ref');
    source = { type: 'git', url, ref };
  } else if (s.type === 'folder') {
    const p = String(s.path || '');
    if (!p.startsWith('/') || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw err(400, 'Folder must be an absolute path');
    let real;
    try { real = qemu.checkSharePath(p); } catch (e) { throw err(400, e.message.replace(/^Shared folder /, 'Folder ').replace(/^Can't share /, "Can't use ")); }
    if (!fs.statSync(real).isDirectory()) throw err(400, `Not a folder: ${p}`);
    const exclude = Array.isArray(s.exclude) ? s.exclude : DEFAULT_EXCLUDES;
    if (exclude.length > 50 || exclude.some((x) => !/^[\w.\-*]{1,64}$/.test(String(x)))) throw err(400, 'invalid exclude list');
    source = { type: 'folder', path: real, exclude: exclude.map(String) };
  } else {
    throw err(400, 'source.type must be "folder" or "git"');
  }
  const t = b.template || {};
  if (!/^[a-z0-9]{4,32}$/.test(t.id || '') || !t.spec) throw err(400, 'template is required');
  if (t.spec.engine && t.spec.engine !== 'qemu') throw err(400, 'The sandbox template must be a QEMU VM');
  const user = b.user ? String(b.user) : 'root';
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw err(400, 'invalid user');
  return {
    command, timeoutSec, source, user,
    template: { id: t.id, name: String(t.name || t.id).slice(0, 64), spec: t.spec },
    network: b.network === 'none' ? 'none' : 'internet',
    keep: ['never', 'on-failure', 'always'].includes(b.keep) ? b.keep : 'never',
    label: String(b.label || '').slice(0, 120),
  };
}

// ---------- public API ----------
export function createRun(body) {
  const req = validateRequest(body);
  const r = { id: `sbx${crypto.randomBytes(4).toString('hex')}`, ...req, state: 'queued', createdAt: new Date().toISOString() };
  save(r);
  queue.push(r.id);
  prune();
  pump();
  return publicRun(r);
}

export function getRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  return publicRun(r);
}

export function listRuns({ templateId } = {}) {
  let ids = [];
  try { ids = fs.readdirSync(ROOT()).filter((x) => /^sbx[a-f0-9]{8}$/.test(x)); } catch {}
  return ids.map(load).filter(Boolean).filter((r) => !templateId || r.template.id === templateId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicRun);
}

/** The log from byte `from` on (for live tailing). */
export function readLog(id, from = 0) {
  const f = path.join(runDir(id), 'log.txt');
  let size = 0;
  try { size = fs.statSync(f).size; } catch { return { text: '', next: 0, size: 0 }; }
  const start = Math.max(0, Math.min(from, size));
  const fd = fs.openSync(f, 'r');
  try {
    const len = Math.min(size - start, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return { text: buf.toString('utf8'), next: start + len, size };
  } finally {
    fs.closeSync(fd);
  }
}

export async function cancelRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  if (FINAL.includes(r.state)) return publicRun(r);
  const qi = queue.indexOf(id);
  if (qi >= 0) {
    queue.splice(qi, 1);
    note(r, 'Cancelled before it started.');
    setState(r, 'cancelled');
    return publicRun(r);
  }
  const a = active.get(id);
  if (!a) { // it ended, but its last state couldn't be saved (a full drive)
    await qemu.remove(vmIdOf(id)).catch(() => {});
    setState(r, 'cancelled');
    return publicRun(r);
  }
  a.cancel = true;
  // stopping the VM ends whatever step is waiting on it
  await qemu.stop(vmIdOf(id), { force: true }).catch(() => {});
  return publicRun(load(id) || r);
}

export function deleteRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  if (!FINAL.includes(r.state)) throw err(409, 'Cancel the run first');
  fs.rmSync(runDir(id), { recursive: true, force: true });
  return { ok: true };
}

function publicRun(r) {
  const { template, keptVm, ...rest } = r;
  // a kept VM that was deleted since isn't kept any more (the web app would list it again)
  const kept = keptVm && lexists(vmDir(keptVm.id)) ? { keptVm } : {};
  return { ...rest, ...kept, template: { id: template.id, name: template.name }, final: FINAL.includes(r.state),
    durationSec: r.startedAt ? Math.round(((r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000) : null };
}

function prune() {
  const done = listRuns().filter((r) => r.final);
  for (const r of done.slice(KEEP_RUNS)) fs.rmSync(runDir(r.id), { recursive: true, force: true });
}

function pump() {
  while (active.size < PARALLEL && queue.length) {
    const id = queue.shift();
    const r = load(id);
    if (!r || r.state !== 'queued') continue;
    const ctl = { cancel: false };
    active.set(id, ctl);
    execute(r, ctl).catch((e) => console.error(`sandbox run ${id}:`, e.message)).finally(() => {
      active.delete(id);
      pump();
    });
  }
}

// ---------- one run ----------
function vmSpec(r) {
  const t = r.template.spec;
  // A sandbox VM gets nothing that reaches the host: no shared folders, clipboard, USB,
  // sound, 3D or port forwards. Cloud-init only renames it and sets up its network
  // (no package installs, so it boots without internet).
  const ci = t.cloudInit ? { username: t.cloudInit.username, sshKeys: t.cloudInit.sshKeys || [] } : null;
  return {
    ...t, id: vmIdOf(r.id), name: `sandbox-${r.id.slice(3)}`, engine: 'qemu',
    iso: null, extraIso: null, bootFromCd: false, sourceImage: null, portForwards: [], shares: [], usb: [],
    audio: 'off', clipboard: false, gpu3d: 'off', autostart: false,
    network: { mode: 'nat', restrict: r.network === 'none' }, cloudInit: ci,
  };
}

const sh = (a, script, values = [], timeoutMs = 60000) => guestExec(a, '/bin/sh', ['-c', script, 'sh', ...values.map(String)], timeoutMs);

async function guestExec(a, file, args, timeoutMs) {
  const { pid } = await a.cmd('guest-exec', { path: file, arg: args, 'capture-output': true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await a.cmd('guest-exec-status', { pid });
    if (st.exited) {
      const dec = (b) => (b ? Buffer.from(b, 'base64').toString('utf8') : '');
      return { code: st.exitcode ?? (st.signal ? 128 + st.signal : -1), out: dec(st['out-data']), err: dec(st['err-data']) };
    }
    if (Date.now() > deadline) throw err(504, `${path.basename(file)} took too long in the guest`);
    await sleep(200);
  }
}

async function execute(r, ctl) {
  const id = vmIdOf(r.id);
  const spec = vmSpec(r);
  const p = qemu.paths(id);
  const started = Date.now();
  const deadline = started + r.timeoutSec * 1000;
  const checkCancel = () => { if (ctl.cancel) throw Object.assign(new Error('Cancelled'), { cancelled: true }); };
  const remaining = () => deadline - Date.now();
  const timeoutErr = () => Object.assign(new Error(`Timed out after ${r.timeoutSec} s`), { timedOut: true });
  let tgz = null;
  let created = false;
  let outcome = 'error';
  setState(r, 'preparing', { startedAt: new Date().toISOString() });
  try {
    if (r.source.type === 'folder') {
      note(r, `Packing ${r.source.path} (skipping ${r.source.exclude.join(', ') || 'nothing'})`);
      tgz = path.join(runDir(r.id), 'project.tgz');
      const tar = which('tar');
      if (!tar) throw new Error('tar not found on the host');
      await runCmd(tar, ['-czf', tgz, ...r.source.exclude.flatMap((x) => ['--exclude', x]), '-C', r.source.path, '.']);
      const size = fs.statSync(tgz).size;
      if (size > PROJECT_LIMIT) throw new Error(`The project is ${Math.round(size / 1024 ** 2)} MB packed; the limit is 2 GB. Exclude more folders.`);
      note(r, `Packed: ${(size / 1024 ** 2).toFixed(1)} MB`);
    }
    checkCancel();

    setState(r, 'creating');
    note(r, `Creating a throwaway copy of template "${r.template.name}"`);
    await qemu.clone(r.template.id, spec, { linked: true });
    created = true;
    checkCancel();

    setState(r, 'booting');
    note(r, `Booting (internet ${r.network === 'none' ? 'OFF' : 'on'})`);
    await qemu.start(spec);
    // the guest agent answers once the VM has booted far enough
    for (;;) {
      checkCancel();
      if (remaining() <= 0) throw timeoutErr();
      if (!qemu.status(id).running) throw new Error('The VM stopped while booting. See its serial log in the run folder.');
      const ok = await withAgent(p.qga, (a) => a.cmd('guest-ping'), { syncTimeout: 2000 }).then(() => true, () => false);
      if (ok) break;
      await sleep(1000);
    }
    note(r, `Booted in ${Math.round((Date.now() - started) / 1000)} s`);
    // let cloud-init finish (network, user), and check the user exists
    const ready = await withAgent(p.qga, (a) => sh(a,
      'if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1; fi; id -u "$1" >/dev/null 2>&1 || exit 7; command -v bash >/dev/null 2>&1 || exit 8',
      [r.user], Math.max(5000, Math.min(remaining(), 600e3))));
    if (ready.code === 7) throw new Error(`The template has no user "${r.user}"`);
    if (ready.code === 8) throw new Error('The template has no bash');
    checkCancel();

    setState(r, 'copying');
    if (r.source.type === 'folder') {
      note(r, 'Copying the project into /work');
      await withAgent(p.qga, async (a) => {
        const h = await a.cmd('guest-file-open', { path: '/tmp/vmm-project.tgz', mode: 'wb' });
        try {
          const fd = fs.openSync(tgz, 'r');
          try {
            const buf = Buffer.alloc(1 << 20);
            for (;;) {
              const n = fs.readSync(fd, buf, 0, buf.length, null);
              if (!n) break;
              const w = await a.cmd('guest-file-write', { handle: h, 'buf-b64': buf.subarray(0, n).toString('base64') }, 60000);
              if (w.count !== n) throw new Error('short write in the guest (disk full?)');
              if (ctl.cancel) break;
            }
          } finally {
            fs.closeSync(fd);
          }
        } finally {
          await a.cmd('guest-file-close', { handle: h }).catch(() => {});
        }
        const x = await sh(a, 'rm -rf /work && mkdir -p /work && tar -xzf /tmp/vmm-project.tgz -C /work && rm -f /tmp/vmm-project.tgz && chown -R "$1": /work', [r.user], 600e3);
        if (x.code) throw new Error(`Unpacking in the VM failed: ${(x.err || x.out).trim().slice(0, 500)}`);
      });
    } else {
      note(r, `Cloning ${r.source.url}${r.source.ref ? ` (${r.source.ref})` : ''} into /work`);
      const x = await withAgent(p.qga, (a) => sh(a,
        'command -v git >/dev/null 2>&1 || { echo "git is not installed in the template" >&2; exit 9; }; rm -rf /work && git clone --quiet -- "$1" /work 2>&1 && { [ -z "$2" ] || git -C /work checkout --quiet "$2"; } && chown -R "$3": /work',
        [r.source.url, r.source.ref, r.user], Math.max(5000, Math.min(remaining(), 900e3))));
      if (x.code) throw new Error(`git failed: ${(x.err || x.out).trim().slice(0, 800)}`);
    }
    checkCancel();

    setState(r, 'running');
    note(r, `Running as ${r.user} in /work: ${r.command}`);
    appendLog(r, '\n');
    const result = await runCommand(r, ctl, p, remaining);
    appendLog(r, '\n');
    if (result.timedOut) throw timeoutErr();
    note(r, `Exit code ${result.code}`);
    outcome = result.code === 0 ? 'passed' : 'failed';
    setState(r, outcome, { exitCode: result.code });
  } catch (e) {
    if (e.cancelled || ctl.cancel) {
      outcome = 'cancelled';
      note(r, 'Cancelled.');
      setState(r, 'cancelled');
    } else if (e.timedOut) {
      outcome = 'timeout';
      note(r, e.message);
      setState(r, 'timeout');
    } else {
      outcome = 'error';
      note(r, `Error: ${e.message}`);
      setState(r, 'error', { error: e.message.slice(0, 1000) });
    }
  } finally {
    if (tgz) fs.rmSync(tgz, { force: true });
    if (created) await finishVm(r, spec, outcome);
  }
}

/** The run is over: delete its VM, or keep it if the run asked for that. */
async function finishVm(r, spec, outcome) {
  const id = vmIdOf(r.id);
  const keep = r.keep === 'always' || (r.keep === 'on-failure' && ['failed', 'error', 'timeout'].includes(outcome));
  if (!keep) {
    // shutting down cleanly isn't needed: the whole VM is thrown away
    await qemu.remove(id).catch((e) => note(r, `Couldn't delete the sandbox VM: ${e.message}`));
    return;
  }
  await qemu.stop(id, { force: true }).catch(() => {});
  const kept = load(r.id) || r;
  kept.keptVm = { id, name: spec.name, spec: { ...spec, cloudInit: spec.cloudInit } };
  save(kept);
  note(kept, `Kept the VM as "${spec.name}" so you can look inside. It appears on the Machines page.`);
}

/** Start the command, stream its output into the log, wait for it to finish or time out. */
async function runCommand(r, ctl, p, remaining) {
  const logPath = '/tmp/vmm-run.log';
  // the command runs in a login shell as the user; output goes to a file we tail
  const pid = await withAgent(p.qga, async (a) => {
    await sh(a, ': > "$1" && chmod 666 "$1"', [logPath]);
    const script = r.user === 'root'
      ? 'cd /work && exec bash -lc "$2" > "$1" 2>&1 < /dev/null'
      : 'cd /work && exec runuser -u "$3" -- bash -lc "$2" > "$1" 2>&1 < /dev/null';
    const res = await a.cmd('guest-exec', { path: '/bin/sh', arg: ['-c', script, 'sh', logPath, r.command, r.user] });
    return res.pid;
  });
  let offset = 0;
  const tail = (a) => readGuest(a, logPath, offset).then(({ buf }) => {
    if (buf.length) {
      appendLog(r, buf.toString('utf8'));
      offset += buf.length;
    }
  });
  for (;;) {
    if (ctl.cancel) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    if (remaining() <= 0) return { timedOut: true };
    const st = await withAgent(p.qga, async (a) => {
      const s = await a.cmd('guest-exec-status', { pid });
      await tail(a);
      if (s.exited) await tail(a);
      return s;
    }).catch((e) => {
      if (!qemu.status(vmIdOf(r.id)).running) throw new Error('The VM stopped while the command was running');
      throw e;
    });
    if (st.exited) return { code: st.exitcode ?? (st.signal ? 128 + st.signal : -1) };
    await sleep(1000);
  }
}

async function readGuest(a, file, from) {
  const h = await a.cmd('guest-file-open', { path: file, mode: 'rb' });
  try {
    await a.cmd('guest-file-seek', { handle: h, offset: from, whence: 'set' });
    const parts = [];
    let total = 0;
    for (let i = 0; i < 8; i++) {
      const res = await a.cmd('guest-file-read', { handle: h, count: 1 << 20 }, 60000);
      if (res.count) {
        const b = Buffer.from(res['buf-b64'], 'base64');
        parts.push(b);
        total += b.length;
      }
      if (res.eof || !res.count) break;
    }
    return { buf: Buffer.concat(parts, total) };
  } finally {
    await a.cmd('guest-file-close', { handle: h }).catch(() => {});
  }
}

/** After a runner restart: runs that were in flight can't continue. Clean them up. */
export async function recover() {
  for (const r of listRuns()) {
    const full = load(r.id);
    if (r.final) {
      // the runner stopped between the run's end and deleting (or keeping) its VM
      fs.rmSync(path.join(runDir(r.id), 'project.tgz'), { force: true });
      if (!full.keptVm && lexists(vmDir(vmIdOf(r.id)))) await finishVm(full, vmSpec(full), full.state);
      continue;
    }
    if (full.state === 'queued') {
      queue.push(full.id);
      continue;
    }
    note(full, 'The runner restarted during this run, so it was stopped.');
    fs.rmSync(path.join(runDir(full.id), 'project.tgz'), { force: true });
    setState(full, 'error', { error: 'The runner restarted during this run' });
    await qemu.remove(vmIdOf(full.id)).catch(() => {});
  }
  pump();
}
