// cloud-init "NoCloud" seed: a tiny ISO9660 image labelled "cidata" holding
// user-data and meta-data. Written in pure JS so no mkisofs/hdiutil is needed.

const SECTOR = 2048;

function bothEndian32(buf, off, v) {
  buf.writeUInt32LE(v, off);
  buf.writeUInt32BE(v, off + 4);
}
function bothEndian16(buf, off, v) {
  buf.writeUInt16LE(v, off);
  buf.writeUInt16BE(v, off + 2);
}
function strField(buf, off, len, s) {
  buf.write(s.padEnd(len, ' ').slice(0, len), off, 'ascii');
}
function dirDate(buf, off, d) {
  buf[off] = d.getUTCFullYear() - 1900;
  buf[off + 1] = d.getUTCMonth() + 1;
  buf[off + 2] = d.getUTCDate();
  buf[off + 3] = d.getUTCHours();
  buf[off + 4] = d.getUTCMinutes();
  buf[off + 5] = d.getUTCSeconds();
  buf[off + 6] = 0;
}
function volDate(d) {
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}00`;
}

function dirRecord(name, lba, size, isDir, date) {
  const nameBuf = Buffer.isBuffer(name) ? name : Buffer.from(name, 'ascii');
  const len = 33 + nameBuf.length + (nameBuf.length % 2 === 0 ? 1 : 0);
  const r = Buffer.alloc(len);
  r[0] = len;
  bothEndian32(r, 2, lba);
  bothEndian32(r, 10, size);
  dirDate(r, 18, date);
  r[25] = isDir ? 2 : 0;
  bothEndian16(r, 28, 1);
  r[32] = nameBuf.length;
  nameBuf.copy(r, 33);
  return r;
}

/** Build an ISO9660 image. files: { 'user-data': string|Buffer, ... } */
export function makeIso(files, label = 'cidata', date = new Date()) {
  const entries = Object.entries(files)
    .map(([name, data]) => ({ isoName: `${name.toUpperCase()};1`, data: Buffer.from(data) }))
    .sort((a, b) => a.isoName.localeCompare(b.isoName));

  const PVD = 16, TERM = 17, LPATH = 18, MPATH = 19, ROOT = 20;
  let next = ROOT + 1;
  for (const e of entries) {
    e.lba = next;
    next += Math.max(1, Math.ceil(e.data.length / SECTOR));
  }
  const total = next;
  const img = Buffer.alloc(total * SECTOR);

  // root directory extent
  const recs = [dirRecord(Buffer.from([0]), ROOT, SECTOR, true, date), dirRecord(Buffer.from([1]), ROOT, SECTOR, true, date),
    ...entries.map((e) => dirRecord(e.isoName, e.lba, e.data.length, false, date))];
  let off = ROOT * SECTOR;
  for (const r of recs) {
    r.copy(img, off);
    off += r.length;
  }
  if (off > (ROOT + 1) * SECTOR) throw new Error('too many files for seed ISO');

  // path tables (just the root)
  const pt = Buffer.alloc(10);
  pt[0] = 1;
  pt.writeUInt32LE(ROOT, 2);
  pt.writeUInt16LE(1, 6);
  pt.copy(img, LPATH * SECTOR);
  const ptm = Buffer.alloc(10);
  ptm[0] = 1;
  ptm.writeUInt32BE(ROOT, 2);
  ptm.writeUInt16BE(1, 6);
  ptm.copy(img, MPATH * SECTOR);

  // primary volume descriptor
  const v = Buffer.alloc(SECTOR);
  v[0] = 1;
  v.write('CD001', 1, 'ascii');
  v[6] = 1;
  strField(v, 8, 32, '');
  strField(v, 40, 32, label);
  bothEndian32(v, 80, total);
  bothEndian16(v, 120, 1);
  bothEndian16(v, 124, 1);
  bothEndian16(v, 128, SECTOR);
  bothEndian32(v, 132, 10);
  v.writeUInt32LE(LPATH, 140);
  v.writeUInt32BE(MPATH, 148);
  recs[0].copy(v, 156);
  strField(v, 190, 128, '');
  strField(v, 318, 128, '');
  strField(v, 446, 128, '');
  strField(v, 574, 128, 'VM MANAGER');
  strField(v, 702, 37, '');
  strField(v, 739, 37, '');
  strField(v, 776, 37, '');
  v.write(volDate(date), 813, 'ascii');
  v.write(volDate(date), 830, 'ascii');
  v.write('0000000000000000', 847, 'ascii');
  v.write('0000000000000000', 864, 'ascii');
  v[881] = 1;
  v.copy(img, PVD * SECTOR);

  // terminator
  img[TERM * SECTOR] = 255;
  img.write('CD001', TERM * SECTOR + 1, 'ascii');
  img[TERM * SECTOR + 6] = 1;

  for (const e of entries) e.data.copy(img, e.lba * SECTOR);
  return img;
}

const q = (s) => JSON.stringify(String(s)); // JSON strings are valid YAML scalars

// Groups that Linux has before the user is made. A user of that name gets the group that is there: the system
// wants to make one, which fails, and then there is no user to log in as. "admin" is one in Ubuntu.
const LINUX_GROUPS = ['admin', 'audio', 'cdrom', 'clock', 'crontab', 'dialout', 'dip', 'disk', 'docker', 'fax', 'floppy', 'input', 'kmem', 'kvm', 'lock', 'lxd',
  'netdev', 'nogroup', 'plugdev', 'rdma', 'render', 'sasl', 'sgx', 'shadow', 'src', 'staff', 'sudo', 'tape', 'tty', 'users', 'utmp', 'video', 'voice', 'wheel'];

/** Generate cloud-config for a simple "user + ssh keys" VM. */
export function buildUserData(ci, hostname, shares = [], { rosetta = false } = {}) {
  if (ci.customUserData && ci.customUserData.trim()) return ci.customUserData;
  const keys = (ci.sshKeys || []).filter(Boolean);
  const lines = ['#cloud-config', `hostname: ${q(hostname)}`, 'preserve_hostname: false', 'users:',
    `  - name: ${q(ci.username || 'dev')}`,
    '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
    '    shell: /bin/bash',
    `    lock_passwd: ${ci.passwordHash || ci.password ? 'false' : 'true'}`];
  // "groups" as well: cloud-init makes the ones that aren't there yet, but not the primary one alone
  if (LINUX_GROUPS.includes(ci.username)) lines.push(`    groups: [${q(ci.username)}]`, `    primary_group: ${q(ci.username)}`);
  // the web app sends a SHA-512 crypt hash; a plain password only comes from older callers
  if (ci.passwordHash) lines.push(`    passwd: ${q(ci.passwordHash)}`);
  else if (ci.password) lines.push(`    plain_text_passwd: ${q(ci.password)}`);
  if (keys.length) {
    lines.push('    ssh_authorized_keys:');
    for (const k of keys) lines.push(`      - ${q(k)}`);
  }
  lines.push(`ssh_pwauth: ${ci.passwordHash || ci.password ? 'true' : 'false'}`);
  if (ci.packages?.length) {
    lines.push('package_update: true', 'packages:');
    for (const p of ci.packages) lines.push(`  - ${q(p)}`);
  }
  lines.push('growpart:', '  mode: auto', '  devices: ["/"]');
  if (shares?.length) {
    // shared folders from the host (virtio 9p), mounted at /mnt/<name>
    lines.push('mounts:');
    for (const sh of shares) lines.push(`  - [${q(sh.tag)}, ${q(`/mnt/${sh.tag}`)}, "9p", ${q(`trans=virtio,version=9p2000.L,msize=524288,nofail${sh.readonly ? ',ro' : ''}`)}, "0", "0"]`);
  }
  const runcmd = [];
  if (rosetta || ci.files?.length) lines.push('write_files:');
  // an app server's files and commands (web/src/app-setup.js); a JSON string keeps every character
  for (const f of ci.files || []) lines.push(`  - path: ${q(f.path)}`, `    permissions: ${q(f.mode)}`, `    content: ${q(f.content)}`);
  if (rosetta) {
    // Apple's Rosetta comes in as a virtiofs share tagged "rosetta" (Virtualization.framework).
    // Mount it, then tell the kernel to run x86_64 ELF programs with it (binfmt_misc), at every boot.
    for (const [file, text] of Object.entries(ROSETTA_FILES)) {
      lines.push(`  - path: ${q(file)}`, '    content: |', ...text.split('\n').map((l) => `      ${l}`));
    }
    runcmd.push('  - [mkdir, -p, /media/rosetta]', '  - [systemctl, daemon-reload]',
      '  - [systemctl, enable, --now, media-rosetta.mount, rosetta-binfmt.service]');
  }
  if (ci.packages?.includes('qemu-guest-agent') && !rosetta) {
    // the agent lets StackMini copy files, mount shared folders and read the VM's IP address. A Rosetta
    // VM (Tart) has no port for it: starting it there waits 90 seconds and makes cloud-init end in an error
    runcmd.push('  - [systemctl, enable, --now, qemu-guest-agent]');
  }
  for (const c of ci.commands || []) runcmd.push(`  - [${c.map(q).join(', ')}]`);
  if (runcmd.length) lines.push('runcmd:', ...runcmd);
  return lines.join('\n') + '\n';
}

// binfmt_misc entry for x86_64 ELF programs (the same magic and mask as Apple's instructions).
// Flags: C = use the program's credentials (setuid works), F = open Rosetta once at registration.
const X86_64_MAGIC = '\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00';
const X86_64_MASK = '\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff';
export const ROSETTA_BINFMT = `:rosetta:M::${X86_64_MAGIC}:${X86_64_MASK}:/media/rosetta/rosetta:CF`;
const ROSETTA_FILES = {
  // the console's login screen shows the VM's address (agetty fills in \4 and updates it), which
  // is how to find a bridged VM that the Mac hasn't seen on the network yet
  '/etc/issue.d/stackmini-ip.issue': 'IP address: \\4',
  '/etc/rosetta-binfmt': ROSETTA_BINFMT,
  '/etc/systemd/system/media-rosetta.mount': [
    '[Unit]', 'Description=Rosetta from the Mac (runs x86_64 programs)',
    '[Mount]', 'What=rosetta', 'Where=/media/rosetta', 'Type=virtiofs', 'Options=ro,nofail',
    '[Install]', 'WantedBy=multi-user.target'].join('\n'),
  '/etc/systemd/system/rosetta-binfmt.service': [
    '[Unit]', 'Description=Run x86_64 Linux programs with Rosetta',
    'Requires=media-rosetta.mount', 'After=media-rosetta.mount proc-sys-fs-binfmt_misc.mount',
    'ConditionPathExists=/media/rosetta/rosetta',
    '[Service]', 'Type=oneshot', 'RemainAfterExit=yes',
    "ExecStart=/bin/sh -c 'test -e /proc/sys/fs/binfmt_misc/rosetta || cat /etc/rosetta-binfmt > /proc/sys/fs/binfmt_misc/register'",
    '[Install]', 'WantedBy=multi-user.target'].join('\n'),
};

// netplan's default DHCP client ID is a DUID, so macOS's DHCP server (Virtualization.framework
// NAT) records no MAC address and `tart ip` can't find the VM. Ask for the lease by MAC instead.
const NETWORK_BY_MAC = 'version: 2\nethernets:\n  all:\n    match:\n      name: "en*"\n    dhcp4: true\n    dhcp-identifier: mac\n';

// Ubuntu and Debian name themselves to a DHCP server by their machine-id, which a copy has in common with
// the machine it was made from: a bridged copy got its IP address as well. With the card's own it doesn't.
const networkOf = (mac) => `version: 2\nethernets:\n  net0:\n    match:\n      macaddress: "${mac}"\n    dhcp4: true\n    dhcp6: true\n    dhcp-identifier: mac\n`;

/**
 * For a VM that is a copy of one that has run, and stays as it was: a restored backup. Its network card has
 * another address, and cloud-init only looks for the card again in what it takes for a new machine. In one,
 * it would also set the user, the password, the SSH host keys and the host name again, and run the owner's
 * commands a second time. So it gets a list of what to do that has none of that in it.
 */
export function buildCopySeed(id, mac) {
  return makeIso({
    'user-data': '#cloud-config\ncloud_init_modules: [growpart, resizefs]\ncloud_config_modules: []\ncloud_final_modules: [scripts_per_boot]\n',
    'meta-data': `instance-id: vmm-${id}-${Date.now()}\n`,
    'network-config': networkOf(mac),
  });
}

/** copyMac: the first network card's address, for a clone. */
export function buildSeed(ci, { id, hostname, shares, rosetta = false, dhcpByMac = false, copyMac = null }) {
  const host = String(hostname || id).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 63).replace(/-+$/, '') || `vm-${id}`;
  return makeIso({
    'user-data': buildUserData(ci, host, shares, { rosetta }),
    'meta-data': `instance-id: vmm-${id}-${Date.now()}\nlocal-hostname: ${host}\n`,
    ...(dhcpByMac ? { 'network-config': NETWORK_BY_MAC } : copyMac ? { 'network-config': networkOf(copyMac) } : {}),
  });
}
