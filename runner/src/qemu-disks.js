// A QEMU VM's disks: create, resize, add, remove, compact, clone.
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { which, run, dataPath, err } from './util.js';
import { buildSeed, buildCopySeed } from './cloudinit.js';
import { macFor } from './network.js';
import { identity } from './disguise.js';
import { ensureVmDir, createVmDir, removeVmDir, vmLocation } from './storage.js';
import { saveUnattend, legacyWindows } from './windrivers.js';
import { hardwareSetupPatch, diskGeometry, isWindows95 } from './win9x.js';
import { withVm } from './vmlock.js';
import { lastPlaces, notePlaces } from './cardplace.js';
import { checkImage, checkIsImage } from './imagecheck.js';
import { onDisk } from './durable.js';
import { convert, roomCheck } from './imgconvert.js';
import { PARKED_VARS } from './qemu-firmware.js';
import { paths, DISK_ID_RE, extraDiskFile, allDisks, requireStopped, err409 } from './qemu-paths.js';

/**
 * Makes the disk `file` from an image (a cloud image, or a qcow2, vmdk, vdi, vhdx or raw disk) and
 * grows it to sizeGB. `finish` changes the new disk before it gets its name.
 */
async function diskFromImage(k, src, file, sizeGB, finish = async () => {}) {
  checkIsImage(await checkImage(src, { folder: path.dirname(src) }), path.basename(src));
  const ko = k ? k.objects : [];
  const tmp = file + '.tmp';
  try {
    await convert([...ko, '-O', 'qcow2', ...(k ? k.create : []), src, tmp]);
    if (sizeGB * 1024 ** 3 > await virtualSize(tmp)) await run(which('qemu-img'), ['resize', ...ko, ...crypt.imgArgs(k, tmp), `${sizeGB}G`]);
    await finish(tmp);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** A VM that was used before and whose disk file is gone must not go on with a new, empty one: that looks like lost data, and hides that the file can be put back. */
function refuseIfDiskIsGone(p, file) {
  if (fs.existsSync(file) || !(fs.existsSync(path.join(p.dir, 'last-command.txt')) || fs.existsSync(p.vars))) return;
  throw err409(`This VM's disk is missing: ${path.basename(file)} isn't in its folder any more (${fs.realpathSync(p.dir)}). Put the file back there, or restore a backup as a new VM.`);
}

/** Create the VM's directory and disk image (idempotent). */
export async function prepare(spec, { regenerateSeed = false } = {}) {
  const p = paths(spec.id);
  ensureVmDir(spec.id, { location: spec.location || null, name: spec.name });
  const img = which('qemu-img');
  if (!img) throw new Error('qemu-img not found. Install QEMU (brew install qemu).');
  const size = Math.max(1, Math.min(4096, parseInt(spec.diskGB, 10) || 32));
  for (const f of [p.disk, ...(spec.disks || []).filter((d) => DISK_ID_RE.test(d.id)).map((d) => extraDiskFile(spec.id, d.id))]) refuseIfDiskIsGone(p, f);
  await crypt.withKey(spec.id, async (k) => {
  const ko = k ? k.objects : [];
  const kc = k ? k.create : [];
  if (!fs.existsSync(p.disk)) {
    if (spec.sourceImage) {
      // import a cloud image / existing disk (qcow2, vmdk, vdi, vhdx, raw…) as this VM's own disk
      const src = dataPath(spec.sourceImage);
      if (!fs.existsSync(src)) throw new Error(`Image not found: ${path.basename(src)}`);
      await diskFromImage(k, src, p.disk, size, async (tmp) => {
        if (legacyWindows(spec) === '9x') await prepareWindows98(src, tmp, k);
      });
    } else {
      await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, p.disk, `${size}G`]);
    }
  }
  for (const d of spec.disks || []) {
    if (!DISK_ID_RE.test(d.id)) throw new Error(`bad disk id: ${d.id}`);
    const f = extraDiskFile(spec.id, d.id);
    if (!fs.existsSync(f)) await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, f, `${Math.max(1, Math.min(4096, parseInt(d.sizeGB, 10) || 16))}G`]);
  }
  });
  saveUnattend(spec, p.dir);
  if (spec.cloudInit && (regenerateSeed || !fs.existsSync(p.seed))) {
    fs.writeFileSync(p.seed, buildSeed(spec.cloudInit, { id: spec.id, hostname: spec.name, shares: spec.shares, copyMac: regenerateSeed ? macFor(spec.id) : null }));
  }
  return { ok: true };
}

/**
 * Make an imported Windows 98 set up its new hardware by itself (win9x.js). Reads the source image,
 * writes only to the VM's own new disk. The import goes on without it if anything is in the way.
 */
async function prepareWindows98(src, disk, k) {
  const io = which('qemu-io');
  if (!io) return;
  const dir = fs.mkdtempSync(path.join(path.dirname(disk), 'win98-'));
  const piece = path.join(dir, 'piece');
  const read = async (at, length) => {
    // whole 512-byte blocks: qemu-img dd counts in them, and everything read here starts on one
    await run(which('qemu-img'), ['dd', '-O', 'raw', 'bs=512', `skip=${at / 512}`, `count=${at / 512 + Math.ceil(length / 512)}`, `if=${src}`, `of=${piece}`]);
    return fs.readFileSync(piece).subarray(0, length);
  };
  try {
    const patch = await hardwareSetupPatch(read);
    if (!patch.length) return;
    const target = k ? [...k.objects, ...crypt.imgArgs(k, disk)] : ['-f', 'qcow2', disk];
    await run(io, [...patch.flatMap(({ at, byte }) => ['-c', `write -q -P ${byte} ${at} 1`]), ...target]);
  } catch (e) {
    console.error('Windows 98 will ask about its new hardware:', e.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What starting a stopped Windows 95, 98 or Me VM needs to know about its disk (win9x.js): how it counts
 * its sectors, as QEMU's disk options or '', and whether it has Windows 95.
 */
export async function oldWindowsDisk(id) {
  const out = { geometry: '', windows95: false };
  const io = which('qemu-io');
  const disk = paths(id).disk;
  if (!io || !fs.existsSync(disk)) return out;
  try {
    await crypt.withKey(id, async (k) => {
      const target = k ? [...k.objects, ...crypt.imgArgs(k, disk)] : ['-f', 'qcow2', disk];
      const read = async (at, length) => {
        const { stdout } = await run(io, ['-r', '-c', `read -v ${at} ${length}`, ...target]);
        const bytes = [...stdout.matchAll(/^[0-9a-f]{8,}:((?: +[0-9a-f]{2}){1,16}) /gm)].map((m) => m[1].replace(/ /g, ''));
        return Buffer.from(bytes.join(''), 'hex');
      };
      const g = await diskGeometry(read);
      const cylinders = g ? Math.min(1024, Math.floor((await virtualSize(disk, false, k)) / 512 / (g.heads * g.sectors))) : 0;
      if (cylinders) out.geometry = `,lcyls=${cylinders},lheads=${g.heads},lsecs=${g.sectors}`;
      out.windows95 = await isWindows95(read);
    });
  } catch (e) {
    console.error("Couldn't read the old Windows disk:", e.message);
  }
  return out;
}

async function virtualSize(file, force = false, k = null) {
  const { stdout } = await run(which('qemu-img'), ['info', ...(force ? ['-U'] : []), '--output=json', ...(k ? k.objects : []), ...crypt.imgArgs(k, file)]);
  return JSON.parse(stdout)['virtual-size'];
}

/** Every disk's size in GB: { boot, d1, … }. Works while the VM runs or is locked. */
export async function diskSizes(id) {
  const out = {};
  for (const d of allDisks(id)) out[d.diskId || 'boot'] = Math.max(1, Math.ceil((await virtualSize(d.file, true)) / 1024 ** 3));
  return out;
}

export async function resizeDisk(id, diskGB, diskId = null) {
  requireStopped(id, 'resize its disk');
  const file = diskId ? extraDiskFile(id, checkDiskId(diskId)) : paths(id).disk;
  if (!fs.existsSync(file)) throw err(404, 'No such disk');
  await crypt.withKey(id, (k) => run(which('qemu-img'), ['resize', ...(k ? k.objects : []), ...crypt.imgArgs(k, file), `${parseInt(diskGB, 10)}G`]));
}

function checkDiskId(diskId) {
  if (!DISK_ID_RE.test(diskId || '')) throw err(400, 'bad disk id');
  return diskId;
}

/** Add an extra disk: a new empty one, or a copy of an image from the data folder. */
export async function addDisk(id, { diskId, sizeGB, source } = {}) {
  requireStopped(id, 'add a disk');
  const file = extraDiskFile(id, checkDiskId(diskId));
  if (fs.existsSync(file)) throw err409('That disk already exists');
  ensureVmDir(id);
  const img = which('qemu-img');
  const size = Math.max(1, Math.min(4096, parseInt(sizeGB, 10) || 16));
  await crypt.withKey(id, async (k) => {
    const ko = k ? k.objects : [];
    const kc = k ? k.create : [];
    if (source) {
      const src = dataPath(source);
      if (!fs.existsSync(src)) throw err(404, `Image not found: ${path.basename(src)}`);
      await diskFromImage(k, src, file, size);
    } else {
      // half a disk would keep this place taken for good
      await run(img, ['create', '-f', 'qcow2', ...ko, ...kc, file, `${size}G`]).catch((e) => { fs.rmSync(file, { force: true }); throw e; });
    }
  });
  return { ok: true, sizeGB: Math.ceil((await virtualSize(file)) / 1024 ** 3) };
}

export async function removeDisk(id, diskId) {
  requireStopped(id, 'remove a disk');
  fs.rmSync(extraDiskFile(id, checkDiskId(diskId)), { force: true });
  return { ok: true };
}

export async function diskSnapshots(file) {
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', file]);
  return (JSON.parse(stdout).snapshots || []).map((x) => x.name);
}

// ---------- compact: give back the space of deleted files ----------
/** Rewrite each disk without its unused blocks. Disks with snapshots are skipped (they'd lose them). */
export async function compact(id) {
  requireStopped(id, 'compact its disks');
  return crypt.withKey(id, (k) => compactWith(id, k));
}

async function compactWith(id, k) {
  const img = which('qemu-img');
  const ko = k ? k.objects : [];
  const out = [];
  for (const d of allDisks(id)) {
    const before = fs.statSync(d.file).size;
    const info = JSON.parse((await run(img, ['info', '--output=json', d.file])).stdout);
    if ((info.snapshots || []).length) { out.push({ disk: d.diskId || 'boot', skipped: 'has snapshots', before, after: before }); continue; }
    const tmp = `${d.file}.compact`;
    const backing = info['backing-filename'];
    try {
      // it's often used because the drive is nearly full, so it may go further than other copies
      await convert([...ko, '-O', 'qcow2', ...(k ? k.create : []), ...(backing ? ['-B', backing, '-F', info['backing-filename-format'] || 'qcow2'] : []), ...crypt.imgArgs(k, d.file), tmp], { room: roomCheck(path.dirname(tmp), { keepFree: 512 * 1024 ** 2 }) });
      await onDisk(tmp);
      fs.chmodSync(tmp, fs.statSync(d.file).mode & 0o777);
      fs.renameSync(tmp, d.file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    out.push({ disk: d.diskId || 'boot', before, after: fs.statSync(d.file).size });
  }
  const saved = out.reduce((t, x) => t + Math.max(0, x.before - x.after), 0);
  return { ok: true, disks: out, savedBytes: saved };
}

// ---------- clone ----------
/** The source is only read, but it mustn't start or change until its disks are copied. */
export const clone = (id, spec, opts) => withVm(id, 'being cloned', () => cloneFrom(id, spec, opts), { shared: true });

/** A copy may be asked for with a bigger boot disk than the template's. k: its key, when it's encrypted. */
async function growTo(file, diskGB, k = null) {
  const gb = parseInt(diskGB, 10) || 0;
  if (gb * 1024 ** 3 > await virtualSize(file)) await run(which('qemu-img'), ['resize', ...(k ? k.objects : []), ...crypt.imgArgs(k, file), `${gb}G`]);
}

async function cloneFrom(id, spec, { linked = false } = {}) {
  requireStopped(id, 'clone it', { allowSuspended: true });
  const src = paths(id);
  const dst = paths(spec.id);
  const encrypted = crypt.isEncrypted(id);
  if (encrypted && linked) throw err409("Encrypted VMs can't have linked clones. Make a full clone instead.");
  const password = encrypted ? crypt.passwordFor(id) : null; // 423 when locked, before anything is made
  createVmDir(spec.id, { location: spec.location || null, name: spec.name });
  // The template's disk, as the clone's disk names it: relative while both are in the data
  // folder (so the whole data folder can move), absolute through <data>/vms otherwise.
  const plain = !vmLocation(id).external && !vmLocation(spec.id).external;
  const base = (f) => (plain ? `../${id}/${f}` : path.join(src.dir, f));
  try {
    if (linked) {
      // linked clone: a thin overlay on top of the template's (read-only) disk; instant and tiny
      await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base('disk.qcow2'), dst.disk]);
      await growTo(dst.disk, spec.diskGB);
      for (const d of allDisks(id).filter((x) => x.diskId)) {
        await run(which('qemu-img'), ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base(`disk-${d.diskId}.qcow2`), extraDiskFile(spec.id, d.diskId)]);
      }
    } else {
      // convert (not cp) gives an independent, compacted disk without the source's snapshots
      // an encrypted VM's clone is encrypted with the same password
      await crypt.withKey(id, async (k) => {
        for (const d of allDisks(id)) {
          await convert([...(k ? k.objects : []), '-O', 'qcow2', ...(k ? k.create : []), ...crypt.imgArgs(k, d.file), d.diskId ? extraDiskFile(spec.id, d.diskId) : dst.disk]);
        }
        await growTo(dst.disk, spec.diskGB, k);
      });
      if (encrypted) {
        crypt.markEncrypted(spec.id, true);
        crypt.remember(spec.id, password);
      }
    }
    if (fs.existsSync(src.vars)) fs.copyFileSync(src.vars, dst.vars);
    // without the keys in it, Windows asks for the BitLocker recovery key and forgets the PIN
    if (fs.existsSync(src.tpmDir)) fs.cpSync(src.tpmDir, dst.tpmDir, { recursive: true, filter: (f) => !/\.(sock|pid|lock)$/.test(f) });
    for (const f of ['efi-firmware.txt', ...PARKED_VARS]) {
      if (fs.existsSync(path.join(src.dir, f))) fs.copyFileSync(path.join(src.dir, f), path.join(dst.dir, f));
    }
    notePlaces(dst.dir, lastPlaces(src.dir));
    const padded = path.join(src.dir, 'efi-code.fd');
    if (fs.existsSync(padded)) fs.copyFileSync(padded, path.join(dst.dir, 'efi-code.fd'));
    // a new cloud-init instance-id: the clone makes new SSH host keys and gets its own host name
    await prepare(spec, { regenerateSeed: true });
    if (!spec.cloudInit && fs.existsSync(src.seed)) { // the source was imported, or this is for a file check
      if (spec.looksLike) fs.copyFileSync(src.seed, dst.seed); // it wakes with this disc in its memory
      else if (!spec.disguise) fs.writeFileSync(dst.seed, buildCopySeed(spec.id, macFor(spec.id)));
      else if (spec.network?.mode !== 'none') fs.writeFileSync(dst.seed, buildCopySeed(spec.id, identity(spec).mac));
    }
  } catch (e) {
    removeVmDir(spec.id);
    throw e;
  }
  return { ok: true };
}

export function diskUsage(id) {
  let total = 0;
  for (const d of allDisks(id)) {
    try {
      const st = fs.statSync(d.file);
      total += st.blocks ? st.blocks * 512 : st.size;
    } catch {}
  }
  return total;
}

// ---------- templates: the base disk becomes read-only so linked clones stay valid ----------
export async function setTemplate(id, on) {
  requireStopped(id, on ? 'turn it into a template' : 'convert it back');
  if (on && crypt.isEncrypted(id)) throw err409("Encrypted VMs can't be templates (linked clones would need the template's password). Remove the encryption first.");
  for (const d of allDisks(id)) fs.chmodSync(d.file, on ? 0o444 : 0o644);
  return { ok: true };
}
