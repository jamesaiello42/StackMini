// USB passthrough: hand a USB device plugged into the host to a running QEMU VM.
//
// QEMU's usb-host device opens the device through libusb. Devices are matched by
// vendor:product (plus bus/address for a live attach, so two identical devices can be
// told apart). If the device is missing, QEMU waits and attaches it when it's plugged in.
//
// macOS: a device that a macOS driver is using (keyboards, mice, mounted drives…) can't be
// claimed by an unprivileged process. Ejecting a drive unmounts it, but macOS's storage driver
// keeps the device. Devices with no macOS driver (Arduino-style boards, SDRs, smart-card
// readers, dongles, many phones) work as-is.
import fs from 'node:fs';
import { run, err } from './util.js';
import { QmpSession } from './qmp.js';

const hex4 = (n) => Number(n).toString(16).padStart(4, '0');

// ---------- listing host devices ----------

/** Minimal XML plist parser (what `ioreg -a` prints). */
export function parsePlist(xml) {
  const re = /<(\/?)(dict|array|key|string|integer|real|true|false|data|date)(\/?)>([^<]*)/g;
  const dec = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const stack = [];
  let root;
  let key = null;
  const add = (v) => {
    const top = stack[stack.length - 1];
    if (!top) root = v;
    else if (Array.isArray(top)) top.push(v);
    else { top[key] = v; key = null; }
  };
  let m;
  while ((m = re.exec(xml))) {
    const [, close, tag, selfClose, text] = m;
    if (tag === 'dict' || tag === 'array') {
      if (close) { const v = stack.pop(); if (!stack.length) root = v; continue; }
      const v = tag === 'dict' ? {} : [];
      add(v);
      if (!selfClose) stack.push(v);
      continue;
    }
    if (close) continue;
    if (tag === 'key') key = dec(text);
    else if (tag === 'string') add(dec(text));
    else if (tag === 'integer' || tag === 'real') add(Number(text));
    else if (tag === 'true' || tag === 'false') add(tag === 'true');
    else add(text.trim());
  }
  return root;
}

/** Devices from `ioreg -p IOUSB -l -a` (macOS). libusb numbers buses by locationID >> 24. */
export function devicesFromIoreg(tree) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.idVendor !== undefined && node.idProduct !== undefined) {
      const loc = Number(node.locationID || 0);
      out.push({
        vendorId: hex4(node.idVendor),
        productId: hex4(node.idProduct),
        name: node['USB Product Name'] || node.kUSBProductString || node['IORegistryEntryName'] || 'USB device',
        vendor: node['USB Vendor Name'] || node.kUSBVendorString || null,
        serial: node['USB Serial Number'] || node.kUSBSerialNumberString || null,
        bus: loc ? loc >>> 24 : null,
        addr: node['USB Address'] ?? null,
        deviceClass: node.bDeviceClass ?? null,
        location: loc || null,
      });
    }
    for (const c of node.IORegistryEntryChildren || []) walk(c);
  };
  for (const n of Array.isArray(tree) ? tree : [tree]) walk(n);
  return out;
}

/**
 * macOS drivers holding a device's interfaces, from `ioreg -r -c IOUSBHostInterface -a`:
 * Map "vendor:product:locationID" -> driver class (e.g. AppleUserHIDDevice for keyboards, mice
 * and game controllers, IOUSBMassStorageInterfaceNub for drives). User clients (apps with the
 * device open, QEMU included) aren't drivers. An unprivileged QEMU can't take an interface from
 * a macOS driver: the device shows up in the VM but can't be configured ("can't set config").
 */
export function interfaceDrivers(tree) {
  const out = new Map();
  for (const n of Array.isArray(tree) ? tree : [tree]) {
    if (!n || n.idVendor === undefined) continue;
    const driver = (n.IORegistryEntryChildren || []).map((c) => c.IOObjectClass).find((c) => c && !/UserClient$/.test(c));
    const key = `${hex4(n.idVendor)}:${hex4(n.idProduct)}:${Number(n.locationID || 0)}`;
    if (driver && !out.has(key)) out.set(key, driver);
  }
  return out;
}

async function macosDrivers() {
  try {
    const { stdout } = await run('/usr/sbin/ioreg', ['-r', '-c', 'IOUSBHostInterface', '-a']);
    return interfaceDrivers(parsePlist(stdout));
  } catch {
    return new Map();
  }
}
const driverOf = (drivers, d) => drivers.get(`${d.vendorId}:${d.productId}:${Number(d.location || 0)}`)
  || (!d.location ? [...drivers].find(([k]) => k.startsWith(`${d.vendorId}:${d.productId}:`))?.[1] : null) || null;

// A drive that is merely tried in a VM drops off the Mac and comes back: what macOS hadn't written to it yet is lost.
const isDrive = (driver) => /MassStorage|\bUAS/i.test(driver || '');

/** The devices "At every start" may hand over, and the drives among them that macOS has: those stay with macOS. */
export async function withoutDrives(list = [], drivers = null) {
  if (!list.length || (!drivers && process.platform !== 'darwin')) return { usb: list, drives: [] };
  const now = drivers || await macosDrivers();
  const held = (d) => [...now].some(([k, driver]) => k.startsWith(`${d.vendorId}:${d.productId}:`) && isDrive(driver));
  return { usb: list.filter((d) => !held(d)), drives: list.filter(held) };
}

// ---------- game controllers ----------

// Microsoft product IDs: Xbox 360, Xbox One, Elite, Series X|S controllers and wireless adapters.
const XBOX_PIDS = new Set(['028e', '028f', '02a1', '0291', '0719', '02d1', '02dd', '02e3', '02ea', '02e0', '02fd',
  '0b00', '0b05', '0b12', '0b13', '0b20', '0b22', '02e6', '02fe', '0b11']);
const XBOX_ADAPTERS = new Set(['02e6', '02fe', '0b11', '0719', '0291']);
const PAD_VENDORS = new Set(['054c', '057e', '2dc8', '0e6f', '24c6', '0f0d', '1532', '28de']); // Sony, Nintendo, 8BitDo, PDP, PowerA, Hori, Razer, Valve
const PAD_NAME = /gamepad|game ?controller|joystick|xbox|dualsense|dualshock|wireless controller|pro controller|joy-?con/i;

/** 'xbox-adapter', 'gamepad' or null. */
export function gamepadKind(d) {
  if (d.vendorId === '045e' && XBOX_ADAPTERS.has(d.productId)) return 'xbox-adapter';
  if (d.vendorId === '045e' && XBOX_PIDS.has(d.productId)) return 'gamepad';
  if (PAD_NAME.test(`${d.name || ''} ${d.vendor || ''}`) && (PAD_VENDORS.has(d.vendorId) || d.vendorId === '045e' || /controller|gamepad|joystick/i.test(d.name || ''))) return 'gamepad';
  return null;
}

// ---------- what's left of USB capture (macOS) ----------

// Older versions could start QEMU through this root-owned helper, with a sudoers rule that let
// any program of the user run it. StackMini no longer uses either, so they should go.
const OLD_CAPTURE = ['/opt/vmmanager/bin/vmm-qemu-capture', '/etc/sudoers.d/vmmanager-usb'];

/** Is something of USB capture still installed on this Mac? */
export const oldUsbCapture = (exists = fs.existsSync) => OLD_CAPTURE.some((f) => exists(f));

/** USB devices plugged into the host that make sense to pass through (no hubs, no root hubs). */
export async function listHostUsb() {
  if (process.platform !== 'darwin') return { available: false, devices: [], hint: 'USB passthrough needs a Mac' };
  const { stdout } = await run('/usr/sbin/ioreg', ['-p', 'IOUSB', '-l', '-a']);
  let devices = devicesFromIoreg(parsePlist(stdout));
  const drivers = await macosDrivers();
  for (const d of devices) d.macosDriver = driverOf(drivers, d);
  devices = devices.filter((d) => d.deviceClass !== 9 && d.vendorId !== '1d6b');
  for (const d of devices) d.kind = gamepadKind(d);
  // controllers first, then by bus and address
  devices.sort((a, b) => !!b.kind - !!a.kind || (a.bus ?? 0) - (b.bus ?? 0) || (a.addr ?? 0) - (b.addr ?? 0));
  return { available: true, devices, hint: null };
}

// ---------- attaching to a VM (QMP) ----------

const ID_RE = /^usb[hp]-([0-9a-f]{4})-([0-9a-f]{4})-[\w-]+$/;

/** QEMU device id that encodes what's attached, so it survives a runner restart. */
export function usbDeviceId({ vendorId, productId, bus, addr }, persistent = false, index = 0) {
  return persistent ? `usbp-${vendorId}-${productId}-${index}` : `usbh-${vendorId}-${productId}-b${bus ?? 0}-a${addr ?? 0}`;
}

/** -device arguments for devices that attach whenever the VM starts (matched by vendor:product). */
export function persistentUsbArgs(list = []) {
  const a = [];
  list.forEach((d, i) => {
    a.push('-device', `usb-host,bus=xhci.0,vendorid=0x${d.vendorId},productid=0x${d.productId},id=${usbDeviceId(d, true, i)}`);
  });
  return a;
}

async function withQmp(qmpSock, fn) {
  if (!fs.existsSync(qmpSock)) throw err(409, 'The VM is not running');
  const s = await QmpSession.open(qmpSock);
  try {
    return await fn(s);
  } finally {
    s.close();
  }
}

async function isAttached(s, id) {
  try {
    return !!(await s.cmd('qom-get', { path: `/machine/peripheral/${id}`, property: 'attached' }));
  } catch {
    return false;
  }
}

/** USB passthrough devices on a running VM: [{ id, vendorId, productId, attached, persistent }] */
export function vmUsb(qmpSock) {
  return withQmp(qmpSock, async (s) => {
    const kids = await s.cmd('qom-list', { path: '/machine/peripheral' });
    const out = [];
    for (const k of kids) {
      const m = k.name.match(ID_RE);
      if (!m) continue;
      out.push({ id: k.name, vendorId: m[1], productId: m[2], persistent: k.name.startsWith('usbp-'), attached: await isAttached(s, k.name) });
    }
    return out;
  });
}

/** Plug a host device into the running VM. Fails (and cleans up) if QEMU can't open it. */
export async function attachUsb(qmpSock, dev, { drivers = null } = {}) {
  if (!/^[0-9a-f]{4}$/.test(dev.vendorId || '') || !/^[0-9a-f]{4}$/.test(dev.productId || '')) throw err(400, 'invalid device');
  const id = usbDeviceId(dev);
  const holder = drivers || process.platform === 'darwin' ? driverOf(drivers || await macosDrivers(), dev) : null;
  if (isDrive(holder)) throw err(409, attachFailHint({ ...dev, macosDriver: holder }, 'darwin'));
  return withQmp(qmpSock, async (s) => {
    const args = { driver: 'usb-host', id, bus: 'xhci.0', vendorid: parseInt(dev.vendorId, 16), productid: parseInt(dev.productId, 16) };
    if (Number.isInteger(dev.bus) && Number.isInteger(dev.addr)) Object.assign(args, { hostbus: dev.bus, hostaddr: dev.addr });
    try {
      await s.cmd('device_add', args);
    } catch (e) {
      if (/duplicate|already/i.test(e.message)) throw err(409, 'That device is already attached to this VM');
      if (/xhci\.0' not found/.test(e.message)) throw err(409, 'This VM has no USB ports: Windows 95, 98 and Me get none');
      throw err(400, `QEMU couldn't add the device: ${e.message}`);
    }
    // QEMU opens the device in the background; give it a moment, then check
    for (let i = 0; i < 15; i++) {
      if (await isAttached(s, id)) {
        // macOS: QEMU can open a device a macOS driver holds, but not configure it, so the VM
        // sees it and can't use it. Still held by macOS a moment later = it didn't work.
        if (process.platform === 'darwin') {
          await new Promise((r) => setTimeout(r, 800));
          const driver = driverOf(await macosDrivers(), dev);
          if (driver) {
            await s.cmd('device_del', { id }).catch(() => {});
            throw err(409, attachFailHint({ ...dev, macosDriver: driver }));
          }
        }
        return { ok: true, id };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    await s.cmd('device_del', { id }).catch(() => {});
    throw err(409, attachFailHint(dev));
  });
}

export function detachUsb(qmpSock, id) {
  if (!ID_RE.test(id || '')) throw err(400, 'invalid device id');
  return withQmp(qmpSock, async (s) => {
    await s.cmd('device_del', { id });
    return { ok: true };
  });
}

const LIVE_RE = /^usbh-([0-9a-f]{4})-([0-9a-f]{4})-b(\d+)-a(\d+)$/;

/**
 * A saved memory with a device in it that was attached while the VM ran loads only where that device is
 * again. So these are unplugged while it is saved or loaded, and plugged in again after it.
 * Returns the ids of the ones that were there, for plugLiveUsb().
 */
export async function unplugLiveUsb(s) {
  const attached = async () => (await s.cmd('qom-list', { path: '/machine/peripheral' })).map((x) => x.name).filter((n) => LIVE_RE.test(n));
  const ids = await attached().catch(() => []);
  for (const id of ids) await s.cmd('device_del', { id });
  for (let i = 0; ids.length && i < 50 && (await attached()).length; i++) await new Promise((r) => setTimeout(r, 50));
  return ids;
}

/** Plugs them in again. One that is gone by now is no reason to fail: QEMU waits for it. */
export async function plugLiveUsb(s, ids = []) {
  for (const id of ids) {
    const m = LIVE_RE.exec(id);
    if (!m) continue;
    const [bus, addr] = [Number(m[3]), Number(m[4])];
    await s.cmd('device_add', { driver: 'usb-host', id, bus: 'xhci.0', vendorid: parseInt(m[1], 16), productid: parseInt(m[2], 16), ...(addr ? { hostbus: bus, hostaddr: addr } : {}) })
      .catch((e) => console.error(`USB device ${m[1]}:${m[2]} couldn't be plugged in again: ${e.message}`));
  }
}

/** Why a live attach probably failed, and what to do about it. */
export function attachFailHint(dev, platform = process.platform) {
  if (platform !== 'darwin') {
    return "QEMU couldn't open the device. Check it's still plugged in.";
  }
  const pad = gamepadKind(dev) === 'gamepad';
  const held = dev.macosDriver ? ` (macOS driver: ${dev.macosDriver})` : '';
  const what = pad ? `macOS is using this controller${held}: macOS drives most wired game controllers itself (Xbox, PlayStation, Switch Pro), and a VM can't take it. An Xbox Wireless Adapter works, since macOS has no driver for it.`
    : /MassStorage/.test(dev.macosDriver || '') ? `macOS is using this drive${held}, and keeps it even after you eject it, so a VM can't take it. Share its folder with the VM or copy the files over instead.`
      : /HID/.test(dev.macosDriver || '') ? `macOS is using it as a keyboard, mouse or other input device${held}, and a VM can't take it.`
        : `macOS is probably using it${held}, and a VM can't take a device from macOS.`;
  return `QEMU couldn't open the device. ${what}`;
}
