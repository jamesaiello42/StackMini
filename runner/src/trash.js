// "Recently deleted": deleting a VM moves its folder to a .trash folder instead of erasing it, so
// it can be restored for TRASH_DAYS days. After that, or on "Delete permanently", it's erased.
//
// Each deleted VM has a record at <data>/.trash/<key>.json, where key is "<id>-<ms since 1970>":
// { key, id, name, deletedAt, path (where its folder is now), original: { link, target }, entry }.
// A VM in the default VM folder goes to <data>/.trash/<key>; one in another folder or on another
// drive goes to "<that folder>/.trash/<key>", so it is always a rename on the same drive, never a
// copy. `entry` is the web app's saved settings for the VM, so a restore brings everything back.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, vmDir } from './util.js';
import { vmLocation, markerId, writeMarker, lexists } from './storage.js';

export const TRASH_DAYS = 7;
export const TRASH_DIR = path.join(DATA_DIR, '.trash');
const KEY_RE = /^[a-z0-9]{4,32}-\d{13}$/;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

/** One line in <data>/audit.log (the web app writes there too). */
export function audit(action, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), action, ...fields, source: fields.source || 'runner' });
  try { fs.appendFileSync(path.join(DATA_DIR, 'audit.log'), line + '\n', { mode: 0o600 }); } catch (e) { console.error('audit log:', e.message); }
  console.log(`audit: ${line}`);
}

const recordFile = (key) => path.join(TRASH_DIR, `${key}.json`);
function readRecord(key) {
  if (!KEY_RE.test(key || '')) throw bad('bad trash item', 400);
  try { return JSON.parse(fs.readFileSync(recordFile(key), 'utf8')); } catch { throw bad('Not in Recently deleted', 404); }
}

/** Disk space a folder really uses (sparse disk images count by their used blocks). */
export function folderBytes(dir) {
  let total = 0;
  const walk = (d) => {
    let names;
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.isFile()) { try { const st = fs.statSync(p); total += st.blocks ? st.blocks * 512 : st.size; } catch {} }
    }
  };
  walk(dir);
  return total;
}

/**
 * Moves a stopped VM's folder into the trash. Throws when the folder can't be reached (then
 * only a permanent delete is possible).
 */
export function moveToTrash(id, { entry = null, now = Date.now() } = {}) {
  const link = vmDir(id);
  const loc = vmLocation(id);
  if (!loc) throw bad('VM not found', 404);
  if (!loc.available) throw bad(`This VM's folder (${loc.path}) isn't available, so it can't go to Recently deleted. Connect its drive, or delete it permanently.`, 409);
  const key = `${id}-${now}`;
  fs.mkdirSync(TRASH_DIR, { recursive: true, mode: 0o700 });
  const dir = loc.external ? path.join(loc.folder, '.trash') : TRASH_DIR;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, key);
  const rec = { key, id, name: entry?.name || null, deletedAt: new Date(now).toISOString(), path: dest,
    original: { link, target: loc.external ? loc.path : null }, entry };
  // the record first: a folder in the trash without one can't be seen or restored any more
  try {
    fs.writeFileSync(recordFile(key), JSON.stringify(rec, null, 2), { mode: 0o600 });
    fs.renameSync(loc.external ? loc.path : link, dest);
  } catch (e) {
    fs.rmSync(recordFile(key), { force: true });
    throw e;
  }
  if (loc.external) fs.unlinkSync(link);
  // VMs from before StackMini 4.0 have none, and purge() only erases a folder that says whose it is
  else if (!markerId(dest)) writeMarker(id, dest);
  return rec;
}

/** Everything in the trash, newest first, with sizes and when each is erased for good. */
export function listTrash({ now = Date.now() } = {}) {
  let names = [];
  try { names = fs.readdirSync(TRASH_DIR).filter((n) => n.endsWith('.json') && KEY_RE.test(n.slice(0, -5))); } catch {}
  const items = [];
  for (const n of names) {
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(TRASH_DIR, n), 'utf8')); } catch { continue; }
    const available = fs.existsSync(r.path);
    const purgeAt = new Date(Date.parse(r.deletedAt) + TRASH_DAYS * 86400000).toISOString();
    items.push({ key: r.key, id: r.id, name: r.name, deletedAt: r.deletedAt, purgeAt, expired: Date.parse(purgeAt) <= now,
      available, bytes: available ? folderBytes(r.path) : 0, location: r.original?.target ? path.dirname(r.original.target) : null,
      entry: r.entry });
  }
  items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  return { days: TRASH_DAYS, items, totalBytes: items.reduce((s, i) => s + i.bytes, 0) };
}

/** Puts a deleted VM back where it was. Returns its saved web entry. */
export function restoreFromTrash(key) {
  const r = readRecord(key);
  if (!fs.existsSync(r.path)) throw bad(`The deleted VM's folder (${r.path}) isn't available. Is its drive connected?`, 409);
  if (lexists(vmDir(r.id))) throw bad('A VM with the same id exists again; it can\'t be restored over it', 409);
  if (r.original?.target) {
    if (lexists(r.original.target)) throw bad(`${r.original.target} exists again; move it away first`, 409);
    // the link first: on a full drive it can fail, and a folder that moved without it can't be found again
    fs.symlinkSync(r.original.target, vmDir(r.id));
    try {
      fs.renameSync(r.path, r.original.target);
    } catch (e) {
      fs.unlinkSync(vmDir(r.id));
      throw e;
    }
  } else {
    fs.mkdirSync(path.dirname(vmDir(r.id)), { recursive: true });
    fs.renameSync(r.path, vmDir(r.id));
  }
  fs.rmSync(recordFile(key), { force: true });
  return { ok: true, id: r.id, entry: r.entry };
}

/** Erases a deleted VM for good. Only ever erases a folder inside a .trash folder that says it's this VM's. */
export async function purge(key) {
  const r = readRecord(key);
  if (fs.existsSync(r.path)) {
    if (path.basename(path.dirname(r.path)) !== '.trash' || path.basename(r.path) !== key || markerId(r.path) !== r.id) {
      throw bad(`${r.path} doesn't look like this VM's folder in the trash; leaving it alone`, 409);
    }
    fs.rmSync(r.path, { recursive: true, force: true });
  } else if (r.original?.target && !fs.existsSync(path.dirname(path.dirname(r.path)))) {
    throw bad(`The drive with this VM's folder (${r.path}) isn't connected; connect it to erase the files`, 409);
  }
  fs.rmSync(recordFile(key), { force: true });
  return { ok: true, id: r.id, name: r.name };
}

/** Erases everything older than TRASH_DAYS (skipping folders on drives that aren't connected). */
export async function purgeExpired({ now = Date.now() } = {}) {
  const gone = [];
  const { items } = listTrash({ now });
  for (const it of items.reverse()) { // oldest first: a clone was deleted before its template
    if (!it.expired || !it.available) continue;
    // a linked clone that is still here (its drive isn't connected) can't be restored without its template
    if (items.some((x) => x.entry?.baseTemplate === it.id && !gone.includes(x.key))) continue;
    try {
      await purge(it.key);
      audit('delete-permanent', { vmId: it.id, vmName: it.name, reason: `${TRASH_DAYS} days in Recently deleted`, source: 'runner (automatic)' });
      gone.push(it.key);
    } catch (e) {
      console.error(`trash: couldn't erase ${it.key}: ${e.message}`);
    }
  }
  return gone;
}
