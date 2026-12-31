// Storage locations: which folder VMs are created in, which folder holds the image library
// (ISO downloads and uploads), and moving a VM to another folder or drive.
//
// Every VM has an entry at <data>/vms/<id>. For VMs in the default place that's the VM's folder;
// for VMs elsewhere (an external drive, another folder) it's a symlink to "<folder>/<name>-<id>".
// Everything else in the runner keeps using <data>/vms/<id>, so it works the same either way.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULT_VMS_DIR, DEFAULT_ISO_DIR, LIBRARY_RE, readStorage, writeStorage, isoDir, vmsDir, vmDir, run, which, bad } from './util.js';
import { onDisk } from './durable.js';

const MARKER = 'vm-manager-vm.json';
const SYSTEM_DIRS = ['/System', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/dev', '/proc', '/sys', '/boot', '/var/run', '/private/var/run'];
/** Is this path the folder itself, or somewhere in it? */
export const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

/** Free space of the drive a folder is on, in bytes (null if unknown). */
export function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/**
 * A folder StackMini may store VMs or images in. It's created if its parent exists (so an
 * unplugged drive gives a clear error instead of a folder on the Mac's own disk).
 * Returns { path (real path), freeBytes }.
 */
export function checkFolder(p, { what = 'Folder' } = {}) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.split(/[\\/]/).includes('..') || /[\u0000-\u001f]/.test(p) || p.length > 1024) {
    throw bad(`${what} must be an absolute path, e.g. /Volumes/External/VMs`);
  }
  p = path.resolve(p);
  if (!fs.existsSync(p)) {
    const parent = path.dirname(p);
    if (!fs.existsSync(parent)) throw bad(`${parent} doesn't exist. If it's on an external drive, connect the drive first.`);
    try {
      fs.mkdirSync(p);
    } catch (e) {
      throw bad(`Couldn't create ${p}: ${e.code === 'EACCES' || e.code === 'EPERM' ? 'permission denied' : e.message}`);
    }
  }
  const r = real(p);
  if (!r || !fs.statSync(r).isDirectory()) throw bad(`${p} is not a folder`);
  if (r === '/' || SYSTEM_DIRS.some((d) => inside(r, d))) throw bad(`${p} is a system folder; pick a folder of your own`);
  // VM folders themselves (and the VM entries in the data folder) can't hold other things
  const vmsReal = real(DEFAULT_VMS_DIR);
  if (vmsReal && inside(r, vmsReal) && r !== vmsReal) throw bad(`${p} is inside a VM's folder`);
  if (fs.existsSync(path.join(r, MARKER))) throw bad(`${p} is a VM's folder`);
  const probe = path.join(r, `.vmm-write-test-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
  } catch (e) {
    throw bad(`Can't write to ${p}: ${e.code === 'EROFS' ? 'the drive is read-only' : e.code === 'EACCES' || e.code === 'EPERM' ? 'permission denied (on a Mac, allow the runner in System Settings → Privacy & Security → Files and Folders or Full Disk Access)' : e.message}`);
  }
  return { path: r, freeBytes: freeBytes(r) };
}

export function storageInfo() {
  const s = readStorage();
  const vms = vmsDir(), isos = isoDir();
  return {
    dataDir: DATA_DIR,
    vmsDir: vms, isoDir: isos,
    defaults: { vmsDir: DEFAULT_VMS_DIR, isoDir: DEFAULT_ISO_DIR },
    custom: { vmsDir: !!s.vmsDir, isoDir: !!s.isoDir },
    available: { vmsDir: fs.existsSync(vms), isoDir: fs.existsSync(isos) },
    freeBytes: { vmsDir: freeBytes(vms), isoDir: freeBytes(isos) },
  };
}

let movingIsos = false;
export const libraryMoving = () => movingIsos;

/**
 * Change the default VM folder and/or the image library folder. With moveIsos, the library's
 * files move to the new folder (the folder in use doesn't change until they're all there).
 */
export async function setStorage({ vmsDir: newVms, isoDir: newIso, moveIsos = false } = {}, { busy = () => false } = {}) {
  const next = {};
  if (newVms !== undefined) {
    if (!newVms) next.vmsDir = null;
    else {
      const { path: p } = checkFolder(newVms, { what: 'VM folder' });
      next.vmsDir = real(DEFAULT_VMS_DIR) === p ? null : p;
    }
  }
  if (newIso !== undefined) {
    const target = newIso ? checkFolder(newIso, { what: 'Image library folder' }).path : (fs.mkdirSync(DEFAULT_ISO_DIR, { recursive: true }), real(DEFAULT_ISO_DIR));
    const from = real(isoDir());
    if (target !== from) {
      if (moveIsos && from) {
        if (busy()) throw bad('Wait for downloads and uploads to finish before moving the image library', 409);
        if (movingIsos) throw bad('The image library is already being moved', 409);
        movingIsos = true;
        try {
          await moveLibrary(from, target);
        } finally {
          movingIsos = false;
        }
      }
      next.isoDir = real(DEFAULT_ISO_DIR) === target ? null : target;
    }
  }
  writeStorage(next);
  return storageInfo();
}

async function moveLibrary(from, to) {
  const names = fs.readdirSync(from).filter((n) => LIBRARY_RE.test(n) && !n.startsWith('.')
    && fs.existsSync(path.join(from, n))); // a link to a drive that isn't connected stays where it is
  for (const n of names) if (fs.existsSync(path.join(to, n))) throw bad(`${n} is already in ${to}. Move or rename it first.`, 409);
  const need = names.reduce((t, n) => t + fs.statSync(path.join(from, n)).size, 0);
  const free = freeBytes(to);
  if (free != null && !sameDevice(from, to) && free < need) throw bad(`Not enough free space in ${to}: the library needs ${gb(need)}, ${gb(free)} is free`, 409);
  for (const n of names) await moveFile(path.join(from, n), path.join(to, n));
}

const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
function sameDevice(a, b) {
  try { return fs.statSync(a).dev === fs.statSync(b).dev; } catch { return false; }
}

/** rename, or copy + delete across drives (the copy goes to a temporary name first). */
async function moveFile(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.moving`);
  try {
    await fs.promises.copyFile(src, tmp);
    await onDisk(tmp);
    fs.renameSync(tmp, dst);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.rmSync(src, { force: true });
}

// ---------- VM folders ----------
/** "<name>-<id>", safe as a folder name on macOS, Linux and exFAT drives. */
export function folderName(name, id) {
  const n = String(name || '').replace(/[^\w .()-]+/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 48);
  return n ? `${n}-${id}` : id;
}

/**
 * Create a new VM's folder: in `location` if given, else in the default VM folder.
 * Returns the VM's entry path (<data>/vms/<id>).
 */
export function createVmDir(id, { location = null, name = null } = {}) {
  const link = vmDir(id);
  if (lexists(link)) throw bad('target exists', 409);
  fs.mkdirSync(DEFAULT_VMS_DIR, { recursive: true });
  let base;
  if (location) base = checkFolder(location, { what: 'VM location' }).path;
  else {
    base = vmsDir();
    if (base !== DEFAULT_VMS_DIR && !fs.existsSync(base)) {
      throw bad(`The VM folder ${base} isn't available. Connect its drive, or change the VM folder in Settings.`, 409);
    }
    base = real(base) || base;
  }
  if (base === real(DEFAULT_VMS_DIR)) {
    fs.mkdirSync(link);
  } else {
    const target = path.join(base, folderName(name, id));
    if (lexists(target)) throw bad(`${target} already exists`, 409);
    fs.mkdirSync(target);
    fs.symlinkSync(target, link);
  }
  writeMarker(id, link);
  return link;
}

/** Create the VM's folder if it doesn't exist yet. */
export function ensureVmDir(id, opts) {
  const link = vmDir(id);
  if (lexists(link)) {
    if (!fs.existsSync(link)) throw bad(`This VM's folder (${fs.readlinkSync(link)}) isn't available. Is its drive connected?`, 409);
    return link;
  }
  return createVmDir(id, opts);
}

export function writeMarker(id, dir) {
  try { fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ id, note: 'This folder is a StackMini virtual machine.' }) + '\n'); } catch {}
}
export function markerId(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')).id; } catch { return null; }
}
export function lexists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

/** Delete a VM's folder, wherever it is. */
export function removeVmDir(id) {
  const link = vmDir(id);
  let st;
  try { st = fs.lstatSync(link); } catch { return; }
  if (st.isSymbolicLink()) {
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
    // only ever delete a folder that says it's this VM's
    if (fs.existsSync(target) && markerId(target) === id) fs.rmSync(target, { recursive: true, force: true });
    fs.unlinkSync(link);
  } else {
    fs.rmSync(link, { recursive: true, force: true });
  }
}

/** Where a VM's files are: { path, external, available }. */
export function vmLocation(id) {
  const link = vmDir(id);
  let st;
  try { st = fs.lstatSync(link); } catch { return null; }
  if (!st.isSymbolicLink()) return { path: link, folder: DEFAULT_VMS_DIR, external: false, available: true };
  const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
  return { path: target, folder: path.dirname(target), external: true, available: fs.existsSync(target) };
}

const WHOLE = 'move-complete'; // in the folder of a VM that is being moved, once nothing is missing from it

/**
 * A move that was cut off (the Mac restarted, for one) leaves <id>.new or a hidden ".moving" folder behind.
 * While the VM is still where it was, that copy is deleted. When the VM's entry is gone already and the copy
 * is whole, the move is finished. Returns what was done, or null.
 */
export function settleMove(id) {
  const link = vmDir(id);
  const newLink = `${link}.new`;
  const oldDir = `${link}.old`;
  let to = link;
  try { to = fs.readlinkSync(newLink); } catch { /* a move into the default folder, or none */ }
  if (to !== link && !path.basename(to).endsWith(id)) return null;
  if (!fs.existsSync(path.dirname(to))) return null; // its drive isn't connected: next time
  const staging = path.join(path.dirname(to), `.${path.basename(to)}.moving`);
  if (fs.existsSync(link)) {
    if (![newLink, staging, oldDir].some(lexists)) return null;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(newLink, { force: true });
    // the original, when only its deletion was cut off
    if (fs.lstatSync(link).isSymbolicLink() && markerId(link) === id) fs.rmSync(oldDir, { recursive: true, force: true });
    return 'cleaned up';
  }
  // an entry that leads nowhere can also be a VM on a drive that isn't connected
  if (lexists(link) && !fs.existsSync(path.dirname(path.resolve(path.dirname(link), fs.readlinkSync(link))))) return null;
  const whole = [staging, to].find((d) => markerId(d) === id && fs.existsSync(path.join(d, WHOLE)));
  if (!whole) return null;
  fs.rmSync(link, { force: true });
  if (whole !== to) fs.renameSync(staging, to);
  if (to !== link) fs.renameSync(newLink, link);
  fs.rmSync(path.join(to, WHOLE), { force: true });
  fs.rmSync(oldDir, { recursive: true, force: true });
  return 'finished';
}
/** settleMove() for every VM, when the runner starts: [[id, what was done]]. */
export function settleMoves() {
  let names = [];
  try { names = fs.readdirSync(DEFAULT_VMS_DIR); } catch { /* no VMs yet */ }
  const ids = new Set(names.map((n) => /^\.?([a-z0-9]{4,32})\.(new|old|moving)$/.exec(n)?.[1]).filter(Boolean));
  return [...ids].map((id) => [id, settleMove(id)]).filter(([, did]) => did);
}

/**
 * Move a (stopped) VM's files to another folder. Disks of linked clones keep finding their
 * template: relative backing-file paths are rewritten as absolute paths through <data>/vms.
 */
export async function moveVm(id, location, { name = null } = {}) {
  const link = vmDir(id);
  settleMove(id);
  const loc = vmLocation(id);
  if (!loc) throw bad('VM not found', 404);
  if (!loc.available) throw bad(`This VM's folder (${loc.path}) isn't available. Connect its drive first.`, 409);
  const intoDefault = !location || checkFolder(location, { what: 'New location' }).path === real(DEFAULT_VMS_DIR);
  const base = intoDefault ? DEFAULT_VMS_DIR : checkFolder(location).path;
  const from = real(loc.path);
  const to = intoDefault ? link : path.join(base, folderName(name, id));
  if (intoDefault ? !loc.external : path.dirname(from) === base) return { ok: true, path: from, moved: false };
  if (!intoDefault && lexists(to)) throw bad(`${to} already exists`, 409);

  await absolutizeBackingFiles(id, from);
  // stale sockets can't be copied (they're made again at the next start)
  for (const f of listFiles(from)) if (fs.lstatSync(f).isSocket()) fs.rmSync(f, { force: true });

  const need = dirSize(from);
  const free = freeBytes(base);
  const renameOk = sameDevice(from, base);
  if (!renameOk && free != null && free < need) throw bad(`Not enough free space: the VM needs ${gb(need)}, ${gb(free)} is free there`, 409);

  const staging = path.join(base, `.${path.basename(to)}.moving`);
  fs.rmSync(staging, { recursive: true, force: true });
  // made now: on a full drive, which a VM is moved away from, it could fail once the files have moved
  const newLink = `${link}.new`;
  fs.rmSync(newLink, { force: true });
  if (!intoDefault) fs.symlinkSync(to, newLink);
  if (renameOk) {
    writeMarker(id, from);
    try { fs.writeFileSync(path.join(from, WHOLE), ''); } catch { /* a full drive: moving there still works */ }
    fs.renameSync(from, staging);
  } else {
    fs.rmSync(path.join(from, WHOLE), { force: true });
    try {
      await fs.promises.cp(from, staging, { recursive: true, preserveTimestamps: true });
      await onDisk(staging); // the original is deleted below
      writeMarker(id, staging);
      fs.writeFileSync(path.join(staging, WHOLE), '');
    } catch (e) {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(newLink, { force: true });
      throw bad(`Copying the VM failed: ${e.message}`, 500);
    }
  }
  // switch over: the entry in <data>/vms now points at (or is) the new folder
  if (loc.external) fs.unlinkSync(link);
  else if (!renameOk) fs.renameSync(link, `${link}.old`);
  fs.renameSync(staging, to);
  if (!intoDefault) fs.renameSync(newLink, link);
  fs.rmSync(path.join(to, WHOLE), { force: true });
  // remove the old copy
  if (!renameOk) {
    if (loc.external) { if (markerId(from) === id) fs.rmSync(from, { recursive: true, force: true }); }
    else fs.rmSync(`${link}.old`, { recursive: true, force: true });
  }
  return { ok: true, path: real(to), moved: true };
}

function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}
function dirSize(dir) {
  return listFiles(dir).reduce((t, f) => { try { const s = fs.lstatSync(f); return t + (s.isFile() ? s.size : 0); } catch { return t; } }, 0);
}

/** A linked clone's disks name their template's disk as "../<id>/disk.qcow2"; make that absolute. */
async function absolutizeBackingFiles(id, dir) {
  const img = which('qemu-img');
  if (!img) return;
  for (const n of fs.readdirSync(dir).filter((x) => /^disk(-d[1-8])?\.qcow2$/.test(x))) {
    const file = path.join(dir, n);
    let info;
    try { info = JSON.parse((await run(img, ['info', '-U', '--output=json', file])).stdout); } catch { continue; }
    const backing = info['backing-filename'];
    if (!backing || path.isAbsolute(backing)) continue;
    // QEMU resolved it relative to the path the disk was opened by: <data>/vms/<id>/<disk>
    const abs = path.resolve(vmDir(id), backing);
    await run(img, ['rebase', '-u', '-F', info['backing-filename-format'] || 'qcow2', '-b', abs, file]);
  }
}
