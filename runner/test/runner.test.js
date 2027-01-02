import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { buildArgs, monitorsOf } from '../src/qemu.js';
import { placesOf, keepPlaces, lastPlaces, notePlaces } from '../src/cardplace.js';
import { macFor, parseArpDarwin, qemuNetwork } from '../src/network.js';
import { args, p } from './qemu-args.js';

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

test('USB sound has a port of its own, and is left out when a saved state is loaded', async () => {
  const { hasUsbSound, withoutUsbSound } = await import('../src/usbsound.js');
  const list = ['-device', 'usb-kbd,bus=xhci.0', '-device', 'usb-audio,bus=xhci.0,audiodev=snd0,port=15,id=usbsnd', '-m', '512'];
  assert.match(args({ os: 'windows', arch: 'aarch64', audio: 'auto' }), new RegExp(`${list[2]} ${list[3]}( |$)`));
  assert.equal(hasUsbSound(list), true);
  assert.deepEqual(withoutUsbSound(list), ['-device', 'usb-kbd,bus=xhci.0', '-m', '512']);
  assert.equal(hasUsbSound(withoutUsbSound(list)), false);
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
  assert.equal(args({ os: 'linux', arch: 'aarch64', cdBus: 'ide' }), a, 'an ARM machine has no IDE: the automatic choice');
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

test('a second NAT card has a network of its own, so both never get the same address', async () => {
  const { extraNetworks } = await import('../src/qemu.js');
  const nets = (spec) => extraNetworks({ id: 'x', ...spec }).map((n) => n.netdev.replace(/^dgram.*/, 'dgram'));
  assert.deepEqual(nets({ nics: [{ mode: 'nat' }, { mode: 'internal' }, { mode: 'nat' }] }),
    ['user,id=net1,net=10.0.3.0/24,ipv6-net=fec0:0:0:3::/64', 'dgram', 'user,id=net3,net=10.0.4.0/24,ipv6-net=fec0:0:0:4::/64']);
  // the first NAT card stays 10.0.2.x, also when it isn't the first card: the Mac is at 10.0.2.2
  assert.deepEqual(nets({ network: { mode: 'internal' }, nics: [{ mode: 'nat' }, {}] }), ['user,id=net1', 'user,id=net2,net=10.0.3.0/24,ipv6-net=fec0:0:0:3::/64']);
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

test('monitorsOf: one by default, capped at four, VirtIO only', () => {
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64' }), 1, 'a missing value gives one');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 'junk' }), 1, 'a junk value gives one');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 10 }), 4, 'more than four is capped at four');
  assert.equal(monitorsOf({ os: 'linux', arch: 'aarch64', monitors: 3, display: 'std' }), 1, 'a non-VirtIO display gives one');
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

test('migration target arguments are left out of the suspend check', async () => {
  const { argsHash } = await import('../src/qemu.js');
  const base = ['-m', '1024', '-drive', 'if=none,id=hd0'];
  assert.equal(argsHash(base), argsHash(base.filter((x, i) => !(x === '-incoming' || base[i - 1] === '-incoming'))));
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

test('Windows 7 and XP get an older PC: i440FX, BIOS, IDE, USB 1.1 tablet, inbox drivers', async () => {
  const { audioDevice } = await import('../src/qemu.js');
  const { legacyWindows } = await import('../src/windrivers.js');
  const win = { os: 'windows', arch: 'x86_64', firmware: 'bios' };
  const ten = args({ ...win, winVersion: '10' }, { accel: 'tcg' });
  assert.match(ten, /-machine q35/);
  assert.match(ten, /-cpu max,hv-relaxed,hv-vapic,hv-spinlocks=0x1fff /);
  assert.match(args({ os: 'linux', arch: 'x86_64' }, { accel: 'tcg' }), /-cpu max /, 'no Hyper-V hints for Linux');
  assert.match(args({ os: 'windows', arch: 'aarch64' }, { accel: 'tcg' }), /-cpu max /, 'nor for an ARM CPU, which has none');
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
  const { audioDevice, looseHashes } = await import('../src/qemu.js');
  const nine = { os: 'windows', arch: 'x86_64', firmware: 'bios', winVersion: '9x', cpus: 4, memoryMB: 4096, audio: 'auto' };
  assert.match(args({ ...nine, nic: 'usb-net' }), /-device pcnet,netdev=net0/, 'it has no USB for a USB network card');
  const a = args(nine, { accel: 'tcg', vdagent: true });
  assert.match(a, /-machine pc,pcspk-audiodev=snd0/);
  assert.match(a, /-cpu pentium3,-apic /, 'with an APIC, Windows 98 hangs at its logo after a restart');
  assert.match(a, /-smp 1 -m 512 /, 'one CPU and at most 512 MB, whatever is saved');
  assert.match(a, /ide-hd,bus=ide\.0,unit=0,drive=hd0/);
  assert.match(a, /ide-cd,bus=ide\.1,unit=0,drive=cd0/);
  assert.match(a, /-device cirrus-vga/);
  assert.match(a, /-device pcnet,netdev=net0/);
  assert.match(a, /-device sb16,audiodev=snd0 -device adlib,audiodev=snd0/, 'MIDI plays on the FM chip');
  assert.doesNotMatch(a, /xhci|usb-|uhci|virt|vdagent|nvme|if=pflash|hv-/, 'an unknown device would ask for the Windows CD');
  assert.match(args({ ...nine, display: 'std' }, { accel: 'tcg' }), /-device VGA,edid=off/);
  assert.doesNotMatch(args({ ...nine, usb: [{ vendorId: '2341', productId: '0043' }], shares: [{ tag: 'a', path: '/x' }] }, { accel: 'tcg' }), /usb-host|9p/);
  assert.match(args(nine, { accel: 'hvf' }), /-cpu pentium3,-apic /, "today's CPUs are too new for it");
  assert.equal(audioDevice({ ...nine, audio: 'hda' }), 'sb16');
  const geometry = ',lcyls=1024,lheads=128,lsecs=63';
  assert.match(args(nine, { accel: 'tcg', geometry }), /ide-hd,bus=ide\.0,unit=0,drive=hd0,bootindex=\d,lcyls=1024,lheads=128,lsecs=63 /, 'an enlarged disk still starts');
  assert.doesNotMatch(args({ ...nine, winVersion: 'xp' }, { accel: 'tcg', geometry }), /lheads/);
  const disk = (g) => ['-device', `ide-hd,drive=hd0,bootindex=0${g}`];
  assert.deepEqual(looseHashes(disk(geometry)), looseHashes(disk('')), 'a VM suspended before this still resumes');
  const card = ['-device', 'sb16,audiodev=snd0'];
  assert.deepEqual(looseHashes([...card, '-device', 'adlib,audiodev=snd0', ...disk('')]), looseHashes([...card, ...disk('')]), 'also one from before the FM chip');
  const me = args({ ...nine, audio: 'ac97' }, { accel: 'tcg' });
  assert.match(me, /-device AC97,audiodev=snd0/, "Windows Me has a driver for it");
  assert.doesNotMatch(me, /sb16/);
  assert.equal(audioDevice({ os: 'windows', arch: 'aarch64', audio: 'ac97' }), 'usb', 'only for x86');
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

test('shared folders, live: every folder that stays is mounted again, and one that fails is told', async (t) => {
  const { FINISH } = await import('../src/liveshares.js');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync('/tmp/vmm-finish-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [i, tag] of ['a', 'b'].entries()) {
    fs.mkdirSync(`${dir}/bus/virtio/devices/virtio${i}`, { recursive: true });
    fs.writeFileSync(`${dir}/bus/virtio/devices/virtio${i}/mount_tag`, `${tag}\0`);
  }
  fs.mkdirSync(`${dir}/bus/pci`);
  for (const [name, does] of [['mount', `echo "$5 $6" >> '${dir}/mounted'`], ['modprobe', ':'], ['sleep', ':']]) fs.writeFileSync(`${dir}/${name}`, `#!/bin/sh\n${does}\n`, { mode: 0o755 });
  // $1 as sharesLive() sends it: a line for each, with nothing after the last
  const finish = (...tags) => {
    fs.rmSync(`${dir}/mounted`, { force: true });
    const r = spawnSync('/bin/sh', ['-c', FINISH.replaceAll('/sys/bus', `${dir}/bus`), 'sh', tags.map((x) => `${x}\t${dir}/mnt/${x}\trw`).join('\n')], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    let mounted = [];
    try { mounted = fs.readFileSync(`${dir}/mounted`, 'utf8').trim().split('\n'); } catch { /* none */ }
    return { mounted: mounted.map((l) => l.split(' ')[0]), said: r.stderr };
  };
  assert.deepEqual(finish('a'), { mounted: ['a'], said: '' }, 'the only one');
  assert.deepEqual(finish('a', 'b'), { mounted: ['a', 'b'], said: '' });
  assert.deepEqual(finish('a', 'gone'), { mounted: ['a'], said: 'FAILED gone\n' });
  assert.deepEqual(finish(), { mounted: [], said: '' });
  // /proc/mounts writes a space as \040, and digits can follow it
  const { PREPARE } = await import('../src/liveshares.js');
  fs.writeFileSync(`${dir}/umount`, `#!/bin/sh\necho "$1" >> '${dir}/unmounted'\n`, { mode: 0o755 });
  fs.writeFileSync(`${dir}/mounts`, 'a /mnt/My\\0402024 9p rw 0 0\nb /mnt/c\\134d 9p ro,x 0 0\n');
  const r = spawnSync('/bin/sh', ['-c', PREPARE.replaceAll('/proc/mounts', `${dir}/mounts`), 'sh'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(`${dir}/unmounted`, 'utf8'), '/mnt/My 2024\n/mnt/c\\d\n');
  fs.writeFileSync(`${dir}/mkdir`, `#!/bin/sh\necho "$2" >> '${dir}/made'\n`, { mode: 0o755 });
  spawnSync('/bin/sh', ['-c', FINISH.replaceAll('/sys/bus', `${dir}/bus`), 'sh', 'a\t/mnt/My\\0402024\trw'], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(fs.readFileSync(`${dir}/made`, 'utf8'), '/mnt/My 2024\n');
});

test('mounting a shared folder in a VM: at every boot, and again when Read-only was switched', async (t) => {
  const { MOUNT_SCRIPT } = await import('../src/guestagent.js');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync('/tmp/vmm-mount-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [mounts, fstab] = [`${dir}/mounts`, `${dir}/fstab`];
  const root = '/dev/vda1 / ext4 rw,relatime 0 1\n';
  fs.writeFileSync(mounts, root);
  fs.writeFileSync(fstab, root);
  fs.writeFileSync(`${dir}/mount`, `#!/bin/sh\nprintf '%s %s 9p %s 0 0\\n' "$5" "$(printf '%s' "$6" | sed 's/ /\\\\040/g')" "$4" >> '${mounts}'\n`, { mode: 0o755 });
  fs.writeFileSync(`${dir}/umount`, `#!/bin/sh\n[ ! -e '${dir}/busy' ] && grep -v '^docs ' '${mounts}' > '${dir}/m'; [ ! -e '${dir}/busy' ] && mv '${dir}/m' '${mounts}'\n`, { mode: 0o755 });
  const at = `${dir}/my docs`;
  const inFile = at.replace(' ', '\\040');
  const mount = (mode, where = at) => spawnSync('/bin/sh', ['-c', MOUNT_SCRIPT.replaceAll('/proc/mounts', mounts).replaceAll('/etc/fstab', fstab), 'sh', 'docs', where, `trans=virtio${mode === 'ro' ? ',ro' : ''}`, '', mode], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  const line = (mode, end) => `${root}docs ${inFile} 9p trans=virtio${mode === 'ro' ? ',ro' : ''}${end}`;
  const is = (r, mode) => {
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, at, '']);
    assert.equal(fs.readFileSync(mounts, 'utf8'), line(mode, ' 0 0\n'));
    assert.equal(fs.readFileSync(fstab, 'utf8'), line(mode, ',nofail 0 0\n'));
  };
  is(mount('ro'), 'ro');
  is(mount('ro', '/elsewhere'), 'ro'); // it stays where it is
  is(mount('rw', '/elsewhere'), 'rw');
  fs.writeFileSync(`${dir}/busy`, '');
  const busy = mount('ro');
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /is using .*my docs/);
  is(mount('rw'), 'rw');
  // a system that lets nobody write to fstab (NixOS): mounted all the same
  fs.rmSync(`${dir}/busy`);
  fs.rmSync(fstab);
  fs.mkdirSync(fstab);
  const now = mount('ro');
  assert.deepEqual([now.status, now.stdout, now.stderr], [0, at, 'this time only\n']);
  assert.equal(fs.readFileSync(mounts, 'utf8'), line('ro', ' 0 0\n'));
});

test('a file copied into a Linux VM belongs to its user and group, and nobody else can change it', async () => {
  const { OWN_SCRIPT } = await import('../src/guestagent.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-own-'));
  try {
    for (const [name, does] of [['chown', `echo "$@" >> '${dir}/log'`], ['id', '[ "$*" = "-g dev" ] && echo 1234']]) fs.writeFileSync(`${dir}/${name}`, `#!/bin/sh\n${does}\n`, { mode: 0o755 });
    const file = `${dir}/it's $(here).txt`;
    fs.writeFileSync(file, 'x');
    for (const user of ['dev', '']) {
      fs.chmodSync(file, 0o666); // as the guest agent makes them
      execFileSync('/bin/sh', ['-c', OWN_SCRIPT, 'sh', file, user], { env: { PATH: `${dir}:${process.env.PATH}` } });
      assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    }
    assert.equal(fs.readFileSync(`${dir}/log`, 'utf8'), `dev:1234 ${file}\n`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a file copied into a VM: half of one never stays there', async () => {
  const { writeFile } = await import('../src/guestagent.js');
  const agent = (fails = {}) => {
    const said = [];
    return { said, cmd: async (name, args) => {
      said.push(name === 'guest-exec' ? args.arg.slice(-1)[0] : name.replace('guest-file-', ''));
      if (name === 'guest-file-open' && args.mode === 'rb') throw new Error('guest agent: No such file or directory');
      if (fails[name]) throw Object.assign(new Error(`guest agent: ${fails[name]}`), { status: 500 });
      if (name === 'guest-file-write') return { count: Buffer.from(args['buf-b64'], 'base64').length };
      return { 'guest-file-open': 7, 'guest-exec': { pid: 1 }, 'guest-exec-status': { exited: true, exitcode: 0 } }[name] ?? {};
    } };
  };
  const linux = { os: 'linux', canExec: true };
  const ok = agent();
  assert.deepEqual(await writeFile(ok, linux, '/home/dev', 'a.txt', [Buffer.from('hello')]), { path: '/home/dev/a.txt', bytes: 5 });
  assert.deepEqual(ok.said, ['open', 'open', 'write', 'close', '', 'guest-exec-status'], 'no user is known: it gets its rights only');
  // the last bytes are only written when the file is closed
  const full = agent({ 'guest-file-close': 'No space left on device' });
  await assert.rejects(writeFile(full, linux, '/home/dev', 'a.txt', [Buffer.from('hello')]), /written to the end.*No space left/);
  assert.equal(full.said.at(-2), '/home/dev/a.txt', 'deleted');
  const cancelled = agent();
  await assert.rejects(writeFile(cancelled, linux, '/home/dev', 'a.txt', (async function* () { yield Buffer.alloc(1 << 20); throw new Error('aborted'); })()), /aborted/);
  assert.deepEqual(cancelled.said.slice(2), ['write', 'close', '/home/dev/a.txt', 'guest-exec-status']);
});

test('ports another program has are found', async () => {
  const { busyPorts } = await import('../src/network.js');
  const net = await import('node:net');
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const taken = s.address().port;
  assert.deepEqual(await busyPorts([taken]), [taken]);
  await new Promise((r) => s.close(r));
  assert.deepEqual(await busyPorts([taken]), []);
});

test('a VM that can\'t be saved: says what is in the way and what to do', async () => {
  const { whyNotSaved } = await import('../src/save-errors.js');
  const blocked = (device) => whyNotSaved(`State blocked by non-migratable device '0000:00:04.0/${device}'`);
  assert.match(blocked('nvme'), /QEMU 11\.1 or newer/);
  assert.match(blocked('3/usb-net'), /another network card/);
  assert.match(blocked('15/usb-audio'), /start it once/);
  assert.equal(whyNotSaved('no space left'), 'no space left');
});

test('a disk or sound added to a VM leaves its network cards where they were', () => {
  // an installed Linux has its network settings for enp0s4, and would find enp0s5 instead
  const ctx = { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false, vdagent: true };
  const build = (spec) => buildArgs({ id: 'abcd1234', name: 'vm', cpus: 2, memoryMB: 2048, audio: 'off', ...spec }, ctx);
  const card = (args, n = 0) => args.find((x) => x.includes(`,netdev=net${n},`));
  const disks = [{ id: 'd1' }, { id: 'd2' }];
  for (const base of [{ os: 'linux', arch: 'aarch64' }, { os: 'linux', arch: 'x86_64' }, { os: 'windows', arch: 'x86_64' }, { os: 'windows', arch: 'aarch64' }]) {
    const nics = [{ mode: 'nat' }];
    const before = build({ ...base, nics });
    const were = placesOf(before);
    assert.equal(were.net1, were.net0 + 1);
    for (const more of [{ disks }, { audio: 'hda' }, { disks, audio: 'hda' }]) {
      const natural = build({ ...base, nics, ...more });
      assert.notDeepEqual(placesOf(natural), were, 'QEMU would move them');
      const args = keepPlaces(natural, were);
      assert.deepEqual(placesOf(args), were);
      assert.ok(card(args).endsWith(`,addr=0x${were.net0.toString(16)}`), card(args));
      assert.equal(args.length, natural.length, 'nothing is lost or doubled');
      assert.deepEqual(args.map((x) => x.replace(/,addr=0x[\da-f]+$/, '')).sort(), natural.map((x) => x.replace(/,addr=0x[\da-f]+$/, '')).sort());
      assert.deepEqual(placesOf(keepPlaces(before, placesOf(args))), were, 'and back again');
    }
    assert.equal(keepPlaces(before, were), before, 'nothing changes for a VM whose cards stay');
    assert.equal(keepPlaces(before, null), before, 'or for a new one');
  }
  // the card's old place is taken by a shared folder's fixed one: QEMU chooses, as before
  const shared = build({ os: 'linux', arch: 'aarch64', shares: [{ tag: 'docs', path: '/Users/Shared' }] });
  assert.equal(keepPlaces(shared, { net0: 0x17 }), shared);
  // a board of Windows 7 and older has its disk controller in slot 1
  assert.deepEqual(placesOf(build({ os: 'windows', arch: 'x86_64', winVersion: '9x', firmware: 'bios' })), { net0: 3 });
});

test('the places of the network cards are read from the last start of an older StackMini', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-places-'));
  try {
    assert.equal(lastPlaces(dir), null, 'never started');
    fs.writeFileSync(path.join(dir, 'last-command.txt'), 'qemu-system-aarch64 -name "my vm" -machine virt -device qemu-xhci,id=xhci -device usb-kbd,bus=xhci.0 -device virtio-gpu-pci -device virtio-blk-pci,drive=hd0 -device virtio-net-pci,netdev=net0,mac=52:54:00:00:00:01\n');
    assert.deepEqual(lastPlaces(dir), { net0: 4 });
    notePlaces(dir, { net0: 6 });
    assert.deepEqual(lastPlaces(dir), { net0: 6 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
