// Checks everything a request can set on a VM before it is saved or sent to the runner.
import { sha512crypt, isSha512Crypt } from './sha512crypt.js';
import { OLD_WINDOWS, db, runner, bad } from './core.js';
import { NAME_RE, NAME_MSG, ISO_RE, DISK_RE } from './names.js';
import { library, inLibrary } from './library.js';
import { NAME_RE as NAME_OF_CONTAINER } from './container-script.js';
import { cleanLinks } from './web-links.js';
import { IDLE_HOURS } from './idle-watch.js';

const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._+#-]{0,23}$/u;
/** Up to 12 short tags, trimmed, duplicates (any case) removed. */
function cleanTags(input) {
  if (input === null) return [];
  if (!Array.isArray(input) || input.length > 12) throw bad('Up to 12 tags');
  const out = [];
  for (const raw of input) {
    const t = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!t) continue;
    if (!TAG_RE.test(t)) throw bad(`Tags use letters, numbers, spaces and . _ + # - (up to 24): ${t.slice(0, 30)}`);
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

// Windows local account made by the setup disc's answer file (runner/src/windrivers.js has the same rules)
const WIN_RESERVED_USERS = ['administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', 'system', 'none', 'user$',
  'everyone', 'users', 'administrators', 'guests', 'local', 'network', 'service', 'batch', 'interactive', 'defaultuser0', 'defaultuser100000'];
export function cleanLocalAccount(input) {
  if (!input) return null;
  const name = input.name === undefined || input.name === '' ? 'user' : input.name;
  if (typeof name !== 'string' || !/^[^/\\[\]:;|=,+*?<>@"\u0000-\u001f]{1,20}$/.test(name)) throw bad('The Windows user name must be 1-20 characters, without / \\ [ ] : ; | = , + * ? < > @ or "');
  if (name !== name.trim() || name.endsWith('.')) throw bad('The Windows user name can\'t start or end with a space or end with a dot');
  if (WIN_RESERVED_USERS.includes(name.toLowerCase())) throw bad(`Windows keeps the name "${name}" for itself; choose another`);
  const password = input.password ?? '';
  if (typeof password !== 'string' || password.length > 127 || /[\u0000-\u001f]/.test(password)) throw bad('The Windows password must be up to 127 characters');
  return { name, password };
}

const NIC_MODELS = ['virtio-net-pci', 'e1000e', 'e1000', 'rtl8139', 'pcnet', 'usb-net'];

/** The VM with a request's fields put in, each one checked. existing: the VM as it is. Throws what is wrong. */
export function validateVm(input, existing = {}) {
  const vm = { ...existing };
  const str = (k, re) => {
    if (input[k] === undefined) return;
    if (input[k] === null || input[k] === '') { vm[k] = null; return; }
    if (typeof input[k] !== 'string' || (re && !re.test(input[k]))) throw bad(re === NAME_RE ? NAME_MSG : `invalid ${k}`);
    vm[k] = input[k];
  };
  const int = (k, min, max) => {
    if (input[k] === undefined) return;
    const n = parseInt(input[k], 10);
    if (!(n >= min && n <= max)) throw bad(`${k} must be between ${min} and ${max}`);
    vm[k] = n;
  };
  const oneOf = (k, list) => {
    if (input[k] === undefined) return;
    if (input[k] === null || input[k] === '') { vm[k] = null; return; }
    if (!list.includes(input[k])) throw bad(`invalid ${k}`);
    vm[k] = input[k];
  };
  str('name', NAME_RE);
  oneOf('os', ['linux', 'windows', 'macos', 'other']);
  oneOf('engine', ['qemu', 'tart']);
  oneOf('arch', ['aarch64', 'x86_64']);
  int('cpus', 1, 64);
  int('memoryMB', 256, 262144);
  int('diskGB', 1, 4096);
  str('iso', ISO_RE);
  str('extraIso', ISO_RE);
  oneOf('firmware', ['uefi', 'bios']);
  oneOf('nic', NIC_MODELS);
  oneOf('display', ['virtio', 'ramfb', 'std']);
  if (input.screen !== undefined) vm.screen = cleanScreen(input.screen, input.os || vm.os);
  oneOf('diskBus', ['virtio', 'nvme']);
  oneOf('cdBus', ['scsi', 'usb', 'ide']);
  oneOf('audio', ['off', 'auto', 'hda', 'usb', 'ac97']);
  if (input.clipboard !== undefined) vm.clipboard = !!input.clipboard;
  if (input.usb !== undefined) vm.usb = cleanUsb(input.usb);
  if (input.shares !== undefined) vm.shares = cleanShares(input.shares, existing.shares);
  if (input.tpm !== undefined) vm.tpm = !!input.tpm;
  if (input.secureBoot !== undefined) vm.secureBoot = input.secureBoot === null || input.secureBoot === 'auto' ? undefined : !!input.secureBoot;
  if (input.autostart !== undefined) vm.autostart = !!input.autostart && !vm.template;
  if (input.restartOnCrash !== undefined) vm.restartOnCrash = input.restartOnCrash === true;
  if (input.favorite !== undefined) vm.favorite = input.favorite === true;
  if (input.protected !== undefined) {
    if (typeof input.protected !== 'boolean') throw bad('protected must be true or false');
    vm.protected = input.protected;
  }
  if (input.links !== undefined) vm.links = cleanLinks(input.links);
  if (input.order !== undefined) vm.order = cleanOrder(input.order);
  if (input.idle !== undefined) {
    if (input.idle !== null && !IDLE_HOURS.includes(input.idle?.hours)) throw bad(`idle.hours must be one of ${IDLE_HOURS.join(', ')}`);
    if (input.idle && existing.engine === 'tart') throw bad("macOS and Rosetta VMs (Tart) can't be suspended");
    vm.idle = input.idle && { hours: input.idle.hours, savedAt: new Date().toISOString() };
  }
  if (input.network !== undefined) vm.network = cleanNetwork(input.network);
  if (input.nics !== undefined) vm.nics = cleanNics(input.nics);
  if (input.bootMenu !== undefined) vm.bootMenu = !!input.bootMenu;
  if (input.reachMac !== undefined) vm.reachMac = input.reachMac === true;
  // Windows 7 and older run on an older emulated PC (BIOS, IDE; see runner/src/qemu.js)
  oneOf('winVersion', ['11', '10', ...OLD_WINDOWS]);
  if (OLD_WINDOWS.includes(vm.winVersion) && vm.os === 'windows') {
    if (!vm.arch && input.arch === undefined) vm.arch = 'x86_64';
    if (vm.arch !== 'x86_64') throw bad('Windows 7 and older need the x86-64 CPU type');
    if ((vm.disks || []).length > 1) throw bad('Windows 7 and older VMs use IDE, which has room for one extra disk');
    vm.firmware = 'bios';
    vm.tpm = false;
    delete vm.secureBoot;
  }
  if (vm.winVersion === '9x' && vm.os === 'windows') {
    // 95, 98 and Me: one CPU and at most 512 MB, the same limits the runner starts them with
    vm.cpus = 1;
    vm.memoryMB = Math.min(vm.memoryMB || 256, 512);
    if ((vm.usb || []).length) throw bad("Windows 95, 98 and Me VMs can't have USB devices");
    if (vm.sourceImage && !vm.display) vm.display = 'std';
  }
  int('monitors', 1, 4);
  int('cpuCap', 10, 100);
  oneOf('cpuPriority', ['normal', 'low']);
  if (input.backup !== undefined) {
    vm.backup = cleanBackup(input.backup || {});
    // since when these times count (schedule.js); "keep" alone doesn't start them anew
    const old = existing.backup || {};
    if (['schedule', 'time', 'weekday'].some((k) => old[k] !== vm.backup[k])) vm.backupSetAt = new Date().toISOString();
  }
  if (input.power !== undefined) vm.power = cleanPower(input.power);
  if (input.autoSnap !== undefined) vm.autoSnap = cleanAutoSnap(input.autoSnap);
  str('sourceImage', ISO_RE);
  if (vm.sourceImage && !DISK_RE.test(vm.sourceImage)) throw bad('Disk images must be .qcow2, .img, .vmdk, .vdi, .vhdx or .raw');
  if (input.cloudInit !== undefined) vm.cloudInit = input.cloudInit ? validateCloudInit(input.cloudInit, existing.cloudInit?.username) : null;
  if (input.bootFromCd !== undefined) vm.bootFromCd = !!input.bootFromCd;
  if (input.notes !== undefined) vm.notes = String(input.notes ?? '').slice(0, 10000);
  if (input.tags !== undefined) vm.tags = cleanTags(input.tags);
  if (input.portForwards !== undefined) vm.portForwards = cleanForwards(input.portForwards);
  if (input.tart !== undefined) {
    const t = input.tart || {};
    vm.tart = {
      source: t.source === 'image' ? 'image' : 'ipsw',
      image: typeof t.image === 'string' && /^\w[\w.\-/:@]{0,199}$/.test(t.image) ? t.image : undefined,
      ipsw: typeof t.ipsw === 'string' && /^(latest|https:\/\/[\w.\-/%]+\.ipsw)$/.test(t.ipsw) ? t.ipsw : 'latest',
    };
  }
  if (input.rosetta !== undefined) vm.rosetta = !!input.rosetta;
  if (!vm.name) throw bad('name is required');
  if (vm.rosetta) {
    // x86 apps (Rosetta): a Linux VM run by Virtualization.framework (through Tart), because
    // only that gives the guest Apple's Rosetta
    if (vm.os !== 'linux') throw bad('x86 apps (Rosetta) are for Linux VMs');
    if (vm.arch && vm.arch !== 'aarch64') throw bad('Rosetta runs x86 programs inside an ARM64 Linux VM; pick ARM64');
    vm.engine = 'tart';
  }
  if (vm.os === 'macos') vm.engine = 'tart';
  if (vm.engine === 'tart' && vm.power?.how === 'suspend') throw bad("macOS and Rosetta VMs (Tart) can't be suspended: pick Shut down for the schedule");
  if (vm.engine === 'tart') checkTart(vm);
  if (input.rdp !== undefined) {
    const on = typeof input.rdp === 'object' && input.rdp !== null ? !!input.rdp.enabled : !!input.rdp;
    // "from my network" is changed only by POST /api/vms/:id/rdp/lan (audited), never here
    vm.rdp = on ? { enabled: true, port: vm.rdp?.port || null, ...(vm.rdp?.lan ? { lan: true } : {}) } : { enabled: false };
  }
  if (vm.rdp?.enabled) {
    // Remote Desktop: a forward from the Mac's loopback (127.0.0.1 only) to the guest's 3389
    if (vm.os !== 'windows' || (vm.engine && vm.engine !== 'qemu')) throw bad('Remote Desktop is for Windows VMs');
    if ((vm.network?.mode || 'nat') !== 'nat') throw bad('Remote Desktop needs the NAT network for now (it reaches the VM through a forward on this Mac)');
    const used = usedHostPorts(existing.id);
    for (const f of vm.portForwards || []) used.add(`${f.proto || 'tcp'}:${f.host}`); // and this VM's own
    if (!vm.rdp.port || used.has(`tcp:${vm.rdp.port}`)) vm.rdp = { ...vm.rdp, enabled: true, port: freePort(33890, used) };
  }
  // Isolated VMs (for files you don't trust): no network to the Mac, LAN or internet, and
  // nothing shared with the Mac. The runner enforces it too (runner/src/isolation.js).
  if (input.isolated !== undefined) {
    if (existing.isolated && !input.isolated) throw bad("An isolated VM stays isolated. Delete it when you're done with it.");
    if (input.isolated && !existing.isolated) {
      // turning it on switches off everything that reaches the Mac
      Object.assign(vm, { isolated: true, shares: [], usb: [], portForwards: [], clipboard: false, audio: 'off', rdp: { enabled: false } });
      if (vm.network?.mode !== 'internal') vm.network = { mode: 'none' };
      vm.nics = (vm.nics || []).filter((n) => n.mode === 'internal');
    }
  }
  if (vm.isolated) checkIsolated(vm);
  // checked against the library as last read (refreshLibrary() first); skipped if it couldn't be read
  for (const k of ['iso', 'extraIso', ...(vm.pending ? [] : ['sourceImage'])]) {
    if (input[k] !== undefined && vm[k] && vm[k] !== existing[k] && library.known && !inLibrary(vm[k])) throw bad(`ISO not found: ${vm[k]}`);
  }
  return vm;
}

/**
 * A VM's record out of a backup, checked like a request: the file may have been changed since
 * StackMini wrote it. Its discs may be gone from the library by now, so only their names are checked.
 */
export function validateSaved(record) {
  const { iso, extraIso, sourceImage, ...saved } = record;
  for (const f of [iso, extraIso]) if (f && !(typeof f === 'string' && ISO_RE.test(f))) throw bad('invalid iso');
  const disks = saved.disks || [];
  if (!Array.isArray(disks) || disks.some((d) => !/^d[1-8]$/.test(d?.id) || !(d.sizeGB >= 1))) throw bad('invalid disks');
  if (saved.apps !== undefined && !(Array.isArray(saved.apps) && saved.apps.every((a) => /^[a-z0-9-]{1,40}$/.test(a)))) throw bad('invalid apps');
  const okPort = (p) => ['tcp', 'udp'].includes(p?.proto) && p.port > 0 && p.port < 65536;
  if (saved.containers !== undefined && !(Array.isArray(saved.containers) && saved.containers.length <= 20 && saved.containers.every((c) => typeof c?.name === 'string' && NAME_OF_CONTAINER.test(c.name) && Array.isArray(c.ports) && c.ports.every(okPort)))) throw bad('invalid containers');
  // a backup made elsewhere doesn't get to open the Mac: turn it on again in Settings
  return { ...validateVm(saved, saved), reachMac: false, iso: iso || null, extraIso: extraIso || null };
}

/** The screen size at start: "1920x1080", or "1440x900@2x" (Retina, macOS VMs only). Null for none. */
function cleanScreen(input, os) {
  if (input === null || input === '') return null;
  const m = /^(\d{3,4})x(\d{3,4})(@2x)?$/.exec(String(input));
  if (!m || +m[1] < 640 || +m[1] > 5120 || +m[2] < 480 || +m[2] > 2880) throw bad('Screen size must look like 1920x1080 (640x480 to 5120x2880)');
  if (m[3] && os !== 'macos') throw bad('Retina (HiDPI) sizes are for macOS VMs');
  return m[0];
}

/** USB devices that attach whenever the VM starts (matched by vendor:product). */
function cleanUsb(input) {
  if (!Array.isArray(input) || input.length > 8) throw bad('up to 8 USB devices');
  return input.map((d) => {
    const vendorId = String(d?.vendorId || '').toLowerCase();
    const productId = String(d?.productId || '').toLowerCase();
    if (!/^[0-9a-f]{4}$/.test(vendorId) || !/^[0-9a-f]{4}$/.test(productId)) throw bad('USB devices need a 4-digit hex vendor and product ID');
    return { vendorId, productId, name: String(d.name || 'USB device').slice(0, 80) };
  }).filter((d, i, all) => all.findIndex((x) => x.vendorId === d.vendorId && x.productId === d.productId) === i);
}

/** Shared folders. before: the ones the VM has, whose places are kept. */
function cleanShares(input, before) {
  if (!Array.isArray(input) || input.length > 8) throw bad('up to 8 shared folders');
  const tags = new Set();
  const shares = input.map((sh) => {
    const tag = String(sh?.tag || '');
    const p = String(sh?.path || '').trim();
    if (!/^[A-Za-z0-9_-]{1,31}$/.test(tag)) throw bad('Share names use letters, digits, - and _ (up to 31)');
    if (tags.has(tag)) throw bad(`Two shared folders are named ${tag}`);
    tags.add(tag);
    if (!p.startsWith('/') || p.length > 1024 || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw bad(`Shared folder path must be absolute: ${p || '(empty)'}`);
    return { tag, path: p, readonly: !!sh.readonly };
  });
  // each share keeps its PCI slot (0-7) for as long as it exists, so the others never move
  // (that is what lets a running VM add or remove one: see runner/src/liveshares.js)
  const prev = new Map((before || []).filter((o) => Number.isInteger(o.slot)).map((o) => [o.tag, o.slot]));
  const used = new Set();
  for (const sh of shares) if (prev.has(sh.tag) && !used.has(prev.get(sh.tag))) { sh.slot = prev.get(sh.tag); used.add(sh.slot); }
  for (const sh of shares) {
    if (Number.isInteger(sh.slot)) continue;
    let k = 0;
    while (used.has(k)) k++;
    sh.slot = k;
    used.add(k);
  }
  return shares;
}

function cleanForwards(input) {
  if (!Array.isArray(input) || input.length > 20) throw bad('invalid portForwards');
  const forwards = input.filter((f) => f?.host || f?.guest).map((f) => ({ // not the rows left empty
    proto: f.proto === 'udp' ? 'udp' : 'tcp',
    host: parseInt(f.host, 10), guest: parseInt(f.guest, 10),
  }));
  if (forwards.some((f) => [f.host, f.guest].some((p) => !(p > 0 && p < 65536)))) throw bad('A port forward needs a host port and a guest port, both from 1 to 65535');
  const twice = forwards.find((f, i, all) => all.findIndex((x) => x.proto === f.proto && x.host === f.host) !== i);
  if (twice) throw bad(`Host port ${twice.host} (${twice.proto}) is in the list twice: each forward needs its own`);
  return forwards;
}

/** The backup schedule: { schedule: off, daily or weekly, time, weekday, keep }. */
function cleanBackup(b) {
  if (!['off', 'daily', 'weekly'].includes(b.schedule || 'off')) throw bad('backup.schedule must be off, daily or weekly');
  if (b.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) throw bad('backup.time must be HH:MM');
  return {
    schedule: b.schedule || 'off', time: b.time || '03:00',
    weekday: Math.min(6, Math.max(0, parseInt(b.weekday ?? 0, 10) || 0)),
    keep: Math.min(365, Math.max(1, parseInt(b.keep ?? 7, 10) || 7)),
  };
}

/** The power schedule: { start, stop, how, days }, or null for none. Times are HH:MM or null. */
function cleanPower(input) {
  if (input === null || (typeof input === 'object' && !input.start && !input.stop)) return null;
  const p = { savedAt: new Date().toISOString() };
  for (const k of ['start', 'stop']) {
    if (input[k] && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input[k])) throw bad(`power.${k} must be HH:MM`);
    p[k] = input[k] || null;
  }
  if (p.start === p.stop) throw bad('Pick different times to start and to stop');
  p.how = input.how || 'suspend';
  if (!['suspend', 'shutdown'].includes(p.how)) throw bad('power.how must be suspend or shutdown');
  const days = input.days === undefined ? [0, 1, 2, 3, 4, 5, 6] : input.days;
  if (!Array.isArray(days) || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw bad('power.days must be a list of 0 (Sunday) to 6 (Saturday)');
  if (!days.length) throw bad('Pick at least one day for the schedule');
  p.days = [...new Set(days)].sort();
  return p;
}

/** Automatic snapshots: { schedule: daily or weekly, time, weekday, keep }, or null for none. */
function cleanAutoSnap(input) {
  if (input === null || input?.schedule === 'off') return null;
  const { schedule, time = '03:00', weekday = 0, keep = 3 } = input;
  if (!['daily', 'weekly'].includes(schedule)) throw bad('autoSnap.schedule must be off, daily or weekly');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('autoSnap.time must be HH:MM');
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw bad('autoSnap.weekday must be 0 (Sunday) to 6 (Saturday)');
  if (!Number.isInteger(keep) || keep < 1 || keep > 30) throw bad('Keep 1 to 30 automatic snapshots');
  return { schedule, time, weekday, keep, savedAt: new Date().toISOString() };
}

/** Where it comes when several VMs start together: { n, wait }, or null for after the others. */
function cleanOrder(input) {
  if (input === null) return null;
  const { n, wait = 0 } = input;
  if (!Number.isInteger(n) || n < 1 || n > 99) throw bad('The start order goes from 1 to 99');
  if (!Number.isInteger(wait) || wait < 0 || wait > 600) throw bad('The wait after a start goes from 0 to 600 seconds');
  return { n, wait };
}

/** One network card's settings: { mode, iface?, name? }. */
function cleanNetwork(input, { extra = false } = {}) {
  const n = input || {};
  const modes = extra ? ['nat', 'bridged', 'internal'] : ['nat', 'bridged', 'internal', 'none'];
  if (!modes.includes(n.mode || 'nat')) throw bad(`network mode must be ${modes.join(', ')}`);
  if (n.iface && !/^[\w.\-]{1,32}$/.test(n.iface)) throw bad('invalid network interface');
  const name = n.mode === 'internal' ? String(n.name || 'intnet').trim() : null;
  if (name !== null && !/^[\w.\-]{1,32}$/.test(name)) throw bad('Internal network names use letters, numbers, . _ - (up to 32)');
  return { mode: n.mode || 'nat', iface: n.mode === 'bridged' ? n.iface || null : null, ...(name ? { name } : {}) };
}

/** Network cards 2 to 4. */
function cleanNics(input) {
  if (input !== null && (!Array.isArray(input) || input.length > 3)) throw bad('up to 3 extra network cards');
  return (input || []).map((n) => {
    const c = cleanNetwork(n, { extra: true });
    if (n?.model) {
      if (!NIC_MODELS.includes(n.model)) throw bad('invalid network card model');
      c.model = n.model;
    }
    return c;
  });
}

/** What Tart's VMs (macOS, and Linux with Rosetta) are and can't have. */
function checkTart(vm) {
  const what = vm.rosetta ? 'Linux VMs with Rosetta' : 'macOS VMs';
  vm.arch = 'aarch64';
  if (!vm.rosetta) vm.os = 'macos';
  if (['internal', 'none'].includes(vm.network?.mode)) throw bad(`${what} support NAT and bridged networking`);
  if ((vm.nics || []).length) throw bad(`${what} have one network card`);
  if (vm.rosetta) {
    if ((vm.portForwards || []).length) throw bad('Linux VMs with Rosetta have no port forwards: reach them at their own address from this Mac, or use bridged networking');
    if ((vm.shares || []).length) throw bad('Shared folders are not available yet for Linux VMs with Rosetta');
    if ((vm.disks || []).length) throw bad('Linux VMs with Rosetta have one disk');
    if (vm.tpm) throw bad('Linux VMs with Rosetta have no TPM');
  }
}

function checkIsolated(vm) {
  if ([vm.network || { mode: 'nat' }, ...(vm.nics || [])].some((n) => !['none', 'internal'].includes(n.mode || 'nat'))) {
    throw bad('An isolated VM can only have "No network" or an internal network');
  }
  const loose = [(vm.shares || []).length && 'shared folders', (vm.usb || []).length && 'USB devices', (vm.portForwards || []).length && 'port forwards',
    vm.clipboard !== false && 'a shared clipboard', (vm.audio || 'off') !== 'off' && 'sound', vm.rdp?.enabled && 'Remote Desktop'].filter(Boolean);
  if (loose.length) throw bad(`An isolated VM can't have ${loose.join(', ')}`);
}

// Users that Linux has before yours is made: yours would be that one, and nobody can log in as it
const LINUX_USERS = ['root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy', 'www-data', 'backup', 'list', 'irc', '_apt', 'nobody',
  'adm', 'operator', 'halt', 'shutdown', 'ftp', 'sshd', 'syslog', 'messagebus', 'dbus', 'polkitd', 'landscape', 'pollinate', 'uuidd', 'tcpdump', 'tss', 'dhcpcd', 'chrony', '_chrony', 'rpc',
  'systemd-network', 'systemd-resolve', 'systemd-timesync', 'fwupd-refresh'];

/** had: the user the VM was made with, whose name stays as it is. */
function validateCloudInit(ci, had) {
  const username = String(ci.username || 'dev').trim();
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) throw bad('Username: lowercase letters, digits, _ or -');
  if (username !== had && LINUX_USERS.includes(username)) throw bad(`Linux keeps the username "${username}" for itself; choose another`);
  const sshKeys = (Array.isArray(ci.sshKeys) ? ci.sshKeys : String(ci.sshKeys || '').split('\n'))
    .map((k) => String(k).trim()).filter(Boolean);
  for (const k of sshKeys) if (!/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+|sk-\S+) [A-Za-z0-9+/=]+( .*)?$/.test(k)) throw bad(`That doesn't look like an SSH public key: ${k.slice(0, 40)}…`);
  // the guest password is kept only as a SHA-512 crypt hash, which cloud-init writes to /etc/shadow
  const passwordHash = ci.password ? sha512crypt(String(ci.password)) : isSha512Crypt(ci.passwordHash) ? ci.passwordHash : '';
  if (!sshKeys.length && !passwordHash) throw bad('Add an SSH key or a password so you can log in');
  const packages = (Array.isArray(ci.packages) ? ci.packages : String(ci.packages || '').split(/[\s,]+/)).filter((x) => /^[\w.+\-]{1,64}$/.test(x));
  const customUserData = ci.customUserData ? String(ci.customUserData).slice(0, 64000) : '';
  if (customUserData && !customUserData.startsWith('#cloud-config')) throw bad('Custom user-data must start with #cloud-config');
  return { username, sshKeys, ...(passwordHash ? { passwordHash } : {}), packages, customUserData };
}

export function usedHostPorts(exceptId) {
  return new Set(db.vms.filter((v) => v.id !== exceptId).flatMap((v) => [
    ...(v.portForwards || []).map((f) => `${f.proto}:${f.host}`),
    ...(v.rdp?.enabled && v.rdp.port ? [`tcp:${v.rdp.port}`] : []),
  ]));
}
/**
 * The ports that new forwards can't have: the other VMs' and, near the ports in `starts` where the search
 * begins, those of other programs on the Mac. A VM with one of those wouldn't start.
 */
export async function takenPorts(starts) {
  const ask = new Set();
  for (const start of starts) {
    const vms = usedHostPorts();
    for (let i = 0; i < 10; i++) { const p = freePort(start, vms); if (p < 65536) ask.add(p); }
  }
  const all = [...ask];
  const busy = [];
  for (let i = 0; i < all.length; i += 40) { // the runner takes 40 at a time
    // an older runner can't tell: then it's as before, and the start says what is wrong
    const r = await runner('POST', '/api/ports/busy', { ports: all.slice(i, i + 40) }).catch(() => ({}));
    busy.push(...(r.busy || []));
  }
  return new Set([...usedHostPorts(), ...busy.map((p) => `tcp:${p}`)]);
}
export function freePort(start, used, proto = 'tcp') {
  let p = start;
  while (p > 65535 || used.has(`${proto}:${p}`)) p = p >= 65535 ? 1024 : p + 1;
  used.add(`${proto}:${p}`);
  return p;
}
