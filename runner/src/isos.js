// The image library: installer ISOs, cloud images, disk images and appliances (.ova), in the
// folder chosen in Settings (default <data>/isos). The runner owns it, because it runs on the
// host and can reach any folder there; the web app (in Docker) only sees the data folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isoDir, libraryPath, LIBRARY_RE, bad } from './util.js';
import { libraryMoving } from './storage.js';
import { roomCheck, roomStream } from './imgconvert.js';

const downloads = new Map(); // id -> { id, name, url, received, total, state, error, controller }
const uploads = new Set(); // names being uploaded

const kindOf = (n) => (/\.ova$/i.test(n) ? 'appliance' : /\.iso$/i.test(n) ? 'iso' : 'disk');

export function busy() {
  return uploads.size > 0 || [...downloads.values()].some((d) => d.state === 'downloading');
}

export function listLibrary() {
  const dir = isoDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { dir, available: false, isos: [], downloads: publicDownloads() };
  }
  const isos = names.filter((n) => LIBRARY_RE.test(n) && !n.startsWith('.')).flatMap((n) => {
    let st;
    try { st = fs.statSync(path.join(dir, n)); } catch { return []; } // deleted just now, or a link to a missing drive
    return { name: n, size: st.size, modified: st.mtime, kind: kindOf(n) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  // put there by hand: a name with spaces or the like would leave its file out without a word
  const badNames = names.filter((n) => !n.startsWith('.') && !LIBRARY_RE.test(n) && LIBRARY_RE.test(`x${path.extname(n)}`)).sort().slice(0, 20);
  return { dir, available: true, isos, badNames, downloads: publicDownloads() };
}

const publicDownload = ({ controller: _stop, ...d }) => d;
const publicDownloads = () => [...downloads.values()].map(publicDownload);

function checkNew(name) {
  const file = libraryPath(name);
  if (libraryMoving()) throw bad('The image library is being moved to another folder. Try again when that is done.', 409);
  if (!fs.existsSync(isoDir())) throw bad(`The image library folder ${isoDir()} isn't available. Connect its drive, or change it in Settings.`, 409);
  if (fs.existsSync(file)) throw bad(`${name} already exists`, 409);
  if (uploads.has(name)) throw bad('Already uploading', 409);
  if ([...downloads.values()].some((d) => d.name === name && d.state === 'downloading')) throw bad('Already downloading', 409);
  return file;
}

export function startDownload(url, name, { room = roomCheck(isoDir()) } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw bad('Only http(s) URLs are supported');
  const file = checkNew(name);
  const id = crypto.randomBytes(4).toString('hex');
  const controller = new AbortController();
  const d = { id, name, url, received: 0, total: 0, state: 'downloading', startedAt: Date.now(), dir: path.dirname(file), controller };
  downloads.set(id, d);
  const part = path.join(path.dirname(file), `.${name}.part`);
  (async () => {
    try {
      const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // a download page, or a page that asks to sign in: it would be kept as if it were the image
      if (/^text\/html\b/i.test(res.headers.get('content-type') || '')) {
        res.body?.cancel().catch(() => {});
        throw new Error("that address is a web page, not a file. Open it in a browser and copy the address of the file's own download link");
      }
      // unpacked on the way in, so its length says nothing about what will arrive
      d.total = res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0;
      const body = Readable.fromWeb(res.body);
      body.on('data', (c) => { d.received += c.length; });
      await pipeline(body, roomStream(room), fs.createWriteStream(part));
      if (fs.existsSync(file)) throw bad(`${name} already exists`, 409); // an export, for one
      fs.renameSync(part, file);
      d.state = 'done';
    } catch (e) {
      d.state = controller.signal.aborted ? 'cancelled' : 'error';
      d.error = [e.message, e.cause?.message].filter(Boolean).join(': '); // "fetch failed" alone says nothing
      fs.rmSync(part, { force: true });
    }
    setTimeout(() => downloads.delete(id), 60_000).unref?.();
  })();
  return publicDownload(d);
}

export function cancelDownload(id) {
  const d = downloads.get(id);
  if (d && d.state === 'downloading') d.controller.abort();
  return { ok: true };
}

/** Stream an upload (raw request body) into the library. */
export async function upload(name, req, { room = roomCheck(isoDir()) } = {}) {
  const file = checkNew(name);
  const part = path.join(path.dirname(file), `.${name}.upload`);
  uploads.add(name);
  try {
    await pipeline(req, roomStream(room), fs.createWriteStream(part));
    if (fs.existsSync(file)) throw bad(`${name} already exists`, 409);
    fs.renameSync(part, file);
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  } finally {
    uploads.delete(name);
  }
  return { ok: true, name, size: fs.statSync(file).size };
}

/** When the runner starts: delete half-made downloads, uploads, copies and exports that its last stop left behind. */
export function cleanParts() {
  const dir = isoDir();
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  const gone = names.filter((n) => LIBRARY_RE.test((/^\.(.+)\.(part|upload|moving)$/.exec(n) || [])[1] || '') || /^\.[\w.\-]+\.export$/.test(n));
  for (const n of gone) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  return gone;
}

export function removeImage(name) {
  fs.rmSync(libraryPath(name), { force: true });
  return { ok: true };
}

/** For downloads to the browser: { file, size } of an existing library file. */
export function openImage(name) {
  const file = libraryPath(name);
  let st;
  try { st = fs.statSync(file); } catch { throw bad(`${name} not found`, 404); }
  return { file, size: st.size };
}
