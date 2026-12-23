// Says in words what a change of settings changed, for the activity list. Text the owner wrote
// (notes) and secrets (cloud-init) are never quoted.
const onOff = (x) => (x ? 'on' : 'off');
const gb = (mb) => (mb < 1024 ? `${mb} MB` : `${+(mb / 1024).toFixed(1)} GB`);
const list = (all, fn) => (all || []).map(fn).join(', ') || 'none';
const net = (n) => ({ nat: 'NAT', none: 'not connected' }[n?.mode || 'nat'] || `${n.mode}${n.iface || n.name ? ` (${n.iface || n.name})` : ''}`);
const timed = (s) => (!s || (s.schedule || 'off') === 'off' ? 'off' : `${s.schedule} at ${s.time}, keeping ${s.keep}`);
const power = (p) => [p?.start && `on at ${p.start}`, p?.stop && `off at ${p.stop}`].filter(Boolean).join(', ') || 'off';

const FIELDS = {
  name: ['Name', (x) => x],
  cpus: ['CPUs', (x) => x],
  memoryMB: ['Memory', gb],
  diskGB: ['Disk', (x) => `${x} GB`],
  iso: ['CD drive 1', (x) => x || 'empty'],
  extraIso: ['CD drive 2', (x) => x || 'empty'],
  bootFromCd: ['Boot from CD', onOff],
  firmware: ['Firmware', (x) => String(x || 'uefi').toUpperCase()],
  winVersion: ['Windows version', (x) => x || '11'],
  nic: ['Network card', (x) => x || 'automatic'],
  network: ['Network', net],
  nics: ['Extra network cards', (x) => list(x, net)],
  portForwards: ['Forwarded ports', (x) => list(x, (f) => `${f.host} to ${f.guest}${f.proto === 'udp' ? ' (UDP)' : ''}`)],
  display: ['Graphics card', (x) => x || 'automatic'],
  screen: ['Screen size', (x) => x || 'automatic'],
  monitors: ['Monitors', (x) => x || 1],
  diskBus: ['Disk connection', (x) => x || 'automatic'],
  cdBus: ['CD connection', (x) => x || 'automatic'],
  audio: ['Sound', (x) => x || 'off'],
  clipboard: ['Shared clipboard', (x) => onOff(x !== false)],
  tpm: ['TPM', onOff],
  secureBoot: ['Secure Boot', (x) => (x == null ? 'automatic' : onOff(x))],
  bootMenu: ['Boot menu', onOff],
  reachMac: ['Reach this Mac', onOff],
  cpuCap: ['CPU limit', (x) => `${x || 100}%`],
  cpuPriority: ['CPU priority', (x) => x || 'normal'],
  usb: ['USB devices at start', (x) => list(x, (d) => d.name)],
  shares: ['Shared folders', (x) => list(x, (s) => `${s.tag}${s.readonly ? ' (read-only)' : ''}`)],
  rdp: ['Remote Desktop', (x) => onOff(x?.enabled)],
  autostart: ['Start with the Mac', onOff],
  restartOnCrash: ['Start again after a crash', onOff],
  order: ['Start order', (x) => (x ? `${x.n}${x.wait ? `, then ${x.wait} seconds` : ''}` : 'none')],
  idle: ['Suspend when idle', (x) => (x ? `after ${x.hours} hour${x.hours === 1 ? '' : 's'}` : 'off')],
  power: ['Schedule', power],
  autoSnap: ['Automatic snapshots', timed],
  backup: ['Backup schedule', timed],
  tags: ['Tags', (x) => list(x, (t) => t)],
  links: ['Web pages', (x) => list(x, (l) => l.name)],
  protected: ['Protection', onOff],
};

// when a schedule was saved is not a change of it
const same = (a, b) => { const text = (x) => JSON.stringify(x, (k, v) => (k === 'savedAt' ? undefined : v)); return text(a) === text(b); };

/** Up to 20 short sentences such as "Memory from 4 GB to 8 GB". Empty when nothing worth saying changed. */
export function describeChanges(before, after) {
  const out = [];
  for (const [key, [label, say]] of Object.entries(FIELDS)) {
    if (same(before[key], after[key])) continue;
    const [from, to] = [before, after].map((vm) => String(say(vm[key]) ?? '').slice(0, 120));
    if (from !== to) out.push(`${label} from ${from} to ${to}`);
    // the same words, but not the same thing: the days of a schedule, or the address of a link
    else if (['power', 'autoSnap', 'backup', 'links'].includes(key) && !['off', 'none'].includes(from)) out.push(`${label} changed`);
  }
  if ((before.notes || '') !== (after.notes || '')) out.push('Notes changed');
  return out.slice(0, 20);
}
