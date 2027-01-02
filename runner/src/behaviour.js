// What a file did in a file check's VM: the behaviour report.
//
// A check takes a "before" snapshot after the VM boots, samples it while the file runs (programs
// can start and end between samples), and takes an "after" one at the end. The report is the
// difference: new programs, new ways to start with Windows (or Linux), network attempts and
// new files in the places programs drop things. Nothing from outside the VM goes into these
// scripts but the file's path, base64-encoded.
//
// It's a set of red flags, not proof: a quiet report means "no red flags found", never "safe".
import { psString } from './guestagent.js';
import { isProbe } from './disguise.js';

// ---------- Windows ----------

// One line of JSON: running programs, autostart entries, connections and the DNS cache.
export const WINDOWS_SNAPSHOT = `
$r = [ordered]@{ now = (Get-Date).ToString('o'); self = $PID; selfParent = 0; processes = @(); autoruns = @(); connections = @(); dns = @() }
try {
  $ps = @(Get-CimInstance Win32_Process)
  # the guest agent's service, which runs this script (through a helper process per command):
  # what it starts is the check's own doing. Asked of Windows' service list, not by a process
  # name, which a program could copy.
  # the helper that started this snapshot (it may have ended): its console window is ours too
  $r.selfParent = [int](@($ps | Where-Object { $_.ProcessId -eq $PID })[0].ParentProcessId)
  $svc = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'QEMU-GA' -and $_.ProcessId -gt 0 })
  $r.agent = if ($svc.Count) { [int]$svc[0].ProcessId } else { [int](@($ps | Where-Object { $_.ProcessId -eq $PID })[0].ParentProcessId) }
  $r.processes = @($ps | ForEach-Object { $c = [string]$_.CommandLine; [ordered]@{ pid = [int]$_.ProcessId; name = [string]$_.Name; path = [string]$_.ExecutablePath; parent = [int]$_.ParentProcessId; cmd = $c.Substring(0, [Math]::Min(400, $c.Length)) } })
} catch {}
$a = New-Object System.Collections.Generic.List[string]
$keys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunOnce')
Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -ne '.DEFAULT' } | ForEach-Object { $keys += ('Registry::' + $_.Name + '\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run'); $keys += ('Registry::' + $_.Name + '\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunOnce') }
foreach ($k in $keys) {
  # the names are asked of the key itself: Get-ItemProperty adds its own PSPath and the like, and an entry can start with PS too
  $p = Get-Item -LiteralPath $k -ErrorAction SilentlyContinue
  if ($p) { foreach ($n in $p.GetValueNames()) { $a.Add('Run key ' + ($k -replace '^Registry::', '') + ' : ' + $n + ' = ' + [string]$p.GetValue($n)) } }
}
foreach ($d in @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup") + @(Get-ChildItem 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup' })) {
  Get-ChildItem -LiteralPath $d -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' } | ForEach-Object { $a.Add('Startup folder : ' + $_.FullName) }
}
Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object { $a.Add('Scheduled task : ' + $_.TaskPath + $_.TaskName) }
Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | ForEach-Object { $a.Add('Service : ' + $_.Name + ' = ' + $_.PathName) }
$r.autoruns = @($a)
try { $r.connections = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object { $_.RemoteAddress -notmatch '^(0\\.0\\.0\\.0|::|127\\.|::1$)' } | ForEach-Object { [ordered]@{ remote = [string]$_.RemoteAddress; port = [int]$_.RemotePort; state = [string]$_.State; pid = [int]$_.OwningProcess } }) } catch {}
try { $r.dns = @(Get-DnsClientCache -ErrorAction Stop | ForEach-Object { [string]$_.Entry } | Select-Object -Unique) } catch {}
$r | ConvertTo-Json -Compress -Depth 4
`;

// One line of JSON: files written since the "before" snapshot (since: its time on the guest's own
// clock) in the places programs drop things. Without that time, since the VM booted, which also
// counts what the system itself wrote while it started.
export function windowsFilesScript(sample, since = null) {
  return `$sample = ${psString(sample)}
$since = ${since ? `[datetime]::Parse(${psString(since)})` : '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime'}
$dirs = @('C:\\ProgramData', 'C:\\Windows\\Temp', 'C:\\Users\\Public')
Get-ChildItem 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object { foreach ($s in @('Desktop', 'Documents', 'Downloads', 'AppData\\Roaming', 'AppData\\Local\\Temp')) { $dirs += (Join-Path $_.FullName $s) } }
# Windows' own busy folders are skipped, but a program file in a user's folder counts even there (malware hides in AppData\\Roaming\\Microsoft)
$prog = '\\.(exe|dll|scr|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|msi|jar)$'
$skip = '\\\\(Microsoft|Packages|ConnectedDevicesPlatform|Windows Defender|USOPrivate|USOShared|SoftwareDistribution)\\\\'
$f = @(foreach ($d in $dirs) { Get-ChildItem -LiteralPath $d -File -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { ($_.LastWriteTime -ge $since -or $_.CreationTime -ge $since) -and $_.FullName -ne $sample -and $_.FullName -ne ($sample + '.out') -and ($_.FullName -notmatch $skip -or ($_.FullName -like 'C:\\Users\\*' -and $_.Name -match $prog)) } })
# programs put where only an administrator can: installers use Program Files, and little adds to Windows' own folders
$f += @(Get-ChildItem -LiteralPath 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\Windows', 'C:\\Windows\\System32', 'C:\\Windows\\SysWOW64', 'C:\\Windows\\System32\\drivers' -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.CreationTime -ge $since -and $_.Name -match '\\.(exe|dll|scr|com|bat|cmd|ps1|vbs|js|sys)$' })
$f += @(Get-ChildItem -LiteralPath 'C:\\Program Files', 'C:\\Program Files (x86)' -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'WindowsApps' } | ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -File -Recurse -Force -ErrorAction SilentlyContinue } | Where-Object { $_.CreationTime -ge $since -and $_.Name -match $prog })
$f = @($f | Sort-Object FullName -Unique)
$sh = New-Object -ComObject WScript.Shell -ErrorAction SilentlyContinue
$r = [ordered]@{ total = $f.Count; files = @($f | Sort-Object @{ Expression = { $_.FullName -like 'C:\\Program Files*' } }, @{ Expression = { $_.Name -notmatch $prog } }, LastWriteTime | Select-Object -First 200 | ForEach-Object {
  $o = [ordered]@{ path = $_.FullName; size = [long]$_.Length }
  # what a shortcut starts
  if ($_.Extension -eq '.lnk') { try { $l = $sh.CreateShortcut($_.FullName); $o.target = [string]$l.TargetPath; $o.args = [string]$l.Arguments } catch {} }
  $o
}) }
$r | ConvertTo-Json -Compress -Depth 4`;
}

// Programs that start and end between two snapshots are missed by sampling. Windows can log
// every program start (event 4688) instead: turned on in the check's copy before the file goes
// in, read at the end. The GUID is "Process Creation", whatever Windows' language.
export const WINDOWS_AUDIT_ON = `
auditpol /set /subcategory:'{0CCE922B-69AE-11D9-BED3-505054503030}' /success:enable | Out-Null
$k = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Audit'
New-Item -Path $k -Force | Out-Null
New-ItemProperty -Path $k -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -PropertyType DWord -Force | Out-Null
$ok = $LASTEXITCODE -eq 0
# and which program looks up which name
wevtutil sl Microsoft-Windows-DNS-Client/Operational /e:true
if ($ok) { 'on' } else { 'off' }
`;

// One line of JSON: the names looked up since then, and by which process. Windows writes event
// 3006 as the program that asks, so its process number is the program's own.
export function windowsLookupsScript(since) {
  return `$since = [datetime]::Parse(${psString(since)})
$r = [ordered]@{ lookups = @() }
try {
  $r.lookups = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-DNS-Client/Operational'; Id = 3006; StartTime = $since } -MaxEvents 3000 -ErrorAction Stop |
    ForEach-Object { [string]$_.ProcessId + ' ' + [string]$_.Properties[0].Value } | Select-Object -Unique -First 500 | ForEach-Object { $p, $n = $_ -split ' ', 2; [ordered]@{ pid = [int]$p; name = $n } })
} catch {}
$r | ConvertTo-Json -Compress -Depth 4
`;
}

/** Its output as a list of { name, pid }. A name without a dot is a PC on the same network: left out. */
export const parseLookups = (out) => arr(lastJson(out)?.lookups).slice(0, 500)
  .map((x) => ({ name: str(x?.name, 255).toLowerCase().replace(/\.$/, ''), pid: Number(x?.pid) || 0 })).filter((x) => /^[^.]+\./.test(x.name));

// One line of JSON: every program started since the "before" snapshot (the guest's own clock),
// from the Security log. Only that time goes into the script, base64-encoded. after: a record's
// number, to read only what came later (the live view asks every few seconds).
export function windowsStartedScript(since, after = 0) {
  const n = Number.isSafeInteger(after) && after > 0 ? after : 0;
  const query = n
    ? `-LogName Security -FilterXPath '*[System[(EventID=4688) and (EventRecordID > ${n})]]'`
    : "-FilterHashtable @{ LogName = 'Security'; Id = 4688; StartTime = $since }";
  return `$since = [datetime]::Parse(${psString(since)})
$r = [ordered]@{ ok = $true; started = @() }
try {
  $r.started = @(Get-WinEvent ${query} -MaxEvents 5000 -ErrorAction Stop | Sort-Object RecordId | ForEach-Object {
    $d = @{}; ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $d[$_.Name] = [string]$_.'#text' }
    $c = [string]$d.CommandLine
    [ordered]@{ rec = [long]$_.RecordId; admin = ($d.TokenElevationType -eq '%%1937'); pid = [Convert]::ToInt32([string]$d.NewProcessId, 16); parent = [Convert]::ToInt32([string]$d.ProcessId, 16); path = [string]$d.NewProcessName; cmd = $c.Substring(0, [Math]::Min(400, $c.Length)) }
  })
} catch { if ($_.FullyQualifiedErrorId -notmatch 'NoMatchingEventsFound') { $r.ok = $false } }
$r | ConvertTo-Json -Compress -Depth 4
`;
}

/** Programs from WINDOWS_STARTED's output, as snapshot processes; null if Windows didn't say. */
export function parseStarted(out) {
  const r = lastJson(out);
  if (!r || r.ok === false) return null;
  return arr(r.started).slice(0, 5000).map((x) => {
    const p = plainPath(str(x?.path));
    return { pid: Number(x?.pid) || 0, name: str(p.split('\\').pop(), 120), path: p, parent: Number(x?.parent) || 0, cmd: str(x?.cmd), ...(x?.admin === true ? { admin: true } : {}), ...(Number(x?.rec) > 0 ? { rec: Number(x.rec) } : {}) };
  });
}

// The start log, in order: a process is the check's own if whatever held its parent's pid at
// that moment was (Windows reuses pids within minutes, so "a pid that was once ours" isn't
// enough). What names the file is never the check's own, nor is anything it starts.
function splitStarted(started, agent, sample) {
  const s = String(sample || '').toLowerCase();
  const names = (p) => !!s && (p.path.toLowerCase() === s || String(p.cmd || '').toLowerCase().includes(s));
  const holder = new Map(agent ? [[agent, true]] : []);
  const mine = [];
  const own = [];
  for (const p of started) {
    const isOwn = !!holder.get(p.parent) && !names(p);
    holder.set(p.pid, isOwn);
    (isOwn ? own : mine).push(p);
  }
  return { mine, own };
}

/** Adds the programs Windows logged as started (some may have come and gone between samples). */
export function addStarted(w, started, sample) {
  if (!started) return;
  const agent = w.before?.agent || 0;
  const { mine, own } = splitStarted(started, agent, sample);
  // a sample can catch one of the check's own commands whose helper had already ended
  for (const [k, p] of w.processes) if (own.some((o) => o.pid === p.pid && o.name.toLowerCase() === p.name.toLowerCase() && o.cmd === p.cmd)) w.processes.delete(k);
  w.admin = mine.some((p) => p.admin && p.path.toLowerCase() === String(sample || '').toLowerCase());
  for (const p of mine) {
    const k = `${p.pid}:${p.name}`;
    // already running before the file, or seen by a sample (with its full details)
    if (w.pids.has(k) || w.processes.has(k)) continue;
    if ([...w.processes.values()].some((x) => x.pid === p.pid && x.name.toLowerCase() === p.name.toLowerCase())) continue;
    if ((w.before?.processes || []).some((x) => x.pid === p.pid && x.name.toLowerCase() === p.name.toLowerCase())) continue;
    const { rec, ...seen } = p; // the log's own number is no use in a report
    w.processes.set(k, seen);
  }
  w.startLog = true;
}

// ---------- Linux ----------
// Writes a value the way JSON has it. Only an odd one needs other programs for that.
const Q = `q() { case "$1" in *[\\\\\\"[:cntrl:]]*) printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g' | tr -d '\\000-\\037';; *) printf '%s' "$1";; esac; }`;
// Prints the same JSON, built by hand with the tools every distro has. The kernel's own threads
// (kworker and others, children of process 2) aren't programs, and get another name all the time.
// It starts as few programs as it can: in an emulated VM each one takes a while, and a look that takes
// longer than a minute is given up.
export const LINUX_SNAPSHOT = `
${Q}
printf '{"now":"%s","agent":%s,"self":%s,"processes":[' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$PPID" "$$"
s=''; for d in /proc/[0-9]*; do
  { IFS= read -r n < "$d/comm" && IFS= read -r pp < "$d/stat"; } 2>/dev/null || continue
  pp=\${pp##*) }; pp=\${pp#* }; pp=\${pp%% *}; case "$pp" in ''|*[!0-9]*) pp=$(awk '/^PPid:/{print $2}' "$d/status" 2>/dev/null);; esac
  [ "$pp" != 2 ] || [ -e "$d/exe" ] || continue
  e=$(readlink "$d/exe" 2>/dev/null); c=$(tr '\\000' ' ' < "$d/cmdline" 2>/dev/null); [ "\${#c}" -le 400 ] || c=$(printf '%s' "$c" | cut -c1-400)
  printf '%s{"pid":%s,"name":"%s","path":"%s","parent":%s,"cmd":"%s"}' "$s" "\${d#/proc/}" "$(q "$n")" "$(q "$e")" "\${pp:-0}" "$(q "$c")"; s=','; done
printf '],"autoruns":['
s=''; set --; for f in /etc/crontab /etc/cron.d/* /etc/cron.hourly/* /etc/cron.daily/* /etc/cron.weekly/* /etc/cron.monthly/* /var/spool/cron/crontabs/* /var/spool/cron/* \\
  /etc/systemd/system/*.service /etc/systemd/system/*.timer /etc/systemd/system/*/*.service /etc/systemd/system/*/*.timer /home/*/.config/systemd/user/*.* /home/*/.config/systemd/user/*/*.* /root/.config/systemd/user/*.* /root/.config/systemd/user/*/*.* \\
  /etc/xdg/autostart/* /home/*/.config/autostart/* /root/.config/autostart/* /etc/rc.local /etc/init.d/* \\
  /etc/profile /etc/profile.d/* /etc/bash.bashrc /etc/bashrc /home/*/.bashrc /home/*/.profile /home/*/.bash_profile /home/*/.bash_login /home/*/.zshrc /home/*/.zprofile /root/.bashrc /root/.profile /root/.bash_profile /root/.bash_login /root/.zshrc /root/.zprofile; do
  [ ! -f "$f" ] || set -- "$@" "$f"; done
[ $# = 0 ] || sha256sum "$@" 2>/dev/null | { while IFS= read -r l; do printf '%s"%s %.12s"' "$s" "$(q "\${l#*  }")" "$(q "$l")"; s=','; done; }
printf '],"connections":['
# Alpine and other small systems have no ss, but BusyBox's netstat: its lines are put in the same order
conns() {
  if command -v ss >/dev/null; then ss -Htanp 2>/dev/null
  else { netstat -Wtanp 2>/dev/null || netstat -tanp 2>/dev/null || netstat -tan 2>/dev/null; } | awk '$1 ~ /^tcp/ { split($7, p, "/"); print $6, $2, $3, $4, $5, "pid=" p[1] "," }'; fi
}
s=''; conns | while read -r st rq sq loc rem rest; do
  case "$rem" in 127.*|'[::1]'*|::1:*|'[::ffff:127.'*|::ffff:127.*|'*:*'|0.0.0.0:*|'[::]:'*|:::*) continue;; esac
  p=\${rest#*pid=}; p=\${p%%,*}; case "$p" in ''|*[!0-9]*) p=0;; esac
  printf '%s{"remote":"%s","port":%s,"state":"%s","pid":%s}' "$s" "$(q "\${rem%:*}")" "\${rem##*:}" "$(q "$st")" "$p"; s=','; done
printf '],"dns":[]}\\n'
`;

// $1: the sample's path, $2: the time to count from, in seconds since 1970 (else since the VM booted). The
// find of Alpine and other small systems (BusyBox) has no -newermt: there a file with that time is compared with.
export const LINUX_FILES_SCRIPT = `
sample="$1"; now=$(date +%s); since=\${2:-$(( now - $(awk '{print int($1)}' /proc/uptime) ))}
${Q}
ref=; m=$(( (now - since) / 60 ))
if find / -maxdepth 0 -newermt "@$since" >/dev/null 2>&1; then set -- -newermt "@$since" -o -newerct "@$since"
else
  ref=$(mktemp) && touch -d "@$since" "$ref"; set -- -newer "$ref"
  # a copy that kept its old time; -cmin counts whole minutes, so none from just before
  if [ "$m" -gt 0 ] && find / -maxdepth 0 -cmin "-$m" >/dev/null 2>&1; then set -- "$@" -o -cmin "-$m"; fi
fi
look() { find /home /root /tmp /var/tmp /etc /usr/local /opt -xdev -type f "$@" 2>/dev/null | grep -v -e '/\\.cache/' -e '^/etc/ld.so.cache$' | grep -vxF -e "$sample" -e "$sample.out" -e "\${ref:-$sample}"; }
list=$(look '(' "$@" ')')
# most programs on Linux have no extension: the permission to run says it
runs=$(look '(' "$@" ')' -perm -100)
[ -z "$ref" ] || rm -f "$ref"
total=$(printf '%s' "$list" | grep -c . || true)
printf '{"total":%s,"files":[' "\${total:-0}"
# only the first 200 are listed: programs come before the rest, or a pile of other files would hide them
prog='\\.(exe|dll|sys|scr|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|msi|jar|sh|py|elf|so)$'
s=''; { printf '%s\\n' "$runs"; printf '%s\\n' "$list" | grep -iE "$prog"; printf '%s\\n' "$list" | grep -viE "$prog"; } | awk 'NF && !seen[$0]++' | head -n 200 | while IFS= read -r f; do [ -n "$f" ] || continue; x=; [ ! -x "$f" ] || x=',"runs":true'; printf '%s{"path":"%s","size":%s%s}' "$s" "$(q "$f")" "$(stat -c %s -- "$f" 2>/dev/null || echo 0)" "$x"; s=','; done
printf ']}\\n'
`;

// ---------- parsing ----------
const lastJson = (out) => { try { return JSON.parse(String(out).trim().split('\n').pop()); } catch { return null; } };
const str = (v, n = 400) => String(v ?? '').slice(0, n);
// Windows writes some paths with a prefix (\\?\C:\Windows\…, \??\C:\…): the same file without it
const plainPath = (p) => String(p).replace(/^\\(\\\?|\?\?)\\(?=[a-z]:\\)/i, '');
const arr = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);

// Leaves out what the guest agent is running right now (this snapshot's own PowerShell or sh,
// and what they started): the check's doing, not the file's. The file was opened earlier by a
// command that has ended, so it isn't one of them.
// sample: the file's path; what names it is the file running, and is never left out (in the
// start log, the file's process does come from the guest agent's command that opened it).
// roots: the agent's pid and this snapshot's own (its helper process may have ended already,
// which breaks the chain up to the agent).
function ownOut(processes, roots, sample = '') {
  const own = new Set([roots].flat().filter((x) => x > 0));
  if (!own.size) return processes;
  const s = String(sample).toLowerCase();
  const names = (p) => !!s && (p.path.toLowerCase() === s || String(p.cmd || '').toLowerCase().includes(s));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of processes) if (!own.has(p.pid) && own.has(p.parent) && !names(p)) { own.add(p.pid); grew = true; }
  }
  return processes.filter((p) => !own.has(p.pid));
}

/** A snapshot from either script's output: { processes, autoruns, connections, dns }, or null. */
export function parseSnapshot(out) {
  const r = lastJson(out);
  if (!r || typeof r !== 'object') return null;
  const agent = Number(r.agent) || 0;
  const procs = arr(r.processes).slice(0, 2000).map((x) => ({ pid: Number(x?.pid) || 0, name: str(x?.name, 120), path: plainPath(str(x?.path)), parent: Number(x?.parent) || 0, cmd: str(x?.cmd) }));
  // the snapshot's helper counts only if it has ended, or is still the agent's child: its pid
  // may already be another program's
  const sp = Number(r.selfParent) || 0;
  const holder = procs.find((p) => p.pid === sp);
  const selfParent = sp && (!holder || holder.parent === agent) ? sp : 0;
  return {
    agent,
    now: /^\d{4}-\d\d-\d\dT[\d:.]+([+-]\d\d:\d\d|Z)?$/.test(r.now || '') ? r.now : null,
    processes: ownOut(procs, [agent, Number(r.self) || 0, selfParent]),
    autoruns: arr(r.autoruns).slice(0, 5000).map((x) => str(x, 600)),
    connections: arr(r.connections).slice(0, 500).map((x) => ({ remote: str(x?.remote, 64), port: Number(x?.port) || 0, state: str(x?.state, 20), pid: Number(x?.pid) || 0 })),
    dns: arr(r.dns).slice(0, 500).map((x) => str(x, 255)),
  };
}

/** { total, files: [{ path, size }] } from either files script, or null. */
export function parseFiles(out) {
  const r = lastJson(out);
  if (!r || typeof r !== 'object') return null;
  return { total: Number(r.total) || 0, files: arr(r.files).slice(0, 200).map((x) => ({ path: str(x?.path, 600), size: Number(x?.size) || 0, ...(x?.runs === true ? { runs: true } : {}), ...(x?.target ? { target: str(x.target, 600), args: str(x.args) } : {}) })) };
}

// ---------- the report ----------
const PROGRAM = /\.(exe|dll|sys|scr|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|msi|jar|sh|py|elf|so)$/i;
// where Windows and Linux keep their own programs; a program running from elsewhere was put there
// (and Microsoft's per-user apps, which Windows starts by itself at sign-in)
// Windows' own "Recent items" shortcuts, written whenever the signed-in user opens something
// (the file itself included). They never start anything, so they're not "program files".
const RECENT_LNK = /^[a-z]:\\users\\[^\\]+\\appdata\\roaming\\microsoft\\windows\\recent\\[^\\]+\.lnk$/i;
const SYSTEM_DIR = /^([a-z]:\\windows\\(?!(temp|tasks)\\)|[a-z]:\\program files( \(x86\))?\\|[a-z]:\\programdata\\microsoft\\windows defender\\|[a-z]:\\users\\[^\\]+\\appdata\\local\\microsoft\\(onedrive|windowsapps|edgewebview)\\|\/(usr|bin|sbin|lib|lib64|snap|opt)\/)/i;

// What ordinary installers do. Listed as notes, not red flags: programs in Program Files, a
// shortcut that only starts one of them, and the unpacked helpers of the two common installer
// makers (NSIS's plug-ins; Inno Setup's own second program, named after the file).
const INSTALLED = /^[a-z]:\\program files( \(x86\))?\\[^\\]+\\/i;
const NSIS_HELPER = /\\appdata\\local\\temp\\ns[a-z0-9]{1,8}\.tmp\\[^\\]+\.dll$/i;
const INNO_DIR = /\\appdata\\local\\temp\\is-[a-z0-9]{5,12}\.tmp\\/i;
const leafOf = (p) => String(p).split('\\').pop().toLowerCase();
const innoSetup = (p, sample) => INNO_DIR.test(p) && !!sample && leafOf(p) === leafOf(sample).replace(/\.exe$/, '.tmp');
const innoHelper = (p) => INNO_DIR.test(p) && /\\_isetup\\_[a-z0-9]+\.(tmp|dll)$/i.test(p);
const plainShortcut = (f) => /\.lnk$/i.test(f.path) && !/\\startup\\[^\\]+$/i.test(f.path) && INSTALLED.test(f.target || '') && /^(--profile-directory=\w+)?$/.test(f.args || ''); // Edge's own, on the taskbar

// Defender adds a driver service of its own (MpKsl…) while it scans: not the file's doing
// (only that service entry itself: anything else that merely names the folder still counts)
const DEFENDER_OWN = /^Service : MpKsl[0-9a-f]{1,16} = (\\\?\?\\)?[a-z]:\\programdata\\microsoft\\windows defender\\definition updates\\[^\\]+\\MpKslDrv\.sys$/i;

// Windows looks these up by itself, with no file running: its connection test, updates, Defender,
// Edge and the widgets. Listed apart, not as red flags. Whole names, or names only Microsoft can
// add to: never a service where anyone can put a file.
const WINDOWS_NAMES = ['www.msftconnecttest.com', 'ipv6.msftconnecttest.com', 'dns.msftncsi.com', 'www.msftncsi.com', 'time.windows.com', 'wpad', 'g.live.com', 'login.live.com',
  'clients2.google.com', 'config.edge.skype.com', 'ecs.office.com', 'assets.msn.com', 'windows.msn.com', 'api.msn.com', 'www.msn.com', 'ntp.msn.com', 'www.bing.com', 'th.bing.com', 'r.bing.com', 'www.xboxab.com',
  'wdcp.microsoft.com', 'wdcpalt.microsoft.com', 'edge.microsoft.com', 'fe3cr.delivery.mp.microsoft.com', 'slscr.update.microsoft.com', 'go.microsoft.com',
  'edge-consumer-static.azureedge.net', 'searchapp.bundleassets.example', 'ocsp.digicert.com', 'crl3.digicert.com', 'crl4.digicert.com', 'oneocsp.microsoft.com', 'www.microsoft.com'];
const WINDOWS_ZONES = ['.data.microsoft.com', '.windowsupdate.com', '.update.microsoft.com', '.mp.microsoft.com', '.cdp.microsoft.com', '.iris.microsoft.com', '.smartscreen.microsoft.com', '.nelreports.net', '.in-addr.arpa', '.ip6.arpa'];
const windowsOwnName = (name) => {
  const n = String(name).toLowerCase().replace(/\.$/, '');
  return WINDOWS_NAMES.includes(n) || WINDOWS_ZONES.some((z) => n.endsWith(z));
};
// The helper answers every looked-up name with its own address, so a web connection there says no
// more than the name does (which has a flag of its own). An address the file knew by itself keeps
// its number in the log. Broadcasts are Windows saying hello on its network.
const HELPER = '10.66.0.1';
const isChatter = (c) => (c.remote === HELPER && ([80, 443].includes(c.port) || c.proto === 'ICMP')) || c.remote === '10.66.0.255' || c.remote === '255.255.255.255' || /^(22[4-9]|23\d)\./.test(c.remote);

/** What came on the fake internet since `before` (the log as it was when the file was opened). */
export function fakenetSince(now, before) {
  if (!now || !before) return now;
  const had = new Map(before.connections.map((c) => [`${c.remote}:${c.proto}:${c.port}`, c.count]));
  return {
    connections: now.connections.map((c) => ({ ...c, count: c.count - (had.get(`${c.remote}:${c.proto}:${c.port}`) || 0) })).filter((c) => c.count > 0),
    dns: now.dns.filter((n) => !before.dns.includes(n)),
  };
}

/** Collects what a check saw: start with the "before" snapshot, add samples, finish with the last one. */
export function newWatch(before) {
  return {
    before,
    pids: new Set((before?.processes || []).map((p) => `${p.pid}:${p.name}`)),
    processes: new Map(),
    connections: new Map(),
    dns: new Set(before?.dns || []),
    newDns: new Set(),
    last: null,
  };
}

export function addSample(w, snap) {
  if (!snap) return;
  for (const p of snap.processes) {
    const k = `${p.pid}:${p.name}`;
    if (!w.pids.has(k) && !w.processes.has(k)) w.processes.set(k, p);
  }
  for (const c of snap.connections) w.connections.set(`${c.remote}:${c.port}`, c);
  for (const d of snap.dns) if (!w.dns.has(d)) w.newDns.add(d);
  w.last = snap;
}

/** The pids of the file's own processes and everything they started. */
function descendants(processes) {
  const pids = new Set(processes.filter((p) => p.sample).map((p) => p.pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of processes) if (!pids.has(p.pid) && pids.has(p.parent)) { pids.add(p.pid); grew = true; }
  }
  pids.delete(0);
  return pids;
}

/**
 * The report: { verdict, flags: [{ level, text }], notes: [text], processes, autoruns, connections, dns, files }.
 * verdict: 'malicious' (Defender found something), 'suspicious' (a red flag) or 'clean' ("no red
 * flags found"). Notes are what an ordinary installer does too: they don't change the verdict. sample: the file's path in the VM; defender: the run's Defender answer.
 */
export function buildReport(w, { sample, files, defender, fakenet, probes = [], defenderWasOn = false, lookups = [] } = {}) {
  const flags = [];
  const notes = [];
  const before = new Set(w.before?.autoruns || []);
  const autoruns = (w.last?.autoruns || []).filter((a) => !before.has(a) && !DEFENDER_OWN.test(a)).slice(0, 100);
  const sampleLc = String(sample || '').toLowerCase();
  const everyProcess = [...w.processes.values()].map((p) => ({
    ...p,
    // the file itself, or what runs it (cmd.exe for a .bat, sh for a script)
    sample: !!sampleLc && ((!!p.path && p.path.toLowerCase() === sampleLc) || String(p.cmd || '').toLowerCase().includes(sampleLc)),
    outside: !!p.path && !SYSTEM_DIR.test(p.path) && p.path.toLowerCase() !== sampleLc && !innoSetup(p.path, sample) && !innoHelper(p.path),
  }));
  const processes = everyProcess.slice(0, 200);
  const connections = [...w.connections.values()].slice(0, 100);
  const dns = [...new Set([...w.newDns, ...lookups.map((l) => l.name).filter((n) => !fakenet?.dns.includes(n))])].slice(0, 100);
  const programs = (files?.files || []).filter((f) => (f.runs || PROGRAM.test(f.path)) && !RECENT_LNK.test(f.path));
  const installed = programs.filter((f) => INSTALLED.test(f.path));
  const shortcuts = programs.filter(plainShortcut);
  const helpers = programs.filter((f) => NSIS_HELPER.test(f.path) || innoHelper(f.path));
  const dropped = programs.filter((f) => ![installed, shortcuts, helpers].some((l) => l.includes(f)));

  if (w.admin) notes.push('It asked for administrator rights and got them');
  for (const dir of [...new Set(installed.map((f) => INSTALLED.exec(f.path)[0]))].slice(0, 10)) {
    const n = installed.filter((f) => f.path.startsWith(dir)).length;
    notes.push(`It installed ${n} program file${n === 1 ? '' : 's'} in ${dir}`);
  }
  if (shortcuts.length) notes.push(`It made ${shortcuts.length} shortcut${shortcuts.length === 1 ? '' : 's'} to what it installed`);
  if (helpers.length) notes.push(`It unpacked ${helpers.length} installer helper${helpers.length === 1 ? '' : 's'} into the Temp folder`);

  for (const d of defender?.detections || []) flags.push({ level: 'malicious', text: `Microsoft Defender found ${d.name}` });
  if (defenderWasOn && defender?.checked && !defender.realtime) flags.push({ level: 'suspicious', text: "Microsoft Defender's real-time protection was turned off while the file ran" });
  for (const p of everyProcess.filter((x) => x.outside)) flags.push({ level: 'suspicious', text: `A program ran from outside the system folders: ${p.path}` });
  // looking for a VM: by a command, or by reading the registry (Windows' own programs do that too)
  const asked = [...new Set(everyProcess.filter((p) => isProbe(p.cmd, sample)).map((p) => p.cmd.slice(0, 120)))];
  const read = [...new Set(probes.filter((p) => !SYSTEM_DIR.test(p.path)).map((p) => `${p.path.split('\\').pop()} read ${p.key.split('\\').slice(-2).join('\\')}`))];
  const looked = [...asked, ...read];
  if (looked.length) flags.push({ level: 'suspicious', text: `It checked what kind of PC this is, as programs do to spot a VM: ${looked.slice(0, 5).join('; ')}${looked.length > 5 ? '; …' : ''}` });
  for (const a of autoruns) flags.push({ level: 'suspicious', text: `New way to start automatically: ${a}` });
  if (dropped.length) flags.push({ level: 'suspicious', text: `It wrote ${dropped.length} program file${dropped.length === 1 ? '' : 's'}: ${dropped.slice(0, 5).map((f) => f.path).join(', ')}${dropped.length > 5 ? ', …' : ''}` });
  // on the fake internet, what Windows itself does there is no red flag
  const fromFile = descendants(everyProcess);
  for (const c of connections.filter((x) => !fakenet || !isChatter(x) || fromFile.has(x.pid))) flags.push({ level: 'suspicious', text: `Tried to connect to ${c.remote} port ${c.port} (${c.state})` });
  for (const c of (fakenet?.connections || []).filter((x) => !isChatter(x))) flags.push({ level: 'suspicious', text: `Reached the fake internet: ${c.remote} port ${c.port} (${c.proto}${c.count > 1 ? `, ${c.count} times` : ''})` });
  // a name only Windows' own programs asked for, and none that the file started, is no red flag;
  // one that nothing is known about is, unless Windows always asks for it
  const running = new Map([...(w.before?.processes || []), ...everyProcess].map((p) => [p.pid, p]));
  const windowsAsked = (pid) => {
    const p = running.get(pid);
    // Windows logs every program that starts: one it didn't log was there before the file
    if (!p) return !!w.startLog;
    return !fromFile.has(pid) && (!p.path || SYSTEM_DIR.test(p.path));
  };
  const askers = (n) => [...new Set(lookups.filter((l) => l.name === n).map((l) => l.pid))];
  const windowsOwn = [...new Set([...dns, ...(fakenet?.dns || [])])].filter((n) => windowsOwnName(n) || (askers(n).length > 0 && askers(n).every(windowsAsked)));
  const lookedUp = (names, where) => {
    const list = names.filter((n) => !windowsOwn.includes(n));
    if (list.length) flags.push({ level: 'suspicious', text: `Looked up ${list.length} name${list.length === 1 ? '' : 's'}${where}: ${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''}` });
  };
  lookedUp(fakenet?.dns || [], ' on the fake internet');
  lookedUp(dns, '');

  // the same program started twice is one flag
  for (let i = flags.length - 1; i > 0; i--) if (flags.findIndex((f) => f.text === flags[i].text) < i) flags.splice(i, 1);

  const verdict = flags.some((f) => f.level === 'malicious') ? 'malicious' : flags.length ? 'suspicious' : 'clean';
  return {
    verdict,
    flags: flags.slice(0, 100),
    notes,
    sampleRan: everyProcess.some((p) => p.sample),
    processes,
    autoruns,
    connections,
    dns,
    files: files ? { total: files.total, list: files.files.slice(0, 200) } : null,
    fakenet: fakenet || null,
    windowsOwn,
    lookups: [...new Set(lookups.map((l) => l.name))].slice(0, 200).map((n) => ({ name: n, by: [...new Set(askers(n).map((pid) => running.get(pid)?.name || `process ${pid}`))].slice(0, 5) })),
  };
}

/** The report so far, while the file still runs: the watch itself stays as it was. */
export function liveReport(w, started, opts) {
  const now = { ...w, processes: new Map(w.processes) };
  addStarted(now, started, opts?.sample);
  return buildReport(now, opts);
}

/**
 * The report at the end. What was read while the file ran (look) counts where the last reading
 * failed: a file can shut the VM down, or clear Windows' log, and what it did before that was seen.
 */
export function finalReport(w, look, { started, files, fakenet, lookups, ...opts } = {}) {
  const again = new Set((started || []).map((p) => p.rec));
  const all = [...look.started.filter((p) => !again.has(p.rec)), ...(started || [])];
  addStarted(w, started || all.length ? all : null, opts.sample);
  return buildReport(w, { ...opts, files: files || look.files, fakenet: fakenet || look.fakenet, lookups: lookups || look.lookups });
}

/** Says when each red flag was first seen: { text -> seconds after the file was opened }. */
export function stampFlags(report, seen, seconds) {
  for (const f of report.flags) {
    // a flag whose count grew is still the same one
    const k = f.text.replace(/, \d+ times\)$/, ')').replace(/^(Looked up|It wrote) \d+ .*$/, '$1');
    if (!seen.has(k)) seen.set(k, Math.max(0, Math.round(seconds)));
    f.at = seen.get(k);
  }
  return report;
}

export const VERDICT_TEXT = { malicious: 'Clearly malicious', suspicious: 'Suspicious', clean: 'No red flags found' };

// ---------- the fake internet's log ----------
// Runs in the fake-internet helper: its kernel log ("fakenet " lines, one per connection the
// helper answered) and dnsmasq's name lookups, since $1 (seconds since 1970), from the check
// VM's address $2. Prints raw lines, "K " or "D " first; parseFakenet reads them.
export const FAKENET_LOG_SCRIPT = `
since="$1"; ip="$2"
case "$since" in ''|*[!0-9]*) exit 2;; esac
case "$ip" in ''|*[!0-9.]*) exit 2;; esac
journalctl -k -o cat --no-pager --since "@$since" 2>/dev/null | grep -F 'fakenet ' | grep -F "SRC=$ip " | head -n 2000 | sed 's/^/K /'
journalctl -o cat --no-pager --since "@$since" -t dnsmasq 2>/dev/null | grep -F "query[" | sed -n "/ from $(printf '%s' "$ip" | sed 's/\\./\\\\./g')\$/p" | head -n 2000 | sed 's/^/D /'
exit 0
`;

// Windows tests its connection with a web page of its own; any other answer makes it open a browser
// ("sign in to this network") over whatever the file shows. The helper answers it right. Prints its
// clock (seconds since 1970) and ok.
export const FAKENET_READY_SCRIPT = `
c=/etc/fakenet/inetsim.conf; d=/var/lib/inetsim/http/fakefiles
[ -f "$c" ] && [ -d "$d" ] || exit 1
if ! grep -q '^http_static_fakefile /connecttest.txt ' "$c"; then
  printf 'Microsoft Connect Test' > "$d/connecttest.txt" && chmod 644 "$d/connecttest.txt" || exit 1
  echo 'http_static_fakefile /connecttest.txt connecttest.txt text/plain' >> "$c"
  systemctl restart fakenet-inetsim.service || exit 1
fi
systemctl is-active --quiet fakenet-inetsim.service && echo "$(date +%s) ok"
`;

/** The helper's clock from that script's output, or null when it isn't ready. */
export const readyClock = (out) => Number(/(\d+) ok\s*$/.exec(String(out || ''))?.[1]) || null;

/** { connections: [{ remote, port, proto, count }], dns: [names] } from FAKENET_LOG_SCRIPT's output. */
export function parseFakenet(out) {
  const conns = new Map();
  const dns = new Set();
  for (const line of String(out || '').split('\n')) {
    if (line.startsWith('K ')) {
      const dst = line.match(/\bDST=([0-9.]{7,15})\b/)?.[1];
      const proto = line.match(/\bPROTO=([A-Z0-9]{1,10})\b/)?.[1] || '?';
      const port = Number(line.match(/\bDPT=(\d{1,5})\b/)?.[1] || 0);
      if (!dst) continue;
      // DNS itself is listed by name, below
      if (port === 53) continue;
      const k = `${dst}:${proto}:${port}`;
      const c = conns.get(k) || { remote: dst, port, proto, count: 0 };
      c.count++;
      conns.set(k, c);
    } else if (line.startsWith('D ')) {
      const name = line.match(/query\[[A-Z0-9]+\] (\S{1,253}) from /)?.[1];
      if (name) dns.add(name.toLowerCase());
    }
  }
  return { connections: [...conns.values()].slice(0, 200), dns: [...dns].slice(0, 200) };
}
