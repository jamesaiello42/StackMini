// Windows installs with working network and disks from the first boot.
//
// Windows has no built-in drivers for QEMU's VirtIO devices (network, disks, balloon…), so
// without help Setup can't see a VirtIO disk and OOBE gets stuck at "Let's connect you to a
// network". Windows Setup loads every driver it finds in a folder named $WinPEDriver$ at the
// root of any attached disc, and copies them into the installed Windows too. So for a Windows VM
// that boots its installer, we copy the drivers for its CPU (ARM64 or amd64) out of the
// virtio-win ISO into a small "VMM-DRIVERS" disc laid out that way, and attach it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { run, which, isoDir, dataPath } from './util.js';

const ARCH_DIR = { aarch64: 'ARM64', x86_64: 'amd64' };
const OS_DIRS = ['w11', '2k25', '2k22', 'w10'];
export const DRIVERS_ISO = 'win-drivers.iso';
// Setup reads an answer file with this name from the root of any removable disc
export const UNATTEND = 'autounattend.xml';

// ---------- guest agent on Windows on ARM ----------
// virtio-win has no ARM64 guest agent, and its x64 MSI rolls back on Windows on ARM (its VSS
// provider can't register through COM+). The x64 agent itself runs under Windows' emulation, so
// an ARM64 drivers disc carries the MSI and this script, and the answer file runs it at first
// sign-in: it unpacks the MSI's files without its setup steps and makes the agent a service.
export const GA_MSI = 'guest-agent/qemu-ga-x86_64.msi';
export const GA_SCRIPT = 'stackmini-guest-agent.ps1';
export const GA_SCRIPT_TEXT = [
  '# Added by StackMini: installs the QEMU guest agent on Windows on ARM (see README, "Guest agent on Windows 11 ARM64").',
  "$ErrorActionPreference = 'Stop'",
  "$dir = 'C:\\qga'",
  "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
  "Start-Transcript -Path (Join-Path $dir 'stackmini-install.log') -Append | Out-Null",
  'try {',
  "  if (Get-Service -Name qemu-ga -ErrorAction SilentlyContinue) { Write-Output 'qemu-ga is already installed'; return }",
  "  $msi = Join-Path $PSScriptRoot 'guest-agent\\qemu-ga-x86_64.msi'",
  "  $p = Start-Process -FilePath msiexec.exe -Wait -PassThru -ArgumentList @('/a', ('\"' + $msi + '\"'), ('TARGETDIR=\"' + $dir + '\"'), '/qn')",
  "  if ($p.ExitCode -ne 0) { throw \"msiexec /a failed with $($p.ExitCode)\" }",
  "  $exe = (Get-ChildItem -Path $dir -Recurse -Filter qemu-ga.exe | Select-Object -First 1).FullName",
  "  if (-not $exe) { throw 'qemu-ga.exe not found after unpacking' }",
  "  New-Service -Name qemu-ga -DisplayName 'QEMU Guest Agent' -BinaryPathName ('\"' + $exe + '\" -d --retry-path') -StartupType Automatic | Out-Null",
  // Fast Startup hibernates Windows' core instead of shutting it down. A VM whose devices change
  // before its next start (a copy, or no network card) then wakes up with an agent that never answers.
  "  Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power' -Name HiberbootEnabled -Value 0",
  '  Start-Service -Name qemu-ga',
  "  Write-Output \"qemu-ga installed: $exe\"",
  '} finally { Stop-Transcript | Out-Null }',
  '',
].join('\r\n');
// the answer file's first-sign-in command: find the drivers disc by the script on it, run it
export const GA_FIRST_LOGON = `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "foreach ($d in Get-PSDrive -PSProvider FileSystem) { $f = Join-Path $d.Root '${GA_SCRIPT}'; if (Test-Path $f) { & $f; break } }"`;

const tarBin = () => which('bsdtar') || (process.platform === 'darwin' ? '/usr/bin/tar' : null);

/** The virtio-win ISO to take drivers from: the VM's drivers disc, else one in the library. */
export function findVirtioIso(spec) {
  const looksVirtio = (f) => /virtio-win/i.test(path.basename(f));
  if (spec.extraIso) {
    const f = dataPath(spec.extraIso);
    if (fs.existsSync(f) && looksVirtio(f)) return f;
  }
  try {
    const lib = isoDir();
    const hits = fs.readdirSync(lib).filter((n) => /^virtio-win.*\.iso$/i.test(n)).sort().reverse();
    // prefer the plain catalog download (virtio-win.iso), else the newest-looking versioned one
    const pick = hits.find((n) => n.toLowerCase() === 'virtio-win.iso') || hits[0];
    if (pick) return path.join(lib, pick);
  } catch {}
  return null;
}

/** Folders inside the virtio-win ISO to copy for this CPU: one per driver, newest Windows first. */
export function pickDriverDirs(listing, arch) {
  const a = ARCH_DIR[arch];
  if (!a) return [];
  const byDriver = new Map();
  for (const raw of listing) {
    const m = raw.replace(/^\.\//, '').match(/^([^/]+)\/([^/]+)\/([^/]+)\//);
    if (!m || m[3].toLowerCase() !== a.toLowerCase()) continue;
    const [, drv, osDir, archDir] = m;
    const rank = OS_DIRS.indexOf(osDir.toLowerCase());
    if (rank < 0) continue;
    const cur = byDriver.get(drv);
    if (!cur || rank < cur.rank) byDriver.set(drv, { rank, dir: `${drv}/${osDir}/${archDir}` });
  }
  return [...byDriver.values()].map((v) => v.dir).sort();
}

/**
 * The virtio-win ISO stores identical files once: in `tar -tv` they show as hard links
 * ("NetKVM/w11/ARM64/netkvm.sys link to NetKVM/2k25/ARM64/netkvm.sys"). Extracting only the
 * picked folders then fails, so this returns the link targets that must be extracted with them.
 */
export function linkTargets(verboseListing, dirs) {
  const links = new Map();
  for (const line of verboseListing) {
    const m = line.match(/\s(\S+) link to (\S+)\s*$/);
    if (m) links.set(m[1].replace(/^\.\//, ''), m[2].replace(/^\.\//, ''));
  }
  const inDirs = (f) => dirs.some((d) => f.startsWith(`${d}/`));
  const need = new Set();
  for (const [name, target] of links) {
    if (!inDirs(name)) continue;
    // follow chains of links; stop at a loop
    for (let t = target, seen = 0; t && seen < 32; t = links.get(t), seen++) if (!inDirs(t)) need.add(t);
  }
  return [...need].sort();
}

/** Deletes a scratch folder even when it holds read-only folders copied off an ISO. */
async function clearDir(dir) {
  if (!fs.existsSync(dir)) return;
  await run('chmod', ['-R', 'u+w', dir]).catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------- local account (no Microsoft account) ----------
// Names Windows refuses or keeps for itself, and characters it doesn't allow in user names.
const RESERVED_USERS = ['administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', 'system', 'none', 'user$',
  'everyone', 'users', 'administrators', 'guests', 'local', 'network', 'service', 'batch', 'interactive', 'defaultuser0', 'defaultuser100000'];
export const LOCAL_USER_RE = /^[^/\\[\]:;|=,+*?<>@"\u0000-\u001f]{1,20}$/;

/** Why a Windows local account name won't work, or null when it's fine. */
export function localAccountProblem(name) {
  if (typeof name !== 'string' || !LOCAL_USER_RE.test(name)) return 'The Windows user name must be 1-20 characters, without / \\ [ ] : ; | = , + * ? < > @ or "';
  if (/^[\s.]+$/.test(name) || name !== name.trim() || name.endsWith('.')) return 'The Windows user name can\'t start or end with a space or end with a dot';
  if (RESERVED_USERS.includes(name.toLowerCase())) return `Windows keeps the name "${name}" for itself; choose another`;
  return null;
}

const xmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/**
 * The VM's name as a Windows computer name (NetBIOS rules): letters, digits and hyphens, at most
 * 15 characters, not only digits. Anything else becomes a hyphen. Null when nothing usable is
 * left, so Windows picks its own random name.
 */
export function computerName(vmName) {
  const n = String(vmName || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 15).replace(/-+$/, '');
  return n && !/^[0-9]+$/.test(n) ? n : null;
}

/**
 * An answer file that only answers the first-run (OOBE) questions about the account: it creates
 * a local administrator, names the computer after the VM and hides the Microsoft account and
 * Wi-Fi screens. Language, edition,
 * license and disk stay interactive. Setup ignores an autounattend.xml on a disc that has no
 * windowsPE pass ("does not meet criteria to be used for this unattend pass" in setupact.log),
 * so it has one that turns off sending diagnostics to Microsoft and leaves the product key to the
 * person: an empty key shown "Always". Without that UserData block, Windows 10 Setup stops at once
 * with "Windows cannot read the <ProductKey> setting from the unattend answer file" (tested
 * 2026-12-20, Windows 10 x64); with it, Setup opens on its usual product key page.
 */
export function unattendXml(arch, { name, password = '' }, vmName = null, { rdp = false } = {}) {
  const problem = localAccountProblem(name);
  if (problem) throw new Error(problem);
  const pa = arch === 'x86_64' ? 'amd64' : 'arm64';
  let host = computerName(vmName);
  // Windows refuses an account with the computer's own name
  if (host?.toLowerCase() === name.toLowerCase()) host = `${host.slice(0, 12)}-PC`;
  const comp = (n) => `<component name="${n}" processorArchitecture="${pa}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Made by StackMini: creates the local account "${xmlEsc(name).replace(/-(?=-)/g, '- ')}" and skips the Microsoft account in OOBE. -->
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="windowsPE">
    ${comp('Microsoft-Windows-Setup')}
      <Diagnostics>
        <OptIn>false</OptIn>
      </Diagnostics>
      <UserData>
        <ProductKey>
          <Key></Key>
          <WillShowUI>Always</WillShowUI>
        </ProductKey>
      </UserData>
    </component>
  </settings>
  <settings pass="specialize">
    ${comp('Microsoft-Windows-Deployment')}
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>reg.exe add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE" /v BypassNRO /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>${rdp ? `
        <RunSynchronousCommand wcm:action="add">
          <Order>2</Order>
          <Path>netsh.exe advfirewall firewall set rule group="@FirewallAPI.dll,-28752" new enable=Yes</Path>
        </RunSynchronousCommand>` : ''}
      </RunSynchronous>
    </component>${rdp ? `
    ${comp('Microsoft-Windows-TerminalServices-LocalSessionManager')}
      <fDenyTSConnections>false</fDenyTSConnections>
    </component>` : ''}${host ? `
    ${comp('Microsoft-Windows-Shell-Setup')}
      <ComputerName>${host}</ComputerName>
    </component>` : ''}
  </settings>
  <settings pass="oobeSystem">
    ${comp('Microsoft-Windows-Shell-Setup')}${arch === 'aarch64' ? `
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Description>StackMini: install the QEMU guest agent</Description>
          <CommandLine>${xmlEsc(GA_FIRST_LOGON)}</CommandLine>
        </SynchronousCommand>
      </FirstLogonCommands>` : ''}
      <OOBE>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>${xmlEsc(name)}</Name>
            <DisplayName>${xmlEsc(name)}</DisplayName>
            <Group>Administrators</Group>
            <Password>
              <Value>${xmlEsc(password)}</Value>
              <PlainText>true</PlainText>
            </Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
    </component>
  </settings>
</unattend>
`;
}

/**
 * Writes <vm>/autounattend.xml once, when a Windows VM asks for a local account. The password
 * goes only into this file (readable by the Mac user only) and the drivers disc, never into the
 * saved VM list. Later calls without the password leave the file alone.
 */
export const LEGACY_NAME = { 7: 'Windows 7', xp: 'Windows XP', '9x': 'Windows 95, 98 and Me' };
/** '9x' (95, 98, Me), 'xp' or '7' for an x86 VM of that Windows (old PC hardware, see qemu.js), else null. */
export function legacyWindows(spec) {
  return spec.os === 'windows' && spec.arch === 'x86_64' && Object.hasOwn(LEGACY_NAME, spec.winVersion || '') ? spec.winVersion : null;
}

export function saveUnattend(spec, vmDirPath) {
  const acct = spec.localAccount;
  if (spec.os !== 'windows' || !acct?.name || legacyWindows(spec)) return null; // 7 and older: no answer file of this kind
  const file = path.join(vmDirPath, UNATTEND);
  if (fs.existsSync(file)) return file;
  fs.writeFileSync(file, unattendXml(spec.arch, acct, spec.name, { rdp: !!spec.rdp?.enabled }), { mode: 0o600 });
  return file;
}

const xmlUnesc = (s) => String(s).replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]);

/**
 * The local account that saveUnattend() set up: { name, password }, or null when the VM has no
 * answer file of ours. The password is '' when the account was made without one.
 */
export function setupAccount(vmDirPath) {
  let xml;
  try { xml = fs.readFileSync(path.join(vmDirPath, UNATTEND), 'utf8'); } catch { return null; }
  const acct = /<LocalAccount\b[^>]*>([\s\S]*?)<\/LocalAccount>/.exec(xml)?.[1];
  const name = acct && /<Name>([^<]*)<\/Name>/.exec(acct)?.[1];
  if (!name) return null;
  const pw = /<Password>\s*<Value>([^<]*)<\/Value>/.exec(acct)?.[1];
  return { name: xmlUnesc(name), password: xmlUnesc(pw ?? '') };
}

/** What the cached drivers disc was built from; any change rebuilds it. */
export function discStamp(src, st, arch, unattend) {
  return { src: path.basename(src), size: st.size, mtimeMs: Math.round(st.mtimeMs), arch,
    ...(arch === 'aarch64' ? { guestAgent: 1 } : {}), // ARM64 discs carry the guest agent installer
    ...(unattend ? { unattend: crypto.createHash('sha256').update(unattend).digest('hex') } : {}) };
}

async function makeIso(srcDir, out, label) {
  if (process.platform === 'darwin' && which('hdiutil')) {
    await run(which('hdiutil'), ['makehybrid', '-iso', '-joliet', '-default-volume-name', label, '-o', out, srcDir]);
    return;
  }
  const x = which('xorriso');
  if (x) { await run(x, ['-as', 'mkisofs', '-quiet', '-J', '-R', '-V', label, '-o', out, srcDir]); return; }
  const g = which('genisoimage') || which('mkisofs');
  if (g) { await run(g, ['-quiet', '-J', '-R', '-V', label, '-o', out, srcDir]); return; }
  throw new Error('no ISO tool (hdiutil, xorriso or genisoimage) to build the drivers disc');
}

/**
 * Builds (or reuses) <vm>/win-drivers.iso for a Windows VM that boots its installer.
 * Returns { file } when there's a disc to attach, or { warning } saying why not.
 */
export async function windowsDriversDisc(spec, vmDirPath) {
  // Windows 7 and older get devices with drivers built in (IDE, e1000/rtl8139/pcnet), no VirtIO disc
  if (spec.os !== 'windows' || !spec.iso || spec.bootFromCd === false || legacyWindows(spec)) return {};
  const out = path.join(vmDirPath, DRIVERS_ISO);
  const src = findVirtioIso(spec);
  if (!src) {
    if (fs.existsSync(out)) return { file: out }; // made at an earlier start: Setup still finds the drivers
    return { file: null,
      warning: 'No VirtIO drivers ISO in the image library, so Windows Setup won\'t have network drivers. Download "VirtIO drivers for Windows" in the Image library, then restart the VM.' };
  }
  const st = fs.statSync(src);
  const stampFile = path.join(vmDirPath, 'win-drivers.json');
  const unattendFile = path.join(vmDirPath, UNATTEND);
  const unattend = fs.existsSync(unattendFile) ? fs.readFileSync(unattendFile) : null;
  const stamp = discStamp(src, st, spec.arch, unattend);
  try {
    if (fs.existsSync(out) && JSON.stringify(JSON.parse(fs.readFileSync(stampFile, 'utf8'))) === JSON.stringify(stamp)) return { file: out };
  } catch {}
  const tar = tarBin();
  if (!tar) return { warning: 'bsdtar is missing, so the VirtIO drivers couldn\'t be prepared for Windows Setup.' };
  const listing = (await run(tar, ['-tf', src])).stdout.split('\n');
  const dirs = pickDriverDirs(listing, spec.arch);
  if (!dirs.some((d) => /^netkvm\//i.test(d))) {
    return { warning: `${path.basename(src)} has no ${ARCH_DIR[spec.arch] || spec.arch} network driver, so Windows Setup won't have network. Download the latest "VirtIO drivers for Windows".` };
  }
  // Windows on ARM: the x64 guest agent and the script that installs it at first sign-in
  const ga = spec.arch === 'aarch64' && listing.some((f) => f.replace(/^\.\//, '') === GA_MSI);
  const targets = linkTargets((await run(tar, ['-tvf', src])).stdout.split('\n'), ga ? [...dirs, 'guest-agent'] : dirs);
  const tmp = path.join(vmDirPath, '.win-drivers-tmp');
  await clearDir(tmp);
  const stage = path.join(tmp, 'stage');
  const disc = path.join(tmp, 'disc');
  const dest = path.join(disc, '$WinPEDriver$');
  fs.mkdirSync(stage, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  try {
    await run(tar, ['-xf', src, '-C', stage, ...dirs.map((d) => `${d}/`), ...(ga ? [GA_MSI] : []), ...targets]);
    // files on the ISO are read-only: make the copies movable and deletable again
    await run('chmod', ['-R', 'u+w', stage]);
    for (const d of dirs) {
      fs.mkdirSync(path.dirname(path.join(dest, d)), { recursive: true });
      fs.renameSync(path.join(stage, d), path.join(dest, d));
    }
    if (ga) {
      fs.mkdirSync(path.join(disc, path.dirname(GA_MSI)), { recursive: true });
      fs.renameSync(path.join(stage, GA_MSI), path.join(disc, GA_MSI));
      fs.writeFileSync(path.join(disc, GA_SCRIPT), GA_SCRIPT_TEXT);
    }
    if (unattend) fs.writeFileSync(path.join(disc, UNATTEND), unattend, { mode: 0o600 });
    fs.writeFileSync(path.join(disc, 'README.txt'), `VirtIO drivers for Windows (${ARCH_DIR[spec.arch]}), from ${path.basename(src)}.\r\nWindows Setup loads them from $WinPEDriver$ automatically. Added by StackMini.\r\n`);
    const part = `${out}.part.iso`;
    fs.rmSync(part, { force: true });
    await makeIso(disc, part, 'VMM-DRIVERS');
    fs.renameSync(part, out);
    if (unattend) fs.chmodSync(out, 0o600); // it holds the local account's password
    fs.writeFileSync(stampFile, JSON.stringify(stamp));
  } finally {
    await clearDir(tmp);
  }
  return { file: out, drivers: dirs };
}
