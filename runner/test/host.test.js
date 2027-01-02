// The Mac and what is asked of running VMs: load, memory, power, health.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseCpuTime, parseVmStat, parseMeminfo, processStats, hostStats } from '../src/stats.js';

test('ps cpu time parsing (Linux and macOS formats)', () => {
  assert.equal(parseCpuTime('00:01:05'), 65);
  assert.equal(parseCpuTime('1-00:00:01'), 86401);
  assert.equal(parseCpuTime('3:04.50'), 184.5);
  assert.equal(parseCpuTime('3:04,50'), 184.5, 'a Mac set to a language with decimal commas');
});

test('dropped file names are safe on Windows and Linux', async () => {
  const { safeName } = await import('../src/guestagent.js');
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('a:b*c?.txt'), 'a_b_c_.txt');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('trailing. '), 'trailing');
  assert.equal(safeName('..'), 'file');
  assert.equal(safeName('photo été.jpg'), 'photo été.jpg');
  // Linux counts bytes: too long a name is cut, but keeps its ending and whole characters
  assert.equal(safeName(`${'写'.repeat(120)}.pdf`), `${'写'.repeat(78)}.pdf`);
  assert.equal(safeName(`${'a'.repeat(300)}.pdf`), `${'a'.repeat(236)}.pdf`);
  assert.ok(safeName('😀'.repeat(100)).isWellFormed());
});

test('CPU limit: a capped process gets about its share, and is never left stopped', async () => {
  const { spawn } = await import('node:child_process');
  const cl = await import('../src/cpulimit.js');
  const child = spawn(process.execPath, ['-e', 'for(;;){}']);
  try {
    await new Promise((r) => setTimeout(r, 200));
    const r = cl.setCap('cputest1', child.pid, 30);
    assert.equal(r.active, true);
    assert.equal(cl.capOf('cputest1'), 30);
    const cpu = () => { try { return parseFloat(fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(' ').slice(13, 15).reduce((a, b) => a + +b, 0)); } catch { return null; } };
    const a = cpu();
    await new Promise((res) => setTimeout(res, 1500));
    const b = cpu();
    if (a !== null) assert.ok((b - a) / 100 / 1.5 < 0.5, `capped at 30% but used ${((b - a) / 1.5).toFixed(0)}%`);
    cl.release('cputest1');
    assert.equal(cl.capOf('cputest1'), 100);
    assert.notEqual(fs.existsSync(`/proc/${child.pid}/stat`) ? fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(' ')[2] : 'R', 'T');
  } finally {
    child.kill('SIGKILL');
  }
});

test('CPU: a second question right after the first gets the same answer, not 0% or 140%', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => { const until = Date.now() + 40; while (Date.now() < until); }, 80)']);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const ask = async () => ({ vm: (await processStats([child.pid]))[child.pid].cpuPct, host: hostStats().cpuPct });
  try {
    await wait(300);
    assert.equal((await ask()).vm, null, 'nothing to compare with yet');
    await wait(1100);
    const first = await ask();
    assert.ok(first.vm > 15 && first.vm < 90, `about half a CPU, not ${first.vm}%`);
    for (let i = 0; i < 5; i++) {
      await wait(7);
      assert.deepEqual(await ask(), first);
    }
  } finally {
    child.kill();
  }
});

test('host memory is counted like Activity Monitor: cached files are not "used"', () => {
  // captured on a 64 GB Mac mini; Activity Monitor said about 32.5 GB used and 32 GB cached files
  const sample = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    10230.
Pages active:                                1918796.
Pages inactive:                              1919932.
Pages speculative:                               322.
Pages throttled:                                   0.
Pages wired down:                             190502.
Pages purgeable:                               31297.
"Translation faults":                      753759949.
File-backed pages:                           2090693.
Anonymous pages:                             1748357.
Pages stored in compressor:                   250469.
Pages occupied by compressor:                 117497.
`;
  const m = parseVmStat(sample);
  assert.equal(m.appMB, 26829);
  assert.equal(m.wiredMB, 2977);
  assert.equal(m.compressedMB, 1836);
  assert.equal(m.usedMB, 31642);
  assert.equal(m.cachedMB, 33156);
  assert.ok(m.usedMB < 65536 / 2, 'about half the Mac, not "63 of 64 GB"');
  const l = parseMeminfo('MemTotal:       16384000 kB\nMemFree:          512000 kB\nMemAvailable:   12288000 kB\nBuffers:          100000 kB\nCached:          8000000 kB\n');
  assert.equal(l.usedMB, 4000);
  assert.equal(l.cachedMB, 7910);
});

test('RAM on a card: asked from the guest in the background, null without an agent', async () => {
  const { parseGuestMeminfo, parseWindowsMemory, guestMemory } = await import('../src/guestmem.js');
  const meminfo = 'MemTotal:        4096000 kB\nMemFree:          100000 kB\nMemAvailable:    3072000 kB\n';
  assert.equal(parseGuestMeminfo(meminfo), 1000, 'file cache does not count as used');
  assert.equal(parseGuestMeminfo('nonsense'), null);
  assert.equal(parseWindowsMemory('16700000 10556000\r\n'), 6000);
  assert.equal(parseWindowsMemory(''), null);
  assert.equal(parseWindowsMemory('100 200'), null, 'more free than there is');

  const os_ = await import('node:os');
  const net_ = await import('node:net');
  const path_ = await import('node:path');
  // a stand-in for qemu-ga on a unix socket
  const agentFor = async (os, name) => {
    const seen = [];
    let program;
    const answer = ({ execute, arguments: a }) => {
      seen.push(execute);
      if (execute === 'guest-sync') return a.id;
      if (execute === 'guest-get-osinfo') return os === 'windows' ? { id: 'mswindows' } : { id: 'ubuntu' };
      if (execute === 'guest-file-open') return 7;
      if (execute === 'guest-file-read') return { count: meminfo.length, 'buf-b64': Buffer.from(meminfo).toString('base64'), eof: true };
      if (execute === 'guest-exec') { program = a.path; return { pid: 9 }; }
      // some Linux systems (NixOS) have only sh in /bin
      if (execute === 'guest-exec-status') return { exited: true, exitcode: os === 'linux' && program !== '/bin/sh' ? 127 : 0, 'out-data': Buffer.from('16700000 10556000\r\n').toString('base64') };
      return {};
    };
    const sock = path_.join(os_.tmpdir(), `vmm-${process.pid}-${name}.sock`);
    const server = net_.createServer((c) => {
      let buf = '';
      c.on('error', () => {});
      c.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          c.write(JSON.stringify({ return: answer(JSON.parse(line)) }) + '\n');
        }
      });
    });
    await new Promise((r) => server.listen(sock, r));
    return { sock, seen, close: () => new Promise((r) => server.close(r)) };
  };
  const settle = async (sock, pid) => {
    for (let i = 0; i < 100; i++) {
      const v = guestMemory(sock, pid);
      if (v != null) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    return null;
  };
  for (const [os, want] of [['linux', 1000], ['windows', 6000]]) {
    const g = await agentFor(os, os);
    try {
      assert.equal(guestMemory(g.sock, 1), null, 'the first call does not wait for the guest');
      assert.equal(await settle(g.sock, 1), want);
      const asked = g.seen.length;
      assert.equal(guestMemory(g.sock, 1), want);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(g.seen.length <= asked + 1, 'not asked again on every poll');
      assert.equal(guestMemory(g.sock, 2), null, 'a restarted VM does not show the old figure');
      assert.equal(await settle(g.sock, 2), want);
      // a live backup asks a Linux guest to write its files to disk first
      const { flushDisks } = await import('../src/guestagent.js');
      const before = g.seen.filter((x) => x === 'guest-exec').length;
      assert.equal(await flushDisks(g.sock), os === 'linux');
      assert.equal(g.seen.filter((x) => x === 'guest-exec').length - before, os === 'linux' ? 1 : 0);
    } finally {
      await g.close();
    }
  }
  assert.equal(guestMemory('/nonexistent/qga.sock', 1), null);
  const { flushDisks, withAgent } = await import('../src/guestagent.js');
  assert.equal(await flushDisks('/nonexistent/qga.sock'), false, 'a backup goes on without an agent');
  // the reason is shown to share-link guests too, so it must not name folders on the Mac
  const stale = path_.join(os_.tmpdir(), `vmm-${process.pid}-stale.sock`);
  fs.writeFileSync(stale, '');
  await assert.rejects(withAgent(stale, () => {}), (e) => e.status === 503 && !e.message.includes(stale));
  fs.rmSync(stale);
});

test('scripts in a Linux VM find its programs, also when the agent has a short PATH', async () => {
  const { exec } = await import('../src/guestagent.js');
  const { guestCommand } = await import('../src/guestrun.js');
  const { spawnSync } = await import('node:child_process');
  const inGuest = { cmd: async (what, a) => {
    if (what === 'guest-exec') { inGuest.r = spawnSync(a.path, a.arg, { env: { PATH: '/nix/store/only/bin' } }); return { pid: 1 }; }
    return { exited: true, exitcode: inGuest.r.status, 'out-data': inGuest.r.stdout.toString('base64') };
  } };
  assert.deepEqual(await exec(inGuest, '/bin/sh', ['-c', 'printf "%s|" "$1" "$2" | cut -d"|" -f1,2', 'sh', 'a b', '$c']), { code: 0, out: 'a b|$c\n', err: '' });
  const { path: file, arg } = guestCommand('linux', 'echo "$PATH" | cut -d: -f1');
  assert.deepEqual([file, spawnSync(file, arg, { env: { PATH: '/nix/store/only/bin' }, encoding: 'utf8' }).stdout], ['/bin/sh', '/nix/store/only/bin\n'], "its own come first");
});

test('a VM whose QEMU died is told apart from one that was turned off', async () => {
  const qemu = await import('../src/qemu.js');
  const { vmDir } = await import('../src/util.js');
  const dir = vmDir('crashvm01');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(qemu.status('crashvm01').crashed, false, 'never started, or QEMU ended properly and removed its pid file');
  fs.writeFileSync(path.join(dir, 'qemu.pid'), String(process.pid));
  assert.equal(qemu.status('crashvm01').crashed, false, 'running');
  fs.writeFileSync(path.join(dir, 'qemu.pid'), '99999999');
  assert.deepEqual([qemu.status('crashvm01').running, qemu.status('crashvm01').crashed], [false, true]);
  fs.rmSync(dir, { recursive: true });
});

test('keeps the Mac awake only while a VM runs, and only when it is on', async () => {
  const { Awake, anyVmRunning } = await import('../src/awake.js');
  const { vmDir } = await import('../src/util.js');
  const dir = fs.mkdtempSync('/tmp/awake-');
  const bin = path.join(dir, 'caffeinate'); // a stand-in for macOS's: writes down its arguments and waits
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${dir}/calls\nexec sleep 30\n`, { mode: 0o755 });
  const calls = () => { try { return fs.readFileSync(`${dir}/calls`, 'utf8').trim().split('\n'); } catch { return []; } };
  let on = false;
  const a = new Awake({ bin, file: `${dir}/awake.json`, running: () => on });
  a.check();
  assert.deepEqual(a.info(), { supported: true, on: true, active: false });
  on = true;
  a.check();
  a.check();
  assert.equal(a.info().active, true);
  const first = a.child;
  first.ref(); // the runner's server keeps the process going; here only this does
  for (let i = 0; i < 50 && !calls().length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls(), [`-s -w ${process.pid}`], 'started once');
  const ended = new Promise((r) => first.once('exit', r));
  assert.equal(a.set(false).active, false);
  await ended;
  assert.equal(new Awake({ bin, file: `${dir}/awake.json` }).on, false, 'remembered');
  assert.equal(a.set(true).active, true);
  const second = a.child;
  second.ref();
  second.kill();
  await new Promise((r) => second.once('exit', r));
  assert.equal(a.info().active, false, 'ended by something else: the next check starts it again');
  a.check();
  on = false;
  a.check();
  assert.equal(a.info().active, false);
  assert.equal(new Awake({ bin: null }).info().supported, false, 'not on Linux');

  assert.equal(anyVmRunning(), false);
  fs.mkdirSync(vmDir('awakevm01'), { recursive: true });
  fs.writeFileSync(path.join(vmDir('awakevm01'), 'tart.pid'), String(process.pid));
  assert.equal(anyVmRunning(), true);
  fs.rmSync(vmDir('awakevm01'), { recursive: true });
  fs.rmSync(dir, { recursive: true });
});

test("a command for a VM: run by the guest's shell as typed, and only its end kept when it's long", async () => {
  const { spawnSync } = await import('node:child_process');
  const { guestCommand, startCommand, commandResult } = await import('../src/guestrun.js');
  // a stand-in for the agent that runs the program here
  const agent = { async cmd(name, { path: file, arg, pid }) {
    if (name === 'guest-exec') { this.r = spawnSync(file, arg); return { pid: 7 }; }
    if (pid !== 7) throw Object.assign(new Error("guest agent: PID 8 does not exist"), { status: 500 });
    return { exited: true, exitcode: this.r.status, 'out-data': this.r.stdout.toString('base64'), 'err-data': this.r.stderr.toString('base64') };
  } };
  const run = async (command) => { const { pid } = await startCommand(agent, { os: 'linux' }, command); return commandResult(agent, pid); };
  assert.deepEqual(await run(`echo "it's \${HOME:+set}"; echo oops >&2; exit 3`), { done: true, code: 3, output: "it's set\noops", truncated: false });
  const long = await run('seq 1 30000');
  assert.deepEqual([long.truncated, long.output.length, long.output.endsWith('30000')], [true, 65536, true]);
  await assert.rejects(commandResult(agent, 8), { status: 404 });
  assert.deepEqual(await commandResult({ cmd: async () => ({ exited: false }) }, 7), { done: false });
  for (const bad of ['', '  ', 'a\0b', 'x'.repeat(4001), 5, undefined]) await assert.rejects(startCommand(agent, { os: 'linux' }, bad), { status: 400 });
  await assert.rejects(startCommand({ cmd: async () => { throw Object.assign(new Error('x'), { status: 501 }); } }, { os: 'linux' }, 'id'), /Fedora/);
  // Windows: the command can't break out of the script, and fits on a command line at its longest
  const win = guestCommand('windows', `'); Remove-Item C:\\ -Recurse; ('`);
  const script = Buffer.from(win.arg.at(-1), 'base64').toString('utf16le');
  assert.ok(!script.includes('Remove-Item'));
  // an error that was shown fails the command; one it silenced or caught, or a program's own error line, doesn't
  assert.match(script, /ErrorRecord\] -and \$_\.FullyQualifiedErrorId -notlike 'NativeCommandError\*'\) \{ \$global:failed = \$true \}; \$_ \}/);
  assert.match(script, /if \(\$global:LASTEXITCODE\) \{ exit \$global:LASTEXITCODE \}\nif \(\$global:failed\) \{ exit 1 \}$/, 'a program that went well before it hides no error');
  assert.doesNotMatch(script, /\$Error\b/, 'that list also has the silenced ones');
  assert.ok(guestCommand('windows', 'é'.repeat(4000)).arg.join(' ').length < 32000);
});

test('a command that restarts the guest agent, as an update can, goes on, and its result is still found', async () => {
  const { spawnSync, spawn } = await import('node:child_process');
  const { startCommand, commandResult } = await import('../src/guestrun.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-apart-'));
  // systemd's part: a scope is its own process group here, and is active while that is there
  fs.writeFileSync(`${dir}/systemd-run`, `#!/bin/sh\nwhile [ "\${1#--}" != "$1" ]; do [ "\${1#--unit=}" = "$1" ] || echo $$ > "${dir}/\${1#--unit=}.scope"; shift; done\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(`${dir}/systemctl`, `#!/bin/sh\nps -o stat= -p "$(cat "${dir}/$3" 2>/dev/null)" 2>/dev/null | grep -qv Z\n`, { mode: 0o755 });
  const here = (arg) => arg.map((x, i) => (i === 1 ? x.replaceAll('/run/systemd/system', dir).replaceAll('/run/stackmini-run-', `${dir}/run-`) : x));
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const agent = { gone: false, async cmd(name, { path: file, arg, pid }) {
    if (name === 'guest-exec' && !this.gone && !this.first) { this.first = spawn(file, here(arg), { env, stdio: ['ignore', 'pipe', 'pipe'] }); return { pid: 7 }; }
    if (name === 'guest-exec') { this.r = spawnSync(file, here(arg), { env }); return { pid: 9 }; }
    if (pid === 9) return { exited: true, exitcode: this.r.status, 'out-data': this.r.stdout.toString('base64') };
    throw Object.assign(new Error('guest agent: PID 7 does not exist'), { status: 500 });
  } };
  try {
    const { pid, apart } = await startCommand(agent, { os: 'linux' }, `echo begun; while [ ! -e ${dir}/go ]; do sleep 0.05; done; echo 'done: 1 upgraded'; exit 3`, { apart: true });
    for (let i = 0; i < 100 && !fs.existsSync(`${dir}/run-${apart}/out`); i++) await new Promise((r) => setTimeout(r, 50));
    agent.first.kill('SIGKILL'); // the agent ends with the shell that waits
    agent.gone = true;
    assert.deepEqual(await commandResult(agent, pid, apart), { done: false });
    fs.writeFileSync(`${dir}/go`, '');
    let r;
    for (let i = 0; i < 100 && !r?.done; i++) { r = await commandResult(agent, pid, apart); await new Promise((ok) => setTimeout(ok, 50)); }
    assert.deepEqual(r, { done: true, code: 3, output: 'begun\ndone: 1 upgraded', truncated: false });
    assert.ok(!fs.existsSync(`${dir}/run-${apart}`), 'nothing of it stays in the VM');
    await assert.rejects(commandResult(agent, pid, apart), { status: 404 }); // and after a restart of the VM
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('space and traffic inside a VM: only real drives and its own network cards', async () => {
  const { parseSpace, parseTraffic, rateOf, guestWatch } = await import('../src/guestwatch.js');
  const GB = 1024 ** 3;
  const drive = (name, mountpoint, type, total, used) => ({ name, mountpoint, type, 'total-bytes': total * GB, 'used-bytes': used * GB, disk: [] });
  const linux = parseSpace([drive('vda2', '/var/snap/firefox/common/host-hunspell', 'ext4', 100, 60), drive('vda2', '/', 'ext4', 100, 60),
    drive('vda1', '/boot/efi', 'vfat', 1, 1), drive('loop3', '/snap/core', 'squashfs', 4, 4), drive('sr0', '/media/cd', 'iso9660', 5, 5),
    drive('vdb1', '/data', 'xfs', 50, 46), { name: 'old', mountpoint: '/old', type: 'ext4' }]);
  assert.deepEqual(linux.map((d) => [d.mount, d.freeBytes / GB, d.low]), [['/data', 4, true], ['/', 40, false]]);
  assert.equal(parseSpace([drive('C', 'C:\\', 'NTFS', 2000, 1850)])[0].low, false, '150 GB is enough, whatever share it is');
  assert.deepEqual(parseSpace(null), []);

  const card = (name, mac, rx, tx) => ({ name, 'hardware-address': mac, statistics: { 'rx-bytes': rx, 'tx-bytes': tx } });
  assert.deepEqual(parseTraffic([card('lo', '00:00:00:00:00:00', 9, 9), card('enp0s2', '52:54:00:AA:00:01', 100, 10), card('br0', '52:54:00:aa:00:01', 90, 9),
    card('enp0s3', '52:54:00:aa:00:02', 1000, 1), card('virbr0', '52:54:00:bb:00:01', 5000, 5000), card('docker0', '02:42:00:00:00:01', 7, 7)]), { rx: 1100, tx: 11 });
  assert.equal(parseTraffic([card('lo', '00:00:00:00:00:00', 9, 9)]), null);
  assert.deepEqual(rateOf({ rx: 0, tx: 0, at: 0 }, { rx: 6000, tx: 600, at: 60_000 }), { rxBps: 100, txBps: 10 });
  assert.equal(rateOf({ rx: 50, tx: 50, at: 0 }, { rx: 1, tx: 1, at: 1000 }), null, 'the VM started again');
  assert.deepEqual(guestWatch('/nonexistent/qga.sock', 1), { space: null, net: null });
});

test('drives are still read when the guest agent cannot tell about its network', async () => {
  const { guestWatch } = await import('../src/guestwatch.js');
  const net_ = await import('node:net');
  const sock = `/tmp/vmm-watch-${process.pid}.sock`;
  const fsinfo = [{ name: 'sda1', mountpoint: '/', type: 'ext4', 'total-bytes': 40 * 1024 ** 3, 'used-bytes': 39 * 1024 ** 3 }];
  const agent = net_.createServer((c) => {
    c.on('error', () => {});
    c.on('data', (d) => {
      const q = JSON.parse(d);
      const answer = { 'guest-sync': () => ({ return: q.arguments.id }), 'guest-get-fsinfo': () => ({ return: fsinfo }) }[q.execute];
      c.write(`${JSON.stringify(answer ? answer() : { error: { class: 'CommandNotFound', desc: 'Command has been disabled' } })}\n`);
    });
  });
  await new Promise((r) => agent.listen(sock, r));
  try {
    let seen = guestWatch(sock, 1);
    for (let i = 0; i < 100 && !seen.space; i++) {
      await new Promise((r) => setTimeout(r, 20));
      seen = guestWatch(sock, 1);
    }
    assert.deepEqual([seen.space?.[0].mount, seen.space?.[0].low, seen.net], ['/', true, null]);
  } finally { await new Promise((r) => agent.close(r)); }
});

test('health check: what counts as an answer', async () => {
  const { checkHealth, checkAgent } = await import('../src/health.js');
  const http_ = await import('node:http');
  const net_ = await import('node:net');
  let status = 200;
  const server = http_.createServer((req, res) => { if (status) { res.writeHead(status, { location: 'http://127.0.0.1:1/' }); res.end(req.url); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const st = { running: true, ip: '127.0.0.1' };
  const web = { kind: 'web', port, path: '/x' };
  for (const [code, ok] of [[200, true], [302, true], [401, true], [404, true], [500, false], [503, false]]) {
    status = code;
    assert.equal((await checkHealth(st, null, web)).ok, ok, `status ${code}`);
  }
  status = 200;
  assert.equal((await checkHealth({ running: true, ip: null }, null, { ...web, port: 9, forward: port })).ok, true, 'NAT: through the forward');
  assert.equal((await checkHealth({ running: true, ip: null }, null, web)).ok, null, 'no address yet');
  assert.equal((await checkHealth({ ...st, paused: true }, null, web)).ok, null);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  const gone = await checkHealth(st, null, web);
  assert.deepEqual([gone.ok, /ECONNREFUSED/.test(gone.why)], [false, true]);
  assert.equal((await checkAgent('/nonexistent/qga.sock')).ok, false);
  const { withAgent } = await import('../src/guestagent.js');
  const sock = `/tmp/vmm-health-${process.pid}.sock`;
  const agent = net_.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => { const q = JSON.parse(d); c.write(`${JSON.stringify({ return: q.execute === 'guest-sync' ? q.arguments.id : {} })}\n`); }); });
  await new Promise((r) => agent.listen(sock, r));
  assert.equal((await checkAgent(sock)).ok, true);
  let free;
  const copy = withAgent(sock, () => new Promise((r) => { free = r; }));
  assert.equal((await checkAgent(sock, 50)).ok, null, 'a file copy uses the agent');
  const waited = checkAgent(sock); // a short reading only delays the answer
  while (!free) await new Promise((r) => setTimeout(r, 5));
  setTimeout(free, 150);
  assert.equal((await waited).ok, true, 'it did not wait for a short use of the agent');
  await copy;
  await new Promise((r) => agent.close(r));
});

test('the power source, as pmset tells it', async () => {
  const { parsePmset } = await import('../src/powersource.js');
  assert.deepEqual(parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t85%; charging; 0:40 remaining present: true\n"), { source: 'mains', percent: 85, present: true });
  assert.deepEqual(parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t9%; discharging; (no estimate) present: true\n"), { source: 'battery', percent: 9, present: true });
  assert.deepEqual(parsePmset("Now drawing from 'UPS Power'\n -Back-UPS ES 700G (id=1234567)\t61%; discharging; 0:21 remaining present: true\n"), { source: 'ups', percent: 61, present: true });
  assert.deepEqual(parsePmset("Now drawing from 'AC Power'\n"), { source: 'mains', percent: null, present: false });
  assert.equal(parsePmset(''), null);
});

test('health check: a VM that another job has is left alone', async () => {
  const { checkVm, resetIfFree } = await import('../src/health.js');
  const { withVm } = await import('../src/vmlock.js');
  const down = () => ({ running: true, ip: '127.0.0.1' });
  const web = { kind: 'web', port: 9, path: '/' };
  const check = () => checkVm('healthvm01', down, null, web);
  assert.equal((await check()).ok, false);
  await withVm('healthvm01', 'taking a snapshot', async () => {
    const r = await check();
    assert.deepEqual([r.ok, r.job], [null, true]);
    assert.match(r.why, /taking a snapshot/);
    await assert.rejects(resetIfFree('healthvm01', () => assert.fail('must not be reset')), (e) => e.status === 409 && /^This VM is busy/.test(e.message));
  });
  // a job that starts while the VM is being asked
  let end;
  let job;
  const r = await checkVm('healthvm01', () => { job = withVm('healthvm01', 'being suspended', () => new Promise((x) => { end = x; })); return down(); }, null, web);
  assert.deepEqual([r.ok, r.job], [null, true]);
  end();
  await job;
  assert.equal((await check()).ok, false);
  assert.equal(await resetIfFree('healthvm01', () => 'reset'), 'reset');
});

test('the log says when the runner stood still, and which question took long', async () => {
  const { timed, watchStalls } = await import('../src/slow.js');
  const said = [];
  const log = (m) => said.push(m);
  const still = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const stop = watchStalls({ everyMs: 20, stallMs: 400, log });
  try {
    await wait(100);
    assert.deepEqual(said, []);
    await timed('GET /api/isos', () => { still(700); return 1; }, { slowMs: 500, log });
    await wait(100);
    assert.equal(said.length, 2);
    assert.match(said[0], /^Slow answer: GET \/api\/isos took 0\.\d s$/);
    assert.match(said[1], /^The runner stood still for 0\.\d s, .*Being answered: nothing; the last was GET \/api\/isos$/);
    // a job may take its time, and a failed question still fails
    await timed('POST /api/x', () => wait(60), { slowMs: 30, log });
    await assert.rejects(timed('GET /api/y', () => { throw new Error('no'); }, { slowMs: 500, log }), /no/);
    assert.equal(said.length, 2);
  } finally {
    stop();
  }
});

test('files in a VM: an error from Windows is shown as text, not as PowerShell\'s XML', async () => {
  const { plainErrors, list } = await import('../src/guestagent.js');
  const xml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Set-Item : Access to &apos;a &amp;lt; b&apos; is denied._x000D__x000A_</S><S S="Error">At line:1_x000D__x000A_</S><S S="Verbose">not this</S></Objs>';
  assert.equal(plainErrors(xml), "Set-Item : Access to 'a &lt; b' is denied.\r\nAt line:1\r\n");
  assert.equal(plainErrors('plain <S S="Error">text</S>'), 'plain <S S="Error">text</S>');
  assert.equal(plainErrors(undefined), '');
  const agent = { async cmd(name) { return name === 'guest-exec' ? { pid: 1 } : { exited: true, exitcode: 1, 'err-data': Buffer.from(xml.replace(/At line:1/, 'Last line')).toString('base64') }; } };
  await assert.rejects(list(agent, { os: 'windows' }, 'C:\\nope'), (e) => e.status === 404 && e.message === 'Last line');
});

test('files in a VM: also listed where find has no -printf (Alpine)', async (t) => {
  const { LIST_SCRIPT, list } = await import('../src/guestagent.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const files = path.join(dir, 'files');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(files, 'a folder'), { recursive: true });
  fs.writeFileSync(path.join(files, '.hidden'), 'x');
  fs.writeFileSync(path.join(files, "it's.txt"), 'x');
  fs.symlinkSync('nowhere', path.join(files, 'link'));
  fs.symlinkSync("it's.txt", path.join(files, 'link to a file'));
  // BusyBox's find refuses -printf; its stat knows -c, which a Mac's doesn't
  fs.writeFileSync(path.join(bin, 'find'), '#!/bin/sh\necho "find: unrecognized: -printf" >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'stat'), '#!/bin/sh\necho "5 1700000000"\n', { mode: 0o755 });
  const ask = (folder) => spawnSync('/bin/sh', ['-c', LIST_SCRIPT, 'sh', folder], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.deepEqual(ask(files).stdout.trim().split('\n').sort(), ['d\t5\t1700000000\ta folder', 'f\t5\t1700000000\t.hidden', "f\t5\t1700000000\tit's.txt", 'l\t5\t1700000000\tlink', 'lf\t5\t1700000000\tlink to a file']);
  // what the console's Files panel gets: a click on a link opens the folder or downloads the file
  const agent = { cmd: async (what) => (what === 'guest-exec' ? { pid: 1 } : { exited: true, exitcode: 0, 'out-data': Buffer.from(ask(files).stdout).toString('base64') }) };
  const { entries } = await list(agent, { os: 'linux' }, files);
  assert.deepEqual(entries.map((x) => [x.name, x.type, !!x.toFile]), [['a folder', 'dir', false], ['.hidden', 'file', false], ["it's.txt", 'file', false], ['link', 'link', false], ['link to a file', 'link', true]]);
  fs.mkdirSync(path.join(dir, 'empty'));
  assert.equal(ask(path.join(dir, 'empty')).stdout, '');
  const none = ask(path.join(dir, 'none'));
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No such folder/);
});

test('bridged VM: its address is the one on the network, not one that its system made up or its containers use', async () => {
  const { agentAddress } = await import('../src/network.js');
  const mac = '52:54:00:ab:0c:0e';
  const card = (name, hw, ...ips) => ({ name, 'hardware-address': hw, 'ip-addresses': ips.map((ip) => ({ 'ip-address-type': ip.includes(':') ? 'ipv6' : 'ipv4', 'ip-address': ip })) });
  const lo = card('lo', '00:00:00:00:00:00', '127.0.0.1');
  const docker = card('docker0', '02:42:00:00:00:01', '172.17.0.1');
  assert.equal(agentAddress([lo, docker, card('eth0', mac, 'fe80::1', '192.168.1.57')], mac), '192.168.1.57');
  assert.equal(agentAddress([lo, card('Ethernet', mac, '169.254.10.20')], mac), null, 'the router has not answered yet');
  assert.equal(agentAddress([lo, { name: 'eth0', 'hardware-address': mac }, card('br0', mac, '192.168.1.58')], mac), '192.168.1.58', 'a bridge in the VM has the address');
  assert.equal(agentAddress([card('Loopback Pseudo-Interface 1', undefined, '127.0.0.1'), card('Ethernet', '52:54:00:00:00:01', '192.168.1.59')], mac), '192.168.1.59');
});
