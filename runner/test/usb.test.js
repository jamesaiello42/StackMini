// USB devices and game controllers.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

test('USB: devices are read from the macOS ioreg plist', async () => {
  const { parsePlist, devicesFromIoreg, persistentUsbArgs, usbDeviceId } = await import('../src/usb.js');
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
  assert.match(attachFailHint(pad, 'darwin'), /can't take it.*Xbox Wireless Adapter/);
  assert.match(attachFailHint({ vendorId: '0781', productId: '5581' }, 'darwin'), /can't take a device from macOS/);
  assert.match(attachFailHint(pad, 'linux'), /still plugged in/);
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
  const pad = attachFailHint({ vendorId: '057e', productId: '2009', name: 'Pro Controller', vendor: 'Nintendo Co., Ltd.', macosDriver: 'AppleUserHIDDevice' }, 'darwin');
  assert.match(pad, /macOS is using this controller \(macOS driver: AppleUserHIDDevice\)/);
  assert.match(pad, /Xbox Wireless Adapter/);
  // ejecting alone doesn't make macOS let go of a drive: the hint must not send you there
  const drive = attachFailHint({ vendorId: '0781', productId: '5567', name: 'Cruzer Blade', macosDriver: 'IOUSBMassStorageInterfaceNub' }, 'darwin');
  assert.match(drive, /keeps it even after you eject it, so a VM can't take it\. Share its folder/);
  // USB capture is gone: nothing may tell you to turn it on
  for (const hint of [pad, drive]) assert.doesNotMatch(hint, /capture|At every start/);
  assert.doesNotMatch(pad, /eject/);
});

test('USB drives that macOS has are never tried in a VM: that alone makes them drop off the Mac', async () => {
  const { attachUsb, withoutDrives } = await import('../src/usb.js');
  const drivers = new Map([['0781:5567:1048576', 'IOUSBMassStorageInterfaceNub'], ['174c:55aa:2097152', 'IOUSBMassStorageUASDriver'], ['057e:2009:3145728', 'AppleUserHIDDevice']]);
  let asked = 0;
  const sock = path.join(fs.mkdtempSync('/tmp/vmm-usb-'), 'q.sock');
  const vm = net.createServer((c) => { asked++; c.destroy(); }).listen(sock);
  await new Promise((r) => vm.once('listening', r));
  try {
    await assert.rejects(attachUsb(sock, { vendorId: '0781', productId: '5567', bus: 0, addr: 3 }, { drivers }), (e) => e.status === 409 && /macOS is using this drive/.test(e.message));
    assert.equal(asked, 0, 'QEMU never heard of it');
    await assert.rejects(attachUsb(sock, { vendorId: '2341', productId: '0043' }, { drivers }));
    assert.equal(asked, 1, 'anything else is tried');
  } finally {
    vm.close();
    fs.rmSync(path.dirname(sock), { recursive: true, force: true });
  }
  const [stick, disk, pad, board] = [['0781', '5567'], ['174c', '55aa'], ['057e', '2009'], ['2341', '0043']].map(([vendorId, productId]) => ({ vendorId, productId }));
  assert.deepEqual(await withoutDrives([stick, disk, pad, board], drivers), { usb: [pad, board], drives: [stick, disk] });
});

test('USB capture that an older version installed is noticed, and its script only removes', async () => {
  const { oldUsbCapture } = await import('../src/usb.js');
  assert.equal(oldUsbCapture(() => false), false);
  assert.equal(oldUsbCapture((f) => f === '/opt/vmmanager/bin/vmm-qemu-capture'), true);
  assert.equal(oldUsbCapture((f) => f === '/etc/sudoers.d/vmmanager-usb'), true, 'the rule alone counts too');
  const src = fs.readFileSync(new URL('../scripts/enable-usb-capture-macos.sh', import.meta.url), 'utf8');
  for (const f of ['/opt/vmmanager/bin/vmm-qemu-capture', '/etc/sudoers.d/vmmanager-usb']) assert.match(src, new RegExp(`sudo rm -f .*${f}`));
  assert.doesNotMatch(src, /NOPASSWD|visudo|sudo (install|mkdir|chmod)/);
});
