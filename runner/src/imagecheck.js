// A disk image can name other files: a qcow2's backing file or data file, a VMDK's extents. QEMU
// follows those names wherever they point, so an image someone sent you could pull a file of
// yours from the Mac into the VM's disk. Before an image is read, check that everything it names
// is next to it in the image library (a VMDK that comes in several files is fine).
import fs from 'node:fs';
import path from 'node:path';
import { which, run } from './util.js';

const refused = (image, other) => Object.assign(new Error(`${image} isn't a complete disk image: it reads part of its data from another file (${other}). For safety StackMini only uses images whose files are all in the image library.`), { status: 400 });

/** The pieces a VMDK in several files consists of. */
function piecesOf(info, source) {
  return (info.children
    ? info.children.filter((c) => /^extents\./.test(c.name)).map((c) => c.info?.filename)
    : (info['format-specific']?.data?.extents || []).map((x) => x.filename).filter((f) => f !== source)).filter(Boolean);
}

/** The other files an image reads, from `qemu-img info --output=json`. */
export function filesNamedBy(info, source) {
  return [info['full-backing-filename'] || info['backing-filename'], info['format-specific']?.data?.['data-file'], ...piecesOf(info, source)].filter(Boolean);
}

/**
 * Throws when an image names a file outside `folder` (null: when it names any file at all).
 * `source` is what qemu-img is given: a path, or a "json:" description. Returns what qemu-img says about it.
 */
export async function checkImage(source, { args = [], folder = null, name = path.basename(source), depth = 0 } = {}) {
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', ...args, source]);
  const info = JSON.parse(stdout);
  const pieces = new Set(piecesOf(info, source));
  for (const other of filesNamedBy(info, source)) {
    if (!folder || depth > 8 || /^[a-z][\w+.-]*:/i.test(other)) throw refused(name, other);
    const file = path.resolve(path.dirname(source), other);
    let real;
    try { real = fs.realpathSync(file); } catch { throw refused(name, other); }
    if (path.dirname(real) !== fs.realpathSync(folder)) throw refused(name, other);
    // A piece of a VMDK is no image of its own: QEMU reads it as plain data, lists every file it opened
    // for the whole disk above, and can't open a sparse piece by itself.
    if (pieces.has(other)) continue;
    await checkImage(real, { folder, name, depth: depth + 1 });
  }
  return info;
}

/** Throws when a disk image can't be one: an empty file, or a web page or cut-off download saved as .qcow2 (QEMU would take its bytes for a raw disk). */
export function checkIsImage(info, name) {
  const ext = /\.(qcow2|vmdk|vdi|vhdx)$/i.exec(name)?.[1];
  const why = !info['virtual-size'] ? 'is empty' : ext && info.format === 'raw' && !/-flat\.vmdk$/i.test(name) ? `isn't a .${ext} disk image inside` : null;
  if (why) throw Object.assign(new Error(`${name} ${why}. Its download may have gone wrong: get it again.`), { status: 400 });
}

const QCOW2_MAGIC = 0x514649fb; // "QFI\xfb"
const EXTERNAL_DATA = 4; // the bit in a version 3 header that says the data is in another file

/**
 * For a disk out of a backup: throws unless `file` is a qcow2 image that names no other file.
 * StackMini's own backups are always complete, so one that isn't was changed by someone.
 */
export function checkBackupDisk(file, name = path.basename(file)) {
  const h = Buffer.alloc(80);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, h, 0, h.length, 0); } finally { fs.closeSync(fd); }
  const bad = (why) => Object.assign(new Error(`${name} in this backup ${why}, so it wasn't restored`), { status: 400 });
  if (h.readUInt32BE(0) !== QCOW2_MAGIC) throw bad("isn't a StackMini disk");
  if (h.readBigUInt64BE(8) !== 0n || h.readUInt32BE(16) !== 0) throw bad('reads part of its data from another file');
  if (h.readUInt32BE(4) >= 3 && h.readUInt32BE(76) & EXTERNAL_DATA) throw bad('keeps its data in another file');
}
