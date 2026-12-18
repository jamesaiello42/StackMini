// Folder browser for the web UI's 📁 Browse buttons: lists folders (and optionally files) on
// the host, so paths don't have to be typed. Only names, sizes and kinds are returned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bad = (m, status = 400) => Object.assign(new Error(m), { status });

/** Good starting points: home, its usual folders, and every mounted drive. */
export function roots() {
  const home = os.homedir();
  const out = [{ name: 'Home', path: home }];
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Movies']) {
    const p = path.join(home, n);
    if (fs.existsSync(p)) out.push({ name: n, path: p });
  }
  const vols = process.platform === 'darwin' ? ['/Volumes'] : ['/mnt', ...(() => { try { return fs.readdirSync('/media').map((u) => path.join('/media', u)); } catch { return []; } })()];
  for (const vol of vols) {
    try {
      for (const e of fs.readdirSync(vol, { withFileTypes: true })) {
        if (!e.name.startsWith('.')) out.push({ name: e.name, path: path.join(vol, e.name), drive: true });
      }
    } catch {}
  }
  out.push({ name: 'Computer (/)', path: '/' });
  return out;
}

/** List one folder. `files`: also list files; `ext`: only files with these extensions. */
export function list(dir, { files = false, hidden = false, ext = null } = {}) {
  let p = dir && String(dir).trim() ? String(dir).trim() : os.homedir();
  if (p.startsWith('~')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) throw bad('Use a full path, starting with /');
  p = path.resolve(p);
  // a path that doesn't exist yet (typed into the field): show the nearest folder that does
  let missing = null;
  while (!fs.existsSync(p) && p !== '/') { missing = missing || p; p = path.dirname(p); }
  let st;
  try { st = fs.statSync(p); } catch (e) { throw bad(`Can't open ${p}: ${e.code || e.message}`, 404); }
  if (!st.isDirectory()) { missing = null; p = path.dirname(p); }
  let entries;
  try {
    entries = fs.readdirSync(p, { withFileTypes: true });
  } catch (e) {
    const why = e.code === 'EACCES' || e.code === 'EPERM'
      ? "The runner isn't allowed to open this folder. On a Mac, give node access under System Settings → Privacy & Security → Files and Folders (or Full Disk Access)."
      : e.message;
    throw bad(why, 403);
  }
  const exts = ext ? String(ext).toLowerCase().split(',').map((x) => x.trim().replace(/^\./, '')).filter(Boolean) : null;
  const dirs = [];
  const fileList = [];
  for (const e of entries) {
    if (!hidden && e.name.startsWith('.')) continue;
    const full = path.join(p, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(full).isDirectory(); } catch { continue; } }
    if (isDir) dirs.push(e.name);
    else if (files && (e.isFile() || e.isSymbolicLink())) {
      if (exts && !exts.includes(path.extname(e.name).slice(1).toLowerCase())) continue;
      let size = null;
      try { size = fs.statSync(full).size; } catch {}
      fileList.push({ name: e.name, size });
    }
  }
  const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
  dirs.sort(cmp);
  fileList.sort((a, b) => cmp(a.name, b.name));
  let writable = false;
  try { fs.accessSync(p, fs.constants.W_OK); writable = true; } catch {}
  return { path: p, parent: p === '/' ? null : path.dirname(p), dirs: dirs.slice(0, 2000), files: files ? fileList.slice(0, 2000) : undefined,
    truncated: dirs.length > 2000 || fileList.length > 2000, writable, missing, sep: '/', roots: roots() };
}

/** Make a new folder inside `parent`. */
export function mkdir(parent, name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[/\0]/.test(name) || name === '.' || name === '..') throw bad('Folder names can\'t contain / and must not be empty');
  if (!path.isAbsolute(String(parent || ''))) throw bad('bad parent folder');
  const p = path.join(path.resolve(parent), name.trim());
  if (fs.existsSync(p)) throw bad('That folder already exists', 409);
  try {
    fs.mkdirSync(p);
  } catch (e) {
    throw bad(`Couldn't make the folder: ${e.code === 'EACCES' || e.code === 'EPERM' ? 'not allowed here' : e.message}`, 403);
  }
  return { ok: true, path: p };
}
