// Keeps VMs on NAT away from the Mac's own services.
//
// QEMU's NAT turns the address 10.0.2.2 inside a VM into 127.0.0.1 on the Mac, so a program in
// the VM could reach everything that listens there "for this Mac only". QEMU has no option to
// turn that off without the internet, so macOS does it: QEMU runs under sandbox-exec with a rule
// that it may not connect to this computer. Connections *to* the VM (port forwards, Remote
// Desktop) and StackMini's own sockets aren't affected. "localhost" in the rule also covers the
// Mac's own addresses on the home network. One thing it does break: the answers of a UDP port
// forward that is used from the Mac itself.
//
// A VM with "Let it reach this Mac" (spec.reachMac) starts without the rule.
import fs from 'node:fs';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

const openNat = (n) => (n?.mode || 'nat') === 'nat' && !n?.restrict;

/** Does this VM have a network card that could reach the Mac? */
export const reachesHost = (spec) => [spec.network || {}, ...(spec.nics || [])].some(openNat);

/**
 * The rules. `hubs`: ports of the internal networks this VM is on, which QEMU itself sends to.
 * 53: the Mac may do its name lookups through a program of its own, and the VM's go the same way.
 */
export function profile(hubs = []) {
  return ['(version 1)', '(allow default)', '(deny network-outbound (remote ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:53"))',
    ...hubs.map((port) => `(allow network-outbound (remote udp "localhost:${Number(port)}"))`)].join('');
}

/** { wrap: what goes in front of QEMU's command, warning }. */
export function hostBlock(spec, { hubs = [], usbCapture = false, platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== 'darwin' || spec.reachMac || !reachesHost(spec)) return { wrap: [], warning: null };
  if (usbCapture) return { wrap: [], warning: "This VM can reach services on your Mac: the block doesn't work together with USB capture." };
  if (!exists(SANDBOX_EXEC)) return { wrap: [], warning: `This VM can reach services on your Mac: macOS no longer has ${SANDBOX_EXEC}.` };
  return { wrap: [SANDBOX_EXEC, '-p', profile(hubs)], warning: null };
}
