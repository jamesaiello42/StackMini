import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeIso, buildUserData, buildSeed, ROSETTA_BINFMT } from '../src/cloudinit.js';
import { buildArgs, monitorsOf } from '../src/qemu.js';
import { lanAddresses, guestHostname, hostnameShared, ipByHostname, linuxSeed } from '../src/tart.js';
import { parseCpuTime, parseVmStat, parseMeminfo } from '../src/stats.js';
import { hardwareSetupPatch } from '../src/win9x.js';
import { Win9xMouse, mouseStep } from '../src/win9x-mouse.js';
import { macFor, parseArpDarwin, qemuNetwork } from '../src/network.js';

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

test('Rosetta seed: mounts the rosetta share, registers x86_64 ELF, DHCP by MAC', () => {
  const ud = buildUserData({ username: 'dev', packages: ['qemu-guest-agent'] }, 'h', [], { rosetta: true });
  assert.match(ud, /path: "\/etc\/systemd\/system\/media-rosetta\.mount"/);
  assert.match(ud, /What=rosetta\n\s+Where=\/media\/rosetta\n\s+Type=virtiofs/);
  assert.match(ud, /Requires=media-rosetta\.mount/);
  assert.match(ud, /path: "\/etc\/issue\.d\/stackmini-ip\.issue"\n    content: \|\n      IP address: \\4\n/);
  // one runcmd list with both the Rosetta units and the guest agent
  assert.equal(ud.match(/^runcmd:/gm).length, 1);
  assert.match(ud, /enable, --now, media-rosetta\.mount, rosetta-binfmt\.service/);
  assert.match(ud, /enable, --now, qemu-guest-agent/);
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

test('per-VM MAC addresses are stable, unique and locally administered', () => {
  assert.equal(macFor('abcd1234'), macFor('abcd1234'));
  assert.notEqual(macFor('abcd1234'), macFor('abcd1235'));
  assert.match(macFor('x'), /^52:54:00(:[0-9a-f]{2}){3}$/);
});

test('macOS arp output is parsed (zero-stripped octets)', () => {
  const out = '? (192.168.1.1) at a0:4:a:b:c:d on en0 ifscope [ethernet]\n? (192.168.1.57) at 52:54:0:ab:cd:e on en0 ifscope [ethernet]\n? (192.168.1.9) at (incomplete) on en0 ifscope [ethernet]\n';
  assert.deepEqual(parseArpDarwin(out), [['a0:04:0a:0b:0c:0d', '192.168.1.1'], ['52:54:00:ab:cd:0e', '192.168.1.57']]);
});

test('NAT networking is the default; NIC gets the VM MAC', () => {
  assert.deepEqual(qemuNetwork({ id: 'a' }, ',hostfwd=tcp::2222-:22'), { netdev: 'user,id=net0,hostfwd=tcp::2222-:22', wrap: null });
  assert.match(args({ os: 'linux', arch: 'aarch64' }), new RegExp(`virtio-net-pci,netdev=net0,mac=${macFor('abcd1234')}`));
  assert.match(args({ os: 'linux', arch: 'aarch64' }), /org\.qemu\.guest_agent\.0/);
});

test('bridged networking refuses an interface that is not set up', () => {
  assert.throws(() => qemuNetwork({ id: 'a', network: { mode: 'bridged', iface: 'nope0' } }, ''), /not set up/);
});

test('backup paths cannot escape the backup folder', async () => {
  const { readManifest, deleteBackup } = await import('../src/backup.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bk-'));
  const dest = path.join(root, 'backups');
  fs.mkdirSync(path.join(dest, 'web-ab12', '2026-01-01T00-00-00'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'web-ab12', '2026-01-01T00-00-00', 'vm.json'), '{"vm":{"name":"web"}}');
  fs.mkdirSync(path.join(root, 'victim'), { recursive: true });
  fs.writeFileSync(path.join(root, 'victim', 'vm.json'), '{}');
  assert.equal(readManifest(dest, 'web-ab12/2026-01-01T00-00-00').vm.name, 'web');
  for (const bad of ['../victim', './web-ab12', '../../etc', 'a/..', 'web-ab12/2026-01-01T00-00-00/x', '']) {
    assert.throws(() => deleteBackup(dest, bad), /bad backup path/, bad);
  }
  assert.ok(fs.existsSync(path.join(root, 'victim', 'vm.json')));
  // deleting the last backup of a VM removes its now-empty folder; one with backups left stays
  fs.mkdirSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00', 'vm.json'), '{}');
  deleteBackup(dest, 'web-ab12/2026-01-01T00-00-00');
  assert.ok(fs.existsSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00', 'vm.json')));
  deleteBackup(dest, 'web-ab12/2026-01-02T00-00-00');
  assert.equal(fs.existsSync(path.join(dest, 'web-ab12')), false);
  assert.ok(fs.existsSync(dest), 'the backup folder itself stays');
  fs.rmSync(root, { recursive: true, force: true });
});

test('restoring a backup brings back every file, leaves the backup alone and cleans up after a failure', async () => {
  const { restoreBackup } = await import('../src/backup.js');
  const { vmDir } = await import('../src/util.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-rs-'));
  const set = path.join(root, 'web-ab12', '2026-01-01T00-00-00');
  fs.mkdirSync(path.join(set, 'tpm'), { recursive: true });
  const files = ['disk.qcow2', 'disk-d1.qcow2', 'efi-vars.fd', 'efi-code.fd', 'efi-firmware.txt', 'cidata.iso', 'encryption.json', 'tpm/tpm2-00.permall'];
  for (const f of files) fs.writeFileSync(path.join(set, f), `contents of ${f}`);
  fs.writeFileSync(path.join(set, 'vm.json'), '{"vm":{"name":"web"}}');
  const id = 'rest0001';
  try {
    await restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id, name: 'web (restored)' });
    for (const f of files) {
      assert.equal(fs.readFileSync(path.join(vmDir(id), f), 'utf8'), `contents of ${f}`, f);
      assert.equal(fs.readFileSync(path.join(set, f), 'utf8'), `contents of ${f}`, `${f} in the backup`);
    }
    // never over a VM that exists
    fs.writeFileSync(path.join(vmDir(id), 'disk.qcow2'), 'newer work');
    await assert.rejects(restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id, name: 'web' }), /target exists/);
    assert.equal(fs.readFileSync(path.join(vmDir(id), 'disk.qcow2'), 'utf8'), 'newer work');
    // a backup without its disk fails and leaves no half-restored VM
    fs.rmSync(path.join(set, 'disk.qcow2'));
    await assert.rejects(restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id: 'rest0002', name: 'web' }), /no disk\.qcow2/);
    assert.equal(fs.existsSync(vmDir('rest0002')), false);
  } finally {
    fs.rmSync(vmDir(id), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sound: off by default, so existing VMs get exactly the same hardware', () => {
  for (const spec of [{ os: 'linux', arch: 'aarch64' }, { os: 'windows', arch: 'x86_64' }]) {
    const off = args(spec);
    assert.equal(off, args({ ...spec, audio: 'off' }));
    assert.doesNotMatch(off, /audiodev|intel-hda|usb-audio|pcspk/);
    assert.match(off, /-vnc unix:[^ ,]*vnc /);
  }
});

test('sound: auto picks a card with inbox drivers and streams through VNC', () => {
  const x86 = args({ os: 'windows', arch: 'x86_64', audio: 'auto' });
  assert.match(x86, /-audiodev none,id=snd0/);
  assert.match(x86, /-vnc unix:\S*vnc,audiodev=snd0/);
  assert.match(x86, /intel-hda,id=snd .*hda-output,bus=snd\.0,audiodev=snd0/);
  assert.match(x86, /-machine q35,pcspk-audiodev=snd0/);
  const armWin = args({ os: 'windows', arch: 'aarch64', audio: 'auto' });
  assert.match(armWin, /usb-audio,bus=xhci\.0,audiodev=snd0/);
  assert.doesNotMatch(armWin, /pcspk|intel-hda/);
  assert.match(args({ os: 'linux', arch: 'aarch64', audio: 'auto' }), /intel-hda/);
  assert.match(args({ os: 'linux', arch: 'x86_64', audio: 'usb' }), /usb-audio/);
});

test('clipboard channel only when QEMU supports it; shared folders as 9p', () => {
  assert.doesNotMatch(args({ os: 'linux', arch: 'x86_64' }), /vdagent/);
  const on = args({ os: 'windows', arch: 'x86_64' }, { vdagent: true });
  assert.match(on, /-chardev qemu-vdagent,id=vdagent0,clipboard=on,mouse=off/);
  assert.match(on, /virtserialport,bus=vser0\.0,chardev=vdagent0,name=com\.redhat\.spice\.0/);
  assert.doesNotMatch(args({ os: 'linux', arch: 'x86_64', clipboard: false }, { vdagent: true }), /vdagent/);
  const sh = args({ os: 'linux', arch: 'aarch64', shares: [{ tag: 'code', path: '/Users/me/my,code' }, { tag: 'ro', path: '/x', readonly: true }] });
  assert.match(sh, /-fsdev local,id=fs0,path=\/Users\/me\/my,,code,security_model=mapped-xattr -device virtio-9p-pci,id=share0,fsdev=fs0,mount_tag=code,addr=0x17/);
  assert.match(sh, /id=fs1,path=\/x,security_model=mapped-xattr,readonly=on/);
});

test('shared folder paths: must exist, never the data folder', async () => {
  const { checkSharePath } = await import('../src/qemu.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('../src/util.js');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  assert.throws(() => checkSharePath('relative/dir'), /absolute/);
  assert.throws(() => checkSharePath('/no/such/folder/here'), /doesn't exist/);
  assert.throws(() => checkSharePath('/'), /whole disk/);
  assert.throws(() => checkSharePath(DATA_DIR), /data folder/);
  assert.throws(() => checkSharePath(path.dirname(DATA_DIR)), /data folder/);
  const ok = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'vmm-share-'));
  assert.equal(checkSharePath(ok), fs.realpathSync(ok));
  fs.rmSync(ok, { recursive: true });
});

test('dropped file names are safe on Windows and Linux', async () => {
  const { safeName } = await import('../src/guestagent.js');
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('a:b*c?.txt'), 'a_b_c_.txt');
  assert.equal(safeName('CON.txt'), '_CON.txt');
  assert.equal(safeName('trailing. '), 'trailing');
  assert.equal(safeName('..'), 'file');
  assert.equal(safeName('photo été.jpg'), 'photo été.jpg');
});

test('cloud-init mounts shared folders at /mnt/<name>', () => {
  const ud = buildUserData({ username: 'dev' }, 'h', [{ tag: 'code', path: '/x' }, { tag: 'docs', path: '/y', readonly: true }]);
  assert.match(ud, /mounts:\n  - \["code", "\/mnt\/code", "9p", "trans=virtio,version=9p2000\.L,msize=524288,nofail", "0", "0"\]/);
  assert.match(ud, /"docs", "\/mnt\/docs", "9p", "[^"]*nofail,ro"/);
});

test('USB: macOS ioreg plist and Linux sysfs are read the same way', async () => {
  const { parsePlist, devicesFromIoreg, devicesFromSysfs, persistentUsbArgs, usbDeviceId } = await import('../src/usb.js');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>IORegistryEntryName</key><string>Root</string>
    <key>IORegistryEntryChildren</key><array>
      <dict><key>IORegistryEntryName</key><string>USB3.1 Hub</string><key>idVendor</key><integer>8457</integer><key>idProduct</key><integer>10263</integer>
        <key>bDeviceClass</key><integer>9</integer><key>locationID</key><integer>33554432</integer><key>USB Address</key><integer>1</integer>
        <key>IORegistryEntryChildren</key><array>
          <dict><key>USB Product Name</key><string>Arduino Uno &amp; Co</string><key>USB Vendor Name</key><string>Arduino</string>
            <key>idVendor</key><integer>9025</integer><key>idProduct</key><integer>67</integer><key>bDeviceClass</key><integer>2</integer>
            <key>locationID</key><integer>34603008</integer><key>USB Address</key><integer>3</integer><key>USB Serial Number</key><string>A1B2</string>
            <key>IORegistryEntryChildren</key><array/></dict>
        </array></dict>
    </array></dict></plist>`;
  const devs = devicesFromIoreg(parsePlist(xml));
  assert.equal(devs.length, 2);
  const uno = devs.find((d) => d.vendorId === '2341');
  assert.deepEqual(uno, { vendorId: '2341', productId: '0043', name: 'Arduino Uno & Co', vendor: 'Arduino', serial: 'A1B2', bus: 2, addr: 3, deviceClass: 2, location: 0x2100000 });

  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sysfs-'));
  const dev = (name, files) => { fs.mkdirSync(path.join(root, name)); for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(root, name, k), `${v}\n`); };
  dev('1-1', { idVendor: '0781', idProduct: '5583', product: 'Ultra Fit', manufacturer: 'SanDisk', busnum: 1, devnum: 4, bDeviceClass: '00' });
  dev('1-1:1.0', { bInterfaceClass: '08' });
  dev('usb1', { idVendor: '1d6b', idProduct: '0002', busnum: 1, devnum: 1, bDeviceClass: '09' });
  const linux = devicesFromSysfs(root);
  assert.deepEqual(linux.find((d) => d.vendorId === '0781'), { vendorId: '0781', productId: '5583', name: 'Ultra Fit', vendor: 'SanDisk', serial: null, bus: 1, addr: 4, deviceClass: 0 });
  assert.equal(linux.length, 2, 'interfaces are skipped');
  fs.rmSync(root, { recursive: true });

  assert.deepEqual(persistentUsbArgs([{ vendorId: '2341', productId: '0043' }]),
    ['-device', 'usb-host,bus=xhci.0,vendorid=0x2341,productid=0x0043,id=usbp-2341-0043-0']);
  assert.equal(usbDeviceId({ vendorId: '2341', productId: '0043', bus: 2, addr: 3 }), 'usbh-2341-0043-b2-a3');
});

test('game controllers are recognized, with useful attach hints', async () => {
  const { gamepadKind, attachFailHint } = await import('../src/usb.js');
  assert.equal(gamepadKind({ vendorId: '045e', productId: '0b12', name: 'Xbox Wireless Controller' }), 'gamepad');
  assert.equal(gamepadKind({ vendorId: '045e', productId: '028e', name: 'Controller' }), 'gamepad');
  assert.equal(gamepadKind({ vendorId: '045e', productId: '02fe', name: 'XBOX ACC' }), 'xbox-adapter');
  assert.equal(gamepadKind({ vendorId: '054c', productId: '0ce6', name: 'DualSense Wireless Controller' }), 'gamepad');
  assert.equal(gamepadKind({ vendorId: '045e', productId: '07a5', name: 'Microsoft Wireless Mouse' }), null);
  assert.equal(gamepadKind({ vendorId: '2341', productId: '0043', name: 'Arduino Uno' }), null);
  const pad = { vendorId: '045e', productId: '0b12' };
  assert.match(attachFailHint(pad, 'darwin', { supported: true, enabled: false }), /enable-usb-capture-macos\.sh.*Xbox Wireless Adapter/);
  assert.match(attachFailHint(pad, 'darwin', { supported: true, enabled: true }), /At every start.*restart/);
  assert.match(attachFailHint({ vendorId: '0781', productId: '5581' }, 'darwin', { supported: true, enabled: false }), /eject it first/);
  assert.match(attachFailHint(pad, 'linux', { supported: false, enabled: false }), /\/dev\/bus\/usb/);
});

test('3D: graphics device and display per mode', async () => {
  const { gpu3dOf } = await import('../src/gpu3d.js');
  const win = { arch: 'aarch64', os: 'windows', audio: 'auto' };
  // browser display: off-screen GL, VNC kept, daemonized; replaces the usual display device
  let a = args({ ...win, gpu3d: 'vulkan', gpu3dHostmemMB: 2048 }, { gpu3d: gpu3dOf({ gpu3d: 'vulkan', gpu3dHostmemMB: 2048 }), platform: 'darwin' });
  assert.match(a, /-device virtio-gpu-gl-pci,venus=on,blob=on,hostmem=2048M/);
  assert.match(a, /-display egl-headless,gl=es -vnc unix:/);
  assert.match(a, /-daemonize/);
  assert.doesNotMatch(a, /ramfb/);
  assert.match(a, /-audiodev none,id=snd0/);
  a = args({ ...win, gpu3d: 'neptune' }, { gpu3d: gpu3dOf({ gpu3d: 'neptune' }), platform: 'darwin' });
  assert.match(a, /virtio-gpu-gl-pci,neptune=on,blob=on,hostmem=1024M/);
  // window display: Cocoa GL window, no VNC, not daemonized, sound on the Mac
  a = args({ ...win, gpu3d: 'opengl', gpu3dDisplay: 'window' }, { gpu3d: gpu3dOf({ gpu3d: 'opengl', gpu3dDisplay: 'window' }), platform: 'darwin' });
  assert.match(a, /-display cocoa,gl=es/);
  assert.doesNotMatch(a, /-vnc|-daemonize/);
  assert.match(a, /-audiodev coreaudio,id=snd0/);
  assert.match(a, /-device virtio-gpu-gl-pci /);
  // Linux browser display uses desktop GL
  a = args({ arch: 'x86_64', os: 'linux', gpu3d: 'opengl' }, { gpu3d: gpu3dOf({ gpu3d: 'opengl' }), platform: 'linux' });
  assert.match(a, /-display egl-headless -vnc/);
  assert.match(a, /-device virtio-vga-gl /, 'x86 uses the VGA-compatible 3D device');
  // off: unchanged
  assert.equal(gpu3dOf({ gpu3d: 'off' }), null);
  assert.equal(gpu3dOf({ gpu3d: 'bogus' }), null);
  assert.equal(gpu3dOf({ gpu3d: 'opengl', gpu3dHostmemMB: 99999 }).hostmemMB, 8192);
});

test('3D: Windows driver package is checked, install script is safe, status parsed', async () => {
  const { driverPackage, installScript, parseDriverStatus } = await import('../src/gpu3d.js');
  const zip = Buffer.from('pretend zip');
  const sum = (await import('node:crypto')).createHash('sha256').update(zip).digest('hex');
  const fetchFn = async (url) => (url.endsWith('.sha256') ? Buffer.from(`${sum}  viogpu3d-arm64-win11.zip\n`) : zip);
  const pkg = await driverPackage('vulkan', { fetchFn });
  assert.equal(pkg.sha256, sum);
  assert.equal(fs.readFileSync(pkg.file, 'utf8'), 'pretend zip');
  await assert.rejects(driverPackage('neptune', { fetchFn: async (url) => (url.endsWith('.sha256') ? Buffer.from(`${'0'.repeat(64)}  x\n`) : zip) }), /Checksum mismatch/);
  await assert.rejects(driverPackage('opengl', { fetchFn }), /vulkan.*neptune/);
  const evil = "C:\\Windows\\Temp\\a'; Remove-Item C:\\ -Recurse; '.zip";
  const script = installScript(evil);
  assert.ok(!script.includes('Remove-Item C:\\'), 'the path is base64-encoded, not spliced in');
  assert.match(script, /bcdedit\.exe \/set testsigning on/);
  assert.match(script, /pnputil\.exe \/add-driver \$inf \/install/);
  assert.deepEqual(parseDriverStatus('{"testSigning":true,"adapter":"VirtIO GPU 3D","service":true,"running":true}'),
    { testSigning: true, adapter: 'VirtIO GPU 3D', installed: true, active: true, rebootNeeded: false });
  assert.equal(parseDriverStatus('{"testSigning":true,"adapter":"Microsoft Basic Display Adapter","service":true,"running":false}').rebootNeeded, true);
  assert.equal(parseDriverStatus('garbage').installed, false);
});

test('CD drives always exist (empty if no disc), so discs can change while running', () => {
  const a = args({ os: 'linux', arch: 'aarch64' });
  assert.match(a, /-drive if=none,id=cd0,media=cdrom,readonly=on -device scsi-cd,bus=scsi0\.0,drive=cd0,bootindex=2/);
  assert.match(a, /-drive if=none,id=cd1,media=cdrom,readonly=on -device scsi-cd,bus=scsi0\.0,drive=cd1( |$)/);
  const w = args({ os: 'windows', arch: 'aarch64' });
  assert.match(w, /usb-storage,bus=xhci\.0,drive=cd0,removable=on/);
  assert.match(w, /usb-storage,bus=xhci\.0,drive=cd1,removable=on/);
  const x = args({ os: 'linux', arch: 'x86_64', cdBus: 'ide' });
  assert.match(x, /ide-cd,bus=ide\.1,drive=cd0/);
  assert.match(x, /ide-cd,bus=ide\.2,drive=cd1/);
});

test('extra disks: same controller as the boot disk, no boot index, validated ids', () => {
  const a = args({ os: 'linux', arch: 'aarch64', disks: [{ id: 'd1', sizeGB: 4 }, { id: 'd3', sizeGB: 4 }] });
  assert.match(a, /-drive if=none,id=hd-d1,file=[^ ]*\/disk-d1\.qcow2,format=qcow2[^ ]* -device virtio-blk-pci,drive=hd-d1( |$)/);
  assert.match(a, /drive=hd-d3( |$)/);
  const w = args({ os: 'windows', arch: 'aarch64', disks: [{ id: 'd1' }] });
  assert.match(w, /-device nvme,drive=hd-d1,serial=vmmabcd1234d1/);
  assert.throws(() => args({ os: 'linux', disks: [{ id: '../x' }] }), /bad disk id/);
  assert.doesNotMatch(args({ os: 'linux' }), /hd-d/, 'no extra disks unless added');
});

test('suspend check ignores the disc in a drive and the boot order, not the hardware', async () => {
  const { argsHash } = await import('../src/qemu.js');
  const base = { os: 'linux', arch: 'x86_64', bootFromCd: true };
  const h = (spec) => argsHash(buildArgs({ id: 'abcd1234', name: 'vm', cpus: 2, memoryMB: 2048, ...base, ...spec }, { p, accel: 'tcg', fwCode: '/fw/code.fd', tpm: false }));
  const { DATA_DIR } = await import('../src/util.js');
  fs.mkdirSync(`${DATA_DIR}/isos`, { recursive: true });
  fs.writeFileSync(`${DATA_DIR}/isos/hash-a.iso`, 'x');
  fs.writeFileSync(`${DATA_DIR}/isos/hash-b.iso`, 'x');
  assert.equal(h({}), h({ iso: 'isos/hash-a.iso' }), 'inserting a disc (which also changes the boot order)');
  assert.equal(h({ iso: 'isos/hash-a.iso' }), h({ iso: 'isos/hash-b.iso', extraIso: 'isos/hash-a.iso' }), 'swapping discs');
  assert.notEqual(h({}), h({ memoryMB: 4096 }), 'memory is hardware');
  assert.notEqual(h({}), h({ disks: [{ id: 'd1' }] }), 'disks are hardware');
});

test('sandbox: validateRequest checks commands, sources, refs and users', async () => {
  const { validateRequest, DEFAULT_EXCLUDES } = await import('../src/sandbox.js');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(os.default.tmpdir() + '/vmm-sbx-');
  const template = { id: 'tpl1', name: 'Ubuntu', spec: { engine: 'qemu', arch: 'x86_64' } };
  const ok = validateRequest({ command: 'npm test', source: { type: 'folder', path: dir }, template });
  assert.equal(ok.user, 'root');
  assert.equal(ok.network, 'internet');
  assert.equal(ok.keep, 'never');
  assert.equal(ok.timeoutSec, 900);
  assert.deepEqual(ok.source.exclude, DEFAULT_EXCLUDES);
  const off = validateRequest({ command: 'x', source: { type: 'git', url: 'https://github.com/a/b.git', ref: 'v1.2' }, template, network: 'none', keep: 'on-failure', user: 'dev' });
  assert.equal(off.network, 'none');
  assert.equal(off.keep, 'on-failure');
  const bad = [
    { command: '', source: { type: 'folder', path: dir }, template },
    { command: 'x', source: { type: 'folder', path: 'relative/dir' }, template },
    { command: 'x', source: { type: 'folder', path: dir + '/../etc' }, template },
    { command: 'x', source: { type: 'folder', path: dir + '/missing' }, template },
    { command: 'x', source: { type: 'git', url: 'file:///etc' }, template },
    { command: 'x', source: { type: 'git', url: 'https://h/x', ref: '--upload-pack=evil' }, template },
    { command: 'x', source: { type: 'folder', path: dir }, template, user: 'root; rm -rf /' },
    { command: 'x', source: { type: 'folder', path: dir }, template, timeoutSec: 5 },
    { command: 'x', source: { type: 'folder', path: dir }, template: { id: 'tpl1', spec: { engine: 'tart' } } },
    { command: 'x', source: { type: 'folder', path: dir, exclude: ['a b'] }, template },
  ];
  for (const b of bad) assert.throws(() => validateRequest(b), (e) => e.status === 400, JSON.stringify(b));
  fs.rmSync(dir, { recursive: true });
});

test('-name escapes commas and only sets process= on Linux', () => {
  const mac = args({ name: 'Ubuntu, 24.04' }, { platform: 'darwin' });
  assert.ok(mac.includes('-name Ubuntu,, 24.04 '));
  assert.ok(!mac.includes('process='));
  assert.ok(args({}, { platform: 'linux' }).includes('-name vm,process=vmm-abcd1234 '));
});

test('TPM device can be overridden (CRB on Apple Silicon)', () => {
  const a = args({ os: 'windows', arch: 'aarch64', tpm: true }, { tpm: true, tpmDevice: 'tpm-crb-device' });
  assert.match(a, /-device tpm-crb-device,tpmdev=tpm0/);
});

// ---------- 4.0: networking, boot menu, appliances, storage ----------
test('internal network, no network card, boot menu', async () => {
  const { internalNetdev } = await import('../src/network.js');
  const a = args({ os: 'linux', arch: 'aarch64', network: { mode: 'internal', name: 'lab' } });
  assert.ok(a.includes(`-netdev ${internalNetdev('lab', 'net0', 'abcd1234')} `));
  // no multicast: on macOS a socket bound to a multicast group can't send, so VMs never heard each other
  assert.match(internalNetdev('lab', 'net0', 'abcd1234'), /^dgram,id=net0,local\.type=inet,local\.host=127\.0\.0\.1,local\.port=\d+,remote\.type=inet,remote\.host=127\.0\.0\.1,remote\.port=\d+$/);
  assert.notEqual(internalNetdev('lab'), internalNetdev('other'));
  assert.ok(!internalNetdev('lab').includes('mcast'));
  const none = args({ os: 'linux', arch: 'aarch64', network: { mode: 'none' } });
  assert.match(none, /-nic none/);
  assert.ok(!none.includes('-netdev'));
  assert.match(args({ bootMenu: true }), /-boot menu=on,splash-time=5000/);
  assert.ok(!args({}).includes('-boot'));
});

test('OVF: export descriptor reads back; VirtualBox and VMware descriptors parse', async () => {
  const { buildOvf, parseOvf } = await import('../src/appliance.js');
  const xml = buildOvf({ id: 'x', name: 'Dev <box> & co', os: 'windows', arch: 'aarch64', cpus: 4, memoryMB: 8192, firmware: 'uefi', tpm: true, notes: 'hi' },
    [{ href: 'a-disk1.vmdk', size: 10, capacity: 64 * 1024 ** 3 }, { href: 'a-disk2.vmdk', size: 10, capacity: 8 * 1024 ** 3 }]);
  const r = parseOvf(xml);
  assert.deepEqual({ ...r, disks: r.disks.map((d) => [d.href, d.capacity]) }, {
    name: 'Dev <box> & co', os: 'windows', arch: 'aarch64', firmware: 'uefi', tpm: true, cpus: 4, memoryMB: 8192, notes: 'hi',
    disks: [['a-disk1.vmdk', 64 * 1024 ** 3], ['a-disk2.vmdk', 8 * 1024 ** 3]],
  });
  // shaped like VirtualBox 7's File → Export Appliance
  const vbox = `<?xml version="1.0"?><Envelope ovf:version="1.0" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="x" xmlns:vbox="http://www.virtualbox.org/ovf/machine">
  <References><File ovf:id="file1" ovf:href="Ubuntu-disk001.vmdk"/></References>
  <DiskSection><Info>x</Info><Disk ovf:capacity="26843545600" ovf:diskId="vmdisk1" ovf:fileRef="file1" ovf:format="http://www.vmware.com/interfaces/specifications/vmdk.html#streamOptimized"/></DiskSection>
  <VirtualSystem ovf:id="Ubuntu Server"><Info>A virtual machine</Info>
    <OperatingSystemSection ovf:id="94"><Info>x</Info><Description>Ubuntu</Description><vbox:OSType ovf:required="false">Ubuntu_64</vbox:OSType></OperatingSystemSection>
    <VirtualHardwareSection><Info>x</Info>
      <Item><rasd:Caption>2 virtual CPU</rasd:Caption><rasd:InstanceID>1</rasd:InstanceID><rasd:ResourceType>3</rasd:ResourceType><rasd:VirtualQuantity>2</rasd:VirtualQuantity></Item>
      <Item><rasd:AllocationUnits>MegaBytes</rasd:AllocationUnits><rasd:InstanceID>2</rasd:InstanceID><rasd:ResourceType>4</rasd:ResourceType><rasd:VirtualQuantity>4096</rasd:VirtualQuantity></Item>
      <Item><rasd:HostResource>/disk/vmdisk1</rasd:HostResource><rasd:InstanceID>9</rasd:InstanceID><rasd:Parent>3</rasd:Parent><rasd:ResourceType>17</rasd:ResourceType></Item>
    </VirtualHardwareSection>
    <vbox:Machine ovf:required="false" version="1.19-macosx" uuid="{x}" name="Ubuntu Server"><Hardware><Firmware type="EFI"/></Hardware></vbox:Machine>
  </VirtualSystem></Envelope>`;
  const v = parseOvf(vbox);
  assert.equal(v.name, 'Ubuntu Server');
  assert.deepEqual([v.os, v.arch, v.firmware, v.cpus, v.memoryMB, v.disks[0].href, v.disks[0].capacity], ['linux', 'x86_64', 'uefi', 2, 4096, 'Ubuntu-disk001.vmdk', 26843545600]);
  // VMware Fusion on Apple Silicon: ARM guest, GB capacity units
  const vmw = vbox.replace('ovf:capacity="26843545600"', 'ovf:capacity="40" ovf:capacityAllocationUnits="byte * 2^30"')
    .replace('<Description>Ubuntu</Description><vbox:OSType ovf:required="false">Ubuntu_64</vbox:OSType>', '').replace('ovf:id="94">', 'ovf:id="101" vmw:osType="arm-windows11-64">')
    .replace(/<vbox:Machine[\s\S]*<\/vbox:Machine>/, '');
  const w = parseOvf(vmw);
  assert.deepEqual([w.os, w.arch, w.firmware, w.disks[0].capacity], ['windows', 'aarch64', 'uefi', 40 * 1024 ** 3]);
  assert.throws(() => parseOvf('<Envelope/>'), /no virtual machine/);
});

test('tar index reads what VM Manager writes (and long names)', async () => {
  const { readTarIndex } = await import('../src/appliance.js');
  const dir = fs.mkdtempSync('/tmp/vmm-tar-');
  fs.mkdirSync(`${dir}/in`);
  fs.writeFileSync(`${dir}/in/a.ovf`, '<x/>');
  fs.writeFileSync(`${dir}/in/${'d'.repeat(120)}.vmdk`, Buffer.alloc(1500, 7));
  const { execFileSync } = await import('node:child_process');
  execFileSync('tar', ['-cf', `${dir}/x.ova`, '-C', `${dir}/in`, 'a.ovf', `${'d'.repeat(120)}.vmdk`]);
  const idx = readTarIndex(`${dir}/x.ova`);
  assert.deepEqual(idx.map((e) => [e.name, e.size]), [['a.ovf', 4], [`${'d'.repeat(120)}.vmdk`, 1500]]);
  const buf = fs.readFileSync(`${dir}/x.ova`);
  assert.equal(buf.subarray(idx[1].offset, idx[1].offset + 1500).every((b) => b === 7), true);
  fs.rmSync(dir, { recursive: true });
});

test('storage: folder checks, VM folder names, library paths', async () => {
  const { checkFolder, folderName } = await import('../src/storage.js');
  const { dataPath, libraryPath, isoDir } = await import('../src/util.js');
  assert.equal(folderName('Win 11: Pro/x', 'ab12'), 'Win 11_ Pro_x-ab12');
  assert.equal(folderName('', 'ab12'), 'ab12');
  for (const p of ['relative/x', '/usr/local/vms', '/', '/tmp/../etc', '/nonexistent-parent-xyz/child']) {
    assert.throws(() => checkFolder(p), (e) => e.status === 400, p);
  }
  const dir = fs.mkdtempSync('/tmp/vmm-folder-');
  assert.equal(checkFolder(`${dir}/new`).path, fs.realpathSync(`${dir}/new`)); // created
  assert.equal(dataPath('isos/a.iso'), `${isoDir()}/a.iso`);
  assert.throws(() => libraryPath('../x.iso'));
  assert.throws(() => dataPath('isos/../../x.iso'));
  fs.rmSync(dir, { recursive: true });
});

test('extra network cards: own netdev, MAC and model each; no -nic none when there are some', async () => {
  const { extraNetworks } = await import('../src/qemu.js');
  const spec = { os: 'linux', arch: 'aarch64', network: { mode: 'none' }, nics: [{ mode: 'internal', name: 'lab' }, { mode: 'nat', model: 'e1000' }] };
  const a = args(spec, { extraNets: extraNetworks(spec) });
  assert.ok(!a.includes('-nic none'));
  assert.match(a, /-netdev dgram,id=net1,local\.type=inet,local\.host=127\.0\.0\.1,local\.port=\d+,remote\.type=inet,remote\.host=127\.0\.0\.1,remote\.port=\d+ /);
  assert.match(a, /-netdev user,id=net2/);
  assert.match(a, /virtio-net-pci,netdev=net1,mac=52:54:00:/);
  assert.match(a, /e1000,netdev=net2,mac=52:54:00:/);
  const macs = a.match(/mac=([\da-f:]+)/g);
  assert.equal(new Set(macs).size, macs.length);
  assert.ok(args({ os: 'linux', arch: 'aarch64', network: { mode: 'none' } }).includes('-nic none'));
});

test('several monitors: one VirtIO GPU with N outputs and a VNC server for each extra one', () => {
  const a = args({ os: 'linux', arch: 'aarch64', monitors: 3 });
  assert.match(a, /virtio-gpu-pci,id=video0,max_outputs=3/);
  assert.match(a, /-vnc unix:\/d\/vnc-1\.sock,id=vnc1,display=video0,head=1/);
  assert.match(a, /-vnc unix:\/d\/vnc-2\.sock,id=vnc2,display=video0,head=2/);
  assert.ok(!a.includes('head=3'));
  // ramfb / VGA can't have more than one
  assert.ok(!args({ os: 'windows', arch: 'aarch64', monitors: 2 }).includes('max_outputs'));
});

test('monitorsOf: one by default, capped at four, VirtIO only and not while 3D is on', () => {
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64' }), 1, 'a missing value gives one');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 'junk' }), 1, 'a junk value gives one');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 10 }), 4, 'more than four is capped at four');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 3, display: 'std' }), 1, 'a non-VirtIO display gives one');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 3, gpu3d: 'opengl' }), 1, '3D on gives one');
});

test('encrypted VM: secret object and key-secret on every disk', () => {
  const a = args({ os: 'linux', arch: 'aarch64', disks: [{ id: 'd1', sizeGB: 1 }] }, { keyFile: '/d/.unlock-key' });
  assert.match(a, /-object secret,id=vmmkey,file=\/d\/\.unlock-key/);
  assert.equal((a.match(/encrypt\.key-secret=vmmkey/g) || []).length, 2);
  assert.ok(!args({ os: 'linux', arch: 'aarch64' }).includes('encrypt.'));
});

test('encryption helpers: password rules, qemu-img key arguments', async () => {
  const crypt = await import('../src/crypt.js');
  assert.throws(() => crypt.checkPassword('short'), /8 to 256/);
  assert.throws(() => crypt.checkPassword('line\nbreak!'), /line breaks/);
  assert.equal(crypt.checkPassword('long enough'), 'long enough');
  const k = crypt.imgKey('/tmp/a,b');
  assert.deepEqual(k.objects, ['--object', 'secret,id=vmmkey,file=/tmp/a,,b']);
  assert.deepEqual(k.open('/v/disk,1.qcow2'), ['--image-opts', 'driver=qcow2,file.filename=/v/disk,,1.qcow2,encrypt.key-secret=vmmkey']);
  assert.deepEqual(crypt.imgArgs(null, '/x'), ['/x']);
  const s = crypt.secretFile('pw-123456');
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(s.file, 'utf8'), 'pw-123456');
  s.remove();
  assert.ok(!fs.existsSync(s.file));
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

test('migration target arguments are left out of the suspend check', async () => {
  const { argsHash } = await import('../src/qemu.js');
  const base = ['-m', '1024', '-drive', 'if=none,id=hd0'];
  assert.equal(argsHash(base), argsHash(base.filter((x, i) => !(x === '-incoming' || base[i - 1] === '-incoming'))));
});

test('folder browser: lists folders (and files on request), falls back to the nearest existing folder', async () => {
  const fsb = await import('../src/fsbrowse.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-fsb-'));
  fs.mkdirSync(path.join(d, 'b'));
  fs.mkdirSync(path.join(d, 'a'));
  fs.mkdirSync(path.join(d, '.hidden'));
  fs.writeFileSync(path.join(d, 'x.iso'), 'x');
  fs.writeFileSync(path.join(d, 'y.txt'), 'y');
  try {
    let r = fsb.list(d);
    assert.deepEqual(r.dirs, ['a', 'b']);
    assert.equal(r.files, undefined);
    r = fsb.list(d, { files: true, ext: 'iso' });
    assert.deepEqual(r.files.map((f) => f.name), ['x.iso']);
    assert.ok(fsb.list(d, { hidden: true }).dirs.includes('.hidden'));
    r = fsb.list(path.join(d, 'new', 'deeper'));
    assert.equal(r.path, d);
    assert.equal(r.missing, path.join(d, 'new', 'deeper'));
    assert.throws(() => fsb.list('relative/path'), /full path/);
    assert.equal(fsb.mkdir(d, 'made').path, path.join(d, 'made'));
    assert.throws(() => fsb.mkdir(d, '../escape'), /can't contain/);
    assert.throws(() => fsb.mkdir(d, 'made'), /already exists/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Secure Boot: on by default for ARM Windows, off elsewhere; bundled firmware unpacks', async () => {
  const q = await import('../src/qemu.js');
  assert.equal(q.secureBootOf({ os: 'windows', arch: 'aarch64' }), true);
  assert.equal(q.secureBootOf({ os: 'linux', arch: 'aarch64' }), false);
  assert.equal(q.secureBootOf({ os: 'linux', arch: 'aarch64', secureBoot: true }), true);
  assert.equal(q.secureBootOf({ os: 'windows', arch: 'aarch64', secureBoot: false }), false);
  assert.equal(q.secureBootOf({ os: 'windows', arch: 'x86_64' }), false);
  const fw = q.secureFirmware('aarch64');
  assert.equal(fs.statSync(fw.code).size, 64 * 1024 * 1024);
  assert.equal(fs.statSync(fw.vars).size, 64 * 1024 * 1024);
});

test('Windows drivers disc: picks each VirtIO driver for the right CPU, newest Windows first', async () => {
  const { pickDriverDirs } = await import('../src/windrivers.js');
  const listing = ['NetKVM/w10/ARM64/netkvm.inf', 'NetKVM/w11/ARM64/netkvm.inf', 'NetKVM/w11/amd64/netkvm.inf', './viostor/w10/ARM64/viostor.sys',
    'Balloon/2k22/amd64/balloon.inf', 'guest-agent/qemu-ga-x86_64.msi', 'NetKVM/xp/x86/netkvm.inf'];
  assert.deepEqual(pickDriverDirs(listing, 'aarch64'), ['NetKVM/w11/ARM64', 'viostor/w10/ARM64']);
  assert.deepEqual(pickDriverDirs(listing, 'x86_64'), ['Balloon/2k22/amd64', 'NetKVM/w11/amd64']);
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

test('Recently deleted: trash, list, restore and purge, in the default folder and on another drive', async () => {
  const { createVmDir } = await import('../src/storage.js');
  const { moveToTrash, listTrash, restoreFromTrash, purge, purgeExpired, TRASH_DIR } = await import('../src/trash.js');
  const { vmDir, DATA_DIR } = await import('../src/util.js');
  assert.ok(DATA_DIR.includes('scratch') || DATA_DIR.startsWith('/tmp') || DATA_DIR.startsWith('/var') || DATA_DIR.startsWith('/private'), 'tests must not use the real data folder');
  // default folder: a rename into <data>/.trash
  createVmDir('trasha1');
  fs.writeFileSync(`${vmDir('trasha1')}/disk.qcow2`, Buffer.alloc(4096, 1));
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const rec = moveToTrash('trasha1', { entry: { id: 'trasha1', name: 'Alpha', os: 'linux' }, now: t0 });
  assert.equal(rec.key, `trasha1-${t0}`);
  assert.equal(rec.path, `${TRASH_DIR}/trasha1-${t0}`);
  assert.equal(fs.existsSync(vmDir('trasha1')), false);
  assert.ok(fs.existsSync(`${rec.path}/disk.qcow2`));
  let list = listTrash({ now: t0 + 1000 });
  const it = list.items.find((i) => i.key === rec.key);
  assert.equal(it.name, 'Alpha');
  assert.equal(it.available, true);
  assert.equal(it.expired, false);
  assert.ok(it.bytes >= 4096);
  assert.equal(it.purgeAt, '2026-01-08T00:00:00.000Z');
  // restore puts it back with its saved settings
  const back = restoreFromTrash(rec.key);
  assert.deepEqual(back.entry, { id: 'trasha1', name: 'Alpha', os: 'linux' });
  assert.ok(fs.existsSync(`${vmDir('trasha1')}/disk.qcow2`));
  assert.equal(listTrash().items.some((i) => i.key === rec.key), false);
  // a VM on another drive goes to that folder's .trash (still a rename) and comes back as a link
  const ext = fs.mkdtempSync('/tmp/vmm-ext-');
  createVmDir('trashb2', { location: ext, name: 'Beta' });
  const extTarget = fs.realpathSync(vmDir('trashb2'));
  const rb = moveToTrash('trashb2', { entry: { id: 'trashb2', name: 'Beta' }, now: t0 });
  assert.equal(rb.path, `${fs.realpathSync(ext)}/.trash/trashb2-${t0}`);
  assert.equal(fs.existsSync(vmDir('trashb2')), false);
  restoreFromTrash(rb.key);
  assert.ok(fs.lstatSync(vmDir('trashb2')).isSymbolicLink());
  assert.equal(fs.realpathSync(vmDir('trashb2')), extTarget);
  // restoring over a VM with the same id is refused
  const again = moveToTrash('trasha1', { entry: { id: 'trasha1', name: 'Alpha' }, now: t0 });
  createVmDir('trasha1');
  assert.throws(() => restoreFromTrash(again.key), /same id/);
  // purge erases only the trashed folder
  await purge(again.key);
  assert.equal(fs.existsSync(again.path), false);
  assert.ok(fs.existsSync(vmDir('trasha1')), 'the live VM with the same id is untouched');
  await assert.rejects(() => purge(again.key), /Not in Recently deleted/);
  assert.throws(() => restoreFromTrash('../../etc-1234567890123'), /bad trash item/);
  // items older than 7 days are erased automatically; newer ones stay
  const old = moveToTrash('trashb2', { entry: { name: 'Beta' }, now: t0 });
  createVmDir('trashc3');
  const fresh = moveToTrash('trashc3', { entry: { name: 'Gamma' }, now: t0 + 6 * 86400000 });
  const gone = await purgeExpired({ now: t0 + 7 * 86400000 + 1 });
  assert.deepEqual(gone, [old.key]);
  assert.equal(fs.existsSync(old.path), false);
  assert.ok(fs.existsSync(fresh.path));
  const auditLog = fs.readFileSync(`${DATA_DIR}/audit.log`, 'utf8');
  assert.match(auditLog, /"action":"delete-permanent".*"vmId":"trashb2".*runner \(automatic\)/);
  await purge(fresh.key);
  fs.rmSync(ext, { recursive: true });
});

test('macOS (Tart): an install cut off by a runner restart shows as failed, not "Installing" forever', async () => {
  const tart = await import('../src/tart.js');
  const { vmDir } = await import('../src/util.js');
  const id = 'tartcut1';
  fs.mkdirSync(vmDir(id), { recursive: true });
  fs.writeFileSync(`${vmDir(id)}/tart-state.json`, JSON.stringify({ state: 'creating' }));
  const st = tart.status(id);
  assert.equal(st.install, 'error');
  assert.match(st.installError, /runner restarted/);
  fs.writeFileSync(`${vmDir(id)}/tart-state.json`, JSON.stringify({ state: 'ready' }));
  assert.equal(tart.status(id).install, 'ready');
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
          const init = Buffer.alloc(24); init.writeUInt16BE(2, 0); init.writeUInt16BE(1, 2);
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
          const head = Buffer.from([0, 0, 0, 1]); const rect = Buffer.alloc(12); rect.writeUInt16BE(2, 4); rect.writeUInt16BE(1, 6);
          sock.write(Buffer.concat([head, rect, Buffer.from([0, 0, 255, 0, 255, 0, 0, 0])])); // red, blue (BGRX little-endian)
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

test('USB on macOS: a device a macOS driver holds is found, so an attach that can\'t work says why', async () => {
  const { interfaceDrivers, attachFailHint } = await import('../src/usb.js');
  // what `ioreg -r -c IOUSBHostInterface -a` gives (trimmed): a Switch Pro Controller held by
  // macOS's HID driver (QEMU's user client too), a drive, and a board with no macOS driver
  const tree = [
    { idVendor: 0x57e, idProduct: 0x2009, locationID: 0x100000, IORegistryEntryChildren: [{ IOObjectClass: 'AppleUSBHostInterfaceUserClient' }, { IOObjectClass: 'AppleUserHIDDevice' }] },
    { idVendor: 0x4e8, idProduct: 0x4001, locationID: 0x1200000, IORegistryEntryChildren: [{ IOObjectClass: 'IOUSBMassStorageInterfaceNub' }] },
    { idVendor: 0x2341, idProduct: 0x43, locationID: 0x2100000, IORegistryEntryChildren: [{ IOObjectClass: 'AppleUSBHostInterfaceUserClient' }] },
    { idVendor: 0x2341, idProduct: 0x43, locationID: 0x2200000 },
  ];
  const d = interfaceDrivers(tree);
  assert.equal(d.get('057e:2009:1048576'), 'AppleUserHIDDevice');
  assert.equal(d.get('04e8:4001:18874368'), 'IOUSBMassStorageInterfaceNub');
  assert.ok(!d.has('2341:0043:34603008'), 'an app or QEMU holding it is not a driver');
  assert.ok(!d.has('2341:0043:35651584'));
  const off = { supported: true, enabled: false };
  const pad = attachFailHint({ vendorId: '057e', productId: '2009', name: 'Pro Controller', vendor: 'Nintendo Co., Ltd.', macosDriver: 'AppleUserHIDDevice' }, 'darwin', off);
  assert.match(pad, /macOS is using this controller \(macOS driver: AppleUserHIDDevice\)/);
  assert.match(pad, /enable-usb-capture-macos\.sh/);
  assert.match(attachFailHint({ vendorId: '04e8', productId: '4001', name: 'PSSD T7', macosDriver: 'IOUSBMassStorageInterfaceNub' }, 'darwin', off), /eject it in Finder/);
  // ejecting alone doesn't make macOS let go of a drive: the hint must lead to capture
  const drive = { vendorId: '0781', productId: '5567', name: 'Cruzer Blade', macosDriver: 'IOUSBMassStorageInterfaceNub' };
  assert.match(attachFailHint(drive, 'darwin', off), /keeps it even after you eject it.*enable-usb-capture-macos\.sh, eject it in Finder, tick "At every start" and restart/);
  assert.match(attachFailHint(drive, 'darwin', { supported: true, enabled: true }), /keeps it even after you eject it.*eject it in Finder, tick "At every start".*restart/);
  assert.doesNotMatch(pad, /eject/);
});

test('internal network: cards on the same name hear each other through the runner hub, other names do not', async () => {
  const dgram = await import('node:dgram');
  const { internalPorts, internalHub, restoreInternalHubs, internalHubs, internalNetdev } = await import('../src/network.js');
  const a = internalPorts('hubtest-lab', 'vm1', 'net1');
  const b = internalPorts('hubtest-lab', 'vm2', 'net1');
  const c = internalPorts('hubtest-other', 'vm3', 'net1');
  assert.equal(a.port, b.port, 'one hub per network name');
  assert.notEqual(a.port, c.port);
  assert.notEqual(a.peer, b.peer, 'each card has its own port');
  assert.ok(internalNetdev('hubtest-lab', 'net1', 'vm1').includes(`local.port=${a.peer},`) && internalNetdev('hubtest-lab', 'net1', 'vm1').endsWith(`remote.port=${a.port}`));
  // stand-ins for three QEMU cards
  const card = (port) => new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.got = [];
    s.on('message', (m) => s.got.push(m.toString()));
    s.bind(port, '127.0.0.1', () => resolve(s));
  });
  const [sa, sb, sc] = await Promise.all([card(a.peer), card(b.peer), card(c.peer)]);
  await internalHub(a);
  await internalHub(c);
  // the runner restarted while vm2 ran: its hub comes back from the QEMU command line
  restoreInternalHubs([`qemu -netdev ${internalNetdev('hubtest-lab', 'net1', 'vm2')} -device virtio-net-pci`]);
  await internalHub({ port: b.port });
  assert.ok(internalHubs().find((h) => h.port === a.port).peers.includes(b.peer));
  sa.send('frame-from-a', a.port, '127.0.0.1');
  sc.send('frame-from-c', c.port, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 200));
  sb.send('frame-from-b', b.port, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(sb.got, ['frame-from-a']);
  assert.deepEqual(sa.got, ['frame-from-b'], 'a hears b, not its own frame');
  assert.deepEqual(sc.got, [], 'another network hears nothing');
  for (const s of [sa, sb, sc]) s.close();
});

test('screen size at start: VirtIO GPU xres/yres, Tart display (Retina doubles the pixels)', async () => {
  const { tartDisplay } = await import('../src/tart.js');
  assert.match(args({ os: 'linux', arch: 'aarch64', screen: '1920x1080' }), /-device virtio-gpu-pci,xres=1920,yres=1080 /);
  assert.match(args({ os: 'linux', arch: 'x86_64', screen: '1280x800' }), /-device virtio-vga,xres=1280,yres=800 /);
  assert.match(args({ os: 'linux', arch: 'aarch64', screen: '1920x1080', monitors: 2 }), /virtio-gpu-pci,id=video0,max_outputs=2,xres=1920,yres=1080 /);
  assert.match(args({ os: 'linux', arch: 'aarch64' }), /-device virtio-gpu-pci /, 'no size: QEMU default');
  assert.ok(!args({ os: 'windows', arch: 'aarch64', screen: '1920x1080' }).includes('xres'), 'ramfb has no size to set');
  assert.ok(!args({ os: 'linux', arch: 'aarch64', screen: '1920x1080;x' }).includes('xres'));
  assert.equal(tartDisplay('1440x900'), '1440x900px');
  assert.equal(tartDisplay('1440x900@2x'), '2880x1800px@144');
  assert.equal(tartDisplay(null), null, 'no size: leave the VM as installed');
  assert.equal(tartDisplay('1440x900 --random-mac'), null);
});

test('USB capture helper finds -run-with on new QEMU (QEMU 10 and later have no -runas)', async () => {
  const src = fs.readFileSync(new URL('../scripts/vmm-qemu-capture', import.meta.url), 'utf8');
  assert.match(src, /set -euo pipefail/);
  // `qemu -run-with help | grep -q` under pipefail fails whenever grep stops reading early
  assert.ok(!/-run-with help[^\n]*\|\s*grep -q/.test(src), 'no grep -q pipe under pipefail');
  const m = src.match(/RUN_WITH_HELP="\$\("\$BIN" -run-with help 2>&1 \|\| true\)"\ncase "\$RUN_WITH_HELP" in\n  \*user=\*\) DROP=\(-run-with "user=\$USER_NAME"\) ;;/);
  assert.ok(m, 'reads the whole answer, then looks for user=');
  // the same lines, run against a stand-in QEMU that prints a long help text
  const { spawnSync } = await import('node:child_process');
  const path = await import('node:path');
  const os = await import('node:os');
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cap-')), 'qemu');
  fs.writeFileSync(fake, '#!/bin/bash\nfor i in $(seq 1 2000); do echo "  chroot=<str> exit-with-parent=<bool> padding padding"; done\necho "  user=<str>"\n', { mode: 0o755 });
  const snippet = src.slice(src.indexOf('RUN_WITH_HELP='), src.indexOf('esac', src.indexOf('RUN_WITH_HELP=')) + 4);
  const r = spawnSync('bash', ['-c', `set -euo pipefail; BIN=${fake}; USER_NAME=someone; ${snippet}; echo "\${DROP[@]}"`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '-run-with user=someone');
});

test('a VM on another drive keeps its sockets in the data folder (ExFAT and FAT drives can\'t hold them)', async () => {
  const { createVmDir } = await import('../src/storage.js');
  const { paths } = await import('../src/qemu.js');
  const { vmDir, DATA_DIR } = await import('../src/util.js');
  createVmDir('sockin1');
  const inside = paths('sockin1');
  assert.equal(inside.sockDir, inside.dir);
  assert.equal(inside.qmp, `${vmDir('sockin1')}/qmp.sock`);
  assert.equal(inside.tpmSock, `${vmDir('sockin1')}/tpm/swtpm.sock`);
  const ext = fs.mkdtempSync('/tmp/vmm-ext-');
  createVmDir('sockex2', { location: ext, name: 'Ext' });
  const out = paths('sockex2');
  assert.equal(out.sockDir, `${DATA_DIR}/run/sockex2`);
  for (const k of ['qmp', 'vnc', 'qga', 'tpmSock']) assert.ok(out[k].startsWith(`${DATA_DIR}/run/sockex2/`), k);
  assert.ok(out.disk.startsWith(vmDir('sockex2')), 'the disk stays on the drive');
  assert.ok(Buffer.byteLength(out.tpmSock) < 104, 'macOS socket paths are limited to 104 bytes');
  // a VM that was already running with its sockets in its folder keeps them there
  fs.writeFileSync(`${vmDir('sockex2')}/qmp.sock`, '');
  assert.equal(paths('sockex2').qmp, `${vmDir('sockex2')}/qmp.sock`);
  // deleting the VM takes its socket folder with it
  fs.rmSync(`${vmDir('sockex2')}/qmp.sock`);
  fs.mkdirSync(`${DATA_DIR}/run/sockex2`, { recursive: true });
  const { remove } = await import('../src/qemu.js');
  await remove('sockex2');
  assert.equal(fs.existsSync(`${DATA_DIR}/run/sockex2`), false);
  assert.equal(fs.existsSync(vmDir('sockex2')), false);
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

test('unattended Setup turns on Remote Desktop only when asked', async () => {
  const { unattendXml } = await import('../src/windrivers.js');
  const on = unattendXml('aarch64', { name: 'vmtest' }, 'win', { rdp: true });
  assert.match(on, /Microsoft-Windows-TerminalServices-LocalSessionManager[^>]*>\s*<fDenyTSConnections>false<\/fDenyTSConnections>/);
  assert.match(on, /<Order>2<\/Order>\s*<Path>netsh\.exe advfirewall firewall set rule group="@FirewallAPI\.dll,-28752" new enable=Yes<\/Path>/);
  const off = unattendXml('aarch64', { name: 'vmtest' }, 'win');
  assert.doesNotMatch(off, /TerminalServices|netsh/);
});

test('Windows 7 and XP get an older PC: i440FX, BIOS, IDE, USB 1.1 tablet, inbox drivers', async () => {
  const { audioDevice } = await import('../src/qemu.js');
  const { legacyWindows } = await import('../src/windrivers.js');
  const win = { os: 'windows', arch: 'x86_64', firmware: 'bios' };
  const ten = args({ ...win, winVersion: '10' }, { accel: 'tcg' });
  assert.match(ten, /-machine q35/);
  assert.match(ten, /-cpu max,hv-relaxed,hv-vapic,hv-spinlocks=0x1fff /);
  assert.match(args({ os: 'linux', arch: 'x86_64' }, { accel: 'tcg' }), /-cpu max /, 'no Hyper-V hints for Linux');
  assert.match(ten, /usb-tablet,bus=xhci\.0/);
  assert.match(ten, /e1000e,netdev=net0/);
  const seven = args({ ...win, winVersion: '7', disks: [{ id: 'd1' }] }, { accel: 'tcg' });
  assert.match(seven, /-machine pc( |$)/);
  assert.match(seven, /-cpu Nehalem,hv-relaxed/);
  assert.match(seven, /-device ide-hd,bus=ide\.0,unit=0,drive=hd0/);
  assert.match(seven, /-device ide-hd,bus=ide\.0,unit=1,drive=hd-d1/);
  assert.match(seven, /ide-cd,bus=ide\.1,unit=0,drive=cd0/);
  assert.match(seven, /ide-cd,bus=ide\.1,unit=1,drive=cd1/);
  assert.match(seven, /piix3-usb-uhci,id=uhci -device usb-tablet,bus=uhci\.0/);
  assert.doesNotMatch(seven, /usb-kbd|nvme|usb-storage|if=pflash/);
  assert.match(seven, /-device e1000,netdev=net0/);
  assert.match(seven, /-device VGA/);
  const xp = args({ ...win, winVersion: 'xp', audio: 'auto' }, { accel: 'tcg' });
  assert.match(xp, /-machine pc,pcspk-audiodev=snd0/);
  assert.match(xp, /-cpu coreduo /, 'XP gets no Hyper-V hints');
  assert.match(xp, /-device rtl8139,netdev=net0/);
  assert.match(xp, /-device cirrus-vga/);
  assert.match(xp, /-device AC97,audiodev=snd0/);
  assert.equal(audioDevice({ ...win, winVersion: '7', audio: 'auto' }), 'hda');
  assert.match(args({ ...win, winVersion: '7' }, { accel: 'hvf' }), /-cpu host/, 'an Intel Mac runs it natively');
  assert.throws(() => args({ ...win, winVersion: 'xp', disks: [{ id: 'd1' }, { id: 'd2' }] }), /one extra disk/);
  assert.equal(legacyWindows({ ...win, winVersion: 'xp' }), 'xp');
  assert.equal(legacyWindows({ ...win, arch: 'aarch64', winVersion: '7' }), null);
  assert.equal(legacyWindows({ os: 'linux', arch: 'x86_64', winVersion: '7' }), null);
});

test('Windows 95, 98 and Me get only hardware they know, and a CPU that survives a restart', async () => {
  const { audioDevice } = await import('../src/qemu.js');
  const nine = { os: 'windows', arch: 'x86_64', firmware: 'bios', winVersion: '9x', cpus: 4, memoryMB: 4096, audio: 'auto' };
  const a = args(nine, { accel: 'tcg', vdagent: true });
  assert.match(a, /-machine pc,pcspk-audiodev=snd0/);
  assert.match(a, /-cpu pentium3,-apic /, 'with an APIC, Windows 98 hangs at its logo after a restart');
  assert.match(a, /-smp 1 -m 512 /, 'one CPU and at most 512 MB, whatever is saved');
  assert.match(a, /ide-hd,bus=ide\.0,unit=0,drive=hd0/);
  assert.match(a, /ide-cd,bus=ide\.1,unit=0,drive=cd0/);
  assert.match(a, /-device cirrus-vga/);
  assert.match(a, /-device pcnet,netdev=net0/);
  assert.match(a, /-device sb16,audiodev=snd0/);
  assert.doesNotMatch(a, /xhci|usb-|uhci|virt|vdagent|nvme|if=pflash|hv-/, 'an unknown device would ask for the Windows CD');
  assert.match(args({ ...nine, display: 'std' }, { accel: 'tcg' }), /-device VGA,edid=off/);
  assert.doesNotMatch(args({ ...nine, usb: [{ vendorId: '2341', productId: '0043' }], shares: [{ tag: 'a', path: '/x' }] }, { accel: 'tcg' }), /usb-host|9p/);
  assert.match(args(nine, { accel: 'hvf' }), /-cpu pentium3,-apic /, "today's CPUs are too new for it");
  assert.equal(audioDevice({ ...nine, audio: 'hda' }), 'sb16');
  assert.equal(audioDevice({ ...nine, audio: 'off' }), null);
  assert.throws(() => args({ ...nine, disks: [{ id: 'd1' }, { id: 'd2' }] }), /one extra disk/);
});

test('shared folders keep their PCI slot, and only they may differ when changed live', async () => {
  const { shareSlots, baseArgsHash, argsHash } = await import('../src/qemu.js');
  const a = args({ os: 'linux', arch: 'aarch64', shares: [{ tag: 'b', path: '/x', slot: 3 }, { tag: 'a', path: '/y' }] });
  assert.match(a, /virtio-9p-pci,id=share3,fsdev=fs3,mount_tag=b,addr=0x1a/);
  assert.match(a, /virtio-9p-pci,id=share0,fsdev=fs0,mount_tag=a,addr=0x17/, 'a share without a slot takes the first free one');
  assert.deepEqual(shareSlots([{ slot: 1 }, { slot: 1 }, {}]).map((x) => x.slot), [1, 0, 2], 'a duplicate slot is reassigned');
  assert.throws(() => shareSlots(Array.from({ length: 9 }, () => ({}))), /up to 8/);
  const build = (shares) => buildArgs({ id: 'abcd1234', name: 'vm', cpus: 2, memoryMB: 2048, os: 'linux', arch: 'aarch64', shares }, { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false });
  const one = build([{ tag: 'a', path: '/y', slot: 0 }]);
  const two = build([{ tag: 'a', path: '/y', slot: 0 }, { tag: 'b', path: '/x', slot: 1 }]);
  assert.notEqual(argsHash(one), argsHash(two));
  assert.equal(baseArgsHash(one), baseArgsHash(two), 'adding a share changes nothing else');
  const more = buildArgs({ id: 'abcd1234', name: 'vm', cpus: 4, memoryMB: 2048, os: 'linux', arch: 'aarch64', shares: [] }, { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false });
  assert.notEqual(baseArgsHash(one), baseArgsHash(more), 'other hardware still counts');
  const { cannotChangeLive, planSlots } = await import('../src/liveshares.js');
  // removing a folder leaves its device (and slot) until restart; a new folder goes elsewhere
  const A = { tag: 'a', path: '/a', slot: 0 }, B = { tag: 'b', path: '/b', slot: 1 };
  let plan = planSlots([A], [A, B], []);
  assert.deepEqual(plan.ghosts, [{ tag: 'b', slot: 1 }]);
  plan = planSlots([A, { tag: 'c', path: '/c', slot: 1 }], [A], plan.ghosts);
  assert.deepEqual(plan.shares.map((x) => [x.tag, x.slot]), [['a', 0], ['c', 2]], "c can't take b's place");
  assert.deepEqual(plan.ghosts, [{ tag: 'b', slot: 1 }]);
  plan = planSlots([A, { tag: 'b', path: '/b2', slot: 3 }], [A], [{ tag: 'b', slot: 1 }]);
  assert.deepEqual(plan.shares.map((x) => [x.tag, x.slot]), [['a', 0], ['b', 1]], 'a folder with the same name moves back into its place');
  assert.deepEqual(plan.ghosts, []);
  const full = Array.from({ length: 8 }, (_, i) => ({ tag: `g${i}`, slot: i }));
  assert.throws(() => planSlots([{ tag: 'new', path: '/n' }], [], full), /restart/);
  assert.match(cannotChangeLive({ id: 'abcd1234', engine: 'tart', os: 'linux' }), /Tart/);
  assert.match(cannotChangeLive({ id: 'abcd1234', engine: 'qemu', os: 'windows' }), /Windows/);
  assert.equal(cannotChangeLive({ id: 'abcd1234', engine: 'qemu', os: 'linux' }), null);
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

test('a QEMU VM with no folder reports no location (the runner marks it missing, not just off)', async () => {
  const qemu = await import('../src/qemu.js');
  const st = qemu.status('nosuchvm0');
  assert.equal(st.running, false);
  assert.ok('location' in st);
  assert.equal(st.location, null);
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

test('isolated VM: locked down to no network, no shares, USB, clipboard, sound or forwards', async () => {
  const isolation = await import('../src/isolation.js');
  const loose = {
    id: 'abcd1234', name: 'vm', os: 'windows', arch: 'aarch64', cpus: 2, memoryMB: 2048, isolated: true,
    network: { mode: 'none' }, nics: [{ mode: 'internal', name: 'lab' }],
    shares: [{ tag: 'home', path: '/Users/x', slot: 0 }], usb: [{ vendorId: '05ac', productId: '12a8' }],
    clipboard: true, audio: 'hda', gpu3d: 'opengl', portForwards: [{ host: 2222, guest: 22 }], rdp: { enabled: true, port: 3389, lan: true },
  };
  const spec = isolation.lockDown(loose);
  assert.deepEqual([spec.shares, spec.usb, spec.portForwards], [[], [], []]);
  assert.equal(spec.clipboard, false);
  assert.equal(spec.audio, 'off');
  assert.equal(spec.gpu3d, 'off');
  assert.deepEqual(spec.rdp, { enabled: false });
  assert.deepEqual(spec.network, { mode: 'none' });
  assert.deepEqual(spec.nics, [{ mode: 'internal', name: 'lab' }]);
  const a = buildArgs(spec, { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false, vdagent: true });
  isolation.checkArgs(a); // nothing that reaches the host
  const s = a.join(' ');
  assert.doesNotMatch(s, /user,id=|hostfwd|qemu-vdagent|virtio-9p|usb-host|bridge,|socket,id=net/);
  assert.match(s, /dgram,id=net1,.*remote\.host=127\.0\.0\.1/, 'the internal network stays');
});

test('isolated VM: NAT and bridged are refused, not quietly changed', async () => {
  const isolation = await import('../src/isolation.js');
  const base = { id: 'abcd1234', isolated: true };
  for (const mode of ['nat', 'bridged', undefined]) {
    assert.throws(() => isolation.lockDown({ ...base, network: mode ? { mode } : undefined }), /isolated/);
  }
  assert.throws(() => isolation.lockDown({ ...base, network: { mode: 'none' }, nics: [{ mode: 'bridged', iface: 'en0' }] }), /bridged/);
  assert.throws(() => isolation.lockDown({ ...base, network: { mode: 'nat', restrict: true } }), /nat/);
});

test('isolated VM: the last check catches anything that reaches the host on the command line', async () => {
  const { checkArgs } = await import('../src/isolation.js');
  const ok = ['-nic', 'none', '-device', 'virtio-net-pci,netdev=net1', '-netdev', 'dgram,id=net1,local.type=inet,local.host=127.0.0.1,local.port=40001,remote.type=inet,remote.host=127.0.0.1,remote.port=20001'];
  checkArgs(ok);
  const bad = [
    ['-netdev', 'user,id=net0,restrict=on'],
    ['-netdev', 'socket,id=net0,fd=3'],
    ['-netdev', 'bridge,id=net0,br=br0'],
    ['-netdev', 'dgram,id=net1,remote.type=inet,remote.host=192.168.1.5,remote.port=20001'],
    ['-device', 'usb-host,vendorid=0x05ac'],
    ['-device', 'virtio-9p-pci,id=share0'],
    ['-fsdev', 'local,id=fs0,path=/Users/x'],
    ['-chardev', 'qemu-vdagent,id=vdagent0,clipboard=on'],
    ['-virtfs', 'local,path=/x'],
  ];
  for (const b of bad) assert.throws(() => checkArgs([...ok, ...b]), /isolated/, b.join(' '));
});

test('isolated VM: a marker in its folder refuses USB, shared folders and downloads', async () => {
  const isolation = await import('../src/isolation.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-iso-'));
  isolation.refuseIfIsolated(dir, 'USB devices');
  isolation.mark(dir, true);
  assert.throws(() => isolation.refuseIfIsolated(dir, 'USB devices'), (e) => e.status === 409 && /isolated.*USB/.test(e.message));
  isolation.mark(dir, false);
  isolation.refuseIfIsolated(dir, 'USB devices');
  fs.rmSync(dir, { recursive: true });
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
    const answer = ({ execute, arguments: a }) => {
      seen.push(execute);
      if (execute === 'guest-sync') return a.id;
      if (execute === 'guest-get-osinfo') return os === 'windows' ? { id: 'mswindows' } : { id: 'ubuntu' };
      if (execute === 'guest-file-open') return 7;
      if (execute === 'guest-file-read') return { count: meminfo.length, 'buf-b64': Buffer.from(meminfo).toString('base64'), eof: true };
      if (execute === 'guest-exec') return { pid: 9 };
      if (execute === 'guest-exec-status') return { exited: true, exitcode: 0, 'out-data': Buffer.from('16700000 10556000\r\n').toString('base64') };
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

// ---------- imported Windows 98: hardware set up without wizards (win9x.js) ----------
/** A small FAT disk with C:\\WINDOWS\\SYSTEM.DAT in two pieces, so the wanted value isn't where a straight read puts it. */
function win98Disk({ bits, registry, folder = 'WINDOWS    ' }) {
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

test('test template readiness: Windows and Linux answers become a checklist', async () => {
  const { windowsItems, linuxItems, WINDOWS_SCRIPT } = await import('../src/checkready.js');
  const good = windowsItems('noise\n{"defender":{"on":true,"realtime":true,"signatureAgeDays":1},"powershell":"5.1.26100","arch":"ARM64","build":26100,"users":["tester"],"autoSignIn":true}');
  assert.ok(good.every((x) => x.ok), JSON.stringify(good));
  assert.match(good.find((x) => x.id === 'user').label, /tester/);
  const off = windowsItems('{"defender":{"on":true,"realtime":false,"signatureAgeDays":40},"users":[]}');
  assert.equal(off.find((x) => x.id === 'defender').ok, false);
  assert.match(off.find((x) => x.id === 'signatures').label, /40 days/);
  assert.ok(off.every((x) => !x.blocking), 'Defender, definitions and signing in are warnings, not blockers');
  const sign = off.find((x) => x.id === 'autosignin');
  assert.equal(sign.ok, false);
  assert.match(sign.hint, /AutoAdminLogon/);
  assert.match(WINDOWS_SCRIPT, /AutoAdminLogon/);
  const fast = windowsItems('{"defender":{"on":true,"realtime":true,"signatureAgeDays":1},"users":["tester"],"fastStartup":1}').find((x) => x.id === 'faststartup');
  assert.deepEqual([fast.ok, fast.blocking], [false, true], 'copies of a hibernated Windows never answer');
  assert.match(fast.hint, /HiberbootEnabled 0/);
  const broken = windowsItems('not json');
  assert.equal(broken[0].blocking, true);
  assert.equal(broken[0].ok, false);
  const lin = linuxItems('strace\nfile\n');
  assert.equal(lin.find((x) => x.id === 'tool-strace').ok, true);
  assert.equal(lin.find((x) => x.id === 'tool-python3').ok, false);
  assert.match(lin.find((x) => x.id === 'tool-python3').hint, /apt install python3/);
  assert.doesNotMatch(WINDOWS_SCRIPT, /Set-MpPreference|Disable/i, 'the check only reads; it never turns Defender off');
});

test('file check: the VM is an isolated copy, on no network or the fake internet only', async () => {
  const fc = await import('../src/filecheck.js');
  const isolation = await import('../src/isolation.js');
  const spec = { id: 'tpl12345', name: 'win', os: 'windows', arch: 'aarch64', engine: 'qemu', cpus: 4, memoryMB: 8192,
    network: { mode: 'nat' }, shares: [{ tag: 'x', path: '/Users/x' }], clipboard: true, isolated: true };
  const r = { id: 'fck0123abcd', network: 'none', template: { id: 'tpl12345', name: 'win', spec } };
  const s = fc.checkSpec(r);
  assert.equal(s.id, 'fck0123abcd');
  assert.equal(s.isolated, true);
  assert.deepEqual(s.network, { mode: 'none' });
  assert.deepEqual(s.nics, []);
  const locked = isolation.lockDown(s); // what qemu.start really runs
  assert.deepEqual([locked.shares, locked.clipboard], [[], false]);
  assert.deepEqual(fc.checkSpec({ ...r, network: 'fakenet' }).network, { mode: 'internal', name: 'fakenet' });
  assert.throws(() => fc.validateRequest({ template: { id: 'tpl12345', spec: { ...spec, os: 'macos' } } }), /Windows or Linux/);
  assert.throws(() => fc.validateRequest({ template: { id: 'tpl12345', spec }, durationSec: 5 }), /durationSec/);
  assert.equal(fc.validateRequest({ template: { id: 'tpl12345', spec }, network: 'internet' }).network, 'none', 'no real internet, ever');
});

test('file check: names in the VM and the opening scripts never splice in raw text', async () => {
  const fc = await import('../src/filecheck.js');
  const sha = 'ab'.repeat(32);
  assert.equal(fc.guestFileName('Setup.EXE', sha), 'sample-abababab.exe');
  assert.equal(fc.guestFileName('notes', sha), 'sample-abababab');
  assert.equal(fc.guestFileName('x.$(rm -rf)', sha), 'sample-abababab');
  assert.equal(fc.cleanFileName('C:\\evil\\..\\a"b.exe'), 'a_b.exe');
  const ps = fc.windowsOpenScript("C:\\Users\\o'brien\\Downloads\\sample-abababab.exe", "o'brien");
  assert.doesNotMatch(ps, /o'brien/, 'values arrive base64-encoded');
  assert.match(ps, /LogonType Interactive/);
  assert.match(fc.LINUX_OPEN_SCRIPT, /runuser -u "\$u"/);
});

test('file check: the upload is hashed, size-limited and stored read-only, then queued', async () => {
  const fc = await import('../src/filecheck.js');
  const { Readable } = await import('node:stream');
  const crypto = await import('node:crypto');
  const spec = { id: 'tplzzzz1', os: 'linux', arch: 'aarch64', engine: 'qemu' };
  const run = fc.createRun({ template: { id: 'tplzzzz1', name: 't', spec }, fileName: 'eicar.com', durationSec: 60 });
  assert.match(run.id, /^fck[a-f0-9]{8}$/);
  assert.equal(run.state, 'uploading');
  const body = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
  const got = await fc.receiveFile(run.id, Readable.from([Buffer.from(body)]));
  assert.equal(got.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(got.size, body.length);
  await assert.rejects(() => fc.receiveFile(run.id, Readable.from([Buffer.from('x')])), /already has its file/);
  const empty = fc.createRun({ template: { id: 'tplzzzz1', name: 't', spec }, fileName: 'e' });
  await assert.rejects(() => fc.receiveFile(empty.id, Readable.from([])), /empty/);
  // no such template, so the run ends in an error once it tries to clone; it must not hang
  for (let i = 0; i < 50 && !fc.getRun(run.id).final; i++) await new Promise((r) => setTimeout(r, 50));
  const done = fc.getRun(run.id);
  assert.ok(done.final, done.state);
  assert.ok(!fs.existsSync(path.join(process.env.VMM_DATA_DIR, 'filecheck', run.id, 'sample')), 'the Mac keeps no copy of the file');
  fc.deleteRun(run.id);
  fc.deleteRun(empty.id);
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

test('file check: Windows 11 is named as such, and what Defender found becomes red flags', async () => {
  const { windowsName } = await import('../src/guestagent.js');
  assert.equal(windowsName({ 'pretty-name': 'Windows 10 Pro', 'kernel-release': '26100' }), 'Windows 11 Pro');
  assert.equal(windowsName({ 'pretty-name': 'Windows 10 Pro', 'kernel-release': '19045' }), 'Windows 10 Pro');
  assert.equal(windowsName({}), null);
  const fc = await import('../src/filecheck.js');
  const ps = fc.defenderScript("C:\\Users\\Public\\Downloads\\sample-275a021b.com");
  assert.match(ps, /LastBootUpTime/, "only this copy's detections, or ones naming the file");
  assert.match(ps, /Start-MpScan -ScanType CustomScan -ScanPath \$path/, 'the file is scanned again at the end');
  assert.doesNotMatch(ps, /sample-275a021b/, 'the path arrives base64-encoded');
  assert.match(fc.DEFENDER_READY_SCRIPT, /RealTimeProtectionEnabled/);
  const one = fc.parseDefender('x\n{"ok":true,"detections":{"name":"Virus:DOS/EICAR_Test_File","severity":5,"files":["file:_C:\\\\Users\\\\Public\\\\Downloads\\\\sample-275a021b.com"],"removed":true}}');
  assert.equal(one.checked, true);
  assert.deepEqual(one.detections.map((d) => [d.name, d.severity, d.removed]), [['Virus:DOS/EICAR_Test_File', 'severe', true]]);
  assert.match(one.detections[0].files[0], /sample-275a021b\.com/);
  const d = { name: 'Virus:DOS/EICAR_Test_File', severity: 5, files: ['file:_C:\\x.com'], removed: true };
  assert.equal(fc.parseDefender(JSON.stringify({ ok: true, detections: [d, d, { ...d, files: ['file:_C:\\y.com'] }] })).detections.length, 2, 'the same find is listed once');
  assert.deepEqual(fc.parseDefender('{"ok":true,"realtime":true,"fileThere":false,"dropped":2,"detections":[]}'),
    { checked: true, realtime: true, scanned: false, fileThere: false, dropped: 2, detections: [] });
  assert.equal(fc.parseDefender('{"ok":true,"detections":[]}').realtime, false, 'no answer about protection is not "on"');
  assert.equal(fc.parseDefender('{"ok":false,"error":"Access denied"}').error, 'Access denied');
  assert.equal(fc.parseDefender('').checked, false);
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

test('behaviour report: the Linux scripts run and print what the parser reads', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux only');
  const b = await import('../src/behaviour.js');
  const { execFileSync } = await import('node:child_process');
  const snap = b.parseSnapshot(execFileSync('/bin/sh', ['-c', b.LINUX_SNAPSHOT, 'sh'], { encoding: 'utf8' }));
  // the script's parent (here this test, in a check the guest agent) and what it runs are left out
  assert.ok(snap && snap.processes.length > 0);
  assert.equal(snap.agent, process.pid);
  assert.ok(!snap.processes.some((p) => p.pid === process.pid), "the agent's own work isn't listed");
  assert.ok(snap.processes.some((p) => p.pid === process.ppid), 'everything else is');
  const dir = fs.mkdtempSync('/tmp/vmm-beh-');
  const files = b.parseFiles(execFileSync('/bin/sh', ['-c', b.LINUX_FILES_SCRIPT, 'sh', path.join(dir, 'sample')], { encoding: 'utf8' }));
  assert.ok(files && Number.isInteger(files.total));
  fs.rmSync(dir, { recursive: true, force: true });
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
  assert.ok(guestCommand('windows', 'é'.repeat(4000)).arg.join(' ').length < 32000);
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

test('file check: cancelled while the file is uploading, it stays cancelled', async () => {
  const fc = await import('../src/filecheck.js');
  const { PassThrough } = await import('node:stream');
  const spec = { id: 'tplzzzz2', os: 'linux', arch: 'aarch64', engine: 'qemu' };
  const run = fc.createRun({ template: { id: 'tplzzzz2', name: 't', spec }, fileName: 'slow.bin', durationSec: 60 });
  const body = new PassThrough();
  const got = fc.receiveFile(run.id, body);
  body.write('first half ');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fc.cancelRun(run.id)).state, 'cancelled');
  body.end('second half');
  await assert.rejects(got, /cancelled while the file was uploading/);
  assert.equal(fc.getRun(run.id).state, 'cancelled', 'the check never runs');
  assert.ok(!fs.existsSync(path.join(process.env.VMM_DATA_DIR, 'filecheck', run.id, 'sample')), 'and its file is gone');
  fc.deleteRun(run.id);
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

test('auto sign-in: what is typed goes into the script only as base64', async () => {
  const c = await import('../src/checkready.js');
  const evil = "x'; Remove-Item C:\\ -Recurse; '$(calc)";
  const script = c.autoSignInScript('tester', evil);
  assert.ok(!script.includes(evil) && !script.includes('$(calc)'), 'the password is not in the script as text');
  assert.ok(script.includes(Buffer.from(evil, 'utf8').toString('base64')));
  assert.match(script, /ValidateCredentials/, 'the password is checked before it is stored');
  assert.ok(script.indexOf('ValidateCredentials') < script.indexOf('AutoAdminLogon'));
  assert.deepEqual(c.autoSignInRequest({ user: ' tester ', password: 'p w' }), { user: 'tester', password: 'p w' });
  for (const bad of [{}, { user: 'tester' }, { user: 'a\\b', password: 'x' }, { user: '..', password: 'x' }, { user: 'x'.repeat(21), password: 'x' },
    { user: 'tester', password: 'a\nb' }, { user: 'tester', password: 'x'.repeat(128) }, { user: 'tester', password: 5 }]) {
    assert.throws(() => c.autoSignInRequest(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('auto sign-in: the answer from the VM becomes a result or a clear error', async () => {
  const c = await import('../src/checkready.js');
  const agent = (word) => ({
    async cmd(name) {
      if (name === 'guest-exec') return { pid: 1 };
      return { exited: true, exitcode: 0, 'out-data': Buffer.from(`${word}\n`).toString('base64') };
    },
  });
  const win = { os: 'windows' };
  const body = { user: 'tester', password: 'secret-pass' };
  assert.deepEqual(await c.autoSignIn(agent('on'), win, body), { on: true, user: 'tester' });
  await assert.rejects(c.autoSignIn(agent('badpassword'), win, body), (e) => e.status === 400 && !e.message.includes('secret-pass'));
  await assert.rejects(c.autoSignIn(agent('nouser'), win, body), (e) => e.status === 400 && /tester/.test(e.message));
  await assert.rejects(c.autoSignIn(agent('???'), win, body), (e) => e.status === 502);
  await assert.rejects(c.autoSignIn(agent('on'), { os: 'linux' }, body), (e) => e.status === 400);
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

test('auto sign-in: off removes the stored password', async () => {
  const c = await import('../src/checkready.js');
  assert.match(c.AUTO_SIGNIN_OFF_SCRIPT, /AutoAdminLogon -Value '0'/);
  assert.match(c.AUTO_SIGNIN_OFF_SCRIPT, /Remove-ItemProperty -Path \$w -Name DefaultPassword/);
  const agent = (word) => ({ async cmd(name) { return name === 'guest-exec' ? { pid: 1 } : { exited: true, exitcode: 0, 'out-data': Buffer.from(`${word}\n`).toString('base64') }; } });
  assert.deepEqual(await c.autoSignIn(agent('off'), { os: 'windows' }, { off: true }), { on: false });
  await assert.rejects(c.autoSignIn(agent('stillthere'), { os: 'windows' }, { off: true }), (e) => e.status === 502);
});
