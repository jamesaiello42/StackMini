// Windows guests: the drivers disc, unattended Setup, and Windows 98 (its disk and its mouse).
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hardwareSetupPatch, diskGeometry, isWindows95 } from '../src/win9x.js';
import { Win9xMouse, mouseStep } from '../src/win9x-mouse.js';

test('Windows drivers disc: picks each VirtIO driver for the right CPU, newest Windows first', async () => {
  const { pickDriverDirs } = await import('../src/windrivers.js');
  const listing = ['NetKVM/w10/ARM64/netkvm.inf', 'NetKVM/w11/ARM64/netkvm.inf', 'NetKVM/w11/amd64/netkvm.inf', './viostor/w10/ARM64/viostor.sys',
    'Balloon/2k22/amd64/balloon.inf', 'guest-agent/qemu-ga-x86_64.msi', 'NetKVM/xp/x86/netkvm.inf'];
  assert.deepEqual(pickDriverDirs(listing, 'aarch64'), ['NetKVM/w11/ARM64', 'viostor/w10/ARM64']);
  assert.deepEqual(pickDriverDirs(listing, 'x86_64'), ['Balloon/2k22/amd64', 'NetKVM/w11/amd64']);
});

test('Windows drivers disc: one made earlier is still used after the VirtIO ISO was deleted', async () => {
  const { windowsDriversDisc, DRIVERS_ISO } = await import('../src/windrivers.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-drv-'));
  const spec = { os: 'windows', arch: 'aarch64', iso: 'win11.iso' };
  try {
    assert.match((await windowsDriversDisc(spec, dir)).warning, /No VirtIO drivers ISO/);
    const file = path.join(dir, DRIVERS_ISO);
    fs.writeFileSync(file, 'x');
    assert.deepEqual(await windowsDriversDisc(spec, dir), { file });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Windows local account: answer file for OOBE only, per CPU, escaped, part of the disc cache key', async () => {
  const { unattendXml, localAccountProblem, saveUnattend, discStamp, UNATTEND } = await import('../src/windrivers.js');
  const arm = unattendXml('aarch64', { name: 'vmtest' });
  assert.match(arm, /processorArchitecture="arm64"/);
  assert.doesNotMatch(arm, /amd64/);
  assert.match(unattendXml('x86_64', { name: 'vmtest' }), /processorArchitecture="amd64"/);
  // only the account questions: language, edition, license and disk stay interactive
  assert.doesNotMatch(arm, /DiskConfiguration|ImageInstall|AcceptEula|HideEULAPage|SetupUILanguage|UILanguage/);
  // the product key stays on its usual page: an empty key that Setup always asks for. Without this
  // block Windows 10 Setup stops with "cannot read the <ProductKey> setting" (2026-12-20)
  for (const xml of [arm, unattendXml('x86_64', { name: 'vmtest' })]) {
    assert.match(xml, /<settings pass="windowsPE">[\s\S]*<UserData>\s*<ProductKey>\s*<Key><\/Key>\s*<WillShowUI>Always<\/WillShowUI>\s*<\/ProductKey>\s*<\/UserData>[\s\S]*<settings pass="specialize">/);
  }
  // Setup only uses an autounattend.xml from a disc when it has a windowsPE pass
  assert.match(arm, /<settings pass="windowsPE">[\s\S]*<OptIn>false<\/OptIn>[\s\S]*<\/settings>\s*<settings pass="specialize">/);
  assert.match(arm, /<settings pass="oobeSystem">/);
  assert.match(arm, /<HideOnlineAccountScreens>true<\/HideOnlineAccountScreens>/);
  assert.match(arm, /<HideWirelessSetupInOOBE>true<\/HideWirelessSetupInOOBE>/);
  assert.match(arm, /<settings pass="specialize">[\s\S]*BypassNRO \/t REG_DWORD \/d 1/);
  assert.ok(arm.includes('reg.exe add "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE" /v BypassNRO'), 'registry path keeps its backslashes');
  assert.match(arm, /<Name>vmtest<\/Name>[\s\S]*<Group>Administrators<\/Group>[\s\S]*<Value><\/Value>/);
  const esc = unattendXml('aarch64', { name: "Jo & 'Al'", password: '<p&"w">' });
  assert.match(esc, /<Name>Jo &amp; &apos;Al&apos;<\/Name>/);
  assert.match(esc, /<Value>&lt;p&amp;&quot;w&quot;&gt;<\/Value>/);
  assert.doesNotMatch(esc, /<p&/);
  // two hyphens in a row end an XML comment, and Setup then refuses the whole file
  for (const name of ['a--b', 'a---b', '----']) assert.doesNotMatch(/<!--([^]*?)-->/.exec(unattendXml('aarch64', { name }))[1], /--|-$/, name);
  for (const bad of ['', 'a'.repeat(21), 'a@b', 'x:y', 'Administrator', 'guest', ' lead', 'dot.']) assert.ok(localAccountProblem(bad), bad);
  for (const ok of ['vmtest', 'user', 'James A', 'a'.repeat(20)]) assert.equal(localAccountProblem(ok), null, ok);
  assert.throws(() => unattendXml('aarch64', { name: 'Guest' }), /keeps the name/);
  // written once, readable by the Mac user only, not overwritten by later calls without the password
  const dir = fs.mkdtempSync('/tmp/vmm-unattend-');
  assert.equal(saveUnattend({ os: 'linux', localAccount: { name: 'vmtest' } }, dir), null);
  assert.equal(saveUnattend({ os: 'windows' }, dir), null);
  const f = saveUnattend({ os: 'windows', arch: 'aarch64', localAccount: { name: 'vmtest', password: 'pw1' } }, dir);
  assert.ok(f.endsWith(`/${UNATTEND}`));
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  saveUnattend({ os: 'windows', arch: 'aarch64', localAccount: { name: 'vmtest' } }, dir);
  assert.match(fs.readFileSync(f, 'utf8'), /<Value>pw1<\/Value>/);
  fs.rmSync(dir, { recursive: true });
  // the account changes the disc's cache key, so a new name rebuilds the disc
  const st = { size: 10, mtimeMs: 5 };
  const a = discStamp('/x/virtio-win.iso', st, 'aarch64', unattendXml('aarch64', { name: 'a' }));
  const b = discStamp('/x/virtio-win.iso', st, 'aarch64', unattendXml('aarch64', { name: 'b' }));
  const none = discStamp('/x/virtio-win.iso', st, 'aarch64', null);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, none);
  // ARM64 discs now carry the guest agent installer, so discs built before it are rebuilt
  assert.deepEqual(none, { src: 'virtio-win.iso', size: 10, mtimeMs: 5, arch: 'aarch64', guestAgent: 1 });
  assert.deepEqual(discStamp('/x/virtio-win.iso', st, 'x86_64', null), { src: 'virtio-win.iso', size: 10, mtimeMs: 5, arch: 'x86_64' });
});

test('Windows on ARM: the answer file installs the x64 guest agent at first sign-in', async () => {
  const { unattendXml, GA_FIRST_LOGON, GA_SCRIPT, GA_SCRIPT_TEXT, GA_MSI } = await import('../src/windrivers.js');
  const arm = unattendXml('aarch64', { name: 'vmtest' });
  // in oobeSystem, before OOBE, escaped for XML, finding the drivers disc by the script on it
  assert.match(arm, /<settings pass="oobeSystem">[\s\S]*<FirstLogonCommands>[\s\S]*<Order>1<\/Order>[\s\S]*<CommandLine>powershell\.exe -NoProfile -ExecutionPolicy Bypass -Command &quot;[^<]*stackmini-guest-agent\.ps1[^<]*&quot;<\/CommandLine>[\s\S]*<\/FirstLogonCommands>\s*<OOBE>/);
  assert.ok(GA_FIRST_LOGON.includes(`'${GA_SCRIPT}'`));
  assert.doesNotMatch(arm.match(/<CommandLine>[^<]*<\/CommandLine>/)[0], /[^&]&[^aq]/, 'no bare & in XML');
  // x64 Windows gets the agent from virtio-win's own installer: no first-sign-in command
  assert.doesNotMatch(unattendXml('x86_64', { name: 'vmtest' }), /FirstLogonCommands/);
  // the script: the README's steps (msiexec /a, a service), idempotent, logged, Windows line ends
  assert.equal(GA_MSI, 'guest-agent/qemu-ga-x86_64.msi');
  assert.match(GA_SCRIPT_TEXT, /Get-Service -Name qemu-ga -ErrorAction SilentlyContinue\) \{[^}]*return \}/);
  assert.match(GA_SCRIPT_TEXT, /msiexec\.exe -Wait -PassThru -ArgumentList @\('\/a', [^\r]*'TARGETDIR="' \+ \$dir[^\r]*'\/qn'\)/);
  assert.match(GA_SCRIPT_TEXT, /\$dir = 'C:\\qga'/);
  assert.match(GA_SCRIPT_TEXT, /Join-Path \$PSScriptRoot 'guest-agent\\qemu-ga-x86_64\.msi'/);
  assert.match(GA_SCRIPT_TEXT, /New-Service -Name qemu-ga [^\r]*-BinaryPathName \('"' \+ \$exe \+ '" -d --retry-path'\) -StartupType Automatic/);
  assert.match(GA_SCRIPT_TEXT, /Session Manager\\Power' -Name HiberbootEnabled -Value 0/, 'Fast Startup off');
  assert.match(GA_SCRIPT_TEXT, /Start-Service -Name qemu-ga/);
  assert.match(GA_SCRIPT_TEXT, /Start-Transcript -Path \(Join-Path \$dir 'stackmini-install\.log'\)/);
  assert.ok(GA_SCRIPT_TEXT.split('\n').slice(0, -1).every((l) => l.endsWith('\r')), 'CRLF line ends');
});

test('Windows local account: the computer is named after the VM (NetBIOS rules)', async () => {
  const { computerName, unattendXml, saveUnattend, discStamp } = await import('../src/windrivers.js');
  assert.equal(computerName('Win11 local account test 2'), 'Win11-local-acc');
  assert.equal(computerName('Windows 11'), 'Windows-11');
  assert.equal(computerName('dev_box.lab'), 'dev-box-lab');
  assert.equal(computerName('Café Ünïcode'), 'Cafe-Unicode');
  assert.equal(computerName('  --x--  '), 'x');
  assert.equal(computerName('2024 11'), '2024-11'); // digits with a hyphen are allowed
  assert.equal(computerName('abcdefghijklmn-opq'), 'abcdefghijklmn');
  for (const none of ['', null, '12345', '!!!', '日本語']) assert.equal(computerName(none), null, String(none));
  const xml = unattendXml('aarch64', { name: 'vmtest' }, 'Win11 install test');
  assert.match(xml, /<settings pass="specialize">[\s\S]*<component name="Microsoft-Windows-Shell-Setup" processorArchitecture="arm64"[^>]*>\s*<ComputerName>Win11-install-t<\/ComputerName>[\s\S]*<settings pass="oobeSystem">/);
  assert.match(unattendXml('x86_64', { name: 'vmtest' }, 'pc'), /processorArchitecture="amd64"[^>]*>\s*<ComputerName>pc<\/ComputerName>/);
  // Windows refuses an account that is named like the computer
  assert.match(unattendXml('aarch64', { name: 'dana' }, 'Dana'), /<ComputerName>Dana-PC<\/ComputerName>/);
  // nothing usable: no ComputerName, Windows picks one
  assert.doesNotMatch(unattendXml('aarch64', { name: 'vmtest' }, '123'), /ComputerName/);
  assert.doesNotMatch(unattendXml('aarch64', { name: 'vmtest' }), /ComputerName/);
  const dir = fs.mkdtempSync('/tmp/vmm-cn-');
  const f = saveUnattend({ os: 'windows', arch: 'aarch64', name: 'Office PC', localAccount: { name: 'vmtest' } }, dir);
  assert.match(fs.readFileSync(f, 'utf8'), /<ComputerName>Office-PC<\/ComputerName>/);
  fs.rmSync(dir, { recursive: true });
  // a different computer name is a different disc
  const st = { size: 1, mtimeMs: 1 };
  assert.notDeepEqual(discStamp('/x/virtio-win.iso', st, 'aarch64', unattendXml('aarch64', { name: 'u' }, 'pc-one')),
    discStamp('/x/virtio-win.iso', st, 'aarch64', unattendXml('aarch64', { name: 'u' }, 'pc-two')));
});

test('Windows drivers disc: also extracts the files the picked folders hard-link to', async () => {
  const { linkTargets } = await import('../src/windrivers.js');
  const verbose = [
    'dr-xr-xr-x  2 0      0        2048 Aug 27 04:26 NetKVM/w11/ARM64',
    '-r-xr-xr-x  2 0      0       12496 Jul 22 19:49 NetKVM/2k25/ARM64/netkvm.cat',
    '-r-xr-xr-x  2 0      0           0 Jul 22 19:49 NetKVM/w11/ARM64/netkvm.cat link to NetKVM/2k25/ARM64/netkvm.cat',
    '-r-xr-xr-x 10 0      0           0 Jul 22 19:47 NetKVM/w11/ARM64/Readme.md link to NetKVM/2k25/ARM64/Readme.md',
    '-r-xr-xr-x 10 0      0           0 Jul 22 19:47 NetKVM/2k25/ARM64/Readme.md link to NetKVM/2k25/amd64/Readme.md',
    '-r-xr-xr-x  2 0      0           0 Jul 22 19:49 viostor/w11/ARM64/viostor.sys link to viostor/w11/amd64/x.sys',
    '-r-xr-xr-x  2 0      0           0 Jul 22 19:49 NetKVM/w10/ARM64/netkvm.sys link to NetKVM/2k25/ARM64/netkvm.sys',
    '-r-xr-xr-x  2 0      0           0 Jul 22 19:49 Balloon/w11/ARM64/a.sys link to Balloon/w11/ARM64/b.sys',
  ];
  assert.deepEqual(linkTargets(verbose, ['NetKVM/w11/ARM64', 'Balloon/w11/ARM64']),
    ['NetKVM/2k25/ARM64/Readme.md', 'NetKVM/2k25/ARM64/netkvm.cat', 'NetKVM/2k25/amd64/Readme.md']);
  assert.deepEqual(linkTargets(['plain listing line NetKVM/w11/ARM64/netkvm.inf'], ['NetKVM/w11/ARM64']), []);
});

test('unattended Setup turns on Remote Desktop only when asked', async () => {
  const { unattendXml } = await import('../src/windrivers.js');
  const on = unattendXml('aarch64', { name: 'vmtest' }, 'win', { rdp: true });
  assert.match(on, /Microsoft-Windows-TerminalServices-LocalSessionManager[^>]*>\s*<fDenyTSConnections>false<\/fDenyTSConnections>/);
  assert.match(on, /<Order>2<\/Order>\s*<Path>netsh\.exe advfirewall firewall set rule group="@FirewallAPI\.dll,-28752" new enable=Yes<\/Path>/);
  const off = unattendXml('aarch64', { name: 'vmtest' }, 'win');
  assert.doesNotMatch(off, /TerminalServices|netsh/);
});

// ---------- imported Windows 98: hardware set up without wizards (win9x.js) ----------
/** A small FAT disk with C:\\WINDOWS\\SYSTEM.DAT in two pieces, so the wanted value isn't where a straight read puts it. */
function win98Disk({ bits, registry, folder = 'WINDOWS    ', msdosSys = null }) {
  const S = 512;
  const clusters = bits === 32 ? 65600 : 5000;
  const start = 63;
  const reserved = bits === 32 ? 32 : 1;
  const fatSectors = Math.ceil(((clusters + 2) * (bits / 8)) / S);
  const rootEntries = bits === 32 ? 0 : 512;
  const data = start + reserved + 2 * fatSectors + (rootEntries * 32) / S;
  const disk = Buffer.alloc((data + 40) * S); // the rest of the disk is never read
  disk[446 + 4] = bits === 32 ? 0x0b : 0x06;
  disk.writeUInt32LE(start, 446 + 8);
  disk.writeUInt16LE(0xaa55, 510);
  const b = disk.subarray(start * S, (start + 1) * S);
  b.writeUInt16LE(S, 11);
  b[13] = 1; // one sector per cluster
  b.writeUInt16LE(reserved, 14);
  b[16] = 2;
  b.writeUInt16LE(rootEntries, 17);
  b.writeUInt32LE(data - start + clusters, 32);
  if (bits === 32) { b.writeUInt32LE(fatSectors, 36); b.writeUInt32LE(2, 44); } else b.writeUInt16LE(fatSectors, 22);
  b.writeUInt16LE(0xaa55, 510);
  const link = (c, to) => {
    const at = (start + reserved) * S + c * (bits / 8);
    if (bits === 32) disk.writeUInt32LE(to < 0 ? 0x0fffffff : to, at); else disk.writeUInt16LE(to < 0 ? 0xffff : to, at);
  };
  const sector = (c) => (data + c - 2) * S;
  const entry = (at, name, attr, cluster, size) => {
    disk.write(name, at, 'latin1');
    disk[at + 11] = attr;
    disk.writeUInt16LE(cluster, at + 26);
    disk.writeUInt32LE(size, at + 28);
  };
  const root = bits === 32 ? sector(2) : (start + reserved + 2 * fatSectors) * S;
  if (bits === 32) link(2, -1);
  entry(root, 'WINDOWS    ', 0x08, 0, 0); // the disk's label, not the folder
  entry(root + 32, folder, 0x10, 3, 0);
  link(3, -1);
  entry(sector(3), 'SYSTEM  DAT', 0x22, 5, registry.length);
  link(5, 9); link(9, -1); // clusters 5 and 9
  registry.copy(disk, sector(5), 0, S);
  registry.copy(disk, sector(9), S);
  if (msdosSys) {
    entry(root + 64, 'MSDOS   SYS', 0x07, 11, msdosSys.length);
    link(11, -1);
    disk.write(msdosSys, sector(11), 'latin1');
  }
  return { disk, second: sector(9) };
}

const registryWith = (flags) => {
  const r = Buffer.alloc(900);
  r.write('CREG', 0, 'latin1');
  // the same name inside a longer one, which must stay as it is
  Buffer.from('\x0d\0\x04\0NetSetupFlags\x08\x05\0\0', 'latin1').copy(r, 100);
  Buffer.concat([Buffer.from('\x0a\0\x04\0SetupFlags', 'latin1'), Buffer.from(flags)]).copy(r, 600);
  return r;
};

test('An imported Windows 98 disk gets the one byte that makes it set up its hardware by itself', async () => {
  const reader = (disk) => async (at, length) => {
    assert.equal(at % 512, 0, 'reads start on a sector');
    return Buffer.from(disk.subarray(at, at + length));
  };
  for (const bits of [16, 32]) {
    const { disk, second } = win98Disk({ bits, registry: registryWith([0x08, 0x05, 0, 0]) });
    const before = Buffer.from(disk);
    const patch = await hardwareSetupPatch(reader(disk));
    assert.deepEqual(patch, [{ at: second + (600 - 512) + 14, byte: 0x09 }], `FAT${bits}`);
    assert.equal(disk[patch[0].at], 0x08);
    assert.ok(disk.equals(before), 'it only says what to write');
  }
  // anything else stays as it is
  const none = async (o) => assert.deepEqual(await hardwareSetupPatch(reader(win98Disk({ bits: 32, ...o }).disk)), []);
  await none({ registry: registryWith([0x09, 0x05, 0, 0]) }); // still in Setup
  await none({ registry: registryWith([0x01, 0, 0, 0]) });
  await none({ registry: registryWith([0x08, 0x05, 0, 0]), folder: 'WIN2       ' });
  await none({ registry: Buffer.alloc(900) });
  assert.deepEqual(await hardwareSetupPatch(reader(Buffer.alloc(4096))), []);
  assert.deepEqual(await hardwareSetupPatch(reader(Buffer.alloc(0))), []);
});

test('Windows 95, 98 and Me: the heads and sectors a disk was made with, when its two tables agree', async () => {
  const { disk } = win98Disk({ bits: 16, registry: registryWith([0x08, 0x05, 0, 0]) });
  const geometry = () => diskGeometry(async (at, length) => Buffer.from(disk.subarray(at, at + length)));
  assert.equal(await geometry(), null, 'no active partition');
  disk[446] = 0x80;
  assert.equal(await geometry(), null, 'nothing filled in');
  const b = disk.subarray(63 * 512, 64 * 512);
  b.writeUInt16LE(63, 24);
  b.writeUInt16LE(128, 26);
  disk[446 + 5] = 127;
  disk[446 + 6] = 63 | 0x80; // two bits of the cylinder
  assert.deepEqual(await geometry(), { heads: 128, sectors: 63 });
  disk[446 + 5] = 254;
  assert.equal(await geometry(), null, 'the tables disagree');
  b.writeUInt16LE(0xffff, 26);
  assert.equal(await geometry(), null);
  assert.equal(await diskGeometry(async () => Buffer.alloc(0)), null);
});

test('Windows 95 is told from 98 and Me by its MSDOS.SYS, and full speed waits for its desktop', async () => {
  const is95 = (msdosSys, bits = 16) => {
    const { disk } = win98Disk({ bits, registry: registryWith([0x08, 0x05, 0, 0]), msdosSys });
    return isWindows95(async (at, length) => Buffer.from(disk.subarray(at, at + length)));
  };
  const text = '[Paths]\r\nWinDir=C:\\WINDOWS\r\n[Options]\r\nBootMulti=1\r\nBootGUI=1\r\n';
  assert.equal(await is95(text), true);
  assert.equal(await is95(text, 32), true);
  assert.equal(await is95(`${text}WinVer=4.10.2222\r\n`), false, 'Windows 98');
  assert.equal(await is95(`${text}WinVer=4.90.3000\r\n`), false, 'Windows Me');
  assert.equal(await is95('MZ, the MS-DOS 6 one'), false);
  assert.equal(await is95(null), false);
  assert.equal(await isWindows95(async () => Buffer.alloc(0)), false, 'an empty disk');

  const { isDesktop } = await import('../src/slowstart.js');
  const picture = (size) => isDesktop(Buffer.from(`P6\n${size}\n255\n\0\0\0`, 'latin1'));
  assert.equal(picture('640 480'), true, 'the sign-in box');
  assert.equal(picture('1024 768'), true);
  assert.equal(picture('720 400'), false, 'the BIOS, MS-DOS and ScanDisk');
  assert.equal(picture('320 400'), false, 'the logo');
  assert.equal(isDesktop(Buffer.alloc(0)), false);
});

// ---------- the console's mouse on Windows 95, 98 and Me (win9x-mouse.js) ----------
/** Windows 98 behind QEMU's VNC server: a move of 3 or more counts double, and the pointer stops at the edges. */
function fakeWindows98({ w = 800, h = 600, x = 333, y = 222 } = {}) {
  const vm = { x, y, w, h, mask: 0, last: null, log: [], packets: 0 };
  let clock = 0;
  const timers = [];
  const move = (d) => (Math.abs(d) <= 2 ? d : 2 * Math.max(-127, Math.min(127, d)));
  const mouse = new Win9xMouse((b) => {
    if (b[0] !== 5 || b.length !== 6) { vm.log.push(['other', b[0]]); return; }
    vm.packets++;
    const at = { x: b.readUInt16BE(2), y: b.readUInt16BE(4) };
    if (b[1] !== vm.mask) { vm.mask = b[1]; vm.log.push([vm.mask, vm.x, vm.y]); }
    if (vm.last) {
      vm.x = Math.max(0, Math.min(vm.w - 1, vm.x + move(at.x - vm.last.x)));
      vm.y = Math.max(0, Math.min(vm.h - 1, vm.y + move(at.y - vm.last.y)));
    }
    vm.last = at;
  }, { now: () => clock, schedule: (fn) => { timers.push(fn); return timers.length; }, cancel: () => { timers.length = 0; } });
  vm.settle = () => { for (let i = 0; timers.length; i++) { assert.ok(i < 10_000, 'it comes to an end'); clock += 16; timers.shift()(); } };
  vm.wait = (ms) => { clock += ms; };
  return { vm, mouse };
}

const vncHello = () => Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1]), Buffer.from([1])]);

const vncPointer = (x, y, mask = 0) => { const b = Buffer.alloc(6); b[0] = 5; b[1] = mask; b.writeUInt16BE(x, 2); b.writeUInt16BE(y, 4); return b; };

const vncScreen = (w, h) => { const b = Buffer.alloc(10); b[0] = 3; b.writeUInt16BE(w, 6); b.writeUInt16BE(h, 8); return b; };

const vncKey = () => Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x61]);

test('Windows 98 mouse: the pointer ends on the exact spot, wherever it was', () => {
  for (let left = -900; left <= 900; left++) {
    let at = 0;
    for (let i = 0; at !== left; i++) {
      assert.ok(i < 8, `${left} px takes few steps`);
      const s = mouseStep(left - at);
      assert.equal(s.pointer, Math.abs(s.move) <= 2 ? s.move : 2 * s.move);
      at += s.pointer;
    }
  }
  const { vm, mouse } = fakeWindows98();
  mouse.push(Buffer.concat([vncHello(), vncScreen(800, 600)]));
  for (const [x, y] of [[400, 300], [401, 301], [404, 303], [799, 599], [0, 0], [650, 20], [7, 593]]) {
    mouse.push(vncPointer(x, y));
    vm.settle();
    assert.deepEqual([vm.x, vm.y], [x, y]);
  }
  // Windows moved the pointer itself: found again after a pause
  Object.assign(vm, { x: 50, y: 60 });
  vm.wait(11_000);
  mouse.push(vncPointer(500, 400));
  vm.settle();
  assert.deepEqual([vm.x, vm.y], [500, 400]);
  // and when the screen changes size
  Object.assign(vm, { w: 640, h: 480, x: 3, y: 470 });
  mouse.push(vncScreen(640, 480));
  mouse.push(vncPointer(320, 200));
  vm.settle();
  assert.deepEqual([vm.x, vm.y], [320, 200]);
  // the positions sent to QEMU never run out of their 16 bits
  for (let i = 0; i < 400; i++) {
    vm.wait(11_000);
    mouse.push(vncPointer(i % 640, (i * 7) % 480));
    vm.settle();
    assert.deepEqual([vm.x, vm.y], [i % 640, (i * 7) % 480]);
  }
});

test('Windows 98 mouse: buttons wait for the pointer, keys for the clicks before them', () => {
  const { vm, mouse } = fakeWindows98();
  const all = Buffer.concat([vncHello(), vncScreen(800, 600), vncPointer(700, 500), vncPointer(700, 500, 1), vncPointer(100, 90, 1), vncPointer(120, 80, 1), vncPointer(120, 80), vncKey()]);
  for (const byte of all) mouse.push(Buffer.from([byte])); // pieces of any size
  vm.log = vm.log.filter(([kind]) => kind !== 'other');
  vm.settle();
  assert.deepEqual(vm.log, [[1, 700, 500], [0, 120, 80], ['other', 4]], 'press there, drag, let go here, then the key');
  // a quick double-click keeps both clicks
  vm.log = [];
  for (const m of [1, 0, 1, 0]) mouse.push(vncPointer(120, 80, m));
  vm.settle();
  assert.deepEqual(vm.log, [[1, 120, 80], [0, 120, 80], [1, 120, 80], [0, 120, 80]]);
  // a key alone goes right away; a message it doesn't know passes, and so does all after it
  vm.log = [];
  mouse.push(vncKey());
  mouse.push(Buffer.from([99, 1, 2]));
  mouse.push(Buffer.from([98]));
  assert.deepEqual(vm.log, [['other', 4], ['other', 99], ['other', 98]]);
  // a closed console sends nothing more
  const b = fakeWindows98();
  b.mouse.push(Buffer.concat([vncHello(), vncScreen(800, 600), vncPointer(700, 500)]));
  b.mouse.close();
  const { packets } = b.vm;
  b.vm.settle();
  assert.equal(b.vm.packets, packets);
});

test('isoEfiArch: spots the CPU a UEFI installer disc boots (ARM64, x64, both, neither, missing)', async () => {
  const { isoEfiArch } = await import('../src/qemu-firmware.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-efiarch-'));
  const SEC = 2048; // the El Torito logical block size
  // a minimal UEFI-bootable disc: boot record volume descriptor at sector 17,
  // the boot catalog at sector 18, the UEFI image at sector 19
  const write = (name, magic) => {
    const buf = Buffer.alloc(21 * SEC);
    const brvd = 17 * SEC;
    buf.write('CD001', brvd + 1, 'latin1'); // the standard identifier
    buf.write('EL TORITO SPECIFICATION', brvd + 7, 'latin1'); // the system identifier
    buf.writeUInt32LE(18, brvd + 0x47); // the boot catalog's LBA
    const cat = 18 * SEC;
    buf[cat] = 0x01; // the catalog header
    buf[cat + 1] = 0xef; // UEFI platform
    buf[cat + 32] = 0x88; // the default boot entry
    buf.writeUInt16LE(16, cat + 38); // image sectors (the reader reads at least 8 MiB anyway)
    buf.writeUInt32LE(19, cat + 40); // the UEFI image's LBA
    if (magic) buf.write(magic, 19 * SEC, 'latin1'); // the loader file name inside the image
    const f = path.join(dir, name);
    fs.writeFileSync(f, buf);
    return f;
  };
  try {
    assert.equal(isoEfiArch(write('arm64.iso', 'BOOTAA64EFI')), 'aarch64');
    assert.equal(isoEfiArch(write('x64.iso', 'BOOTX64 EFI')), 'x86_64');
    assert.equal(isoEfiArch(write('both.iso', 'BOOTAA64EFI BOOTX64 EFI')), 'both');
    assert.equal(isoEfiArch(write('neither.iso', 'just some other bytes')), null);
    assert.equal(isoEfiArch(path.join(dir, 'missing.iso')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
