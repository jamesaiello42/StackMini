// File checks: run a file you don't trust in a throwaway, isolated copy of a test template.
//
// A check makes a linked clone of the template (isolated: no network to the Mac, LAN or real
// internet; optionally the "fakenet" fake internet), boots it, copies the file in through the
// guest agent, opens it as the template's user, takes a screenshot every 15 seconds while it
// runs, and deletes the VM when the time is up. The file itself is kept on the Mac only until
// it has been copied into the VM: stored under its run folder as "sample" with no extension and
// read-only, so it can't be opened by a double-click by mistake. Its SHA-256 stays in the run.
//
// Starting and preparing the VM takes about a minute. So after a check a ready copy is made, and
// the next check wakes a copy of that instead (readycopy.js).
//
// Runs live in <data>/filecheck/<run id>/ (run.json, log.txt, shots/NNN.png).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { vmDir, sleep, err } from './util.js';
import { lexists } from './storage.js';
import * as qemu from './qemu.js';
import { withAgent, guestInfo, powershell, psString, exec, writeFile, safeName, shortName } from './guestagent.js';
import { setClock } from './guestclock.js';
import { runStore } from './runstore.js';
import * as behaviour from './behaviour.js';
import * as disguise from './disguise.js';
import * as readycopy from './readycopy.js';

const FILE_LIMIT = 512 * 1024 ** 2;
// a run whose file never arrives stops counting as using its template after this
const UPLOAD_LIMIT_MS = 60 * 60 * 1000;
export const SHOT_EVERY_MS = 15000;
const SAMPLE_PAUSE_MS = 2000; // between two looks at the VM; a look itself takes a few seconds
const SNAP_EVERY_MS = 8000; // the whole VM: running programs, autostart entries, connections
const FILES_EVERY_MS = 25000; // looking for new files is slower still
export const MAX_SHOTS = 250; // an hour, the longest check, and the last ones
const BOOT_LIMIT_MS = 10 * 60e3;
const WAKE_LIMIT_MS = 30e3; // a woken VM's guest agent answers at once, or something is wrong
const QUIET_MS = 10e3; // a VM that has just started calms down before it's saved
const FINAL = ['done', 'error', 'cancelled'];

const runs = runStore({ folder: 'filecheck', idRe: /^fck[a-f0-9]{8}$/, final: FINAL, keep: 30 });
const { dir: runDir, save, load, setState } = runs;
const samplePath = (id) => path.join(runDir(id), 'sample');
const shotsDir = (id) => path.join(runDir(id), 'shots');

const active = new Map(); // run id -> { cancel, handsOn, until, live }
const queue = [];

// parts of a message come from the VM (user and file names, addresses): one message stays one line
export const oneLine = (msg) => String(msg).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 2000);
const note = (r, msg) => {
  try { fs.appendFileSync(path.join(runDir(r.id), 'log.txt'), `${new Date().toTimeString().slice(0, 8)} ${oneLine(msg)}\n`); } catch {}
};
function publicRun(r) {
  const { template, ...rest } = r;
  let shots = 0;
  try { shots = fs.readdirSync(shotsDir(r.id)).filter((n) => /^\d{3}\.png$/.test(n)).length; } catch {}
  return { ...rest, template: { id: template.id, name: template.name }, shots, final: runs.isFinal(r) };
}

// ---------- validation ----------
/** The original file name, kept only for display and for its extension. */
export function cleanFileName(name) {
  return shortName(safeName(String(name || 'file').split(/[\\/]/).pop()), 120);
}
/** The name it gets in the VM: its own in plain letters (or "Setup"), plus its extension, if a simple one. */
export function guestFileName(fileName) {
  const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(fileName) || [])[1];
  return `${disguise.plainStem(ext ? fileName.slice(0, -ext.length - 1) : fileName)}${ext ? `.${ext.toLowerCase()}` : ''}`;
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
    durationSec, network, fakenetHelper, handsOn: b.handsOn === true,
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
    disguise: true, // looks like an ordinary PC
    looksLike: null, // the ready copy it wakes from, if any (set in readycopy.js)
    clipboard: false, // the live screen must not share this computer's clipboard with the file
  };
}

// ---------- the scripts that open the file in the VM ----------
/**
 * Windows: open the file as the signed-in user (a scheduled task with an interactive logon), so
 * a program shows its windows on the screen the screenshots see. Without a signed-in user it
 * starts as SYSTEM instead. Prints "user" or "system".
 */
export function windowsOpenScript(file, user) {
  return `$path = ${psString(file)}; $user = ${psString(user || '')}; $how = 'system'
if ($user) {
  try {
    $act = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c start "" "' + $path + '"')
    $who = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
    Register-ScheduledTask -TaskName '${disguise.TASK_NAME}' -Action $act -Principal $who -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName '${disguise.TASK_NAME}' -ErrorAction Stop
    $how = 'user'
    Start-Sleep -Seconds 2
    Unregister-ScheduledTask -TaskName '${disguise.TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue
  } catch { $how = 'system' }
}
if ($how -eq 'system') { Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', 'start', '""', ('"' + $path + '"')) }
Write-Output $how`;
}
/**
 * Windows asks "Do you want to allow this app to make changes?" when a program wants administrator
 * rights, and in a check nobody is there to press Yes. In the check's throwaway copy only, an
 * administrator's programs get those rights without the question. Prints "admin" or "standard":
 * for a standard user Windows wants an administrator's password, and nothing can answer that.
 */
export function windowsAllowAdminScript(user) {
  return `$user = ${psString(user || '')}
$k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'
Set-ItemProperty -Path $k -Name ConsentPromptBehaviorAdmin -Value 0 -Type DWord -ErrorAction Stop
Set-ItemProperty -Path $k -Name PromptOnSecureDesktop -Value 0 -Type DWord -ErrorAction Stop
$names = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { ([string]$_.Name).Split('\\')[-1] })
if ($names -contains $user) { 'admin' } else { 'standard' }`;
}
/** Linux: make it executable and start it in the background as the user ($1 file, $2 user). */
export const LINUX_OPEN_SCRIPT = `f="$1"; u="$2"; d=$(dirname -- "$f")
chmod +x -- "$f"
if [ -n "$u" ] && [ "$u" != root ]; then
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$u" -- sh -c 'cd -- "$1" && setsid -- "$2" > "$2.out" 2>&1 < /dev/null &' sh "$d" "$f"
  else # Alpine
    D="$d" F="$f" su -s /bin/sh "$u" -c 'd=$D; f=$F; unset D F; cd -- "$d" && setsid -- "$f" > "$f.out" 2>&1 < /dev/null &'
  fi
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
  runs.prune();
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

export const getRun = (id) => publicRun(runs.get(id));
export const listRuns = () => runs.all().map(publicRun);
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
  const r = runs.get(id);
  if (runs.isFinal(r)) return publicRun(r);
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
export const deleteRun = runs.remove;

/** Someone clicked or typed in the check's live screen: from now on the mouse and the keys are theirs. */
export function tookOver(id) {
  const r = runs.get(id);
  const ctl = active.get(id);
  if (!ctl) throw err(409, 'This check is not running');
  if (!ctl.handsOn) {
    ctl.handsOn = true;
    ctl.run.handsOn = true;
    note(ctl.run, 'You used the live screen: the mouse and the keys are yours now.');
    save(ctl.run);
  }
  return publicRun(ctl.run || r);
}
/**
 * What the check's own page shows: { run, now, live, reporting, log }. live: the report so far
 * while the file runs (null before, and once run.report is there).
 */
export function liveView(id) {
  const r = runs.get(id);
  const ctl = active.get(id);
  const over = runs.isFinal(r);
  return { run: publicRun(r), now: new Date().toISOString(), live: over ? null : ctl?.live || null, reporting: !over && !!ctl?.reporting, log: readLog(id).text.slice(-20000) };
}
const WATCH_LIMIT_MS = 3600e3;
/** When a check ends with addSec more, an hour after it began at the latest. */
export function laterEnd(until, began, addSec) {
  const add = Math.round(Number(addSec));
  if (!(add >= 30 && add <= 3600)) throw err(400, 'addSec must be between 30 and 3600');
  const later = Math.min(until + add * 1000, began + WATCH_LIMIT_MS);
  if (later <= until) throw err(409, 'A check can watch for an hour at most');
  return later;
}
/** While the file runs: { addSec } watches longer (up to an hour in all), { finish: true } ends now with a report. */
export function changeTime(id, { addSec, finish } = {}) {
  runs.get(id);
  const ctl = active.get(id);
  if (!ctl?.until || ctl.run?.state !== 'running') throw err(409, 'The file is not running');
  const r = ctl.run;
  if (finish === true) {
    ctl.until = Date.now();
    note(r, 'You ended the watching early.');
  } else {
    const began = Date.parse(r.runningSince);
    ctl.until = laterEnd(ctl.until, began, addSec);
    r.durationSec = Math.round((ctl.until - began) / 1000);
    note(r, `You added time: watching for ${r.durationSec} s in all.`);
  }
  r.endsAt = new Date(ctl.until).toISOString();
  save(r);
  return publicRun(r);
}

// one check at a time: each is a whole VM
let busy = false;
function pump() {
  if (busy || !queue.length) return;
  const id = queue.shift();
  const r = load(id);
  if (!r || r.state !== 'queued') return pump();
  busy = true;
  toPrepare = null;
  const ctl = { cancel: false, handsOn: r.handsOn === true, until: 0, run: r };
  active.set(id, ctl);
  execute(r, ctl).catch((e) => console.error(`file check ${id}:`, e.message)).finally(() => {
    active.delete(id);
    busy = false;
    if (!queue.length && load(id)?.state === 'done') toPrepare = r;
    pump();
    if (!busy) prepareNext().catch((e) => console.error('ready copy for file checks:', e.message));
  });
}

// ---------- the ready copy for the next check ----------
let toPrepare = null; // the check whose template and network the next ready copy is for
let making = null; // { template, id, ctl, saving, done } while one is being made
const READY_SCRIPTS = [disguise.WINDOWS_CLEAN_SCRIPT, disguise.windowsDecoysScript('user'), disguise.WINDOWS_PROBE_AUDIT_ON, behaviour.WINDOWS_AUDIT_ON, windowsAllowAdminScript('user')];
const cancelled = () => Object.assign(new Error('Cancelled'), { cancelled: true });
const readyKey = (r) => readycopy.keyOf(checkSpec(r), r.template.id, READY_SCRIPTS);

/** After a check, with none waiting: makes the ready copy that the next one wakes, unless there is one. */
async function prepareNext() {
  const r = toPrepare;
  toPrepare = null;
  if (!r || busy || making) return;
  const job = { template: r.template.id, id: null, ctl: { cancel: false }, saving: false };
  making = job;
  job.done = makeReady(r, job).finally(() => { making = null; });
  await job.done;
}

async function makeReady(r, job) {
  const { ctl } = job;
  const key = readyKey(r);
  if (!readycopy.wanted(r.template.id, r.network, key, r.template.spec)) return;
  const rec = await readycopy.begin(r.template.id, r.network, key);
  job.id = rec.id;
  const stopIfCancelled = () => { if (ctl.cancel) throw cancelled(); };
  const notes = [];
  const say = (msg) => notes.push(oneLine(msg));
  try {
    const spec = checkSpec({ ...r, id: rec.id });
    stopIfCancelled();
    await qemu.clone(r.template.id, spec, { linked: true });
    // without its network now, every check that wakes from it would start without one
    if (r.network === 'fakenet' && !(r.fakenetHelper && await fakenetReady(say, r.fakenetHelper, ctl))) {
      stopIfCancelled();
      throw new Error("the fake internet didn't answer");
    }
    stopIfCancelled();
    await qemu.start(spec);
    const { qga } = qemu.paths(rec.id);
    const booted = await waitForAgent(rec.id, stopIfCancelled, BOOT_LIMIT_MS);
    const { ok } = await prepareInside(say, qga, booted, ctl);
    stopIfCancelled();
    // what went wrong once may go right in the next check: never keep a half-prepared one
    if (!ok) throw new Error(`it wasn't fully prepared: ${notes.join(' ')}`);
    for (const by = Date.now() + QUIET_MS; Date.now() < by && !ctl.cancel;) await sleep(250);
    stopIfCancelled();
    job.saving = true;
    await readycopy.finish(rec, notes);
  } catch (e) {
    if (ctl.cancel) await readycopy.forget(rec);
    else {
      await readycopy.failed(rec, e.message);
      console.error(`ready copy for file checks with "${r.template.name}":`, e.message);
    }
  }
}

/** A check starts, or the template changes: a ready copy that is still starting makes way; one that is being saved is finished first. */
async function stopMaking() {
  const job = making;
  if (!job) return;
  if (!job.saving) {
    job.ctl.cancel = true;
    if (job.id) await qemu.stop(job.id, { force: true }).catch(() => {});
  }
  await job.done.catch(() => {});
}

/** The template is about to change or go: its ready copies go first. */
export async function dropReady(templateId) {
  if (toPrepare?.template.id === templateId) toPrepare = null;
  if (making?.template === templateId) await stopMaking();
  await readycopy.drop(templateId);
}

// ---------- what Defender found ----------
// Before the file goes in: is real-time protection on yet? Right after boot it can still be
// starting, and a file copied in then is never looked at.
export const DEFENDER_READY_SCRIPT = `try { [bool](Get-MpComputerStatus -ErrorAction Stop).RealTimeProtectionEnabled } catch { 'error' }`;

// At the end: scan the file (if it's still there), then list what Defender detected in this
// copy. Only the file's path goes into the script, base64-encoded. Detections count if they
// came after this copy booted, or name the file; the rest are the template's own old ones.
export function defenderScript(file) {
  return `$path = ${psString(file)}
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
const SIGNIN_WAIT_MS = 2 * 60 * 1000;
/** Prints 1 when Windows is set to sign in by itself. */
export const WINDOWS_AUTOLOGON_SCRIPT = "(Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue).AutoAdminLogon";

/**
 * Windows with auto sign-in: the guest agent answers before the user is signed in, so wait up
 * to 2 minutes for them. Then the file opens as that user, on the screen the screenshots see.
 */
async function waitForSignIn(say, qga, info, ctl) {
  if (info.user) return info;
  const res = await withAgent(qga, (a) => powershell(a, WINDOWS_AUTOLOGON_SCRIPT, { timeoutMs: 30000 })).catch(() => null);
  if (String(res?.out || '').trim().split('\n').pop() !== '1') return info;
  const by = Date.now() + SIGNIN_WAIT_MS;
  while (Date.now() < by && !ctl.cancel) {
    await sleep(3000);
    const now = await withAgent(qga, (a) => guestInfo(a), { syncTimeout: 2000 }).catch(() => null);
    if (now?.user) {
      say(`Signed in by itself as ${now.user}.`);
      return now;
    }
  }
  if (ctl.cancel) return info;
  say("Auto sign-in is on, but nobody was signed in after 2 minutes: the file opens as SYSTEM, behind the sign-in screen.");
  return info;
}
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
async function waitForDefender(say, qga, ctl) {
  const by = Date.now() + DEFENDER_WAIT_MS;
  let last = '?';
  for (;;) {
    const res = await withAgent(qga, (a) => powershell(a, DEFENDER_READY_SCRIPT, { timeoutMs: 30000 })).catch(() => null);
    last = String(res?.out || '').trim().split('\n').pop() || '?';
    if (last === 'True') { say("Defender's real-time protection is on."); return true; }
    if (ctl.cancel || Date.now() > by) break;
    await sleep(5000);
  }
  say(`Defender's real-time protection didn't come on (${last === 'False' ? 'off' : 'no answer'}); copying the file in anyway.`);
  return false;
}

// ---------- the behaviour report ----------
async function snapshot(qga, info) {
  try {
    const res = await withAgent(qga, (a) => (info.os === 'windows'
      ? powershell(a, behaviour.WINDOWS_SNAPSHOT, { timeoutMs: 90000 })
      : exec(a, '/bin/sh', ['-c', behaviour.LINUX_SNAPSHOT, 'sh'], { timeoutMs: 90000 })));
    return behaviour.parseSnapshot(res.out);
  } catch {
    return null;
  }
}

async function probeLog(qga, since) {
  try {
    return disguise.parseProbes((await withAgent(qga, (a) => powershell(a, disguise.windowsProbesScript(since), { timeoutMs: 120000 }))).out);
  } catch {
    return [];
  }
}

async function lookupLog(qga, since) {
  try {
    return behaviour.parseLookups((await withAgent(qga, (a) => powershell(a, behaviour.windowsLookupsScript(since), { timeoutMs: 60000 }))).out);
  } catch {
    return null;
  }
}

async function startLog(qga, since, after = 0) {
  try {
    const res = await withAgent(qga, (a) => powershell(a, behaviour.windowsStartedScript(since, after), { timeoutMs: 120000 }));
    return behaviour.parseStarted(res.out);
  } catch {
    return null;
  }
}

async function newFiles(qga, info, sample, since) {
  try {
    const res = await withAgent(qga, (a) => (info.os === 'windows'
      ? powershell(a, behaviour.windowsFilesScript(sample, since), { timeoutMs: 180000 })
      : exec(a, '/bin/sh', ['-c', behaviour.LINUX_FILES_SCRIPT, 'sh', sample, ...(since ? [String(Math.floor(Date.parse(since) / 1000))] : [])], { timeoutMs: 120000 })));
    return behaviour.parseFiles(res.out);
  } catch {
    return null;
  }
}

// What the check's VM tried to reach on the fake internet, from the helper's log.
async function fakenetLog(r, qga, quiet = false) {
  if (!r.fakenetHelper) return undefined;
  try {
    const ifs = await withAgent(qga, (a) => a.cmd('guest-network-get-interfaces', null, 10000));
    const ip = (Array.isArray(ifs) ? ifs : []).flatMap((i) => i['ip-addresses'] || [])
      .map((x) => x['ip-address']).find((x) => /^10\.66\.0\.\d{1,3}$/.test(x || ''));
    if (!ip) { if (!quiet) note(r, "The fake internet's log: the VM had no fake-internet address, so it never reached it."); return { connections: [], dns: [] }; }
    // from its own clock's time when this check began: the check before this one can have had the same
    // address, and what that one looked up would count as known already. Without it, a minute to spare.
    const since = r.fakenetFrom || Math.floor(Date.parse(r.startedAt) / 1000) - 60;
    const helper = qemu.paths(r.fakenetHelper);
    const res = await withAgent(helper.qga, (a) => exec(a, '/bin/sh', ['-c', behaviour.FAKENET_LOG_SCRIPT, 'sh', String(since), ip], { timeoutMs: 60000 }));
    return behaviour.parseFakenet(res.out);
  } catch (e) {
    if (!quiet) note(r, `Couldn't read the fake internet's log: ${e.message}`);
    return undefined;
  }
}

/** Waits (up to 2 minutes) until the fake internet's helper answers, before the check's VM looks for it. Its clock's time then, or null. */
async function fakenetReady(say, helper, ctl) {
  const { qga } = qemu.paths(helper);
  for (const by = Date.now() + 120e3; Date.now() < by && !ctl.cancel;) {
    const res = await withAgent(qga, (a) => exec(a, '/bin/sh', ['-c', behaviour.FAKENET_READY_SCRIPT], { timeoutMs: 60000 }), { syncTimeout: 2000 }).catch(() => null);
    const clock = behaviour.readyClock(res?.out);
    if (clock) return clock;
    await sleep(2000);
  }
  if (!ctl.cancel) say("The fake internet didn't answer: the check goes on, but it may see no network.");
  return null;
}

/**
 * While the file runs: looks at the VM again and again, and keeps the report so far in ctl.live
 * for the check's page. Only the "watch" goes into the final report, which reads the rest afresh.
 */
async function lookAgain(r, ctl, qga, info, watch, look) {
  const show = () => {
    const rep = behaviour.liveReport(watch, look.started, { sample: r.guestPath, files: look.files, fakenet: look.fakenet, lookups: look.lookups });
    ctl.live = behaviour.stampFlags(rep, look.seen, (Date.now() - Date.parse(r.runningSince)) / 1000);
  };
  const due = (at) => Date.now() >= at && Date.now() < ctl.until && !ctl.cancel;
  // quick ones first: which programs started, then what they try to reach
  const startsLogged = info.os === 'windows' && !!watch.before?.now;
  if (startsLogged) {
    const more = await startLog(qga, watch.before.now, look.started.at(-1)?.rec);
    if (more) look.started = look.started.concat(more).slice(0, 20000);
    show();
  }
  if (startsLogged && due(0)) look.lookups = await lookupLog(qga, watch.before.now) || look.lookups;
  if (r.network === 'fakenet' && due(0)) {
    look.fakenet = behaviour.fakenetSince(await fakenetLog(r, qga, true), look.netBefore) || look.fakenet;
    show();
  }
  if (!startsLogged || due(look.snapAt)) {
    behaviour.addSample(watch, await snapshot(qga, info));
    look.snapAt = Date.now() + SNAP_EVERY_MS;
    show();
  }
  if (due(look.filesAt)) {
    look.files = await newFiles(qga, info, r.guestPath, watch.before?.now) || look.files;
    look.filesAt = Date.now() + FILES_EVERY_MS;
    show();
  }
}

async function shootEvery(r, ctl) {
  while (Date.now() < ctl.until && !ctl.cancel) {
    for (const next = Date.now() + SHOT_EVERY_MS; Date.now() < Math.min(next, ctl.until) && !ctl.cancel;) await sleep(500);
    await takeShot(r);
  }
}

function report(r, rep, complete) {
  r.report = { ...rep, complete };
  note(r, `Verdict: ${behaviour.VERDICT_TEXT[rep.verdict]}${complete ? '' : ' (the VM stopped or a snapshot failed, so this saw less than usual)'}.`);
  // Defender's finds are already in the log, as RED FLAG lines
  for (const f of rep.flags.filter((x) => x.level !== 'malicious').slice(0, 30)) note(r, `Flag: ${f.text}`);
  for (const n of rep.notes) note(r, `Normal for an installer: ${n}`);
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

// ---------- starting and preparing the VM ----------
/** Waits until the guest agent answers; the VM's guestInfo. */
async function waitForAgent(id, checkCancel, limitMs) {
  const { qga } = qemu.paths(id);
  const by = Date.now() + limitMs;
  for (;;) {
    checkCancel();
    if (Date.now() > by) throw new Error(`The guest agent did not answer within ${limitMs >= 60e3 ? `${limitMs / 60e3} minutes` : `${limitMs / 1000} seconds`}`);
    if (!qemu.status(id).running) throw new Error('The VM stopped while booting');
    const info = await withAgent(qga, (a) => guestInfo(a), { syncTimeout: 2000 }).catch(() => null);
    if (info) return info;
    await sleep(2000);
  }
}

/**
 * Everything between booting and the file: signing in, Defender, looking like an ordinary PC and
 * Windows' logs. say: where its messages go. ok: every step worked, so a ready copy can be made of it.
 */
async function prepareInside(say, qga, booted, ctl) {
  const checkCancel = () => { if (ctl.cancel) throw cancelled(); };
  if (booted.os !== 'windows') return { info: booted, defenderWasOn: false, ok: true };
  const info = await waitForSignIn(say, qga, booted, ctl);
  checkCancel();
  const defenderWasOn = await waitForDefender(say, qga, ctl);
  let ok = !!info.user && defenderWasOn;
  const failed = (msg) => { ok = false; say(msg); };
  const clean = await withAgent(qga, (a) => powershell(a, disguise.WINDOWS_CLEAN_SCRIPT, { timeoutMs: 120000 })).catch(() => null);
  const n = /cleaned (\d+)\s*$/.exec(String(clean?.out || ''))?.[1];
  if (n) say(`Made it look like an ordinary PC (${n} names changed inside Windows).`);
  else failed("Couldn't hide the VM's names inside Windows: a program that looks for a VM may do nothing.");
  if (info.user) await withAgent(qga, (a) => powershell(a, disguise.windowsDecoysScript(info.user), { timeoutMs: 60000 })).catch(() => {});
  const reads = await withAgent(qga, (a) => powershell(a, disguise.WINDOWS_PROBE_AUDIT_ON, { timeoutMs: 30000 })).catch(() => null);
  if (!/on\s*$/.test(String(reads?.out || ''))) failed("Couldn't turn on Windows' log of registry reads: a program that looks for a VM that way won't be flagged.");
  checkCancel();
  const on = await withAgent(qga, (a) => powershell(a, behaviour.WINDOWS_AUDIT_ON, { timeoutMs: 30000 })).catch(() => null);
  if (!/on\s*$/.test(String(on?.out || ''))) failed("Couldn't turn on Windows' log of started programs: short-lived ones may be missed.");
  if (info.user) {
    const adm = String((await withAgent(qga, (a) => powershell(a, windowsAllowAdminScript(info.user), { timeoutMs: 60000 })).catch(() => null))?.out || '').trim().split('\n').pop().trim();
    if (adm === 'standard') say(`${info.user} isn't an administrator: a program that asks for administrator rights will wait for a password. Use an administrator account in the template to check installers.`);
    else if (adm !== 'admin') failed("Couldn't turn off Windows' administrator question: an installer may wait for an answer.");
  }
  return { info, defenderWasOn, ok };
}

// In a VM that has just woken: get a fresh address (its lease may have run out while it was
// saved), and see that Defender is still on. Prints True or False.
export const wokenScript = (network) => `${network === 'fakenet' ? `try { $p = Start-Process -FilePath ipconfig.exe -ArgumentList '/renew' -WindowStyle Hidden -PassThru; [void]$p.WaitForExit(15000) } catch {}
` : ''}${DEFENDER_READY_SCRIPT}`;

/** Wakes a copy of the ready one and sets its clock, which stood still. Its guestInfo, with defenderOn; throws when anything is off. */
async function wakeReady(r, spec, ready, ctl, checkCancel) {
  const { qga } = qemu.paths(r.id);
  setState(r, 'booting');
  if (r.fakenetHelper) r.fakenetFrom = await fakenetReady((msg) => note(r, msg), r.fakenetHelper, ctl);
  checkCancel();
  await readycopy.wake(ready, spec);
  const info = await waitForAgent(r.id, checkCancel, WAKE_LIMIT_MS);
  await withAgent(qga, (a) => setClock(a, info.os));
  await takeShot(r);
  checkCancel();
  info.defenderOn = false;
  if (info.os === 'windows') {
    const res = await withAgent(qga, (a) => powershell(a, wokenScript(r.network), { timeoutMs: 60000 }));
    info.defenderOn = String(res.out || '').trim().split('\n').pop().trim() === 'True';
    if (!info.user) throw new Error('nobody was signed in');
    if (!info.defenderOn) throw new Error("Defender's real-time protection wasn't on");
  }
  for (const msg of ready.notes || []) note(r, msg);
  note(r, `Awake: ${info.osName || info.os}${info.user ? `, user ${info.user}` : ''}`);
  return info;
}

// ---------- one run ----------
/** The report, after a last look inside the VM if it is still on. */
async function lastLook(r, qga, info, watch, look, { sample, defenderWasOn }) {
  const stamp = (rep) => behaviour.stampFlags(rep, look.seen, (Date.now() - Date.parse(r.runningSince)) / 1000);
  if (!qemu.status(r.id).running) return report(r, stamp(behaviour.finalReport(watch, look, { sample, defender: r.defender })), false);
  const windows = info.os === 'windows';
  const since = watch.before?.now;
  if (windows) await askDefender(r, qga);
  const last = await snapshot(qga, info);
  behaviour.addSample(watch, last);
  const started = windows && since ? await startLog(qga, since) : null;
  const probes = windows && since ? await probeLog(qga, since) : [];
  const lookups = windows && since ? await lookupLog(qga, since) : null;
  const files = await newFiles(qga, info, sample, since);
  const fakenet = r.network === 'fakenet' ? behaviour.fakenetSince(await fakenetLog(r, qga), look.netBefore) : undefined;
  const whole = !!watch.before && !!last && !!files && (!windows || !!started);
  report(r, stamp(behaviour.finalReport(watch, look, { sample, started, files, defender: r.defender, fakenet, probes, defenderWasOn, lookups })), whole);
}

async function execute(r, ctl) {
  const id = r.id;
  const spec = checkSpec(r);
  const p = qemu.paths(id);
  const checkCancel = () => { if (ctl.cancel) throw cancelled(); };
  const say = (msg) => note(r, msg);
  let info = null;
  let defenderWasOn = false;
  setState(r, 'creating', { startedAt: new Date().toISOString() });
  try {
    await stopMaking();
    checkCancel();
    const net = r.network === 'fakenet' ? 'fake internet' : 'none';
    const ready = readycopy.find(r.template.id, r.network, readyKey(r));
    if (ready) {
      try {
        note(r, `Waking a throwaway, isolated copy of "${r.template.name}" that is ready to use (network: ${net})`);
        info = await wakeReady(r, spec, ready, ctl, checkCancel);
        defenderWasOn = info.defenderOn;
      } catch (e) {
        checkCancel();
        // a VM's own saved state is kept for another try; this one isn't
        const why = String(e.message).replace(/ It's kept, so nothing is lost\.$/, '').replace(/\.$/, '');
        note(r, `It didn't wake (${why}), so the check starts the normal way.`);
        await qemu.remove(id);
        await readycopy.failed(ready, e.message);
      }
    }
    if (!info) {
      note(r, `Making a throwaway, isolated copy of "${r.template.name}" (network: ${net})`);
      await qemu.clone(r.template.id, spec, { linked: true });
      checkCancel();
      setState(r, 'booting');
      if (r.fakenetHelper) r.fakenetFrom = await fakenetReady(say, r.fakenetHelper, ctl);
      checkCancel();
      await qemu.start(spec);
      const booted = await waitForAgent(id, checkCancel, BOOT_LIMIT_MS);
      note(r, `Booted: ${booted.osName || booted.os}${booted.user ? `, user ${booted.user}` : ''}`);
      await takeShot(r);
      checkCancel();
      ({ info, defenderWasOn } = await prepareInside(say, p.qga, booted, ctl));
    }
    checkCancel();
    // what the VM looks like before the file: the report is the difference

    const watch = behaviour.newWatch(await snapshot(p.qga, info));
    if (!watch.before) note(r, "Couldn't take the \"before\" snapshot: the report will be thin.");
    setState(r, 'copying');
    const name = guestFileName(r.fileName);
    const dir = info.downloads || (info.os === 'windows' ? 'C:\\Users\\Public\\Downloads' : '/tmp');
    const put = await withAgent(p.qga, (a) => writeFile(a, info, dir, name, fs.createReadStream(samplePath(id))));
    // the VM has it now: the Mac's copy goes
    fs.rmSync(samplePath(id), { force: true });
    note(r, `Copied into the VM as ${put.path}`);
    checkCancel();

    // what Windows itself already did on the fake internet
    const netBefore = r.network === 'fakenet' ? await fakenetLog(r, p.qga, true) : undefined;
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

    ctl.until = Date.now() + r.durationSec * 1000;
    r.endsAt = new Date(ctl.until).toISOString();
    save(r);
    const handsOff = () => ctl.handsOn || ctl.cancel || runs.isFinal(r) || Date.now() >= ctl.until || !qemu.status(id).running;
    disguise.moveMouse(p.qmp, handsOff).catch(() => {});
    if (info.os === 'windows' && /\.(exe|msi)$/i.test(put.path)) disguise.pressNext(p.qmp, handsOff).catch(() => {});
    const shooting = shootEvery(r, ctl);
    const look = { started: [], files: null, fakenet: undefined, lookups: [], netBefore, snapAt: 0, filesAt: Date.now() + 5000, seen: new Map() };
    while (Date.now() < ctl.until) {
      checkCancel();
      if (!qemu.status(id).running) {
        note(r, 'The VM shut down or restarted by itself during the check.');
        r.vmStopped = true;
        break;
      }
      await lookAgain(r, ctl, p.qga, info, watch, look);
      for (const next = Date.now() + SAMPLE_PAUSE_MS; Date.now() < Math.min(next, ctl.until) && !ctl.cancel;) await sleep(250);
    }
    ctl.until = 0;
    ctl.reporting = true;
    await shooting;
    note(r, 'Time is up.');
    await lastLook(r, p.qga, info, watch, look, { sample: put.path, defenderWasOn });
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
    ctl.until = 0; // whatever still watches stops
    fs.rmSync(samplePath(id), { force: true });
    if (lexists(vmDir(id))) {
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
  for (const r of runs.all().reverse()) { // oldest first, so the queue keeps its order
    const { id } = r;
    if (runs.isFinal(r)) {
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
  await readycopy.tidy();
  pump();
}
