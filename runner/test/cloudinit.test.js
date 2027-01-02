// Cloud-init: the seed disc and what is written on it.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIso, buildUserData, buildSeed, buildCopySeed, ROSETTA_BINFMT } from '../src/cloudinit.js';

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
  const hashed = buildUserData({ username: 'dev', passwordHash: '$6$salt$abc', password: 'ignored' }, 'host');
  assert.ok(hashed.includes('passwd: "$6$salt$abc"'), 'a hash is written as passwd');
  assert.ok(!hashed.includes('plain_text_passwd') && !hashed.includes('ignored'));
  assert.ok(hashed.includes('lock_passwd: false') && hashed.includes('ssh_pwauth: true'));
  assert.ok(ud.includes('ssh_pwauth: true'));
  assert.ok(ud.includes('- "ssh-ed25519 AAAA a@b"'));
  const keyOnly = buildUserData({ username: 'dev', sshKeys: ['ssh-ed25519 AAAA'] }, 'h');
  assert.ok(keyOnly.includes('lock_passwd: true') && keyOnly.includes('ssh_pwauth: false'));
  assert.equal(buildUserData({ customUserData: '#cloud-config\nfoo: 1\n' }, 'h'), '#cloud-config\nfoo: 1\n');
});

test('a user named like one of Linux\'s groups gets that group: making a new one fails, and then nobody can log in', () => {
  const ud = (username) => buildUserData({ username, sshKeys: ['ssh-ed25519 AAAA'] }, 'h');
  assert.match(ud('admin'), /- name: "admin"\n(    .*\n)*    groups: \["admin"\]\n    primary_group: "admin"\n/);
  assert.doesNotMatch(ud('dev'), /group/, 'another user gets a group of their own, as always');
});

test('Rosetta seed: mounts the rosetta share, registers x86_64 ELF, DHCP by MAC', () => {
  const ud = buildUserData({ username: 'dev', packages: ['qemu-guest-agent'] }, 'h', [], { rosetta: true });
  assert.match(ud, /path: "\/etc\/systemd\/system\/media-rosetta\.mount"/);
  assert.match(ud, /What=rosetta\n\s+Where=\/media\/rosetta\n\s+Type=virtiofs/);
  assert.match(ud, /Requires=media-rosetta\.mount/);
  assert.match(ud, /path: "\/etc\/issue\.d\/stackmini-ip\.issue"\n    content: \|\n      IP address: \\4\n/);
  // one runcmd list, without the guest agent: Tart has no port for it, so starting it fails the setup
  assert.equal(ud.match(/^runcmd:/gm).length, 1);
  assert.match(ud, /enable, --now, media-rosetta\.mount, rosetta-binfmt\.service/);
  assert.doesNotMatch(ud, /enable, --now, qemu-guest-agent/);
  assert.match(buildUserData({ username: 'dev', packages: ['qemu-guest-agent'] }, 'h'), /enable, --now, qemu-guest-agent/, 'every other VM starts it');
  assert.equal(ROSETTA_BINFMT, ':rosetta:M::\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00:'
    + '\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/media/rosetta/rosetta:CF');
  assert.ok(ud.includes(ROSETTA_BINFMT));
  // without Rosetta: nothing of it
  assert.doesNotMatch(buildUserData({ username: 'dev' }, 'h'), /rosetta|write_files/);
  const iso = buildSeed({ username: 'dev' }, { id: 'ab12', hostname: 'x', rosetta: true, dhcpByMac: true }).toString('latin1');
  assert.ok(iso.includes('NETWORK-CONFIG;1') && iso.includes('dhcp-identifier: mac'));
  assert.ok(!buildSeed({ username: 'dev' }, { id: 'ab12', hostname: 'x' }).toString('latin1').includes('NETWORK-CONFIG'));
});

test('seed hostname is sanitized', () => {
  const long = buildSeed({ username: 'dev' }, { id: 'ab12', hostname: `${'a'.repeat(62)} box` }).toString('latin1');
  assert.match(long, /local-hostname: a{62}\n/, "a long name isn't cut right after a hyphen: that is no valid host name");
  const iso = buildSeed({ username: 'dev', password: 'x' }, { id: 'ab12', hostname: 'My Dev Box!' }).toString('latin1');
  assert.ok(iso.includes('local-hostname: my-dev-box'));
});

test('cloud-init mounts shared folders at /mnt/<name>', () => {
  const ud = buildUserData({ username: 'dev' }, 'h', [{ tag: 'code', path: '/x' }, { tag: 'docs', path: '/y', readonly: true }]);
  assert.match(ud, /mounts:\n  - \["code", "\/mnt\/code", "9p", "trans=virtio,version=9p2000\.L,msize=524288,nofail", "0", "0"\]/);
  assert.match(ud, /"docs", "\/mnt\/docs", "9p", "[^"]*nofail,ro"/);
});

test("an app server's files and commands reach the guest unchanged", () => {
  const content = '#!/bin/bash\necho "a: b" \\\\ $HOME # \'x\'\n\ttab\n';
  const ud = buildUserData({ username: 'dev', packages: ['qemu-guest-agent'], files: [{ path: '/usr/local/sbin/x', content, mode: '0755' }], commands: [['systemctl', 'enable', 'x.service']] }, 'h');
  const line = ud.match(/^ {4}content: (.*)$/m)[1];
  assert.equal(JSON.parse(line), content);
  assert.match(ud, /write_files:\n {2}- path: "\/usr\/local\/sbin\/x"\n {4}permissions: "0755"\n/);
  assert.match(ud, /runcmd:\n {2}- \[systemctl, enable, --now, qemu-guest-agent\]\n {2}- \["systemctl", "enable", "x\.service"\]\n/);
});

test('copies find their own network card, and do not ask a router for the address of the original', () => {
  const mac = '52:54:00:aa:bb:cc';
  const user = { username: 'dev', passwordHash: '$6$salt$abc', customUserData: '' };
  const clone = buildSeed(user, { id: 'c1', hostname: 'copy', copyMac: mac }).toString('latin1');
  assert.match(clone, /macaddress: "52:54:00:aa:bb:cc"\n    dhcp4: true\n    dhcp6: true\n    dhcp-identifier: mac\n/);
  assert.match(clone, /name: "dev"/, 'a clone is a new machine, with its user');
  assert.doesNotMatch(buildSeed(user, { id: 'n1', hostname: 'new' }).toString('latin1'), /dhcp-identifier/);
  // a restored backup stays as it was: nothing that sets a user, a password, keys or a name
  const copy = buildCopySeed('r1', mac).toString('latin1');
  assert.match(copy, /instance-id: vmm-r1-\d+\n/);
  assert.match(copy, /macaddress: "52:54:00:aa:bb:cc"/);
  assert.match(copy, /cloud_init_modules: \[growpart, resizefs\]\ncloud_config_modules: \[\]\ncloud_final_modules: \[scripts_per_boot\]\n/);
  assert.doesNotMatch(copy, /users:|passwd|hostname|runcmd/);
});
