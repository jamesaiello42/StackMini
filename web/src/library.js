// The image library (ISOs, disk images, appliances), storage locations and the folder browser.
import express from 'express';
import { CATALOG, resolveEntry } from './catalog.js';
import { LONG, OLD_WINDOWS, db, runner, wrap, bad, runnerStream } from './core.js';
import { LIB_RE, cleanLocation, cleanName } from './names.js';

export const libraryRoutes = express.Router();

// ---------- image library (kept by the runner, which can reach any folder on the host) ----------
export let library = { isos: [], downloads: [], known: false };
export async function refreshLibrary({ strict = false } = {}) {
  try {
    library = { ...(await runner('GET', '/api/isos')), known: true };
  } catch (e) {
    if (strict) throw e;
    library = { ...library, known: false };
  }
  return library;
}
export const inLibrary = (name) => library.isos.some((i) => i.name === name);

// Windows needs the VirtIO drivers to get network (and VirtIO disks) during Setup: the runner puts
// them on a disc Setup reads by itself, taken from virtio-win.iso. Fetch that ISO for the first
// Windows VM, so it's there without anyone having to know about it. Windows 7 and older get an
// older PC, whose network card they know themselves.
export async function ensureVirtioDrivers(vm) {
  if (vm.os !== 'windows' || OLD_WINDOWS.includes(vm.winVersion) || !library.known) return false;
  if (library.isos.some((i) => /^virtio-win.*\.iso$/i.test(i.name))) return false;
  if (library.downloads.some((d) => /^virtio-win/i.test(d.name) && d.state === 'downloading')) return true;
  const entry = CATALOG.find((c) => c.id === 'virtio-win');
  try {
    await runner('POST', '/api/isos/download', { url: entry.url, name: 'virtio-win.iso' });
    return true;
  } catch (e) {
    console.error('virtio-win download:', e.message);
    return false;
  }
}
export const VIRTIO_WAIT = 'The VirtIO drivers for Windows are downloading to the Image library. Windows Setup needs them for its network: once the download finishes, shut the VM down and start it again (before installing) so Setup picks them up.';

// ---------- image library ----------
async function listIsos() {
  const lib = await refreshLibrary({ strict: true });
  return {
    ...lib,
    isos: lib.isos.map((i) => ({
      ...i,
      usedBy: db.vms.filter((v) => v.iso === i.name || v.extraIso === i.name || (v.pending && v.sourceImage === i.name)).map((v) => v.name),
    })),
  };
}

libraryRoutes.get('/api/isos', wrap(async (req, res) => {
  const { known: _known, ...lib } = await listIsos();
  res.json(lib);
}));

/** The file's name at the end of an address, as people read it: My%20disk.iso is "My disk.iso" */
export function nameInUrl(url) {
  if (!URL.canParse(url)) throw bad("That address isn't complete");
  const last = new URL(url).pathname.split('/').pop();
  try { return decodeURIComponent(last); } catch { return last; }
}

libraryRoutes.post('/api/isos/download', wrap(async (req, res) => {
  const { url, filename, catalogId } = req.body || {};
  let target = { url, filename };
  if (catalogId) {
    const entry = CATALOG.find((c) => c.id === catalogId);
    if (!entry) throw bad('unknown catalog entry');
    target = await resolveEntry(entry);
  }
  if (!/^https?:\/\//i.test(String(target.url || ''))) throw bad('Only http(s) URLs are supported');
  const name = cleanName(target.filename || nameInUrl(target.url));
  res.json(await runner('POST', '/api/isos/download', { url: target.url, name }));
}));

libraryRoutes.delete('/api/isos/downloads/:id', wrap(async (req, res) => {
  if (!/^[a-f0-9]{1,16}$/.test(req.params.id)) throw bad('bad download id');
  res.json(await runner('DELETE', `/api/isos/downloads/${req.params.id}`));
}));

libraryRoutes.get('/api/isos/:name/download', wrap(async (req, res) => {
  const name = String(req.params.name);
  if (!LIB_RE.test(name) || name.startsWith('.')) throw bad('bad file name');
  await runnerStream('GET', `/api/isos/${encodeURIComponent(name)}/download`, null, res);
}));

// ---------- storage locations ----------
libraryRoutes.put('/api/host/awake', wrap(async (req, res) => {
  if (typeof req.body.on !== 'boolean') throw bad('on must be true or false');
  res.json(await runner('PUT', '/api/awake', { on: req.body.on }));
}));
libraryRoutes.get('/api/storage', wrap(async (req, res) => res.json(await runner('GET', '/api/storage'))));
libraryRoutes.put('/api/storage', wrap(async (req, res) => {
  const b = req.body || {};
  const body = {};
  if (b.vmsDir !== undefined) body.vmsDir = cleanLocation(b.vmsDir);
  if (b.isoDir !== undefined) body.isoDir = cleanLocation(b.isoDir);
  if (body.isoDir !== undefined && b.moveIsos) {
    if (db.vms.some((v) => v.pending && v.pending.stage !== 'error')) throw bad('Wait for machines that are being set up to finish first', 409);
    body.moveIsos = true;
  }
  res.json(await runner('PUT', '/api/storage', body, LONG));
}));
libraryRoutes.post('/api/storage/check', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/storage/check', { path: cleanLocation(req.body?.path) || '' }));
}));

// ---------- folder browser for the 📁 Browse buttons (lists folders on the host) ----------
libraryRoutes.get('/api/fs/list', wrap(async (req, res) => {
  const q = new URLSearchParams();
  for (const k of ['path', 'files', 'hidden', 'ext']) if (typeof req.query[k] === 'string') q.set(k, req.query[k]);
  res.json(await runner('GET', `/api/fs/list?${q}`));
}));
libraryRoutes.post('/api/fs/mkdir', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/fs/mkdir', { parent: String(req.body?.parent || ''), name: String(req.body?.name || '') }));
}));

libraryRoutes.put('/api/isos/upload', wrap(async (req, res) => {
  const name = cleanName(req.query.name);
  await runnerStream('PUT', `/api/isos/upload?name=${encodeURIComponent(name)}`, req, res);
}));

libraryRoutes.delete('/api/isos/:name', wrap(async (req, res) => {
  const name = cleanName(req.params.name);
  const users = db.vms.filter((v) => v.iso === name || v.extraIso === name || (v.pending && v.sourceImage === name));
  if (users.length) throw bad(`In use by: ${users.map((v) => v.name).join(', ')}`, 409);
  res.json(await runner('DELETE', `/api/isos/${encodeURIComponent(name)}`));
}));
