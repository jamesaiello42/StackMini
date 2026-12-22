// File checks: run a file you don't trust in a throwaway, isolated copy of a test template.
//
// A check makes a linked clone of the template (isolated: no network to the Mac, LAN or real
// internet; optionally the "fakenet" fake internet), boots it, copies the file in through the
// guest agent, opens it as the template's user, takes a screenshot every 15 seconds while it
// runs, and deletes the VM when the time is up. The file itself is kept on the Mac only until
// it has been copied into the VM: stored under its run folder as "sample" with no extension and
// read-only, so it can't be opened by a double-click by mistake. Its SHA-256 stays in the run.
//
// Runs live in <data>/filecheck/<run id>/ (run.json, log.txt, shots/NNN.png).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { DATA_DIR, vmDir, sleep } from './util.js';
import { lexists } from './storage.js';
import * as qemu from './qemu.js';
import { withAgent, guestInfo, powershell, exec, writeFile, safeName } from './guestagent.js';
import * as behaviour from './behaviour.js';

const ROOT = () => path.join(DATA_DIR, 'filecheck');
const KEEP_RUNS = 30;
const FILE_LIMIT = 512 * 1024 ** 2;
// a run whose file never arrives stops counting as using its template after this
const UPLOAD_LIMIT_MS = 60 * 60 * 1000;
const SHOT_EVERY_MS = 15000;
const MAX_SHOTS = 60;
const BOOT_LIMIT_MS = 10 * 60e3;
const FINAL = ['done', 'error', 'cancelled'];
export const NETWORKS = ['none', 'fakenet'];

const err = (status, message) => Object.assign(new Error(message), { status });
export const isRunId = (id) => /^fck[a-f0-9]{8}$/.test(id || '');
const runDir = (id) => {
  if (!isRunId(id)) throw err(400, 'bad run id');
  return path.join(ROOT(), id);
};
const samplePath = (id) => path.join(runDir(id), 'sample');
const shotsDir = (id) => path.join(runDir(id), 'shots');

const active = new Map(); // run id -> { cancel }
const queue = [];

function save(r) {
  fs.mkdirSync(runDir(r.id), { recursive: true, mode: 0o700 });
  const tmp = path.join(runDir(r.id), 'run.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, path.join(runDir(r.id), 'run.json'));
}
function load(id) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir(id), 'run.json'), 'utf8')); } catch { return null; }
}
const note = (r, msg) => {
  try { fs.appendFileSync(path.join(runDir(r.id), 'log.txt'), `${new Date().toISOString().slice(11, 19)} ${msg}\n`); } catch {}
};
function setState(r, state, extra = {}) {
  Object.assign(r, { state, ...extra });
  if (FINAL.includes(state)) r.finishedAt = new Date().toISOString();
  save(r);
}
function publicRun(r) {
  const { template, ...rest } = r;
  let shots = 0;
  try { shots = fs.readdirSync(shotsDir(r.id)).filter((n) => /^\d{3}\.png$/.test(n)).length; } catch {}
  return { ...rest, template: { id: template.id, name: template.name }, shots, final: FINAL.includes(r.state) };
}

// ---------- validation ----------
/** The original file name, kept only for display and for its extension. */
export function cleanFileName(name) {
  return safeName(String(name || 'file').split(/[\\/]/).pop()).slice(0, 120);
}
/** The name it gets in the VM: "sample-<first 8 of its hash>" plus its extension, if a simple one. */
export function guestFileName(fileName, sha256) {
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(fileName) || [])[1];
  return `sample-${sha256.slice(0, 8)}${ext ? `.${ext.toLowerCase()}` : ''}`;
}

export function validateRequest(b) {
  const t = b.template || {};
  if (!/^[a-z0-9]{4,32}$/.test(t.id || '') || !t.spec) throw err(400, 'template is required');
  if (t.spec.engine && t.spec.engine !== 'qemu') throw err(400, 'A test template is a QEMU VM');
  if (!['windows', 'linux'].includes(t.spec.os)) throw err(400, 'A test template is a Windows or Linux VM');
  const durationSec = Math.round(Number(b.durationSec ?? 300));
  if (!(durationSec >= 30 && durationSec <= 3600)) throw err(400, 'durationSec must be between 30 and 3600');
  const network = b.network === 'fakenet' ? 'fakenet' : 'none';
  // the fake internet's helper VM, whose log says what the file tried to reach
  const fakenetHelper = network === 'fakenet' && /^[a-z0-9]{4,32}$/.test(b.fakenetHelper || '') ? b.fakenetHelper : null;
  return {
    fileName: cleanFileName(b.fileName),
    durationSec, network, fakenetHelper,
    template: { id: t.id, name: String(t.name || t.id).slice(0, 64), spec: t.spec },
  };
}

/** The spec a check's VM starts with: the template's, isolated, on no network or fakenet. */
export function checkSpec(r) {
  const t = r.template.spec;
  return {
    ...t, id: r.id, name: `filecheck-${r.id.slice(3)}`, engine: 'qemu', isolated: true,
    network: r.network === 'fakenet' ? { mode: 'internal', name: 'fakenet' } : { mode: 'none' }, nics: [],
    iso: null, extraIso: null, bootFromCd: false, sourceImage: null, cloudInit: null, autostart: false,
  };
}

// ---------- the scripts that open the file in the VM ----------
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const psValue = (v) => `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(v)}')))`;

/**
 * Windows: open the file as the signed-in user (a scheduled task with an interactive logon), so
 * a program shows its windows on the screen the screenshots see. Without a signed-in user it
 * starts as SYSTEM instead. Prints "user" or "system".
 */
export function windowsOpenScript(file, user) {
  return `$path = ${psValue(file)}; $user = ${psValue(user || '')}; $how = 'system'
if ($user) {
  try {
    $act = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c start "" "' + $path + '"')
    $who = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
    Register-ScheduledTask -TaskName 'StackMiniFileCheck' -Action $act -Principal $who -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName 'StackMiniFileCheck' -ErrorAction Stop
    $how = 'user'
  } catch { $how = 'system' }
}
if ($how -eq 'system') { Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', 'start', '""', ('"' + $path + '"')) }
Write-Output $how`;
}
/** Linux: make it executable and start it in the background as the user ($1 file, $2 user). */
export const LINUX_OPEN_SCRIPT = `f="$1"; u="$2"; d=$(dirname -- "$f")
chmod +x -- "$f"
if [ -n "$u" ] && [ "$u" != root ]; then
  runuser -u "$u" -- sh -c 'cd -- "$1" && setsid -- "$2" > "$2.out" 2>&1 < /dev/null &' sh "$d" "$f"
  echo user
else
  (cd -- "$d" && setsid -- "$f" > "$f.out" 2>&1 < /dev/null &)
  echo root
fi`;

// ---------- public API ----------
/** Create a run that waits for its file (PUT …/file). */
export function createRun(body) {
  const req = validateRequest(body);
  const r = { id: `fck${crypto.randomBytes(4).toString('hex')}`, ...req, state: 'uploading', createdAt: new Date().toISOString() };
  save(r);
  prune();
  setTimeout(() => {
    const cur = load(r.id);
    if (cur?.state !== 'uploading') return;
    note(cur, 'The file never arrived.');
    setState(cur, 'error', { error: 'The file never arrived' });
  }, UPLOAD_LIMIT_MS).unref();
  return publicRun(r);
}

/** Receive the file, hash it, queue the run. */
export async function receiveFile(id, stream) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  if (r.state !== 'uploading') throw err(409, 'This run already has its file');
  const hash = crypto.createHash('sha256');
  let size = 0;
  const count = new Transform({
    transform(chunk, enc, cb) {
      size += chunk.length;
      if (size > FILE_LIMIT) return cb(err(413, 'The file is larger than 512 MB'));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const file = samplePath(id);
  // cancelled (or given up on) while the file was on its way: it stays that way
  const stillWanted = () => {
    if (load(id)?.state === 'uploading') return true;
    fs.rmSync(file, { force: true });
    return false;
  };
  try {
    await pipeline(stream, count, fs.createWriteStream(file, { mode: 0o400 }));
  } catch (e) {
    fs.rmSync(file, { force: true });
    if (stillWanted()) setState(r, 'error', { error: e.message });
    throw e.status ? e : err(400, `Upload failed: ${e.message}`);
  }
  if (!stillWanted()) throw err(409, 'The check was cancelled while the file was uploading');
  if (!size) {
    fs.rmSync(file, { force: true });
    setState(r, 'error', { error: 'The file is empty' });
    throw err(400, 'The file is empty');
  }
  r.sha256 = hash.digest('hex');
  r.size = size;
  note(r, `Received ${r.fileName}: ${size} bytes, SHA-256 ${r.sha256}`);
  setState(r, 'queued');
  queue.push(id);
  pump();
  return publicRun(r);
}

export function getRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  return publicRun(r);
}
export function listRuns() {
  let ids = [];
  try { ids = fs.readdirSync(ROOT()).filter(isRunId); } catch {}
  return ids.map(load).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicRun);
}
export function readLog(id) {
  runDir(id);
  try { return { text: fs.readFileSync(path.join(runDir(id), 'log.txt'), 'utf8').slice(-200000) }; } catch { return { text: '' }; }
}
export function shot(id, n) {
  if (!/^\d{1,3}$/.test(String(n))) throw err(400, 'bad screenshot number');
  const f = path.join(shotsDir(id), `${String(n).padStart(3, '0')}.png`);
  if (!fs.existsSync(f)) throw err(404, 'no such screenshot');
  return fs.readFileSync(f);
}
export async function cancelRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  if (FINAL.includes(r.state)) return publicRun(r);
  const qi = queue.indexOf(id);
  if (qi >= 0 || r.state === 'uploading') {
    if (qi >= 0) queue.splice(qi, 1);
    fs.rmSync(samplePath(id), { force: true });
    note(r, 'Cancelled before it started.');
    setState(r, 'cancelled');
    return publicRun(r);
  }
  const a = active.get(id);
  if (!a) { // it ended, but its last state couldn't be saved (a full drive)
    fs.rmSync(samplePath(id), { force: true });
    await qemu.remove(id).catch(() => {});
    setState(r, 'cancelled');
    return publicRun(r);
  }
  a.cancel = true;
  await qemu.stop(id, { force: true }).catch(() => {});
  return publicRun(load(id) || r);
}
export function deleteRun(id) {
  const r = load(id);
  if (!r) throw err(404, 'run not found');
  if (!FINAL.includes(r.state)) throw err(409, 'Cancel the run first');
  fs.rmSync(runDir(id), { recursive: true, force: true });
  return { ok: true };
}
function prune() {
  const done = listRuns().filter((r) => r.final);
  for (const r of done.slice(KEEP_RUNS)) fs.rmSync(runDir(r.id), { recursive: true, force: true });
}

// one check at a time: each is a whole VM
let busy = false;
function pump() {
  if (busy || !queue.length) return;
  const id = queue.shift();
  const r = load(id);
  if (!r || r.state !== 'queued') return pump();
  busy = true;
  const ctl = { cancel: false };
  active.set(id, ctl);
  execute(r, ctl).catch((e) => console.error(`file check ${id}:`, e.message)).finally(() => {
    active.delete(id);
    busy = false;
    pump();
  });
}

// ---------- what Defender found ----------
// Before the file goes in: is real-time protection on yet? Right after boot it can still be
// starting, and a file copied in then is never looked at.
export const DEFENDER_READY_SCRIPT = `try { [bool](Get-MpComputerStatus -ErrorAction Stop).RealTimeProtectionEnabled } catch { 'error' }`;

// At the end: scan the file (if it's still there), then list what Defender detected in this
// copy. Only the file's path goes into the script, base64-encoded. Detections count if they
// came after this copy booted, or name the file; the rest are the template's own old ones.
export function defenderScript(file) {
  return `$path = ${psValue(file)}
$r = [ordered]@{ ok = $true; detections = @(); dropped = 0 }
try {
  $s = Get-MpComputerStatus -ErrorAction Stop
  $r.realtime = [bool]$s.RealTimeProtectionEnabled
  $r.fileThere = Test-Path -LiteralPath $path
  if ($r.fileThere) {
    try { Start-MpScan -ScanType CustomScan -ScanPath $path -ErrorAction Stop; $r.scanned = $true } catch { $r.scanned = $false; $r.scanError = $_.Exception.Message }
    $r.fileThere = Test-Path -LiteralPath $path
  }
  $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
  $r.boot = $boot.ToString('o')
  $leaf = Split-Path -Leaf $path
  $names = @{}
  Get-MpThreat -ErrorAction SilentlyContinue | ForEach-Object { $names[[string]$_.ThreatID] = @($_.ThreatName, [int]$_.SeverityID) }
  $all = @(Get-MpThreatDetection -ErrorAction SilentlyContinue)
  $mine = @($all | Where-Object { $_.InitialDetectionTime -ge $boot -or (@($_.Resources) -join ' ') -like ('*' + $leaf + '*') })
  $r.dropped = $all.Count - $mine.Count
  $r.detections = @($mine | ForEach-Object {
    $n = $names[[string]$_.ThreatID]
    [ordered]@{ name = if ($n) { $n[0] } else { 'ThreatID ' + $_.ThreatID }; severity = if ($n) { $n[1] } else { 0 }; files = @($_.Resources | Select-Object -First 5 | ForEach-Object { [string]$_ }); removed = [bool]$_.ActionSuccess }
  })
} catch { $r.ok = $false; $r.error = $_.Exception.Message }
$r | ConvertTo-Json -Compress -Depth 4
`;
}
const DEFENDER_WAIT_MS = 3 * 60 * 1000;
const SEVERITY = { 1: 'low', 2: 'moderate', 4: 'high', 5: 'severe' };

/** { checked, detections: [{ name, severity, files, removed }], error? } from the script's output. */
export function parseDefender(out) {
  let r = null;
  try { r = JSON.parse(String(out).trim().split('\n').pop()); } catch {}
  if (!r || typeof r !== 'object') return { checked: false, detections: [], error: 'Defender gave no answer' };
  if (!r.ok) return { checked: false, detections: [], error: String(r.error || 'Defender gave no answer').slice(0, 300) };
  const list = Array.isArray(r.detections) ? r.detections : r.detections ? [r.detections] : [];
  return {
    checked: true,
    realtime: r.realtime === true,
    scanned: r.scanned === true,
    fileThere: r.fileThere === true,
    dropped: Number.isInteger(r.dropped) ? r.dropped : 0,
    detections: list.slice(0, 50).map((d) => ({
      name: String(d?.name || '?').slice(0, 200),
      severity: SEVERITY[d?.severity] || 'unknown',
      files: (Array.isArray(d?.files) ? d.files : []).slice(0, 5).map((f) => String(f).slice(0, 300)),
      removed: !!d?.removed,
    // Defender can list one find twice (real-time, then the scan): one line each
    })).filter((d, i, all) => all.findIndex((x) => x.name === d.name && x.files.join('|') === d.files.join('|')) === i),
  };
}

// Up to 3 minutes for real-time protection to come on; the check goes ahead either way, and
// the report says whether Defender was looking.
async function waitForDefender(r, qga, ctl) {
  const by = Date.now() + DEFENDER_WAIT_MS;
  let last = '?';
  for (;;) {
    const res = await withAgent(qga, (a) => powershell(a, DEFENDER_READY_SCRIPT, { timeoutMs: 30000 })).catch(() => null);
    last = String(res?.out || '').trim().split('\n').pop() || '?';
    if (last === 'True') return note(r, "Defender's real-time protection is on.");
    if (ctl.cancel || Date.now() > by) break;
    await sleep(5000);
  }
  note(r, `Defender's real-time protection didn't come on (${last === 'False' ? 'off' : 'no answer'}); copying the file in anyway.`);
}

// ---------- the behaviour report ----------
async function snapshot(qga, info) {
  try {
    const res = await withAgent(qga, (a) => (info.os === 'windows'
      ? powershell(a, behaviour.WINDOWS_SNAPSHOT, { timeoutMs: 90000 })
      : exec(a, '/bin/sh', ['-c', behaviour.LINUX_SNAPSHOT, 'sh'], { timeoutMs: 60000 })));
    return behaviour.parseSnapshot(res.out);
  } catch {
    return null;
  }
}

async function startLog(qga, since) {
  try {
    const res = await withAgent(qga, (a) => powershell(a, behaviour.windowsStartedScript(since), { timeoutMs: 120000 }));
    return behaviour.parseStarted(res.out);
  } catch {
    return null;
  }
}

async function newFiles(qga, info, sample) {
  try {
    const res = await withAgent(qga, (a) => (info.os === 'windows'
      ? powershell(a, behaviour.windowsFilesScript(sample), { timeoutMs: 120000 })
      : exec(a, '/bin/sh', ['-c', behaviour.LINUX_FILES_SCRIPT, 'sh', sample], { timeoutMs: 120000 })));
    return behaviour.parseFiles(res.out);
  } catch {
    return null;
  }
}

// What the check's VM tried to reach on the fake internet, from the helper's log.
async function fakenetLog(r, qga) {
  if (!r.fakenetHelper) return undefined;
  try {
    const ifs = await withAgent(qga, (a) => a.cmd('guest-network-get-interfaces', null, 10000));
    const ip = (Array.isArray(ifs) ? ifs : []).flatMap((i) => i['ip-addresses'] || [])
      .map((x) => x['ip-address']).find((x) => /^10\.66\.0\.\d{1,3}$/.test(x || ''));
    if (!ip) { note(r, "The fake internet's log: the VM had no fake-internet address, so it never reached it."); return { connections: [], dns: [] }; }
    const since = Math.floor(Date.parse(r.startedAt) / 1000) - 60;
    const helper = qemu.paths(r.fakenetHelper);
    const res = await withAgent(helper.qga, (a) => exec(a, '/bin/sh', ['-c', behaviour.FAKENET_LOG_SCRIPT, 'sh', String(since), ip], { timeoutMs: 60000 }));
    return behaviour.parseFakenet(res.out);
  } catch (e) {
    note(r, `Couldn't read the fake internet's log: ${e.message}`);
    return undefined;
  }
}

function report(r, rep, complete) {
  r.report = { ...rep, complete };
  note(r, `Verdict: ${behaviour.VERDICT_TEXT[rep.verdict]}${complete ? '' : ' (the VM stopped or a snapshot failed, so this saw less than usual)'}.`);
  // Defender's finds are already in the log, as RED FLAG lines
  for (const f of rep.flags.filter((x) => x.level !== 'malicious').slice(0, 30)) note(r, `Flag: ${f.text}`);
  note(r, `It ${rep.sampleRan ? 'was seen running' : 'was not seen running (it may have ended between samples, or not started)'}; ${rep.processes.length} new program${rep.processes.length === 1 ? '' : 's'} ran; ${rep.files ? `${rep.files.total} new or changed file${rep.files.total === 1 ? '' : 's'}` : 'files not checked'}.`);
  save(r);
}

async function askDefender(r, qga) {
  try {
    const res = await withAgent(qga, (a) => powershell(a, defenderScript(r.guestPath), { timeoutMs: 180000 }));
    r.defender = parseDefender(res.out);
  } catch (e) {
    r.defender = { checked: false, detections: [], error: String(e.message).slice(0, 300) };
  }
  const d = r.defender;
  if (!d.checked) note(r, `Couldn't ask Microsoft Defender: ${d.error}`);
  else {
    note(r, `Defender: real-time protection ${d.realtime ? 'on' : 'OFF'}; the file ${d.fileThere ? 'is still there' : 'is gone'}${d.fileThere ? (d.scanned ? ', scanned it again' : ", couldn't scan it again") : ''}${d.dropped ? `; ${d.dropped} older detection${d.dropped === 1 ? '' : 's'} from the template left out` : ''}.`);
    // "nothing" only means something if Defender was looking
    d.looked = d.realtime && (d.scanned || !d.fileThere);
    if (!d.detections.length) note(r, d.looked ? 'Microsoft Defender found nothing.' : "Microsoft Defender found nothing, but it wasn't fully looking: no verdict.");
    for (const x of d.detections) note(r, `RED FLAG: Microsoft Defender found ${x.name} (${x.severity}${x.removed ? ', removed' : ''})${x.files.length ? ` in ${x.files.join(', ')}` : ''}`);
  }
  save(r);
}

// ---------- one run ----------
async function execute(r, ctl) {
  const id = r.id;
  const spec = checkSpec(r);
  const p = qemu.paths(id);
  const checkCancel = () => { if (ctl.cancel) throw Object.assign(new Error('Cancelled'), { cancelled: true }); };
  let created = false;
  setState(r, 'creating', { startedAt: new Date().toISOString() });
  try {
    note(r, `Making a throwaway, isolated copy of "${r.template.name}" (network: ${r.network === 'fakenet' ? 'fake internet' : 'none'})`);
    await qemu.clone(r.template.id, spec, { linked: true });
    created = true;
    checkCancel();

    setState(r, 'booting');
    await qemu.start(spec);
    const bootBy = Date.now() + BOOT_LIMIT_MS;
    let info = null;
    for (;;) {
      checkCancel();
      if (Date.now() > bootBy) throw new Error('The guest agent did not answer within 10 minutes');
      if (!qemu.status(id).running) throw new Error('The VM stopped while booting');
      info = await withAgent(p.qga, (a) => guestInfo(a), { syncTimeout: 2000 }).catch(() => null);
      if (info) break;
      await sleep(2000);
    }
    note(r, `Booted: ${info.osName || info.os}${info.user ? `, user ${info.user}` : ''}`);
    await takeShot(r);
    checkCancel();

    if (info.os === 'windows') await waitForDefender(r, p.qga, ctl);
    // what the VM looks like before the file: the report is the difference
    if (info.os === 'windows') {
      const on = await withAgent(p.qga, (a) => powershell(a, behaviour.WINDOWS_AUDIT_ON, { timeoutMs: 30000 })).catch(() => null);
      if (!/on\s*$/.test(String(on?.out || ''))) note(r, "Couldn't turn on Windows' log of started programs: short-lived ones may be missed.");
    }
    const watch = behaviour.newWatch(await snapshot(p.qga, info));
    if (!watch.before) note(r, "Couldn't take the \"before\" snapshot: the report will be thin.");
    setState(r, 'copying');
    const name = guestFileName(r.fileName, r.sha256);
    const dir = info.downloads || (info.os === 'windows' ? 'C:\\Users\\Public\\Downloads' : '/tmp');
    const put = await withAgent(p.qga, (a) => writeFile(a, info, dir, name, fs.createReadStream(samplePath(id))));
    // the VM has it now: the Mac's copy goes
    fs.rmSync(samplePath(id), { force: true });
    note(r, `Copied into the VM as ${put.path}`);
    checkCancel();

    setState(r, 'running', { guestPath: put.path, runningSince: new Date().toISOString() });
    const how = await withAgent(p.qga, async (a) => {
      const res = info.os === 'windows'
        ? await powershell(a, windowsOpenScript(put.path, info.user), { timeoutMs: 60000 })
        : await exec(a, '/bin/sh', ['-c', LINUX_OPEN_SCRIPT, 'sh', put.path, info.user || ''], { timeoutMs: 60000 });
      return String(res.out || '').trim().split('\n').pop() || '?';
    });
    r.openedAs = ['user', 'system', 'root'].includes(how) ? how : 'unknown';
    note(r, `Opened it as ${r.openedAs === 'user' ? `the user ${info.user}` : r.openedAs === 'system' ? 'SYSTEM (nobody was signed in)' : r.openedAs}. Watching for ${r.durationSec} s.`);
    save(r);

    const until = Date.now() + r.durationSec * 1000;
    while (Date.now() < until) {
      checkCancel();
      if (!qemu.status(id).running) {
        note(r, 'The VM shut down or restarted by itself during the check.');
        r.vmStopped = true;
        break;
      }
      await sleep(Math.min(SHOT_EVERY_MS, Math.max(0, until - Date.now())));
      await takeShot(r);
      if (qemu.status(id).running) behaviour.addSample(watch, await snapshot(p.qga, info));
    }
    note(r, 'Time is up.');
    if (qemu.status(id).running) {
      if (info.os === 'windows') await askDefender(r, p.qga);
      behaviour.addSample(watch, await snapshot(p.qga, info));
      if (info.os === 'windows' && watch.before?.now) behaviour.addStarted(watch, await startLog(p.qga, watch.before.now), put.path);
      const files = await newFiles(p.qga, info, put.path);
      const fakenet = r.network === 'fakenet' ? await fakenetLog(r, p.qga) : undefined;
      report(r, behaviour.buildReport(watch, { sample: put.path, files, defender: r.defender, fakenet }), !!watch.before);
    } else {
      report(r, behaviour.buildReport(watch, { sample: put.path, defender: r.defender }), false);
    }
    setState(r, 'done');
  } catch (e) {
    if (e.cancelled || ctl.cancel) {
      note(r, 'Cancelled.');
      setState(r, 'cancelled');
    } else {
      note(r, `Error: ${e.message}`);
      setState(r, 'error', { error: String(e.message).slice(0, 1000) });
    }
  } finally {
    fs.rmSync(samplePath(id), { force: true });
    if (created) {
      await qemu.remove(id).then(() => note(r, 'Deleted the VM.'), (e) => note(r, `Couldn't delete the check's VM: ${e.message}`));
    }
  }
}

async function takeShot(r) {
  try {
    const dir = shotsDir(r.id);
    fs.mkdirSync(dir, { recursive: true });
    const n = fs.readdirSync(dir).filter((x) => /^\d{3}\.png$/.test(x)).length;
    if (n >= MAX_SHOTS) return;
    const png = await qemu.screenshot(r.id);
    if (png) fs.writeFileSync(path.join(dir, `${String(n + 1).padStart(3, '0')}.png`), png);
  } catch {}
}

/** After a runner restart: checks that were in flight can't continue. Clean them up. */
export async function recover() {
  let ids = [];
  try { ids = fs.readdirSync(ROOT()).filter(isRunId); } catch {}
  for (const id of ids) {
    const r = load(id);
    if (!r) continue;
    if (FINAL.includes(r.state)) {
      // the runner stopped between the check's end and deleting its file and VM
      fs.rmSync(samplePath(id), { force: true });
      if (lexists(vmDir(id))) await qemu.remove(id).catch((e) => console.error(`file check ${id}:`, e.message));
      continue;
    }
    if (r.state === 'queued' && fs.existsSync(samplePath(id))) { queue.push(id); continue; }
    fs.rmSync(samplePath(id), { force: true });
    note(r, 'The runner restarted during this check, so it was stopped.');
    setState(r, 'error', { error: 'The runner restarted during this check' });
    await qemu.remove(id).catch(() => {});
  }
  pump();
}
