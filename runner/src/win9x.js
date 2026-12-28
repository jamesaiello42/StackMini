// Imported Windows 98 disks: let Windows set up its new hardware by itself.
//
// A Windows 98 disk that comes from another PC (or VirtualBox) meets all-new hardware here, and asks
// about every device with a wizard of its own. Windows Setup never asks: on its last restarts it
// installs everything it finds. Windows is in that phase while bit 0 of SetupFlags is set in the
// registry (HKLM\Software\Microsoft\Windows\CurrentVersion), and Setup clears it when it's done.
// So on import we set that one bit in WINDOWS\SYSTEM.DAT, in the VM's own copy of the disk. The
// disk image in the library is only read.
//
// Only the exact value a finished Windows 98 has is changed. Anything unexpected (another Windows,
// another folder, no FAT partition) leaves the disk as it is, and Windows shows its wizards.

const SECTOR = 512;
const DONE = 0x0508; // SetupFlags of a finished Windows 98 installation
const MAX_REGISTRY = 32 * 1024 * 1024;
// a registry value: name length 10, data length 4, name, data (a binary or DWORD value)
const RECORD = Buffer.concat([Buffer.from([10, 0, 4, 0]), Buffer.from('SetupFlags', 'latin1'), Buffer.from([DONE & 0xff, DONE >> 8, 0, 0])]);
const FLAG_AT = RECORD.length - 4;

/** The first partition whose 16-byte entry in the partition table is wanted, with where it starts and its boot sector. Or null. */
async function firstPartition(read, wanted) {
  const mbr = await read(0, SECTOR);
  if (mbr.length < SECTOR || mbr.readUInt16LE(510) !== 0xaa55) return null;
  const entry = [0, 1, 2, 3].map((i) => mbr.subarray(446 + i * 16, 462 + i * 16)).find(wanted);
  if (!entry) return null;
  const start = entry.readUInt32LE(8) * SECTOR;
  const boot = await read(start, SECTOR);
  if (boot.length < SECTOR || boot.readUInt16LE(510) !== 0xaa55 || boot.readUInt16LE(11) !== SECTOR) return null;
  return { entry, start, boot };
}

/** The FAT16 or FAT32 file system in the disk's first FAT partition, or null. read(offset, length) → Buffer */
async function openFat(read) {
  const part = await firstPartition(read, (e) => [0x04, 0x06, 0x0b, 0x0c, 0x0e].includes(e[4]));
  if (!part) return null;
  const { start, boot: b } = part;
  const perCluster = b[13];
  const fats = b[16];
  const rootEntries = b.readUInt16LE(17);
  const fatSectors = b.readUInt16LE(22) || b.readUInt32LE(36);
  const sectors = b.readUInt16LE(19) || b.readUInt32LE(32);
  if (!perCluster || (perCluster & (perCluster - 1)) || !fats || !fatSectors) return null;
  const fatAt = start + b.readUInt16LE(14) * SECTOR;
  const rootAt = fatAt + fats * fatSectors * SECTOR;
  const rootSize = rootEntries * 32;
  const dataAt = rootAt + Math.ceil(rootSize / SECTOR) * SECTOR;
  const clusters = Math.floor((sectors - (dataAt - start) / SECTOR) / perCluster);
  if (clusters < 4085) return null; // FAT12
  const bits = clusters < 65525 ? 16 : 32;
  const size = perCluster * SECTOR;
  const cache = new Map(); // sectors of the FAT
  const next = async (cluster) => {
    const at = cluster * (bits / 8);
    const sector = Math.floor(at / SECTOR);
    if (!cache.has(sector)) cache.set(sector, await read(fatAt + sector * SECTOR, SECTOR));
    const s = cache.get(sector);
    return bits === 16 ? s.readUInt16LE(at % SECTOR) : s.readUInt32LE(at % SECTOR) & 0x0fffffff;
  };
  /** A file's or folder's place on the disk, in pieces: [{ at, length }] */
  const extents = async (first, limit) => {
    const out = [];
    let total = 0;
    for (let c = first; c >= 2 && c < clusters + 2 && total < limit; c = await next(c)) {
      const at = dataAt + (c - 2) * size;
      const last = out.at(-1);
      if (last && last.at + last.length === at) last.length += size;
      else out.push({ at, length: size });
      total += size;
    }
    return out;
  };
  const load = async (pieces) => {
    const parts = [];
    for (const e of pieces) parts.push(await read(e.at, e.length));
    return Buffer.concat(parts);
  };
  const root = bits === 16 ? [{ at: rootAt, length: rootSize }] : await extents(b.readUInt32LE(44), 1024 * 1024);
  return { extents, load, root };
}

/**
 * The heads and sectors per track a FAT disk was set up with: { heads, sectors }, or null.
 *
 * Windows 95's startup code asks the BIOS for sectors by cylinder, head and sector, counted the way
 * the BIOS did when the disk was made. The BIOS picks the number of heads by the disk's size: 128 at
 * 2 GB, 255 at 8 GB. Enlarging a disk on import changes it, and the PC then hangs at "Booting from
 * Hard Disk...". Only an answer that the partition table and the boot sector agree on counts.
 */
export async function diskGeometry(read) {
  const part = await firstPartition(read, (e) => e[0] === 0x80 && [0x01, 0x04, 0x06, 0x0b, 0x0c, 0x0e].includes(e[4]));
  if (!part) return null;
  const { entry, boot } = part;
  const sectors = boot.readUInt16LE(24);
  const heads = boot.readUInt16LE(26);
  if (sectors < 1 || sectors > 63 || heads < 1 || heads > 255) return null;
  // the partition ends on the last head and sector of a cylinder
  return entry[5] === heads - 1 && (entry[6] & 63) === sectors ? { heads, sectors } : null;
}

/** The entry with this 8.3 name ('SYSTEM  DAT') in a folder's data. */
function findEntry(dir, name) {
  for (let i = 0; i + 32 <= dir.length && dir[i] !== 0; i += 32) {
    if (dir[i] === 0xe5 || (dir[i + 11] & 0x08)) continue; // deleted, a long name or the disk's label
    if (dir.toString('latin1', i, i + 11) !== name) continue;
    return { folder: !!(dir[i + 11] & 0x10), cluster: dir.readUInt16LE(i + 20) * 65536 + dir.readUInt16LE(i + 26), size: dir.readUInt32LE(i + 28) };
  }
  return null;
}

/**
 * Is Windows 95 on this disk? Windows 98 and Me write their version in C:\MSDOS.SYS, and 95 has the
 * same file without it.
 */
export async function isWindows95(read) {
  const fat = await openFat(read);
  if (!fat) return false;
  const file = findEntry(await fat.load(fat.root), 'MSDOS   SYS');
  if (!file || file.folder || !file.size || file.size > 65536) return false;
  const text = (await fat.load(await fat.extents(file.cluster, file.size))).toString('latin1', 0, file.size);
  return /^\[Paths\]/im.test(text) && !/^WinVer=/im.test(text);
}

/**
 * Where to write on the disk so that Windows 98 sets up its hardware by itself: [{ at, byte }].
 * Empty when this isn't a finished Windows 98 installation in C:\WINDOWS.
 */
export async function hardwareSetupPatch(read) {
  const fat = await openFat(read);
  if (!fat) return [];
  const windows = findEntry(await fat.load(fat.root), 'WINDOWS    ');
  if (!windows?.folder) return [];
  const file = findEntry(await fat.load(await fat.extents(windows.cluster, 4 * 1024 * 1024)), 'SYSTEM  DAT');
  if (!file || file.folder || file.size > MAX_REGISTRY) return [];
  const pieces = await fat.extents(file.cluster, file.size);
  const data = (await fat.load(pieces)).subarray(0, file.size);
  if (data.length !== file.size || data.toString('latin1', 0, 4) !== 'CREG') return [];
  const onDisk = (offset) => {
    let left = offset;
    for (const e of pieces) {
      if (left < e.length) return e.at + left;
      left -= e.length;
    }
    throw new Error('offset outside the file');
  };
  const out = [];
  for (let i = data.indexOf(RECORD); i >= 0; i = data.indexOf(RECORD, i + 1)) out.push({ at: onDisk(i + FLAG_AT), byte: (DONE & 0xff) | 1 });
  return out;
}
