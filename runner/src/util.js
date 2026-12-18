import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';

export const DATA_DIR = path.resolve(
  (process.env.VMM_DATA_DIR || path.join(os.homedir(), 'VMManager')).replace(/^~(?=$|\/)/, os.homedir())
);

const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/libexec'];

/** Find an executable on PATH (plus common Homebrew locations). */
export function which(name) {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), ...EXTRA_PATHS];
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

export function hostArch() {
  const m = os.machine ? os.machine() : process.arch;
  if (m === 'arm64' || m === 'aarch64') return 'aarch64';
  if (m === 'x86_64' || m === 'x64' || m === 'amd64') return 'x86_64';
  return m;
}

export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${path.basename(cmd)} failed: ${(stderr || '').trim() || err.message}`;
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

// ---------- storage locations (storage.json in the data folder) ----------
// vmsDir: where new VMs are created (null = <data>/vms). isoDir: the image library, where ISOs
// are downloaded and uploaded (null = <data>/isos). Every VM keeps an entry in <data>/vms/<id>:
// the folder itself, or a symlink to the folder it lives in elsewhere.
export const DEFAULT_VMS_DIR = path.join(DATA_DIR, 'vms');
export const DEFAULT_ISO_DIR = path.join(DATA_DIR, 'isos');
const STORAGE_FILE = path.join(DATA_DIR, 'storage.json');
let storageCache = null;

export function readStorage() {
  if (!storageCache) {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8')); } catch {}
    storageCache = { vmsDir: typeof s.vmsDir === 'string' && s.vmsDir ? s.vmsDir : null, isoDir: typeof s.isoDir === 'string' && s.isoDir ? s.isoDir : null };
  }
  return { ...storageCache };
}

export function writeStorage(next) {
  const s = { ...readStorage(), ...next };
  fs.writeFileSync(STORAGE_FILE + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(STORAGE_FILE + '.tmp', STORAGE_FILE);
  storageCache = s;
  return readStorage();
}

/** The image library folder (ISOs, cloud images, disk images, appliances). */
export const isoDir = () => readStorage().isoDir || DEFAULT_ISO_DIR;
/** Where new VMs go unless one is given its own location. */
export const vmsDir = () => readStorage().vmsDir || DEFAULT_VMS_DIR;

export const LIBRARY_RE = /^[\w.\-]+\.(iso|img|qcow2|vmdk|vdi|vhdx|raw|ova)$/i;

/** A file in the image library, by name. */
export function libraryPath(name) {
  if (typeof name !== 'string' || !LIBRARY_RE.test(name) || name.startsWith('.')) throw Object.assign(new Error('bad image name'), { status: 400 });
  return path.join(isoDir(), name);
}

/**
 * Resolve a data-relative path and refuse anything that escapes DATA_DIR.
 * "isos/<name>" means a file in the image library, wherever that folder is.
 */
export function dataPath(rel) {
  if (typeof rel !== 'string' || !rel) throw new Error('missing path');
  const lib = rel.match(/^isos\/([^/\\]+)$/);
  if (lib) return libraryPath(lib[1]);
  const p = path.resolve(DATA_DIR, rel);
  if (p !== DATA_DIR && !p.startsWith(DATA_DIR + path.sep)) throw new Error('path escapes data dir');
  return p;
}

export function vmDir(id) {
  if (!/^[a-z0-9]{4,32}$/.test(id)) throw new Error('bad vm id');
  return path.join(DATA_DIR, 'vms', id);
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function readPid(file) {
  try {
    const pid = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function tailFile(file, maxBytes = 64 * 1024) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
