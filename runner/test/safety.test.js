// Things that must never lose a VM's disk or stop the runner.
import './scratch-data.js';
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureVars } from '../src/qemu-firmware.js';
import { copyWhole } from '../src/durable.js';
import { withVm, busyWith } from '../src/vmlock.js';
import { checkImage, checkIsImage, filesNamedBy } from '../src/imagecheck.js';
import { vmDir, isoDir, dataPath, vmProcessAlive, which } from '../src/util.js';
import { QmpSession } from '../src/qmp.js';
import { argsHash, buildArgs, finishResume, settle, paths, status, stop, resume, checkDiskError } from '../src/qemu.js';

const cleanups = [];
after(() => cleanups.forEach((f) => f()));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('one job at a time per VM; reading jobs can share; a second start waits', async () => {
  let release;
  const moving = withVm('lock0001', 'being moved', () => new Promise((r) => { release = r; }));
  assert.equal(busyWith('lock0001'), 'being moved');
  await assert.rejects(withVm('lock0001', 'starting', () => assert.fail('must not run')), (e) => e.status === 409 && /being moved/.test(e.message));
  assert.equal(await withVm('lock0002', 'starting', () => 'other VM'), 'other VM');
  release();
  await moving;
  assert.equal(busyWith('lock0001'), null);

  let done;
  const backup = withVm('lock0001', 'being backed up', () => new Promise((r) => { done = r; }), { shared: true });
  assert.equal(await withVm('lock0001', 'being cloned', () => 'copied', { shared: true }), 'copied');
  await assert.rejects(withVm('lock0001', 'starting', () => {}, { join: true }), /being backed up/);
  done();
  await backup;

  const order = [];
  const start = (n) => withVm('lock0001', 'starting', async () => { order.push(`${n} in`); await wait(20); order.push(`${n} out`); }, { join: true });
  await Promise.all([start(1), start(2)]);
  assert.deepEqual(order, ['1 in', '1 out', '2 in', '2 out']);
  await assert.rejects(withVm('lock0001', 'starting', () => { throw new Error('no'); }), /no/);
  assert.equal(busyWith('lock0001'), null, 'a failed job lets go too');
});

test('a disk image that reads other files is recognised', () => {
  assert.deepEqual(filesNamedBy({ format: 'qcow2', children: [{ name: 'file', info: { filename: 'a.qcow2' } }] }, 'a.qcow2'), []);
  assert.deepEqual(filesNamedBy({ 'backing-filename': 'x', 'full-backing-filename': '/etc/x' }, 'a.qcow2'), ['/etc/x']);
  assert.deepEqual(filesNamedBy({ 'format-specific': { data: { 'data-file': '/etc/y' } } }, 'a.qcow2'), ['/etc/y']);
  assert.deepEqual(filesNamedBy({ children: [{ name: 'extents.0', info: { filename: '/etc/z' } }] }, 'a.vmdk'), ['/etc/z']);
  assert.deepEqual(filesNamedBy({ 'format-specific': { data: { extents: [{ filename: 'a.vmdk' }, { filename: '/etc/z' }] } } }, 'a.vmdk'), ['/etc/z']);
});

test('a VMDK in several files: its pieces must be in the library, and are not opened one by one', async (t) => {
  const lib = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-lib-')));
  t.after(() => fs.rmSync(lib, { recursive: true, force: true }));
  for (const f of ['big.vmdk', 'big-s001.vmdk', 'big-s002.vmdk']) fs.writeFileSync(path.join(lib, f), '');
  // as qemu-img does: it lists the pieces of the whole disk, and can't open a sparse piece by itself
  const info = path.join(lib, 'info.json');
  const pieces = (...names) => fs.writeFileSync(info, JSON.stringify({ format: 'vmdk', children: names.map((filename, i) => ({ name: `extents.${i}`, info: { filename, format: 'file' } })) }));
  tools(t, { 'qemu-img': `case "$*" in *big.vmdk) cat '${info}';; *) echo "Could not open: Invalid argument" >&2; exit 1;; esac` });
  pieces('big-s001.vmdk', path.join(lib, 'big-s002.vmdk'));
  await checkImage(path.join(lib, 'big.vmdk'), { folder: lib });
  for (const other of ['/etc/hosts', '../secret.vmdk', 'big-s003.vmdk', 'nbd://192.0.2.1/x', 'json:{"driver":"file","filename":"/etc/hosts"}']) {
    pieces('big-s001.vmdk', other);
    await assert.rejects(checkImage(path.join(lib, 'big.vmdk'), { folder: lib }), /isn't a complete disk image/, other);
  }
  fs.symlinkSync('/etc/hosts', path.join(lib, 'big-s004.vmdk'));
  pieces('big-s004.vmdk');
  await assert.rejects(checkImage(path.join(lib, 'big.vmdk'), { folder: lib }), /isn't a complete disk image/, 'a link that leads out of the library');
  pieces('big-s001.vmdk');
  await assert.rejects(checkImage(path.join(lib, 'big.vmdk')), /isn't a complete disk image/, 'in an appliance no other file is allowed');
});

test('another disc goes into a running VM also when Linux has locked the tray', async () => {
  const { changeMedia } = await import('../src/qemu-live.js');
  let sent;
  await fakeQemu('swapdisc', { 'query-block': [{ device: 'cd0' }], 'blockdev-change-medium': (args) => { sent = args; } });
  fs.mkdirSync(isoDir(), { recursive: true });
  const iso = path.join(isoDir(), 'swap-test.iso');
  fs.writeFileSync(iso, '');
  try {
    // a pid file with this program's number counts as the VM only when its name is on the command line
    const vm = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'swapdisc'], { stdio: 'ignore' });
    cleanups.push(() => vm.kill('SIGKILL'));
    fs.writeFileSync(paths('swapdisc').pid, String(vm.pid));
    assert.deepEqual(await changeMedia('swapdisc', 0, 'isos/swap-test.iso'), { ok: true, live: true });
    assert.equal(sent.force, true);
    assert.equal(sent.device, 'cd0');
    assert.equal(sent['read-only-mode'], 'read-only');
  } finally { fs.rmSync(iso); }
});

test("a pid file from before the Mac restarted doesn't make another program the VM", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pid-')), 'qemu.pid');
  fs.writeFileSync(f, String(process.pid));
  assert.equal(vmProcessAlive(f, 'pidtest1'), true, 'written since the start: trusted');
  assert.equal(vmProcessAlive(f, 'pidtest1', { bootedAt: Date.now() + 60_000 }), false, 'older, and this program is not the VM');
  fs.writeFileSync(f, '999999999');
  assert.equal(vmProcessAlive(f, 'pidtest1'), false);
});

test('discs are read as plain discs, and a VM suspended before that still resumes', () => {
  fs.mkdirSync(isoDir(), { recursive: true });
  fs.writeFileSync(path.join(isoDir(), 'plain.iso'), 'x');
  const p = { dir: '/d', disk: '/d/disk.qcow2', vars: '/d/v', pid: '/d/pid', qmp: '/d/qmp', vnc: '/d/vnc', serial: '/d/s', tpmSock: '/d/t', seed: '/nonexistent/x' };
  const args = buildArgs({ id: 'abcd1234', name: 'vm', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, iso: 'isos/plain.iso', bootFromCd: true }, { p, accel: 'tcg', tpm: false });
  assert.match(args.join(' '), /media=cdrom,readonly=on,file=\S*plain\.iso,format=raw /);
  assert.equal(argsHash(args), argsHash(args.map((x) => x.replace(/,format=raw$/, (m) => (/media=cdrom/.test(x) ? '' : m)))));
});

/** A stand-in for QEMU's monitor. answers: command -> value, or a function returning it. */
async function fakeQemu(id, answers) {
  const p = paths(id);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.pid, String(process.pid));
  const asked = [];
  const server = net.createServer((c) => {
    c.on('error', () => {});
    c.write('{"QMP":{}}\n');
    c.on('data', (d) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        const { execute, arguments: args } = JSON.parse(line);
        if (execute !== 'qmp_capabilities') asked.push([execute, fs.existsSync(p.state)]);
        const a = answers[execute];
        c.write(JSON.stringify({ return: (typeof a === 'function' ? a(args) : a) ?? {} }) + '\n');
      }
    });
  });
  await new Promise((r) => server.listen(p.qmp, r));
  cleanups.push(() => { server.close(); fs.rmSync(vmDir(id), { recursive: true, force: true }); });
  return { p, asked };
}

test('resume: the saved memory is gone before the guest runs, however long loading takes', async () => {
  let n = 0;
  const { p, asked } = await fakeQemu('resume01', { 'query-status': () => ({ status: ++n < 4 ? 'inmigrate' : 'paused' }), 'query-migrate': { status: 'active' } });
  fs.writeFileSync(p.state, 'memory');
  await finishResume(p, 'resume01');
  assert.equal(fs.existsSync(p.state), false);
  assert.deepEqual(asked.at(-1), ['cont', false], 'the file went before the guest was let go');
});

test('resume: a saved memory that another version of QEMU made, and this one refuses, says so and stays', async (t) => {
  tools(t, { 'qemu-system-aarch64': 'echo "QEMU emulator version 11.0.3"' });
  const { p } = await fakeQemu('resume02', { 'query-status': { status: 'inmigrate' }, 'query-migrate': { status: 'failed', 'error-desc': 'bad register' }, quit: () => { qemu.kill(); return {}; } });
  let qemu; // it is stopped after each try
  const saved = (machine) => {
    const b = Buffer.alloc(200);
    b.write('QEVM', 0, 'latin1');
    b[8] = 7;
    b.writeUInt32BE(machine.length, 9);
    b.write(machine, 13, 'latin1');
    fs.writeFileSync(p.state, b);
    qemu = spawn('sleep', ['60']);
    fs.writeFileSync(p.pid, String(qemu.pid));
  };
  saved('virt-10.2');
  await assert.rejects(finishResume(p, 'resume02'), /bad register\. QEMU 10\.2 made it, and this is QEMU 11\.0\. It's kept, so nothing is lost\. If it never loads, discard it/);
  saved('virt-11.0');
  await assert.rejects(finishResume(p, 'resume02'), /bad register\. It's kept, so nothing is lost\.$/);
  assert.equal(fs.existsSync(p.state), true);
});

test('a memory that did not load is tried again for a VM with several monitors, where QEMU only sometimes loads it', async (t) => {
  const { untilLoaded } = await import('../src/manymonitors.js');
  const notLoaded = () => Object.assign(new Error('not loaded'), { notLoaded: true });
  const tries = async (spec, fails, opts, e = notLoaded) => {
    let n = 0;
    const load = async () => { if (++n <= fails) throw e(); return 'on'; };
    return [await untilLoaded(spec, load, opts).catch((x) => x.message), n];
  };
  const two = { os: 'linux', monitors: 2 };
  assert.deepEqual(await tries(two, 3), ['on', 4]);
  assert.deepEqual(await tries(two, 99, { tries: 5 }), ['not loaded', 5], 'not forever');
  assert.deepEqual(await tries(two, 99, { forMs: -1 }), ['not loaded', 1], 'nor for long');
  assert.deepEqual(await tries(two, 1, {}, () => new Error('ISO not found')), ['ISO not found', 1], 'only what another try can help');
  assert.deepEqual(await tries({ os: 'linux', monitors: 1 }, 1), ['not loaded', 1]);

  // a start that loads a suspended VM says which kind of failure it was
  tools(t, { 'qemu-system-aarch64': 'echo "QEMU emulator version 11.0.3"' });
  const p = paths('resume03');
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.state, 'x');
  const gone = spawn('true');
  await new Promise((r) => gone.on('exit', r));
  fs.writeFileSync(p.pid, String(gone.pid));
  await assert.rejects(finishResume(p, 'resume03'), (e) => e.notLoaded === true && /QEMU stopped while loading/.test(e.message));

  // turned off by hand while it loads: that isn't a reason to start it again
  const qemu = spawn('sleep', ['60']);
  fs.writeFileSync(p.pid, String(qemu.pid));
  const loading = finishResume(p, 'resume03').catch((e) => e);
  await stop('resume03', { force: true });
  assert.equal((await loading).notLoaded, false);
});

test('Windows 95 that goes on at its own screen gets its full speed, and a start waits for the small screens', async () => {
  const { startSlow } = await import('../src/slowstart.js');
  const said = {};
  for (const id of ['slow0001', 'slow0002']) {
    said[id] = [];
    await fakeQemu(id, {
      screendump: ({ filename }) => { fs.writeFileSync(filename, 'P6\n800 600\n255\n'); return {}; },
      'human-monitor-command': (args) => { said[id].push(args['command-line']); return ''; },
    });
  }
  const slow = (id) => fs.existsSync(path.join(vmDir(id), 'slow-start'));
  await Promise.all([startSlow('slow0001', { goesOn: true }), startSlow('slow0002')]);
  assert.deepEqual([slow('slow0001'), slow('slow0002')], [true, true]);
  for (let i = 0; i < 100 && slow('slow0001'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([slow('slow0001'), slow('slow0002')], [false, true]);
  assert.equal(said.slow0001.at(-1), 'one-insn-per-tb off');
});

test('after a runner restart: a VM frozen by an unfinished suspend goes on', async () => {
  const { p, asked } = await fakeQemu('settle01', { 'query-migrate': { status: 'cancelled' } });
  fs.writeFileSync(`${p.state}.partial`, 'half');
  assert.equal(await settle('settle01'), 'continued');
  assert.deepEqual(asked.map((x) => x[0]), ['migrate_cancel', 'query-migrate', 'cont']);
  assert.equal(fs.existsSync(`${p.state}.partial`), false);
});

test('after a runner restart: a resumed VM loses its old saved memory', async () => {
  const { p } = await fakeQemu('settle02', { 'query-status': { status: 'running' } });
  fs.writeFileSync(p.state, 'memory');
  assert.equal(await settle('settle02'), 'resumed');
  assert.equal(fs.existsSync(p.state), false);
});

test("suspend: a drive that fills up stops it, and the VM goes on", async () => {
  const { suspend } = await import('../src/qemu.js');
  let status = 'active';
  const { p, asked } = await fakeQemu('susproom', { 'query-migrate': () => ({ status }), migrate_cancel: () => { status = 'cancelled'; } });
  fs.writeFileSync(`${p.stateInfo}.next`, '{}');
  let free = 3 * 1024 ** 3;
  const stat = mock.method(fs, 'statfsSync', () => ({ bavail: free -= 1024 ** 3, bsize: 1 }));
  try {
    await assert.rejects(suspend('susproom'), /filled the drive.*still running/);
  } finally { stat.mock.restore(); }
  const did = asked.map((x) => x[0]).filter((x) => x !== 'query-migrate');
  assert.deepEqual(did, ['stop', 'qom-list', 'migrate-set-parameters', 'migrate', 'migrate_cancel', 'cont']);
  assert.equal(fs.existsSync(p.state), false);
});

test("USB sound is out of the VM while its memory is saved, and back when it stays on", async () => {
  const { suspend } = await import('../src/qemu.js');
  let sound = true;
  let status = 'failed';
  const answers = {
    'qom-list': () => (sound ? [{ name: 'type' }, { name: 'usbsnd' }] : [{ name: 'type' }]),
    device_del: () => { sound = false; }, device_add: () => { sound = true; },
    'query-migrate': () => ({ status, 'error-desc': 'no luck' }),
  };
  const { p, asked } = await fakeQemu('usbsnd01', answers);
  const did = () => asked.splice(0).map((x) => x[0]).filter((x) => !/^(query|qom)/.test(x));
  fs.writeFileSync(`${p.stateInfo}.next`, '{"usbSound":true}');
  let noted = null;
  answers.stop = () => { noted = fs.existsSync(`${p.state}.partial`); return {}; };
  await assert.rejects(suspend('usbsnd01'), /no luck.*still running/);
  assert.equal(noted, true, 'noted before it is frozen, for when the runner ends right then');
  assert.deepEqual(did(), ['stop', 'device_del', 'migrate-set-parameters', 'migrate', 'migrate_cancel', 'device_add', 'cont']);

  // the state was loaded without it: it comes back before the guest goes on
  sound = false;
  status = 'completed';
  fs.writeFileSync(p.state, 'memory');
  answers['query-status'] = { status: 'paused' };
  await finishResume(p, 'usbsnd01');
  assert.equal(sound, true);
  assert.deepEqual(did(), ['device_add', 'human-monitor-command', 'cont']); // the monitor command looks at the network cable

  // the runner ended while a live snapshot was being taken
  sound = false;
  answers['query-status'] = { status: 'running' };
  await settle('usbsnd01');
  assert.deepEqual(did(), ['device_add']);
});

test("resetting a VM that is off and deleting a snapshot that isn't there say so", async (t) => {
  const { deleteSnapshot } = await import('../src/qemu-snapshots.js');
  const { reset } = await import('../src/qemu-live.js');
  const { paths } = await import('../src/qemu-paths.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-img-'));
  fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/bin/sh\necho "$1" >> '${path.join(bin, 'log')}'\necho '{"snapshots":[{"name":"one","date-sec":1,"vm-state-size":0}]}'\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  const p = paths('offvm001');
  t.after(() => { process.env.PATH = before; for (const d of [bin, p.dir]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  await assert.rejects(reset('offvm001'), { status: 409, message: 'The VM is not running' });
  await assert.rejects(deleteSnapshot('offvm001', 'two'), { status: 404, message: 'No such snapshot' });
  assert.deepEqual(await deleteSnapshot('offvm001', 'one'), { ok: true });
  assert.ok(fs.readFileSync(path.join(bin, 'log'), 'utf8').includes('snapshot'), 'the one that is there is deleted');
});

test("live snapshot: refused when the VM's memory doesn't fit on its drive", async () => {
  const { roomForMemory } = await import('../src/qemu-snapshots.js');
  const GB = 1024 ** 3;
  assert.throws(() => roomForMemory(4 * GB, 5 * GB), /needs 6\.0 GB free on its drive, and there is 5\.0 GB/);
  roomForMemory(4 * GB, 6 * GB);
  roomForMemory(4 * GB, null); // unknown
});

test("a live snapshot that can't be loaded: the disks go back to how they were, and the VM isn't left half loaded", async (t) => {
  const { restoreSnapshot } = await import('../src/qemu-snapshots.js');
  // a qemu-img that knows the disk's snapshots from a file and writes down what it is asked
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-img-'));
  const names = path.join(bin, 'names');
  const log = path.join(bin, 'log');
  const keep = (...list) => fs.writeFileSync(names, list.map((name) => `{"name":"${name}","date-sec":1,"vm-state-size":9}`).join(','));
  fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/bin/sh\nif [ "$1" = info ]; then echo "{\\"snapshots\\":[$(cat '${names}')]}"; else echo "$2 $3" >> '${log}'; fi\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });

  const go = async (id, error, { forced = false, args = '', spec = null } = {}) => {
    keep('live');
    fs.writeFileSync(log, '');
    const vm = spawn('sleep', ['60'], { stdio: 'ignore' });
    cleanups.push(() => vm.kill('SIGKILL'));
    let job;
    const { p, asked } = await fakeQemu(id, {
      'query-block': [{ device: 'hd0', inserted: { 'node-name': 'n0' } }], 'query-status': { status: 'running' },
      transaction: () => { keep('live', 'before-restore-1'); return {}; },
      'snapshot-load': () => { if (forced) stop(id, { force: true }); job = { id: 'vmm-snapshot-load-1', status: 'concluded', error }; return {}; },
      'snapshot-delete': () => { job = { id: 'vmm-snapshot-delete-1', status: 'concluded' }; return {}; },
      'query-jobs': () => [job],
      quit: () => { vm.kill('SIGKILL'); fs.rmSync(p.pid); return {}; },
    });
    fs.writeFileSync(p.disk, '');
    fs.writeFileSync(p.pid, String(vm.pid));
    fs.writeFileSync(path.join(p.dir, 'last-command.txt'), args);
    // the ids of the jobs and the name of the kept disks are made from the time
    const now = mock.method(Date, 'now', () => 1);
    try {
      const r = await restoreSnapshot(id, 'live', { spec }).catch((e) => e);
      return { r, asked: asked.map((x) => x[0]).filter((x) => !x.startsWith('query')), did: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), on: status(id).running };
    } finally { now.mock.restore(); }
  };

  const bad = await go('snapload1', 'Error -22 while loading VM state');
  assert.match(bad.r.message, /had to be turned off\. The disks are as they were before\./);
  assert.deepEqual(bad.asked, ['transaction', 'qom-list', 'snapshot-load', 'job-dismiss', 'quit']);
  assert.deepEqual(bad.did, ['-a before-restore-1', '-d before-restore-1']);
  assert.equal(bad.on, false);

  const forced = await go('snapload4', 'Error -5 while loading VM state', { forced: true });
  assert.equal(forced.r.message, 'The VM was forced off while it went back to the snapshot. The disks are as they were before.');
  assert.deepEqual(forced.did, ['-a before-restore-1', '-d before-restore-1']);

  const refused = await go('snapload2', "Snapshot 'live' does not exist in one or more devices");
  assert.match(refused.r.message, /The VM goes on as it was/);
  assert.deepEqual(refused.asked, ['transaction', 'qom-list', 'snapshot-load', 'job-dismiss', 'cont', 'snapshot-delete', 'job-dismiss']);
  assert.deepEqual([refused.did, refused.on], [[], true]);

  const good = await go('snapload3');
  assert.deepEqual(good.r, { ok: true, live: true });
  assert.deepEqual(good.asked, ['transaction', 'qom-list', 'snapshot-load', 'job-dismiss', 'snapshot-delete', 'job-dismiss', 'human-monitor-command']); // qom-list asks for USB devices attached since, the last one looks at the network cable
  assert.deepEqual([good.did, good.on], [[], true]);

  // with an NVMe disk QEMU would crash: it's turned off first, and loads it in a new one (here there is none that fits)
  const nvme = await go('snapload5', null, { args: 'qemu -device nvme,drive=hd0,serial=x', spec: { id: 'snapload5', arch: 'none' } });
  assert.ok(nvme.r instanceof Error);
  assert.deepEqual([nvme.asked, nvme.on], [['quit'], false]);
});

test("a VM that has just become a template isn't encrypted: its linked VMs couldn't open their disks", async () => {
  const { encrypt } = await import('../src/qemu-encryption.js');
  const { setTemplate } = await import('../src/qemu-disks.js');
  const id = 'tplenc01';
  fs.mkdirSync(vmDir(id), { recursive: true });
  const disk = path.join(vmDir(id), 'disk.qcow2');
  fs.writeFileSync(disk, 'a disk');
  await setTemplate(id, true);
  await assert.rejects(encrypt(id, 'a good password'), /Convert the template back/);
  assert.equal(fs.readFileSync(disk, 'utf8'), 'a disk');
  fs.rmSync(vmDir(id), { recursive: true });
});

test('changing the password: the old key goes last, and stays when the TPM could not change over', async (t) => {
  const { changePassword } = await import('../src/qemu-encryption.js');
  const crypt = await import('../src/crypt.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-pw-'));
  const log = path.join(bin, 'log');
  const tool = (name, script) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  tool('qemu-img', `[ "$1" = amend ] && echo "$@" | grep -o 'encrypt.state=[a-z]*,encrypt.[a-z]*-secret=[a-z]*' >> '${log}'; exit 0`);
  tool('swtpm', `echo tpm >> '${log}'; exit 1`);
  tool('swtpm_ioctl', 'exit 1');
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  const p = paths('pwchange1');
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); fs.rmSync(p.dir, { recursive: true, force: true }); });
  fs.mkdirSync(p.tpmDir, { recursive: true });
  for (const f of [p.disk, path.join(p.dir, 'disk-d1.qcow2'), path.join(p.tpmDir, 'tpm2-00.permall')]) fs.writeFileSync(f, '');
  crypt.markEncrypted('pwchange1', true);
  crypt.remember('pwchange1', 'the-old-one');
  const did = () => { const l = fs.readFileSync(log, 'utf8').trim().split('\n'); fs.rmSync(log); return l; };
  const add = 'encrypt.state=active,encrypt.new-secret=vmmnew';
  const drop = (which) => `encrypt.state=inactive,encrypt.old-secret=vmm${which}`;

  await assert.rejects(changePassword('pwchange1', 'the-old-one', 'the-new-one'), /swtpm/);
  assert.deepEqual(did(), [add, add, 'tpm', drop('new'), drop('new')]);
  assert.equal(crypt.passwordFor('pwchange1'), 'the-old-one');

  fs.rmSync(p.tpmDir, { recursive: true });
  await changePassword('pwchange1', 'the-old-one', 'the-new-one');
  assert.deepEqual(did(), [add, add, drop('old'), drop('old')]);
  assert.equal(crypt.passwordFor('pwchange1'), 'the-new-one');
  await assert.rejects(changePassword('pwchange1', 'the-new-one', 'the-new-one'), /already has/);
});

test('a VM frozen by a full drive says so, until it goes on', async () => {
  let state = 'io-error';
  const { asked } = await fakeQemu('frozen01', { 'query-status': () => ({ status: state }), 'query-block': [{ 'io-status': 'nospace' }] });
  assert.equal(status('frozen01').diskError, undefined);
  await checkDiskError('frozen01');
  assert.equal(status('frozen01').diskError, 'full');
  assert.equal(status('frozen01').paused, true, 'so the page offers Resume');
  state = 'running';
  await resume('frozen01');
  assert.deepEqual(asked.at(-1), ['cont', false]);
  assert.equal(status('frozen01').paused, false);
});

test('backups: a list survives folders that are no backups, and a cut-off backup is cleaned up', async () => {
  const { listBackups, startBackup, getJob } = await import('../src/backup.js');
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bk-'));
  cleanups.push(() => fs.rmSync(dest, { recursive: true, force: true }));
  const id = 'bkclean1';
  const set = (name, vm) => {
    fs.mkdirSync(path.join(dest, name), { recursive: true });
    fs.writeFileSync(path.join(dest, name, 'vm.json'), JSON.stringify(vm));
  };
  set(`web-${id}/2026-01-01T00-00-00`, { vm: { id, name: 'web' }, backup: { createdAt: '2026-01-01T00:00:00Z' } });
  set(`web-${id}/2025-01-01T00-00-00`, { vm: { id, name: 'web' } }); // a manifest without its date
  set('.Trashes/501', { vm: { id: 'x' } });
  fs.symlinkSync('/nonexistent/drive', path.join(dest, 'gone'));
  fs.writeFileSync(path.join(dest, 'notes.txt'), 'mine');
  assert.deepEqual(listBackups(dest).map((b) => b.path), [`web-${id}/2026-01-01T00-00-00`, `web-${id}/2025-01-01T00-00-00`]);

  fs.mkdirSync(path.join(dest, `web-${id}`, '2026-01-02T00-00-00.partial'));
  fs.mkdirSync(path.join(dest, `web-${id}`, 'my own.partial'));
  fs.mkdirSync(path.join(dest, `old-name-${id}`, '2025-12-02T00-00-00.partial'), { recursive: true });
  // another VM's: one that's days old, and one that another Mac may be making now, on the same network drive
  const today = `${new Date().toISOString().slice(0, 10)}T00-00-00.partial`;
  for (const x of ['deleted-bkother1/2025-12-02T00-00-00.partial', `busy-bkother2/${today}`, 'kept-bkother3/2025-12-02T00-00-00.partial', 'kept-bkother3/2025-12-01T00-00-00', 'My Files/2025-12-02T00-00-00.partial']) fs.mkdirSync(path.join(dest, x), { recursive: true });
  fs.writeFileSync(path.join(dest, `._web-${id}`), ''); // macOS makes these on exFAT drives and network shares
  const job = startBackup({ id, name: 'web' }, { dest, keep: 7 }); // there is no such VM, so it fails
  while (getJob(job.id).state === 'running') await wait(20);
  assert.equal(getJob(job.id).state, 'error');
  assert.deepEqual(fs.readdirSync(path.join(dest, `web-${id}`)).sort(), ['2025-01-01T00-00-00', '2026-01-01T00-00-00', 'my own.partial']);
  assert.deepEqual(fs.readdirSync(path.join(dest, `old-name-${id}`)), [], 'also from before it was renamed');
  assert.ok(!fs.existsSync(path.join(dest, 'deleted-bkother1')));
  assert.deepEqual(['busy-bkother2', 'kept-bkother3', 'My Files'].map((d) => fs.readdirSync(path.join(dest, d))), [[today], ['2025-12-01T00-00-00'], ['2025-12-02T00-00-00.partial']]);
});

test("backups: the VM's settings files match its disks, old ones go after a rename too, and a busy VM is told apart", async (t) => {
  const { startBackup, getJob } = await import('../src/backup.js');
  const id = 'bkmatch1';
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bk-'));
  fs.mkdirSync(vmDir(id), { recursive: true });
  fs.writeFileSync(path.join(vmDir(id), 'disk.qcow2'), 'disk');
  fs.writeFileSync(path.join(vmDir(id), 'efi-vars.fd'), 'as copied');
  fs.writeFileSync(path.join(vmDir(id), 'efi-vars.secure.fd'), 'for Secure Boot');
  cleanups.push(() => { for (const d of [vmDir(id), dest]) fs.rmSync(d, { recursive: true, force: true }); });
  // while it compresses, the VM changes
  tools(t, { 'qemu-img': `for last; do :; done
case "$*" in *" -c "*) echo 'changed since' > '${vmDir(id)}/efi-vars.fd'; echo '{}' > '${vmDir(id)}/encryption.json';; esac
echo copy > "$last"` });
  const old = (folder, set) => {
    fs.mkdirSync(path.join(dest, folder, set), { recursive: true });
    fs.writeFileSync(path.join(dest, folder, set, 'vm.json'), '{}');
  };
  for (const day of ['01', '02', '03']) old(`before-${id}`, `2026-01-${day}T00-00-00`);
  old('before-another1', '2025-01-01T00-00-00');
  const finished = async (job) => { while (getJob(job.id).state === 'running') await wait(20); return getJob(job.id); };

  const job = await finished(startBackup({ id, name: 'after' }, { dest, keep: 2 }));
  assert.equal(job.error, undefined);
  const set = path.join(dest, job.result.path);
  assert.equal(fs.readFileSync(path.join(set, 'efi-vars.fd'), 'utf8'), 'as copied');
  assert.equal(fs.readFileSync(path.join(set, 'efi-vars.secure.fd'), 'utf8'), 'for Secure Boot', 'the ones kept aside too');
  assert.equal(fs.existsSync(path.join(set, 'encryption.json')), false, 'its disk was copied before it was encrypted');
  assert.deepEqual(fs.readdirSync(path.join(dest, `before-${id}`)), ['2026-01-03T00-00-00']);
  assert.equal(fs.readdirSync(path.join(dest, 'before-another1')).length, 1, 'of another VM');

  fs.rmSync(path.join(vmDir(id), 'encryption.json'));
  let free;
  const other = withVm(id, 'getting a snapshot', () => new Promise((r) => { free = r; }));
  const busy = await finished(startBackup({ id, name: 'after' }, { dest, keep: 2 }));
  assert.equal(busy.errorStatus, 409);
  assert.match(busy.error, /^This VM is busy: it's getting a snapshot/);
  free();
  await other;
});

test("a backup or a restore never fills the VMs' drive", async () => {
  const { startBackup, getJob, restoreBackup } = await import('../src/backup.js');
  const id = 'bkfull01';
  fs.mkdirSync(vmDir(id), { recursive: true });
  const dest = path.join(vmDir(id), '..', '..', 'backups-full');
  const set = path.join(dest, 'web-1', '2026-01-01T00-00-00');
  fs.mkdirSync(set, { recursive: true });
  fs.writeFileSync(path.join(set, 'vm.json'), '{}');
  fs.writeFileSync(path.join(set, 'disk.qcow2'), Buffer.alloc(8192));
  cleanups.push(() => { for (const d of [vmDir(id), dest]) fs.rmSync(d, { recursive: true, force: true }); });
  const stat = mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
  try {
    const job = startBackup({ id, name: 'web' }, { dest });
    while (getJob(job.id).state === 'running') await wait(20);
    assert.match(getJob(job.id).error, /filled the drive your VMs are on/);
    await assert.rejects(restoreBackup(dest, 'web-1/2026-01-01T00-00-00', { id: 'bkfull02', name: 'r' }), /Not enough free space/);
    assert.equal(fs.existsSync(vmDir('bkfull02')), false, 'nothing is left of it');
  } finally { stat.mock.restore(); }
});

test("copying a disk stops before it fills the VMs' drive, and only there", async () => {
  const { roomCheck } = await import('../src/imgconvert.js');
  fs.mkdirSync(vmDir('room0001'), { recursive: true });
  cleanups.push(() => fs.rmSync(vmDir('room0001'), { recursive: true, force: true }));
  let free = 3 * 1024 ** 3;
  const stat = mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));
  try {
    const room = roomCheck(vmDir('room0001'));
    const compacting = roomCheck(vmDir('room0001'), { keepFree: 512 * 1024 ** 2 });
    const elsewhere = roomCheck('/dev/null'); // another file system
    room();
    free = 1024 ** 3;
    assert.throws(room, (e) => e.status === 409 && /filled the drive your VMs are on/.test(e.message));
    compacting();
    free = 0;
    assert.throws(compacting, /filled the drive/);
    elsewhere();
  } finally { stat.mock.restore(); }
});

test('the image library lists what it can when a file is gone', async () => {
  const { listLibrary } = await import('../src/isos.js');
  fs.mkdirSync(isoDir(), { recursive: true });
  const link = path.join(isoDir(), 'unplugged.iso');
  fs.symlinkSync('/nonexistent/unplugged.iso', link);
  fs.writeFileSync(path.join(isoDir(), 'here.iso'), 'x');
  cleanups.push(() => { fs.rmSync(link, { force: true }); fs.rmSync(path.join(isoDir(), 'here.iso'), { force: true }); });
  const names = listLibrary().isos.map((i) => i.name);
  assert.ok(names.includes('here.iso') && !names.includes('unplugged.iso'));
});

test('the image library names the files it leaves out because of their name', async () => {
  const { listLibrary } = await import('../src/isos.js');
  fs.mkdirSync(isoDir(), { recursive: true });
  const put = ['My Windows 11.iso', 'Büro.qcow2', 'notes of mine.txt', '.half a file.iso', 'named-well.iso'].map((n) => path.join(isoDir(), n));
  cleanups.push(() => put.forEach((f) => fs.rmSync(f, { force: true })));
  for (const f of put) fs.writeFileSync(f, 'x');
  const lib = listLibrary();
  assert.deepEqual(lib.badNames, ['Büro.qcow2', 'My Windows 11.iso']);
  assert.ok(!lib.isos.some((i) => lib.badNames.includes(i.name)));
});

test("deleting: a VM that can't be recorded stays where it is", async () => {
  const { moveToTrash, TRASH_DIR } = await import('../src/trash.js');
  fs.mkdirSync(vmDir('trashfail1'), { recursive: true });
  fs.writeFileSync(path.join(vmDir('trashfail1'), 'disk.qcow2'), 'x');
  const now = 1700000000000;
  fs.mkdirSync(path.join(TRASH_DIR, `trashfail1-${now}.json`), { recursive: true }); // the record can't be written
  cleanups.push(() => fs.rmSync(vmDir('trashfail1'), { recursive: true, force: true }));
  assert.throws(() => moveToTrash('trashfail1', { now }));
  assert.ok(fs.existsSync(path.join(vmDir('trashfail1'), 'disk.qcow2')));
});

test('a broken request or WebSocket frame never stops the runner', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-safety-'));
  const port = 21000 + Math.floor(Math.random() * 9000);
  const id = 'frame001';
  fs.mkdirSync(path.join(data, 'vms', id), { recursive: true });
  const vnc = net.createServer((c) => c.on('error', () => {}));
  await new Promise((r) => vnc.listen(path.join(data, 'vms', id, 'vnc.sock'), r));
  const token = 'safety-test-token-1234';
  const child = spawn(process.execPath, ['src/server.js'], { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), stdio: 'ignore',
    env: { ...process.env, VMM_DATA_DIR: data, RUNNER_PORT: String(port), RUNNER_TOKEN: token } });
  cleanups.push(() => { child.kill(); vnc.close(); fs.rmSync(data, { recursive: true, force: true }); });
  const alive = () => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false);
  for (let i = 0; i < 100 && !(await alive()); i++) await wait(100);
  const raw = (text, then) => new Promise((resolve) => {
    let got = '';
    const c = net.connect(port, '127.0.0.1', () => c.write(text));
    c.on('data', (d) => { if (!got && then) c.write(then); got += d; });
    c.on('error', () => {});
    c.on('close', () => resolve(got));
    setTimeout(() => c.destroy(), 1500);
  });
  assert.match(await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400/);
  const upgrade = (p) => `GET ${p} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
  assert.match(await raw(upgrade('//')), /401/);
  // a frame with reserved bits set and no mask: not allowed
  const answer = await raw(upgrade(`/api/vms/${id}/vnc`), Buffer.from([0xff, 0x01, 0x00]));
  assert.match(answer, /101 Switching Protocols/);
  await wait(200);
  assert.ok(await alive(), 'still running');
});

test('sandbox runs and file checks: a VM left by a restart is cleaned up, a kept one is listed until it is deleted', async () => {
  const sandbox = await import('../src/sandbox.js');
  const filecheck = await import('../src/filecheck.js');
  const spec = { id: 'tplsafe1', os: 'linux', arch: 'aarch64', engine: 'qemu' };
  const template = { id: 'tplsafe1', name: 'base', spec };
  const makeVm = (id) => { fs.mkdirSync(vmDir(id), { recursive: true }); fs.writeFileSync(path.join(vmDir(id), 'disk.qcow2'), 'x'); };
  const runFile = (kind, id, name) => path.join(process.env.VMM_DATA_DIR, kind, id, name);
  const makeRun = (kind, id, more) => {
    fs.mkdirSync(path.dirname(runFile(kind, id, 'x')), { recursive: true });
    fs.writeFileSync(runFile(kind, id, 'run.json'), JSON.stringify({ id, template, network: 'none', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ...more }));
    cleanups.push(() => fs.rmSync(path.dirname(runFile(kind, id, 'x')), { recursive: true, force: true }));
  };
  // over, but the runner stopped before their VMs were deleted or kept
  makeRun('sandbox', 'sbx0000aaa1', { state: 'passed', keep: 'on-failure' });
  makeRun('sandbox', 'sbx0000aaa2', { state: 'failed', keep: 'on-failure' });
  makeRun('sandbox', 'sbx0000aaa3', { state: 'failed', keep: 'always', keptVm: { id: 'sbx0000aaa3', name: 'kept', spec } });
  makeRun('filecheck', 'fck0000aaa1', { state: 'done' });
  fs.writeFileSync(runFile('sandbox', 'sbx0000aaa1', 'project.tgz'), 'x');
  fs.writeFileSync(runFile('filecheck', 'fck0000aaa1', 'sample'), 'x');
  for (const id of ['sbx0000aaa1', 'sbx0000aaa2', 'sbx0000aaa3', 'fck0000aaa1', 'othervm1']) {
    makeVm(id);
    cleanups.push(() => fs.rmSync(vmDir(id), { recursive: true, force: true }));
  }
  await sandbox.recover();
  await filecheck.recover();
  assert.ok(!fs.existsSync(vmDir('sbx0000aaa1')), 'thrown away');
  assert.ok(!fs.existsSync(runFile('sandbox', 'sbx0000aaa1', 'project.tgz')), 'with the packed project');
  assert.ok(!fs.existsSync(vmDir('fck0000aaa1')), "the file check's VM too");
  assert.ok(!fs.existsSync(runFile('filecheck', 'fck0000aaa1', 'sample')), 'and the file');
  for (const id of ['sbx0000aaa2', 'sbx0000aaa3', 'othervm1']) assert.ok(fs.existsSync(path.join(vmDir(id), 'disk.qcow2')), `${id} stays`);
  assert.equal(sandbox.getRun('sbx0000aaa2').keptVm.id, 'sbx0000aaa2', 'the run asked to keep it');

  // deleted by the user: the web app must not be told to list it again
  assert.equal(sandbox.getRun('sbx0000aaa3').keptVm.id, 'sbx0000aaa3');
  fs.rmSync(vmDir('sbx0000aaa3'), { recursive: true });
  assert.equal(sandbox.getRun('sbx0000aaa3').keptVm, undefined);
  assert.equal(sandbox.listRuns().find((r) => r.id === 'sbx0000aaa3').keptVm, undefined);
});

test('sandbox runs that were waiting keep their order when the runner restarts', async () => {
  const sandbox = await import('../src/sandbox.js');
  const ids = ['sbx0000ccc3', 'sbx0000ccc1', 'sbx0000ccc2']; // two run at a time
  const run = (id, i) => ({ id, state: 'queued', createdAt: `2026-03-0${i + 1}T03:00:00.000Z`, timeoutSec: 60, keep: 'never', network: 'none', source: { type: 'none' }, template: { id: 'tplgone1', name: 'gone', spec: { os: 'linux', arch: 'aarch64' } } });
  ids.forEach((id, i) => {
    const dir = path.join(process.env.VMM_DATA_DIR, 'sandbox', id);
    fs.mkdirSync(dir, { recursive: true });
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run(id, i)));
  });
  await sandbox.recover();
  assert.deepEqual(ids.map((id) => sandbox.getRun(id).state === 'queued'), [false, false, true], 'the newest waits');
  await sandbox.cancelRun(ids[2]);
  for (let i = 0; i < 100 && !ids.every((id) => sandbox.getRun(id).final); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(ids.map((id) => sandbox.getRun(id).state), ['error', 'error', 'cancelled'], 'their template is gone');
});

test('a run\'s log is never cut in the middle of a character', async () => {
  const sandbox = await import('../src/sandbox.js');
  const dir = path.join(process.env.VMM_DATA_DIR, 'sandbox', 'sbx0000ddd1');
  fs.mkdirSync(dir, { recursive: true });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = 'aé€😀z';
  const all = Buffer.from(text);
  const log = path.join(dir, 'log.txt');
  let seen = '';
  let from = 0;
  for (let n = 1; n <= all.length; n++) { // it grows byte by byte
    fs.writeFileSync(log, all.subarray(0, n));
    const r = sandbox.readLog('sbx0000ddd1', from);
    seen += r.text;
    from = r.next;
  }
  assert.equal(seen, text);
  assert.equal(from, all.length);
});

test("a run whose last state couldn't be saved can still be cancelled", async () => {
  const sandbox = await import('../src/sandbox.js');
  const dir = path.join(process.env.VMM_DATA_DIR, 'sandbox', 'sbx0000bbb1');
  fs.mkdirSync(dir, { recursive: true });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ id: 'sbx0000bbb1', state: 'running', createdAt: new Date().toISOString(), template: { id: 'tplsafe1', name: 'base', spec: {} } }));
  assert.equal((await sandbox.cancelRun('sbx0000bbb1')).final, true);
  assert.equal(sandbox.getRun('sbx0000bbb1').state, 'cancelled');
});

test('image library: stops before filling the drive, one upload per name, and tidies up after a restart', async () => {
  const isos = await import('../src/isos.js');
  const { Readable, PassThrough } = await import('node:stream');
  fs.mkdirSync(isoDir(), { recursive: true });
  const at = (n) => path.join(isoDir(), n);
  const left = () => fs.readdirSync(isoDir()).filter((n) => n.includes('safelib'));
  const full = () => { throw new Error('Stopped before this filled the drive'); };
  await assert.rejects(isos.upload('safelib1.iso', Readable.from([Buffer.from('data')]), { room: full }), /Stopped before/);
  assert.deepEqual(left(), [], 'nothing is left of it');

  const web = http.createServer((req, res) => res.end('data')).listen(0, '127.0.0.1');
  cleanups.push(() => web.close());
  await new Promise((r) => web.once('listening', r));
  const { id } = isos.startDownload(`http://127.0.0.1:${web.address().port}/x`, 'safelib2.iso', { room: full });
  const state = () => isos.listLibrary().downloads.find((d) => d.id === id);
  for (let i = 0; i < 100 && state().state === 'downloading'; i++) await wait(20);
  assert.equal(state().state, 'error');
  assert.match(state().error, /Stopped before/);
  assert.deepEqual(left(), []);

  const slow = new PassThrough();
  const first = isos.upload('safelib3.iso', slow);
  slow.write('one ');
  await assert.rejects(isos.upload('safelib3.iso', Readable.from([Buffer.from('other')])), (e) => e.status === 409);
  slow.end('two');
  await first;
  cleanups.push(() => fs.rmSync(at('safelib3.iso'), { force: true }));
  assert.equal(fs.readFileSync(at('safelib3.iso'), 'utf8'), 'one two');

  for (const n of ['.safelib4.iso.part', '.safelib4.iso.upload', '.safelib5.iso.moving', '.safelib-notes.txt.part']) fs.writeFileSync(at(n), 'x');
  cleanups.push(() => fs.rmSync(at('.safelib-notes.txt.part'), { force: true }));
  assert.deepEqual(isos.cleanParts().sort(), ['.safelib4.iso.part', '.safelib4.iso.upload', '.safelib5.iso.moving']);
  assert.deepEqual(left().sort(), ['.safelib-notes.txt.part', 'safelib3.iso'], "only the library's own unfinished files go");
});

test('macOS VMs: deleting one that is still downloading stops the download, so its disk does not appear later', async () => {
  const tart = await import('../src/tart.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tart-'));
  // like Tart: the VM is only put in its storage when the download is complete
  fs.writeFileSync(path.join(home, 'tart'), `#!/bin/sh
case "$1" in
  clone) trap 'exit 1' INT; touch "$TART_HOME/started"
    i=0; while [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done
    mkdir -p "$TART_HOME/vms/$3" ;;
  delete) [ -d "$TART_HOME/vms/$2" ] && rm -r "$TART_HOME/vms/$2" ;;
esac
`, { mode: 0o755 });
  const before = { PATH: process.env.PATH, TART_HOME: process.env.TART_HOME };
  process.env.PATH = `${home}${path.delimiter}${before.PATH}`;
  process.env.TART_HOME = home;
  try {
    await tart.prepare({ id: 'tartsafe2', os: 'macos', tart: { source: 'image' } });
    for (let i = 0; i < 100 && !fs.existsSync(path.join(home, 'started')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(path.join(home, 'started')), 'the download is going on');
    assert.equal(tart.status('tartsafe2').install, 'creating');
    await tart.remove('tartsafe2');
    assert.ok(!fs.existsSync(vmDir('tartsafe2')));
    await new Promise((r) => setTimeout(r, 2500)); // well after the download would have finished
    assert.ok(!fs.existsSync(path.join(home, 'vms', 'vmm-tartsafe2')), 'nothing appears afterwards');
    assert.ok(!fs.existsSync(vmDir('tartsafe2')));
  } finally {
    process.env.PATH = before.PATH;
    if (before.TART_HOME === undefined) delete process.env.TART_HOME; else process.env.TART_HOME = before.TART_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** The drive is full: half of a file whose name has `part` in it gets there. */
function fullDrive(part, how = 'writeFileSync') {
  const real = fs[how];
  return mock.method(fs, how, (a, b, ...rest) => {
    const file = how === 'copyFileSync' ? b : a;
    if (!String(file).includes(part)) return real(a, b, ...rest);
    fs.closeSync(fs.openSync(file, 'w'));
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
}

test('a full drive leaves no half UEFI variables, with which a VM would never start again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-vars-'));
  const p = { dir, vars: path.join(dir, 'efi-vars.fd') };
  const fw = { code: path.join(dir, 'code'), vars: path.join(dir, 'template') };
  fs.writeFileSync(fw.code, 'code');
  fs.writeFileSync(fw.vars, 'vars');
  try {
    const full = fullDrive('efi-vars.fd', 'copyFileSync');
    assert.throws(() => ensureVars(p, fw), /ENOSPC/);
    full.mock.restore();
    assert.ok(!fs.existsSync(p.vars));
    ensureVars(p, fw);
    assert.equal(fs.readFileSync(p.vars, 'utf8'), 'vars');

    // going back to a snapshot copies over the variables that are there
    const again = fullDrive('efi-vars.fd', 'copyFileSync');
    assert.throws(() => copyWhole(fw.code, p.vars), /ENOSPC/);
    again.mock.restore();
    assert.equal(fs.readFileSync(p.vars, 'utf8'), 'vars');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['code', 'efi-firmware.txt', 'efi-vars.fd', 'template']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("macOS VMs: a restore never leaves you without the VM, and a disk Tart couldn't delete isn't forgotten", async () => {
  const tart = await import('../src/tart.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tart-'));
  // a stand-in for Tart: its VMs are folders; a file "fail" names the command that goes wrong
  fs.writeFileSync(path.join(home, 'tart'), `#!/bin/sh
[ "$(cat "$TART_HOME/fail" 2>/dev/null)" = "$1 $2" ] && { echo "tart: failed" >&2; exit 1; }
cd "$TART_HOME/vms" || exit 1
case "$1" in
  clone) cp -R "$2" "$3" ;;
  rename) [ -d "$2" ] && [ ! -e "$3" ] && mv "$2" "$3" ;;
  delete) [ -d "$2" ] && rm -r "$2" ;;
esac
`, { mode: 0o755 });
  const before = { PATH: process.env.PATH, TART_HOME: process.env.TART_HOME };
  process.env.PATH = `${home}${path.delimiter}${before.PATH}`;
  process.env.TART_HOME = home;
  const failOn = (what) => fs.writeFileSync(path.join(home, 'fail'), what);
  const at = (name, f = '') => path.join(home, 'vms', name, f);
  const disk = () => fs.readFileSync(at('vmm-tartsafe1', 'disk.img'), 'utf8');
  const names = () => fs.readdirSync(path.join(home, 'vms')).sort();
  try {
    fs.mkdirSync(at('vmm-tartsafe1'), { recursive: true });
    fs.writeFileSync(at('vmm-tartsafe1', 'disk.img'), 'first');
    fs.writeFileSync(at('vmm-tartsafe1', 'config.json'), '{"os":"darwin","macAddress":"aa"}');
    fs.mkdirSync(vmDir('tartsafe1'), { recursive: true });
    fs.writeFileSync(path.join(vmDir('tartsafe1'), 'tart-state.json'), '{"state":"ready"}');
    await tart.createSnapshot('tartsafe1', 'one');
    fs.writeFileSync(at('vmm-tartsafe1', 'disk.img'), 'second');
    fs.writeFileSync(at('vmm-tartsafe1', 'config.json'), '{"os":"darwin","macAddress":"bb"}');

    failOn('rename vmm-tartsafe1.restoring');
    await assert.rejects(tart.restoreSnapshot('tartsafe1', 'one'));
    assert.equal(disk(), 'second', 'the VM is as it was');

    // cut off between the two renames: the next action puts the VM back first
    failOn('');
    fs.renameSync(at('vmm-tartsafe1'), at('vmm-tartsafe1.before-restore'));
    await tart.createSnapshot('tartsafe1', 'two');
    assert.equal(disk(), 'second');

    await tart.restoreSnapshot('tartsafe1', 'one');
    assert.equal(disk(), 'first');
    assert.equal(JSON.parse(fs.readFileSync(at('vmm-tartsafe1', 'config.json'), 'utf8')).macAddress, 'bb', 'keeps its network address');
    assert.deepEqual(names(), ['vmm-tartsafe1', 'vmm-tartsafe1.snap.one', 'vmm-tartsafe1.snap.two']);

    const full = fullDrive('snapshots.json');
    await assert.rejects(tart.createSnapshot('tartsafe1', 'three'), /ENOSPC/);
    full.mock.restore();
    assert.deepEqual((await tart.listSnapshots('tartsafe1')).map((x) => x.name), ['one', 'two'], 'the list is whole');
    assert.ok(!names().includes('vmm-tartsafe1.snap.three'), 'no copy that no one can see');

    failOn('delete vmm-tartsafe1.snap.two');
    await assert.rejects(tart.deleteSnapshot('tartsafe1', 'two'), /still there/);
    assert.equal((await tart.listSnapshots('tartsafe1')).length, 2, 'still listed');
    failOn('delete vmm-tartsafe1');
    await assert.rejects(tart.remove('tartsafe1'), /still there/);
    assert.ok(fs.existsSync(vmDir('tartsafe1')), 'still listed, so it can be deleted again');
    failOn('');
    await tart.remove('tartsafe1');
    assert.deepEqual(names(), []);
    assert.ok(!fs.existsSync(vmDir('tartsafe1')));
  } finally {
    process.env.PATH = before.PATH;
    if (before.TART_HOME === undefined) delete process.env.TART_HOME; else process.env.TART_HOME = before.TART_HOME;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(vmDir('tartsafe1'), { recursive: true, force: true });
  }
});

test('after a live snapshot QEMU ends at a restart, and that is told from turning it off', async () => {
  const { endAtRestart, wantsStart, forget } = await import('../src/freshrestart.js');
  const dir = vmDir('fresh001');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'restart.log');
  const said = [];
  const s = { cmd: async (name, args) => {
    said.push([name, args['command-line'] || args]);
    if (/^logfile/.test(args['command-line'])) fs.writeFileSync(log, '');
    return name === 'human-monitor-command' ? '' : {};
  } };
  fs.writeFileSync(path.join(dir, 'last-command.txt'), 'qemu-system-aarch64 -accel tcg,thread=multi');
  await endAtRestart(s, 'fresh001');
  assert.deepEqual([said.length, wantsStart('fresh001')], [0, false], 'only Apple\'s hypervisor has the bug');
  fs.writeFileSync(path.join(dir, 'last-command.txt'), 'qemu-system-aarch64 -accel hvf -cpu host');
  await endAtRestart(s, 'fresh001');
  assert.deepEqual(said, [['human-monitor-command', 'trace-event qemu_system_shutdown_request on'],
    ['human-monitor-command', `logfile "${log}"`], ['set-action', { reboot: 'shutdown' }]]);
  assert.equal(wantsStart('fresh001'), true);
  fs.writeFileSync(path.join(dir, 'suspend-state.bin'), '');
  assert.equal(wantsStart('fresh001'), false, 'suspended');
  fs.rmSync(path.join(dir, 'suspend-state.bin'));
  fs.writeFileSync(path.join(dir, 'qemu.pid'), '999999');
  assert.equal(wantsStart('fresh001'), false, 'crashed');
  fs.rmSync(path.join(dir, 'qemu.pid'));
  fs.writeFileSync(log, 'qemu_system_shutdown_request reason=6\n');
  assert.equal(wantsStart('fresh001'), false, 'turned off');
  fs.writeFileSync(log, 'qemu-system-aarch64: terminating on signal 15 from pid 1 (launchd)\n');
  assert.equal(wantsStart('fresh001'), false, 'the Mac shut down');
  forget('fresh001');
  assert.equal(wantsStart('fresh001'), false);
  said.length = 0;
  await endAtRestart({ cmd: async (name, args) => { said.push(name); return "unknown command: 'trace-event'"; } }, 'fresh001');
  assert.deepEqual(said, ['human-monitor-command'], 'a QEMU without the log is left as it was');
  fs.rmSync(dir, { recursive: true });
});

/** Programs that stand in for the real ones, first in the PATH until the test ends. */
function tools(t, scripts) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-tools-'));
  for (const [name, script] of Object.entries(scripts)) fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
}

test("a start that fails ends the TPM it started, and never another program", async (t) => {
  const { start, stopTpm } = await import('../src/qemu.js');
  const p = paths('tpmleft1');
  t.after(() => fs.rmSync(p.dir, { recursive: true, force: true }));
  fs.mkdirSync(p.tpmDir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  tools(t, {
    'qemu-system-x86_64': 'exit 1',
    'qemu-img': `echo '{"virtual-size": 1073741824, "actual-size": 1, "format": "qcow2"}'`,
    swtpm: `(exec -a "swtpm $*" sleep 60) > /dev/null 2>&1 & echo $! > '${p.tpmPid}'; touch '${p.tpmSock}'`,
  });
  const spec = { id: 'tpmleft1', name: 'vm', os: 'linux', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, diskGB: 1, tpm: true, shares: [{ tag: 'gone', path: '/no/such/folder' }] };
  await assert.rejects(start(spec), /no\/such\/folder/);
  const pid = Number(fs.readFileSync(p.tpmPid, 'utf8'));
  assert.ok(pid > 0, 'it had been started');
  assert.throws(() => process.kill(pid, 0), /ESRCH/);

  const other = spawn('sleep', ['60']);
  t.after(() => other.kill());
  fs.writeFileSync(p.tpmPid, String(other.pid));
  await stopTpm(p);
  assert.equal(other.exitCode ?? other.signalCode, null, 'its number belongs to another program by now');
});

test('a live backup lets go of the monitor while QEMU copies, and hears how it ended', async (t) => {
  const { liveCopy, refuseWhileCopying } = await import('../src/backup.js');
  const { qmp } = await import('../src/qmp.js');
  tools(t, { 'qemu-img': `echo '{"virtual-size": 1073741824}'` });
  let job = null; // as QEMU lists it
  let looks = 0;
  let error = null;
  const { p, asked } = await fakeQemu('livecopy', {
    'query-named-block-nodes': [],
    'query-block': [{ device: 'hd0' }, { device: 'cd0' }],
    transaction: () => { job = { status: 'running', len: 100, offset: 50 }; looks = 0; },
    'query-block-jobs': () => {
      if (job && ++looks === 2) job = { ...job, status: 'concluded', offset: 100, ...(error ? { error } : {}) };
      return job ? [{ ...job, device: name() }] : [];
    },
    'block-job-dismiss': () => { job = null; },
  });
  let open = 0; // QEMU's monitor takes one at a time
  const connect = net.connect;
  const spy = mock.method(net, 'connect', (...a) => { const s = connect(...a); open++; s.on('close', () => { open--; }); return s; });
  t.after(() => spy.mock.restore());
  let node = '';
  const name = () => node;
  const write = net.Socket.prototype.write;
  const seen = mock.method(net.Socket.prototype, 'write', function w(d, ...rest) {
    node = /"node-name":"(vmmbk\w{6})"/.exec(String(d))?.[1] || node;
    return write.call(this, d, ...rest);
  });
  t.after(() => seen.mock.restore());

  const copies = [{ disk: { drive: 'hd0', file: p.disk }, target: path.join(p.dir, 'copy') },
    { disk: { drive: 'hd-d1', file: path.join(p.dir, 'disk-d1.qcow2') }, target: path.join(p.dir, 'copy1') }];
  const pct = [];
  const copying = liveCopy('livecopy', copies, (x) => pct.push(x));
  assert.throws(() => refuseWhileCopying('livecopy'), (e) => e.status === 409 && /^This VM is busy/.test(e.message));
  for (let i = 0; i < 100 && !job; i++) await wait(10);
  for (let i = 0; i < 100 && open; i++) await wait(10);
  assert.equal(open, 0, 'nobody holds the monitor');
  await qmp(p.qmp, 'system_powerdown');
  await copying;
  assert.deepEqual(pct, [50]);
  assert.deepEqual(copies.map((c) => c.disk.drive), ['hd0'], "a file that isn't one of the VM's disks is left out");
  assert.deepEqual(asked.map((x) => x[0]).slice(-3), ['block-job-dismiss', 'query-block-jobs', 'blockdev-del']);
  refuseWhileCopying('livecopy');

  error = 'No space left on device';
  await assert.rejects(liveCopy('livecopy', copies, () => {}), /No space left on device/);
  assert.equal(job, null, 'nothing of it is left in QEMU');
  refuseWhileCopying('livecopy');
});

/** A QEMU that only has a control line: it "saves" the memory and quits when it's told to. Returns its file, for quietQemu(). */
function controlLineQemu(dir) {
  const fake = path.join(dir, 'qemu.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
import net from 'node:net';
const after = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const devices = new Set();
net.createServer((c) => {
  c.on('error', () => {});
  c.write('{"QMP":{}}\\n');
  c.on('data', (d) => {
    for (const line of d.toString().split('\\n').filter(Boolean)) {
      const { execute, arguments: a } = JSON.parse(line);
      if (execute === 'migrate') fs.writeFileSync(a.uri.slice(5), Buffer.concat([Buffer.from('QEVM'), Buffer.from([0, 0, 0, 3, 7, 0, 0, 0, 10]), Buffer.from('pc-q35-8.1 and the memory')]));
      if (execute === 'device_add') devices.add(a.id);
      if (execute === 'device_del') devices.delete(a.id);
      const said = { 'query-migrate': { status: 'completed' }, 'query-status': { status: 'running' }, 'qom-list': [...devices].map((name) => ({ name })) }[execute] ?? {};
      c.write(JSON.stringify({ return: said }) + '\\n', () => { if (execute === 'quit') process.exit(); });
    }
  });
}).listen(after('-qmp').slice(5).split(',')[0], () => fs.writeFileSync(after('-pidfile'), String(process.pid)));
`);
  return fake;
}
/** The program for tools() that starts it like QEMU: it answers questions about itself, and goes on in the background. */
const quietQemu = (fake, p, about = 'exit 0') => `case "$*" in *-pidfile*) ;; *) ${about};; esac
'${process.execPath}' '${fake}' "$@" > /dev/null 2>&1 &
for i in $(seq 100); do [ -s '${p.pid}' ] && exit 0; sleep 0.1; done; exit 1`;

test("shared folders, live: when the new ones can't be used, the old ones are mounted again", async (t) => {
  const { start } = await import('../src/qemu.js');
  const { sharesLive } = await import('../src/liveshares.js');
  const p = paths('shareback');
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-share-old-'));
  const added = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-share-new-'));
  const fake = controlLineQemu(old);
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(p.pid, 'utf8')), 'SIGKILL'); } catch {}
    for (const dir of [p.dir, old, added]) fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  tools(t, {
    'qemu-system-x86_64': quietQemu(fake, p),
    'qemu-img': `echo '{"virtual-size": 1073741824, "actual-size": 1, "format": "qcow2"}'`,
  });
  const spec = { id: 'shareback', name: 'vm', os: 'linux', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, diskGB: 1, shares: [{ tag: 'old', path: old }] };
  await start(spec);

  const mounts = [];
  const agent = async (id, fn) => fn({
    cmd: async (name, args) => {
      if (name === 'guest-exec-status') return { exited: true, exitcode: 0, 'out-data': Buffer.from('old\t/mnt/old\trw\n').toString('base64') };
      if (name === 'guest-exec') {
        const [, script, , ...values] = args.arg;
        if (/pci\/rescan/.test(script)) mounts.push(values[0]);
        else fs.rmSync(added, { recursive: true }); // the new folder's drive goes away meanwhile
        return { pid: 1 };
      }
      return {};
    },
  }, { os: 'linux' });
  await assert.rejects(sharesLive({ ...spec, shares: [...spec.shares, { tag: 'new', path: added }] }, spec.shares, agent), /carries on as it was/);
  assert.equal(status('shareback').running, true);
  assert.deepEqual(mounts, ['old\t/mnt/old\trw']);
});

test('shared clipboard: found in QEMU for ARM, and a VM suspended without it still resumes', async (t) => {
  const { start, suspend } = await import('../src/qemu.js');
  const { vdagentSupported } = await import('../src/qemu-features.js');
  const p = paths('clipback');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-clip-'));
  const fake = controlLineQemu(dir);
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(p.pid, 'utf8')), 'SIGKILL'); } catch {}
    for (const d of [p.dir, dir]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  const img = `echo '{"virtual-size": 1073741824, "actual-size": 1, "format": "qcow2"}'`;
  const spec = { id: 'clipback', name: 'vm', os: 'linux', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, diskGB: 1 };
  const command = () => fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8');

  // StackMini didn't find the clipboard in this QEMU
  tools(t, { 'qemu-system-x86_64': quietQemu(fake, p), 'qemu-img': img });
  await start(spec);
  assert.doesNotMatch(command(), /vdagent/);
  await suspend('clipback');
  assert.equal(status('clipback').suspended, true);

  // now it does. QEMU for ARM has no default machine and says nothing else without one
  tools(t, { 'qemu-system-x86_64': quietQemu(fake, p, `case "$*" in "-machine none -chardev help") echo "  qemu-vdagent"; exit 0;; *) echo "No machine specified" >&2; exit 1;; esac`), 'qemu-img': img });
  assert.equal(vdagentSupported(which('qemu-system-x86_64')), true);
  await start(spec);
  assert.match(command(), /-incoming/, 'it goes on where it was');
  assert.doesNotMatch(command(), /vdagent/, 'with the hardware it was suspended with');
  await suspend('clipback');
  await start(spec);
  assert.match(command(), /-incoming/, 'and again');
  await stop('clipback', { force: true });
  await start(spec);
  assert.match(command(), /qemu-vdagent/, 'a real start adds the clipboard');
  await suspend('clipback');
  await assert.rejects(start({ ...spec, memoryMB: 1024 }), /settings changed since it was suspended/, 'other new hardware is still refused');
});

test('what QEMU can do: asked again after an update at the same path, and after an answer that never came', async (t) => {
  const { deviceSupported, deviceHasProp, vdagentSupported } = await import('../src/qemu-features.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-can-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'qemu-system-aarch64');
  // like Homebrew: the same link, to another version's folder
  const install = (version, script) => {
    fs.mkdirSync(path.join(dir, version));
    fs.writeFileSync(path.join(dir, version, 'qemu'), `#!/bin/sh\necho asked >> ${dir}/asked\n${script}\n`, { mode: 0o755 });
    fs.rmSync(bin, { force: true });
    fs.symlinkSync(path.join(dir, version, 'qemu'), bin);
  };
  install('9', `echo 'name "tpm-tis-device", bus System'`);
  assert.equal(deviceSupported(bin, 'tpm-tis-device'), true);
  assert.equal(deviceSupported(bin, 'tpm-crb-device'), false);
  assert.equal(fs.readFileSync(path.join(dir, 'asked'), 'utf8'), 'asked\n', 'asked once');
  assert.deepEqual([deviceHasProp(bin, 'tpm-tis-device', 'ppi'), vdagentSupported(bin)], [false, false]);
  install('11', `echo 'name "tpm-crb-device", bus System'; echo '  ppi=<bool>'; echo '  qemu-vdagent'`);
  assert.deepEqual([deviceSupported(bin, 'tpm-crb-device'), deviceHasProp(bin, 'tpm-tis-device', 'ppi'), vdagentSupported(bin)], [true, true, true]);
  install('12', `[ -e ${dir}/ready ] || kill -9 $$\necho 'name "tpm-crb-device", bus System'`);
  assert.equal(deviceSupported(bin, 'tpm-crb-device'), false);
  fs.writeFileSync(path.join(dir, 'ready'), '');
  assert.equal(deviceSupported(bin, 'tpm-crb-device'), true);
});

test('a VM suspended when two NAT cards still had the same network goes on with that', async (t) => {
  const { start, suspend } = await import('../src/qemu.js');
  const p = paths('twonats1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-nats-'));
  const fake = controlLineQemu(dir);
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(p.pid, 'utf8')), 'SIGKILL'); } catch {}
    for (const d of [p.dir, dir]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  tools(t, { 'qemu-system-x86_64': quietQemu(fake, p), 'qemu-img': `echo '{"virtual-size": 1073741824, "actual-size": 1, "format": "qcow2"}'` });
  const spec = { id: 'twonats1', name: 'vm', os: 'linux', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, diskGB: 1, nics: [{ mode: 'nat' }] };
  const command = () => fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8');
  const own = /,net=10\.0\.3\.0\/24,ipv6-net=fec0:0:0:3::\/64/;

  await start(spec);
  assert.match(command(), own);
  await suspend('twonats1');
  const before = command().trim().replace(own, '').split(' ').slice(1);
  fs.writeFileSync(p.stateInfo, JSON.stringify({ ...JSON.parse(fs.readFileSync(p.stateInfo, 'utf8')), argsHash: argsHash(before), baseHash: undefined, loose: undefined, nameless: undefined }));
  assert.equal((await start(spec)).resumed, true);
  assert.match(command(), /user,id=net1 /);
  await stop('twonats1', { force: true });
  await start(spec);
  assert.match(command(), own, 'and has its own after a real start');
  await stop('twonats1', { force: true });
});

test('a suspended VM goes on after a rename, other discs, other USB devices and a new QEMU', async (t) => {
  const { start, suspend } = await import('../src/qemu.js');
  const p = paths('goeson01');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-goes-'));
  const fake = controlLineQemu(dir);
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(p.pid, 'utf8')), 'SIGKILL'); } catch {}
    for (const d of [p.dir, dir]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, '');
  fs.writeFileSync(path.join(p.dir, 'win-drivers.iso'), ''); // left from when Windows was installed
  tools(t, { 'qemu-system-x86_64': quietQemu(fake, p), 'qemu-img': `echo '{"virtual-size": 1073741824, "actual-size": 1, "format": "qcow2"}'` });
  const iso = 'isos/goes-on.iso';
  fs.mkdirSync(path.dirname(dataPath(iso)), { recursive: true });
  fs.writeFileSync(dataPath(iso), '');
  cleanups.push(() => fs.rmSync(dataPath(iso), { force: true }));
  // like Homebrew's: the folder of QEMU's firmware has the version in its name
  const firmware = (version) => {
    process.env.VMM_FIRMWARE_DIR = path.join(dir, version);
    fs.mkdirSync(process.env.VMM_FIRMWARE_DIR);
    for (const f of ['edk2-x86_64-code.fd', 'edk2-i386-vars.fd']) fs.writeFileSync(path.join(dir, version, f), 'x');
  };
  const firmwareDir = process.env.VMM_FIRMWARE_DIR;
  t.after(() => { if (firmwareDir) process.env.VMM_FIRMWARE_DIR = firmwareDir; else delete process.env.VMM_FIRMWARE_DIR; });
  firmware('10.1.0');
  const spec = { id: 'goeson01', name: 'Before', os: 'windows', arch: 'x86_64', firmware: 'uefi', cpus: 1, memoryMB: 512, diskGB: 1, tpm: false, bootFromCd: true };
  const command = () => fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8');
  const ask = async (cmd, args) => { const s = await QmpSession.open(p.qmp); try { return await s.cmd(cmd, args); } finally { s.close(); } };

  await start(spec);
  assert.match(command(), /-machine q35 /);
  await ask('device_add', { id: 'usbh-1234-5678-b2-a7' }); // "Attach now"
  await suspend('goeson01');
  firmware('10.1.1');
  const stick = { vendorId: '0bda', productId: '2838', name: 'Radio' };
  assert.equal((await start({ ...spec, name: 'After', iso, usb: [stick] })).resumed, true);
  assert.match(command(), /-machine pc-q35-8\.1 .*-incoming/, 'with the machine its memory was saved from');
  assert.doesNotMatch(command(), /win-drivers\.iso|usb-host/, 'and the devices it had');
  assert.deepEqual((await ask('qom-list')).map((x) => x.name), ['usbh-1234-5678-b2-a7'], 'the device attached meanwhile is back');

  await suspend('goeson01');
  await assert.rejects(start({ ...spec, memoryMB: 1024 }), /settings changed since it was suspended/, 'other hardware is still refused');
  await start(spec);
  await stop('goeson01', { force: true });
  await start({ ...spec, usb: [stick] });
  assert.match(command(), /-machine q35 .*usb-host/, 'a real start has the newest machine and the chosen USB devices');
  await stop('goeson01', { force: true });
  await start(spec, { paused: true, like: { machine: 'pc-q35-8.1', usb: [], drivers: true } });
  assert.match(command(), /-machine pc-q35-8\.1 .*win-drivers\.iso/, 'for a live snapshot: what the VM had when it was taken');
  await stop('goeson01', { force: true });

  const hardware = { more: [], cpus: 1, memoryMB: 512, disks: 1, cards: 1 };
  assert.deepEqual(JSON.parse(fs.readFileSync(`${p.stateInfo}.next`, 'utf8')).hardware, hardware);
  await assert.rejects(start({ ...spec, memoryMB: 1024 }, { paused: true, like: { machine: null, usb: [], hardware } }), /had 512 MB of memory when .* has 1024 now.*Change that back/);
  assert.equal(status('goeson01').running, false, 'and nothing was started');
  const { hardwareChanged } = await import('../src/samemachine.js');
  assert.equal(hardwareChanged(hardware, { ...hardware, more: ['disks'], disks: 2 }), null, 'Windows 7 and older load it with an extra IDE disk');
  assert.match(hardwareChanged({ ...hardware, disks: 2 }, { ...hardware, more: ['disks'] }), /had 2 disks/);

  // shared folders removed since the snapshot stay as empty devices: its memory has a place for them
  const shares = [{ tag: 'kept', path: dir, slot: 1 }];
  const hadShares = [{ tag: 'old', slot: 0 }, { tag: 'kept', slot: 1 }];
  const linux = { ...spec, os: 'linux', bootFromCd: false, shares };
  await start(linux, { paused: true, like: { machine: null, usb: [], drivers: false, shares: hadShares } });
  assert.match(command(), /path=\S*removed-share,\S*readonly=on -device virtio-9p-pci,id=share0,fsdev=fs0,mount_tag=old,/);
  assert.match(command(), /id=share1,fsdev=fs1,mount_tag=kept,/);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${p.stateInfo}.next`, 'utf8')).shares.map((x) => x.slot).sort(), [0, 1], 'noted for the next snapshot');
  await suspend('goeson01');
  assert.equal((await start(linux)).resumed, true);
  assert.match(command(), /mount_tag=old,.*-incoming/, 'and after a suspend');
  await stop('goeson01', { force: true });
  await start(linux);
  assert.doesNotMatch(command(), /mount_tag=old/, 'gone at a real start');

  await stop('goeson01', { force: true });

  // a VM with a TPM keeps the kind it had, also when this QEMU has a better one
  tools(t, { swtpm: `for a in "$@"; do case "$a" in type=unixio,path=*) touch "$(echo "$a" | cut -d= -f3)";; esac; done` });
  const secure = { ...spec, tpm: true };
  const old = 'tpm-tis-device,ppi=off';
  await start(secure, { paused: true, like: { machine: null, usb: [], drivers: false, tpm: old } });
  assert.match(command(), /-device tpm-tis-device,ppi=off,tpmdev=/);
  await suspend('goeson01');
  await start(secure);
  assert.match(command(), /-device tpm-tis-device,ppi=off,tpmdev=.*-incoming/);
  await suspend('goeson01');
  fs.writeFileSync(p.stateInfo, JSON.stringify({ ...JSON.parse(fs.readFileSync(p.stateInfo, 'utf8')), tpm: false }));
  await assert.rejects(start(secure), /settings changed since it was suspended/, 'never another kind than it was saved with');
  await assert.rejects(start({ ...spec, os: 'linux', shares: [{ tag: 'a', path: path.join(dir, 'gone') }] }), /gone is gone\. This suspended VM can only go on with it: put it back/);
});

test('a live snapshot from before a QEMU update is refused while the VM runs with the new one, and nothing stops', async (t) => {
  const { restoreSnapshot } = await import('../src/qemu-snapshots.js');
  const { p, asked } = await fakeQemu('oldsnap1', { 'qom-get': 'virt-10.2-machine' });
  tools(t, { 'qemu-img': `echo '{"snapshots": [{"name": "before", "date-sec": 1, "vm-state-size": 5}]}'` });
  fs.writeFileSync(p.disk, '');
  fs.mkdirSync(p.snapDir);
  const stick = { vendorId: '0bda', productId: '2838' };
  for (const [had, why] of [
    [{ machine: 'virt-10.1', usb: [], drivers: false }, /QEMU was updated.*Shut the VM down/],
    [{ machine: 'virt-10.2', usb: [stick], drivers: false }, /other USB devices.*Shut the VM down/],
    [{ machine: 'virt-10.2', usb: [], drivers: true }, /Windows drivers.*Shut the VM down/],
    [{ machine: 'virt-10.2', usb: [], drivers: false, shares: [{ tag: 'a', slot: 0 }] }, /shared folder that was removed.*Shut the VM down/],
    [{ machine: 'virt-10.2', usb: [], drivers: false, hardware: { cpus: 1, memoryMB: 512, disks: 1, cards: 1 } }, /had 1 processor when this snapshot was taken, and has 2 now.*Shut the VM down/],
    [{ machine: 'virt-10.2', usb: [], drivers: false, hardware: { cpus: 2, memoryMB: 512, disks: 2, cards: 1 } }, /had 2 disks when .* has 1 now/],
    [{ machine: 'virt-10.2', usb: [], drivers: false, firmware: 'standard' }, /had UEFI without Secure Boot when .* has Secure Boot now/],
  ]) {
    fs.writeFileSync(`${p.stateInfo}.next`, JSON.stringify({ usb: [], drivers: false, shares: [], hardware: { cpus: 2, memoryMB: 512, disks: 1, cards: 1 }, firmware: 'secure' }));
    fs.writeFileSync(path.join(p.snapDir, 'before.had.json'), JSON.stringify(had));
    await assert.rejects(restoreSnapshot('oldsnap1', 'before'), (e) => e.status === 409 && why.test(e.message));
    assert.deepEqual(asked.splice(0).map(([what]) => what), ['qom-get']);
  }
});

test('a snapshot brings back the boot settings of its own firmware when Secure Boot was switched since', async (t) => {
  const { createSnapshot, restoreSnapshot, deleteSnapshot } = await import('../src/qemu-snapshots.js');
  const p = paths('snapvars');
  t.after(() => fs.rmSync(p.dir, { recursive: true, force: true }));
  const list = path.join(p.dir, 'list');
  tools(t, { 'qemu-img': `case "$*" in *" -c "*) echo '{"snapshots": [{"name": "before", "date-sec": 1}]}' > '${list}';; info*) cat '${list}';; esac` });
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(list, '{}');
  fs.writeFileSync(p.disk, '');
  const template = path.join(p.dir, 'template');
  fs.writeFileSync(template, 'new');
  const fw = { code: template, vars: template };
  const at = () => fs.readFileSync(p.vars, 'utf8');
  ensureVars(p, fw, 'standard');
  fs.writeFileSync(p.vars, 'without, then');
  await createSnapshot('snapvars', 'before');
  ensureVars(p, fw, 'secure');
  fs.writeFileSync(p.vars, 'with');
  await restoreSnapshot('snapvars', 'before');
  ensureVars(p, fw, 'secure'); // it starts, still with Secure Boot
  assert.equal(at(), 'with', 'never the ones of the other firmware');
  ensureVars(p, fw, 'standard');
  assert.equal(at(), 'without, then', "the snapshot's, once it's off again");
  // the memory of a live one may never load again (QEMU was updated): its disks still come back, without a start
  const asked = path.join(p.dir, 'asked');
  tools(t, { 'qemu-img': `echo "$*" >> '${asked}'; case "$*" in info*) echo '{"snapshots": [{"name": "before", "date-sec": 1, "vm-state-size": 5}]}';; esac` });
  assert.deepEqual(await restoreSnapshot('snapvars', 'before', { spec: { id: 'snapvars' }, disksOnly: true }), { ok: true, live: false });
  assert.match(fs.readFileSync(asked, 'utf8'), /^snapshot -a before .*disk\.qcow2/m);
  await deleteSnapshot('snapvars', 'before');
  assert.deepEqual(fs.readdirSync(p.snapDir), []);
});

test('a VM that was going back to a live snapshot when StackMini stopped is never left frozen', async (t) => {
  const { settleRestore } = await import('../src/qemu-snapshots.js');
  const undo = 'before-restore-1';
  // what was noted, what QEMU says, whether the copy from before is still there, and whether the VM goes on
  for (const [n, was, state, job, kept, goesOn] of [
    [1, { off: true }, 'prelaunch', null, false, false],
    [2, { off: true, undo, loading: true }, 'paused', { status: 'concluded' }, true, true],
    [3, { off: true, undo, loading: true }, 'paused', { status: 'concluded', error: 'Error -22' }, true, false],
    [4, { undo, loading: true }, 'running', null, true, true],
    [5, { undo, loading: true }, 'paused', null, false, true],
    [6, { undo }, 'paused', null, true, true],
    [7, { undo, loading: true }, 'paused', null, true, null], // it had gone on, and was paused by hand later
  ]) {
    const id = `goback0${n}`;
    const jobs = job ? [{ id: 'load', type: 'snapshot-load', ...job }] : [];
    const qemu = spawn('sleep', ['60']);
    t.after(() => qemu.kill());
    const { p, asked } = await fakeQemu(id, {
      'query-jobs': () => jobs, 'job-dismiss': () => { jobs.length = 0; return {}; }, 'query-status': { status: state },
      'query-block': [{ device: 'hd0', inserted: { 'node-name': 'node0' } }], quit: () => { qemu.kill(); return {}; },
    });
    const did = path.join(p.dir, 'did');
    tools(t, { 'qemu-img': `case "$1" in info) echo '{"snapshots": [${kept ? `{"name": "${undo}"}` : ''}]}';; *) echo "$*" >> '${did}';; esac` });
    fs.writeFileSync(p.pid, String(qemu.pid));
    fs.writeFileSync(p.disk, '');
    fs.writeFileSync(path.join(p.dir, 'going-back.json'), JSON.stringify(was));
    if (goesOn === null) fs.writeFileSync(p.paused, '');
    if (goesOn === null) fs.utimesSync(p.paused, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    await settleRestore(id);
    const commands = asked.map(([what]) => what);
    if (goesOn === null) {
      assert.deepEqual([commands.includes('cont'), commands.includes('quit'), fs.existsSync(did), fs.existsSync(p.paused)], [false, false, false, true], 'left as it is');
      continue;
    }
    assert.deepEqual([commands.includes('cont') || state === 'running', commands.includes('quit')], [goesOn, !goesOn], `${n}`);
    assert.equal(commands.includes('snapshot-delete'), goesOn && kept, `${n}: the copy from before isn't needed any more`);
    assert.equal(fs.existsSync(did), !goesOn && kept, `${n}: the disks are put back`);
    assert.equal(await settleRestore(id), null, 'once');
  }
});

test('the network cable stays as the page says it is when a saved memory comes back', async () => {
  const { restoreCable } = await import('../src/qemu-live.js');
  const { QmpSession } = await import('../src/qmp.js');
  const set = [];
  const { p } = await fakeQemu('cable001', { 'human-monitor-command': "virtio-net-pci.0: index=0,type=nic,model=virtio-net-pci\r\n \\ net0: index=0,type=user\r\n" });
  const s = await QmpSession.open(p.qmp);
  const { cmd } = s;
  s.cmd = (what, args) => { if (what === 'set_link') set.push([args.name, args.up]); return cmd.call(s, what, args); };
  fs.writeFileSync(p.linkDown, '');
  await restoreCable(s, p);
  fs.rmSync(p.linkDown);
  await restoreCable(s, p);
  s.close();
  assert.deepEqual(set, [['virtio-net-pci.0', false], ['net0', false], ['virtio-net-pci.0', true], ['net0', true]]);
});

test('after a runner restart: half-made copies of the disks go, and the ones that are needed stay', async () => {
  const dir = vmDir('halfcopy');
  fs.mkdirSync(dir, { recursive: true });
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const has = () => fs.readdirSync(dir).sort();
  const put = (...names) => names.forEach((n) => fs.writeFileSync(path.join(dir, n), 'x'));
  put('disk.qcow2', 'disk-d1.qcow2', 'disk.qcow2.crypt', 'disk-d1.qcow2.compact', 'disk-d2.qcow2.tmp', 'notes.tmp');
  await settle('halfcopy');
  assert.deepEqual(has(), ['disk-d1.qcow2', 'disk.qcow2', 'notes.tmp']);
  // the boot disk is encrypted already, so this is the only encrypted copy of the other one
  put('disk-d1.qcow2.crypt');
  await settle('halfcopy');
  assert.deepEqual(has(), ['disk-d1.qcow2', 'disk-d1.qcow2.crypt', 'disk.qcow2', 'notes.tmp']);
});

test("a linked VM whose template's disk is gone says so, where QEMU only names a file", async (t) => {
  const { run } = await import('../src/util.js');
  const { convert } = await import('../src/imgconvert.js');
  const link = vmDir('tplaway1');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync('/nowhere/Drive/My template-tplaway1', link); // on a drive that isn't connected
  t.after(() => fs.rmSync(link, { force: true }));
  tools(t, { 'qemu-img': `echo "qemu-img: Could not open '/x/disk.qcow2': Could not open backing file: Could not open '${link}/disk.qcow2': No such file or directory" >&2; exit 1` });
  const said = (e) => e.status === 409 && /linked to a template.*isn't there: \/nowhere\/Drive\/My template-tplaway1\/disk\.qcow2\. Connect its drive/.test(e.message);
  await assert.rejects(run(which('qemu-img'), ['info']), said);
  await assert.rejects(convert(['a', path.join(os.tmpdir(), 'b')], { room: () => {} }), said);
});

test('cloning a locked VM leaves no folder behind', async () => {
  const { clone } = await import('../src/qemu.js');
  const { markEncrypted } = await import('../src/crypt.js');
  fs.mkdirSync(vmDir('lockedsrc'), { recursive: true });
  cleanups.push(() => fs.rmSync(vmDir('lockedsrc'), { recursive: true, force: true }));
  markEncrypted('lockedsrc', true);
  await assert.rejects(clone('lockedsrc', { id: 'lockedcpy', name: 'copy' }), (e) => e.status === 423);
  assert.equal(fs.existsSync(vmDir('lockedcpy')), false);
});

test('a copy of a VM has its TPM too: without it Windows asks for the BitLocker recovery key', async (t) => {
  const { clone, paths } = await import('../src/qemu.js');
  if (!which('qemu-img')) return t.skip('needs qemu-img');
  const spec = { id: 'tpmsrc01', name: 'tpm', os: 'windows', arch: 'x86_64', cpus: 1, memoryMB: 512, diskGB: 1, tpm: true };
  for (const id of ['tpmsrc01', 'tpmcpy01', 'tpmlnk01']) cleanups.push(() => fs.rmSync(vmDir(id), { recursive: true, force: true }));
  const p = paths(spec.id);
  fs.mkdirSync(p.tpmDir, { recursive: true });
  spawnSync(which('qemu-img'), ['create', '-q', '-f', 'qcow2', p.disk, '1G']);
  for (const f of ['tpm2-00.permall', '.lock', 'swtpm.sock']) fs.writeFileSync(path.join(p.tpmDir, f), 'keys');
  await clone(spec.id, { ...spec, id: 'tpmcpy01' });
  await clone(spec.id, { ...spec, id: 'tpmlnk01' }, { linked: true });
  for (const id of ['tpmcpy01', 'tpmlnk01']) assert.deepEqual(fs.readdirSync(paths(id).tpmDir), ['tpm2-00.permall'], id);
});

test('a copy of a template can have a bigger disk, also when it is a full or an encrypted one', async (t) => {
  const { clone, paths } = await import('../src/qemu.js');
  const { encrypt } = await import('../src/qemu-encryption.js');
  const img = which('qemu-img');
  if (!img) return t.skip('needs qemu-img');
  const spec = { id: 'bigsrc01', name: 'big', os: 'linux', arch: 'x86_64', cpus: 1, memoryMB: 512, diskGB: 1 };
  for (const id of ['bigsrc01', 'bigcpy01', 'biglnk01', 'bigsame1', 'bigenc01']) cleanups.push(() => fs.rmSync(vmDir(id), { recursive: true, force: true }));
  fs.mkdirSync(vmDir(spec.id), { recursive: true });
  spawnSync(img, ['create', '-q', '-f', 'qcow2', paths(spec.id).disk, '1G']);
  const size = (id) => JSON.parse(spawnSync(img, ['info', '--output=json', paths(id).disk]).stdout)['virtual-size'] / 1024 ** 3;
  await clone(spec.id, { ...spec, id: 'bigcpy01', diskGB: 3 });
  assert.equal(size('bigcpy01'), 3);
  await clone(spec.id, { ...spec, id: 'biglnk01', diskGB: 3 }, { linked: true });
  assert.equal(size('biglnk01'), 3);
  await clone(spec.id, { ...spec, id: 'bigsame1' });
  assert.equal(size('bigsame1'), 1);
  await encrypt(spec.id, 'long enough 1');
  await clone(spec.id, { ...spec, id: 'bigenc01', diskGB: 3 });
  assert.equal(size('bigenc01'), 3);
  assert.equal(size(spec.id), 1, 'the template stays as it is');
});

test("a file check's Linux VM gets its network settings for the card it really has", async (t) => {
  const { clone, paths } = await import('../src/qemu.js');
  const { identity } = await import('../src/disguise.js');
  const img = which('qemu-img');
  if (!img) return t.skip('needs qemu-img');
  const spec = { id: 'chksrc01', name: 'chk', os: 'linux', arch: 'x86_64', cpus: 1, memoryMB: 512, diskGB: 1 };
  for (const id of ['chksrc01', 'chkfake1', 'chkwoke1', 'chknone1']) cleanups.push(() => fs.rmSync(vmDir(id), { recursive: true, force: true }));
  fs.mkdirSync(vmDir(spec.id), { recursive: true });
  spawnSync(img, ['create', '-q', '-f', 'qcow2', paths(spec.id).disk, '1G']);
  fs.writeFileSync(paths(spec.id).seed, 'of the template');
  const seed = (id) => fs.readFileSync(paths(id).seed, 'latin1');
  const check = { ...spec, cloudInit: null, disguise: true, network: { mode: 'internal', name: 'fakenet' } };
  await clone(spec.id, { ...check, id: 'chkfake1' }, { linked: true });
  assert.ok(seed('chkfake1').includes(`macaddress: "${identity({ ...check, id: 'chkfake1' }).mac}"`), 'it looks like another PC, so its card has another address');
  await clone('chkfake1', { ...check, id: 'chkwoke1', looksLike: 'chkfake1' }, { linked: true });
  assert.equal(seed('chkwoke1'), seed('chkfake1'), 'woken from a ready copy, it has the disc that it knows');
  await clone(spec.id, { ...check, id: 'chknone1', network: { mode: 'none' } }, { linked: true });
  assert.equal(fs.existsSync(paths('chknone1').seed), false, 'nothing to set up without a network');
});

test('image library: a link to a web page is refused, not kept as if it were the image', async () => {
  const isos = await import('../src/isos.js');
  fs.mkdirSync(isoDir(), { recursive: true });
  const web = http.createServer((req, res) => {
    res.setHeader('content-type', req.url === '/page' ? 'text/html; charset=utf-8' : 'application/octet-stream');
    res.end('<html>Choose a mirror</html>');
  }).listen(0, '127.0.0.1');
  cleanups.push(() => web.close());
  await new Promise((r) => web.once('listening', r));
  const get = async (what, name) => {
    const { id } = isos.startDownload(`http://127.0.0.1:${web.address().port}/${what}`, name);
    const now = () => isos.listLibrary().downloads.find((d) => d.id === id);
    while (now().state === 'downloading') await wait(10);
    return now();
  };
  const page = await get('page', 'webpage.iso');
  assert.equal(page.state, 'error');
  assert.match(page.error, /web page, not a file/);
  assert.equal(fs.existsSync(path.join(isoDir(), 'webpage.iso')), false);
  assert.equal((await get('file', 'realfile.iso')).state, 'done');
  fs.rmSync(path.join(isoDir(), 'realfile.iso'));
});

test('a VM that turns off before it answers a command says so at once', async () => {
  const { qmp } = await import('../src/qmp.js');
  const sock = path.join(fs.mkdtempSync('/tmp/vmm-q-'), 'q.sock');
  const vm = net.createServer((c) => {
    c.write('{"QMP":{}}\n');
    c.once('data', () => { c.write('{"return":{}}\n'); c.once('data', () => c.end()); });
  }).listen(sock);
  cleanups.push(() => vm.close(), () => fs.rmSync(path.dirname(sock), { recursive: true, force: true }));
  await new Promise((r) => vm.once('listening', r));
  const from = Date.now();
  await assert.rejects(qmp(sock, 'system_reset'), /turned off before it could answer/);
  assert.ok(Date.now() - from < 3000, 'without waiting for the time limit');
  assert.deepEqual(await qmp(sock, 'quit'), {}, 'told to quit, turning off is the answer');
});

test('image library: nothing new while it is being moved, a finished download never replaces a file, and a cut-off export goes', async (t) => {
  const isos = await import('../src/isos.js');
  const { setStorage } = await import('../src/storage.js');
  fs.mkdirSync(isoDir(), { recursive: true });
  const from = isoDir();
  let go;
  const web = http.createServer((req, res) => { go = () => res.end('downloaded'); }).listen(0, '127.0.0.1');
  cleanups.push(() => web.close());
  await new Promise((r) => web.once('listening', r));
  const { id } = isos.startDownload(`http://127.0.0.1:${web.address().port}/x`, 'raced.iso');
  while (!go) await wait(10);
  fs.writeFileSync(path.join(from, 'raced.iso'), 'already here');
  go();
  const state = () => isos.listLibrary().downloads.find((d) => d.id === id);
  while (state().state === 'downloading') await wait(10);
  assert.match(state().error, /already exists/);
  assert.equal(fs.readFileSync(path.join(from, 'raced.iso'), 'utf8'), 'already here');

  fs.mkdirSync(path.join(from, '.my-vm.export'));
  fs.writeFileSync(path.join(from, '.my-vm.export', 'big.vmdk'), 'x');
  assert.deepEqual(isos.cleanParts(), ['.my-vm.export']);

  // to "another drive", so that it is copied and takes a moment
  const to = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-lib-'));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (a, b) => { if (path.dirname(a) !== path.dirname(b)) throw Object.assign(new Error('other drive'), { code: 'EXDEV' }); return rename(a, b); });
  const moving = setStorage({ isoDir: to, moveIsos: true });
  assert.throws(() => isos.startDownload('http://127.0.0.1:1/x', 'late.iso'), /being moved/);
  await moving;
  assert.ok(fs.existsSync(path.join(to, 'raced.iso')));
  await setStorage({ isoDir: null, moveIsos: true });
  fs.rmSync(path.join(from, 'raced.iso'));
  fs.rmSync(to, { recursive: true, force: true });
});

test('sandbox: a clone that is cut off at the limit of the run is a timeout, not an error', async () => {
  const { howItEnded } = await import('../src/sandbox.js');
  const late = Object.assign(new Error('/bin/sh took too long in the guest'), { status: 504 });
  assert.deepEqual([[late, 0], [late, 5000], [Object.assign(new Error('x'), { timedOut: true }), 9], [new Error('git failed'), 0]]
    .map(([e, msLeft]) => howItEnded(e, { cancelled: false, msLeft })), ['timeout', 'error', 'timeout', 'error']);
  assert.equal(howItEnded(late, { cancelled: true, msLeft: 0 }), 'cancelled');
});

test("a sandbox run goes on when the VM's agent is silent for a moment, and keeps the exit code it was told", async () => {
  const { runCommand } = await import('../src/sandbox.js');
  const { p } = await fakeQemu('sbx0000ddd1', {});
  const log = path.join(process.env.VMM_DATA_DIR, 'sandbox', 'sbx0000ddd1');
  fs.mkdirSync(log, { recursive: true });
  cleanups.push(() => fs.rmSync(log, { recursive: true, force: true }));
  let asked = 0, reads = 0, told = false;
  const agent = net.createServer((c) => {
    c.on('error', () => {});
    c.on('data', (d) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        const { execute, arguments: args } = JSON.parse(line);
        if (execute === 'guest-exec-status' && args.pid === 7 && ++asked === 1) return c.destroy(); // too busy to answer
        if (execute === 'guest-file-open' && ++reads === 1) return c.destroy(); // the end was told, the output wasn't read
        const answer = {
          'guest-sync': () => args.id,
          'guest-exec': () => ({ pid: args.path === '/bin/sh' && args.arg.includes('make') ? 7 : 1 }),
          'guest-exec-status': () => {
            if (args.pid === 1) return { exited: true, exitcode: 0 };
            assert.ok(!told, 'it is told only once');
            told = true;
            return { exited: true, exitcode: 3 };
          },
          'guest-file-open': () => 5,
          'guest-file-read': () => ({ count: 0, 'buf-b64': '', eof: true }),
        }[execute]?.() ?? {};
        c.write(`${JSON.stringify({ return: answer })}\n`);
      }
    });
  });
  await new Promise((r) => agent.listen(p.qga, r));
  cleanups.push(() => agent.close());
  const r = { id: 'sbx0000ddd1', user: 'root', command: 'make', network: 'none' };
  assert.deepEqual(await runCommand(r, {}, p, () => 60_000), { code: 3 });
  assert.equal(asked, 2);
});

test('disk sizes: every disk, rounded up to whole GB', async (t) => {
  const { diskSizes } = await import('../src/qemu-disks.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-img-'));
  // a qemu-img that says what is in the file it is asked about (its last argument)
  fs.writeFileSync(path.join(bin, 'qemu-img'), '#!/bin/sh\nfor f; do :; done\necho "{\\"virtual-size\\": $(cat "$f")}"\n', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
  const p = paths('sizes001');
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.disk, String(3 * 1024 ** 3));
  fs.writeFileSync(path.join(p.dir, 'disk-d2.qcow2'), String(1024 ** 3 + 1));
  assert.deepEqual(await diskSizes('sizes001'), { boot: 3, d2: 2 });
});

test('a VM whose disk file is gone is not given an empty one', async (t) => {
  const { prepare } = await import('../src/qemu-disks.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-img-'));
  // a qemu-img that only makes the file: create -f qcow2 FILE SIZE
  fs.writeFileSync(path.join(bin, 'qemu-img'), '#!/bin/sh\necho new > "$4"\n', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
  const spec = { id: 'gonedisk1', name: 'gone', diskGB: 1, disks: [{ id: 'd1', sizeGB: 1 }] };
  await prepare(spec);
  const p = paths(spec.id);
  const extra = path.join(p.dir, 'disk-d1.qcow2');
  assert.ok(fs.existsSync(p.disk) && fs.existsSync(extra), 'a new VM gets its disks');
  fs.rmSync(p.disk);
  await prepare(spec); // never started: nothing can be lost
  fs.writeFileSync(path.join(p.dir, 'last-command.txt'), 'qemu');
  await prepare(spec);
  for (const f of [p.disk, extra]) {
    fs.renameSync(f, `${f}.away`);
    await assert.rejects(prepare(spec), (e) => e.status === 409 && e.message.includes(`${path.basename(f)} isn't in its folder`));
    assert.ok(!fs.existsSync(f));
    fs.renameSync(`${f}.away`, f);
  }
  await prepare(spec);
});

test('a web page or an empty file saved as a disk image is refused, real images are not', () => {
  const raw = { format: 'raw', 'virtual-size': 4096 };
  assert.throws(() => checkIsImage(raw, 'ubuntu.qcow2'), /isn't a \.qcow2 disk image inside.*get it again/);
  assert.throws(() => checkIsImage(raw, 'old.VMDK'), /isn't a \.VMDK/);
  assert.throws(() => checkIsImage({ format: 'raw', 'virtual-size': 0 }, 'empty.img'), /is empty/);
  checkIsImage(raw, 'disk.img');
  checkIsImage(raw, 'disk.raw');
  checkIsImage(raw, 'disk-flat.vmdk'); // the data half of a VMware disk
  checkIsImage({ format: 'qcow2', 'virtual-size': 4096 }, 'ubuntu.img');
  checkIsImage({ format: 'qcow2', 'virtual-size': 4096 }, 'ubuntu.qcow2');
});

test("sandbox: the command runs as the user where there is no runuser (Alpine), with its folder, settings and exit code", async (t) => {
  const { RUN_AS_USER } = await import('../src/sandbox.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-su-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // a login shell without this computer's own profile
  fs.writeFileSync(path.join(dir, 'bash'), '#!/bin/sh\n[ "$1" = -lc ] || exit 98\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
  // su -s SHELL USER -c COMMAND, and nothing else
  fs.writeFileSync(path.join(dir, 'su'), '#!/bin/sh\n[ "$1 $3 $4" = "-s dev -c" ] || exit 99\nexec "$2" -c "$5"\n', { mode: 0o755 });
  const out = path.join(dir, 'out');
  const command = 'echo "a  b" $A [$VMM_COMMAND]; pwd; exit 5';
  const r = spawnSync('/bin/sh', ['-c', RUN_AS_USER.replace('/work', dir), 'sh', out, command, 'dev'], { env: { PATH: dir, A: '1', HOME: dir } });
  assert.deepEqual([r.status, fs.readFileSync(out, 'utf8')], [5, `a  b 1 []\n${dir}\n`]);
});

test("sandbox: the project is packed without the Mac's ._ files and the folders to skip", async (t) => {
  const { packFolder } = await import('../src/sandbox.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-pack-'));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(project, 'node_modules', 'big.js'), 'x');
  fs.writeFileSync(path.join(project, 'app.js'), 'x');
  // like the Mac's: it packs a ._ file too, unless it's told not to
  fs.writeFileSync(path.join(dir, 'tar'), `#!/bin/sh\n[ "$COPYFILE_DISABLE" = 1 ] || echo x > '${project}/._app.js'\nexec '${which('tar')}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${before}`;
  const tgz = path.join(dir, 'project.tgz');
  await packFolder({ path: project, exclude: ['node_modules'] }, tgz);
  assert.deepEqual(spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).stdout.trim().split('\n').sort(), ['./', './app.js']);
});
