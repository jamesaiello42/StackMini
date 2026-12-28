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
import { vmDir, which, run as runCmd, sleep, err } from './util.js';
import { lexists } from './storage.js';
import * as qemu from './qemu.js';
import { withAgent, exec } from './guestagent.js';
import { runStore } from './runstore.js';
import { openWeb, EXPORTS, SETUP } from './webonly.js';

const LOG_LIMIT = 5 * 1024 * 1024;
// a VM that is busy with a big build can leave its guest agent without an answer for a while
const SILENT_LIMIT_MS = 2 * 60e3;
const PROJECT_LIMIT = 2 * 1024 ** 3;
const PARALLEL = Math.max(1, parseInt(process.env.VMM_SANDBOX_PARALLEL || '2', 10) || 2);
const FINAL = ['passed', 'failed', 'error', 'timeout', 'cancelled'];
export const DEFAULT_EXCLUDES = ['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'target', '.gradle', '.DS_Store'];

const runs = runStore({ folder: 'sandbox', idRe: /^sbx[a-f0-9]{8}$/, final: FINAL, keep: 50 });
const { dir: runDir, save, load, setState } = runs;
const vmIdOf = (runId) => runId; // the run's VM has the run's id (sbx…, a valid VM id)

const active = new Map(); // run id -> { cancel: bool }
const queue = [];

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
  // no internet unless the run asks for it by name
  const network = b.network === 'internet' ? 'internet' : 'none';
  if (source.type === 'git' && network === 'none') throw err(400, 'A Git repository is cloned inside the VM, which needs the internet. Turn it on for this run (vmm-sandbox: --internet), or use a folder on the Mac.');
  const t = b.template || {};
  if (!/^[a-z0-9]{4,32}$/.test(t.id || '') || !t.spec) throw err(400, 'template is required');
  if (t.spec.engine && t.spec.engine !== 'qemu') throw err(400, 'The sandbox template must be a QEMU VM');
  const user = b.user ? String(b.user) : 'root';
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw err(400, 'invalid user');
  return {
    command, timeoutSec, source, user,
    template: { id: t.id, name: String(t.name || t.id).slice(0, 64), spec: t.spec },
    network,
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
  runs.prune();
  pump();
  return publicRun(r);
}

export const getRun = (id) => publicRun(runs.get(id));

export const listRuns = ({ templateId } = {}) => runs.all().filter((r) => !templateId || r.template.id === templateId).map(publicRun);

/** How many bytes at the end are the start of a character whose rest isn't there yet. */
function halfCharacter(buf) {
  for (let n = 1; n <= Math.min(3, buf.length); n++) {
    const b = buf[buf.length - n];
    if ((b & 0xc0) === 0x80) continue; // the middle of one
    return b >= 0xc0 && n < (b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2) ? n : 0;
  }
  return 0;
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
    const whole = len - halfCharacter(buf);
    return { text: buf.toString('utf8', 0, whole), next: start + whole, size };
  } finally {
    fs.closeSync(fd);
  }
}

export async function cancelRun(id) {
  const r = runs.get(id);
  if (runs.isFinal(r)) return publicRun(r);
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

export const deleteRun = runs.remove;

function publicRun(r) {
  const { template, keptVm, ...rest } = r;
  // a kept VM that was deleted since isn't kept any more (the web app would list it again)
  const kept = keptVm && lexists(vmDir(keptVm.id)) ? { keptVm } : {};
  return { ...rest, ...kept, template: { id: template.id, name: template.name }, final: runs.isFinal(r),
    durationSec: r.startedAt ? Math.round(((r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000) : null };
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
export function vmSpec(r) {
  const t = r.template.spec;
  // A sandbox VM gets nothing that reaches the host: no shared folders, clipboard, USB,
  // sound, Remote Desktop, port forwards or network cards besides the one set here. Cloud-init
  // only renames it and sets up its network
  // (no package installs, so it boots without internet). A run with internet gets web pages and
  // downloads only, through the runner (webonly.js): never the Mac or the home network.
  const ci = t.cloudInit ? { username: t.cloudInit.username, sshKeys: t.cloudInit.sshKeys || [] } : null;
  return {
    ...t, id: vmIdOf(r.id), name: `sandbox-${r.id.slice(3)}`, engine: 'qemu',
    iso: null, extraIso: null, bootFromCd: false, sourceImage: null, portForwards: [], shares: [], usb: [], nics: [], rdp: { enabled: false },
    audio: 'off', clipboard: false, autostart: false,
    network: { mode: 'nat', restrict: true }, cloudInit: ci,
  };
}

/** Packs the project. The Mac's tar adds a "._name" file for each file with extra attributes, unless told not to: in Linux those are junk beside the real ones. */
export async function packFolder({ path: folder, exclude }, tgz) {
  const tar = which('tar');
  if (!tar) throw new Error('tar not found on the host');
  await runCmd(tar, ['-czf', tgz, ...exclude.flatMap((x) => ['--exclude', x]), '-C', folder, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
}

const sh = (a, script, values = [], timeoutMs = 60000) => exec(a, '/bin/sh', ['-c', script, 'sh', ...values.map(String)], { timeoutMs });

/** A clone or a setup in the VM that is cut off at the run's limit is a timeout too, not an error. */
export const howItEnded = (e, { cancelled, msLeft }) => (e.cancelled || cancelled ? 'cancelled' : e.timedOut || (e.status === 504 && msLeft <= 0) ? 'timeout' : 'error');

async function execute(r, ctl) {
  const id = vmIdOf(r.id);
  const spec = vmSpec(r);
  const web = r.network === 'internet';
  let p = null;
  let closeWeb = () => {};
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
      await packFolder(r.source, tgz);
      const size = fs.statSync(tgz).size;
      if (size > PROJECT_LIMIT) throw new Error(`The project is ${Math.round(size / 1024 ** 2)} MB packed; the limit is 2 GB. Exclude more folders.`);
      note(r, `Packed: ${(size / 1024 ** 2).toFixed(1)} MB`);
    }
    checkCancel();

    setState(r, 'creating');
    note(r, `Creating a throwaway copy of template "${r.template.name}"`);
    await qemu.clone(r.template.id, spec, { linked: true });
    created = true;
    p = qemu.paths(id); // only now: a VM folder on another drive has its sockets elsewhere
    checkCancel();

    setState(r, 'booting');
    note(r, web ? 'Booting (internet: web pages and downloads only, not the Mac or your network)' : 'Booting (no internet)');
    if (web) {
      fs.mkdirSync(p.sockDir, { recursive: true, mode: 0o700 });
      spec.network.webSocket = path.join(p.sockDir, 'web.sock');
      closeWeb = await openWeb(spec.network.webSocket, { onRefused: (what) => note(r, `Refused ${what}`) });
    }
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
    if (web) await withAgent(p.qga, (a) => sh(a, SETUP));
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
        EXPORTS + 'command -v git >/dev/null 2>&1 || { echo "git is not installed in the template" >&2; exit 9; }; rm -rf /work && git clone --quiet -- "$1" /work 2>&1 && { [ -z "$2" ] || git -C /work checkout --quiet "$2"; } && chown -R "$3": /work',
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
    outcome = howItEnded(e, { cancelled: ctl.cancel, msLeft: remaining() });
    if (outcome === 'cancelled') {
      note(r, 'Cancelled.');
      setState(r, 'cancelled');
    } else if (outcome === 'timeout') {
      note(r, timeoutErr().message);
      setState(r, 'timeout');
    } else {
      note(r, `Error: ${e.message}`);
      setState(r, 'error', { error: e.message.slice(0, 1000) });
    }
  } finally {
    if (tgz) fs.rmSync(tgz, { force: true });
    closeWeb();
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

/**
 * Runs the command $2 in /work as the user $3, in a login shell, with its output in $1. Alpine has no
 * runuser. Its su takes a -l after the user for its own, so there the command goes along as a variable.
 */
export const RUN_AS_USER = `cd /work || exit 1
exec > "$1" 2>&1 < /dev/null
if command -v runuser >/dev/null 2>&1; then exec runuser -u "$3" -- bash -lc "$2"; fi
VMM_COMMAND="$2"; export VMM_COMMAND
exec su -s /bin/sh "$3" -c 'c=$VMM_COMMAND; unset VMM_COMMAND; exec bash -lc "$c"'`;

/** Start the command, stream its output into the log, wait for it to finish or time out. */
export async function runCommand(r, ctl, p, remaining) {
  const logPath = '/tmp/vmm-run.log';
  // the command runs in a login shell as the user; output goes to a file we tail
  const pid = await withAgent(p.qga, async (a) => {
    await sh(a, ': > "$1" && chmod 666 "$1"', [logPath]);
    const script = (r.network === 'internet' ? EXPORTS : '') + (r.user === 'root'
      ? 'cd /work && exec bash -lc "$2" > "$1" 2>&1 < /dev/null'
      : RUN_AS_USER);
    const res = await a.cmd('guest-exec', { path: '/bin/sh', arg: ['-c', script, 'sh', logPath, r.command, r.user] });
    return res.pid;
  });
  let offset = 0;
  let code = null; // once it has ended
  let silentSince = 0;
  const tail = (a) => readGuest(a, logPath, offset).then(({ buf }) => {
    if (buf.length) {
      appendLog(r, buf); // as bytes: a character can be cut in two here
      offset += buf.length;
    }
  });
  for (;;) {
    if (ctl.cancel) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    if (remaining() <= 0) return { timedOut: true };
    try {
      await withAgent(p.qga, async (a) => {
        // the agent tells the end of a command only once, so keep it if reading the output fails
        const st = code === null ? await a.cmd('guest-exec-status', { pid }) : {};
        if (st.exited) code = st.exitcode ?? (st.signal ? 128 + st.signal : -1);
        await tail(a);
        if (code !== null) await tail(a);
      });
      if (code !== null) return { code };
      silentSince = 0;
    } catch (e) {
      if (!qemu.status(vmIdOf(r.id)).running) throw new Error('The VM stopped while the command was running');
      silentSince ||= Date.now();
      if (![503, 504].includes(e.status) || Date.now() - silentSince > SILENT_LIMIT_MS) throw e;
    }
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
  for (const full of runs.all().reverse()) { // oldest first, so the queue keeps its order
    if (runs.isFinal(full)) {
      // the runner stopped between the run's end and deleting (or keeping) its VM
      fs.rmSync(path.join(runDir(full.id), 'project.tgz'), { force: true });
      if (!full.keptVm && lexists(vmDir(vmIdOf(full.id)))) await finishVm(full, vmSpec(full), full.state);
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
