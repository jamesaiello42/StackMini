// Makes a file check's throwaway VM look like an ordinary PC. Many malicious programs look for
// signs of a virtual machine and do nothing when they find one, so the check would see nothing.
//
// Only file checks use this (spec.disguise, set by filecheck.js): changing the hardware of a VM
// someone uses could make Windows ask to be activated again. It hides what simple checks read:
// the PC's maker, BIOS and serial numbers, the disk's and network card's names, the guest tools'
// traces. It can't hide everything: QEMU's PCI devices, the disk's own model name (fixed in QEMU for
// NVMe, and the ARM firmware can't start from SATA), the guest
// agent (the check needs it) and timing still give a VM away to a program that looks closely.
import crypto from 'node:crypto';
import { sleep } from './util.js';
import { psString } from './guestagent.js';
import { qmp } from './qmp.js';

const PCS = {
  aarch64: { maker: 'LENOVO', product: '21N1CTO1WW', family: 'ThinkPad T14s Gen 6', board: '21N1CTO1WW', bios: 'N42ET85W (2.15 )', date: '03/14/2025', cpu: 'Qualcomm Technologies Inc', cpuVersion: 'Snapdragon X Elite', mac: 'c4:ef:bb' },
  x86_64: { maker: 'LENOVO', product: '20W0CTO1WW', family: 'ThinkPad T14 Gen 2', board: '20W0CTO1WW', bios: 'N34ET62W (1.62 )', date: '02/20/2024', cpu: 'Intel(R) Corporation', cpuVersion: '11th Gen Intel(R) Core(TM) i7-1165G7', mac: '88:a4:c2' },
};
export const DISK_NAME = 'SAMSUNG MZVL2512HCJQ';

const serial = (id, what, n) => crypto.createHash('sha256').update(`${what}:${id}`).digest('hex').toUpperCase().slice(0, n);

/**
 * What QEMU gives the VM instead of its own names. The same for every start of one VM, and for the
 * copies woken from a ready one (looksLike: its id), whose Windows has already read them.
 */
export function identity(spec) {
  const id = spec.looksLike || spec.id;
  const pc = PCS[spec.arch] || PCS.x86_64;
  const opt = (o) => Object.entries(o).map(([k, v]) => `${k}=${String(v).replace(/,/g, ',,')}`).join(',');
  const sn = `PF${serial(id, 'pc', 6)}`;
  return {
    machine: ',x-oem-id=LENOVO,x-oem-table-id=TP-N42',
    smbios: [
      opt({ type: 0, vendor: pc.maker, version: pc.bios, date: pc.date, uefi: 'on' }),
      opt({ type: 1, manufacturer: pc.maker, product: pc.product, version: pc.family, serial: sn, sku: `LENOVO_MT_${pc.product.slice(0, 4)}`, family: pc.family }),
      opt({ type: 2, manufacturer: pc.maker, product: pc.board, version: 'SDK0T76530 WIN', serial: `L1HF${serial(id, 'board', 7)}` }),
      opt({ type: 3, manufacturer: pc.maker, version: 'None', serial: sn }),
      opt({ type: 4, sock_pfx: 'U3E1', manufacturer: pc.cpu, version: pc.cpuVersion }),
      opt({ type: 17, loc_pfx: 'DIMM', bank: 'BANK', manufacturer: 'Samsung', serial: serial(id, 'ram', 8), part: 'K3KL8L80CM-MGCT', speed: 6400 }),
    ],
    diskSerial: `S6B${serial(id, 'disk', 11)}`,
    mac: [pc.mac, ...serial(id, 'mac', 6).toLowerCase().match(/../g)].join(':'),
  };
}

// ---------- the file's name ----------
const TELLS = /sample|malware|virus|sandbox|test|^[a-f0-9]{8,}$/i; // names programs take as a sign of a lab
/** The name without its extension: its own if simple, or a dull one. */
export function plainStem(stem) {
  const s = String(stem).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s && !TELLS.test(s) ? s : 'Setup';
}

// ---------- inside Windows ----------
/** The scheduled task that opens the file: a name that doesn't say what this is. */
export const TASK_NAME = 'OneDrive Startup Task';

// Runs once, before the "before" snapshot, so nothing here shows up in the report. Every step
// may fail by itself: the check goes on with whatever could be hidden. Prints how many names
// it changed.
export const WINDOWS_CLEAN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$n = 0; $tell = 'QEMU|VirtIO|Red ?Hat|Bochs|SPICE'
Get-Service | Where-Object { $_.Name -match 'spice|vdagent|vdservice|balloonservice' } | ForEach-Object { Stop-Service -Name $_.Name -Force; sc.exe delete $_.Name | Out-Null; $n++ }
Get-Process | Where-Object { $_.Name -match '^(vdagent|vdservice|blnsvr)$' } | Stop-Process -Force
sc.exe config QEMU-GA DisplayName= 'System Interface Host' | Out-Null
sc.exe description QEMU-GA 'Provides system interface support.' | Out-Null
$cs = 'HKLM:\\SYSTEM\\CurrentControlSet'
foreach ($p in @("$cs\\Enum\\SCSI\\*\\*", "$cs\\Enum\\PCI\\*\\*", "$cs\\Enum\\USB\\*\\*", "$cs\\Enum\\USBSTOR\\*\\*", "$cs\\Enum\\HID\\*\\*", "$cs\\Enum\\ACPI\\*\\*", "$cs\\Enum\\DISPLAY\\*\\*", "$cs\\Control\\Class\\*\\*")) {
  foreach ($k in @(Get-Item -Path $p)) {
    foreach ($v in @('FriendlyName', 'DeviceDesc', 'Mfg', 'DriverDesc', 'ProviderName')) {
      $x = [string]$k.GetValue($v)
      if ($x -notmatch $tell) { continue }
      $new = if ($v -in @('Mfg', 'ProviderName')) { 'Microsoft' } elseif ($k.Name -match '\\\\Enum\\\\SCSI\\\\') { '${DISK_NAME}' } elseif ($k.Name -match '\\\\Enum\\\\(USB|HID)\\\\') { 'USB Input Device' } else { 'PCI Device' }
      Set-ItemProperty -LiteralPath $k.PSPath -Name $v -Value $new; if ($?) { $n++ }
    }
  }
}
# the list of disks many programs read; Windows writes it at every start and doesn't use it itself
$de = "$cs\\Services\\Disk\\Enum"; $k = Get-Item -Path $de
foreach ($v in @($k.GetValueNames())) { $x = [string]$k.GetValue($v); if ($x -match $tell) { Set-ItemProperty -Path $de -Name $v -Value ($x -replace 'Prod_QEMU_NVMe_Ctrl', 'Prod_${DISK_NAME.replace(' ', '_')}'); if ($?) { $n++ } } }
# Windows puts the firmware's own name (EDK II) here at every start
$sys = 'HKLM:\\HARDWARE\\DESCRIPTION\\System'; $bios = @((Get-ItemProperty -Path $sys).SystemBiosVersion)
$kept = [string[]]@($bios | Where-Object { $_ -and $_ -notmatch 'EDK|Ubuntu|OVMF|BOCHS|QEMU' })
if ($kept.Count -and $kept.Count -lt $bios.Count) { Set-ItemProperty -Path $sys -Name SystemBiosVersion -Value $kept -Type MultiString; if ($?) { $n++ } }
foreach ($k in @(Get-ChildItem 'HKLM:\\HARDWARE\\DEVICEMAP\\Scsi' -Recurse)) { if ([string]$k.GetValue('Identifier') -match $tell) { Set-ItemProperty -LiteralPath $k.PSPath -Name Identifier -Value 'NVMe    ${DISK_NAME}'; if ($?) { $n++ } } }
foreach ($k in @(Get-Item 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')) { if (([string]$k.GetValue('DisplayName') + [string]$k.GetValue('Publisher')) -match $tell) { Remove-Item -LiteralPath $k.PSPath -Recurse -Force; if ($?) { $n++ } } }
foreach ($d in @("$env:ProgramFiles\\Virtio-Win", "$env:ProgramFiles\\SPICE Guest Tools", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Virtio-Win")) { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force; $n++ } }
Write-Output "cleaned $n"
`;

const DECOYS = [
  ['Documents', 'Budget 2026.xlsx', 48213, 12], ['Documents', 'Resume.docx', 31877, 96], ['Documents', 'Tax return 2025.pdf', 284110, 251],
  ['Documents', 'Meeting notes.txt', 2210, 5], ['Documents', 'Insurance letter.docx', 27340, 160], ['Desktop', 'Shopping list.txt', 412, 3],
  ['Desktop', 'Invoice 10482.pdf', 96512, 21], ['Pictures', 'IMG_2041.jpg', 1843220, 74], ['Pictures', 'IMG_2042.jpg', 2011904, 74],
  ['Pictures', 'IMG_2077.jpg', 1622087, 40], ['Downloads', 'Manual.pdf', 512330, 33], ['Downloads', 'Tickets.pdf', 88120, 18],
];
/** Everyday files in the user's folders, dated in the past so the report doesn't count them. */
export function windowsDecoysScript(user) {
  return `$ErrorActionPreference = 'SilentlyContinue'
$home1 = Join-Path 'C:\\Users' ${psString(user)}; $rnd = New-Object Random; $n = 0
foreach ($f in @(${DECOYS.map(([d, name, size, days]) => `@('${d}','${name}',${size},${days})`).join(',')})) {
  $dir = Join-Path $home1 $f[0]; $p = Join-Path $dir $f[1]
  if (-not (Test-Path -LiteralPath $dir) -or (Test-Path -LiteralPath $p)) { continue }
  if ($p -like '*.txt') { [IO.File]::WriteAllText($p, ("Call the bank, book the car service, reply to Anna.\`r\`n" * [int]($f[2] / 52))) }
  else { $b = New-Object byte[] $f[2]; $rnd.NextBytes($b); [IO.File]::WriteAllBytes($p, $b) }
  $t = (Get-Date).AddDays(-$f[3]).AddMinutes(-$rnd.Next(1, 600))
  [IO.File]::SetCreationTime($p, $t); [IO.File]::SetLastWriteTime($p, $t); [IO.File]::SetLastAccessTime($p, $t); $n++
}
Write-Output "files $n"`;
}

// ---------- someone at the mouse ----------
/** One smooth move from a to b as [x, y] steps in QEMU's 0-32767 range, slower at both ends. */
export function mousePath(a, b, steps = 16) {
  return Array.from({ length: steps }, (_, i) => {
    const t = (i + 1) / steps;
    const e = t * t * (3 - 2 * t);
    return [0, 1].map((k) => Math.round(Math.max(0, Math.min(32767, a[k] + (b[k] - a[k]) * e))));
  });
}
/** Moves the pointer every few seconds until stop() is true. It never clicks (pressNext below answers an installer's questions). */
export async function moveMouse(qmpSock, stop) {
  let at = [16000, 16000];
  while (!stop()) {
    const to = [0, 1].map(() => 3000 + crypto.randomInt(26000));
    for (const [x, y] of mousePath(at, to)) {
      if (stop()) return;
      await qmp(qmpSock, 'input-send-event', { events: [{ type: 'abs', data: { axis: 'x', value: x } }, { type: 'abs', data: { axis: 'y', value: y } }] }).catch(() => {});
      await sleep(25);
    }
    at = to;
    for (let wait = 1500 + crypto.randomInt(4000); wait > 0 && !stop(); wait -= 250) await sleep(250);
  }
}

// Nobody is there to click through an installer. Alt+A is "I agree" (NSIS) and "I accept" (Inno
// Setup, Windows Installer) in English; Enter presses the default button: Next, Install, Finish.
const NEXT_KEYS = [['alt', 'a'], ['ret']];
/** Presses "I accept" and Enter every few seconds until stop() is true. */
export async function pressNext(qmpSock, stop, everyMs = 8000) {
  const pause = async (ms) => { for (let left = ms; left > 0 && !stop(); left -= 250) await sleep(Math.min(250, left)); };
  for (;;) {
    await pause(everyMs);
    for (const keys of NEXT_KEYS) {
      if (stop()) return;
      await qmp(qmpSock, 'send-key', { keys: keys.map((k) => ({ type: 'qcode', data: k })) }).catch(() => {});
      await pause(700);
    }
  }
}

// ---------- did the file look for a VM? ----------
// Commands that ask what kind of PC this is, in the start log or a sample.
const PROBE_CMD = /\b(systeminfo|msinfo32)(\.exe)?\b|\bwin32_(bios|computersystem|baseboard|diskdrive|videocontroller|systemenclosure)\b|\bwmic(\.exe)?["']?\s.*\b(bios|computersystem|baseboard|diskdrive)\b|hardware\\(description|devicemap)|services\\disk\\enum|\b(vboxguest|vboxservice|vmtoolsd|qemu-ga)\b|\bdmidecode\b/i;
/** Whether a command line asks about the PC's hardware; the file's own path doesn't count. */
export function isProbe(cmd, sample = '') {
  const s = String(sample).toLowerCase();
  const c = String(cmd || '').toLowerCase();
  return PROBE_CMD.test(s ? c.split(s).join(' ') : c);
}

// Programs that read the registry themselves start nothing. Windows can log reads of chosen
// keys (event 4663): these three say "VM", and few ordinary programs read them.
export const WINDOWS_PROBE_AUDIT_ON = `
try {
  auditpol /set /subcategory:'{0CCE921E-69AE-11D9-BED3-505054503030}' /success:enable | Out-Null
  $rule = New-Object System.Security.AccessControl.RegistryAuditRule((New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')), 'QueryValues', 'None', 'None', 'Success')
  foreach ($k in @('HKLM:\\HARDWARE\\DESCRIPTION\\System', 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Disk\\Enum', 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\QEMU-GA')) {
    if (Test-Path $k) { $acl = Get-Acl -Path $k -Audit -ErrorAction Stop; $acl.AddAuditRule($rule); Set-Acl -Path $k -AclObject $acl -ErrorAction Stop }
  }
  'on'
} catch { 'off' }
`;
/** One line of JSON: which programs read those keys since the "before" snapshot. */
export function windowsProbesScript(since) {
  return `$since = [datetime]::Parse(${psString(since)}); $seen = [ordered]@{}
try {
  Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4663; StartTime = $since } -MaxEvents 5000 -ErrorAction Stop | ForEach-Object {
    $d = @{}; ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $d[$_.Name] = [string]$_.'#text' }
    if ($d.ObjectName -match '\\\\(DESCRIPTION\\\\System|Disk\\\\Enum|QEMU-GA)$') { $seen[$d.ProcessName + '|' + $d.ObjectName] = [ordered]@{ path = $d.ProcessName; key = $d.ObjectName } }
  }
} catch {}
[ordered]@{ probes = @($seen.Values | Select-Object -First 200) } | ConvertTo-Json -Compress -Depth 4`;
}
export function parseProbes(out) {
  let r = null;
  try { r = JSON.parse(String(out).trim().split('\n').pop()); } catch {}
  const list = Array.isArray(r?.probes) ? r.probes : [];
  return list.slice(0, 200).map((x) => ({ path: String(x?.path || '').slice(0, 400).replace(/^\\(\\\?|\?\?)\\(?=[a-z]:\\)/i, ''), key: String(x?.key || '').slice(0, 400) })).filter((x) => x.path && x.key);
}
