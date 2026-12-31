// Is a running VM ready to become a file-check template? Asked through the guest agent.
//
// A file check (the sandbox's "is this file safe?" run) copies a file into a throwaway copy of
// the template, runs it and watches what it does. That needs the guest agent, a way to run
// programs, and on Windows a working Microsoft Defender: Defender stays on, and what it
// detects counts as a red flag in the report.
import { powershell, exec, psString } from './guestagent.js';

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
      "Without it, files open as SYSTEM behind the lock screen, and the screenshots show little. Use \"Windows: turn on auto sign-in\" below, or in an administrator PowerShell in the VM: $w = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'; Set-ItemProperty $w AutoAdminLogon '1'; Set-ItemProperty $w DefaultUserName 'ACCOUNT'; Set-ItemProperty $w DefaultPassword 'PASSWORD'. That keeps the test account's password in the VM: use one made only for this VM."),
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
    const found = windowsItems(r.out);
    const at = found.findIndex((x) => x.id === 'autosignin');
    if (at >= 0) {
      const s = await powershell(a, AUTO_SIGNIN_STATE_SCRIPT, { timeoutMs: 60000 }).catch(() => ({ out: '' }));
      found[at] = autoSignInItem(s.out, found[at].ok);
    }
    items.push(...found);
  } else {
    const r = await exec(a, '/bin/sh', ['-c', LINUX_SCRIPT], { timeoutMs: 30000 }).catch(() => null);
    items.push(...(r ? linuxItems(r.out) : [item('exec', false, 'Programs run in the VM', 'The guest agent answered but could not run a program.', { blocking: true })]));
  }
  return { os: info.os, osName: info.osName || null, ready: !items.some((x) => x.blocking && !x.ok), items };
}

// ---------- auto sign-in (Windows) ----------
// A file opens in the signed-in user's session, so its windows show in the screenshots. Without
// a signed-in user it runs as SYSTEM behind the lock screen. Turning it on keeps the account's
// password in the VM's registry (Winlogon's DefaultPassword): use an account made for this VM.

const fail = (status, message) => Object.assign(new Error(message), { status });

/** { user, password } from a request body, or an error with status 400. */
export function autoSignInRequest(body) {
  const user = typeof body?.user === 'string' ? body.user.trim() : '';
  const password = body?.password;
  if (typeof password !== 'string') throw fail(400, "Give that account's password (leave it empty if it has none)");
  // a local account name: no \ / [ ] : ; | = , + * ? < > " and at most 20 characters
  if (!/^[A-Za-z0-9._ -]{1,20}$/.test(user) || /^[. ]+$/.test(user)) throw fail(400, 'Give the name of a local Windows account (letters, digits, . _ - and spaces)');
  if (password.length > 127 || /[\u0000-\u001f\u007f]/.test(password)) throw fail(400, "Give that account's password (leave it empty if it has none)");
  return { user, password };
}

// Winlogon reads the password from the LSA secret "DefaultPassword" when there is one, before the
// registry value, so a secret left by an earlier setup (netplwiz, Sysinternals Autologon) wins
// over a new registry password, and the sign-in fails. The password goes into that secret, as
// Microsoft recommends, and the plain registry value is removed. [VmmLsa]::Store(name,
// [NullString]::Value) deletes the secret (PowerShell passes a plain $null on as empty text). Prints nothing; returns 0 or a Windows error code.
const LSA_TYPE = `if (-not ('VmmLsa' -as [type])) { Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VmmLsa {
  [StructLayout(LayoutKind.Sequential)] struct U { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct A { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public int Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref A attrs, int access, out IntPtr handle);
  [DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr handle, ref U key, IntPtr data);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr handle);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  [DllImport("advapi32.dll")] static extern uint LsaRetrievePrivateData(IntPtr handle, ref U key, out IntPtr data);
  [DllImport("advapi32.dll")] static extern uint LsaFreeMemory(IntPtr buffer);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  // signs in as a local account, the way Winlogon will: 0 when the password is right, 1327
  // when it is right but Windows limits where it may be used (a blank password), else the error
  public static int Logon(string user, string password) {
    IntPtr t;
    if (LogonUser(user, ".", password, 2, 0, out t)) { CloseHandle(t); return 0; }
    return Marshal.GetLastWin32Error();
  }
  // the secret's value, or null when there is none
  public static string Read(string name) {
    A a = new A(); a.Length = Marshal.SizeOf(typeof(A));
    IntPtr h;
    if (LsaOpenPolicy(IntPtr.Zero, ref a, 0x00000004, out h) != 0) return null;
    U k = Str(name); IntPtr p = IntPtr.Zero;
    try {
      if (LsaRetrievePrivateData(h, ref k, out p) != 0 || p == IntPtr.Zero) return null;
      U v = (U)Marshal.PtrToStructure(p, typeof(U));
      return v.Buffer == IntPtr.Zero ? null : Marshal.PtrToStringUni(v.Buffer, v.Length / 2);
    } finally {
      if (p != IntPtr.Zero) LsaFreeMemory(p);
      LsaClose(h);
      Marshal.FreeHGlobal(k.Buffer);
    }
  }
  static U Str(string s) { U u = new U(); u.Buffer = Marshal.StringToHGlobalUni(s); u.Length = (ushort)(s.Length * 2); u.MaximumLength = (ushort)(s.Length * 2 + 2); return u; }
  public static int Store(string name, string value) {
    A a = new A(); a.Length = Marshal.SizeOf(typeof(A));
    IntPtr h;
    uint st = LsaOpenPolicy(IntPtr.Zero, ref a, 0x00000020, out h);
    if (st != 0) return LsaNtStatusToWinError(st);
    U k = Str(name); U v = new U(); IntPtr pv = IntPtr.Zero;
    try {
      if (value != null) { v = Str(value); pv = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(U))); Marshal.StructureToPtr(v, pv, false); }
      st = LsaStorePrivateData(h, ref k, pv);
      return st == 0 ? 0 : LsaNtStatusToWinError(st);
    } finally {
      LsaClose(h);
      Marshal.FreeHGlobal(k.Buffer);
      if (pv != IntPtr.Zero) { Marshal.ZeroFreeGlobalAllocUnicode(v.Buffer); Marshal.FreeHGlobal(pv); }
    }
  }
}
'@ }`;

// The values go in as base64 (psString): nothing typed can become PowerShell code. Prints one
// word: on, nouser, badpassword or nosecret. The password is checked by signing in with it, the
// way Winlogon will (an empty one too), before anything is stored, so a typo
// can't leave the VM trying a wrong password at every start.
export function autoSignInScript(user, password) {
  return `$u = ${psString(user)}
$p = ${psString(password)}
if (-not (Get-LocalUser -Name $u -ErrorAction SilentlyContinue | Where-Object { $_.Enabled })) { Write-Output 'nouser'; exit 0 }
${LSA_TYPE}
if ([VmmLsa]::Logon($u, $p) -notin @(0, 1327)) { Write-Output 'badpassword'; exit 0 }
$w = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
Set-ItemProperty -Path $w -Name DefaultUserName -Value $u
Set-ItemProperty -Path $w -Name DefaultDomainName -Value $env:COMPUTERNAME
if ($p -eq '') {
  # no password: Winlogon signs in with an empty one; a saved secret would win over it
  $e = [VmmLsa]::Store('DefaultPassword', [NullString]::Value)
  if ($e -ne 0 -and $e -ne 2) { Write-Output 'nosecret'; exit 0 }
  Set-ItemProperty -Path $w -Name DefaultPassword -Value ''
} else {
  if ([VmmLsa]::Store('DefaultPassword', $p) -ne 0) { Write-Output 'nosecret'; exit 0 }
  Remove-ItemProperty -Path $w -Name DefaultPassword -ErrorAction SilentlyContinue
}
Set-ItemProperty -Path $w -Name AutoAdminLogon -Value '1'
Remove-ItemProperty -Path $w -Name AutoLogonCount -ErrorAction SilentlyContinue
# "Only allow Windows Hello sign-in" (on by default in Windows 11) stops a password sign-in
$h = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device'
if (-not (Test-Path $h)) { New-Item -Path $h -Force | Out-Null }
Set-ItemProperty -Path $h -Name DevicePasswordLessBuildVersion -Value 0 -Type DWord
Write-Output 'on'`;
}

// Turn it off again: no automatic sign-in, and the stored password is removed.
export const AUTO_SIGNIN_OFF_SCRIPT = `$w = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
Set-ItemProperty -Path $w -Name AutoAdminLogon -Value '0'
Remove-ItemProperty -Path $w -Name DefaultPassword -ErrorAction SilentlyContinue
${LSA_TYPE}
$e = [VmmLsa]::Store('DefaultPassword', [NullString]::Value)
if ($e -ne 0 -and $e -ne 2) { Write-Output 'stillthere'; exit 0 }
if ((Get-ItemProperty -Path $w).PSObject.Properties.Name -contains 'DefaultPassword') { Write-Output 'stillthere' } else { Write-Output 'off' }`;

/** Turn auto sign-in on (or off, with { off: true }) in a running Windows VM. { on, user? } or an error. */
export async function autoSignIn(a, info, body) {
  if (info.os !== 'windows') throw fail(400, 'Auto sign-in is for Windows VMs');
  if (body?.off === true) {
    const r = await powershell(a, AUTO_SIGNIN_OFF_SCRIPT, { timeoutMs: 60000 });
    if (String(r.out || '').trim().split(/\s+/).pop() !== 'off') throw fail(502, 'The VM could not turn auto sign-in off');
    return { on: false };
  }
  const { user, password } = autoSignInRequest(body);
  const r = await powershell(a, autoSignInScript(user, password), { timeoutMs: 60000 });
  const word = String(r.out || '').trim().split(/\s+/).pop();
  if (word === 'nouser') throw fail(400, `There's no enabled local account named ${user} in the VM`);
  if (word === 'badpassword') throw fail(400, `That isn't ${user}'s password`);
  if (word === 'nosecret') throw fail(502, 'The VM could not store the password for auto sign-in');
  if (word !== 'on') throw fail(502, 'The VM could not turn auto sign-in on');
  return { on: true, user };
}

// What auto sign-in will actually do at the next start, without showing any password: whether
// the password Winlogon will use (the LSA secret first, then the registry value) works for the
// account, and the settings known to stop it. Prints one line of JSON.
export const AUTO_SIGNIN_STATE_SCRIPT = `$w = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue
$r = [ordered]@{ on = ($w.AutoAdminLogon -eq '1'); user = [string]$w.DefaultUserName; domain = [string]$w.DefaultDomainName; computer = $env:COMPUTERNAME }
$r.logonCount = $w.AutoLogonCount
$r.regPassword = $w.PSObject.Properties.Name -contains 'DefaultPassword'
$r.passwordless = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device' -ErrorAction SilentlyContinue).DevicePasswordLessBuildVersion
$r.userEnabled = [bool](Get-LocalUser -Name $r.user -ErrorAction SilentlyContinue | Where-Object { $_.Enabled })
$r.secret = $false; $r.works = $null
try {
${LSA_TYPE}
  $p = [VmmLsa]::Read('DefaultPassword')
  $r.secret = $null -ne $p
  if ($null -eq $p -and $r.regPassword) { $p = [string]$w.DefaultPassword }
  if ($null -ne $p -and $r.user) {
    $r.works = ([VmmLsa]::Logon($r.user, $p)) -in @(0, 1327)
  }
  $p = $null
} catch { $r.error = $_.Exception.Message }
$r | ConvertTo-Json -Compress`;

/** The auto sign-in readiness item from AUTO_SIGNIN_STATE_SCRIPT's output (or from the older check, on). */
export function autoSignInItem(out, on) {
  let s = null;
  try { s = JSON.parse(String(out || '').trim().split('\n').pop()); } catch {}
  const label = 'Windows signs in by itself';
  const base = "Without it, files open as SYSTEM behind the lock screen, and the screenshots show little. Use \"Windows: auto sign-in\" below with a local account and its password. That keeps the account's password in the VM: use one made only for this VM.";
  if (!s || typeof s !== 'object') return item('autosignin', on === true, label, base);
  const user = String(s.user || '').slice(0, 20);
  if (!s.on) return item('autosignin', false, label, base);
  if (Number(s.passwordless) === 2) return item('autosignin', false, `${label} (as ${user})`, 'It is on, but Windows only allows Windows Hello sign-in, which stops it. Turn auto sign-in on again: that turns this setting off. Or in Settings → Accounts → Sign-in options, turn off "For improved security, only allow Windows Hello sign-in".');
  if (s.logonCount !== null && s.logonCount !== undefined && Number(s.logonCount) <= 0) return item('autosignin', false, `${label} (as ${user})`, 'It is on, but its count of automatic sign-ins (AutoLogonCount) has run out. Turn it on again: that removes the count.');
  if (!s.userEnabled) return item('autosignin', false, `${label} (as ${user})`, `It is on, but there's no enabled local account named ${user}. Turn it on again with the right account.`);
  if (s.domain && s.computer && String(s.domain).toLowerCase() !== String(s.computer).toLowerCase() && s.domain !== '.') return item('autosignin', false, `${label} (as ${user})`, `It is on, but it signs in to "${String(s.domain).slice(0, 40)}", not this computer ("${String(s.computer).slice(0, 40)}"). Turn it on again.`);
  if (s.works === false) return item('autosignin', false, `${label} (as ${user})`, `It is on, but the password Windows will use at the next start doesn't work for ${user}${s.secret ? ' (a saved sign-in password overrides it)' : ''}. Turn it off and on again with the account's current password.`);
  if (s.works !== true) return item('autosignin', false, `${label} (as ${user})`, `It is on, but Windows has no password saved for ${user}. Turn it on again.`);
  return item('autosignin', true, `${label} (as ${user})`);
}
