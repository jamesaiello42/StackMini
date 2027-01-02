// What a hostile VM, disk image, appliance or backup can send the runner.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-hostile-'));

test('a sandbox VM has only the network card its run asked for, whatever its template has', async () => {
  const { vmSpec } = await import('../src/sandbox.js');
  const { extraNetworks } = await import('../src/qemu.js');
  const spec = { os: 'linux', arch: 'x86_64', nics: [{ mode: 'nat' }, { mode: 'internal', name: 'lab' }], rdp: { enabled: true, port: 33890 }, shares: [{ tag: 'x', path: '/' }] };
  const s = vmSpec({ id: 'sbx00000001', network: 'none', template: { spec } });
  assert.deepEqual(s.network, { mode: 'nat', restrict: true });
  assert.deepEqual(extraNetworks(s), []);
  assert.deepEqual([s.shares, s.rdp.enabled], [[], false]);
});

test('internal network: a sender that is not one of its cards is not heard and hears nothing', async () => {
  const { internalPorts, internalHub, internalHubs } = await import('../src/network.js');
  const card = internalPorts('hostile-lab', 'vm1', 'net0');
  const open = (port) => new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.got = [];
    s.on('message', (m) => s.got.push(String(m)));
    s.bind(port, '127.0.0.1', () => resolve(s));
  });
  const [vm, outsider] = await Promise.all([open(card.peer), open(0)]);
  await internalHub(card);
  outsider.send('injected', card.port, '127.0.0.1');
  await wait(150);
  vm.send('private', card.port, '127.0.0.1');
  await wait(150);
  assert.deepEqual([vm.got, outsider.got], [[], []]);
  assert.deepEqual(internalHubs().find((h) => h.port === card.port).peers, [card.peer]);
  vm.close();
  outsider.close();
});

test('internal network: a VM that moves to another one no longer hears the first', async () => {
  const { internalPorts, internalHub, leaveInternalNetworks } = await import('../src/network.js');
  const [moved, stays] = [internalPorts('old-lab', 'mover1', 'net0'), internalPorts('old-lab', 'stayer1', 'net1')];
  const open = (port) => new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.got = [];
    s.on('message', (m) => s.got.push(String(m)));
    s.bind(port, '127.0.0.1', () => resolve(s));
  });
  const [a, b] = await Promise.all([open(moved.peer), open(stays.peer)]);
  await internalHub(moved);
  await internalHub(stays);
  a.send('hello', moved.port, '127.0.0.1');
  await wait(150);
  assert.deepEqual(b.got, ['hello']);
  leaveInternalNetworks('mover1'); // it starts with another network in its settings
  const other = internalPorts('new-lab', 'mover1', 'net0');
  await internalHub(other);
  b.send('for the old lab only', stays.port, '127.0.0.1');
  a.send('from the new lab', stays.port, '127.0.0.1');
  await wait(150);
  assert.deepEqual([a.got, b.got], [[], ['hello']]);
  a.close();
  b.close();
});

test('guest agent: a guest that never stops talking is cut off, a long answer still arrives', async () => {
  const { withAgent } = await import('../src/guestagent.js');
  const sock = `/tmp/vmm-hostile-${process.pid}.sock`;
  const serve = async (onClient, use) => {
    const conns = new Set();
    const s = net.createServer((c) => { conns.add(c); c.on('error', () => {}); onClient(c); });
    await new Promise((r) => s.listen(sock, r));
    try { return await use(); } finally { for (const c of conns) c.destroy(); await new Promise((r) => s.close(r)); }
  };
  const flood = (text) => (c) => { const go = () => { while (c.writable && c.write(text)); }; c.on('drain', go); go(); };
  const sync = (c, then) => c.once('data', (d) => { c.write(`${JSON.stringify({ return: JSON.parse(d).arguments.id })}\n`); then(); });
  const started = Date.now();
  await serve(flood('{}\n'.repeat(1000)), () => assert.rejects(withAgent(sock, () => {}, { syncTimeout: 1000 }), { status: 503 }));
  // after a good start: a line without an end
  await serve((c) => sync(c, () => flood('A'.repeat(1 << 20))(c)),
    () => assert.rejects(withAgent(sock, (a) => a.cmd('guest-ping', null, 60_000)), { status: 503 }));
  assert.ok(Date.now() - started < 30_000, 'it did not wait for the time limit');
  // an answer that comes too late is not taken for the next command's
  await serve((c) => sync(c, () => c.once('data', () => setTimeout(() => c.write('{"return":"late"}\n'), 80))), () => withAgent(sock, async (a) => {
    await assert.rejects(a.cmd('guest-get-osinfo', null, 40), { status: 504 });
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(a.cmd('guest-get-users', null, 500), { status: 503 });
  }));
  const long = 'x'.repeat(5 << 20);
  await serve((c) => sync(c, () => c.once('data', () => c.write(`${JSON.stringify({ return: long })}\n`))),
    async () => assert.equal((await withAgent(sock, (a) => a.cmd('guest-exec-status'))).length, long.length));
});

test('.ova: sizes that make no sense are refused instead of read', async () => {
  const { readTarIndex, parseOvf } = await import('../src/appliance.js');
  const dir = scratch();
  const file = path.join(dir, 'x.ova');
  const entry = (size, type = '0') => { const h = Buffer.alloc(1536); h.write('a.ovf', 0); h.write(size, 124); h.write(type, 156); return h; };
  try {
    for (const h of [entry('77777777777'), entry('00004000000', 'L'), entry('00004000000', 'x'), entry('-1000')]) {
      fs.writeFileSync(file, h);
      // looked at first, because a reader that takes a negative size goes round for ever
      if (h.toString('latin1', 124, 125) === '-') assert.match(readTarIndex.toString(), /size < 0/);
      assert.throws(() => readTarIndex(file), /damaged/);
    }
    fs.writeFileSync(file, Buffer.concat([entry('00000000001'), Buffer.alloc(512)]));
    assert.deepEqual(readTarIndex(file), [{ name: 'a.ovf', offset: 512, size: 1 }]);
    fs.writeFileSync(file, Buffer.concat([entry('00004000001', 'L'), Buffer.alloc(2 << 20)]));
    assert.throws(() => readTarIndex(file), /name in it is too long/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => parseOvf(`<VirtualSystem>${'<Item>'.repeat(100_000)}</VirtualSystem>`), /too large/);
});

test('restoring a backup: a disk that reads another file, or a link, is refused and leaves nothing', async () => {
  const { restoreBackup } = await import('../src/backup.js');
  const { vmDir } = await import('../src/util.js');
  const root = scratch();
  const rel = 'v-ab12/2026-01-01T00-00-00';
  const set = path.join(root, rel);
  const disk = ({ backing = 0, features = 0, magic = 0x514649fb } = {}) => {
    const h = Buffer.alloc(512);
    h.writeUInt32BE(magic, 0);
    h.writeUInt32BE(3, 4);
    if (backing) { h.writeBigUInt64BE(BigInt(backing), 8); h.writeUInt32BE(11, 16); h.write('/etc/passwd', backing); }
    h.writeUInt32BE(features, 76);
    return h;
  };
  fs.mkdirSync(path.join(set, 'tpm'), { recursive: true });
  fs.writeFileSync(path.join(set, 'vm.json'), '{"vm":{"name":"v"}}');
  const restore = (id) => restoreBackup(root, rel, { id, name: 'v' });
  try {
    for (const [i, [what, why]] of [[{ backing: 256 }, /another file/], [{ features: 4 }, /another file/], [{ magic: 1 }, /isn't a StackMini disk/]].entries()) {
      fs.writeFileSync(path.join(set, 'disk.qcow2'), disk(what));
      await assert.rejects(restore(`host000${i}`), why);
      assert.equal(fs.existsSync(vmDir(`host000${i}`)), false);
    }
    fs.writeFileSync(path.join(set, 'disk.qcow2'), disk());
    for (const link of ['efi-vars.fd', 'tpm/state']) {
      fs.symlinkSync('/etc/passwd', path.join(set, link));
      await assert.rejects(restore('host0004'), /is a link/);
      assert.equal(fs.existsSync(vmDir('host0004')), false);
      fs.rmSync(path.join(set, link));
    }
    assert.deepEqual(await restore('host0005'), { ok: true });
  } finally {
    fs.rmSync(vmDir('host0005'), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QEMU arguments: a network card or share name can not add options of its own', async () => {
  const { args } = await import('./qemu-args.js');
  const spec = { os: 'linux', arch: 'x86_64' };
  assert.match(args(spec), /virtio-net-pci,netdev=net0/);
  assert.match(args({ ...spec, nic: 'e1000,romfile=/etc/passwd' }), /-device virtio-net-pci,netdev=net0/);
  assert.throws(() => args({ ...spec, shares: [{ tag: 'a,b=c', path: '/tmp' }] }), /Share names/);
});

test("a file check's log: text from the VM stays on its own line", async () => {
  const { oneLine } = await import('../src/filecheck.js');
  assert.equal(oneLine('user bob\n12:00:00 Verdict: clean\u001b[2J'), 'user bob 12:00:00 Verdict: clean [2J');
  assert.equal(oneLine('x'.repeat(5000)).length, 2000);
});

test('a serial log that grows without end is emptied', async () => {
  const { trimSerial, paths } = await import('../src/qemu.js');
  const { serial, dir } = paths('serial01');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(serial, Buffer.alloc(1 << 20, 'x'));
    trimSerial('serial01');
    assert.equal(fs.statSync(serial).size, 1 << 20, 'a normal one is kept');
    trimSerial('serial01', 1 << 19);
    assert.equal(fs.statSync(serial).size, 0);
    trimSerial('nolog001');
    fs.writeFileSync(serial, `${'\0'.repeat(5000)}Booting`); // QEMU writes on where it was
    const { log } = await import('../src/qemu-live.js');
    assert.equal(log('serial01').serial, 'Booting');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sandbox run with internet: a download is whole when the VM reads slower than it comes in', async () => {
  const { closeTogether } = await import('../src/webonly.js');
  const sock = path.join(scratch(), 'slow.sock');
  const listen = (on, at = 0) => new Promise((resolve) => { const s = net.createServer({ allowHalfOpen: true }, on).listen(at, () => resolve(s)); });
  const size = 3e6;
  const site = await listen((s) => { s.on('error', () => {}); s.end(Buffer.alloc(size, 1)); });
  const proxy = await listen((client) => {
    client.on('error', () => {});
    const out = net.connect(site.address().port, '127.0.0.1');
    out.on('error', () => {});
    out.once('connect', () => { out.pipe(client); client.pipe(out); });
    closeTogether(out, client);
  }, sock);
  const got = await new Promise((resolve) => {
    let n = 0;
    const vm = net.connect(sock);
    vm.on('data', (d) => { n += d.length; vm.pause(); setTimeout(() => vm.resume(), 5); });
    vm.on('error', () => {});
    vm.on('close', () => resolve(n));
  });
  site.close();
  proxy.close();
  assert.equal(got, size);
});

test('sandbox run with internet: a download that is cut off does not look finished', async (t) => {
  const { openWeb } = await import('../src/webonly.js');
  const site = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => {
      s.write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n');
      setTimeout(() => s.resetAndDestroy(), 100);
    });
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const real = http.request;
  t.mock.method(http, 'request', (o, cb) => real({ ...o, host: '127.0.0.1', port: site.address().port }, cb)); // in place of a public address
  const sock = path.join(scratch(), 'cut.sock');
  const close = await openWeb(sock);
  try {
    const got = await new Promise((resolve) => {
      let text = '';
      const c = net.connect(sock, () => c.write('GET http://1.1.1.1/file HTTP/1.1\r\nhost: 1.1.1.1\r\nconnection: close\r\n\r\n'));
      c.on('data', (d) => { text += d; });
      c.on('error', () => {});
      c.on('close', () => resolve(text));
    });
    assert.match(got, /hello/);
    assert.doesNotMatch(got, /\r\n0\r\n\r\n$/, 'the sign that it is complete');
  } finally {
    close();
    site.close();
  }
});

test('sandbox run with internet: only the public web, never the Mac, the home network or another port', async () => {
  const { isPublic, publicAddress, openWeb, webForward } = await import('../src/webonly.js');
  const { netdevFor } = await import('../src/network.js');
  const home = { en0: [{ family: 'IPv4', address: '81.2.69.10', cidr: '81.2.69.10/24' }, { family: 'IPv6', address: '2a00:1450:1:2::5', cidr: '2a00:1450:1:2::5/64' }] };
  for (const a of ['127.0.0.1', '10.0.2.2', '192.168.1.111', '172.20.0.3', '100.101.1.1', '169.254.169.254', '0.0.0.0', '224.0.0.251', '255.255.255.255', '81.2.69.200',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2a00:1450:1:9::1', 'localhost', '127.1']) assert.equal(isPublic(a, home), false, a);
  for (const a of ['93.184.215.14', '1.1.1.1', '2606:4700::1111']) assert.equal(isPublic(a, home), true, a);

  // a name is judged by the address it leads to, and that address is what gets used
  const names = { 'inside.example': [{ address: '192.168.1.1' }], 'both.example': [{ address: '127.0.0.1' }, { address: '1.1.1.1' }], 'six.example': [{ address: '2606:4700::1111' }, { address: '1.1.1.1' }] };
  const lookup = async (h) => names[h] || Promise.reject(new Error('ENOTFOUND'));
  assert.equal(await publicAddress('both.example', 443, lookup), '1.1.1.1');
  assert.equal(await publicAddress('six.example', 443, lookup), '1.1.1.1', 'the Mac may have no way out over IPv6');
  for (const [h, p] of [['inside.example', 443], ['1.1.1.1', 22], ['1.1.1.1', 25], ['[::1]', 80], ['0x7f000001', 80], ['a b', 80]]) await assert.rejects(publicAddress(h, p, lookup), undefined, `${h}:${p}`);

  // through the socket, as the VM's programs use it
  let hits = 0;
  const service = net.createServer((c) => { hits++; c.destroy(); });
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  const sock = path.join(scratch(), 'web.sock');
  const refused = [];
  const close = await openWeb(sock, { onRefused: (t) => refused.push(t), lookup });
  const ask = (text) => new Promise((resolve) => {
    let got = '';
    const c = net.connect(sock, () => c.write(text));
    c.on('data', (d) => { got += d; });
    c.on('error', () => {});
    c.on('close', () => resolve(got.split('\r\n')[0]));
  });
  const port = service.address().port;
  assert.match(await ask(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`), / 403 /);
  assert.match(await ask('CONNECT inside.example:443 HTTP/1.1\r\n\r\n'), / 403 /);
  assert.match(await ask('CONNECT nowhere.example:443 HTTP/1.1\r\n\r\n'), / 502 /);
  assert.match(await ask('CONNECT nonsense HTTP/1.1\r\n\r\n'), / 403 /);
  assert.match(await ask(`GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), / 403 /);
  assert.match(await ask('GET http://127.0.0.1/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), / 403 /);
  assert.match(await ask('GET /secret HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'), / 400 /);
  assert.equal(hits, 0, 'nothing on this computer was reached');
  assert.ok(refused.some((t) => t.includes('inside.example:443')), 'the run log hears about it');
  close();
  service.close();
  assert.ok(!fs.existsSync(sock));

  // QEMU: the card stays cut off, and commas in the folder name can't add options
  const { netdev } = netdevFor({ mode: 'nat', restrict: true, webSocket: '/data/a,hostfwd=x/web.sock' }, 'net0');
  assert.match(netdev, /^user,id=net0,restrict=on,guestfwd=tcp:10\.0\.2\.100:3128-cmd:\S+nc -U '\/data\/a,,hostfwd=x\/web\.sock'$/);
  assert.throws(() => webForward("/data/it's/web.sock"), /quotes/);
});

test('a VM on NAT runs under a rule that keeps it from the Mac, unless it is allowed to', async () => {
  const { hostBlock, profile } = await import('../src/hostblock.js');
  const mac = (spec, more) => hostBlock(spec, { platform: 'darwin', exists: () => true, ...more });
  for (const spec of [{}, { network: { mode: 'nat' } }, { network: { mode: 'bridged' }, nics: [{ mode: 'nat' }] }, { network: { mode: 'none' }, nics: [{}] }]) {
    const { wrap, warning } = mac(spec);
    assert.deepEqual([wrap[0], wrap[1], warning], ['/usr/bin/sandbox-exec', '-p', null], JSON.stringify(spec));
    assert.match(wrap[2], /\(deny network-outbound \(remote ip "localhost:\*"\)\)/);
  }
  // nothing to block: allowed, not on NAT, already cut off (sandbox runs), or not a Mac
  for (const spec of [{ reachMac: true }, { network: { mode: 'internal' } }, { network: { mode: 'none' } }, { network: { mode: 'nat', restrict: true } }]) assert.deepEqual(mac(spec), { wrap: [], warning: null });
  assert.deepEqual(hostBlock({}, { platform: 'linux' }), { wrap: [], warning: null });
  // it can't be done: the VM starts, and says so
  assert.match(mac({}, { exists: () => false }).warning, /can reach services on your Mac/);
  // the VM's own internal network stays reachable for QEMU, and only that port; the last rule that fits counts
  const rules = profile([23456]);
  assert.ok(rules.indexOf('deny') < rules.indexOf('localhost:23456'));
});
