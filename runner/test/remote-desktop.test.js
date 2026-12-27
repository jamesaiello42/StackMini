// Remote Desktop: its forwards, the tunnel to guacd, the certificate and saved passwords.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { args } from './qemu-args.js';

test('Remote Desktop: a forward on the Mac\'s loopback only, for Windows VMs on NAT', async () => {
  const { rdpForward, rdpFile, parseRdpOutput, ENABLE_SCRIPT } = await import('../src/rdp.js');
  const win = { os: 'windows', arch: 'aarch64', rdp: { enabled: true, port: 33890 } };
  const a = args({ ...win, portForwards: [{ host: 2222, guest: 22 }] });
  assert.match(a, /user,id=net0,hostfwd=tcp::2222-:22,hostfwd=tcp:127\.0\.0\.1:33890-:3389 /);
  // off, not Windows, no port, a port below 1024, bridged or no-internet: no forward
  for (const s of [{ ...win, rdp: { enabled: false, port: 33890 } }, { ...win, os: 'linux' }, { ...win, rdp: { enabled: true } },
    { ...win, rdp: { enabled: true, port: 80 } }, { ...win, network: { mode: 'bridged' } }, { ...win, network: { mode: 'nat', restrict: true } }]) {
    assert.equal(rdpForward(s), '', JSON.stringify(s));
  }
  assert.doesNotMatch(args({ os: 'windows', arch: 'aarch64' }), /3389/);
  // the .rdp file names only the loopback forward and the user; never a password
  const f = rdpFile({ port: 33890, user: 'vmtest\r\npassword 51:b:x' });
  assert.match(f, /^full address:s:127\.0\.0\.1:33890\r\n/);
  assert.match(f, /\r\nusername:s:vmtestpassword 51:b:x\r\n/, 'line breaks in the user name are dropped');
  assert.doesNotMatch(f, /^password/m);
  assert.throws(() => rdpFile({ port: 22 }), /bad RDP port/);
  assert.deepEqual(parseRdpOutput('EDITION:Professional\r\nRDP:on\r\n'), { edition: 'Professional', home: false, on: true });
  assert.deepEqual(parseRdpOutput('EDITION:Core\r\nRDP:home\r\n'), { edition: 'Core', home: true, on: false });
  assert.deepEqual(parseRdpOutput('EDITION:Enterprise\r\nDENY:1\r\n'), { edition: 'Enterprise', home: false, on: false });
  assert.deepEqual(parseRdpOutput('EDITION:Enterprise\r\nDENY:0\r\n'), { edition: 'Enterprise', home: false, on: true });
  assert.match(ENABLE_SCRIPT, /fDenyTSConnections -Value 0/);
  assert.match(ENABLE_SCRIPT, /UserAuthentication -Value 1/, 'Network Level Authentication stays on');
});

test('Remote Desktop from my network: the Mac\'s private LAN address only, opened through the monitor', async () => {
  const { lanAddress, lanForwardCommand } = await import('../src/rdp.js');
  const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal });
  // en0 before en1 (numeric order), loopback, VPN (utun), bridges and public addresses skipped
  assert.equal(lanAddress({ lo0: [v4('127.0.0.1', true)], utun3: [v4('10.8.0.2')], bridge100: [v4('192.168.64.1')],
    en10: [v4('192.168.9.9')], en1: [v4('192.168.1.50')], en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }] }), '192.168.1.50');
  assert.equal(lanAddress({ en0: [v4('8.8.8.8')], en1: [v4('172.20.1.4')] }), '172.20.1.4');
  assert.equal(lanAddress({ en0: [v4('203.0.113.5')], lo0: [v4('127.0.0.1', true)] }), null, 'no home network: nothing opens');
  assert.equal(lanAddress({}), null);
  assert.equal(lanForwardCommand('add', '192.168.1.50', 33890), 'hostfwd_add net0 tcp:192.168.1.50:33890-:3389');
  assert.equal(lanForwardCommand('remove', '192.168.1.50', 33890), 'hostfwd_remove net0 tcp:192.168.1.50:33890');
  for (const [a, port] of [['0.0.0.0', 33890], ['8.8.8.8', 33890], ['192.168.1.50 info', 33890], ['192.168.1.50', 22], ['192.168.1.50', '33890; quit']]) {
    assert.throws(() => lanForwardCommand('add', a, port), /bad Remote Desktop network address/, `${a} ${port}`);
  }
  // the command line keeps only the loopback forward: the LAN one is added live after start
  const a = args({ os: 'windows', arch: 'aarch64', rdp: { enabled: true, port: 33890, lan: true } });
  assert.match(a, /hostfwd=tcp:127\.0\.0\.1:33890-:3389/);
  assert.doesNotMatch(a, /hostfwd=tcp:(?!127\.0\.0\.1)[\d.]+:33890/);
});

test('Remote Desktop tunnel: Guacamole instructions, fixed connect parameters, one-time tickets', async () => {
  const { encode, Parser, connectArgs, Tickets, AUDIO_TYPES, IMAGE_TYPES } = await import('../src/guac.js');
  // pictures in formats every browser decodes quickly; WebP left out while freezes are looked into
  assert.deepEqual(IMAGE_TYPES, ['image/png', 'image/jpeg']);
  assert.match(fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8'), /guac\.encode\('image', \.\.\.guac\.IMAGE_TYPES\)/);
  // the handshake offers the formats the page plays, or guacd sends no sound at all
  assert.deepEqual(AUDIO_TYPES, ['audio/L8', 'audio/L16']);
  assert.equal(encode('audio', ...AUDIO_TYPES), '5.audio,8.audio/L8,9.audio/L16;');
  assert.match(fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8'), /guac\.encode\('audio', \.\.\.guac\.AUDIO_TYPES\)/);
  assert.equal(encode('size', 1024, 768), '4.size,4.1024,3.768;');
  assert.equal(encode('', 'abc'), '0.,3.abc;');
  assert.equal(encode('name', 'héllo 😀'), '4.name,7.héllo 😀;', 'lengths count code points');
  const p = new Parser();
  assert.deepEqual(p.push('4.args,13.VERSION_1_5_0,8.hos'), []);
  assert.deepEqual(p.push('tname,4.port;5.ready,1.x;4.nam'), [['args', 'VERSION_1_5_0', 'hostname', 'port'], ['ready', 'x']]);
  assert.deepEqual(p.push('e,2.😀😀;'), [['name', '😀😀']]);
  assert.throws(() => new Parser().push('x.y;'), /bad Guacamole/);
  // only the VM's own forward; certificate checks stay on (never ignore-cert)
  const names = ['VERSION_1_5_0', 'hostname', 'port', 'username', 'password', 'security', 'ignore-cert', 'cert-fingerprints', 'enable-drive', 'enable-wallpaper', 'resize-method', 'unknown'];
  const v = connectArgs(names, { host: 'host.docker.internal', port: 33890, username: 'me', password: 'pw', fingerprints: 'sha256:aa' });
  assert.deepEqual(v, ['VERSION_1_5_0', 'host.docker.internal', '33890', 'me', 'pw', 'nla', '', 'sha256:aa', '', 'true', 'reconnect', '']);
  let t = 0;
  const tk = new Tickets({ now: () => t });
  const id = tk.create('vm1', { username: 'me' });
  assert.equal(tk.take(id, 'vm2'), null, 'another VM');
  const id2 = tk.create('vm1', { username: 'me' });
  assert.deepEqual(tk.take(id2, 'vm1'), { username: 'me' });
  assert.equal(tk.take(id2, 'vm1'), null, 'once only');
  const id3 = tk.create('vm1', {});
  t += 61_000;
  assert.equal(tk.take(id3, 'vm1'), null, 'expired');
  const { pinnedFingerprints } = await import('../src/rdp.js');
  const dir = fs.mkdtempSync('/tmp/rdpcert-');
  assert.equal(pinnedFingerprints(dir), '');
  const fp = 'sha256:' + Array.from({ length: 32 }, () => 'ab').join(':');
  fs.writeFileSync(`${dir}/rdp-cert.json`, JSON.stringify({ fingerprints: [fp, 'sha256:bad', 'x;y'] }));
  assert.equal(pinnedFingerprints(dir), fp);
});

test('Remote Desktop tunnel: guacd output goes on in whole instructions only', async () => {
  const { encode, Framer } = await import('../src/guac.js');
  const stream = encode('blob', '3', 'QUJD'.repeat(500)) + encode('name', 'Zoë 🎮, a;b') + encode('sync', '1797810000') + encode('end', '3');
  // cut anywhere, even between the halves of the emoji, the output is the same whole instructions
  for (const step of [1, 2, 3, 7, 64, 1000, stream.length]) {
    const f = new Framer();
    let out = '';
    for (let i = 0; i < stream.length; i += step) {
      const piece = f.push(stream.slice(i, i + step));
      // every piece sent on ends exactly at an instruction's end, so a ping answer can follow it
      if (piece) assert.equal(piece.at(-1), ';');
      out += piece;
    }
    assert.equal(out, stream, `pieces of ${step}`);
    assert.equal(f.held, '');
  }
  const f = new Framer();
  assert.equal(f.push('4.sync,3.12'), '');
  assert.equal(f.push('3;5.ready'), '4.sync,3.123;');
  assert.throws(() => new Framer().push('4.sync:3.123;'), /bad Guacamole/);
  assert.throws(() => new Framer().push('x.sync;'), /bad Guacamole/);
  // the runner forwards through the framer, and passes on what came after "ready" in the same piece
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(src, /framer\.push\(text\)/);
  assert.match(src, /if \(ready\) return forward\(text\)/);
  assert.match(src, /ins\.slice\(k \+ 1\)/);
});

test('Remote Desktop certificate: read inside Windows, pinned for guacd', async () => {
  const { parseCertOutput, savePinned, pinnedFingerprints, CERT_SCRIPT } = await import('../src/rdp.js');
  assert.ok(CERT_SCRIPT.includes("Cert:\\LocalMachine\\Remote Desktop"));
  const hex = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(':');
  assert.equal(parseCertOutput(`noise\r\nCERT:${hex.toUpperCase()}\r\n`), `sha256:${hex}`);
  assert.equal(parseCertOutput('CERT:none'), null);
  assert.equal(parseCertOutput('CERT:aa:bb'), null);
  const dir = fs.mkdtempSync('/tmp/rdppin-');
  savePinned(dir, `sha256:${hex}`);
  assert.equal(pinnedFingerprints(dir), `sha256:${hex}`);
  assert.equal(fs.statSync(`${dir}/rdp-cert.json`).mode & 0o777, 0o600);
});

test('Remote Desktop certificate: a new one that Windows made is noticed, and an agent that is silent changes nothing', async () => {
  const { currentPin } = await import('../src/rdp.js');
  const dir = fs.mkdtempSync('/tmp/rdppin-');
  const print = (byte) => `sha256:${Array(32).fill(byte).join(':')}`;
  let reads = 0;
  const says = (fingerprint) => async () => { reads++; return fingerprint; };
  const silent = async () => { reads++; throw new Error('no agent'); };
  assert.equal(await currentPin(dir, silent), '', 'never connect to something unknown');
  assert.equal(await currentPin(dir, says(print('aa'))), print('aa'));
  assert.equal(await currentPin(dir, says(print('bb'))), print('aa'), 'not asked at every connection');
  assert.equal(reads, 2);
  assert.equal(await currentPin(dir, silent, { doubt: true }), print('aa'));
  assert.equal(await currentPin(dir, says(print('bb')), { doubt: true }), print('bb'), 'after a connection that failed');
  assert.equal(await currentPin(dir, says(print('cc')), { now: Date.now() + 8 * 86400e3 }), print('cc'), 'and once a week');
  fs.rmSync(dir, { recursive: true });
});

test('Remote Desktop "Remember password": Keychain item through `security`, never on a command line', async () => {
  const { makeKeychain, addCommand, decodeSecret, encodeSecret, SERVICE } = await import('../src/keychain.js');
  // a stand-in for macOS's `security`: keeps items in a JSON file and logs every command line
  const dir = fs.mkdtempSync('/tmp/keychain-');
  const bin = `${dir}/security`;
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const db = ${JSON.stringify(dir)} + '/items.json', log = ${JSON.stringify(dir)} + '/argv.log';
const items = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')) : {};
fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n');
const flag = (a, f) => a[a.indexOf(f) + 1];
const doCmd = (a) => {
  const key = flag(a, '-s') + '/' + flag(a, '-a');
  if (a[0] === 'add-generic-password') { if (items[key] && !a.includes('-U')) return 45; items[key] = Buffer.from(flag(a, '-X'), 'hex').toString(); return 0; }
  if (a[0] === 'find-generic-password') { if (!(key in items)) return 44; process.stdout.write(items[key] + '\\n'); return 0; }
  if (a[0] === 'delete-generic-password') { if (!(key in items)) return 44; delete items[key]; return 0; }
  return 1;
};
let code;
if (process.argv[2] === '-i') { for (const line of fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean)) doCmd(line.trim().split(/\\s+/)); code = 0; }
else code = doCmd(process.argv.slice(2));
fs.writeFileSync(db, JSON.stringify(items));
process.exit(code);
`, { mode: 0o755 });
  const kc = makeKeychain({ bin, platform: 'darwin' });
  assert.equal(kc.available, true);
  assert.equal(await kc.load('abcd1234'), null);
  const cred = { username: 'james', domain: '', password: 'p@ss "word" $(rm -rf /) ;\n é' };
  await kc.save('abcd1234', cred);
  assert.deepEqual(await kc.load('abcd1234'), cred);
  await kc.save('abcd1234', { ...cred, password: 'second' }); // replaces
  assert.equal((await kc.load('abcd1234')).password, 'second');
  assert.equal(await kc.load('other999'), null, 'one item per VM');
  await kc.forget('abcd1234');
  assert.equal(await kc.load('abcd1234'), null);
  await kc.forget('abcd1234'); // already gone: fine
  const argv = fs.readFileSync(`${dir}/argv.log`, 'utf8');
  assert.ok(!argv.includes('second') && !argv.includes('p@ss') && !argv.includes(Buffer.from(encodeSecret(cred)).toString('hex')), 'the password never goes on a command line');
  // the -i line holds only the service, the VM id and hex: nothing `security` could misread
  assert.match(addCommand('abcd1234', cred), new RegExp(`^add-generic-password -U -s ${SERVICE} -l ${SERVICE} -a vm-abcd1234 -X [0-9a-f]+\\n$`));
  assert.throws(() => addCommand('../x y', cred), /bad VM id/);
  await assert.rejects(kc.save('abcd1234', { username: 'james', password: '' }), /Type the user name and password/);
  assert.equal(decodeSecret('not ours'), null);
  // not on a Mac: nothing is saved, and saving says why
  const linux = makeKeychain({ bin, platform: 'linux' });
  assert.equal(linux.available, false);
  assert.equal(await linux.load('abcd1234'), null);
  await assert.rejects(linux.save('abcd1234', cred), (e) => e.status === 501);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Remote Desktop: the address on the network is told only while the Mac has it', async () => {
  const { rdpLanOf, rdpLanNow } = await import('../src/rdp.js');
  const file = `${process.env.VMM_DATA_DIR}/rdp-lan-net.json`;
  const on = (address) => ({ lo0: [{ address: '127.0.0.1' }], en1: [{ address }] });
  fs.writeFileSync(file, JSON.stringify({ args: ['-netdev', 'user,id=net0,hostfwd=tcp:127.0.0.1:33890-:3389,hostfwd=tcp:192.168.1.20:33890-:3389'], rdpLan: '192.168.1.20' }));
  assert.equal(rdpLanOf(file), '192.168.1.20');
  assert.equal(rdpLanNow(file, on('192.168.1.20')), '192.168.1.20');
  assert.equal(rdpLanNow(file, on('10.0.0.5')), null, 'the Mac moved to another network');
  assert.equal(rdpLanNow(`${file}.gone`, on('192.168.1.20')), null);
  fs.rmSync(file);
});
