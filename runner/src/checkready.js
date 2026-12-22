// Is a running VM ready to become a file-check template? Asked through the guest agent.
//
// A file check (the sandbox's "is this file safe?" run) copies a file into a throwaway copy of
// the template, runs it and watches what it does. That needs the guest agent, a way to run
// programs, and on Windows a working Microsoft Defender: Defender stays on, and what it
// detects counts as a red flag in the report.
import { powershell, exec } from './guestagent.js';

// Prints one line of JSON. Nothing from outside the VM goes into the script.
export const WINDOWS_SCRIPT = `
$r = [ordered]@{}
try {
  $s = Get-MpComputerStatus -ErrorAction Stop
  $r.defender = [ordered]@{ on = [bool]$s.AntivirusEnabled; realtime = [bool]$s.RealTimeProtectionEnabled; signatureAgeDays = [int]$s.AntivirusSignatureAge }
} catch { $r.defender = $null }
$r.powershell = $PSVersionTable.PSVersion.ToString()
$r.arch = $env:PROCESSOR_ARCHITECTURE
$r.build = [Environment]::OSVersion.Version.Build
$r.users = @(Get-LocalUser | Where-Object { $_.Enabled -and $_.Name -notin @('Administrator','DefaultAccount','Guest','WDAGUtilityAccount') } | ForEach-Object { $_.Name })
$r.fastStartup = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power' -ErrorAction SilentlyContinue).HiberbootEnabled
$r.autoSignIn = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue).AutoAdminLogon -eq '1'
$r | ConvertTo-Json -Compress -Depth 3
`;

// Linux: which of the tools a check uses are installed (one name per line)
export const LINUX_TOOLS = ['strace', 'file', 'python3', 'sha256sum'];
const LINUX_SCRIPT = `for t in ${LINUX_TOOLS.join(' ')}; do command -v "$t" >/dev/null 2>&1 && echo "$t"; done; exit 0`;

const item = (id, ok, label, hint = null, { blocking = false } = {}) => ({ id, ok: !!ok, blocking, label, ...(hint && !ok ? { hint } : {}) });

/** Windows: the items from the script's JSON output. */
export function windowsItems(out) {
  let r = null;
  try { r = JSON.parse(String(out).trim().split('\n').pop()); } catch {}
  if (!r || typeof r !== 'object') return [item('exec', false, 'PowerShell runs in the VM', "The guest agent answered, but PowerShell gave no result. Check that the QEMU guest agent service runs as Local System.", { blocking: true })];
  const d = r.defender;
  const age = Number.isFinite(d?.signatureAgeDays) ? d.signatureAgeDays : null;
  const users = Array.isArray(r.users) ? r.users.filter((u) => typeof u === 'string').slice(0, 20) : [];
  return [
    item('exec', true, `PowerShell ${String(r.powershell || '?').slice(0, 20)} runs in the VM`),
    item('defender', d?.on && d?.realtime, "Microsoft Defender is on (what it detects counts as a red flag)",
      'Turn Defender and real-time protection back on in Windows Security. Without it the report has no antivirus verdict.'),
    item('signatures', age !== null && age <= 7, age === null ? "Defender's virus definitions" : `Defender's virus definitions are ${age} day${age === 1 ? '' : 's'} old`,
      'Update them while the VM still has internet: Windows Security → Virus & threat protection → Protection updates.'),
    item('user', users.length > 0, users.length ? `A local account to run files as (${users.join(', ')})` : 'A local account to run files as',
      'Create a local (non-Microsoft) account and sign in to it once.'),
    // with it on, a shut-down Windows is only hibernated, and the agent never answers in a copy
    item('faststartup', r.fastStartup !== 1, 'Fast Startup is off',
      "File checks get stuck with it on. In an administrator PowerShell in the VM: Set-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power' HiberbootEnabled 0. Then shut the VM down.", { blocking: r.fastStartup === 1 }),
    // without it, a check's copy sits at the lock screen: files open as SYSTEM, with no visible window
    item('autosignin', r.autoSignIn === true, 'Windows signs in by itself',
      "Without it, files open as SYSTEM behind the lock screen, and the screenshots show little. In an administrator PowerShell in the VM: $w = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'; Set-ItemProperty $w AutoAdminLogon '1'; Set-ItemProperty $w DefaultUserName 'ACCOUNT'; Set-ItemProperty $w DefaultPassword 'PASSWORD'. That keeps the test account's password in the VM: use one made only for this VM."),
  ];
}

/** Linux: the items from the list of installed tools. */
export function linuxItems(out) {
  const have = new Set(String(out).split('\n').map((s) => s.trim()).filter(Boolean));
  return [
    item('exec', true, 'Programs run in the VM'),
    ...LINUX_TOOLS.map((t) => item(`tool-${t}`, have.has(t), `${t} is installed`, `Install it while the VM still has internet: sudo apt install ${t === 'sha256sum' ? 'coreutils' : t}`)),
  ];
}

/** { os, osName, ready, items: [{ id, ok, blocking, label, hint? }] }. ready: nothing blocking is missing. */
export async function readiness(a, info) {
  const items = [item('agent', true, `The guest agent answers${info.osName ? ` (${String(info.osName).slice(0, 60)})` : ''}`)];
  if (info.os === 'windows') {
    const r = await powershell(a, WINDOWS_SCRIPT, { timeoutMs: 60000 }).catch((e) => ({ code: -1, out: '', err: e.message }));
    items.push(...windowsItems(r.out));
  } else {
    const r = await exec(a, '/bin/sh', ['-c', LINUX_SCRIPT], { timeoutMs: 30000 }).catch(() => null);
    items.push(...(r ? linuxItems(r.out) : [item('exec', false, 'Programs run in the VM', 'The guest agent answered but could not run a program.', { blocking: true })]));
  }
  return { os: info.os, osName: info.osName || null, ready: !items.some((x) => x.blocking && !x.ok), items };
}
