import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIso, buildUserData, buildSeed } from '../src/cloudinit.js';
import { buildArgs } from '../src/qemu.js';
import { parseCpuTime } from '../src/stats.js';

const p = {
  dir: '/d', disk: '/d/disk.qcow2', vars: '/d/vars.fd', pid: '/d/pid', qmp: '/d/qmp', vnc: '/d/vnc',
  serial: '/d/serial', tpmSock: '/d/tpm.sock', seed: '/nonexistent/cidata.iso',
};
const args = (spec, ctx = {}) => buildArgs({ id: 'abcd1234', name: 'vm', cpus: 2, memoryMB: 2048, ...spec },
  { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false, ...ctx }).join(' ');

test('ISO9660 seed has the cidata label and both files', () => {
  const iso = makeIso({ 'user-data': '#cloud-config\n', 'meta-data': 'instance-id: x\n' });
  assert.equal(iso.length % 2048, 0);
  assert.equal(iso.toString('ascii', 16 * 2048 + 1, 16 * 2048 + 6), 'CD001');
  assert.equal(iso.toString('ascii', 16 * 2048 + 40, 16 * 2048 + 46), 'cidata');
  assert.equal(iso.readUInt32LE(16 * 2048 + 80), iso.length / 2048); // volume size
  const root = iso.subarray(20 * 2048, 21 * 2048).toString('latin1');
  assert.ok(root.includes('META-DATA;1') && root.includes('USER-DATA;1'));
  assert.ok(iso.toString('latin1').includes('#cloud-config'));
});

test('cloud-config quotes user input safely', () => {
  const ud = buildUserData({ username: 'dev', password: 'p"w: x', sshKeys: ['ssh-ed25519 AAAA a@b'] }, 'host');
  assert.match(ud, /^#cloud-config\n/);
  assert.ok(ud.includes('plain_text_passwd: "p\\"w: x"'));
  assert.ok(ud.includes('ssh_pwauth: true'));
  assert.ok(ud.includes('- "ssh-ed25519 AAAA a@b"'));
  const keyOnly = buildUserData({ username: 'dev', sshKeys: ['ssh-ed25519 AAAA'] }, 'h');
  assert.ok(keyOnly.includes('lock_passwd: true') && keyOnly.includes('ssh_pwauth: false'));
  assert.equal(buildUserData({ customUserData: '#cloud-config\nfoo: 1\n' }, 'h'), '#cloud-config\nfoo: 1\n');
});

test('seed hostname is sanitized', () => {
  const iso = buildSeed({ username: 'dev', password: 'x' }, { id: 'ab12', hostname: 'My Dev Box!' }).toString('latin1');
  assert.ok(iso.includes('local-hostname: my-dev-box'));
});

test('ARM Linux VM: virt machine, UEFI pflash, virtio devices, hvf', () => {
  const a = args({ os: 'linux', arch: 'aarch64' });
  assert.match(a, /-machine virt /);
  assert.match(a, /-accel hvf -cpu host/);
  assert.match(a, /if=pflash,format=raw,unit=0,readonly=on,file=\/fw\/code.fd/);
  assert.match(a, /virtio-gpu-pci/);
  assert.match(a, /virtio-blk-pci,drive=hd0,bootindex=0/);
  assert.match(a, /usb-tablet/);
});

test('Windows on ARM: ramfb, NVMe, USB CD-ROM, TPM, local RTC', () => {
  const a = args({ os: 'windows', arch: 'aarch64' }, { tpm: true });
  assert.match(a, /-device ramfb/);
  assert.match(a, /-device nvme,drive=hd0/);
  assert.match(a, /tpm-tis-device/);
  assert.match(a, /-rtc base=localtime/);
});

test('Windows x64: e1000e NIC, VGA, tpm-tis', () => {
  const a = args({ os: 'windows', arch: 'x86_64', firmware: 'uefi' }, { tpm: true, accel: 'tcg' });
  assert.match(a, /-machine q35/);
  assert.match(a, /-accel tcg,thread=multi -cpu max/);
  assert.match(a, /e1000e,netdev=net0/);
  assert.match(a, /-device VGA/);
  assert.match(a, /-device tpm-tis,/);
});

test('port forwards are validated', () => {
  const a = args({ os: 'linux', arch: 'aarch64', portForwards: [{ host: 2222, guest: 22 }, { host: 99999, guest: 1 }, { proto: 'udp', host: 5353, guest: 53 }] });
  assert.match(a, /user,id=net0,hostfwd=tcp::2222-:22,hostfwd=udp::5353-:53 /);
});

test('x86 BIOS VM has no pflash', () => {
  assert.doesNotMatch(args({ os: 'linux', arch: 'x86_64', firmware: 'bios' }), /pflash/);
});

test('ps cpu time parsing (Linux and macOS formats)', () => {
  assert.equal(parseCpuTime('00:01:05'), 65);
  assert.equal(parseCpuTime('1-00:00:01'), 86401);
  assert.equal(parseCpuTime('3:04.50'), 184.5);
});
