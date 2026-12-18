import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeIso, buildUserData, buildSeed } from '../src/cloudinit.js';
import { buildArgs } from '../src/qemu.js';
import { parseCpuTime } from '../src/stats.js';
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
  fs.rmSync(root, { recursive: true, force: true });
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
  assert.match(sh, /-fsdev local,id=fs0,path=\/Users\/me\/my,,code,security_model=mapped-xattr -device virtio-9p-pci,fsdev=fs0,mount_tag=code/);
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
  assert.deepEqual(uno, { vendorId: '2341', productId: '0043', name: 'Arduino Uno & Co', vendor: 'Arduino', serial: 'A1B2', bus: 2, addr: 3, deviceClass: 2 });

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
