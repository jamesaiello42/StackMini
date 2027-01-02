// File checks: the behaviour report, and the scripts it reads the VM with.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('behaviour report: new programs, autostarts, connections and dropped programs become flags', async () => {
  const b = await import('../src/behaviour.js');
  const sample = 'C:\\Users\\Public\\Downloads\\sample-275a021b.exe';
  const before = b.parseSnapshot(JSON.stringify({
    processes: [{ pid: 4, name: 'System', path: '', parent: 0 }, { pid: 900, name: 'svchost.exe', path: 'C:\\Windows\\System32\\svchost.exe', parent: 600 }],
    autoruns: ['Service : WinDefend = C:\\ProgramData\\Microsoft\\Windows Defender\\MsMpEng.exe'],
    connections: [], dns: ['ocsp.example'],
  }));
  const w = b.newWatch(before);
  b.addSample(w, b.parseSnapshot(JSON.stringify({
    processes: [...before.processes, { pid: 1200, name: 'sample-275a021b.exe', path: sample, parent: 900 }, { pid: 1300, name: 'svc.exe', path: 'C:\\Users\\tester\\AppData\\Roaming\\svc.exe', parent: 1200 }],
    autoruns: before.autoruns, connections: [{ remote: '203.0.113.9', port: 443, state: 'SynSent', pid: 1300 }], dns: ['ocsp.example', 'c2.example'],
  })));
  // a single entry, not a list: PowerShell 5.1's ConvertTo-Json does that
  b.addSample(w, b.parseSnapshot(JSON.stringify({ processes: before.processes, autoruns: [...before.autoruns, 'Run key HKEY_USERS\\S-1\\...\\Run : svc = C:\\Users\\tester\\AppData\\Roaming\\svc.exe'], connections: { remote: '203.0.113.9', port: 443, state: 'SynSent', pid: 1300 }, dns: [] })));
  const files = b.parseFiles(JSON.stringify({ total: 2, files: [{ path: 'C:\\Users\\tester\\AppData\\Roaming\\svc.exe', size: 9000 }, { path: 'C:\\Users\\tester\\Documents\\note.txt', size: 10 }] }));
  const rep = b.buildReport(w, { sample, files, defender: { checked: true, detections: [] } });
  assert.equal(rep.verdict, 'suspicious');
  assert.equal(rep.sampleRan, true);
  const text = rep.flags.map((f) => f.text).join('\n');
  assert.match(text, /ran from outside the system folders: C:\\Users\\tester\\AppData\\Roaming\\svc\.exe/);
  assert.doesNotMatch(text, /outside the system folders: .*sample-275a021b/, 'the file itself running is expected');
  assert.match(text, /New way to start automatically: Run key/);
  assert.match(text, /wrote 1 program file/);
  assert.match(text, /203\.0\.113\.9 port 443/);
  assert.match(text, /Looked up 1 name: c2\.example/);
  assert.equal(rep.connections.length, 1, 'one connection seen twice is listed once');
  assert.equal(b.buildReport(w, { sample, files, defender: { checked: true, detections: [{ name: 'Virus:DOS/EICAR_Test_File' }] } }).verdict, 'malicious');
  const quiet = b.newWatch(before);
  b.addSample(quiet, before);
  assert.deepEqual([b.buildReport(quiet, { sample, files: { total: 0, files: [] } }).verdict, b.VERDICT_TEXT.clean], ['clean', 'No red flags found']);
  assert.equal(b.parseSnapshot('not json'), null);
  assert.doesNotMatch(b.windowsFilesScript(sample), /sample-275a021b/, 'the path arrives base64-encoded');
});

test('behaviour report: on Linux, every place that cron, systemd, the desktop and a shell read is an autostart', async (t) => {
  const b = await import('../src/behaviour.js');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-auto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ['etc/cron.d/a', 'etc/cron.daily/b', 'var/spool/cron/crontabs/me', 'etc/systemd/system/c.timer', 'etc/systemd/system/x.wants/c.service', 'home/me/.config/systemd/user/d.timer',
    'root/.config/systemd/user/default.target.wants/e.service', 'root/.config/autostart/f.desktop', 'etc/init.d/g', 'home/me/.bash_profile', 'home/me/.zshrc', 'root/.profile'];
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), 'x'); }
  const [, places] = /for f in (\/etc\/crontab [\s\S]*?); do/.exec(b.LINUX_SNAPSHOT);
  const script = b.LINUX_SNAPSHOT.replace(places, places.replaceAll(' /', ` ${dir}/`));
  const snap = b.parseSnapshot(execFileSync('/bin/sh', ['-c', script, 'sh'], { encoding: 'utf8' }));
  assert.deepEqual(snap.autoruns.filter((x) => x.startsWith(dir)).map((x) => x.split(' ')[0].slice(dir.length + 1)).sort(), [...files].sort());
});

test('behaviour report: a look at a slow Linux VM starts few programs, and still tells each process right', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const b = await import('../src/behaviour.js');
  const { execFileSync, spawn } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-look-'));
  const odd = spawn('sleep', ['60'], { stdio: 'ignore', argv0: 'od"d\\ na\nme' });
  const long = spawn('sleep', ['60'], { stdio: 'ignore', argv0: 'x'.repeat(600) });
  t.after(() => { odd.kill(); long.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  // the same commands, each writing down that it was started
  for (const tool of ['cat', 'readlink', 'awk', 'tr', 'cut', 'sed', 'sha256sum', 'date']) {
    const real = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, tool), `#!/bin/sh\necho ${tool} >> ${dir}/started\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  const r = JSON.parse(execFileSync('/bin/sh', ['-c', b.LINUX_SNAPSHOT, 'sh'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }));
  const of = (child) => r.processes.find((p) => p.pid === child.pid);
  assert.deepEqual({ ...of(odd), path: '' }, { pid: odd.pid, name: 'sleep', path: '', parent: process.pid, cmd: 'od"d\\ name 60 ' });
  assert.ok(of(odd).path.startsWith('/'));
  assert.equal(of(long).cmd.length, 400);
  const started = fs.readFileSync(path.join(dir, 'started'), 'utf8').trim().split('\n').length;
  const most = 5 * r.processes.length + 10;
  assert.ok(started <= most, `${started} programs for ${r.processes.length} processes`);
});

test('behaviour report: connections are also seen on Alpine, which has no ss', async (t) => {
  const b = await import('../src/behaviour.js');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync('/tmp/vmm-conns-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // only the part about connections, with the commands that this system has
  const part = `${/^q\(\) .*$/m.exec(b.LINUX_SNAPSHOT)[0]}\nprintf '{"now":"","agent":0,"self":0,"processes":[],"autoruns":[${b.LINUX_SNAPSHOT.slice(b.LINUX_SNAPSHOT.indexOf('],"connections":['))}`;
  for (const tool of ['awk', 'sed', 'tr']) fs.symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), path.join(dir, tool));
  const seen = () => b.parseSnapshot(execFileSync('/bin/sh', ['-c', part], { encoding: 'utf8', env: { PATH: dir } })).connections;
  assert.deepEqual(seen(), [], 'neither of them: none, and no error');
  const says = (name, text) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nwhile IFS= read -r l; do echo "$l"; done <<'E'\n${text}\nE\n`, { mode: 0o755 });
  says('netstat', `Active Internet connections (servers and established)
Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      301/sshd
tcp        0      1 10.0.2.15:41000         203.0.113.7:4444        SYN_SENT    412/sample x
tcp        0      0 127.0.0.1:5000          127.0.0.1:41002         ESTABLISHED -
tcp        0      0 :::22                   :::*                    LISTEN      301/sshd
tcp        0      0 ::1:5000                ::1:41003               ESTABLISHED -
tcp        0      0 fec0::15:41004          2001:db8::7:443         ESTABLISHED -`);
  const both = [{ remote: '203.0.113.7', port: 4444, state: 'SYN_SENT', pid: 412 }, { remote: '2001:db8::7', port: 443, state: 'ESTABLISHED', pid: 0 }];
  assert.deepEqual(seen(), both);
  says('ss', `LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=301,fd=3))
SYN-SENT 0 1 10.0.2.15:41000 203.0.113.7:4444 users:(("sample",pid=412,fd=3))
ESTAB 0 0 [::1]:5000 [::1]:41003`);
  assert.deepEqual(seen(), [{ ...both[0], state: 'SYN-SENT' }]);
});

test('behaviour report: the Linux scripts run and print what the parser reads', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const b = await import('../src/behaviour.js');
  const { execFileSync } = await import('node:child_process');
  const snap = b.parseSnapshot(execFileSync('/bin/sh', ['-c', b.LINUX_SNAPSHOT, 'sh'], { encoding: 'utf8' }));
  // checked right away: looking through a full drive, below, can take minutes
  assert.ok(snap.now && Math.abs(Date.parse(snap.now) - Date.now()) < 60e3, 'the snapshot says when it was');
  // the script's parent (here this test, in a check the guest agent) and what it runs are left out
  assert.ok(snap && snap.processes.length > 0);
  assert.equal(snap.agent, process.pid);
  assert.ok(!snap.processes.some((p) => p.pid === process.pid), "the agent's own work isn't listed");
  assert.ok(snap.processes.some((p) => p.pid === process.ppid), 'everything else is');
  const dir = fs.mkdtempSync('/tmp/vmm-beh-');
  const files = b.parseFiles(execFileSync('/bin/sh', ['-c', b.LINUX_FILES_SCRIPT, 'sh', path.join(dir, 'sample')], { encoding: 'utf8' }));
  assert.ok(files && Number.isInteger(files.total));
  // Alpine's find knows no -newermt: a file that was dropped there must not go unseen
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('/bin/sh', ['-c', 'command -v find'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'find'), `#!/bin/sh\nfor x; do case "$x" in -newer?t) echo "find: unrecognized: $x" >&2; exit 1;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'dropped.sh'), 'x');
  const script = b.LINUX_FILES_SCRIPT.replace('find /home /root /tmp /var/tmp /etc /usr/local /opt', `find ${dir}`);
  assert.notEqual(script, b.LINUX_FILES_SCRIPT);
  // what the system wrote while it started, before the file came, isn't the file's
  fs.writeFileSync(path.join(dir, 'boot.sh'), 'x');
  const began = Math.floor(Date.now() / 1000) - 30;
  fs.utimesSync(path.join(dir, 'boot.sh'), began - 60, began - 60);
  const listed = (env) => b.parseFiles(execFileSync('/bin/sh', ['-c', script, 'sh', path.join(dir, 'sample'), String(began)], { encoding: 'utf8', env })).files.map((f) => path.basename(f.path));
  const small = listed({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.ok(small.includes('dropped.sh') && !small.includes('boot.sh'), `only the new file is listed: ${small}`);
  assert.ok(listed(process.env).includes('dropped.sh'));
  assert.match(b.windowsFilesScript('C:\\a.exe', '2026-12-22T09:03:10.1234567-08:00'), /\$since = \[datetime\]::Parse\(/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('behaviour report: what the VM tried to reach on the fake internet', async () => {
  const b = await import('../src/behaviour.js');
  const fc = await import('../src/filecheck.js');
  const log = [
    'K fakenet IN=ens3 OUT= MAC=52:54:00 SRC=10.66.0.57 DST=203.0.113.9 LEN=52 TTL=128 PROTO=TCP SPT=49801 DPT=443 WINDOW=64240 SYN',
    'K fakenet IN=ens3 OUT= MAC=52:54:00 SRC=10.66.0.57 DST=203.0.113.9 LEN=52 TTL=128 PROTO=TCP SPT=49802 DPT=443 WINDOW=64240 SYN',
    'K fakenet IN=ens3 OUT= MAC=52:54:00 SRC=10.66.0.57 DST=10.66.0.1 LEN=60 PROTO=UDP SPT=5353 DPT=53',
    'D query[A] C2.Example.com from 10.66.0.57',
    'D query[AAAA] c2.example.com from 10.66.0.57',
    'K something else',
  ].join('\n');
  const f = b.parseFakenet(log);
  assert.deepEqual(f.connections, [{ remote: '203.0.113.9', port: 443, proto: 'TCP', count: 2 }]);
  assert.deepEqual(f.dns, ['c2.example.com']);
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  b.addSample(w, { processes: [], autoruns: [], connections: [], dns: [] });
  const text = b.buildReport(w, { fakenet: f }).flags.map((x) => x.text).join('\n');
  assert.match(text, /Reached the fake internet: 203\.0\.113\.9 port 443 \(TCP, 2 times\)/);
  assert.match(text, /on the fake internet: c2\.example\.com/);
  assert.match(b.FAKENET_LOG_SCRIPT, /\*\[!0-9\.\]\*\) exit 2/, 'only a number and an address reach journalctl');
  const spec = { id: 'tpl12345', os: 'windows', engine: 'qemu' };
  assert.equal(fc.validateRequest({ template: { id: 'tpl12345', spec }, network: 'fakenet', fakenetHelper: 'abcd1234' }).fakenetHelper, 'abcd1234');
  assert.equal(fc.validateRequest({ template: { id: 'tpl12345', spec }, network: 'fakenet', fakenetHelper: '../x' }).fakenetHelper, null);
  assert.equal(fc.validateRequest({ template: { id: 'tpl12345', spec }, network: 'none', fakenetHelper: 'abcd1234' }).fakenetHelper, null);
});

test("behaviour report: Microsoft's own per-user apps aren't flagged, a copied program is", async () => {
  const b = await import('../src/behaviour.js');
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  b.addSample(w, { processes: [
    { pid: 10, name: 'OneDrive.exe', path: 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe', parent: 1 },
    { pid: 11, name: 'stackmini-test.exe', path: 'C:\\Users\\Public\\Documents\\stackmini-test.exe', parent: 1 },
    { pid: 12, name: 'stackmini-test', path: '/tmp/stackmini-test', parent: 1 },
  ], autoruns: [], connections: [], dns: [] });
  const text = b.buildReport(w, {}).flags.map((f) => f.text).join('\n');
  assert.doesNotMatch(text, /OneDrive/);
  assert.match(text, /outside the system folders: C:\\Users\\Public\\Documents\\stackmini-test\.exe/);
  assert.match(text, /outside the system folders: \/tmp\/stackmini-test/);
});

test("behaviour report: Defender's own scan driver service isn't a new autostart", async () => {
  const b = await import('../src/behaviour.js');
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  b.addSample(w, { processes: [], autoruns: [
    'Service : MpKsl4a1b2c3d = \\??\\C:\\ProgramData\\Microsoft\\Windows Defender\\Definition Updates\\{0A1B}\\MpKslDrv.sys',
    'Service : evil = C:\\Users\\Public\\evil.exe',
    'Run key HKEY_USERS\\S-1-5-18\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run : x = C:\\Users\\Public\\x.exe C:\\ProgramData\\Microsoft\\Windows Defender\\Definition Updates\\{0A1B}\\MpKslDrv.sys',
    'Service : MpKslfake = C:\\Users\\Public\\MpKslDrv.sys',
  ], connections: [], dns: [] });
  const rep = b.buildReport(w, {});
  assert.equal(rep.autoruns.length, 3, 'only the real driver entry is left out, not ones that just name the folder or the driver');
  assert.ok(rep.autoruns.every((a) => !a.startsWith('Service : MpKsl4a1b2c3d')));
});

test('behaviour report: fixes from the first Windows test-file run', async () => {
  const b = await import('../src/behaviour.js');
  // a .bat runs as cmd.exe: its command line names the file
  const sample = 'C:\\Users\\Public\\Downloads\\sample-1234abcd.bat';
  const snap = b.parseSnapshot(JSON.stringify({ agent: 700, processes: [
    { pid: 700, name: 'qemu-ga.exe', path: 'C:\\Program Files\\Qemu-ga\\qemu-ga.exe', parent: 600 },
    { pid: 701, name: 'powershell.exe', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', parent: 700 },
    { pid: 702, name: 'conhost.exe', path: 'C:\\Windows\\System32\\conhost.exe', parent: 701 },
    { pid: 800, name: 'cmd.exe', path: 'C:\\Windows\\System32\\cmd.exe', parent: 650, cmd: `C:\\Windows\\system32\\cmd.exe /c ""${sample}""` },
  ], autoruns: [], connections: [], dns: [] }));
  assert.deepEqual(snap.processes.map((p) => p.pid), [800], "the snapshot's own PowerShell and conhost are left out");
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  b.addSample(w, snap);
  assert.equal(b.buildReport(w, { sample }).sampleRan, true);
  const win = b.WINDOWS_SNAPSHOT;
  assert.match(win, /PSChildName -ne '\.DEFAULT'/, '.DEFAULT is the same hive as S-1-5-18: one Run key, one flag');
  const files = b.windowsFilesScript(sample);
  assert.match(files, /CreationTime -ge \$since/, 'copy keeps the old modified time; the creation time is new');
  assert.match(files, /Sort-Object FullName -Unique/, 'a folder inside another is listed once');
  assert.match(b.LINUX_FILES_SCRIPT, /-newerct/);
  // PowerShell's own PSPath and the like are left out by asking the key, not by their name: an entry can be called PSUpdate
  assert.match(win, /GetValueNames\(\)/);
  assert.doesNotMatch(win, /'PS\*'/);
  assert.match(win, /WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunOnce'/, 'what a 32-bit program writes there');
  assert.match(win, /-LiteralPath \$d -File -Force/, 'a hidden file in the Startup folder starts too');
});

test('behaviour report: programs from Windows\' start log, and program files hidden in Microsoft folders', async () => {
  const b = await import('../src/behaviour.js');
  const sample = 'C:\\Users\\Public\\Downloads\\sample-1234abcd.bat';
  const before = b.parseSnapshot(JSON.stringify({ now: '2026-12-22T09:03:10.1234567-08:00', agent: 700, processes: [
    { pid: 700, name: 'qemu-ga.exe', path: 'C:\\Program Files\\Qemu-ga\\qemu-ga.exe', parent: 600 },
  ], autoruns: [], connections: [], dns: [] }));
  assert.equal(before.now, '2026-12-22T09:03:10.1234567-08:00');
  const w = b.newWatch(before);
  // what the start log said: the agent's PowerShell that opened the file, the cmd.exe running it
  // (named in its command line), what that started and ended before any sample, and a later snapshot's own PowerShell
  const started = b.parseStarted(JSON.stringify({ ok: true, started: [
    { pid: 710, parent: 700, path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'powershell.exe -EncodedCommand AAAA' },
    { pid: 720, parent: 710, path: 'C:\\Windows\\System32\\cmd.exe', cmd: `cmd.exe /c start "" "${sample}"` },
    { pid: 730, parent: 720, path: 'C:\\Windows\\System32\\nslookup.exe', cmd: 'nslookup stackmini-test.example' },
    { pid: 740, parent: 720, path: 'C:\\Users\\Public\\Documents\\dropper.exe', cmd: 'dropper.exe' },
    { pid: 750, parent: 700, path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'powershell.exe -EncodedCommand BBBB' },
  ] }));
  b.addStarted(w, started, sample);
  const rep = b.buildReport(w, { sample });
  assert.deepEqual(rep.processes.map((p) => p.pid).sort(), [720, 730, 740], "the agent's own PowerShell is left out, the file's chain isn't");
  assert.equal(rep.sampleRan, true);
  assert.match(rep.flags.map((f) => f.text).join('\n'), /outside the system folders: C:\\Users\\Public\\Documents\\dropper\.exe/);
  assert.equal(b.parseStarted('{"ok":false}'), null, "no start log: say so, don't pretend nothing started");
  assert.deepEqual(b.parseStarted('{"ok":true,"started":[]}'), []);
  const ps = b.windowsStartedScript(before.now);
  assert.doesNotMatch(ps, /2026-12-22/, 'the time arrives base64-encoded');
  assert.match(b.WINDOWS_AUDIT_ON, /0CCE922B-69AE-11D9-BED3-505054503030/);
  assert.equal(b.parseSnapshot(JSON.stringify({ now: '$(evil)', processes: [] })).now, null);
  assert.match(b.windowsFilesScript(sample), /-like 'C:\\Users\\\*' -and \$_\.Name -match \$prog/, 'a program file in a user\'s Microsoft folder still counts');
});

test("behaviour report: every command's helper under the guest agent is the check's own", async () => {
  const b = await import('../src/behaviour.js');
  assert.match(b.WINDOWS_SNAPSHOT, /Win32_Service[\s\S]*'QEMU-GA'[\s\S]*\.ProcessId/, "the agent is the service's process, not the snapshot's parent");
  const sample = 'C:\\Users\\Public\\Downloads\\sample-1234abcd.bat';
  const helper = 'C:\\qga\\Qemu-ga\\gspawn-win64-helper.exe';
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const before = b.parseSnapshot(JSON.stringify({ now: '2026-12-22T09:36:00Z', agent: 3092, processes: [], autoruns: [], connections: [], dns: [] }));
  const w = b.newWatch(before);
  const started = [];
  // ten commands from the check: a helper per command, its PowerShell and conhost
  for (let i = 0; i < 10; i++) {
    started.push({ pid: 5000 + i * 10, parent: 3092, path: helper, cmd: helper });
    started.push({ pid: 5001 + i * 10, parent: 5000 + i * 10, path: ps, cmd: 'powershell.exe -EncodedCommand AAAA' });
    started.push({ pid: 5002 + i * 10, parent: 5001 + i * 10, path: 'C:\\Windows\\System32\\conhost.exe', cmd: 'conhost.exe 0xffffffff' });
  }
  // the opener's PowerShell (5011) started the file: everything from there on is the file's
  started.push({ pid: 4700, parent: 5011, path: 'C:\\Windows\\System32\\cmd.exe', cmd: `cmd.exe /c start "" "${sample}"` });
  started.push({ pid: 4764, parent: 4700, path: 'C:\\Windows\\System32\\cmd.exe', cmd: `C:\\Windows\\system32\\cmd.exe /c ""${sample}""` });
  started.push({ pid: 4800, parent: 4764, path: 'C:\\Windows\\System32\\nslookup.exe', cmd: 'nslookup stackmini-test.example' });
  b.addStarted(w, b.parseStarted(JSON.stringify({ ok: true, started })), sample);
  const rep = b.buildReport(w, { sample });
  assert.deepEqual(rep.processes.map((p) => p.pid).sort(), [4700, 4764, 4800]);
  assert.ok(!rep.flags.some((f) => /gspawn/.test(f.text)), "the agent's helpers aren't flagged");
});

test("behaviour report: the snapshot's own PowerShell after its helper ended, and reused pids", async () => {
  const b = await import('../src/behaviour.js');
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  // the helper (1192) that started this snapshot's PowerShell has ended: only "self" ties it to the check
  const snap = b.parseSnapshot(JSON.stringify({ agent: 3092, self: 1200, processes: [
    { pid: 1200, name: 'powershell.exe', path: ps, parent: 1192, cmd: 'powershell.exe -EncodedCommand AAAA' },
    { pid: 1210, name: 'conhost.exe', path: 'C:\\Windows\\System32\\conhost.exe', parent: 1200, cmd: 'conhost.exe 0xffffffff' },
    { pid: 1300, name: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe', parent: 900, cmd: 'notepad.exe' },
  ], autoruns: [], connections: [], dns: [] }));
  assert.deepEqual(snap.processes.map((p) => p.pid), [1300]);
  assert.match(b.WINDOWS_SNAPSHOT, /self = \$PID/);
  assert.match(b.windowsStartedScript('2026-12-22T13:00:00Z'), /Sort-Object RecordId/, 'the start log is read in order');

  // pid 2336 is first one of the check's helpers, then (reused) the file's own program
  const sample = 'C:\\Users\\Public\\Downloads\\sample-1234abcd.exe';
  const w = b.newWatch(b.parseSnapshot(JSON.stringify({ now: '2026-12-22T13:00:00Z', agent: 3092, processes: [], autoruns: [], connections: [], dns: [] })));
  // a sample caught one of the check's PowerShells, whose helper had ended
  b.addSample(w, b.parseSnapshot(JSON.stringify({ agent: 3092, self: 9999, processes: [
    { pid: 2400, name: 'powershell.exe', path: ps, parent: 2336, cmd: 'powershell.exe -EncodedCommand BBBB' },
  ], autoruns: [], connections: [], dns: [] })));
  b.addStarted(w, b.parseStarted(JSON.stringify({ ok: true, started: [
    { pid: 2336, parent: 3092, path: 'C:\\qga\\gspawn-win64-helper.exe', cmd: 'gspawn-win64-helper.exe' },
    { pid: 2400, parent: 2336, path: ps, cmd: 'powershell.exe -EncodedCommand BBBB' },
    { pid: 4000, parent: 700, path: 'C:\\Windows\\System32\\cmd.exe', cmd: `cmd.exe /c start "" "${sample}"` },
    { pid: 2336, parent: 4000, path: sample, cmd: sample },
    { pid: 2500, parent: 2336, path: 'C:\\Users\\Public\\dropped.exe', cmd: 'dropped.exe' },
  ] })), sample);
  const rep = b.buildReport(w, { sample });
  assert.deepEqual(rep.processes.map((p) => p.pid).sort(), [2336, 2500, 4000], "a reused pid doesn't hide the file's program or what it starts; the check's own PowerShell is gone");
  assert.match(rep.flags.map((f) => f.text).join('\n'), /dropped\.exe/);
});

test("behaviour report: the console window of the snapshot's ended helper is the check's own", async () => {
  const b = await import('../src/behaviour.js');
  assert.match(b.WINDOWS_SNAPSHOT, /\$r\.selfParent = /);
  const snap = b.parseSnapshot(JSON.stringify({ agent: 3092, self: 1200, selfParent: 1192, processes: [
    { pid: 1200, name: 'powershell.exe', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', parent: 1192, cmd: 'powershell.exe -EncodedCommand AAAA' },
    { pid: 1195, name: 'conhost.exe', path: 'C:\\Windows\\System32\\conhost.exe', parent: 1192, cmd: 'conhost.exe 0xffffffff -ForceV1' },
    { pid: 1300, name: 'notepad.exe', path: 'C:\\Windows\\System32\\notepad.exe', parent: 900, cmd: 'notepad.exe' },
  ], autoruns: [], connections: [], dns: [] }));
  assert.deepEqual(snap.processes.map((p) => p.pid), [1300]);
});

test("behaviour report: a reused pid of the snapshot's helper doesn't hide another program's children", async () => {
  const b = await import('../src/behaviour.js');
  const snap = b.parseSnapshot(JSON.stringify({ agent: 3092, self: 1200, selfParent: 1192, processes: [
    { pid: 1192, name: 'dropper.exe', path: 'C:\\Users\\Public\\dropper.exe', parent: 4764, cmd: 'dropper.exe' },
    { pid: 1199, name: 'payload.exe', path: 'C:\\Users\\Public\\payload.exe', parent: 1192, cmd: 'payload.exe' },
  ], autoruns: [], connections: [], dns: [] }));
  assert.deepEqual(snap.processes.map((p) => p.pid), [1192, 1199]);
});

test('behaviour report: Windows "Recent items" shortcuts are not dropped program files', async () => {
  const b = await import('../src/behaviour.js');
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  const files = { total: 2, files: [
    { path: 'C:\\Users\\tester\\AppData\\Roaming\\Microsoft\\Windows\\Recent\\sample.lnk', size: 1 },
    { path: 'C:\\Users\\tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk', size: 1 },
  ] };
  const rep = b.buildReport(w, { sample: 'C:\\x.exe', files, defender: { checked: true, detections: [] } });
  const flag = rep.flags.find((f) => /program file/.test(f.text));
  assert.ok(flag, 'a real shortcut still counts');
  assert.match(flag.text, /It wrote 1 program file: .*Startup\\x\.lnk$/);
});

const NPP = 'C:\\Users\\tester\\Downloads\\npp-Installer.exe';
async function reportOf({ started = [], files = [], ...rest }) {
  const b = await import('../src/behaviour.js');
  const w = b.newWatch(b.parseSnapshot(JSON.stringify({ agent: 50, processes: [{ pid: 50, name: 'qemu-ga.exe', path: 'C:\\Program Files\\Qemu-ga\\qemu-ga.exe' }], autoruns: [] })));
  b.addStarted(w, b.parseStarted(JSON.stringify({ ok: true, started })), NPP);
  return b.buildReport(w, { sample: NPP, files: b.parseFiles(JSON.stringify({ total: files.length, files })), defender: { checked: true, realtime: true, detections: [] }, ...rest });
}

test("behaviour report: Windows' own programs aren't flagged when Windows writes their path with a prefix", async () => {
  const rep = await reportOf({ started: [{ pid: 9, parent: 8, path: '\\\\?\\C:\\WINDOWS\\system32\\wbem\\WMIADAP.EXE', cmd: 'wmiadap.exe /F /T /R' }] });
  assert.deepEqual([rep.verdict, rep.flags], ['clean', []]);
  const bad = await reportOf({ started: [{ pid: 9, parent: 8, path: '\\\\?\\C:\\Users\\tester\\AppData\\Roaming\\x.exe', cmd: '' }, { pid: 10, parent: 8, path: 'C:\\Windows\\Temp\\y.exe', cmd: '' }] });
  assert.equal(bad.flags.filter((f) => /ran from outside/.test(f.text)).length, 2, 'the prefix hides nothing, and Windows\\Temp is not a system folder');
});

test('behaviour report: what an ordinary installer does is a note, not a red flag', async () => {
  const rep = await reportOf({
    started: [{ pid: 9, parent: 8, path: NPP, cmd: `"${NPP}"`, admin: true }, { pid: 10, parent: 9, path: 'C:\\Program Files\\Notepad++\\notepad++.exe', cmd: '' }],
    files: [
      { path: 'C:\\Program Files\\Notepad++\\notepad++.exe', size: 1 }, { path: 'C:\\Program Files\\Notepad++\\SciLexer.dll', size: 1 },
      { path: 'C:\\Users\\Public\\Desktop\\Notepad++.lnk', size: 1, target: 'C:\\Program Files\\Notepad++\\notepad++.exe', args: '' },
      { path: 'C:\\Users\\tester\\AppData\\Local\\Temp\\nsa1B2.tmp\\System.dll', size: 1 },
    ],
  });
  assert.deepEqual([rep.verdict, rep.flags], ['clean', []]);
  assert.match(rep.notes.join('\n'), /administrator rights and got them\nIt installed 2 program files in C:\\Program Files\\Notepad\+\+\\\nIt made 1 shortcut .*\nIt unpacked 1 installer helper/);
});

test('behaviour report: malware that uses an installer or administrator rights is still flagged', async () => {
  const temp = 'C:\\Users\\tester\\AppData\\Local\\Temp\\';
  for (const file of [
    { path: `${temp}nsa1B2.tmp\\payload.exe` },
    { path: `${temp}System.dll` },
    { path: 'C:\\Windows\\System32\\evil.dll' },
    { path: 'C:\\Windows\\System32\\drivers\\evil.sys' },
    { path: 'C:\\Program Files\\evil.exe' },
    { path: 'C:\\Users\\Public\\Desktop\\Browser.lnk', target: 'C:\\Windows\\System32\\cmd.exe', args: '/c x' },
    { path: 'C:\\Users\\Public\\Desktop\\Browser.lnk', target: 'C:\\Program Files\\App\\app.exe', args: '--load-extension=x' },
    { path: 'C:\\Users\\tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.lnk', target: 'C:\\Program Files\\App\\app.exe' },
  ]) assert.equal((await reportOf({ files: [file] })).verdict, 'suspicious', file.path);
  for (const path of [`${temp}nsa1B2.tmp\\payload.exe`, `${temp}is-AB12C.tmp\\payload.tmp`]) assert.equal((await reportOf({ started: [{ pid: 9, parent: 8, path, cmd: '' }] })).verdict, 'suspicious', path);
  assert.equal((await reportOf({ started: [{ pid: 9, parent: 8, path: `${temp}is-AB12C.tmp\\npp-Installer.tmp`, cmd: '' }] })).verdict, 'clean', "Inno Setup's own second program");
  const off = await reportOf({ defenderWasOn: true, defender: { checked: true, realtime: false, detections: [] } });
  assert.match(off.flags[0].text, /protection was turned off/);
});

test('behaviour: the report so far leaves the watch as it was, and says when each flag was first seen', async () => {
  const b = await import('../src/behaviour.js');
  const sample = 'C:\\Users\\pat\\Downloads\\Setup.exe';
  const w = b.newWatch({ agent: 5, processes: [], autoruns: [], connections: [], dns: [] });
  const started = b.parseStarted(JSON.stringify({ ok: true, started: [
    { rec: 71, pid: 20, parent: 4, path: sample, cmd: sample },
    { rec: 72, pid: 21, parent: 20, path: 'C:\\Users\\Public\\x.exe', cmd: 'x' },
  ] }));
  assert.equal(started.at(-1).rec, 72);
  const seen = new Map();
  const one = b.stampFlags(b.liveReport(w, started, { sample }), seen, 12.4);
  assert.deepEqual(one.processes.map((p) => [p.name, p.sample, 'rec' in p]), [['Setup.exe', true, false], ['x.exe', false, false]]);
  assert.deepEqual(one.flags.map((f) => f.at), [12]);
  assert.equal(w.processes.size, 0, 'the watch is only copied');
  assert.equal(b.stampFlags(b.liveReport(w, started, { sample }), seen, 40).flags[0].at, 12, 'the first time counts');
  assert.match(b.windowsStartedScript('2026-12-22T13:00:00Z', 72), /EventRecordID > 72\)/);
  for (const bad of [undefined, 0, -1, 1.5, '1; calc']) assert.doesNotMatch(b.windowsStartedScript('2026-12-22T13:00:00Z', bad), /FilterXPath/);
});

test('behaviour: a file that shuts the VM down or clears the log keeps the red flags seen before', async () => {
  const b = await import('../src/behaviour.js');
  const sample = 'C:\\Users\\Public\\Downloads\\a.exe';
  const watch = () => b.newWatch({ agent: 5, processes: [], autoruns: [], connections: [], dns: [] });
  const p = (rec, path, parent) => ({ rec, pid: 100 + rec, parent, name: path.split('\\').pop(), path, cmd: '' });
  const drop = 'C:\\Users\\demo\\AppData\\Roaming\\x.exe';
  const look = { started: [p(1, sample, 9), p(2, drop, 101)], files: { total: 1, files: [{ path: drop, size: 5 }] }, fakenet: { dns: ['c2.example'], connections: [] }, lookups: [{ name: 'c2.example', pid: 102 }] };
  const texts = (rep) => rep.flags.map((f) => f.text).join('\n');
  const off = b.finalReport(watch(), look, { sample });
  assert.equal(off.verdict, 'suspicious');
  assert.equal(off.sampleRan, true);
  for (const re of [/ran from outside.*x\.exe/, /wrote 1 program file/, /Looked up 1 name on the fake internet: c2/]) assert.match(texts(off), re);
  // the last reading worked, but only has what came after the log was cleared
  const cleared = b.finalReport(watch(), look, { sample, started: [p(3, 'C:\\Windows\\System32\\whoami.exe', 102)], files: { total: 0, files: [] }, fakenet: { dns: [], connections: [] }, lookups: [] });
  assert.deepEqual(cleared.processes.map((x) => x.name), ['a.exe', 'x.exe', 'whoami.exe']);
  assert.match(texts(cleared), /ran from outside/);
  // nothing was logged (Linux): not the same as a log that says nothing started
  const none = watch();
  b.finalReport(none, { started: [], files: null, fakenet: undefined, lookups: [] }, { sample });
  assert.equal(none.startLog, undefined);
});

test('behaviour: a program is not hidden behind hundreds of others, or of other files', async (t) => {
  const b = await import('../src/behaviour.js');
  const w = b.newWatch({ processes: [], autoruns: [], connections: [], dns: [] });
  const processes = Array.from({ length: 300 }, (_, i) => ({ pid: 10 + i, parent: 1, name: 'cmd.exe', path: 'C:\\Windows\\System32\\cmd.exe', cmd: '' }));
  processes.push({ pid: 999, parent: 1, name: 'x.exe', path: 'C:\\Users\\demo\\x.exe', cmd: '' });
  b.addSample(w, { processes, autoruns: [], connections: [], dns: [] });
  assert.match(b.buildReport(w, { sample: 'C:\\a.exe' }).flags.map((f) => f.text).join('\n'), /demo\\x\.exe/);
  assert.match(b.windowsFilesScript('C:\\a.exe'), /Sort-Object [^|]*-notmatch \$prog[^|]*\| Select-Object -First 200/);
  if (process.platform !== 'linux') return t.diagnostic('the Linux script is tried on Linux only');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-many-'));
  for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(dir, `${i}.txt`), '');
  fs.writeFileSync(path.join(dir, 'dropped.sh'), 'x');
  fs.writeFileSync(path.join(dir, 'miner'), 'x', { mode: 0o755 });
  const script = b.LINUX_FILES_SCRIPT.replace('find /home /root /tmp /var/tmp /etc /usr/local /opt', `find ${dir}`);
  const res = b.parseFiles(execFileSync('/bin/sh', ['-c', script, 'sh', path.join(dir, 'sample'), String(Math.floor(Date.now() / 1000) - 30)], { encoding: 'utf8' }));
  assert.deepEqual([res.total, res.files.length, res.files.slice(0, 2).map((f) => path.basename(f.path))], [1502, 200, ['miner', 'dropped.sh']]);
  const flags = b.buildReport(b.newWatch(null), { sample: '/home/dev/a', files: res }).flags.map((f) => f.text);
  assert.match(flags.join('\n'), /wrote 2 program files: .*miner, .*dropped\.sh/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("behaviour: on the fake internet, Windows' own traffic is no red flag, and the file's is", async () => {
  const b = await import('../src/behaviour.js');
  const w = () => b.newWatch({ agent: 5, processes: [], autoruns: [], connections: [], dns: [] });
  const quiet = { dns: ['www.msftconnecttest.com', 'windows.msn.com', 'settings-win.data.microsoft.com', '1.0.66.10.in-addr.arpa'], connections: [
    { remote: '10.66.0.1', port: 443, proto: 'TCP', count: 40 }, { remote: '10.66.0.1', port: 0, proto: 'ICMP', count: 1 }, { remote: '10.66.0.255', port: 137, proto: 'UDP', count: 1 }, { remote: '239.255.255.250', port: 1900, proto: 'UDP', count: 2 }] };
  const calm = w();
  b.addSample(calm, { processes: [], autoruns: [], dns: [], connections: [{ remote: '10.66.0.1', port: 443, state: 'TimeWait', pid: 0 }] });
  const rep = b.buildReport(calm, { sample: 'C:\\a.exe', fakenet: quiet });
  assert.deepEqual([rep.verdict, rep.flags], ['clean', []]);
  assert.equal(rep.windowsOwn.length, 4, 'still listed');
  // a name of its own, an address it knew, an odd port, and the file's own process
  const busy = w();
  b.addSample(busy, { processes: [{ pid: 9, parent: 4, name: 'a.exe', path: 'C:\\a.exe', cmd: '' }, { pid: 10, parent: 9, name: 'curl.exe', path: 'C:\\Windows\\System32\\curl.exe', cmd: '' }],
    autoruns: [], dns: [], connections: [{ remote: '10.66.0.1', port: 443, state: 'Established', pid: 10 }] });
  const text = b.buildReport(busy, { sample: 'C:\\a.exe', fakenet: { dns: ['c2.example', 'evilmsftconnecttest.com', 'windows.msn.com.evil.example', 'x.data.microsoft.com.evil.example', 'www.bing.com'], connections: [
    { remote: '10.66.0.1', port: 4444, proto: 'TCP', count: 1 }, { remote: '203.0.113.9', port: 443, proto: 'TCP', count: 3 }] } }).flags.map((f) => f.text).join('\n');
  assert.match(text, /Tried to connect to 10\.66\.0\.1 port 443/);
  assert.match(text, /10\.66\.0\.1 port 4444/);
  assert.match(text, /203\.0\.113\.9 port 443/);
  assert.match(text, /Looked up 4 names on the fake internet: c2\.example, evilmsftconnecttest\.com, windows\.msn\.com\.evil\.example, x\.data\.microsoft\.com\.evil\.example$/m);
  // only what came after the file was opened
  assert.deepEqual(b.fakenetSince({ dns: ['a', 'b'], connections: [{ remote: 'x', port: 1, proto: 'TCP', count: 5 }, { remote: 'y', port: 1, proto: 'TCP', count: 1 }] },
    { dns: ['a'], connections: [{ remote: 'x', port: 1, proto: 'TCP', count: 2 }, { remote: 'y', port: 1, proto: 'TCP', count: 1 }] }),
  { dns: ['b'], connections: [{ remote: 'x', port: 1, proto: 'TCP', count: 3 }] });
  // a flag whose count grows keeps the time it was first seen
  const seen = new Map();
  b.stampFlags({ flags: [{ text: 'Reached the fake internet: 1.2.3.4 port 1 (TCP)' }, { text: 'Looked up 1 name: a' }] }, seen, 5);
  assert.deepEqual(b.stampFlags({ flags: [{ text: 'Reached the fake internet: 1.2.3.4 port 1 (TCP, 9 times)' }, { text: 'Looked up 2 names: a, b' }] }, seen, 50).flags.map((f) => f.at), [5, 5]);
});

test("behaviour: the fake internet's log is this VM's only, from the helper's own time", async () => {
  const b = await import('../src/behaviour.js');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-log-'));
  fs.writeFileSync(path.join(dir, 'journalctl'), `#!/bin/sh
case "$*" in
  *dnsmasq*) printf 'query[A] mine.example from 10.66.0.5\\nquery[A] other.example from 10.66.0.57\\nquery[A] odd.example from 10.66.045\\n';;
  *) printf 'fakenet IN=e SRC=10.66.0.5 DST=203.0.113.9 PROTO=TCP DPT=443\\nfakenet IN=e SRC=10.66.0.57 DST=203.0.113.8 PROTO=TCP DPT=443\\n';;
esac
`, { mode: 0o755 });
  const out = execFileSync('/bin/sh', ['-c', b.FAKENET_LOG_SCRIPT, 'sh', '1700000000', '10.66.0.5'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.deepEqual(b.parseFakenet(out), { connections: [{ remote: '203.0.113.9', port: 443, proto: 'TCP', count: 1 }], dns: ['mine.example'] });
  assert.deepEqual([b.readyClock('1700000000 ok\n'), b.readyClock('restarted\n1700000000 ok\n'), b.readyClock('ok'), b.readyClock(''), b.readyClock(null)], [1700000000, 1700000000, null, null, null]);
  assert.match(b.FAKENET_READY_SCRIPT, /&& echo "\$\(date \+%s\) ok"\n$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('behaviour: a name counts when the file asked for it, not when Windows did', async () => {
  const b = await import('../src/behaviour.js');
  const sys = 'C:\\Windows\\System32\\';
  const w = b.newWatch({ agent: 5, autoruns: [], connections: [], dns: [], processes: [{ pid: 700, parent: 4, name: 'svchost.exe', path: `${sys}svchost.exe`, cmd: '' }] });
  b.addSample(w, { autoruns: [], dns: [], connections: [], processes: [
    { pid: 9, parent: 4, name: 'a.exe', path: 'C:\\a.exe', cmd: '' }, { pid: 10, parent: 9, name: 'curl.exe', path: `${sys}curl.exe`, cmd: '' },
    { pid: 20, parent: 700, name: 'dropped.exe', path: 'C:\\Users\\Public\\dropped.exe', cmd: '' }] });
  const lookups = b.parseLookups(JSON.stringify({ lookups: [
    { pid: 700, name: 'store.example.' }, { pid: 700, name: 'Both.example' }, { pid: 10, name: 'both.example' }, { pid: 20, name: 'dropped.example' }, { pid: 999, name: 'unknown.example' }, { pid: 9, name: 'printer' }, { pid: 9, name: '..localmachine' }] }));
  const rep = b.buildReport(w, { sample: 'C:\\a.exe', lookups, fakenet: { dns: ['store.example', 'both.example', 'raw.example'], connections: [] } });
  const text = rep.flags.map((f) => f.text).join('\n');
  assert.match(text, /Looked up 2 names on the fake internet: both\.example, raw\.example$/m, 'the file asked, or nobody knows who did');
  assert.match(text, /Looked up 2 names: dropped\.example, unknown\.example$/m);
  assert.deepEqual(rep.windowsOwn, ['store.example']);
  assert.deepEqual(rep.lookups.find((l) => l.name === 'both.example').by, ['svchost.exe', 'curl.exe']);
  // with Windows' log of started programs, a process that isn't in it was there before the file
  b.addStarted(w, [], 'C:\\a.exe');
  assert.match(b.buildReport(w, { sample: 'C:\\a.exe', lookups }).flags.map((f) => f.text).join('\n'), /Looked up 2 names: both\.example, dropped\.example$/m);
  assert.deepEqual(b.parseLookups('nothing'), []);
  assert.doesNotMatch(b.windowsLookupsScript("2026-12-22'; calc"), /calc/, 'the time goes in encoded');
});
