// macOS and Rosetta VMs (Tart).
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lanAddresses, guestHostname, hostnameShared, ipByHostname, linuxSeed } from '../src/tart.js';

test('macOS (Tart): an install cut off by a runner restart shows as failed, not "Installing" forever', async () => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const id = 'tartcut1';
  fs.mkdirSync(vmDir(id), { recursive: true });
  fs.writeFileSync(`${vmDir(id)}/tart-state.json`, JSON.stringify({ state: 'creating' }));
  const st = tart.status(id);
  assert.equal(st.install, 'error');
  assert.match(st.installError, /runner restarted/);
  await assert.rejects(tart.start({ id, os: 'macos' }), (e) => e.status === 409 && e.message === 'VM is not ready');
  await assert.rejects(tart.setTemplate(id, true), /not ready/);
  await assert.rejects(tart.clone(id, { id: 'tartcut2' }), /not ready/);
  assert.ok(!fs.existsSync(vmDir('tartcut2')));
  fs.writeFileSync(`${vmDir(id)}/tart-state.json`, JSON.stringify({ state: 'ready' }));
  assert.equal(tart.status(id).install, 'ready');
  fs.rmSync(vmDir(id), { recursive: true, force: true });
});

test('macOS (Tart): the console is still found when Tart has written much to its log', async () => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const id = 'tartlog1';
  fs.mkdirSync(vmDir(id), { recursive: true });
  fs.writeFileSync(`${vmDir(id)}/tart-run.log`, 'Opening vnc://:some-word@127.0.0.1:5901...\n');
  const want = { host: '127.0.0.1', port: 5901, password: 'some-word' };
  assert.deepEqual(tart.consoleTarget(id), want);
  fs.appendFileSync(`${vmDir(id)}/tart-run.log`, 'a warning of the system\n'.repeat(3000));
  assert.deepEqual(tart.consoleTarget(id), want);
  fs.rmSync(vmDir(id), { recursive: true, force: true });
});

test('VNC screenshot client: DES, the VNC password answer and PNG output', async (t) => {
  const { desEncryptBlock, vncAuthResponse, encodePng, vncScreenshot } = await import('../src/vncshot.js');
  // FIPS 46 worked example
  assert.equal(desEncryptBlock(Buffer.from('133457799BBCDFF1', 'hex'), Buffer.from('0123456789ABCDEF', 'hex')).toString('hex'), '85e813540f0ab405');
  // same answer as `openssl enc -des-ecb` with the bit-reversed password as key
  assert.equal(vncAuthResponse('secret12', Buffer.from('00112233445566778899aabbccddeeff', 'hex')).toString('hex'), '817402416b165d7ade9c46b5faa42370');
  const png = encodePng(2, 1, Buffer.from([255, 0, 0, 0, 0, 255]));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');

  // a fake Apple-style VNC server: password auth, 2x1 frame, and it hangs up unless the
  // client announces the ExtendedDesktopSize pseudo-encoding
  const net = await import('node:net');
  const password = 'pw-123';
  let size = [2, 1];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let stage = 0; const challenge = Buffer.alloc(16, 7);
    sock.write('RFB 003.008\n');
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage === 0 && buf.length >= 12) { buf = buf.subarray(12); sock.write(Buffer.from([1, 2])); stage = 1; continue; }
        if (stage === 1 && buf.length >= 1) { buf = buf.subarray(1); sock.write(challenge); stage = 2; continue; }
        if (stage === 2 && buf.length >= 16) {
          const ok = buf.subarray(0, 16).equals(vncAuthResponse(password, challenge)); buf = buf.subarray(16);
          sock.write(Buffer.from([0, 0, 0, ok ? 0 : 1])); if (!ok) return sock.end(); stage = 3; continue;
        }
        if (stage === 3 && buf.length >= 1) {
          buf = buf.subarray(1);
          const init = Buffer.alloc(24); init.writeUInt16BE(size[0], 0); init.writeUInt16BE(size[1], 2);
          Buffer.from('2018000100ff00ff00ff100800000000', 'hex').copy(init, 4); init.writeUInt32BE(0, 20);
          sock.write(init); stage = 4; continue;
        }
        if (stage === 4 && buf.length >= 4 && buf.length >= 4 + buf.readUInt16BE(2) * 4) {
          const n = buf.readUInt16BE(2); const encs = []; for (let i = 0; i < n; i++) encs.push(buf.readInt32BE(4 + i * 4));
          buf = buf.subarray(4 + n * 4);
          if (!encs.includes(-308)) return sock.destroy();
          stage = 5; continue;
        }
        if (stage === 5 && buf.length >= 10) {
          buf = buf.subarray(10);
          const head = Buffer.from([0, 0, 0, 1]); const rect = Buffer.alloc(12); rect.writeUInt16BE(size[0], 4); rect.writeUInt16BE(size[1], 6);
          sock.write(Buffer.concat([head, rect, size[0] === 2 ? Buffer.from([0, 0, 255, 0, 255, 0, 0, 0]) : Buffer.alloc(size[0] * size[1] * 4)])); // red, blue (BGRX little-endian)
          stage = 6; continue;
        }
        break;
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => server.close());
  const shot = await vncScreenshot({ host: '127.0.0.1', port, password });
  assert.equal(shot.subarray(1, 4).toString(), 'PNG');
  assert.equal(shot.readUInt32BE(16), 2); assert.equal(shot.readUInt32BE(20), 1);
  const zlib = await import('node:zlib');
  const idat = shot.indexOf('IDAT');
  const rows = zlib.inflateSync(shot.subarray(idat + 4, idat + 4 + shot.readUInt32BE(idat - 4)));
  assert.deepEqual([...rows], [0, 255, 0, 0, 0, 0, 255], 'red then blue');
  await assert.rejects(vncScreenshot({ host: '127.0.0.1', port, password: 'wrong' }), /password rejected/);

  // a Retina screen is 60 MB in thousands of pieces: they are joined once, not at every piece
  size = [5120, 2880];
  const { concat } = Buffer;
  let copied = 0;
  Buffer.concat = (list, n) => { const b = concat(list, n); copied += b.length; return b; };
  try {
    const big = await vncScreenshot({ host: '127.0.0.1', port, password }, { timeoutMs: 60000 });
    assert.equal(big.readUInt32BE(16), 5120);
  } finally { Buffer.concat = concat; }
  assert.ok(copied < 5120 * 2880 * 4 * 4, `${copied} bytes copied`);
});

test('macOS (Tart): Shut down asks macOS and never pulls the plug', async () => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const dir = vmDir('tartstop1');
  fs.mkdirSync(dir, { recursive: true });
  // stands in for `tart run`: says when it is asked to shut down, and stays up like macOS's question does
  const child = spawn(process.execPath, ['-e', "process.on('SIGUSR2', () => console.log('asked')); setInterval(() => {}, 1000); console.log('up')"]);
  try {
    assert.match(String((await once(child.stdout, 'data'))[0]), /up/);
    fs.writeFileSync(`${dir}/tart.pid`, String(child.pid));
    const asked = once(child.stdout, 'data');
    const r = await tart.stop('tartstop1');
    assert.match(String((await asked)[0]), /asked/);
    assert.match(r.note, /console/, 'the page can say where to answer');
    assert.equal(tart.status('tartstop1').running, true, 'still running until macOS shuts down');
    const gone = once(child, 'exit');
    await tart.stop('tartstop1', { force: true });
    assert.equal((await gone)[1], 'SIGKILL', 'Force off still works');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS (Tart): a running NAT VM with no address is flagged only after 3 minutes', async () => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const path = await import('node:path');
  const dir = vmDir('tartnoip1');
  fs.mkdirSync(dir, { recursive: true });
  // a live program stands in for tart run, with the VM's name on its command line as the real one has:
  // on a computer that started less than 4 minutes ago, the pid file below is older than the start
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'vmm-tartnoip1'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'tart.pid'), String(child.pid));
  fs.writeFileSync(path.join(dir, 'net.json'), JSON.stringify({ mode: 'nat' }));
  assert.equal(tart.status('tartnoip1').noAddress, false, 'just started: give DHCP time');
  const old = new Date(Date.now() - 4 * 60_000);
  fs.utimesSync(path.join(dir, 'tart.pid'), old, old);
  assert.equal(tart.status('tartnoip1').noAddress, true);
  fs.writeFileSync(path.join(dir, 'net.json'), JSON.stringify({ mode: 'bridged' }));
  assert.equal(tart.status('tartnoip1').noAddress, false, 'bridged VMs get their address from the router');
  assert.equal(tart.status('tartnoip1').addressUnseen, true, 'but the page says so when StackMini can\'t see it');
  assert.equal(tart.status('tartnoip1').ipUnconfirmed, null, 'no address from the router either');
  fs.utimesSync(path.join(dir, 'tart.pid'), new Date(), new Date());
  assert.equal(tart.status('tartnoip1').addressUnseen, false);
  child.kill();
  fs.rmSync(dir, { recursive: true });
});

test('lanAddresses: the /24 around the Mac, never more, without the Mac itself', () => {
  const ifs = (address, netmask) => ({ en1: [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address, netmask, internal: false }] });
  const l = lanAddresses('en1', ifs('192.168.1.50', '255.255.255.0'));
  assert.equal(l.length, 253);
  assert.equal(l[0], '192.168.1.1');
  assert.equal(l.at(-1), '192.168.1.254');
  assert.ok(!l.includes('192.168.1.50'));
  // a /16 is cut down to the Mac's /24
  const big = lanAddresses('en1', ifs('10.5.7.9', '255.255.0.0'));
  assert.equal(big.length, 253);
  assert.ok(big.every((a) => a.startsWith('10.5.7.')));
  // a /30: just the other host
  assert.deepEqual(lanAddresses('en1', ifs('172.16.0.1', '255.255.255.252')), ['172.16.0.2']);
  assert.deepEqual(lanAddresses('en9', ifs('192.168.1.50', '255.255.255.0')), []);
});

test('macOS (Tart): a bigger disk in Settings makes the disk bigger at the next start, and never smaller', async (t) => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const home = fs.mkdtempSync('/tmp/vmm-tart-');
  const before = { PATH: process.env.PATH, TART_HOME: process.env.TART_HOME };
  Object.assign(process.env, { PATH: `${home}:${before.PATH}`, TART_HOME: home });
  t.after(() => {
    process.env.PATH = before.PATH;
    if (before.TART_HOME === undefined) delete process.env.TART_HOME; else process.env.TART_HOME = before.TART_HOME;
    for (const d of [home, vmDir('tartgrow1')]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.writeFileSync(`${home}/tart`, `#!/bin/sh\necho "$*" >> ${home}/asked\n`, { mode: 0o755 });
  fs.mkdirSync(vmDir('tartgrow1'), { recursive: true });
  fs.writeFileSync(`${vmDir('tartgrow1')}/tart-state.json`, JSON.stringify({ state: 'ready' }));
  const disk = `${home}/vms/vmm-tartgrow1/disk.img`;
  fs.mkdirSync(`${home}/vms/vmm-tartgrow1`, { recursive: true });
  fs.writeFileSync(disk, '');
  fs.truncateSync(disk, 80e9); // takes no space
  const asked = async (diskGB) => {
    fs.rmSync(`${home}/asked`, { force: true });
    await assert.rejects(tart.start({ id: 'tartgrow1', os: 'macos', cpus: 4, memoryMB: 8192, diskGB }), /tart run exited/);
    return fs.readFileSync(`${home}/asked`, 'utf8').split('\n').filter((l) => l.includes('--disk-size'));
  };
  assert.deepEqual(await asked(120), ['set vmm-tartgrow1 --disk-size 120']);
  assert.deepEqual(await asked(80), []);
  assert.deepEqual(await asked(40), []);
  // one from a cloud image was made in GB of 1024³: 20 to 21 is more than 21 of Tart's GB already
  fs.truncateSync(disk, 20 * 1024 ** 3);
  for (const [gb, now] of [[21, 21], [20, 21]]) {
    await assert.rejects(tart.start({ id: 'tartgrow1', os: 'linux', cpus: 2, memoryMB: 2048, diskGB: gb }), /tart run exited/);
    assert.equal(fs.statSync(disk).size, now * 1024 ** 3);
  }
});

test("macOS (Tart): a tart that can't run is an error of that start, not the end of the runner", async (t) => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const home = fs.mkdtempSync('/tmp/vmm-tart-');
  const before = process.env.PATH;
  process.env.PATH = `${home}:${before}`;
  t.after(() => { process.env.PATH = before; for (const d of [home, vmDir('tartgone1')]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(`${home}/tart`, `#!${home}/gone\n`, { mode: 0o755 });
  fs.mkdirSync(vmDir('tartgone1'), { recursive: true });
  fs.writeFileSync(`${vmDir('tartgone1')}/tart-state.json`, JSON.stringify({ state: 'ready' }));
  await assert.rejects(tart.start({ id: 'tartgone1', os: 'macos', cpus: 4, memoryMB: 8192 }), /tart could not be started: .*ENOENT/);
});

test('a third macOS VM: says what to do, not what Tart printed', async () => {
  const { startFailure } = await import('../src/tart.js');
  const e = startFailure('vnc://x\nThe number of VMs exceeds the system limit (other running VMs: vmm-aaaa0001, vmm-aaaa0002)');
  assert.deepEqual([e.status, e.message.includes('Shut one of them down')], [409, true]);
  assert.match(startFailure('no such image').message, /^tart run exited: no such image$/);
});

test('bridged macOS VM: with the ARP table hidden, its address from the agent in the VM', async (t) => {
  const { findIp } = await import('../src/tart.js');
  const bin = fs.mkdtempSync('/tmp/vmm-tart-');
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
  const tart = (arp, agent) => fs.writeFileSync(`${bin}/tart`, `#!/bin/sh\ncase "$*" in *resolver=arp) ${arp};; *resolver=agent) ${agent};; *) echo 192.168.64.5;; esac\n`, { mode: 0o755 });
  tart('echo "no IP address found" >&2; exit 1', 'echo 192.168.1.57');
  assert.deepEqual(await findIp('macagent', 'bridged'), { ip: '192.168.1.57' });
  tart('echo 192.168.1.58', 'echo 192.168.1.57');
  assert.deepEqual(await findIp('macagent', 'bridged'), { ip: '192.168.1.58' }, 'the ARP table goes first');
  tart('exit 1', 'echo "something else"');
  assert.deepEqual(await findIp('macagent', 'bridged'), { ip: null }, 'only an address counts');
  tart('exit 1', 'exit 1');
  assert.deepEqual(await findIp('macagent', 'bridged'), { ip: null });
  assert.deepEqual(await findIp('macagent', 'nat'), { ip: '192.168.64.5' });
});

test('bridged macOS VM, Automatic: the connection that is in use, not always en0', async () => {
  const { autoInterface } = await import('../src/network.js');
  const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal });
  assert.equal(autoInterface({ lo0: [v4('127.0.0.1', true)], en0: [v4('192.168.1.5')], en1: [v4('192.168.1.6')] }), 'en0');
  assert.equal(autoInterface({ lo0: [v4('127.0.0.1', true)], en1: [v4('192.168.1.6')], utun4: [v4('10.5.0.2')] }), 'en1', 'no cable in: Wi-Fi, and never the VPN');
  assert.equal(autoInterface({ en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }], en5: [v4('169.254.3.4')], en1: [v4('192.168.1.6')] }), 'en1', 'one without a real address is not in use');
  assert.equal(autoInterface({}), 'en0');
});

test('bridged Linux VM: its address from the router by host name, when the ARP table is hidden', async () => {
  const ifaces = { en1: [{ family: 'IPv4', address: '192.168.1.50', netmask: '255.255.255.0', internal: false }] };
  const asked = [];
  const by = (addresses, up = true) => ipByHostname('my-vm', 'en1', {
    ifaces, ping: async (ip) => { asked.push(ip); return up; }, lookup: async () => addresses.map((address) => ({ address, family: 4 })),
  });
  assert.deepEqual(await by(['192.168.1.179']), { ip: '192.168.1.179', answers: true });
  assert.deepEqual(asked, ['192.168.1.179']);
  assert.deepEqual(await by(['192.168.1.179'], false), { ip: '192.168.1.179', answers: false }, 'an old lease, or a VM the Mac can\'t reach: never passed off as confirmed');
  assert.equal(await by(['203.0.113.7']), null, 'not on the bridged network (a VPN or provider DNS)');
  assert.equal(await by(['192.168.1.50']), null, 'the Mac itself');
  assert.equal(await by(['192.168.1.179', '192.168.1.180']), null, 'two machines with this name');
  assert.equal(await ipByHostname('my-vm', 'en1', { ifaces, lookup: async () => { throw new Error('ENOTFOUND'); } }), null);
  assert.equal(await ipByHostname(null, 'en1', { ifaces }), null);

  const { vmDir } = await import('../src/util.js');
  // the name comes from the cloud-init seed; a clone has no seed and keeps it in its state
  fs.mkdirSync(vmDir('ipname1'), { recursive: true });
  fs.writeFileSync(`${vmDir('ipname1')}/seed.iso`, linuxSeed({ id: 'ipname1', name: 'My IP Box', rosetta: true }));
  assert.equal(guestHostname('ipname1'), 'my-ip-box');
  assert.equal(hostnameShared('ipname1', 'my-ip-box'), false);
  fs.mkdirSync(vmDir('ipname2'), { recursive: true });
  assert.equal(guestHostname('ipname2'), null);
  fs.writeFileSync(`${vmDir('ipname2')}/tart-state.json`, JSON.stringify({ state: 'ready', hostname: 'my-ip-box' }));
  assert.equal(guestHostname('ipname2'), 'my-ip-box');
  assert.equal(hostnameShared('ipname1', 'my-ip-box'), true);
  for (const id of ['ipname1', 'ipname2']) fs.rmSync(vmDir(id), { recursive: true });
});

test('Rosetta (Tart): a VM made from a template gets its own user, password and host name', async (t) => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const home = fs.mkdtempSync('/tmp/vmm-tart-');
  const before = { PATH: process.env.PATH, TART_HOME: process.env.TART_HOME };
  Object.assign(process.env, { PATH: `${home}:${before.PATH}`, TART_HOME: home });
  t.after(() => {
    process.env.PATH = before.PATH;
    if (before.TART_HOME === undefined) delete process.env.TART_HOME; else process.env.TART_HOME = before.TART_HOME;
    for (const d of [home, vmDir('tarttpl1'), vmDir('tartnew1')]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.writeFileSync(`${home}/tart`, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.mkdirSync(vmDir('tarttpl1'), { recursive: true });
  fs.writeFileSync(`${vmDir('tarttpl1')}/tart-state.json`, JSON.stringify({ state: 'ready', hostname: 'the-template' }));
  await tart.clone('tarttpl1', { id: 'tartnew1', name: 'New box', os: 'linux', rosetta: true, cpus: 2, memoryMB: 2048, cloudInit: { username: 'sam', passwordHash: '$6$salt$hash' } });
  const seed = fs.readFileSync(`${vmDir('tartnew1')}/seed.iso`, 'latin1');
  assert.match(seed, /instance-id: vmm-tartnew1-/);
  assert.match(seed, /name: "sam"[\s\S]*passwd: "\$6\$salt\$hash"/);
  assert.match(seed, /What=rosetta/);
  assert.equal(guestHostname('tartnew1'), 'new-box');
});
