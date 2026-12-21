// Isolated VMs: for running files you don't trust (the sandbox's file checks, or a VM kept
// from a run without internet). Nothing in such a VM may reach the Mac, the home network or
// the internet, whatever its saved settings say:
//
// - network: no card at all, or an internal network (VMs with the same network name see only
//   each other). NAT and bridged are refused: QEMU's NAT reaches the Mac and the internet, and
//   a bridged VM sits on the home network next to every other device there.
// - no shared folders, USB devices, shared clipboard, sound, 3D, port forwards or Remote
//   Desktop forward. The browser console (VNC on a socket on the Mac) still works.
//
// The runner enforces this when the VM starts (lockDown + checkArgs), and refuses USB and
// shared folders on a running isolated VM, so a setting changed in the web app can't loosen it.
import fs from 'node:fs';
import path from 'node:path';

export const NET_MODES = ['none', 'internal'];

const refuse = (message) => Object.assign(new Error(message), { status: 409 });

/** The spec an isolated VM really starts with. Throws for a network mode that isn't allowed. */
export function lockDown(spec) {
  const allowed = (n) => NET_MODES.includes(n?.mode || 'nat');
  const nets = [spec.network || { mode: 'nat' }, ...(spec.nics || [])]; // no network setting means NAT
  const bad = nets.find((n) => n && !allowed(n));
  if (bad) throw refuse(`This VM is isolated, so its network can only be "No network" or an internal network (it is set to ${bad.mode || 'nat'}).`);
  return {
    ...spec,
    isolated: true,
    network: spec.network?.mode === 'internal' ? { mode: 'internal', name: spec.network.name } : { mode: 'none' },
    nics: (spec.nics || []).filter((n) => n?.mode === 'internal').map((n) => ({ ...n, mode: 'internal' })),
    portForwards: [], shares: [], usb: [], clipboard: false, audio: 'off', gpu3d: 'off',
    rdp: { enabled: false },
  };
}

/**
 * Last check on the QEMU command line itself: no device or network backend that reaches the
 * host. Throws naming the first one found.
 */
export function checkArgs(args) {
  const values = (flag) => args.filter((x, i) => args[i - 1] === flag).map(String);
  for (const n of values('-netdev')) {
    if (!/^dgram,/.test(n) || !/remote\.host=127\.0\.0\.1/.test(n)) throw refuse(`An isolated VM can't have this network: ${n.split(',')[0]}`);
  }
  for (const n of values('-nic')) if (n !== 'none') throw refuse(`An isolated VM can't have this network: ${n.split(',')[0]}`);
  for (const d of values('-device')) {
    if (/^(usb-host|vhost-user-fs|virtio-9p)/.test(d)) throw refuse(`An isolated VM can't have this device: ${d.split(',')[0]}`);
  }
  for (const c of [...values('-chardev'), ...values('-fsdev')]) {
    if (/^qemu-vdagent|^local,/.test(c)) throw refuse(`An isolated VM can't have this device: ${c.split(',')[0]}`);
  }
  if (args.includes('-virtfs')) throw refuse("An isolated VM can't have shared folders");
  if (args.some((a) => /hostfwd=|guestfwd=/.test(a))) throw refuse("An isolated VM can't have port forwards");
}

// A marker in the VM's folder, so that requests that don't carry the VM's settings (attaching
// a USB device, adding a shared folder while it runs) know the VM is isolated.
const marker = (dir) => path.join(dir, 'isolated');
export function mark(dir, on) {
  if (on) fs.writeFileSync(marker(dir), 'This VM is isolated: no network to the Mac, LAN or internet, no shared folders, USB or clipboard.\n');
  else try { fs.unlinkSync(marker(dir)); } catch {}
}
export const isMarked = (dir) => fs.existsSync(marker(dir));
export function refuseIfIsolated(dir, what) {
  if (isMarked(dir)) throw refuse(`This VM is isolated, so it can't have ${what}.`);
}
