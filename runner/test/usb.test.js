// USB devices and game controllers.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
