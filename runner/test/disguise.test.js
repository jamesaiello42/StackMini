// File checks: the throwaway VM that looks like an ordinary PC.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { args } from './qemu-args.js';
import * as d from '../src/disguise.js';
import * as b from '../src/behaviour.js';

const TELLS = /qemu-xhci|serial=vmm|52:54:00|virtio-rng|media=cdrom/;

test('disguise: a check VM gets a PC maker, serials and address; every other VM is unchanged', () => {
  for (const arch of ['aarch64', 'x86_64']) {
    const spec = { os: 'windows', arch, network: { mode: 'nat' }, isolated: false };
    const plain = args(spec);
    const pc = args({ ...spec, disguise: true });
    assert.match(plain, TELLS);
    assert.doesNotMatch(plain, /smbios|x-oem-id|-hypervisor/);
    assert.doesNotMatch(pc, TELLS);
    assert.match(pc, /-machine (virt|q35),x-oem-id=LENOVO/);
    assert.match(pc, /-smbios type=1,manufacturer=LENOVO/);
    assert.match(pc, /-device nvme,drive=hd0,serial=S6B[0-9A-F]{11},bootindex=0/);
    assert.equal(args({ ...spec, disguise: true }), pc, 'the same at every start');
    assert.notEqual(args({ ...spec, id: 'zzzz9999', disguise: true }), pc.replaceAll('abcd1234', 'zzzz9999'), 'another check, other serials');
  }
  const x86 = { os: 'windows', arch: 'x86_64', disguise: true };
  assert.match(args(x86, { accel: 'kvm' }), /-cpu host,-hypervisor/);
  assert.match(args(x86, { accel: 'tcg' }), /-cpu max,-hypervisor/);
  assert.match(args({ ...x86, arch: 'aarch64' }), /-cpu host -smp/, 'ARM has no such flag');
});

test('disguise: names a lab would use become dull ones', () => {
  assert.deepEqual(['Quote 17', 'eicar', 'my-sample', 'a'.repeat(64), '$(x)'].map(d.plainStem), ['Quote-17', 'eicar', 'Setup', 'Setup', 'x']);
});

test('disguise: the Windows scripts fit a command line and never splice in the user name', () => {
  assert.match(d.WINDOWS_CLEAN_SCRIPT, /SystemBiosVersion -Value \$kept -Type MultiString/, "the firmware's own name goes");
  assert.match(d.WINDOWS_CLEAN_SCRIPT, /-replace 'Prod_QEMU_NVMe_Ctrl', 'Prod_SAMSUNG_MZVL2512HCJQ'/);
  const user = "o'brien";
  assert.doesNotMatch(d.windowsDecoysScript(user), /o'brien/);
  for (const s of [d.WINDOWS_CLEAN_SCRIPT, d.windowsDecoysScript(user), d.WINDOWS_PROBE_AUDIT_ON, d.windowsProbesScript('2026-01-01T00:00:00Z')]) {
    assert.ok(Buffer.from(s, 'utf16le').toString('base64').length < 30000);
    assert.doesNotMatch(s, /undefined|\[object/);
  }
});

test('disguise: the mouse moves smoothly inside the screen', () => {
  const path = d.mousePath([0, 32767], [32767, 0]);
  assert.deepEqual(path.at(-1), [32767, 0]);
  assert.ok(path.every(([x, y]) => x >= 0 && x <= 32767 && y >= 0 && y <= 32767));
});

test('disguise: asking what kind of PC this is becomes a flag; ordinary commands and names do not', () => {
  for (const c of ['systeminfo', 'C:\\Windows\\System32\\Wbem\\WMIC.exe bios get serialnumber', 'reg query "HKLM\\HARDWARE\\DESCRIPTION\\System" /v SystemBiosVersion', 'powershell Get-CimInstance Win32_BIOS']) assert.ok(d.isProbe(c), c);
  for (const c of ['notepad.exe notes.txt', 'wmic os get caption', 'ping 127.0.0.1', '']) assert.ok(!d.isProbe(c), c);
  const sample = 'C:\\Users\\a\\Downloads\\systeminfo.exe';
  assert.ok(!d.isProbe(`"${sample}" /quiet`, sample), "the file's own name says nothing");

  const snap = { processes: [], autoruns: [], connections: [], dns: [] };
  const w = b.newWatch(snap);
  b.addSample(w, { ...snap, processes: [{ pid: 9, name: 'reg.exe', path: 'C:\\Windows\\System32\\reg.exe', parent: 8, cmd: 'reg query HKLM\\HARDWARE\\DESCRIPTION\\System' }] });
  const probes = d.parseProbes('x\n' + JSON.stringify({ probes: [
    { path: 'C:\\Users\\a\\Downloads\\x.exe', key: '\\REGISTRY\\MACHINE\\SYSTEM\\ControlSet001\\Services\\Disk\\Enum' },
    { path: 'C:\\Windows\\System32\\svchost.exe', key: '\\REGISTRY\\MACHINE\\HARDWARE\\DESCRIPTION\\System' }] }));
  const flag = b.buildReport(w, { sample: 'C:\\Users\\a\\Downloads\\x.exe', probes }).flags.find((f) => /kind of PC/.test(f.text));
  assert.match(flag.text, /reg query.*; x\.exe read Disk\\Enum$/, 'Windows reading its own registry is not a flag');
  assert.equal(b.buildReport(b.newWatch(snap), { probes: d.parseProbes('nonsense') }).verdict, 'clean');
});

test('disguise: an installer gets "I accept" and Enter, until the check ends', async () => {
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-keys-')), 'q.sock');
  const keys = [];
  const server = net.createServer((c) => {
    c.write('{"QMP":{}}\n');
    c.on('data', (d) => d.toString().trim().split('\n').forEach((l) => {
      const m = JSON.parse(l);
      if (m.execute === 'send-key') keys.push(m.arguments.keys.map((k) => k.data).join('+'));
      c.write('{"return":{}}\n');
    }));
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    await d.pressNext(sock, () => keys.length >= 2, 10);
    assert.deepEqual(keys, ['alt+a', 'ret']);
  } finally { server.close(); }
});
