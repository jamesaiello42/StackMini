// Appliances: export a VM as an .ova (OVF 1.0 + streamOptimized VMDK disks), and import .ova
// files made by VirtualBox, VMware (Fusion, Workstation, ESXi) or StackMini.
// .ova files live in the image library; disks are read straight out of the .ova (no unpacking).
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { which, run, libraryPath, isoDir, bad } from './util.js';
import { allDisks, paths, extraDiskFile, status } from './qemu.js';
import { ensureVmDir, removeVmDir } from './storage.js';
import { withVm } from './vmlock.js';
import { checkImage } from './imagecheck.js';
import { buildCopySeed } from './cloudinit.js';
import { macFor } from './network.js';
import { convert, roomCheck, roomStream } from './imgconvert.js';

const xmlEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// ---------- tar (ustar) ----------
function tarHeader(name, size, mtime = Math.floor(Date.now() / 1000)) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  if (size < 8 ** 11) h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  else {
    // GNU base-256 for files of 8 GiB and more
    h[124] = 0x80;
    let v = BigInt(size);
    for (let i = 135; i > 124; i--) { h[i] = Number(v & 0xffn); v >>= 8n; }
  }
  h.write(mtime.toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148); // checksum placeholder
  h.write('0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

async function* tarParts(entries) {
  for (const e of entries) {
    const size = e.data ? e.data.length : fs.statSync(e.file).size;
    yield tarHeader(e.name, size);
    if (e.data) yield e.data;
    else yield* fs.createReadStream(e.file, { highWaterMark: 1 << 20 });
    const pad = (512 - (size % 512)) % 512;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(1024);
}
const writeTar = (outFile, entries) => pipeline(tarParts(entries), fs.createWriteStream(outFile));

const MAX_NAME_BYTES = 1024 ** 2; // a long name or its pax header
const MAX_ENTRIES = 10_000;
const MAX_OVF_BYTES = 1024 ** 2;
const MAX_OVF_TAGS = 5000;

/** List a tar file's entries: [{ name, offset, size }] (data offset in the file). */
export function readTarIndex(file) {
  const fd = fs.openSync(file, 'r');
  const out = [];
  try {
    const total = fs.fstatSync(fd).size;
    let off = 0;
    let longName = null;
    let longSize = null; // what doesn't fit in a tar's own fields is in a pax header before the file
    let count = 0;
    const h = Buffer.alloc(512);
    while (off + 512 <= total) {
      fs.readSync(fd, h, 0, 512, off);
      if (h.every((b) => b === 0)) break;
      let size;
      if (h[124] & 0x80) {
        size = 0n;
        for (let i = 125; i < 136; i++) size = (size << 8n) + BigInt(h[i]);
        size = Number(size);
      } else size = parseInt(h.toString('latin1', 124, 136).replace(/\0.*$/, '').trim() || '0', 8);
      const type = String.fromCharCode(h[156] || 48);
      if (longSize !== null && type !== 'L' && type !== 'x') { size = longSize; longSize = null; }
      if (!Number.isSafeInteger(size) || size < 0 || off + 512 + size > total) throw bad('This .ova is damaged or incomplete');
      if ((type === 'L' || type === 'x') && size > MAX_NAME_BYTES) throw bad('This .ova is damaged: a file name in it is too long');
      if (++count > MAX_ENTRIES) throw bad('This .ova has too many files in it');
      let name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
      const prefix = h.toString('latin1', 257, 263).startsWith('ustar') ? h.toString('utf8', 345, 500).replace(/\0.*$/s, '') : '';
      if (prefix) name = `${prefix}/${name}`;
      const data = off + 512;
      if (type === 'L') {
        const b = Buffer.alloc(size);
        fs.readSync(fd, b, 0, size, data);
        longName = b.toString('utf8').replace(/\0.*$/s, '');
      } else if (type === 'x') {
        const b = Buffer.alloc(size);
        fs.readSync(fd, b, 0, size, data);
        const pax = b.toString('utf8');
        const m = pax.match(/\d+ path=([^\n]*)\n/);
        if (m) longName = m[1];
        const s = pax.match(/^\d+ size=(\d+)$/m);
        if (s) longSize = Number(s[1]);
      } else if (type === '0' || type === '\0' || type === '7') {
        const entry = longName || name;
        // macOS tar adds AppleDouble "._name" entries holding file metadata: not part of the OVA
        if (!/(^|\/)\._[^/]*$/.test(entry)) out.push({ name: entry, offset: data, size });
        longName = null;
      } else longName = null;
      off = data + Math.ceil(size / 512) * 512;
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

// ---------- OVF ----------
const OS_INFO = {
  linux: { x86_64: ['101', 'otherLinux64Guest', 'Linux_64'], aarch64: ['101', 'arm-other6xlinux-64', 'Linux_arm64'] },
  windows: { x86_64: ['1', 'windows11_64Guest', 'Windows11_64'], aarch64: ['1', 'arm-windows11-64', 'Windows11_arm64'] },
  other: { x86_64: ['1', 'otherGuest64', 'Other_64'], aarch64: ['1', 'arm-other-64', 'Other_arm64'] },
};

export function buildOvf(spec, disks) {
  const name = spec.name || spec.id;
  const [cim, vmwOs, desc] = (OS_INFO[spec.os] || OS_INFO.other)[spec.arch === 'aarch64' ? 'aarch64' : 'x86_64'];
  const efi = spec.arch === 'aarch64' || spec.firmware === 'uefi';
  let inst = 1;
  const item = (fields) => `      <Item>\n${Object.entries(fields).map(([k, v]) => `        <rasd:${k}>${v}</rasd:${k}>`).join('\n')}\n      </Item>`;
  const items = [
    item({ AllocationUnits: 'hertz * 10^6', Caption: `${spec.cpus} virtual CPU`, Description: 'Number of virtual CPUs', ElementName: `${spec.cpus} virtual CPU`, InstanceID: inst++, ResourceType: 3, VirtualQuantity: spec.cpus }),
    item({ AllocationUnits: 'byte * 2^20', Caption: `${spec.memoryMB} MB of memory`, Description: 'Memory Size', ElementName: `${spec.memoryMB} MB of memory`, InstanceID: inst++, ResourceType: 4, VirtualQuantity: spec.memoryMB }),
  ];
  const sata = inst++;
  items.push(item({ Address: 0, Caption: 'sataController0', Description: 'SATA Controller', ElementName: 'sataController0', InstanceID: sata, ResourceSubType: 'AHCI', ResourceType: 20 }));
  disks.forEach((d, i) => items.push(item({ AddressOnParent: i, Caption: `disk${i + 1}`, Description: 'Disk Image', ElementName: `disk${i + 1}`, HostResource: `ovf:/disk/vmdisk${i + 1}`, InstanceID: inst++, Parent: sata, ResourceType: 17 })));
  if (spec.network?.mode !== 'none') {
    items.push(item({ AutomaticAllocation: 'true', Caption: 'Ethernet adapter on NAT', Connection: 'NAT', ElementName: 'Ethernet adapter on NAT', InstanceID: inst++, ResourceSubType: 'E1000', ResourceType: 10 }));
  }
  items.push(item({ Address: 0, Caption: 'usb', Description: 'USB Controller', ElementName: 'usb', InstanceID: inst++, ResourceType: 23 }));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!--Generated by StackMini-->
<Envelope ovf:version="1.0" xml:lang="en-US" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_ResourceAllocationSettingData" xmlns:vssd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_VirtualSystemSettingData" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:vmw="http://www.vmware.com/schema/ovf" xmlns:vmm="https://github.com/vm-manager/ovf">
  <References>
${disks.map((d, i) => `    <File ovf:href="${xmlEsc(d.href)}" ovf:id="file${i + 1}" ovf:size="${d.size}"/>`).join('\n')}
  </References>
  <DiskSection>
    <Info>List of the virtual disks used in the package</Info>
${disks.map((d, i) => `    <Disk ovf:capacity="${d.capacity}" ovf:diskId="vmdisk${i + 1}" ovf:fileRef="file${i + 1}" ovf:format="http://www.vmware.com/interfaces/specifications/vmdk.html#streamOptimized"/>`).join('\n')}
  </DiskSection>
  <NetworkSection>
    <Info>Logical networks used in the package</Info>
    <Network ovf:name="NAT">
      <Description>Logical network used by this appliance.</Description>
    </Network>
  </NetworkSection>
  <VirtualSystem ovf:id="${xmlEsc(name)}">
    <Info>A virtual machine</Info>
    <Name>${xmlEsc(name)}</Name>
    <OperatingSystemSection ovf:id="${cim}" vmw:osType="${vmwOs}">
      <Info>The kind of installed guest operating system</Info>
      <Description>${desc}</Description>
    </OperatingSystemSection>
    <VirtualHardwareSection>
      <Info>Virtual hardware requirements for a virtual machine</Info>
      <System>
        <vssd:ElementName>Virtual Hardware Family</vssd:ElementName>
        <vssd:InstanceID>0</vssd:InstanceID>
        <vssd:VirtualSystemIdentifier>${xmlEsc(name)}</vssd:VirtualSystemIdentifier>
        <vssd:VirtualSystemType>vmx-19</vssd:VirtualSystemType>
      </System>
${items.join('\n')}
      <vmw:Config ovf:required="false" vmw:key="firmware" vmw:value="${efi ? 'efi' : 'bios'}"/>
    </VirtualHardwareSection>
    <vmm:Settings ovf:required="false" vmm:os="${xmlEsc(spec.os || 'other')}" vmm:arch="${spec.arch === 'aarch64' ? 'aarch64' : 'x86_64'}" vmm:firmware="${efi ? 'uefi' : 'bios'}" vmm:tpm="${spec.tpm ? 'true' : 'false'}" vmm:cloudInit="${spec.cloudInit ? 'true' : 'false'}"${spec.winVersion ? ` vmm:winVersion="${xmlEsc(spec.winVersion)}"` : ''}/>${spec.notes ? `
    <AnnotationSection ovf:required="false">
      <Info>Notes</Info>
      <Annotation>${xmlEsc(String(spec.notes).slice(0, 4000))}</Annotation>
    </AnnotationSection>` : ''}
  </VirtualSystem>
</Envelope>
`;
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)(?:\\w+:)?${name}="([^"]*)"`));
  return m ? unxml(m[1]) : null;
};
const unxml = (t) => String(t).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const unitBytes = (units) => {
  // "byte * 2^30", "byte * 2^20", "byte", "MegaBytes", "GigaBytes"
  const u = String(units || 'byte');
  const pow = u.match(/2\s*\^\s*(\d+)/);
  if (pow) return 2 ** Number(pow[1]);
  if (/giga/i.test(u)) return 2 ** 30;
  if (/mega/i.test(u)) return 2 ** 20;
  if (/kilo/i.test(u)) return 2 ** 10;
  return 1;
};

/** The Windows version in an OVF's name for the system: "WindowsXP", "windows7_64Guest", "Microsoft Windows 98"… */
const WIN_NAMES = [
  ['9x', /win(dows)? ?(95|98|me(guest)?\b)/i],
  ['xp', /win(dows)? ?xp/i],
  ['7', /win(dows)? ?7(?!\d)/i],
  ['10', /win(dows)? ?10(?!\d)|windows9(_64)?guest/i], // VMware calls 10 "windows9"
];

/** Read the settings that matter out of an OVF descriptor. */
export function parseOvf(xml) {
  if (xml.split('<').length > MAX_OVF_TAGS) throw bad('The .ovf descriptor is too large');
  const vs = xml.match(/<(?:\w+:)?VirtualSystem\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?VirtualSystem>/);
  if (!vs) throw bad('This .ova has no virtual machine in it (or holds several; only single-VM appliances are supported)');
  const body = vs[2];
  const name = unxml((body.match(/<(?:\w+:)?Name>([^<]*)</) || [])[1] || attr(vs[1], 'id') || 'Imported VM');
  const files = new Map([...xml.matchAll(/<(?:\w+:)?File\b([^>]*)\/?>/g)].map((m) => [attr(m[1], 'id'), { href: attr(m[1], 'href'), compression: attr(m[1], 'compression') }]));
  const diskDefs = new Map([...xml.matchAll(/<(?:\w+:)?Disk\b([^>]*)\/?>/g)].map((m) => {
    const t = m[1];
    const capacity = Number(attr(t, 'capacity') || 0) * unitBytes(attr(t, 'capacityAllocationUnits'));
    return [attr(t, 'diskId'), { fileRef: attr(t, 'fileRef'), capacity }];
  }));
  const items = [...body.matchAll(/<(?:\w+:)?(Item|StorageItem|EthernetPortItem)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1>/g)].map((m) => {
    const f = {};
    for (const x of m[2].matchAll(/<(?:\w+:)?(\w+)(?:\s[^>]*)?>([^<]*)<\/(?:\w+:)?\1>/g)) f[x[1]] = x[2].trim();
    return f;
  });
  const of = (type) => items.filter((i) => String(i.ResourceType) === String(type));
  const cpus = Math.max(1, Math.min(64, parseInt(of(3)[0]?.VirtualQuantity, 10) || 2));
  const memItem = of(4)[0];
  const memoryMB = memItem ? Math.round((Number(memItem.VirtualQuantity) * unitBytes(memItem.AllocationUnits || 'byte * 2^20')) / 2 ** 20) : 2048;
  // disks in hardware order (the first is the boot disk)
  const order = of(17).map((i) => (String(i.HostResource || '').match(/\/disk\/([^/]+)$/) || [])[1]).filter(Boolean);
  const ids = [...new Set([...order, ...diskDefs.keys()])].filter((id) => diskDefs.get(id)?.fileRef);
  const disks = ids.map((id) => {
    const d = diskDefs.get(id);
    const f = files.get(d.fileRef) || {};
    return { href: f.href, compression: f.compression || null, capacity: d.capacity };
  }).filter((d) => d.href);
  const osTag = (body.match(/<(?:\w+:)?OperatingSystemSection\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?OperatingSystemSection>/) || []);
  const osText = `${attr(osTag[1] || '', 'osType') || ''} ${(String(osTag[2] || '').match(/<(?:\w+:)?(?:Description|OSType)\b[^>]*>([^<]*)</g) || []).join(' ')}`;
  const vmm = (body.match(/<vmm:Settings\b([^>]*)\/?>/) || [])[1];
  let os = /(?<!dar)win/i.test(osText) ? 'windows' : /linux|ubuntu|debian|fedora|centos|rhel|red ?hat|suse|alma|rocky|arch|mint|kali|oracle|gentoo|mandriva|turbolinux|xandros/i.test(osText) ? 'linux' : 'other';
  let arch = /\barm|aarch64/i.test(osText) ? 'aarch64' : 'x86_64';
  let firmware = /vmw:key="firmware"\s+vmw:value="efi"|vmw:value="efi"\s+vmw:key="firmware"|<Firmware\b[^>]*type="EFI/i.test(body) ? 'uefi' : 'bios';
  let tpm = false;
  let cloudInit = false;
  let winVersion = WIN_NAMES.find(([, re]) => re.test(osText))?.[0] || null;
  if (vmm) {
    os = ['linux', 'windows', 'other'].includes(attr(vmm, 'os')) ? attr(vmm, 'os') : os;
    arch = attr(vmm, 'arch') === 'aarch64' ? 'aarch64' : attr(vmm, 'arch') === 'x86_64' ? 'x86_64' : arch;
    firmware = attr(vmm, 'firmware') === 'uefi' ? 'uefi' : firmware;
    tpm = attr(vmm, 'tpm') === 'true';
    cloudInit = os === 'linux' && attr(vmm, 'cloudInit') !== 'false'; // an older StackMini didn't say
    winVersion = WIN_NAMES.find(([v]) => v === attr(vmm, 'winVersion'))?.[0] || null;
  }
  if (arch === 'aarch64') firmware = 'uefi';
  if (os !== 'windows' || arch !== 'x86_64') winVersion = null;
  const notes = (body.match(/<(?:\w+:)?Annotation>([\s\S]*?)<\/(?:\w+:)?Annotation>/) || [])[1] || '';
  return { name: name.trim().slice(0, 64), os, ...(winVersion ? { winVersion } : {}), arch, firmware, tpm, ...(cloudInit ? { cloudInit } : {}), cpus, memoryMB, disks, notes: unxml(notes).trim() };
}

// ---------- import ----------
function readOva(file) {
  const index = readTarIndex(file);
  const ovfEntry = index.find((e) => /\.ovf$/i.test(e.name));
  if (!ovfEntry) throw bad("This file isn't an OVF appliance (no .ovf descriptor inside)");
  if (ovfEntry.size > MAX_OVF_BYTES) throw bad('The .ovf descriptor is too large');
  const buf = Buffer.alloc(ovfEntry.size);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, ovfEntry.size, ovfEntry.offset); } finally { fs.closeSync(fd); }
  const ovf = parseOvf(buf.toString('utf8'));
  const dir = path.posix.dirname(ovfEntry.name);
  for (const d of ovf.disks) {
    // VMware writes the name as part of an address: My%20VM-disk1.vmdk is the file "My VM-disk1.vmdk"
    let plain = d.href;
    try { plain = decodeURIComponent(d.href); } catch { /* a % of its own */ }
    const find = (href) => index.find((x) => x.name === (dir === '.' ? href : `${dir}/${href}`) || x.name === href) || index.find((x) => path.posix.basename(x.name) === path.posix.basename(href));
    const e = find(d.href) || find(plain);
    if (!e) throw bad(`The appliance names a disk (${d.href}) that isn't inside the .ova`);
    d.entry = e;
  }
  if (!ovf.disks.length) throw bad('This appliance has no disks');
  if (ovf.disks.length > 9) throw bad('StackMini supports up to 9 disks per VM');
  return ovf;
}

/** What importing this .ova from the image library would create. */
export function inspect(name) {
  const file = libraryPath(name);
  if (!fs.existsSync(file)) throw bad(`${name} not found`, 404);
  if (!/\.ova$/i.test(name)) throw bad('Pick an .ova file');
  const ovf = readOva(file);
  return { ...ovf, disks: ovf.disks.map((d) => ({ file: d.href, sizeGB: Math.max(1, Math.ceil(d.capacity / 1024 ** 3)) })) };
}

const FORMATS = { vmdk: 'vmdk', vhd: 'vpc', vhdx: 'vhdx', qcow2: 'qcow2', vdi: 'vdi', img: 'raw', raw: 'raw' };

/**
 * Create VM `id`'s disks from an .ova in the image library. disk.qcow2 is the first disk,
 * disk-d1.qcow2… the others. Returns { bootSizeGB, disks: [{ id, sizeGB }] }.
 */
export async function importDisks(id, name, { location = null, vmName = null } = {}) {
  const file = libraryPath(name);
  if (!fs.existsSync(file)) throw bad(`${name} not found`, 404);
  const ovf = readOva(file);
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
  ensureVmDir(id, { location, name: vmName });
  const p = paths(id);
  const made = [];
  try {
    for (const [i, d] of ovf.disks.entries()) {
      const ext = (d.href.match(/\.(\w+)$/) || [])[1]?.toLowerCase();
      const fmt = FORMATS[ext];
      if (!fmt) throw bad(`Disks of type .${ext || '?'} can't be imported`);
      const dest = i === 0 ? p.disk : extraDiskFile(id, `d${i}`);
      const tmp = `${dest}.tmp`;
      made.push(dest);
      let src;
      let unpacked = null;
      if (d.compression === 'gzip') {
        // rare: compressed disk files must be unpacked first
        unpacked = path.join(p.dir, `import-${i}.${ext}`);
        const zlib = await import('node:zlib');
        await pipeline(fs.createReadStream(file, { start: d.entry.offset, end: d.entry.offset + d.entry.size - 1 }), zlib.createGunzip(), roomStream(roomCheck(p.dir)), fs.createWriteStream(unpacked));
        src = [ '-f', fmt, unpacked ];
      } else {
        // read the disk in place inside the .ova
        src = [`json:${JSON.stringify({ driver: fmt, file: { driver: 'raw', offset: d.entry.offset, size: d.entry.size, file: { driver: 'file', filename: file } } })}`];
      }
      try {
        await checkImage(src.at(-1), { args: src.slice(0, -1), name: d.href });
        await convert(['-O', 'qcow2', ...src, tmp]);
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { force: true });
        if (unpacked) fs.rmSync(unpacked, { force: true });
      }
    }
    if (ovf.cloudInit) fs.writeFileSync(p.seed, buildCopySeed(id, macFor(id)));
  } catch (e) {
    removeVmDir(id);
    throw e;
  }
  const sizes = [];
  for (const f of made) sizes.push(Math.max(1, Math.ceil(JSON.parse((await run(img, ['info', '--output=json', f])).stdout)['virtual-size'] / 1024 ** 3)));
  return { ok: true, bootSizeGB: sizes[0], disks: sizes.slice(1).map((sizeGB, i) => ({ id: `d${i + 1}`, sizeGB })) };
}

// ---------- export ----------
const exporting = new Set();
const writing = new Set(); // the files being made: two VMs can have the same name
export const exportActive = (id) => exporting.has(id);

/** Export a shut-down VM as "<fileName>.ova" in the image library. */
export const exportOva = (id, spec, fileName) => withVm(id, 'being exported', () => writeOva(id, spec, fileName), { shared: true });

async function writeOva(id, spec, fileName) {
  if (status(id).running) throw bad('Shut the VM down before you export it', 409);
  if (!/^[\w.\-]{1,100}\.ova$/i.test(fileName || '')) throw bad('The file name must end in .ova and use letters, numbers, . _ -');
  const lib = isoDir();
  if (!fs.existsSync(lib)) throw bad(`The image library folder ${lib} isn't available`, 409);
  const out = path.join(lib, fileName);
  if (fs.existsSync(out)) throw bad(`${fileName} already exists in the image library`, 409);
  if (exporting.has(id)) throw bad('This VM is already being exported', 409);
  if (writing.has(fileName.toLowerCase())) throw bad(`Another VM is being exported to ${fileName} right now. Choose another file name.`, 409);
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found');
  exporting.add(id);
  writing.add(fileName.toLowerCase());
  const base = fileName.replace(/\.ova$/i, '');
  const inside = base.slice(0, 80); // a tar has room for 100 characters
  const work = path.join(lib, `.${base}.export`);
  const part = path.join(lib, `.${fileName}.part`);
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work);
  try {
    const disks = [];
    for (const [i, d] of allDisks(id).entries()) {
      const href = `${inside}-disk${i + 1}.vmdk`;
      const f = path.join(work, href);
      // an encrypted VM (unlocked) is exported decrypted: .ova files have no encryption
      await crypt.withKey(id, (k) => convert([...(k ? k.objects : []), '-O', 'vmdk', '-o', 'subformat=streamOptimized', ...crypt.imgArgs(k, d.file), f]));
      const capacity = JSON.parse((await run(img, ['info', '-U', '--output=json', d.file])).stdout)['virtual-size'];
      disks.push({ href, file: f, size: fs.statSync(f).size, capacity });
    }
    const ovf = Buffer.from(buildOvf(spec, disks));
    await writeTar(part, [{ name: `${inside}.ovf`, data: ovf }, ...disks.map((d) => ({ name: d.href, file: d.file }))]);
    fs.renameSync(part, out);
    return { ok: true, name: fileName, size: fs.statSync(out).size };
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    exporting.delete(id);
    writing.delete(fileName.toLowerCase());
  }
}
